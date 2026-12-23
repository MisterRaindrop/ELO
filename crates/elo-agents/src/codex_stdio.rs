use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use async_trait::async_trait;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::process::Command;
use tokio::sync::oneshot;

use crate::harness::TurnRun;
use crate::model::{
    ApprovalDecision as Decision, ApprovalState, MessageRole, Prompt, TurnItem, cancelled,
    conflict, new_id, protocol, timeout,
};
use crate::stdio::{RpcFault, RpcHandler, StdioClient, WireFormat};

const RPC_TIMEOUT: Duration = Duration::from_secs(30);
const CANCEL_GRACE: Duration = Duration::from_secs(10);
const TURN_TIMEOUT: Duration = Duration::from_secs(60 * 60);

#[derive(Clone)]
pub struct CodexClient {
    transport: StdioClient,
}

impl CodexClient {
    pub fn command(cwd: &Path) -> Command {
        let mut command = Command::new("codex");
        command.args(["app-server", "--stdio"]).current_dir(cwd);
        command
    }

    pub fn spawn(command: Command, handler: Arc<dyn RpcHandler>) -> CoreResult<Self> {
        Ok(Self {
            transport: StdioClient::spawn(command, WireFormat::Codex, handler)?,
        })
    }

    pub fn from_io<R, W>(reader: R, writer: W, handler: Arc<dyn RpcHandler>) -> Self
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        Self {
            transport: StdioClient::from_io(reader, writer, WireFormat::Codex, handler),
        }
    }

    pub fn transport(&self) -> &StdioClient {
        &self.transport
    }

    pub async fn initialize(&self) -> CoreResult<Value> {
        let result = self.call("initialize", json!({
            "clientInfo": {"name":"elo", "title":"ELO", "version":env!("CARGO_PKG_VERSION")},
            "capabilities": {"experimentalApi": true},
        })).await?;
        self.transport.notify("initialized", json!({})).await?;
        Ok(result)
    }

    pub async fn call(&self, method: &str, params: Value) -> CoreResult<Value> {
        self.transport.request(method, params, RPC_TIMEOUT).await
    }
}

#[derive(Clone)]
pub struct CodexSession {
    client: CodexClient,
    handler: Arc<Handler>,
    thread_id: String,
}

impl CodexSession {
    pub async fn open(
        command: Command,
        params: Value,
        approval_timeout: Duration,
    ) -> CoreResult<Self> {
        let handler = Arc::new(Handler::new(approval_timeout));
        let client = CodexClient::spawn(command, handler.clone())?;
        Self::open_client(client, handler, params).await
    }

    pub async fn from_io<R, W>(
        reader: R,
        writer: W,
        params: Value,
        approval_timeout: Duration,
    ) -> CoreResult<Self>
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let handler = Arc::new(Handler::new(approval_timeout));
        let client = CodexClient::from_io(reader, writer, handler.clone());
        Self::open_client(client, handler, params).await
    }

    async fn open_client(
        client: CodexClient,
        handler: Arc<Handler>,
        params: Value,
    ) -> CoreResult<Self> {
        client.initialize().await?;
        let method = if params["threadId"].is_string() {
            "thread/resume"
        } else {
            "thread/start"
        };
        let opened = client.call(method, params).await?;
        let thread_id = opened["thread"]["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| protocol("Codex did not return a thread ID"))?
            .to_owned();
        handler.thread_id.set(thread_id.clone()).expect("set once");
        Ok(Self {
            client,
            handler,
            thread_id,
        })
    }

    pub fn remote_id(&self) -> &str {
        &self.thread_id
    }

    pub fn transport(&self) -> &StdioClient {
        self.client.transport()
    }

    pub async fn run(&self, run: TurnRun, prompt: Prompt) -> CoreResult<()> {
        if run.is_cancelled() {
            return Err(cancelled());
        }
        let mut input = Vec::new();
        if !prompt.text.is_empty() {
            input.push(json!({"type":"text","text":prompt.text,"text_elements":[]}));
        }
        input.extend(prompt.images.into_iter().map(|image| {
            json!({
                "type":"image", "url":format!("data:{};base64,{}", image.mime_type, image.data)
            })
        }));
        let (complete, mut completion) = oneshot::channel();
        {
            let mut active = self.handler.active.lock().unwrap();
            if active.is_some() {
                return Err(conflict("Codex already has an active turn"));
            }
            *active = Some(Active {
                run: run.clone(),
                remote_turn: None,
                complete: Some(complete),
            });
        }
        let _guard = ActiveGuard(&self.handler);
        let started = self
            .client
            .call(
                "turn/start",
                json!({"threadId":self.thread_id,"input":input}),
            )
            .await;
        let turn_id = match started {
            Ok(started) => started["turn"]["id"]
                .as_str()
                .filter(|id| !id.is_empty())
                .map(str::to_owned),
            Err(error) => {
                if matches!(error.code, ErrorCode::Timeout | ErrorCode::Unavailable) {
                    self.transport().shutdown().await;
                }
                return Err(error);
            }
        };
        let Some(turn_id) = turn_id else {
            self.transport().shutdown().await;
            return Err(protocol("Codex did not return a turn ID"));
        };
        let matches = self
            .handler
            .active
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .bind(&turn_id);
        if !matches {
            self.transport().shutdown().await;
            return Err(protocol("Codex reported inconsistent turn IDs"));
        }
        let result = tokio::select! {
            biased;
            result = &mut completion => return result.map_err(|_| protocol("Codex turn completion was lost"))?,
            error = self.transport().closed() => return Err(error),
            () = run.cancelled() => cancelled(),
            () = tokio::time::sleep(TURN_TIMEOUT) => timeout("Codex turn timed out"),
        };
        let interrupt = self.transport().request(
            "turn/interrupt",
            json!({"threadId":self.thread_id,"turnId":turn_id}),
            CANCEL_GRACE,
        );
        let graceful = tokio::time::timeout(CANCEL_GRACE, async {
            tokio::select! {
                biased;
                _ = &mut completion => true,
                reply = interrupt => {
                    if reply.is_ok() {
                        completion.await.is_ok()
                    } else {
                        false
                    }
                }
            }
        })
        .await
        .unwrap_or(false);
        if !graceful {
            self.transport().shutdown().await;
        }
        Err(result)
    }
}

struct Handler {
    thread_id: OnceLock<String>,
    active: Mutex<Option<Active>>,
    approval_timeout: Duration,
}

struct Active {
    run: TurnRun,
    remote_turn: Option<String>,
    complete: Option<oneshot::Sender<CoreResult<()>>>,
}

impl Active {
    fn bind(&mut self, id: &str) -> bool {
        self.remote_turn.get_or_insert_with(|| id.to_owned()) == id
    }
}

struct ActiveGuard<'a>(&'a Handler);
impl Drop for ActiveGuard<'_> {
    fn drop(&mut self) {
        self.0.active.lock().unwrap().take();
    }
}

impl Handler {
    fn new(approval_timeout: Duration) -> Self {
        Self {
            thread_id: OnceLock::new(),
            active: Mutex::new(None),
            approval_timeout,
        }
    }

    fn matches_thread(&self, params: &Value) -> bool {
        self.thread_id
            .get()
            .is_some_and(|id| params["threadId"].as_str() == Some(id.as_str()))
    }
}

#[async_trait]
impl RpcHandler for Handler {
    fn notification(&self, method: &str, params: Value) {
        if !self.matches_thread(&params) {
            return;
        }
        let mut active = self.active.lock().unwrap();
        let Some(active) = active.as_mut() else {
            return;
        };
        let turn_id = params["turnId"]
            .as_str()
            .or_else(|| params["turn"]["id"].as_str());
        if active.complete.is_none() || turn_id.is_some_and(|id| !active.bind(id)) {
            return;
        }
        match method {
            "turn/completed" => {
                record_turn_items(&active.run, &params["turn"]);
                let turn = &params["turn"];
                let result = match turn["status"].as_str() {
                    Some("completed") => Ok(()),
                    Some("interrupted" | "cancelled") => Err(cancelled()),
                    Some("failed") => Err(protocol(
                        turn["error"]["message"]
                            .as_str()
                            .unwrap_or("Codex turn failed"),
                    )),
                    _ => Err(protocol("Codex reported an unknown terminal turn status")),
                };
                let _ = active.complete.take().unwrap().send(result);
            }
            "item/started" | "item/completed" => {
                record_item(&active.run, &params["item"], method == "item/completed")
            }
            "item/agentMessage/delta"
            | "item/reasoning/summaryTextDelta"
            | "item/reasoning/textDelta" => {
                if let (Some(id), Some(delta)) =
                    (params["itemId"].as_str(), params["delta"].as_str())
                {
                    active.run.append_text(
                        &format!("codex:{id}"),
                        delta,
                        method != "item/agentMessage/delta",
                    );
                }
            }
            "turn/diff/updated" => {
                if let Some(diff) = params["diff"].as_str() {
                    active.run.put(TurnItem::Diff {
                        id: "codex:turn-diff".to_owned(),
                        diff: diff.to_owned(),
                    });
                }
            }
            "item/fileChange/patchUpdated" => {
                record_file_diff(&active.run, &params["itemId"], &params["changes"])
            }
            "error" if params["willRetry"] == true => {
                if let Some(message) = params["error"]["message"].as_str() {
                    active.run.put(TurnItem::Error {
                        id: new_id(),
                        error: CoreError::retryable(ErrorCode::Unavailable, message),
                    });
                }
            }
            _ => {}
        }
    }

    async fn request(&self, method: &str, params: Value) -> Result<Value, RpcFault> {
        let (once, session, deny, cancellation, permission) = match method {
            "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => (
                "accept",
                Some("acceptForSession"),
                "decline",
                "cancel",
                false,
            ),
            "execCommandApproval" | "applyPatchApproval" => (
                "approved",
                Some("approved_for_session"),
                "denied",
                "abort",
                false,
            ),
            "item/permissions/requestApproval" => (
                "accept",
                Some("acceptForSession"),
                "decline",
                "cancel",
                true,
            ),
            _ => return Err(RpcFault::method_not_found(method)),
        };
        let run = {
            let mut active = self.active.lock().unwrap();
            active
                .as_mut()
                .filter(|active| self.matches_thread(&params) && active.complete.is_some())
                .and_then(|active| {
                    if let Some(turn_id) = params["turnId"].as_str()
                        && !active.bind(turn_id)
                    {
                        return None;
                    }
                    Some(active.run.clone())
                })
        };
        let available = |decision: &str| {
            params["availableDecisions"]
                .as_array()
                .is_none_or(|options| options.iter().any(|option| option == decision))
        };
        let mut decisions = Vec::new();
        if available(once) {
            decisions.push(Decision::Approve);
        }
        if session.is_some_and(available) {
            decisions.push(Decision::ApproveForSession);
        }
        decisions.push(Decision::Deny);
        let state = if let Some(run) = run {
            run.request_approval(method, params.clone(), decisions, self.approval_timeout)
                .await
        } else {
            ApprovalState::Cancelled
        };
        let resolved = match state {
            ApprovalState::Resolved {
                decision: Decision::Approve,
            } => once,
            ApprovalState::Resolved {
                decision: Decision::ApproveForSession,
            } => session.unwrap_or(once),
            ApprovalState::Resolved {
                decision: Decision::Deny,
            } => deny,
            _ => cancellation,
        };
        if permission {
            let session_grant = session == Some(resolved);
            let permissions = if resolved == once || session_grant {
                params["permissions"].clone()
            } else {
                json!({})
            };
            let scope = if session_grant { "session" } else { "turn" };
            Ok(json!({"permissions":permissions, "scope":scope}))
        } else {
            Ok(json!({"decision":resolved}))
        }
    }
}

fn record_turn_items(run: &TurnRun, turn: &Value) {
    if let Some(items) = turn["items"].as_array() {
        for item in items {
            record_item(run, item, true);
        }
    }
}

fn record_item(run: &TurnRun, item: &Value, completed: bool) {
    let Some(remote_id) = item["id"].as_str() else {
        return;
    };
    let id = format!("codex:{remote_id}");
    match item["type"].as_str() {
        Some("agentMessage" | "plan") => {
            if let Some(text) = item["text"].as_str().filter(|text| !text.is_empty()) {
                run.put(TurnItem::Message {
                    id,
                    role: MessageRole::Assistant,
                    text: text.to_owned(),
                    images: Vec::new(),
                });
            }
        }
        Some("reasoning") => {
            let text = ["summary", "content"]
                .iter()
                .filter_map(|field| item[field].as_array())
                .flatten()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join("\n");
            if !text.is_empty() {
                run.put(TurnItem::Reasoning { id, text });
            }
        }
        Some("fileChange") => record_file_diff(run, &item["id"], &item["changes"]),
        Some(
            kind @ ("commandExecution"
            | "mcpToolCall"
            | "dynamicToolCall"
            | "webSearch"
            | "collabToolCall"
            | "collabAgentToolCall"),
        ) => {
            let (name, arguments) = match kind {
                "commandExecution" => (
                    "command",
                    json!({"command":item["command"],"cwd":item["cwd"]}),
                ),
                _ => (
                    item["tool"].as_str().unwrap_or(kind),
                    item["arguments"].clone(),
                ),
            };
            run.put(TurnItem::ToolCall {
                id: id.clone(),
                name: name.to_owned(),
                arguments,
            });
            if completed {
                let output = item["aggregatedOutput"]
                    .as_str()
                    .map(|output| json!(output))
                    .or_else(|| item.get("result").cloned())
                    .unwrap_or_else(|| item.clone());
                let failed = matches!(
                    item["status"].as_str(),
                    Some("failed" | "declined" | "cancelled")
                ) || item["exitCode"].as_i64().is_some_and(|code| code != 0);
                run.put(TurnItem::ToolResult {
                    id: format!("{id}:result"),
                    call_id: id,
                    output,
                    failed,
                });
            }
        }
        _ => {}
    }
}

fn record_file_diff(run: &TurnRun, id: &Value, changes: &Value) {
    let (Some(id), Some(changes)) = (id.as_str(), changes.as_array()) else {
        return;
    };
    let diff = changes
        .iter()
        .filter_map(|change| change["diff"].as_str())
        .collect::<Vec<_>>()
        .join("\n");
    if !diff.is_empty() {
        run.put(TurnItem::Diff {
            id: format!("codex:{id}"),
            diff,
        });
    }
}
