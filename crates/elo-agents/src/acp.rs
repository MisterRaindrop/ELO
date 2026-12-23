use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use async_trait::async_trait;
use elo_protocol::error::{CoreResult, ErrorCode};
use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::process::Command;

use crate::harness::TurnRun;
use crate::model::{
    ApprovalDecision as Decision, ApprovalState, Prompt, TurnItem, cancelled, conflict, new_id,
    protocol,
};
use crate::stdio::{RpcFault, RpcHandler, StdioClient, WireFormat};

const RPC_TIMEOUT: Duration = Duration::from_secs(30);
const PROMPT_TIMEOUT: Duration = Duration::from_secs(60 * 60);
const CANCEL_GRACE: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Copy, Default)]
pub struct ToolCapabilities {
    pub read_text_file: bool,
    pub write_text_file: bool,
    pub terminal: bool,
}

/// The caller supplies workspace-aware implementations and authorization for these operations.
#[async_trait]
pub trait AcpToolBridge: Send + Sync + 'static {
    fn capabilities(&self) -> ToolCapabilities;
    async fn call(&self, method: &str, params: Value) -> Result<Value, RpcFault>;
}

#[derive(Clone)]
pub struct AcpClient {
    transport: StdioClient,
}

impl AcpClient {
    pub fn spawn(command: Command, handler: Arc<dyn RpcHandler>) -> CoreResult<Self> {
        Ok(Self {
            transport: StdioClient::spawn(command, WireFormat::JsonRpc2, handler)?,
        })
    }

    pub fn from_io<R, W>(reader: R, writer: W, handler: Arc<dyn RpcHandler>) -> Self
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        Self {
            transport: StdioClient::from_io(reader, writer, WireFormat::JsonRpc2, handler),
        }
    }

    pub fn transport(&self) -> &StdioClient {
        &self.transport
    }

    pub async fn initialize(&self, capabilities: ToolCapabilities) -> CoreResult<Value> {
        let result = self.call("initialize", json!({
            "protocolVersion":1,
            "clientInfo":{"name":"elo","title":"ELO","version":env!("CARGO_PKG_VERSION")},
            "clientCapabilities":{
                "fs":{"readTextFile":capabilities.read_text_file,"writeTextFile":capabilities.write_text_file},
                "terminal":capabilities.terminal,
            }
        })).await?;
        if result["protocolVersion"] != 1 {
            return Err(protocol(
                "Agent returned an unsupported ACP protocol version",
            ));
        }
        Ok(result)
    }

    pub async fn call(&self, method: &str, params: Value) -> CoreResult<Value> {
        self.transport.request(method, params, RPC_TIMEOUT).await
    }
}

#[derive(Clone)]
pub struct AcpSession {
    client: AcpClient,
    handler: Arc<Handler>,
    id: String,
}

#[derive(Debug, Clone)]
pub struct AcpSessionOptions {
    pub cwd: std::path::PathBuf,
    pub mcp_servers: Vec<Value>,
    pub auth_method_id: Option<String>,
    pub approval_timeout: Duration,
}

impl AcpSessionOptions {
    pub fn new(cwd: impl AsRef<Path>) -> Self {
        Self {
            cwd: cwd.as_ref().to_owned(),
            mcp_servers: Vec::new(),
            auth_method_id: None,
            approval_timeout: Duration::from_secs(120),
        }
    }
}

impl AcpSession {
    pub async fn open(
        command: Command,
        options: AcpSessionOptions,
        bridge: Option<Arc<dyn AcpToolBridge>>,
    ) -> CoreResult<Self> {
        let handler = Arc::new(Handler::new(options.approval_timeout, bridge));
        let client = AcpClient::spawn(command, handler.clone())?;
        Self::open_client(client, handler, options).await
    }

    pub async fn from_io<R, W>(
        reader: R,
        writer: W,
        options: AcpSessionOptions,
        bridge: Option<Arc<dyn AcpToolBridge>>,
    ) -> CoreResult<Self>
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let handler = Arc::new(Handler::new(options.approval_timeout, bridge));
        let client = AcpClient::from_io(reader, writer, handler.clone());
        Self::open_client(client, handler, options).await
    }

    async fn open_client(
        client: AcpClient,
        handler: Arc<Handler>,
        options: AcpSessionOptions,
    ) -> CoreResult<Self> {
        client.initialize(handler.capabilities).await?;
        if let Some(method) = options.auth_method_id {
            client
                .call("authenticate", json!({"methodId":method}))
                .await?;
        }
        let cwd = options
            .cwd
            .to_str()
            .filter(|_| options.cwd.is_absolute())
            .ok_or_else(|| {
                crate::CoreError::invalid_argument(
                    "ACP requires an absolute UTF-8 working directory",
                )
            })?;
        let opened = client
            .call(
                "session/new",
                json!({"cwd":cwd,"mcpServers":options.mcp_servers}),
            )
            .await?;
        let id = opened["sessionId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| protocol("ACP agent did not return a session ID"))?
            .to_owned();
        handler.session_id.set(id.clone()).expect("set once");
        Ok(Self {
            client,
            handler,
            id,
        })
    }

    pub fn remote_id(&self) -> &str {
        &self.id
    }

    pub fn transport(&self) -> &StdioClient {
        self.client.transport()
    }

    pub async fn run(&self, run: TurnRun, prompt: Prompt) -> CoreResult<()> {
        if run.is_cancelled() {
            return Err(cancelled());
        }
        let mut blocks = Vec::new();
        if !prompt.text.is_empty() {
            blocks.push(json!({"type":"text","text":prompt.text}));
        }
        blocks.extend(prompt.images.into_iter().map(|image| {
            json!({
                "type":"image","mimeType":image.mime_type,"data":image.data
            })
        }));
        {
            let mut active = self.handler.active.lock().unwrap();
            if active.is_some() {
                return Err(conflict("ACP session already has an active prompt"));
            }
            *active = Some(Active {
                run: run.clone(),
                text_item: None,
            });
        }
        let _guard = ActiveGuard(&self.handler);
        let request = self.transport().request(
            "session/prompt",
            json!({"sessionId":self.id,"prompt":blocks}),
            PROMPT_TIMEOUT,
        );
        tokio::pin!(request);
        let result = tokio::select! {
            biased;
            reply = &mut request => reply,
            () = run.cancelled() => {
                if self.transport().notify("session/cancel", json!({"sessionId":self.id})).await.is_err()
                    || tokio::time::timeout(CANCEL_GRACE, request).await.is_err()
                {
                    self.transport().shutdown().await;
                }
                return Err(cancelled());
            }
        };
        if result
            .as_ref()
            .is_err_and(|error| error.code == ErrorCode::Timeout)
        {
            self.transport().shutdown().await;
        }
        match result?["stopReason"].as_str() {
            Some("cancelled") => Err(cancelled()),
            Some("end_turn" | "max_tokens" | "max_turn_requests" | "refusal") => Ok(()),
            _ => Err(protocol("ACP agent returned an unknown prompt stop reason")),
        }
    }
}

struct Handler {
    session_id: OnceLock<String>,
    active: Mutex<Option<Active>>,
    approval_timeout: Duration,
    bridge: Option<Arc<dyn AcpToolBridge>>,
    capabilities: ToolCapabilities,
}

struct Active {
    run: TurnRun,
    text_item: Option<(bool, String)>,
}

struct ActiveGuard<'a>(&'a Handler);
impl Drop for ActiveGuard<'_> {
    fn drop(&mut self) {
        self.0.active.lock().unwrap().take();
    }
}

impl Handler {
    fn new(approval_timeout: Duration, bridge: Option<Arc<dyn AcpToolBridge>>) -> Self {
        let capabilities = bridge
            .as_ref()
            .map(|bridge| bridge.capabilities())
            .unwrap_or_default();
        Self {
            session_id: OnceLock::new(),
            active: Mutex::new(None),
            approval_timeout,
            bridge,
            capabilities,
        }
    }

    fn matches(&self, params: &Value) -> bool {
        self.session_id
            .get()
            .is_some_and(|id| params["sessionId"].as_str() == Some(id.as_str()))
    }

    fn accepts_tool(&self, method: &str) -> bool {
        match method {
            "fs/read_text_file" => self.capabilities.read_text_file,
            "fs/write_text_file" => self.capabilities.write_text_file,
            "terminal/create"
            | "terminal/output"
            | "terminal/release"
            | "terminal/wait_for_exit"
            | "terminal/kill" => self.capabilities.terminal,
            _ => false,
        }
    }
}

#[async_trait]
impl RpcHandler for Handler {
    fn notification(&self, method: &str, params: Value) {
        if method != "session/update" || !self.matches(&params) {
            return;
        }
        let mut active = self.active.lock().unwrap();
        let Some(active) = active.as_mut() else {
            return;
        };
        let update = &params["update"];
        match update["sessionUpdate"].as_str() {
            Some(kind @ ("agent_message_chunk" | "agent_thought_chunk" | "thought_chunk")) => {
                if let Some(text) = update["content"]["text"].as_str() {
                    let reasoning = kind != "agent_message_chunk";
                    if active
                        .text_item
                        .as_ref()
                        .is_none_or(|(was_reasoning, _)| *was_reasoning != reasoning)
                    {
                        active.text_item = Some((reasoning, new_id()));
                    }
                    active
                        .run
                        .append_text(&active.text_item.as_ref().unwrap().1, text, reasoning);
                }
            }
            Some("tool_call" | "tool_call_update") => {
                active.text_item = None;
                let Some(call_id) = update["toolCallId"].as_str() else {
                    return;
                };
                let id = format!("acp:{call_id}");
                if update["sessionUpdate"] == "tool_call" {
                    active.run.put(TurnItem::ToolCall {
                        id: id.clone(),
                        name: update["title"]
                            .as_str()
                            .or(update["kind"].as_str())
                            .unwrap_or("Tool")
                            .to_owned(),
                        arguments: update
                            .get("rawInput")
                            .unwrap_or(&update["locations"])
                            .clone(),
                    });
                }
                if matches!(update["status"].as_str(), Some("completed" | "failed")) {
                    active.run.put(TurnItem::ToolResult {
                        id: format!("{id}:result"),
                        call_id: id.clone(),
                        output: update
                            .get("rawOutput")
                            .unwrap_or(&update["content"])
                            .clone(),
                        failed: update["status"] == "failed",
                    });
                }
                if let Some(blocks) = update["content"].as_array() {
                    for (index, block) in blocks.iter().enumerate() {
                        if block["type"] == "diff" {
                            let diff = format!(
                                "--- {}\n+++ {}\n-{}\n+{}",
                                block["path"].as_str().unwrap_or_default(),
                                block["path"].as_str().unwrap_or_default(),
                                block["oldText"]
                                    .as_str()
                                    .unwrap_or_default()
                                    .replace('\n', "\n-"),
                                block["newText"]
                                    .as_str()
                                    .unwrap_or_default()
                                    .replace('\n', "\n+")
                            );
                            active.run.put(TurnItem::Diff {
                                id: format!("{id}:diff:{index}"),
                                diff,
                            });
                        }
                    }
                }
            }
            _ => {}
        }
    }

    async fn request(&self, method: &str, params: Value) -> Result<Value, RpcFault> {
        if method != "session/request_permission" {
            if let Some(bridge) = &self.bridge
                && self.accepts_tool(method)
            {
                if !self.matches(&params) {
                    return Err(RpcFault::new(-32602, "Unknown ACP session"));
                }
                return bridge.call(method, params).await;
            }
            return Err(RpcFault::method_not_found(method));
        }
        let cancelled = || json!({"outcome":{"outcome":"cancelled"}});
        if !self.matches(&params) {
            return Ok(cancelled());
        }
        let run = self
            .active
            .lock()
            .unwrap()
            .as_ref()
            .map(|active| active.run.clone());
        let Some(run) = run else {
            return Ok(cancelled());
        };
        let options = params["options"].as_array().map_or(&[][..], Vec::as_slice);
        let option = |kind: &str| {
            options.iter().find_map(|option| {
                if option["kind"] == kind {
                    option["optionId"].as_str()
                } else {
                    None
                }
            })
        };
        let once = option("allow_once");
        // ACP leaves the scope and lifetime of remembered options to the agent.
        let reject = option("reject_once");
        let mut decisions = Vec::new();
        if once.is_some() {
            decisions.push(Decision::Approve);
        }
        decisions.push(Decision::Deny);
        let state = run
            .request_approval(method, params.clone(), decisions, self.approval_timeout)
            .await;
        let selected = match state {
            ApprovalState::Resolved {
                decision: Decision::Approve,
            } => once,
            ApprovalState::Resolved {
                decision: Decision::Deny,
            } => reject,
            _ => None,
        };
        Ok(selected
            .map(|id| json!({"outcome":{"outcome":"selected","optionId":id}}))
            .unwrap_or_else(cancelled))
    }
}
