//! Host-native mobile mode. No profile, desktop services, IPC or TCP listeners.
pub(super) mod chat_host;
mod daemon;
mod launch;
mod projection;
mod pty;
mod session_meta;
mod summarizer;
mod terminal;

pub(super) use pty::terminal_command;

use std::collections::{BTreeMap, HashMap};
use std::env;
use std::future::Future;
use std::io::{self, Read};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::{
    push_wake::{PushWake, WakeEvent},
    tier_a::{Agents, Transcript},
    tier_f::Files,
};
use elo_mobile::auth::AuthService;
use elo_mobile::firewall::Command;
use elo_mobile::handlers::{
    Download, Endpoint, MobileHandlers, OpenedEntry, RequestContext, TerminalSubscription,
    UploadBody, approvals::MobileApprovals,
};
use elo_mobile::persistence::DeviceStore;
use elo_mobile::protocol::MOBILE_PROTOCOL;
use elo_mobile::relay::{bind_uplink_uds, serve_uplink_uds, uplink_uds::effective_uid};
use elo_mobile::{MobileServer, ServerConfig};
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde_json::{Value, json};
use tokio::sync::watch;
use tokio::time::timeout;

use crate::{BoxFuture, CORE_VERSION, io_error};
use session_meta::HostSessionMetaV1;
use summarizer::Summarizer;
use terminal::{Action, Terminal};

pub(super) fn owned_bytes(path: &Path, limit: u64, private: bool) -> io::Result<Vec<u8>> {
    let denied = || io::Error::from(io::ErrorKind::PermissionDenied);
    let entry = OpenedEntry::walk(
        path.parent().ok_or_else(denied)?,
        Path::new(path.file_name().ok_or_else(denied)?),
        false,
    )
    .map_err(|_| denied())?;
    let meta = entry.metadata;
    if !meta.is_file()
        || meta.uid() != effective_uid()
        || meta.len() > limit
        || (private && meta.mode() & 0o077 != 0)
    {
        return Err(denied());
    }
    let mut bytes = Vec::new();
    entry.file.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(denied());
    }
    Ok(bytes)
}

fn os_value(command: &str, args: &[&str]) -> Option<String> {
    let out = std::process::Command::new(command)
        .args(args)
        .output()
        .ok()?;
    let value = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    (out.status.success() && !value.is_empty()).then_some(value)
}

fn hostname() -> Option<String> {
    os_value("hostname", &[]).filter(|s| !s.eq_ignore_ascii_case("localhost"))
}

fn node_id(explicit: Option<String>) -> String {
    explicit
        .or_else(|| {
            let path = env::home_dir()?.join(".config/elo-uplink/config.json");
            let config: Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
            config["host_id"]
                .as_str()
                .filter(|v| !v.is_empty())
                .map(str::to_owned)
        })
        .unwrap_or_else(|| {
            hostname()
                .unwrap_or_else(|| format!("uplink-{}", effective_uid()))
                .chars()
                .take(128)
                .map(|c| {
                    if c.is_ascii_alphanumeric() || c == '-' {
                        c
                    } else {
                        '_'
                    }
                })
                .collect()
        })
}

pub(super) async fn serve(
    path: PathBuf,
    host: Option<String>,
    display_name: Option<String>,
    always_on: bool,
    roots: Vec<PathBuf>,
    shutdown: impl Future<Output = ()>,
) -> CoreResult<()> {
    let server = UplinkHost::local_named(node_id(host), display_name, always_on, roots)?.server;
    let listener = bind_uplink_uds(&path).map_err(io_error)?;
    let (stop, rx) = watch::channel(false);
    let serving = serve_uplink_uds(listener, server, rx);
    tokio::pin!(serving);
    tokio::select! {
        result = &mut serving => result,
        () = shutdown => {
            stop.send_replace(true);
            serving.await
        }
    }
    .map_err(io_error)
}

/// Assemble just the host-native handlers. No pairing data is read or persisted.
pub fn uplink_server(host_id: String, always_on: bool) -> CoreResult<MobileServer> {
    Ok(UplinkHost::local(host_id, always_on, vec![])?.server)
}

/// Local producers hold this handle. The UDS API can answer requests but
/// cannot enqueue approvals or choose a wake payload.
#[derive(Clone)]
pub struct UplinkHost {
    pub server: MobileServer,
    pub approvals: Arc<MobileApprovals>,
    wake: Option<PushWake>,
}

impl UplinkHost {
    pub fn local(host_id: String, always_on: bool, roots: Vec<PathBuf>) -> CoreResult<Self> {
        Self::local_named(host_id, None, always_on, roots)
    }

    fn local_named(
        host_id: String,
        display_name: Option<String>,
        always_on: bool,
        roots: Vec<PathBuf>,
    ) -> CoreResult<Self> {
        let home = match env::home_dir().filter(|p| p.is_dir()) {
            Some(path) => path,
            None => env::current_dir().map_err(io_error)?,
        };
        let wake = PushWake::from_home(&home).ok();
        Self::named(host_id, display_name, always_on, home, roots, wake)
    }

    pub fn new(
        host_id: String,
        always_on: bool,
        home: PathBuf,
        roots: Vec<PathBuf>,
        wake: Option<PushWake>,
    ) -> CoreResult<Self> {
        Self::named(host_id, None, always_on, home, roots, wake)
    }

    fn named(
        host_id: String,
        display_name: Option<String>,
        always_on: bool,
        home: PathBuf,
        roots: Vec<PathBuf>,
        wake: Option<PushWake>,
    ) -> CoreResult<Self> {
        if !elo_mobile::relay::valid_identifier(&host_id) {
            return Err(CoreError::invalid_argument("invalid uplink host ID"));
        }
        let store = DeviceStore::in_memory().map_err(|e| CoreError::internal(e.to_string()))?;
        let notify = wake.clone();
        let pending = Arc::new(tokio::sync::Notify::new());
        let changed = pending.clone();
        let approvals = Arc::new(MobileApprovals::default().with_pending_hook(move || {
            changed.notify_one();
            if let Some(client) = &notify {
                client.push_wake(WakeEvent::ApprovalNeeded);
            }
        }));
        let home = home.canonicalize().map_err(io_error)?;
        let address = hostname();
        let display_name = display_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| address.clone())
            .unwrap_or_else(|| host_id.clone());
        let address = address.unwrap_or_else(|| format!("uplink-{host_id}"));
        let username = os_value("id", &["-un"]).unwrap_or_else(|| effective_uid().to_string());
        let scoped = !roots.is_empty();
        let files = Files::new(roots.clone(), &home)?;
        let mut agents = Agents::new(
            home.clone(),
            approvals.clone(),
            scoped.then(|| files.clone()),
        );
        agents.chat_host.set_roots(roots)?;
        let meta = HostSessionMetaV1::new(&home, &host_id);
        let handlers = Arc::new(HostHandlers {
            summaries: Summarizer::new(&home, meta.clone(), pending.clone()),
            meta,
            home: home.clone(),
            host_id: host_id.clone(),
            display_name: display_name.clone(),
            address,
            username,
            always_on,
            terminals: Mutex::default(),
            discovery: tokio::sync::Mutex::default(),
            agents,
            files,
        });
        let server = MobileServer::new(
            ServerConfig {
                name: display_name,
                version: CORE_VERSION.into(),
                headless: true,
                host_id: Some(host_id.clone()),
                always_on: Some(always_on),
                min_compatible_protocol: Some(1),
                uplink_tier_t_only: true,
                ..Default::default()
            },
            Arc::new(AuthService::new(Arc::new(store))),
            handlers.clone(),
        );
        handlers.watch_chat_host(server.events().clone(), wake.clone());
        handlers.watch(server.events().clone(), pending);
        Ok(Self {
            server,
            approvals,
            wake,
        })
    }

    /// Await the one-shot phone decision. Cancellation and expiry deny it.
    pub async fn request_approval(&self, card: serde_json::Map<String, Value>) -> bool {
        self.approvals.request(card, std::future::pending()).await
    }

    pub fn push_wake(&self, event: WakeEvent) {
        if let Some(wake) = &self.wake {
            wake.push_wake(event);
        }
    }
}

struct Discovery {
    completed: Instant,
    tmux: Vec<Value>,
    daemons: Vec<daemon::Target>,
}

struct SessionSources {
    transcripts: Arc<Vec<Transcript>>,
    antigravity_titles: HashMap<String, String>,
}

impl SessionSources {
    fn lookup(&self, key: &str) -> (Option<&Transcript>, Option<&str>) {
        let transcript = self.transcripts.iter().find(|t| t.id == key);
        let native = self
            .antigravity_titles
            .get(key)
            .map(String::as_str)
            .or_else(|| transcript.and_then(|t| t.native_title.as_deref()));
        (transcript, native)
    }
}

struct HostHandlers {
    meta: Arc<HostSessionMetaV1>,
    summaries: Arc<Summarizer>,
    home: PathBuf,
    display_name: String,
    address: String,
    username: String,
    discovery: tokio::sync::Mutex<Option<Arc<Discovery>>>,
    host_id: String,
    always_on: bool,
    terminals: Mutex<BTreeMap<String, Terminal>>,
    files: Files,
    agents: Agents,
}

pub(super) fn random_id() -> io::Result<String> {
    let mut bytes = [0; 16];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(format!("{:032x}", u128::from_be_bytes(bytes)))
}

fn missing() -> CoreError {
    CoreError::not_found("terminal attachment expired")
}

fn dimensions(input: &Value) -> CoreResult<(u16, u16)> {
    let size = |key: &str| {
        input[key]
            .as_u64()
            .filter(|n| (2..=500).contains(n))
            .map(|v| v as u16)
            .ok_or_else(|| CoreError::invalid_argument("invalid terminal size"))
    };
    Ok((size("columns")?, size("rows")?))
}

fn session(id: &str, name: &str, kind: &str, dir: &str) -> Value {
    json!({"id":id, "remoteSessionID":id, "name":name, "kind":kind, "directory":dir, "state":"running"})
}

async fn tmux_sessions() -> Vec<Value> {
    let mut cmd = terminal_command("tmux");
    cmd.kill_on_drop(true)
        .args(["list-sessions", "-F",
            "#{session_name}\t#{session_path}\t#{@moshi_agent}\t#{@moshi_agent_session_id}\t#{@moshi_state}"]);
    let Ok(Ok(result)) = timeout(Duration::from_secs(2), cmd.output()).await else {
        return Vec::new();
    };
    if !result.status.success() {
        return Vec::new();
    }
    String::from_utf8_lossy(&result.stdout)
        .lines()
        .filter_map(|line| {
            let mut fields = line.split('\t');
            let name = fields.next().filter(|s| !s.is_empty())?;
            let mut row = session(&format!("tmux:{name}"), name, "tmux", fields.next()?);
            for key in ["agentType", "agentSessionID", "state"] {
                if let Some(value) = fields.next().filter(|v| !v.is_empty()) {
                    row[key] = json!(value);
                }
            }
            Some(row)
        })
        .collect()
}

impl HostHandlers {
    // Keep only discovery results. Live shells and pending approvals must be
    // projected on every response; Agents already caches its transcript index.
    async fn discover(&self) -> Arc<Discovery> {
        let mut cache = self.discovery.lock().await;
        if let Some(found) = &*cache
            && found.completed.elapsed() < Duration::from_secs(2)
        {
            return Arc::clone(found);
        }
        let (tmux, daemons) = tokio::join!(tmux_sessions(), daemon::discover(&self.home));
        let found = Arc::new(Discovery {
            completed: Instant::now(),
            tmux,
            daemons,
        });
        *cache = Some(Arc::clone(&found));
        found
    }

    async fn session_rows(&self) -> (Vec<Value>, SessionSources) {
        let (found, chats) = tokio::join!(self.discover(), self.agents.chat_host.list_cached());
        let mut sessions = found.tmux.clone();
        sessions.extend(found.daemons.iter().map(|target| target.session.clone()));
        for term in self.terminals.lock().unwrap().values() {
            if term.transport == "shell" && term.live() {
                sessions.push(session(&term.source, "Login shell", "shell", "~"));
            }
        }
        let transcripts = self.agents.project(&mut sessions).await;
        let antigravity_titles = self.agents.antigravity_titles(&sessions).await;
        projection::merge_chats(&mut sessions, chats);
        for session in &mut sessions {
            session["hostID"] = json!(self.host_id);
        }
        (
            sessions,
            SessionSources {
                transcripts,
                antigravity_titles,
            },
        )
    }

    async fn prompt(&self, owner: &str, input: Value) -> CoreResult<Value> {
        let text = input["text"]
            .as_str()
            .filter(|s| {
                !s.trim().is_empty()
                    && s.len() <= 32768
                    && !s.chars().any(|c| c.is_control() && c != '\n')
            })
            .ok_or_else(|| CoreError::invalid_argument("invalid prompt"))?;
        let id = super::tier_a::session_id(&input)?;
        let bound = self.binding(id).await;
        let target = self.agents.target(&input, bound.as_deref()).await?;
        let attached = self
            .terminals
            .lock()
            .unwrap()
            .values()
            .find(|t| t.source == target && t.owner == owner && t.live())
            .cloned();
        if let Some(term) = attached {
            term.send(Action::Write(format!("{text}\r"))).await?;
        } else if target.starts_with("daemon:") {
            let found = self.discover().await;
            let daemon = found
                .daemons
                .iter()
                .find(|d| d.session["id"] == target)
                .ok_or_else(missing)?;
            daemon.prompt(text).await.map_err(io_error)?;
        } else {
            let address = if target.starts_with('%') {
                target
            } else {
                let name = target.strip_prefix("tmux:").ok_or_else(missing)?;
                if !tmux_sessions().await.iter().any(|s| s["id"] == target) {
                    return Err(missing());
                }
                format!("={name}:")
            };
            // tmux's command parser also treats a trailing ';' in an argv
            // element as a separator. Hex keys keep all text literal.
            let mut cmd = terminal_command("tmux");
            cmd.kill_on_drop(true)
                .args(["send-keys", "-t", &address, "-H"])
                .args(text.bytes().map(|byte| format!("{byte:02x}")))
                .args([";", "send-keys", "-t", &address, "Enter"]);
            let result = timeout(Duration::from_secs(3), cmd.output())
                .await
                .map_err(|_| CoreError::new(ErrorCode::Timeout, "tmux timed out"))?
                .map_err(io_error)?;
            if !result.status.success() {
                return Err(missing());
            }
        }
        Ok(json!({"sent":true,"sessionId":id}))
    }

    fn owned(&self, owner: &str, id: &str) -> CoreResult<Terminal> {
        self.terminals
            .lock()
            .unwrap()
            .get(id)
            .filter(|term| term.owner == owner)
            .cloned()
            .ok_or_else(missing)
    }

    async fn open(&self, owner: &str, input: Value) -> CoreResult<Value> {
        let size = dimensions(&input)?;
        if input.get("hostID").is_some_and(|id| id != &self.host_id) {
            return Err(CoreError::not_found("unknown host"));
        }
        if ["sessionID", "tmuxSession"]
            .iter()
            .any(|key| input.get(*key).is_some_and(|value| !value.is_string()))
        {
            return Err(CoreError::invalid_argument("invalid terminal source"));
        }
        let requested = input["sessionID"].as_str().unwrap_or_default();
        let tmux = input["tmuxSession"]
            .as_str()
            .or_else(|| requested.strip_prefix("tmux:"));
        let source = match tmux {
            Some(name) => format!("tmux:{name}"),
            None => requested.to_owned(),
        };
        let existing = {
            let mut terminals = self.terminals.lock().unwrap();
            if terminals.len() >= 32 {
                terminals.retain(|_, term| term.live());
            }
            let found = terminals
                .values()
                .find(|term| {
                    term.owner == owner
                        && term.live()
                        && (term.source == source
                            || (matches!(source.as_str(), "" | "shell" | "new")
                                && input["generation"] == term.id))
                })
                .cloned();
            if found.is_none() && terminals.len() >= 32 {
                return Err(CoreError::new(
                    ErrorCode::Unavailable,
                    "terminal limit reached",
                ));
            }
            found
        };
        if let Some(term) = existing {
            term.send(Action::Resize(size)).await?;
            return term.opened(&input, true).await;
        }
        let id = random_id().map_err(io_error)?;
        let (source, transport, backend) = if source.starts_with("daemon:") {
            let found = self.discover().await;
            let target = found
                .daemons
                .iter()
                .find(|t| t.session["id"] == source)
                .ok_or_else(missing)?;
            (
                source,
                "moshi-daemon",
                terminal::Backend::Daemon(target.attach(size).await.map_err(io_error)?),
            )
        } else {
            let (source, transport, name) = match tmux {
                Some(name) if !name.is_empty() && !name.chars().any(char::is_control) => {
                    (source, "tmux", Some(name))
                }
                None if matches!(requested, "" | "shell" | "new") => (
                    format!("shell:{}", random_id().map_err(io_error)?),
                    "shell",
                    None,
                ),
                _ => return Err(missing()),
            };
            (
                source,
                transport,
                terminal::Backend::Pty(pty::Pty::open(name, size).map_err(io_error)?),
            )
        };
        let term = {
            let mut terminals = self.terminals.lock().unwrap();
            if terminals.len() >= 32 {
                return Err(CoreError::new(
                    ErrorCode::Unavailable,
                    "terminal limit reached",
                ));
            }
            let term = Terminal::start(id.clone(), owner.into(), source, transport, size, backend)?;
            terminals.insert(id, term.clone());
            term
        };
        term.opened(&input, false).await
    }

    async fn handle(&self, owner: &str, route: Endpoint, input: Value) -> CoreResult<Value> {
        if route == Endpoint::TerminalOpen {
            return self.open(owner, input).await;
        }
        let id = input["connectionID"].as_str().ok_or_else(missing)?;
        let term = self.owned(owner, id)?;
        match route {
            Endpoint::TerminalPoll => return term.poll(&input).await,
            Endpoint::TerminalScreen => return term.screen().await,
            Endpoint::TerminalResize => term.send(Action::Resize(dimensions(&input)?)).await?,
            Endpoint::TerminalWrite => {
                let data = input["data"]
                    .as_str()
                    .ok_or_else(|| CoreError::invalid_argument("terminal input"))?;
                term.send(Action::Write(data.to_owned())).await?;
            }
            Endpoint::TerminalClose => {
                self.terminals.lock().unwrap().remove(id);
                term.close();
            }
            _ => return Err(missing()),
        }
        Ok(json!({"ok":true}))
    }
}

impl MobileHandlers for HostHandlers {
    fn workspace<'a, 'f>(&'a self) -> BoxFuture<'f, CoreResult<Value>>
    where
        'a: 'f,
        Self: 'f,
    {
        Box::pin(async move {
            let (sessions, (stages, tasks)) = tokio::join!(self.sessions(), self.tasks());
            Ok(json!({
                "hosts":[{"id":self.host_id,"uplinkHostID":self.host_id,"name":self.display_name,
                    "isLocal":false,"online":true,"address":self.address,"username":self.username,"port":22}],
                "sessions": sessions, "stages":stages, "tasks":tasks,
            }))
        })
    }

    fn approvals(&self) -> Option<&MobileApprovals> {
        Some(&self.agents.approvals)
    }

    fn supports(&self, command: Command) -> bool {
        command.host_files()
            || command.host_agent()
            || matches!(
                command.name(),
                "mobile:health" | "mobile:server-info" | "mobile:sessions"
            )
    }

    fn command<'a, 'b, 'f>(
        &'a self,
        ctx: RequestContext<'b>,
        command: Command,
        input: Value,
    ) -> BoxFuture<'f, CoreResult<Value>>
    where
        'a: 'f,
        'b: 'f,
        Self: 'f,
    {
        Box::pin(async move {
            match command.name() {
                "mobile:sessions" => Ok(json!(self.sessions().await)),
                "mobile:agent-history" => self.agent_history(&input).await,
                "mobile:inbox" => Ok(self.inbox().await),
                "mobile:inbox-action" => self.inbox_action(&input).await,
                "mobile:session-title-set" => self.set_session_title(&input).await,
                "mobile:session-start" => self.start(&input).await,
                "mobile:session-resume" => self.resume(&input).await,
                name if command.host_agent() && name.starts_with("remote-chat:") => {
                    self.remote_chat(&name["remote-chat:".len()..], input).await
                }
                "mobile:session-chat" => {
                    let bound = self.binding(super::tier_a::session_id(&input)?).await;
                    self.agents.chat(input, bound.as_deref()).await
                }
                "mobile:session-chat-send" => self.prompt(ctx.device_id, input).await,
                "mobile:session-approval" | "mobile:session-approval-decide" => {
                    let bound = self.binding(super::tier_a::session_id(&input)?).await;
                    self.agents
                        .approval(
                            &input,
                            command.name() == "mobile:session-approval-decide",
                            bound.as_deref(),
                        )
                        .await
                }
                name if command.host_files() => self.files.command(name, input).await,
                "mobile:health" | "mobile:server-info" => {
                    let mut info = json!({
                        "hostId":self.host_id,"alwaysOn":self.always_on,"version":CORE_VERSION,
                        "protocol":MOBILE_PROTOCOL,"minCompatibleProtocol":1,
                    });
                    if command.name() == "mobile:server-info" {
                        // The snapshot lists authorized RPC names. This separate
                        // marker describes the runtime and is never dispatchable.
                        let health = self.agents.chat_host.health().await;
                        info["capabilities"] = if health["available"] == true {
                            json!(["remote-chat:host"])
                        } else {
                            json!([])
                        };
                        info["chatHost"] = health;
                    }
                    Ok(info)
                }
                _ => Err(CoreError::not_found("unsupported host command")),
            }
        })
    }

    fn supports_endpoint(&self, endpoint: Endpoint) -> bool {
        matches!(
            endpoint,
            Endpoint::FileDownload
                | Endpoint::FileUpload
                | Endpoint::TerminalOpen
                | Endpoint::TerminalPoll
                | Endpoint::TerminalWrite
                | Endpoint::TerminalResize
                | Endpoint::TerminalClose
                | Endpoint::TerminalScreen
        )
    }

    fn endpoint<'a, 'b, 'f>(
        &'a self,
        ctx: RequestContext<'b>,
        route: Endpoint,
        input: Value,
    ) -> BoxFuture<'f, CoreResult<Value>>
    where
        'a: 'f,
        'b: 'f,
        Self: 'f,
    {
        Box::pin(self.handle(ctx.device_id, route, input))
    }

    fn download<'a, 'b, 'f>(
        &'a self,
        _: RequestContext<'b>,
        input: Value,
    ) -> BoxFuture<'f, CoreResult<Download>>
    where
        'a: 'f,
        'b: 'f,
        Self: 'f,
    {
        Box::pin(self.files.download(input))
    }

    fn upload<'a, 'b, 'f>(
        &'a self,
        _: RequestContext<'b>,
        input: Value,
        body: UploadBody,
    ) -> BoxFuture<'f, CoreResult<Value>>
    where
        'a: 'f,
        'b: 'f,
        Self: 'f,
    {
        Box::pin(self.files.upload(input, body))
    }

    fn supports_terminal_stream(&self) -> bool {
        true
    }

    fn terminal_stream<'a, 'b, 'c, 'f>(
        &'a self,
        ctx: RequestContext<'b>,
        id: &'c str,
        cursor: u64,
        resync: bool,
    ) -> BoxFuture<'f, CoreResult<TerminalSubscription>>
    where
        'a: 'f,
        'b: 'f,
        'c: 'f,
        Self: 'f,
    {
        Box::pin(async move { self.owned(ctx.device_id, id)?.subscribe(cursor, resync) })
    }
}
