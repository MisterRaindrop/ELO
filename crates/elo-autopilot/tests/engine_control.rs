mod support;

use std::path::Path;
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use std::time::Duration;

use async_trait::async_trait;
use elo_autopilot::browser::{BrowserAction, BrowserBridge, DesignCapture, design_follow_up};
use elo_autopilot::config::{
    Language, WorkspaceConfig, WorkspaceSettings, parse_project_contract, parse_workspace_yaml,
};
use elo_autopilot::engine::{
    AgentTurn, ApprovalRequest, Artifact, AutopilotDriver, RunState, TurnOutcome,
};
use elo_autopilot::policy::{Risk, classify_risk, read_only_command_verdict};
use elo_autopilot::scheduler::{AutopilotScheduler, LoopScheduler};
use elo_autopilot::store::Entity;
use elo_autopilot::verification::Cancellation;
use elo_autopilot::{AutopilotEngine, AutopilotModule};
use elo_protocol::domain::DomainId;
use elo_protocol::error::{CoreResult, ErrorCode};
use elo_protocol::rpc::{RpcRequest, RpcResponse};
use elo_protocol::traits::CoreModule;
use serde_json::{Value, json};
use support::{StubDriver, TestShell, capture, engine, run_input, until};

fn project(engine: &AutopilotEngine, path: &Path) {
    engine
        .store()
        .create(
            Entity::Project,
            json!({"id":"p","name":"Project","path":path,"isolation":"direct_lock"}),
        )
        .unwrap();
}

fn new_run(engine: &AutopilotEngine, goal: &str) -> String {
    engine.create_run(run_input("p", goal)).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

#[test]
fn mobile_summary_counts_findings_filters_closed_items_and_projects_runs() {
    let dir = tempfile::tempdir().unwrap();
    let engine = engine(
        dir.path(),
        Arc::new(TestShell::default()),
        Arc::new(StubDriver),
        Language::En,
    );
    project(&engine, dir.path());
    let active = new_run(&engine, "Active");
    let ready = new_run(&engine, "Review");
    let empty = new_run(&engine, "No findings");
    let closed = new_run(&engine, "Done");
    let store = engine.store();
    for id in [&ready, &empty] {
        store
            .update(
                Entity::Run,
                id,
                json!({"state":"inbox_ready","summary":"Ready","unread":true}),
            )
            .unwrap();
    }
    store
        .update(Entity::Run, &closed, json!({"state":"silent_done"}))
        .unwrap();
    for id in [&ready, &ready, &closed] {
        store
            .create(
                Entity::Finding,
                json!({"runId":id,"severity":"high","title":"Issue","evidence":"private"}),
            )
            .unwrap();
    }
    for status in ["open", "approved"] {
        store.create(Entity::Approval, json!({"runId":active,"title":"Approval","detail":"Check","risk":"low","status":status})).unwrap();
    }
    for status in ["open", "answered"] {
        store
            .create(
                Entity::Decision,
                json!({"runId":closed,"title":"Decision","question":"Check","status":status}),
            )
            .unwrap();
    }
    let summary = store.summary().unwrap();
    assert_eq!(summary["activeRuns"].as_array().unwrap().len(), 1);
    assert_eq!(summary["activeRuns"][0]["id"], active);
    assert!(summary["activeRuns"][0].get("goal").is_none());
    let inbox = summary["inboxRuns"].as_array().unwrap();
    assert_eq!(inbox.len(), 2);
    for record in inbox {
        assert_eq!(
            record["findingsCount"],
            if record["id"] == ready { 2 } else { 0 }
        );
        assert_eq!(record["unread"], true);
        assert_eq!(record["projectName"], "Project");
    }
    for key in ["openDecisions", "openApprovals"] {
        assert_eq!(summary[key].as_array().unwrap().len(), 1);
        assert_eq!(summary[key][0]["projectName"], "Project");
        assert!(summary[key][0]["runTitle"].is_string());
    }
}

#[tokio::test]
async fn browser_uses_one_reverse_rpc_for_each_action_and_drops_pending_requests() {
    let shell = Arc::new(TestShell::default());
    let bridge = BrowserBridge::new(shell.clone()).with_timeout(Duration::from_millis(100));
    let cancellation = Cancellation::default();
    bridge
        .request(
            "r",
            BrowserAction::Open,
            Some("https://example.invalid"),
            &cancellation,
        )
        .await
        .unwrap();
    bridge
        .request("r", BrowserAction::Inspect, None, &cancellation)
        .await
        .unwrap();
    bridge
        .request("r", BrowserAction::Screenshot, None, &cancellation)
        .await
        .unwrap();
    let captured = bridge.captures("r");
    assert_eq!(captured.len(), 1);
    assert_eq!(captured[0].computed_styles["color"], "blue");
    bridge
        .request("r", BrowserAction::Close, None, &cancellation)
        .await
        .unwrap();
    assert!(bridge.captures("r").is_empty());
    {
        let calls = shell.calls.lock().unwrap();
        assert_eq!(
            calls.iter().map(|c| c.0.as_str()).collect::<Vec<_>>(),
            ["open", "inspect", "screenshot", "close"]
        );
        assert!(
            calls
                .iter()
                .all(|call| call.1["runId"] == "r" && call.2 == 100)
        );
        assert_ne!(calls[0].1["requestId"], calls[1].1["requestId"]);
    }
    shell.hang.store(true, Ordering::SeqCst);
    let error = bridge
        .request("r", BrowserAction::Inspect, None, &cancellation)
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Timeout);
    assert_eq!(shell.request_dropped.load(Ordering::SeqCst), 5);
    let request = tokio::spawn({
        let bridge = bridge.with_timeout(Duration::from_secs(10));
        let signal = cancellation.clone();
        async move {
            bridge
                .request("r", BrowserAction::Screenshot, None, &signal)
                .await
        }
    });
    until(|| shell.calls.lock().unwrap().len() == 6).await;
    cancellation.cancel();
    assert_eq!(
        request.await.unwrap().unwrap_err().code,
        ErrorCode::Cancelled
    );
    assert_eq!(shell.request_dropped.load(Ordering::SeqCst), 6);
}

struct ReviewDriver;

#[async_trait]
impl AutopilotDriver for ReviewDriver {
    async fn plan(&self, turn: &AgentTurn) -> CoreResult<String> {
        assert!(!turn.prompt.is_empty());
        Ok(format!("Plan iteration {}", turn.iteration))
    }

    async fn execute(&self, turn: &AgentTurn, plan: &str) -> CoreResult<TurnOutcome> {
        assert_eq!(plan, format!("Plan iteration {}", turn.iteration));
        if turn.iteration == 2 {
            assert!(turn.prompt.contains("verification"));
            std::fs::write(Path::new(&turn.worktree.work_path).join("verified"), "ok").unwrap();
        }
        Ok(TurnOutcome {
            summary: "Design ready".into(),
            design_review: true,
            approval: Some(ApprovalRequest {
                title: "Review".into(),
                detail: "Approve changes".into(),
                risk: Risk::Low,
            }),
            artifacts: vec![Artifact {
                kind: "summary".into(),
                name: format!("turn-{}", turn.iteration),
                path: None,
                data: Some(json!("Note")),
            }],
        })
    }
}

#[tokio::test]
async fn engine_persists_failed_and_successful_iterations_and_approval() {
    let dir = tempfile::tempdir().unwrap();
    let shell = Arc::new(TestShell::default());
    let engine = engine(
        dir.path(),
        shell.clone(),
        Arc::new(ReviewDriver),
        Language::En,
    );
    project(&engine, dir.path());
    engine.store().update(Entity::Project,"p",json!({
        "defaultBackend":"codex", "defaultModel":"gpt", "defaultEffort":"high",
        "previewUrl":"http://localhost:4310/",
        "verifyCommands":[if cfg!(windows) { "if (-not (Test-Path verified)) { exit 3 }" } else { "test -f verified" }]
    })).unwrap();
    let id = new_run(&engine, "Fix design");
    let awaiting = engine.run_once(&id).await.unwrap();
    assert_eq!(awaiting["state"], "waiting_approval", "{awaiting}");
    assert_eq!(awaiting["model"], "gpt");
    assert_eq!(awaiting["effort"], "high");
    assert_eq!(awaiting["rounds"], 2);
    assert_eq!(awaiting["verifyRetries"], 1);
    let details = engine.store().run_detail(&id).unwrap();
    assert_eq!(details["iterations"][0]["phase"], "failed");
    assert_eq!(details["iterations"][1]["phase"], "awaiting-approval");
    assert_eq!(details["verificationRuns"][0]["passed"], false);
    assert_eq!(details["verificationRuns"][1]["passed"], true);
    assert_eq!(details["artifacts"].as_array().unwrap().len(), 3);
    assert_eq!(
        shell
            .calls
            .lock()
            .unwrap()
            .iter()
            .map(|c| c.0.as_str())
            .collect::<Vec<_>>(),
        ["open", "inspect"]
    );

    engine.decide_approval(&id, None, true, "desktop").unwrap();
    let details = engine.store().run_detail(&id).unwrap();
    assert_eq!(details["run"]["state"], "inbox_ready");
    assert_eq!(details["iterations"][1]["phase"], "completed");
    let result = engine.design_follow_up(&id, "").await.unwrap();
    assert_eq!(result["state"], "queued");
    let note = &engine.store().list(Entity::ReviewNote, Some(&id)).unwrap()[0];
    assert_eq!(note["capture"]["selector"], "button.primary");
    let checkpoint = engine.store().require(Entity::Checkpoint, &id).unwrap();
    assert!(
        checkpoint["prompt"]
            .as_str()
            .unwrap()
            .contains("Review the captured element")
    );
}

struct BoundedDriver {
    active: AtomicUsize,
    peak: AtomicUsize,
}
struct Slot<'a>(&'a AtomicUsize);
impl Drop for Slot<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

#[async_trait]
impl AutopilotDriver for BoundedDriver {
    async fn execute(&self, _: &AgentTurn, _: &str) -> CoreResult<TurnOutcome> {
        let active = self.active.fetch_add(1, Ordering::SeqCst) + 1;
        let _slot = Slot(&self.active);
        self.peak.fetch_max(active, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(100)).await;
        Ok(TurnOutcome::default())
    }
}

#[tokio::test]
async fn bounded_scheduler_and_persisted_pause_resume() {
    let dir = tempfile::tempdir().unwrap();
    let driver = Arc::new(BoundedDriver {
        active: AtomicUsize::new(0),
        peak: AtomicUsize::new(0),
    });
    let engine = engine(
        dir.path(),
        Arc::new(TestShell::default()),
        driver.clone(),
        Language::ZhCn,
    );
    project(&engine, dir.path());
    engine
        .store()
        .save_settings(json!({"maxConcurrentRuns":2}))
        .unwrap();
    let ids: Vec<_> = (0..6)
        .map(|_| {
            let mut input = run_input("p", "Audit this");
            input.read_only = Some(true);
            engine.create_run(input).unwrap()["id"]
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect();
    let paused = &ids[0];
    engine.pause(paused).unwrap();
    let loops = LoopScheduler::new(engine.clone());
    let scheduler = AutopilotScheduler::start(engine.clone(), loops).unwrap();
    until(|| {
        ids[1..]
            .iter()
            .all(|id| engine.store().require(Entity::Run, id).unwrap()["state"] == "silent_done")
    })
    .await;
    assert_eq!(driver.peak.load(Ordering::SeqCst), 2);
    assert_eq!(
        engine.store().require(Entity::Run, paused).unwrap()["state"],
        "paused"
    );
    assert!(engine.resume(paused).is_ok());
    until(|| engine.store().require(Entity::Run, paused).unwrap()["state"] == "silent_done").await;
    let events = engine.store().list(Entity::Event, Some(paused)).unwrap();
    assert!(events.iter().any(|event| event["title"] == "任务已暂停"));
    scheduler.shutdown().await.unwrap();
}

#[tokio::test]
async fn scheduled_loop_dispatch_is_durable_and_deduplicated() {
    let dir = tempfile::tempdir().unwrap();
    let engine = engine(
        dir.path(),
        Arc::new(TestShell::default()),
        Arc::new(StubDriver),
        Language::En,
    );
    project(&engine, dir.path());
    engine.store().create(Entity::Loop,json!({
        "id":"loop","projectId":"p","name":"Daily","runKind":"audit","triggerKind":"schedule",
        "prompt":"Review","readOnly":true,"dailyTime":"09:00"
    })).unwrap();
    let scheduler = LoopScheduler::new(engine.clone());
    let morning = time::OffsetDateTime::parse(
        "2026-12-12T08:59:59Z",
        &time::format_description::well_known::Rfc3339,
    )
    .unwrap();
    assert!(scheduler.tick(morning).await.unwrap().is_empty());
    let due = morning + time::Duration::seconds(1);
    let ids = scheduler.tick(due).await.unwrap();
    assert_eq!(ids.len(), 1);
    assert!(scheduler.tick(due).await.unwrap().is_empty());
    engine.run_once(&ids[0]).await.unwrap();
    assert!(
        scheduler
            .tick(due + time::Duration::hours(1))
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        scheduler
            .tick(due + time::Duration::days(1))
            .await
            .unwrap()
            .len(),
        1
    );
}

async fn rpc(
    module: &AutopilotModule,
    method: &str,
    params: Value,
    timeout_ms: Option<u32>,
) -> RpcResponse {
    module
        .handle_rpc(RpcRequest {
            id: "request".into(),
            method: method.into(),
            params,
            timeout_ms,
        })
        .await
}

#[tokio::test]
async fn core_module_serves_rpc_and_cancels_reverse_rpc_on_timeout() {
    let dir = tempfile::tempdir().unwrap();
    let shell = Arc::new(TestShell::default());
    let engine = engine(
        dir.path(),
        shell.clone(),
        Arc::new(StubDriver),
        Language::En,
    );
    let module = AutopilotModule::new(engine);
    assert_eq!(module.domain_id(), DomainId::Autopilot);
    let save = rpc(
        &module,
        "autopilot:project-save",
        json!({"id":"p","name":"Project","path":dir.path(),"isolation":"direct_lock"}),
        None,
    )
    .await;
    assert!(save.ok, "{:?}", save.error);
    let run = rpc(
        &module,
        "autopilot.run.create",
        json!({"projectId":"p","goal":"Test"}),
        None,
    )
    .await
    .result
    .unwrap();
    let id = run["id"].as_str().unwrap();
    let snapshot = rpc(&module, "autopilot:snapshot", Value::Null, None)
        .await
        .result
        .unwrap();
    assert_eq!(snapshot["runs"][0]["id"], id);
    assert_eq!(
        rpc(&module, "autopilot:run-detail", json!(id), None)
            .await
            .result
            .unwrap()["run"]["state"],
        "queued"
    );
    assert_eq!(
        rpc(&module, "autopilot:run-resume", json!(id), None)
            .await
            .error
            .unwrap()
            .code,
        ErrorCode::Conflict
    );
    assert_eq!(
        rpc(&module, "other:status", json!(id), None)
            .await
            .error
            .unwrap()
            .code,
        ErrorCode::NotFound
    );
    assert!(!RunState::Cancelled.can_transition(RunState::Running));
    shell.hang.store(true, Ordering::SeqCst);
    let timeout = rpc(&module, "autopilot:browser-inspect", json!(id), Some(30)).await;
    assert_eq!(timeout.id, "request");
    assert_eq!(timeout.error.unwrap().code, ErrorCode::Timeout);
    assert_eq!(shell.request_dropped.load(Ordering::SeqCst), 1);
    module.shutdown().await.unwrap();
    assert_eq!(
        rpc(&module, "autopilot:snapshot", Value::Null, None)
            .await
            .error
            .unwrap()
            .code,
        ErrorCode::Unavailable
    );
}

#[test]
fn workspace_defaults_merge_with_explicit_sqlite_settings_and_language() {
    let contract = parse_project_contract(
        r#"
version: 1
name: "Fixture # project"
workspace:
  defaultBranch: trunk
  setupCommands:
    - 'echo it''s ready'
  worktreeCopyFiles: ['.env', 'path, with comma']
verify:
  commands: [cargo test, "echo # check"]
  timeoutSeconds: 15
sandbox:
  mode: read-only
mcp:
  servers:
    "local-server":
      transport: stdio
      command: elo
"#,
    )
    .unwrap();
    let legacy = parse_workspace_yaml(
        "previewUrl: http://localhost:8000\ncrossReview:\n  spec: |-\n    First\n    Second\n",
    )
    .unwrap();
    let config = WorkspaceConfig::merge(
        &json!({
            "path":"/project","location":{"kind":"local"},"verifyCommands":["project-test"]
        }),
        legacy,
        Some(contract),
        WorkspaceSettings {
            verify_commands: Some(vec![]),
            ..WorkspaceSettings::default()
        },
    )
    .unwrap();
    assert_eq!(config.base_branch.as_deref(), Some("trunk"));
    assert_eq!(config.preview_url.as_deref(), Some("http://localhost:8000"));
    assert_eq!(config.cross_review.spec.as_deref(), Some("First\nSecond"));
    assert_eq!(config.setup_commands, ["echo it's ready"]);
    assert_eq!(config.copy_files, [".env", "path, with comma"]);
    assert_eq!(config.verify_timeout_seconds, 15);
    assert!(config.verify_commands.is_empty());
    assert!(config.requires_read_only());
    let capture: DesignCapture = serde_json::from_value(capture()).unwrap();
    assert!(design_follow_up(&capture, "", Language::En).contains("meet the design goal"));
    assert!(design_follow_up(&capture, "", Language::ZhCn).contains("请检查捕获的元素"));
    assert!(design_follow_up(&capture, "Use blue", Language::En).contains("User note: Use blue"));
}

#[test]
fn read_only_policy_handles_moshi_glab_and_shell_chains() {
    for command in [
        "git status --short",
        "glab mr list | head -n 2",
        "moshi worker spawn --prompt 'review' --read-only",
        "glab api --method GET projects/group/repo",
        "rg -n 'function' src",
        "sed -n '12,34p' src/lib.rs",
    ] {
        assert!(
            read_only_command_verdict(command, Language::En).allowed,
            "{command}"
        );
    }
    for command in [
        "git push origin main",
        "git diff --output=patch",
        "moshi worker spawn --prompt --read-only",
        "glab api --method POST projects",
        "rg --pre sh .",
        "cat file > output",
        "echo $(whoami)",
        "find . -delete",
        "cat file; echo done",
    ] {
        assert!(
            !read_only_command_verdict(command, Language::En).allowed,
            "{command}"
        );
    }
    assert_eq!(
        classify_risk("env VAR=x git -C repo push origin"),
        Risk::HardFloor
    );
    assert_eq!(classify_risk("glab api projects"), Risk::High);
    assert_eq!(classify_risk("deploy to production"), Risk::HardFloor);
}

struct WaitingDriver;

#[async_trait]
impl AutopilotDriver for WaitingDriver {
    async fn execute(&self, _: &AgentTurn, _: &str) -> CoreResult<TurnOutcome> {
        std::future::pending().await
    }
}

#[tokio::test]
async fn scheduler_shutdown_pauses_active_runs_and_allows_a_new_scheduler() {
    let dir = tempfile::tempdir().unwrap();
    let engine = engine(
        dir.path(),
        Arc::new(TestShell::default()),
        Arc::new(WaitingDriver),
        Language::En,
    );
    project(&engine, dir.path());
    let id = new_run(&engine, "Pause on shutdown");
    let loops = LoopScheduler::new(engine.clone());
    let scheduler = AutopilotScheduler::start(engine.clone(), loops.clone()).unwrap();
    assert!(AutopilotScheduler::start(engine.clone(), loops.clone()).is_err());
    until(|| {
        engine
            .store()
            .list(Entity::Iteration, Some(&id))
            .unwrap()
            .last()
            .is_some_and(|iteration| iteration["phase"] == "executing")
    })
    .await;
    tokio::time::timeout(Duration::from_secs(2), scheduler.shutdown())
        .await
        .unwrap()
        .unwrap();
    let detail = engine.store().run_detail(&id).unwrap();
    assert_eq!(detail["run"]["state"], "paused");
    assert_eq!(detail["iterations"][0]["phase"], "paused");
    AutopilotScheduler::start(engine, loops)
        .unwrap()
        .shutdown()
        .await
        .unwrap();
}

#[tokio::test]
async fn execution_resolves_contract_backend_and_read_only_before_driver_runs() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("elo.yaml"),"version: 1\nname: Fixture\nagents:\n  default: claude\n  allowed: [claude]\nsandbox:\n  mode: read-only\n").unwrap();
    let engine = engine(
        dir.path(),
        Arc::new(TestShell::default()),
        Arc::new(StubDriver),
        Language::En,
    );
    project(&engine, dir.path());
    engine
        .store()
        .update(
            Entity::Project,
            "p",
            json!({"defaultBackend":"codex", "defaultModel":"gpt", "defaultEffort":"high"}),
        )
        .unwrap();
    let mut input = run_input("p", "Switch backend");
    input.backend = Some("claude".into());
    let switched = engine.create_run(input.clone()).unwrap();
    assert!(switched["model"].is_null() && switched["effort"].is_null());
    input.model = Some("opus".into());
    assert_eq!(engine.create_run(input).unwrap()["model"], "opus");
    let mut same = run_input("p", "Same backend");
    same.backend = Some("codex".into());
    let inherited = engine.create_run(same).unwrap();
    assert_eq!(inherited["model"], "gpt");
    assert_eq!(inherited["effort"], "high");
    // An explicit choice may even equal the old backend's project default.
    let mut custom = run_input("p", "Preserve explicit selection");
    custom.effort = Some("high".into());
    let queued = engine.create_run(custom).unwrap();
    let explicit = engine
        .run_once(queued["id"].as_str().unwrap())
        .await
        .unwrap();
    assert_eq!(explicit["effort"], "high");
    assert!(explicit["model"].is_null());
    let id = new_run(&engine, "Respect the project contract");
    let run = engine.run_once(&id).await.unwrap();
    assert_eq!(run["backend"], "claude");
    assert!(run["model"].is_null() && run["effort"].is_null());
    assert_eq!(run["readOnly"], true);
    assert_eq!(run["state"], "inbox_ready");
    let mut input = run_input("p", "Override with disallowed backend");
    input.backend = Some("codex".into());
    let run = engine.create_run(input).unwrap();
    let rejected = engine.run_once(run["id"].as_str().unwrap()).await.unwrap();
    assert_eq!(rejected["state"], "failed");
    assert!(rejected["failure"].as_str().unwrap().contains("allowlist"));
}
