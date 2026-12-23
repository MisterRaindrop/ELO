mod support;

use std::time::Duration;

use elo_agents::AgentsModule;
use elo_agents::catalog::{AgentCatalog, CustomAgent};
use elo_agents::daily_chat::{Language, fallback_title, title_messages};
use elo_agents::harness::Harness;
use elo_agents::model::{
    ApprovalDecision::{Approve, ApproveForSession, Deny},
    ApprovalState, Prompt, ThreadBackend, TurnItem, TurnStatus,
};
use elo_protocol::domain::DomainId;
use elo_protocol::error::ErrorCode;
use elo_protocol::rpc::{RpcRequest, RpcResponse};
use elo_protocol::traits::CoreModule;
use serde_json::{Value, json};

use support::{finished, pending};

#[test]
fn catalogs_all_builtins_and_loads_versioned_custom_agents_atomically() {
    let catalog = AgentCatalog::default();
    let builtins = catalog.builtins();
    assert_eq!(builtins.len(), 44);
    assert_eq!(
        builtins.iter().filter(|agent| agent.acp.is_some()).count(),
        21
    );
    assert_eq!(catalog.acp_command("kiro").unwrap().command, "kiro-cli");
    assert_eq!(
        catalog.acp_command("gemini").unwrap().args,
        ["--acp", "--approval-mode", "default"]
    );
    assert_eq!(
        builtins
            .iter()
            .find(|agent| agent.id == "rovo")
            .unwrap()
            .launch,
        ["acli", "rovodev", "run"]
    );
    assert!(catalog.get("custom:codex").is_err());

    let agent = json!({
        "id":"local-acp", "displayName":" Local ACP ", "protocol":"acp", "command":"local-acp",
        "args":["run"], "envKeys":["LOCAL_TOKEN"], "workingDirectory":{"kind":"workspace"}
    });
    let entry: CustomAgent = serde_json::from_value(agent.clone()).unwrap();
    assert_eq!(
        serde_json::to_value(catalog.register(entry).unwrap()).unwrap()["displayName"],
        "Local ACP"
    );
    assert_eq!(
        catalog.acp_command("custom:local-acp").unwrap().args,
        ["run"]
    );

    let config = json!({"version":1,"agents":[agent,{
        "id":"local-api","displayName":"Local API","protocol":"openai-compatible",
        "baseUrl":"http://127.0.0.1:11434/v1","model":"local","apiKeyEnv":"LOCAL_API_KEY"
    }]});
    assert_eq!(catalog.load_json(&config.to_string()).unwrap(), 2);
    assert_eq!(catalog.list().len(), 46);

    let mut invalid = config.clone();
    invalid["agents"][1]["baseUrl"] = json!("https://user:secret@example.com");
    assert!(catalog.load_json(&invalid.to_string()).is_err());
    invalid["agents"][1] = invalid["agents"][0].clone();
    assert!(catalog.load_json(&invalid.to_string()).is_err());
    invalid["agents"][1] = config["agents"][1].clone();
    invalid["agents"][0]["password"] = json!("unexpected");
    assert!(catalog.load_json(&invalid.to_string()).is_err());
    assert!(catalog.get("local-api").is_ok());
    assert!(catalog.remove("custom:local-acp"));
    assert!(!catalog.remove("codex"));
}

#[tokio::test]
async fn approval_resolution_is_single_use_with_supported_decisions() {
    let harness = Harness::default();
    let thread = harness
        .create_thread(ThreadBackend::Codex, "codex".into(), None, None)
        .unwrap();
    let (turn, run) = harness.begin(&thread.id, Prompt::text("hello")).unwrap();
    assert_eq!(
        harness
            .begin(&thread.id, Prompt::text("second"))
            .err()
            .unwrap()
            .code,
        ErrorCode::Conflict
    );
    let work = tokio::spawn(async move {
        let state = run
            .request_approval(
                "item/commandExecution/requestApproval",
                json!({"command":"echo hello"}),
                vec![ApproveForSession, Deny],
                Duration::from_secs(2),
            )
            .await;
        run.finish(Ok(()));
        state
    });
    let request = pending(&harness, &thread.id).await;
    assert_eq!(
        harness
            .resolve_approval(&request.id, Approve)
            .unwrap_err()
            .code,
        ErrorCode::InvalidArgument
    );
    let expected = ApprovalState::Resolved {
        decision: ApproveForSession,
    };
    assert_eq!(
        harness
            .resolve_approval(&request.id, ApproveForSession)
            .unwrap()
            .state,
        expected
    );
    assert_eq!(
        harness
            .resolve_approval(&request.id, Deny)
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    assert_eq!(work.await.unwrap(), expected);
    let updated = finished(&harness, &turn.id).await;
    assert_eq!(updated.status, TurnStatus::Completed);
    assert!(
        matches!(&updated.items[1], TurnItem::ApprovalRequest { request, .. } if request.state == expected)
    );
}

#[tokio::test]
async fn approval_timeout_cancel_and_dropped_request_clear_pending_entries() {
    let harness = Harness::default();
    let thread = harness
        .create_thread(ThreadBackend::Acp, "gemini".into(), None, None)
        .unwrap();
    let (turn, run) = harness.begin(&thread.id, Prompt::text("hello")).unwrap();
    let work = {
        let run = run.clone();
        tokio::spawn(async move {
            run.request_approval("test", json!({}), vec![Deny], Duration::from_millis(200))
                .await
        })
    };
    let request = pending(&harness, &thread.id).await;
    assert_eq!(work.await.unwrap(), ApprovalState::TimedOut);
    assert_eq!(
        harness.approval(&request.id).unwrap().state,
        ApprovalState::TimedOut
    );
    assert!(harness.resolve_approval(&request.id, Deny).is_err());

    let dropped = {
        let run = run.clone();
        tokio::spawn(async move {
            run.request_approval("test", json!({}), vec![Deny], Duration::from_secs(5))
                .await
        })
    };
    let request = pending(&harness, &thread.id).await;
    dropped.abort();
    assert!(dropped.await.unwrap_err().is_cancelled());
    assert_eq!(
        harness.approval(&request.id).unwrap().state,
        ApprovalState::Cancelled
    );

    let work = {
        let run = run.clone();
        tokio::spawn(async move {
            run.request_approval("test", json!({}), vec![Deny], Duration::from_secs(5))
                .await
        })
    };
    let request = pending(&harness, &thread.id).await;
    harness.cancel(&turn.id).unwrap();
    assert_eq!(work.await.unwrap(), ApprovalState::Cancelled);
    assert_eq!(
        harness.approval(&request.id).unwrap().state,
        ApprovalState::Cancelled
    );
    run.finish(Ok(()));
    assert_eq!(
        harness.turn(&turn.id).unwrap().status,
        TurnStatus::Cancelled
    );
    assert!(harness.pending_approvals(None).is_empty());
}

#[test]
fn daily_chat_titles_use_language_and_structured_image_metadata() {
    assert_eq!(
        fallback_title(Language::English, "", "", 2).as_deref(),
        Some("Image conversation")
    );
    assert_eq!(
        fallback_title(Language::SimplifiedChinese, "", "", 2).as_deref(),
        Some("图片对话")
    );
    assert_eq!(
        fallback_title(Language::English, "  # 整理项目进度", "reply", 0).as_deref(),
        Some("整理项目进度")
    );
    let english = title_messages(Language::English, "", "An image of trees", 2);
    assert!(english[0].text.contains("Use English"));
    assert!(!english[1].text.contains("图片"));
    assert_eq!(
        serde_json::from_str::<Value>(&english[1].text).unwrap()["imageCount"],
        2
    );
    let chinese = title_messages(Language::SimplifiedChinese, "", "一片树林", 2);
    assert!(chinese[0].text.contains("简体中文"));
}

async fn rpc(module: &AgentsModule, method: &str, params: Value) -> RpcResponse {
    let response = module
        .handle_rpc(RpcRequest {
            id: "client-id".into(),
            method: method.into(),
            params,
            timeout_ms: Some(3_000),
        })
        .await;
    assert_eq!(response.id, "client-id");
    response
}

#[tokio::test]
async fn thread_snapshots_page_by_serialized_bytes_and_turns() {
    let module = AgentsModule::new();
    let harness = module.harness();
    let thread = harness
        .create_thread(ThreadBackend::DailyChat, "test".into(), None, None)
        .unwrap();
    let add = |text: String| {
        let (turn, run) = harness.begin(&thread.id, Prompt::text(text)).unwrap();
        run.finish(Ok(()));
        turn.id
    };
    let oldest = add("oldest".into());
    let oversized = add("\0".repeat(1_500_000)); // Over 8 MiB when JSON-escaped.
    let middle = add("\0".repeat(180));
    let newest = add("\0".repeat(180));

    let snapshot = rpc(
        &module,
        "agents.thread.snapshot",
        json!({"threadId":thread.id}),
    )
    .await;
    assert!(serde_json::to_vec(&snapshot).unwrap().len() < 4 * 1024 * 1024);
    let snapshot = snapshot.result.unwrap();
    assert_eq!(snapshot["thread"]["turnIds"], json!([middle, newest]));
    assert_eq!(snapshot["truncated"], true);
    assert_eq!(snapshot["nextCursor"], middle);

    let query = |cursor: Option<&str>, max_turns| {
        json!({
            "threadId":thread.id, "maxBytes":1900, "maxTurns": max_turns, "cursor": cursor
        })
    };
    let page = rpc(&module, "agents.daily_chat.snapshot", query(None, 5))
        .await
        .result
        .unwrap();
    assert!(serde_json::to_vec(&page).unwrap().len() <= 1900);
    assert_eq!(page["thread"]["turnIds"], json!([newest]));
    assert_eq!(page["turns"][0]["id"], newest);
    assert_eq!(page["truncated"], true);
    let _appended = add("appended between pages".into());

    let page = rpc(
        &module,
        "agents.daily_chat.snapshot",
        query(page["nextCursor"].as_str(), 1),
    )
    .await
    .result
    .unwrap();
    assert_eq!(page["thread"]["turnIds"], json!([middle]));
    let page = rpc(
        &module,
        "agents.daily_chat.snapshot",
        query(page["nextCursor"].as_str(), 1),
    )
    .await
    .result
    .unwrap();
    assert!(serde_json::to_vec(&page).unwrap().len() <= 1900);
    assert_eq!(page["turns"], json!([]));
    assert_eq!(page["truncated"], true);
    assert_eq!(page["omittedTurnId"], oversized);
    let page = rpc(
        &module,
        "agents.daily_chat.snapshot",
        query(page["nextCursor"].as_str(), 1),
    )
    .await
    .result
    .unwrap();
    assert_eq!(page["thread"]["turnIds"], json!([oldest]));
    assert_eq!(page["truncated"], false);
    assert!(page.get("nextCursor").is_none());
}

#[tokio::test]
async fn core_module_routes_catalog_threads_and_approvals() {
    let module = AgentsModule::new();
    assert_eq!(module.domain_id(), DomainId::Agents);
    let response = rpc(&module, "agents.catalog.list", Value::Null).await;
    assert_eq!(response.result.unwrap().as_array().unwrap().len(), 44);
    let custom = rpc(
        &module,
        "agents.catalog.register",
        json!({
            "id":"mycli","displayName":"My CLI","protocol":"cli","command":"mycli"
        }),
    )
    .await;
    assert!(custom.ok, "{:?}", custom.error);
    assert_eq!(
        rpc(
            &module,
            "agents.catalog.get",
            json!({"agentId":"custom:mycli"})
        )
        .await
        .result
        .unwrap()["id"],
        "mycli"
    );

    let created = rpc(&module, "agents.thread.create", json!({
        "backend":"dailyChat","language":"zh-CN","config":{
            "provider":"openai-compatible","baseUrl":"http://127.0.0.1:1234/v1","model":"mock", "apiKey":"private"
        }
    })).await;
    assert!(created.ok, "{:?}", created.error);
    let created = created.result.unwrap();
    assert!(!created.to_string().contains("private"));
    let id = created["id"].as_str().unwrap();
    let renamed = rpc(
        &module,
        "agents.daily_chat.rename",
        json!({"threadId":id,"title":"笔记"}),
    )
    .await;
    assert_eq!(renamed.result.unwrap()["title"], "笔记");
    let snapshot = rpc(
        &module,
        "agents.daily_chat.snapshot",
        json!({"threadId":id}),
    )
    .await
    .result
    .unwrap();
    assert_eq!(snapshot["turns"], json!([]));
    assert_eq!(snapshot["thread"]["id"], id);
    assert_eq!(
        rpc(&module, "agents.thread.close", json!({"threadId":id}))
            .await
            .result
            .unwrap(),
        true
    );
    let unsent = rpc(
        &module,
        "agents.turn.start",
        json!({"threadId":id,"prompt":{"text":"hi"}}),
    )
    .await;
    assert_eq!(unsent.error.unwrap().code, ErrorCode::NotFound);

    let native = module
        .harness()
        .create_thread(ThreadBackend::Codex, "codex".into(), None, None)
        .unwrap();
    let (turn, run) = module
        .harness()
        .begin(&native.id, Prompt::text("approval"))
        .unwrap();
    let worker = {
        let run = run.clone();
        tokio::spawn(async move {
            run.request_approval("test", Value::Null, vec![Deny], Duration::from_secs(2))
                .await
        })
    };
    let approval = pending(module.harness(), &native.id).await;
    let list = rpc(
        &module,
        "agents.approval.list",
        json!({"threadId":native.id}),
    )
    .await
    .result
    .unwrap();
    assert_eq!(list[0]["id"], approval.id);
    let result = rpc(
        &module,
        "agents.approval.resolve",
        json!({"approvalId":approval.id,"decision":"deny"}),
    )
    .await
    .result
    .unwrap();
    assert_eq!(result["state"], "resolved");
    assert_eq!(
        worker.await.unwrap(),
        ApprovalState::Resolved { decision: Deny }
    );
    run.finish(Ok(()));
    let result = rpc(&module, "agents.turn.get", json!({"turnId":turn.id}))
        .await
        .result
        .unwrap();
    assert_eq!(result["status"], "completed");
    assert_eq!(
        rpc(&module, "agents.nope", Value::Null)
            .await
            .error
            .unwrap()
            .code,
        ErrorCode::NotFound
    );
    module.shutdown().await.unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn core_module_launches_a_custom_acp_process_and_routes_its_approval() {
    let module = AgentsModule::new();
    let script = r#"
IFS= read -r request
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
IFS= read -r request
printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"mock"}}'
IFS= read -r request
printf '%s\n' '{"jsonrpc":"2.0","id":4,"method":"session/request_permission","params":{"sessionId":"mock","toolCall":{"toolCallId":"check"},"options":[{"optionId":"deny","name":"Deny","kind":"reject_once"}]}}'
IFS= read -r response
case "$response" in
*'"optionId":"deny"'*)
    printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"mock","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Denied"}}}}'
    printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
    ;;
*) exit 17 ;;
esac
IFS= read -r close
"#;
    let result = rpc(
        &module,
        "agents.catalog.register",
        json!({
            "id":"mock-acp","displayName":"Mock ACP","protocol":"acp",
            "command":"/bin/sh","args":["-c",script]
        }),
    )
    .await;
    assert!(result.ok, "{:?}", result.error);
    let opened = rpc(
        &module,
        "agents.acp.open",
        json!({
            "agentId":"mock-acp","cwd":std::env::current_dir().unwrap()
        }),
    )
    .await;
    assert!(opened.ok, "{:?}", opened.error);
    let thread = opened.result.unwrap();
    assert_eq!(thread["remoteId"], "mock");
    let thread_id = thread["id"].as_str().unwrap();
    let sent = rpc(
        &module,
        "agents.acp.prompt",
        json!({
            "threadId":thread_id,"prompt":{"text":"request approval"}
        }),
    )
    .await;
    assert!(sent.ok, "{:?}", sent.error);
    let turn = sent.result.unwrap();
    let approval = pending(module.harness(), thread_id).await;
    let decided = rpc(
        &module,
        "agents.approval.resolve",
        json!({
            "approvalId":approval.id,"decision":"deny"
        }),
    )
    .await;
    assert!(decided.ok, "{:?}", decided.error);
    let turn = finished(module.harness(), turn["id"].as_str().unwrap()).await;
    assert_eq!(turn.status, TurnStatus::Completed, "{:?}", turn.items);
    assert!(
        turn.items
            .iter()
            .any(|item| matches!(item, TurnItem::Message { text, .. } if text == "Denied"))
    );
    assert_eq!(
        rpc(&module, "agents.acp.close", json!({"threadId":thread_id}))
            .await
            .result
            .unwrap(),
        true
    );
    module.shutdown().await.unwrap();
}
