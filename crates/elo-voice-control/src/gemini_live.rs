use crate::{
    conflict,
    discussion_runner::{Cancellation, RunLease},
    hash,
    service::valid_language,
    supervisor::loopback,
    valid_id,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    future::poll_fn,
    io::{self, Read, Write},
    pin::Pin,
    task::{Context, Poll, Waker},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf},
    sync::{Mutex, mpsc, oneshot, watch},
    time::Instant,
};
use tokio_tungstenite::tungstenite::{
    Error as WsError, Message, WebSocket,
    handshake::{client::generate_key, derive_accept_key},
    protocol::{Role, WebSocketConfig, frame::coding::CloseCode},
};
use url::Url;

pub const DEFAULT_ENDPOINT: &str = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const MAX_FRAME: usize = 256 * 1024;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(25);
const WRITE_TIMEOUT: Duration = Duration::from_secs(3);
const SESSION_LIMIT: Duration = Duration::from_secs(15 * 60);
const RETRIES_MS: [u64; 3] = [200, 500, 1000];

#[derive(Clone, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct GeminiLiveConfig {
    pub endpoint: String,
    pub endpoint_fingerprint: Option<String>,
    #[serde(skip_deserializing)]
    pub api_key: String,
    pub model: String,
    pub voice: String,
    pub language: String,
    pub max_session_ms: u64,
    pub function_declarations: Vec<Value>,
}

impl Default for GeminiLiveConfig {
    fn default() -> Self {
        Self {
            endpoint: DEFAULT_ENDPOINT.into(),
            endpoint_fingerprint: None,
            api_key: String::new(),
            model: "gemini-4-live".into(),
            voice: "Kore".into(),
            language: "en".into(),
            max_session_ms: SESSION_LIMIT.as_millis() as u64,
            function_declarations: Vec::new(),
        }
    }
}

impl GeminiLiveConfig {
    fn validate(&self) -> CoreResult<(Url, BTreeSet<String>)> {
        let invalid = || CoreError::invalid_argument("Invalid Gemini Live configuration");
        let mut url = Url::parse(self.endpoint.trim()).map_err(|_| invalid())?;
        if !url.has_host()
            || !(url.scheme() == "wss" || (url.scheme() == "ws" && loopback(&url)))
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
            || self.endpoint.chars().any(|c| c.is_control() || c == '\\')
        {
            return Err(invalid());
        }
        if url.as_str() != DEFAULT_ENDPOINT
            && !loopback(&url)
            && self.endpoint_fingerprint.as_deref() != Some(&hash(url.as_str()))
        {
            return Err(CoreError::forbidden(
                "Confirm the Gemini Live endpoint before sending credentials",
            ));
        }
        if self.api_key.trim().is_empty() || self.api_key.len() > 4_096 {
            return Err(CoreError::new(
                ErrorCode::Unauthorized,
                "Gemini Live API key is missing or invalid",
            ));
        }
        let model = self.model.strip_prefix("models/").unwrap_or(&self.model);
        if model.is_empty()
            || model.len() > 128
            || !model
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
            || !valid_id(&self.voice)
            || !valid_language(&self.language)
            || self.max_session_ms == 0
            || self.function_declarations.len() > 32
        {
            return Err(invalid());
        }
        let mut names = BTreeSet::new();
        for declaration in &self.function_declarations {
            let name = declaration
                .get("name")
                .and_then(Value::as_str)
                .filter(|name| {
                    !name.is_empty()
                        && name.len() <= 64
                        && name
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
                })
                .ok_or_else(invalid)?;
            if !names.insert(name.to_owned()) || declaration.to_string().len() > 16_384 {
                return Err(invalid());
            }
        }
        url.query_pairs_mut()
            .append_pair("key", self.api_key.trim());
        Ok((url, names))
    }

    fn setup(&self, resume: Option<&str>) -> Value {
        let model = self.model.strip_prefix("models/").unwrap_or(&self.model);
        let mut setup = json!({
            "model": format!("models/{model}"),
            "generationConfig": {
                "responseModalities": ["AUDIO"],
                "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": self.voice}}},
                "thinkingConfig": {"thinkingLevel": "MINIMAL"}
            },
            "systemInstruction": {"parts": [{"text": format!("Speak and respond in {}.", self.language)}]},
            "inputAudioTranscription": {},
            "outputAudioTranscription": {},
            "contextWindowCompression": {"slidingWindow": {}},
            "sessionResumption": resume.map_or_else(|| json!({}), |handle| json!({"handle": handle})),
        });
        if !self.function_declarations.is_empty() {
            setup["tools"] = json!([{"functionDeclarations": self.function_declarations}]);
        }
        json!({"setup": setup})
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum GeminiState {
    Connecting,
    SettingUp,
    Ready,
    Reconnecting,
    Closing,
    Closed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CloseReason {
    Client,
    Server,
    DurationLimit,
    Error,
}

#[derive(Debug, Clone, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum GeminiEvent {
    SetupComplete {
        resumed: bool,
        turn_epoch: u64,
    },
    ServerContent {
        content: Value,
        turn_epoch: u64,
    },
    ToolCall {
        calls: Vec<ToolCall>,
        turn_epoch: u64,
    },
    ToolCallCancellation {
        ids: Vec<String>,
        turn_epoch: u64,
    },
    GoAway {
        time_left: Option<String>,
    },
    UsageMetadata {
        usage: Value,
    },
    Binary {
        data: String,
        turn_epoch: u64,
    },
    Reconnecting {
        attempt: usize,
        turn_epoch: u64,
    },
    Error {
        error: CoreError,
    },
    Closed {
        reason: CloseReason,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    #[serde(default = "empty_object")]
    pub args: Value,
}

fn empty_object() -> Value {
    json!({})
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolResponse {
    pub id: String,
    pub name: String,
    pub response: Value,
}

enum Outgoing {
    Text(String),
    Audio { data: String, mime_type: String },
    Binary(Vec<u8>),
    ToolResponses(Vec<ToolResponse>),
}

struct Command {
    epoch: u64,
    outgoing: Outgoing,
    result: oneshot::Sender<CoreResult<()>>,
}

#[derive(Clone, Copy)]
struct State {
    phase: GeminiState,
    epoch: u64,
}

pub struct GeminiLiveClient {
    state: watch::Receiver<State>,
    stop: Cancellation,
    commands: mpsc::Sender<Command>,
    events: Mutex<mpsc::Receiver<GeminiEvent>>,
}

impl GeminiLiveClient {
    pub fn start(config: GeminiLiveConfig) -> CoreResult<Self> {
        Self::start_inner(config, None)
    }

    pub(crate) fn start_for_call(config: GeminiLiveConfig, lease: RunLease) -> CoreResult<Self> {
        Self::start_inner(config, Some(lease))
    }

    fn start_inner(config: GeminiLiveConfig, lease: Option<RunLease>) -> CoreResult<Self> {
        let (url, declared) = config.validate()?;
        let client = reqwest::Client::builder()
            .http1_only()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| CoreError::internal("Cannot create Gemini Live transport"))?;
        Ok(Self::spawn(
            config,
            declared,
            Transport::Http { client, url },
            lease,
        ))
    }

    fn spawn(
        config: GeminiLiveConfig,
        declared: BTreeSet<String>,
        transport: Transport,
        lease: Option<RunLease>,
    ) -> Self {
        let (state_tx, state) = watch::channel(State {
            phase: GeminiState::Connecting,
            epoch: 0,
        });
        let stop = lease
            .as_ref()
            .map(RunLease::cancellation)
            .unwrap_or_default();
        let (commands, incoming) = mpsc::channel(16);
        let (events_tx, events) = mpsc::channel(64);
        let session = Session {
            config,
            declared,
            transport,
            state: state_tx,
            stop: stop.clone(),
            incoming,
            events: events_tx,
            resume: None,
            attempts: 0,
            epoch: 0,
            pending: BTreeMap::new(),
            seen: BTreeSet::new(),
        };
        tokio::spawn(session.run(lease));
        Self {
            state,
            stop,
            commands,
            events: Mutex::new(events),
        }
    }

    pub fn state(&self) -> GeminiState {
        self.state.borrow().phase
    }
    pub fn turn_epoch(&self) -> u64 {
        self.state.borrow().epoch
    }

    pub async fn next_event(&self, timeout: Duration) -> Option<GeminiEvent> {
        let mut events = self.events.lock().await;
        if timeout.is_zero() {
            return events.try_recv().ok();
        }
        tokio::time::timeout(timeout, events.recv())
            .await
            .ok()
            .flatten()
    }

    pub async fn send_text(&self, text: String) -> CoreResult<()> {
        if text.trim().is_empty() || text.len() > 16_384 {
            return Err(CoreError::invalid_argument("Invalid Gemini Live text"));
        }
        self.send(self.turn_epoch(), Outgoing::Text(text)).await
    }

    pub async fn send_audio(
        &self,
        turn_epoch: u64,
        mime_type: String,
        data: String,
    ) -> CoreResult<()> {
        if mime_type != "audio/pcm;rate=16000"
            || data.is_empty()
            || data.len() > 65_536
            || !data
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(&b))
        {
            return Err(CoreError::invalid_argument(
                "Invalid Gemini Live audio frame",
            ));
        }
        self.send(turn_epoch, Outgoing::Audio { data, mime_type })
            .await
    }

    pub async fn send_binary(&self, turn_epoch: u64, data: Vec<u8>) -> CoreResult<()> {
        if data.is_empty() || data.len() > 65_536 {
            return Err(CoreError::invalid_argument(
                "Invalid Gemini Live binary frame",
            ));
        }
        self.send(turn_epoch, Outgoing::Binary(data)).await
    }

    pub async fn send_tool_responses(
        &self,
        turn_epoch: u64,
        responses: Vec<ToolResponse>,
    ) -> CoreResult<()> {
        if !(1..=8).contains(&responses.len())
            || responses.iter().any(|response| {
                !valid_id(&response.id)
                    || !valid_id(&response.name)
                    || !response.response.is_object()
                    || response.response.to_string().len() > 16_384
            })
        {
            return Err(CoreError::invalid_argument(
                "Invalid Gemini Live tool response",
            ));
        }
        self.send(turn_epoch, Outgoing::ToolResponses(responses))
            .await
    }

    async fn send(&self, epoch: u64, outgoing: Outgoing) -> CoreResult<()> {
        let state = *self.state.borrow();
        if state.phase != GeminiState::Ready || state.epoch != epoch || self.stop.is_cancelled() {
            return Err(conflict("Gemini Live turn is unavailable"));
        }
        let (result, receipt) = oneshot::channel();
        self.commands
            .try_send(Command {
                epoch,
                outgoing,
                result,
            })
            .map_err(|_| {
                CoreError::retryable(ErrorCode::Unavailable, "Gemini Live send queue unavailable")
            })?;
        receipt
            .await
            .map_err(|_| CoreError::new(ErrorCode::Unavailable, "Gemini Live connection ended"))?
    }

    pub async fn close(&self) {
        self.stop.cancel();
        let mut state = self.state.clone();
        let _ = state
            .wait_for(|state| state.phase == GeminiState::Closed)
            .await;
    }
}

impl Drop for GeminiLiveClient {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

struct Session {
    config: GeminiLiveConfig,
    declared: BTreeSet<String>,
    transport: Transport,
    state: watch::Sender<State>,
    stop: Cancellation,
    incoming: mpsc::Receiver<Command>,
    events: mpsc::Sender<GeminiEvent>,
    resume: Option<String>,
    attempts: usize,
    epoch: u64,
    pending: BTreeMap<String, String>,
    seen: BTreeSet<String>,
}

#[derive(Debug)]
enum ConnectionEnd {
    Client,
    Server,
    Duration,
    Lost,
    GoAway,
    Protocol,
    Congested,
}

impl Session {
    async fn run(mut self, lease: Option<RunLease>) {
        let deadline =
            Instant::now() + Duration::from_millis(self.config.max_session_ms).min(SESSION_LIMIT);
        let reason = self.run_until_done(deadline).await;
        self.incoming.close();
        while let Ok(command) = self.incoming.try_recv() {
            let _ = command.result.send(Err(CoreError::new(
                ErrorCode::Unavailable,
                "Gemini Live connection ended",
            )));
        }
        drop(lease);
        let _ = self.events.try_send(GeminiEvent::Closed { reason });
        self.phase(GeminiState::Closed);
    }

    fn phase(&self, phase: GeminiState) {
        self.state.send_replace(State {
            phase,
            epoch: self.epoch,
        });
    }

    fn emit(&self, event: GeminiEvent) -> Result<(), ConnectionEnd> {
        self.events
            .try_send(event)
            .map_err(|_| ConnectionEnd::Congested)
    }

    async fn run_until_done(&mut self, deadline: Instant) -> CloseReason {
        loop {
            let end = self.connect_and_run(deadline).await;
            match end {
                ConnectionEnd::Client => return CloseReason::Client,
                ConnectionEnd::Server => return CloseReason::Server,
                ConnectionEnd::Duration => return CloseReason::DurationLimit,
                ConnectionEnd::Lost | ConnectionEnd::GoAway
                    if self.resume.is_some() && self.attempts < RETRIES_MS.len() =>
                {
                    let delay = if matches!(end, ConnectionEnd::GoAway) && self.attempts == 0 {
                        0
                    } else {
                        RETRIES_MS[self.attempts]
                    };
                    self.attempts += 1;
                    self.epoch += 1;
                    self.phase(GeminiState::Reconnecting);
                    if self
                        .emit(GeminiEvent::Reconnecting {
                            attempt: self.attempts,
                            turn_epoch: self.epoch,
                        })
                        .is_err()
                    {
                        return CloseReason::Error;
                    }
                    tokio::select! {
                        biased;
                        () = self.stop.cancelled() => return CloseReason::Client,
                        () = tokio::time::sleep_until(deadline) => return CloseReason::DurationLimit,
                        () = tokio::time::sleep(Duration::from_millis(delay)) => {}
                    }
                }
                _ => {
                    let error = match end {
                        ConnectionEnd::Protocol => CoreError::new(
                            ErrorCode::ProtocolError,
                            "Invalid Gemini Live protocol message",
                        ),
                        ConnectionEnd::GoAway => CoreError::retryable(
                            ErrorCode::Unavailable,
                            "Gemini Live session could not resume after GoAway",
                        ),
                        ConnectionEnd::Congested => CoreError::retryable(
                            ErrorCode::Unavailable,
                            "Gemini Live event receiver is backlogged",
                        ),
                        _ => CoreError::retryable(
                            ErrorCode::Unavailable,
                            "Gemini Live connection failed",
                        ),
                    };
                    let _ = self.emit(GeminiEvent::Error { error });
                    return CloseReason::Error;
                }
            }
        }
    }

    async fn connect_and_run(&mut self, deadline: Instant) -> ConnectionEnd {
        let setup_deadline = deadline.min(Instant::now() + HANDSHAKE_TIMEOUT);
        let mut socket = tokio::select! {
            biased;
            () = self.stop.cancelled() => return ConnectionEnd::Client,
            () = tokio::time::sleep_until(setup_deadline) => {
                return if setup_deadline == deadline { ConnectionEnd::Duration } else { ConnectionEnd::Lost };
            }
            connected = self.transport.connect() => {
                match connected { Ok(socket) => socket, Err(end) => return end }
            }
        };
        self.phase(GeminiState::SettingUp);
        let result = self.connection(&mut socket, deadline, setup_deadline).await;
        self.phase(GeminiState::Closing);
        self.pending.clear();
        let _ = tokio::time::timeout(Duration::from_millis(800), socket.close()).await;
        result
    }

    async fn connection(
        &mut self,
        socket: &mut AsyncSocket,
        deadline: Instant,
        setup_deadline: Instant,
    ) -> ConnectionEnd {
        let resumed = self.resume.is_some();
        if socket
            .send_json(self.config.setup(self.resume.as_deref()))
            .await
            .is_err()
        {
            return ConnectionEnd::Lost;
        }
        let mut ready = false;
        let mut go_away = None;
        let mut checkpoint = false;
        let mut interrupted = false;
        loop {
            let stage_deadline = if ready { deadline } else { setup_deadline };
            tokio::select! {
                biased;
                () = self.stop.cancelled() => return ConnectionEnd::Client,
                () = tokio::time::sleep_until(stage_deadline) => {
                    return if stage_deadline == deadline { ConnectionEnd::Duration } else { ConnectionEnd::Lost };
                }
                () = tokio::time::sleep_until(go_away.unwrap_or(deadline)), if go_away.is_some() => return ConnectionEnd::GoAway,
                incoming = socket.read() => {
                    let incoming = match incoming {
                        Ok(message) => message,
                        Err(WsError::Protocol(_) | WsError::Capacity(_) | WsError::Utf8(_)) => return ConnectionEnd::Protocol,
                        Err(_) => return if go_away.is_some() { ConnectionEnd::GoAway } else { ConnectionEnd::Lost },
                    };
                    let value: Value = match incoming {
                        Message::Text(text) => match serde_json::from_str(text.as_ref()) {
                            Ok(value) => value,
                            Err(_) => return ConnectionEnd::Protocol,
                        },
                        Message::Binary(bytes) => match serde_json::from_slice(&bytes) {
                            Ok(value) => value,
                            Err(_) if ready && !interrupted => {
                                if let Err(end) = self.emit(GeminiEvent::Binary { data: STANDARD.encode(&bytes), turn_epoch: self.epoch }) {
                                    return end;
                                }
                                continue;
                            }
                            Err(_) if ready => continue,
                            Err(_) => return ConnectionEnd::Protocol,
                        },
                        Message::Close(frame) => {
                            return if go_away.is_some() { ConnectionEnd::GoAway }
                                else if ready && frame.as_ref().is_none_or(|frame| frame.code == CloseCode::Normal) { ConnectionEnd::Server }
                                else if frame.is_some_and(|frame| matches!(frame.code, CloseCode::Protocol | CloseCode::Invalid | CloseCode::Policy)) { ConnectionEnd::Protocol }
                                else { ConnectionEnd::Lost };
                        }
                        _ => continue,
                    };
                    if !value.is_object() || value.get("error").is_some() { return ConnectionEnd::Protocol; }
                    if !ready {
                        if !value.get("setupComplete").is_some_and(Value::is_object) {
                            return ConnectionEnd::Protocol;
                        }
                        ready = true;
                        self.attempts = 0;
                        self.phase(GeminiState::Ready);
                        if let Err(end) = self.emit(GeminiEvent::SetupComplete { resumed, turn_epoch: self.epoch }) { return end; }
                    }
                    if let Some(update) = value.get("sessionResumptionUpdate") {
                        let handle = update.get("newHandle").and_then(Value::as_str).filter(|value| !value.is_empty() && value.len() <= 16_384);
                        checkpoint = update["resumable"] == true && handle.is_some();
                        if checkpoint { self.resume = handle.map(str::to_owned); }
                    }
                    if let Err(end) = self.handle_frame(socket, &value, &mut interrupted).await { return end; }
                    if let Some(notice) = value.get("goAway").filter(|notice| notice.is_object()) {
                        let time_left = notice.get("timeLeft").and_then(Value::as_str).filter(|s| s.len() <= 32);
                        if let Err(end) = self.emit(GeminiEvent::GoAway { time_left: time_left.map(str::to_owned) }) { return end; }
                        let millis = time_left.and_then(|s| s.strip_suffix('s')).and_then(|s| s.parse::<f64>().ok())
                            .filter(|seconds| seconds.is_finite()).map_or(1_000, |seconds| ((seconds * 1_000.0 - 50.0).clamp(0.0, 1_000.0)) as u64);
                        go_away.get_or_insert_with(|| Instant::now() + Duration::from_millis(millis));
                    }
                    if go_away.is_some() && checkpoint { return ConnectionEnd::GoAway; }
                }
                Some(command) = self.incoming.recv() => {
                    let result = if ready && command.epoch == self.epoch {
                        self.send_command(socket, command.outgoing).await
                    } else {
                        Err(conflict("Gemini Live turn is unavailable"))
                    };
                    let disconnected = result.as_ref().is_err_and(|error| error.code == ErrorCode::Unavailable);
                    let _ = command.result.send(result);
                    if disconnected { return ConnectionEnd::Lost; }
                }
            }
        }
    }

    async fn handle_frame(
        &mut self,
        socket: &mut AsyncSocket,
        value: &Value,
        interrupted: &mut bool,
    ) -> Result<(), ConnectionEnd> {
        if let Some(usage) = value.get("usageMetadata") {
            self.emit(GeminiEvent::UsageMetadata {
                usage: usage.clone(),
            })?;
        }
        let mut suppress_calls = *interrupted;
        if let Some(content) = value
            .get("serverContent")
            .filter(|content| content.is_object())
        {
            let first_interrupt = content["interrupted"] == true && !*interrupted;
            if first_interrupt {
                *interrupted = true;
                self.epoch += 1;
                self.phase(GeminiState::Ready);
                let ids = std::mem::take(&mut self.pending)
                    .into_keys()
                    .collect::<Vec<_>>();
                if !ids.is_empty() {
                    self.emit(GeminiEvent::ToolCallCancellation {
                        ids,
                        turn_epoch: self.epoch,
                    })?;
                }
                self.emit(GeminiEvent::ServerContent {
                    content: json!({"interrupted": true}),
                    turn_epoch: self.epoch,
                })?;
            }
            suppress_calls = *interrupted;
            if !*interrupted {
                self.emit(GeminiEvent::ServerContent {
                    content: content.clone(),
                    turn_epoch: self.epoch,
                })?;
            } else if content["turnComplete"] == true {
                self.emit(GeminiEvent::ServerContent {
                    content: json!({"turnComplete": true}),
                    turn_epoch: self.epoch,
                })?;
                *interrupted = false;
            }
        }
        if let Some(ids) = value
            .pointer("/toolCallCancellation/ids")
            .and_then(Value::as_array)
        {
            let ids = ids
                .iter()
                .filter_map(Value::as_str)
                .filter(|id| self.pending.remove(*id).is_some())
                .map(str::to_owned)
                .collect::<Vec<_>>();
            if !ids.is_empty() {
                self.emit(GeminiEvent::ToolCallCancellation {
                    ids,
                    turn_epoch: self.epoch,
                })?;
            }
        }
        if !suppress_calls
            && let Some(calls) = value
                .pointer("/toolCall/functionCalls")
                .and_then(Value::as_array)
        {
            if calls.len() > 8 {
                return Err(ConnectionEnd::Protocol);
            }
            let mut available = Vec::new();
            let mut unavailable = Vec::new();
            for raw in calls {
                let call: ToolCall =
                    serde_json::from_value(raw.clone()).map_err(|_| ConnectionEnd::Protocol)?;
                if !valid_id(&call.id) || !valid_id(&call.name) || !call.args.is_object() {
                    return Err(ConnectionEnd::Protocol);
                }
                if self.seen.contains(&call.id) {
                    continue;
                }
                if self.seen.len() == 512 {
                    return Err(ConnectionEnd::Protocol);
                }
                self.seen.insert(call.id.clone());
                if self.declared.contains(&call.name) {
                    self.pending.insert(call.id.clone(), call.name.clone());
                    available.push(call);
                } else {
                    unavailable.push(ToolResponse {
                        id: call.id,
                        name: call.name,
                        response: json!({"error": "tool_unavailable"}),
                    });
                }
            }
            if !available.is_empty() {
                self.emit(GeminiEvent::ToolCall {
                    calls: available,
                    turn_epoch: self.epoch,
                })?;
            }
            if !unavailable.is_empty() {
                socket
                    .send_json(json!({"toolResponse": {"functionResponses": unavailable}}))
                    .await?;
            }
        }
        Ok(())
    }

    async fn send_command(
        &mut self,
        socket: &mut AsyncSocket,
        outgoing: Outgoing,
    ) -> CoreResult<()> {
        let frame = match outgoing {
            Outgoing::Text(text) => json!({"realtimeInput": {"text": text}}),
            Outgoing::Audio { data, mime_type } => {
                json!({"realtimeInput": {"audio": {"data": data, "mimeType": mime_type}}})
            }
            Outgoing::Binary(data) => {
                return socket
                    .send(Message::Binary(data.into()))
                    .await
                    .map_err(|_| disconnected());
            }
            Outgoing::ToolResponses(responses) => {
                let mut unique = BTreeSet::new();
                if responses.iter().any(|response| {
                    !unique.insert(&response.id)
                        || self.pending.get(&response.id) != Some(&response.name)
                }) {
                    return Err(conflict(
                        "Gemini Live tool call is missing, cancelled, or already answered",
                    ));
                }
                for response in &responses {
                    self.pending.remove(&response.id);
                }
                json!({"toolResponse": {"functionResponses": responses}})
            }
        };
        socket.send_json(frame).await.map_err(|_| disconnected())
    }
}

fn disconnected() -> CoreError {
    CoreError::retryable(
        ErrorCode::Unavailable,
        "Gemini Live transport is unavailable",
    )
}

// The workspace lock does not expose Stream/Sink extension traits to this crate.
// Reqwest handles the async HTTP/TLS upgrade; tokio-tungstenite's codec runs on
// the upgraded Tokio socket with nonblocking reads and writes.
enum Transport {
    Http {
        client: reqwest::Client,
        url: Url,
    },
    #[cfg(test)]
    Duplex {
        url: Url,
        streams: std::collections::VecDeque<tokio::io::DuplexStream>,
    },
}

impl Transport {
    async fn connect(&mut self) -> Result<AsyncSocket, ConnectionEnd> {
        match self {
            Self::Http { client, url } => AsyncSocket::connect(client, url.clone()).await,
            #[cfg(test)]
            Self::Duplex { url, streams } => {
                let stream = streams.pop_front().ok_or(ConnectionEnd::Lost)?;
                let (upgraded, _) = tokio_tungstenite::client_async(url.as_str(), stream)
                    .await
                    .map_err(|_| ConnectionEnd::Protocol)?;
                // The mock waits for the client's setup before sending any WebSocket frames.
                Ok(AsyncSocket::from_stream(upgraded.into_inner()))
            }
        }
    }
}

trait AsyncStream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> AsyncStream for T {}

type Socket = WebSocket<PollIo<Box<dyn AsyncStream>>>;

struct AsyncSocket(Socket);

impl AsyncSocket {
    async fn connect(client: &reqwest::Client, mut url: Url) -> Result<Self, ConnectionEnd> {
        let scheme = if url.scheme() == "wss" {
            "https"
        } else {
            "http"
        };
        url.set_scheme(scheme)
            .map_err(|_| ConnectionEnd::Protocol)?;
        let key = generate_key();
        let response = client
            .get(url)
            .header("Connection", "Upgrade")
            .header("Upgrade", "websocket")
            .header("Sec-WebSocket-Version", "13")
            .header("Sec-WebSocket-Key", &key)
            .send()
            .await
            .map_err(|_| ConnectionEnd::Lost)?;
        let has_token = |name| {
            response
                .headers()
                .get_all(name)
                .iter()
                .filter_map(|value| value.to_str().ok())
                .flat_map(|value| value.split(','))
                .any(|token| token.trim().eq_ignore_ascii_case("upgrade"))
        };
        let header = |name| {
            response
                .headers()
                .get(name)
                .and_then(|value| value.to_str().ok())
        };
        if response.status() != reqwest::StatusCode::SWITCHING_PROTOCOLS
            || !has_token("connection")
            || !header("upgrade").is_some_and(|value| value.eq_ignore_ascii_case("websocket"))
            || header("sec-websocket-accept") != Some(derive_accept_key(key.as_bytes()).as_str())
            || header("sec-websocket-extensions").is_some()
            || header("sec-websocket-protocol").is_some()
        {
            return Err(ConnectionEnd::Protocol);
        }
        let upgraded = response.upgrade().await.map_err(|_| ConnectionEnd::Lost)?;
        Ok(Self::from_stream(upgraded))
    }

    fn from_stream(stream: impl AsyncStream + 'static) -> Self {
        let options = WebSocketConfig::default()
            .max_message_size(Some(MAX_FRAME))
            .max_frame_size(Some(MAX_FRAME))
            .write_buffer_size(0)
            .max_write_buffer_size(MAX_FRAME * 2);
        Self(WebSocket::from_raw_socket(
            PollIo {
                stream: Box::new(stream),
                waker: None,
            },
            Role::Client,
            Some(options),
        ))
    }

    async fn read(&mut self) -> Result<Message, WsError> {
        self.poll(|socket| socket.read()).await
    }

    async fn send_json(&mut self, value: Value) -> Result<(), ConnectionEnd> {
        let raw = value.to_string();
        if raw.len() > MAX_FRAME {
            return Err(ConnectionEnd::Protocol);
        }
        self.send(Message::Text(raw.into())).await
    }

    async fn send(&mut self, message: Message) -> Result<(), ConnectionEnd> {
        tokio::time::timeout(WRITE_TIMEOUT, async {
            self.poll_once(|socket| socket.write(message))
                .await
                .map_err(|_| ConnectionEnd::Lost)?;
            self.poll(|socket| socket.flush())
                .await
                .map_err(|_| ConnectionEnd::Lost)
        })
        .await
        .map_err(|_| ConnectionEnd::Lost)?
    }

    async fn close(&mut self) {
        let _ = self.poll_once(|socket| socket.close(None)).await;
        let _ = self.poll(|socket| socket.flush()).await;
        while let Ok(message) = self.read().await {
            if matches!(message, Message::Close(_)) {
                let _ = self.poll(|socket| socket.flush()).await;
                break;
            }
        }
    }

    async fn poll<T>(
        &mut self,
        mut operation: impl FnMut(&mut Socket) -> Result<T, WsError>,
    ) -> Result<T, WsError> {
        poll_fn(|cx| {
            self.0.get_mut().waker = Some(cx.waker().clone());
            let result = operation(&mut self.0);
            self.0.get_mut().waker = None;
            match result {
                Err(WsError::Io(error)) if error.kind() == io::ErrorKind::WouldBlock => {
                    Poll::Pending
                }
                result => Poll::Ready(result),
            }
        })
        .await
    }

    // Tungstenite retains an accepted frame when its write reports WouldBlock.
    async fn poll_once(
        &mut self,
        operation: impl FnOnce(&mut Socket) -> Result<(), WsError>,
    ) -> Result<(), WsError> {
        let mut operation = Some(operation);
        poll_fn(|cx| {
            self.0.get_mut().waker = Some(cx.waker().clone());
            let result = operation.take().expect("poll once")(&mut self.0);
            self.0.get_mut().waker = None;
            match result {
                Err(WsError::Io(error)) if error.kind() == io::ErrorKind::WouldBlock => {
                    Poll::Ready(Ok(()))
                }
                result => Poll::Ready(result),
            }
        })
        .await
    }
}

struct PollIo<T> {
    stream: T,
    waker: Option<Waker>,
}

impl<T: AsyncRead + Unpin> Read for PollIo<T> {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        let mut buffer = ReadBuf::new(output);
        let mut cx = Context::from_waker(
            self.waker
                .as_ref()
                .expect("WebSocket always polled with a waker"),
        );
        result_from_poll(Pin::new(&mut self.stream).poll_read(&mut cx, &mut buffer))?;
        Ok(buffer.filled().len())
    }
}

impl<T: AsyncWrite + Unpin> Write for PollIo<T> {
    fn write(&mut self, input: &[u8]) -> io::Result<usize> {
        let mut cx = Context::from_waker(
            self.waker
                .as_ref()
                .expect("WebSocket always polled with a waker"),
        );
        result_from_poll(Pin::new(&mut self.stream).poll_write(&mut cx, input))
    }

    fn flush(&mut self) -> io::Result<()> {
        let mut cx = Context::from_waker(
            self.waker
                .as_ref()
                .expect("WebSocket always polled with a waker"),
        );
        result_from_poll(Pin::new(&mut self.stream).poll_flush(&mut cx))
    }
}

fn result_from_poll<T>(result: Poll<io::Result<T>>) -> io::Result<T> {
    match result {
        Poll::Ready(result) => result,
        Poll::Pending => Err(io::ErrorKind::WouldBlock.into()),
    }
}

#[cfg(test)]
mod tests;
