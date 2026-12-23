mod support;

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use elo_agents::acp::{AcpSession, AcpSessionOptions, AcpToolBridge, ToolCapabilities};
use elo_agents::codex_stdio::CodexSession;
use elo_agents::harness::Harness;
use elo_agents::model::{ApprovalDecision, Prompt, ThreadBackend, TurnItem, TurnStatus};
use elo_agents::stdio::{NoopHandler, RpcFault, StdioClient, WireFormat};
use elo_protocol::error::ErrorCode;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream, ReadHalf, WriteHalf};

use support::{finished, pending};

struct FakeAgent {
    input: BufReader<ReadHalf<DuplexStream>>,
    output: WriteHalf<DuplexStream>,
    versioned: bool,
}

impl FakeAgent {
    fn connect(versioned: bool) -> (DuplexStream, Self) {
        let (client, agent) = tokio::io::duplex(64 * 1024);
        let (input, output) = tokio::io::split(agent);
        (
            client,
            Self {
                input: BufReader::new(input),
                output,
                versioned,
            },
        )
    }

    async fn receive(&mut self) -> Value {
        let mut line = String::new();
        let bytes = tokio::time::timeout(Duration::from_secs(3), self.input.read_line(&mut line))
            .await
            .expect("client frame before deadline")
            .unwrap();
        assert_ne!(bytes, 0);
        let value: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(
            value.get("jsonrpc").map(|version| version == "2.0"),
            self.versioned.then_some(true)
        );
        value
    }

    async fn method(&mut self, method: &str) -> Value {
        let frame = self.receive().await;
        assert_eq!(frame["method"], method);
        frame
    }

    async fn send(&mut self, mut frame: Value) {
        if self.versioned {
            frame["jsonrpc"] = json!("2.0");
        }
        self.output
            .write_all(format!("{frame}\n").as_bytes())
            .await
            .unwrap();
    }

    async fn reply(&mut self, request: &Value, result: Value) {
        self.send(json!({"id":request["id"],"result":result})).await;
    }

    async fn notice(&mut self, method: &str, params: Value) {
        self.send(json!({"method":method,"params":params})).await;
    }
}

#[tokio::test]
async fn codex_initializes_completes_turn_and_gets_session_approval() {
    let (io, mut agent) = FakeAgent::connect(false);
    let remote = tokio::spawn(async move {
        let init = agent.method("initialize").await;
        assert_eq!(init["params"]["clientInfo"]["name"], "elo");
        agent.reply(&init, json!({"userAgent":"mock"})).await;
        agent.method("initialized").await;
        let open = agent.method("thread/start").await;
        agent
            .reply(&open, json!({"thread":{"id":"remote-thread"}}))
            .await;
        let turn = agent.method("turn/start").await;
        assert_eq!(turn["params"]["input"][0]["text"], "use tool");
        agent
            .reply(&turn, json!({"turn":{"id":"remote-turn"}}))
            .await;
        agent
            .notice(
                "turn/started",
                json!({"threadId":"remote-thread","turn":{"id":"remote-turn"}}),
            )
            .await;
        agent
            .notice(
                "item/agentMessage/delta",
                json!({
                    "threadId":"foreign","turnId":"remote-turn","itemId":"message","delta":"ignored"
                }),
            )
            .await;
        agent.notice("item/reasoning/summaryTextDelta", json!({
            "threadId":"remote-thread","turnId":"remote-turn","itemId":"reason","delta":"thinking"
        })).await;
        agent.notice("item/started", json!({
            "threadId":"remote-thread","turnId":"remote-turn",
            "item":{"id":"command","type":"commandExecution","command":"echo hello","cwd":"/workspace"}
        })).await;
        agent
            .send(json!({
                "id":"reverse:1","method":"item/commandExecution/requestApproval","params":{
                    "threadId":"remote-thread","turnId":"remote-turn","itemId":"command",
                    "availableDecisions":["accept","acceptForSession","decline"]
                }
            }))
            .await;
        let approved = agent.receive().await;
        assert_eq!(approved["id"], "reverse:1");
        assert_eq!(approved["result"]["decision"], "acceptForSession");
        agent.notice("item/completed", json!({
            "threadId":"remote-thread","turnId":"remote-turn","item":{
                "id":"command","type":"commandExecution","command":"echo hello","aggregatedOutput":"hello","exitCode":0
            }
        })).await;
        agent
            .notice(
                "turn/diff/updated",
                json!({"threadId":"remote-thread","turnId":"remote-turn","diff":"+hello"}),
            )
            .await;
        for delta in ["It's ", "done"] {
            agent.notice("item/agentMessage/delta", json!({
                "threadId":"remote-thread","turnId":"remote-turn","itemId":"message","delta":delta
            })).await;
        }
        agent.notice("turn/completed", json!({
            "threadId":"remote-thread","turn":{"id":"remote-turn","status":"completed","items":[]}
        })).await;
    });
    let (r, w) = tokio::io::split(io);
    let session = CodexSession::from_io(r, w, json!({}), Duration::from_secs(3))
        .await
        .unwrap();
    let harness = Harness::default();
    let thread = harness
        .create_thread(
            ThreadBackend::Codex,
            "codex".into(),
            Some(session.remote_id().into()),
            None,
        )
        .unwrap();
    let prompt = Prompt::text("use tool");
    let (turn, run) = harness.begin(&thread.id, prompt.clone()).unwrap();
    run.launch({
        let run = run.clone();
        async move { session.run(run, prompt).await }
    });
    let approval = pending(&harness, &thread.id).await;
    harness
        .resolve_approval(&approval.id, ApprovalDecision::ApproveForSession)
        .unwrap();
    let turn = finished(&harness, &turn.id).await;
    assert_eq!(turn.status, TurnStatus::Completed, "{:?}", turn.items);
    assert!(
        turn.items
            .iter()
            .any(|item| matches!(item, TurnItem::Reasoning { text, .. } if text == "thinking"))
    );
    assert!(
        turn.items
            .iter()
            .any(|item| matches!(item, TurnItem::Diff { diff, .. } if diff == "+hello"))
    );
    assert!(turn.items.iter().any(|item| matches!(item, TurnItem::ToolResult { output, failed: false, .. } if output == "hello")));
    assert!(
        turn.items
            .iter()
            .any(|item| matches!(item, TurnItem::Message { text, .. } if text == "It's done"))
    );
    remote.await.unwrap();
}

struct Bridge;

#[async_trait]
impl AcpToolBridge for Bridge {
    fn capabilities(&self) -> ToolCapabilities {
        ToolCapabilities {
            read_text_file: true,
            terminal: true,
            ..Default::default()
        }
    }

    async fn call(&self, method: &str, params: Value) -> Result<Value, RpcFault> {
        assert_eq!(params["sessionId"], "session");
        match method {
            "fs/read_text_file" => Ok(json!({"content":"file contents"})),
            "terminal/create" => Ok(json!({"terminalId":"mock-terminal"})),
            _ => Err(RpcFault::method_not_found(method)),
        }
    }
}

#[tokio::test]
async fn acp_prompts_bridges_tools_approves_permissions_and_cancels_next_turn() {
    let (io, mut agent) = FakeAgent::connect(true);
    let (second_started, second_ready) = tokio::sync::oneshot::channel();
    let remote = tokio::spawn(async move {
        let init = agent.method("initialize").await;
        assert_eq!(init["params"]["protocolVersion"], 1);
        assert_eq!(
            init["params"]["clientCapabilities"]["fs"]["readTextFile"],
            true
        );
        assert_eq!(init["params"]["clientCapabilities"]["terminal"], true);
        agent.reply(&init, json!({"protocolVersion":1})).await;
        let open = agent.method("session/new").await;
        assert_eq!(open["params"]["mcpServers"], json!([]));
        agent.reply(&open, json!({"sessionId":"session"})).await;
        let turn = agent.method("session/prompt").await;
        assert_eq!(turn["params"]["prompt"][0]["text"], "read file");
        agent.notice("session/update", json!({
            "sessionId":"session","update":{"sessionUpdate":"tool_call","toolCallId":"tool1","title":"Read"}
        })).await;
        agent
            .send(
                json!({"id":3,"method":"session/request_permission","params":{
                    "sessionId":"session","toolCall":{"toolCallId":"tool1"},"options":[
                        {"optionId":"yes","kind":"allow_once","name":"Allow"},
                        {"optionId":"no","kind":"reject_once","name":"Deny"}
                    ]
                }}),
            )
            .await;
        let response = agent.receive().await;
        assert_eq!(response["id"], 3);
        assert_eq!(response["result"]["outcome"]["optionId"], "yes");
        agent.send(json!({"id":"fs-1","method":"fs/read_text_file","params":{"sessionId":"session","path":"/file"}})).await;
        assert_eq!(agent.receive().await["result"]["content"], "file contents");
        agent.send(json!({"id":"term-1","method":"terminal/create","params":{"sessionId":"session","command":"echo"}})).await;
        assert_eq!(
            agent.receive().await["result"]["terminalId"],
            "mock-terminal"
        );
        agent.send(json!({"id":"fs-2","method":"fs/write_text_file","params":{"sessionId":"session","path":"/file"}})).await;
        assert_eq!(agent.receive().await["error"]["code"], -32601);
        agent.notice("session/update", json!({"sessionId":"session","update":{
            "sessionUpdate":"tool_call_update","toolCallId":"tool1","status":"completed","rawOutput":"file contents"
        }})).await;
        for text in ["file ", "read"] {
            agent.notice("session/update", json!({
                "sessionId":"session","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":text}}
            })).await;
        }
        agent.reply(&turn, json!({"stopReason":"end_turn"})).await;

        let second_turn = agent.method("session/prompt").await;
        second_started.send(()).unwrap();
        let cancel = agent.method("session/cancel").await;
        assert!(cancel.get("id").is_none());
        agent
            .reply(&second_turn, json!({"stopReason":"cancelled"}))
            .await;
    });
    let (r, w) = tokio::io::split(io);
    let session = AcpSession::from_io(
        r,
        w,
        AcpSessionOptions::new(std::env::current_dir().unwrap()),
        Some(Arc::new(Bridge)),
    )
    .await
    .unwrap();
    let harness = Harness::default();
    let thread = harness
        .create_thread(
            ThreadBackend::Acp,
            "gemini".into(),
            Some(session.remote_id().into()),
            None,
        )
        .unwrap();
    let prompt = Prompt::text("read file");
    let (turn, run) = harness.begin(&thread.id, prompt.clone()).unwrap();
    run.launch({
        let (run, session) = (run.clone(), session.clone());
        async move { session.run(run, prompt).await }
    });
    let approval = pending(&harness, &thread.id).await;
    harness
        .resolve_approval(&approval.id, ApprovalDecision::Approve)
        .unwrap();
    let turn = finished(&harness, &turn.id).await;
    assert_eq!(turn.status, TurnStatus::Completed, "{:?}", turn.items);
    assert!(
        turn.items
            .iter()
            .any(|item| matches!(item, TurnItem::Message { text, .. } if text == "file read"))
    );
    assert!(turn.items.iter().any(
        |item| matches!(item, TurnItem::ToolResult { output, .. } if output == "file contents")
    ));
    let prompt = Prompt::text("cancel");
    let (turn, run) = harness.begin(&thread.id, prompt.clone()).unwrap();
    run.launch({
        let run = run.clone();
        async move { session.run(run, prompt).await }
    });
    second_ready.await.unwrap();
    harness.cancel(&turn.id).unwrap();
    assert_eq!(
        finished(&harness, &turn.id).await.status,
        TurnStatus::Cancelled
    );
    remote.await.unwrap();
}

#[tokio::test]
async fn stdio_correlates_out_of_order_responses_then_fails_inflight_on_exit() {
    let (io, mut agent) = FakeAgent::connect(true);
    let (r, w) = tokio::io::split(io);
    let client = StdioClient::from_io(r, w, WireFormat::JsonRpc2, Arc::new(NoopHandler));
    let remote = tokio::spawn(async move {
        let a = agent.receive().await;
        let b = agent.receive().await;
        agent.reply(&b, b["method"].clone()).await;
        agent.reply(&a, a["method"].clone()).await;
        agent.method("crash").await;
    });
    let wait = Duration::from_secs(3);
    let (a, b) = tokio::join!(
        client.request("a", json!({}), wait),
        client.request("b", json!({}), wait)
    );
    assert_eq!(a.unwrap(), "a");
    assert_eq!(b.unwrap(), "b");
    assert_eq!(
        client
            .request("crash", json!({}), wait)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Unavailable
    );
    remote.await.unwrap();
    client.shutdown().await;
}

#[cfg(unix)]
#[tokio::test]
async fn stdio_spawns_and_reaps_a_real_child_without_losing_final_frame() {
    let mut mock = tokio::process::Command::new("/bin/sh");
    mock.args([
        "-c",
        r#"IFS= read -r request
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"ok":true}}'
printf '%s\n' 'mock stderr' >&2
exit 17"#,
    ]);
    let client = StdioClient::spawn(mock, WireFormat::JsonRpc2, Arc::new(NoopHandler)).unwrap();
    let result = client
        .request("finish", json!({}), Duration::from_secs(3))
        .await
        .unwrap();
    assert_eq!(result["ok"], true);
    assert_eq!(client.closed().await.code, ErrorCode::Unavailable);
    client.shutdown().await;
}

#[tokio::test]
async fn codex_server_resolution_withdraws_prompt_before_turn_interrupt() {
    let (io, mut agent) = FakeAgent::connect(false);
    let (withdraw, withdrawn) = tokio::sync::oneshot::channel();
    let remote = tokio::spawn(async move {
        let init = agent.method("initialize").await;
        agent.reply(&init, json!({})).await;
        agent.method("initialized").await;
        let open = agent.method("thread/start").await;
        agent.reply(&open, json!({"thread":{"id":"session"}})).await;
        let start = agent.method("turn/start").await;
        agent.reply(&start, json!({"turn":{"id":"turn"}})).await;
        agent
            .send(json!({
                "id":77,"method":"item/fileChange/requestApproval",
                "params":{"threadId":"session","turnId":"turn","itemId":"patch"}
            }))
            .await;
        withdrawn.await.unwrap();
        agent
            .notice(
                "serverRequest/resolved",
                json!({
                    "threadId":"session","requestId":77
                }),
            )
            .await;
        let interrupt = agent.method("turn/interrupt").await;
        assert_eq!(
            interrupt["params"],
            json!({"threadId":"session","turnId":"turn"})
        );
        agent.reply(&interrupt, json!({})).await;
        agent
            .notice(
                "turn/completed",
                json!({
                    "threadId":"session","turn":{"id":"turn","status":"interrupted"}
                }),
            )
            .await;
    });
    let (r, w) = tokio::io::split(io);
    let session = CodexSession::from_io(r, w, json!({}), Duration::from_secs(3))
        .await
        .unwrap();
    let harness = Harness::default();
    let thread = harness
        .create_thread(
            ThreadBackend::Codex,
            "codex".into(),
            Some(session.remote_id().into()),
            None,
        )
        .unwrap();
    let prompt = Prompt::text("patch");
    let (turn, run) = harness.begin(&thread.id, prompt.clone()).unwrap();
    run.launch({
        let run = run.clone();
        async move { session.run(run, prompt).await }
    });
    let approval = pending(&harness, &thread.id).await;
    withdraw.send(()).unwrap();
    support::wait_until(|| {
        (harness.approval(&approval.id).unwrap().state
            == elo_agents::model::ApprovalState::Cancelled)
            .then_some(())
    })
    .await;
    assert_eq!(
        harness
            .resolve_approval(&approval.id, ApprovalDecision::Approve)
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    harness.cancel(&turn.id).unwrap();
    assert_eq!(
        finished(&harness, &turn.id).await.status,
        TurnStatus::Cancelled
    );
    remote.await.unwrap();
}
