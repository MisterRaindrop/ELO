use std::{
    fs,
    sync::{Arc, Mutex},
};

use async_trait::async_trait;
use elo_bots::{
    BotStoreApi, BotSupervisor, BotsModule, SqliteBotStore,
    prompt_language::Language,
    review::{ConclusionInspector, CrossReviewer, InspectionVerdict, ReportFormat, ReviewVerdict},
    skills::{BotSkillStore, SKILL_ORIGIN_FILE, SkillInstall, sha256},
    state_machine::{ExecutionState, WaitReason},
    store::{AcceptanceCheck, ExecutionDraft},
    supervisor::{
        AgentCapability, AgentPurpose, AgentReply, AgentRunRequest, BotAgentRuntime, CheckResult,
    },
    worktree::{WorktreeManager, WorktreeRequest},
};
use elo_protocol::{
    domain::DomainId,
    error::{CoreResult, ErrorCode},
    rpc::{RpcRequest, RpcResponse},
    traits::{
        CommandOutput, CommandRequest, CoreModule, RemoteCommandRunnerApi, RemoteEntry,
        RemoteReadResult,
    },
};
use serde_json::{Value, json};
use time::OffsetDateTime;
use tokio::sync::watch;

#[derive(Default)]
struct FailingWorktree {
    calls: Mutex<Vec<CommandRequest>>,
}

#[async_trait]
impl RemoteCommandRunnerApi for FailingWorktree {
    async fn exec_command(&self, request: CommandRequest) -> CoreResult<CommandOutput> {
        let args: Vec<_> = request.args.iter().map(String::as_str).collect();
        let (exit_code, stdout, stderr) = match args.as_slice() {
            ["rev-parse", "--show-toplevel"] => (0, "C:/repo with spaces\r\n", ""),
            ["rev-parse", "--show-prefix"] => (0, "packages/app/\r\n", ""),
            ["rev-parse", "--verify", "HEAD^{commit}"] => {
                (0, "1234567890abcdef1234567890abcdef12345678\n", "")
            }
            ["worktree", "add", "-b", _, "--", _, _] => (0, "", ""),
            ["symbolic-ref", "HEAD"] => (1, "", "setup verification failed"),
            ["worktree", "remove", "--force", "--", _] => (0, "", ""),
            ["update-ref", "-d", _, _] => (0, "", ""),
            _ => panic!("Unexpected git invocation: {args:?}"),
        };
        assert_eq!(request.executable, "git");
        self.calls.lock().unwrap().push(request);
        Ok(CommandOutput {
            exit_code: Some(exit_code),
            stdout: stdout.as_bytes().to_vec(),
            stderr: stderr.as_bytes().to_vec(),
            timed_out: false,
        })
    }

    async fn list_directory(
        &self,
        _: &str,
        _: &str,
        _: bool,
        _: Option<i64>,
        _: Option<usize>,
    ) -> CoreResult<(Vec<RemoteEntry>, bool)> {
        unreachable!()
    }

    async fn read_file_chunk(
        &self,
        _: &str,
        _: &str,
        _: u64,
        _: usize,
    ) -> CoreResult<RemoteReadResult> {
        unreachable!()
    }
}

#[tokio::test]
async fn failed_worktree_setup_rolls_back_the_owned_path_and_branch() {
    let runner = Arc::new(FailingWorktree::default());
    let manager = WorktreeManager::new(runner.clone());
    let error = manager
        .create(WorktreeRequest {
            host_id: "remote-win".into(),
            source_cwd: "C:\\repo with spaces\\packages\\app".into(),
            root: "D:\\worktree root".into(),
            execution_id: "example".into(),
        })
        .await
        .unwrap_err();
    assert!(error.message.contains("setup verification failed"));
    let calls = runner.calls.lock().unwrap();
    let added = &calls[3].args;
    let path = &added[5];
    assert!(path.starts_with("D:/worktree root/"));
    assert_eq!(
        calls[4].cwd.as_deref(),
        Some(format!("{path}/packages/app").as_str())
    );
    assert_eq!(calls[5].args[4], *path);
    assert_eq!(calls[6].args[2], format!("refs/heads/{}", added[3]));
    assert_eq!(calls[6].args[3], added[6]);
}

fn skill_text(version: &str) -> String {
    format!("---\nname: status-brief\ndescription: Check status\n---\n\n{version}\n")
}

fn request(version: &str, expected: Option<String>) -> SkillInstall {
    let text = skill_text(version);
    SkillInstall {
        bot_id: "bot-1".into(),
        name: "status-brief".into(),
        sha256: sha256(text.as_bytes()),
        text,
        expected_current_sha256: expected,
    }
}

#[test]
fn skill_updates_validate_both_digests_and_preserve_other_files() {
    let directory = tempfile::tempdir().unwrap();
    let store = BotSkillStore::new(directory.path(), "1.0");
    let now = OffsetDateTime::now_utc();
    let initial = store.install(request("v1", None), now).unwrap();
    let path = directory.path().join("bot-1/skills/status-brief");
    assert_eq!(store.list("bot-1").unwrap(), ["status-brief"]);
    fs::write(path.join("reference.md"), "reference").unwrap();
    let updated = store
        .install(request("v2", Some(initial.sha256.clone())), now)
        .unwrap();
    assert_ne!(initial.sha256, updated.sha256);
    assert_eq!(
        updated.origin.written_sha256.as_deref(),
        Some(updated.sha256.as_str())
    );
    assert_eq!(
        fs::read_to_string(path.join("reference.md")).unwrap(),
        "reference"
    );
    assert!(
        store
            .install(request("v3", Some(initial.sha256)), now)
            .is_err()
    );
    let mut incorrect = request("v3", Some(updated.sha256.clone()));
    incorrect.sha256 = "00".repeat(32);
    assert!(store.install(incorrect, now).is_err());
    assert_eq!(
        store.verify("bot-1", "status-brief").unwrap().text,
        skill_text("v2")
    );
    fs::write(path.join("SKILL.md"), skill_text("local edit")).unwrap();
    assert_eq!(
        store.install(request("v3", None), now).unwrap_err().code,
        ErrorCode::Conflict
    );
    assert_eq!(
        fs::read_to_string(path.join("SKILL.md")).unwrap(),
        skill_text("local edit")
    );
    fs::write(path.join("SKILL.md"), skill_text("v2")).unwrap();
    fs::write(path.join(SKILL_ORIGIN_FILE), "{}").unwrap();
    assert!(store.verify("bot-1", "status-brief").is_err());
}

#[test]
fn skill_reader_recovers_an_interrupted_directory_swap() {
    let directory = tempfile::tempdir().unwrap();
    let store = BotSkillStore::new(directory.path(), "1.0");
    store
        .install(request("original", None), OffsetDateTime::now_utc())
        .unwrap();
    let parent = directory.path().join("bot-1/skills");
    fs::rename(
        parent.join("status-brief"),
        parent.join(".elo-skill-backup-status-brief"),
    )
    .unwrap();
    assert_eq!(
        store.verify("bot-1", "status-brief").unwrap().text,
        skill_text("original")
    );
    assert!(parent.join("status-brief").is_dir());
}

#[cfg(unix)]
#[test]
fn failed_skill_staging_keeps_the_preexisting_directory() {
    let directory = tempfile::tempdir().unwrap();
    let store = BotSkillStore::new(directory.path(), "1.0");
    let now = OffsetDateTime::now_utc();
    store.install(request("original", None), now).unwrap();
    let path = directory.path().join("bot-1/skills/status-brief");
    std::os::unix::fs::symlink(path.join("SKILL.md"), path.join("link")).unwrap();
    assert_eq!(
        store.install(request("new", None), now).unwrap_err().code,
        ErrorCode::Forbidden
    );
    assert_eq!(
        store.verify("bot-1", "status-brief").unwrap().text,
        skill_text("original")
    );
    assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 2);
}

#[derive(Default)]
struct Runtime {
    calls: Mutex<Vec<(AgentPurpose, String, bool)>>,
}

#[async_trait]
impl BotAgentRuntime for Runtime {
    async fn available_agents(&self, _: &str) -> CoreResult<Vec<AgentCapability>> {
        Ok(["codex", "claude"]
            .into_iter()
            .map(|id| AgentCapability {
                id: id.into(),
                available: true,
                enforces_read_only: true,
                model: None,
                effort: None,
            })
            .collect())
    }

    async fn run(
        &self,
        request: AgentRunRequest,
        _: watch::Receiver<bool>,
    ) -> CoreResult<AgentReply> {
        if request.language == Language::English {
            assert!(request.system_prompt.contains("Respond in English."));
        }
        if request.language == Language::SimplifiedChinese {
            assert!(request.system_prompt.contains("请使用简体中文回答"));
        }
        self.calls.lock().unwrap().push((
            request.purpose,
            request.agent_id.clone(),
            request.read_only(),
        ));
        let text = match request.purpose {
            AgentPurpose::Plan => "Inspect the project and run the existing checks.",
            AgentPurpose::Execute => "The project checks passed.",
            AgentPurpose::Inspect => {
                "{\"verdict\":\"confirmed\",\"evidence\":\"Read README and the results.\"}"
            }
            AgentPurpose::CrossReview => {
                "{\"verdict\":\"approve\",\"findings\":\"Read the changes and found no required fixes.\"}"
            }
        };
        Ok(AgentReply {
            text: text.into(),
            session_id: Some("session".into()),
        })
    }

    async fn run_check(
        &self,
        _: &AgentRunRequest,
        check: &AcceptanceCheck,
        _: watch::Receiver<bool>,
    ) -> CoreResult<CheckResult> {
        Ok(CheckResult {
            command: check.command.clone(),
            exit_code: 0,
            output: "ok".into(),
        })
    }
}

#[tokio::test]
async fn supervised_work_plans_verifies_and_cross_reviews_before_completion() {
    let store: Arc<dyn BotStoreApi> = Arc::new(SqliteBotStore::in_memory().unwrap());
    let now = OffsetDateTime::now_utc();
    let bot = store
        .save_bot(
            serde_json::from_value(json!({
                "name":"Audit","defaultAgent":"codex","rules":{"crossReview":true}
            }))
            .unwrap(),
            now,
        )
        .unwrap()
        .draft
        .id
        .unwrap();
    let room = store
        .save_conversation(
            serde_json::from_value(json!({
                "name":"Audit","kind":"direct","memberIds":[bot],"approvalLevel":"auto"
            }))
            .unwrap(),
            now,
        )
        .unwrap()
        .draft
        .id
        .unwrap();
    let runtime = Arc::new(Runtime::default());
    let supervisor = BotSupervisor::new(store, runtime.clone(), 2).unwrap();
    let draft: ExecutionDraft = serde_json::from_value(json!({
        "botId":bot,"conversationId":room,"hostId":"local","target":"project","goal":"Verify changes",
        "mode":"supervised","language":"en","acceptance":[{"command":"git status"}]
    })).unwrap();
    let execution = supervisor.submit(draft).unwrap();
    let id = execution.draft.id.unwrap();
    let plan = supervisor.dispatch(&id).await.unwrap();
    assert_eq!(plan.waiting_for, Some(WaitReason::Plan));
    let complete = supervisor.approve_plan(&id, plan.revision).await.unwrap();
    assert_eq!(complete.state, ExecutionState::Done);
    assert_eq!(
        complete.verification.unwrap()["crossReview"]["verdict"],
        "approve"
    );
    assert_eq!(
        *runtime.calls.lock().unwrap(),
        [
            (AgentPurpose::Plan, "codex".into(), true),
            (AgentPurpose::Execute, "codex".into(), false),
            (AgentPurpose::CrossReview, "claude".into(), true),
        ]
    );
    let report = supervisor.report(&id, ReportFormat::Json).unwrap();
    let data: Value = serde_json::from_str(&report.content).unwrap();
    assert_eq!(data["execution"]["state"], "done");
    assert!(data["events"].as_array().unwrap().len() >= 5);
}

#[test]
fn review_parsers_fail_closed_on_unreadable_output() {
    assert_eq!(
        ConclusionInspector::parse("codex", None, "Looks good", Language::English).verdict,
        InspectionVerdict::Unsure
    );
    assert_eq!(
        CrossReviewer::parse("claude", None, "{\"verdict\":\"yes\"}", Language::English).verdict,
        ReviewVerdict::Unsure
    );
    assert_eq!(
        ConclusionInspector::parse(
            "codex",
            None,
            "```json\n{\"verdict\":\"refuted\",\"evidence\":\"Missing file\"}\n```",
            Language::English
        )
        .verdict,
        InspectionVerdict::Refuted
    );
}

async fn rpc(module: &BotsModule, method: &str, params: Value) -> RpcResponse {
    module
        .handle_rpc(RpcRequest {
            id: "request-42".into(),
            method: method.into(),
            params,
            timeout_ms: None,
        })
        .await
}

#[tokio::test]
async fn core_module_dispatches_each_namespace_and_returns_protocol_errors() {
    let store = Arc::new(SqliteBotStore::in_memory().unwrap());
    let directory = tempfile::tempdir().unwrap();
    let module =
        BotsModule::new(store).with_skills(Arc::new(BotSkillStore::new(directory.path(), "1.0")));
    assert_eq!(module.domain_id(), DomainId::Bots);
    let saved = rpc(&module, "bots.create", json!({"name":"Build Bot"})).await;
    assert_eq!(saved.id, "request-42");
    let bot = saved.result.unwrap()["id"].as_str().unwrap().to_owned();
    let room = rpc(
        &module,
        "bots.conversations.save",
        json!({
            "kind":"direct","name":"Build","memberIds":[bot]
        }),
    )
    .await
    .result
    .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let queued = rpc(
        &module,
        "executions.create",
        json!({
            "botId":bot,"conversationId":room,"hostId":"local","target":"project","goal":"Build"
        }),
    )
    .await
    .result
    .unwrap();
    assert_eq!(queued["state"], "queued");
    assert_eq!(
        rpc(
            &module,
            "executions.transition",
            json!({
                "id":queued["id"],"expectedRevision":0,"state":"done"
            })
        )
        .await
        .error
        .unwrap()
        .code,
        ErrorCode::Forbidden
    );
    assert!(
        rpc(&module, "executions.cancel", json!({"id":queued["id"]}))
            .await
            .ok
    );
    assert!(rpc(&module, "schedules.save", json!({
        "conversationId":room,"name":"Review","prompt":"Check status","kind":"interval","intervalMinutes":10
    })).await.ok);
    assert_eq!(
        rpc(&module, "tasks.create", json!({"title":"Read the docs"}))
            .await
            .result
            .unwrap()["stage"],
        "plan"
    );
    let text = skill_text("v1");
    assert!(
        rpc(
            &module,
            "bot_skills.install",
            json!({
                "botId":bot,"name":"status-brief","text":text,"sha256":sha256(text.as_bytes())
            })
        )
        .await
        .ok
    );
    assert_eq!(
        rpc(&module, "bot_skills.list", json!({"botId":bot}))
            .await
            .result
            .unwrap(),
        json!(["status-brief"])
    );
    assert_eq!(
        rpc(&module, "bots.get", json!({}))
            .await
            .error
            .unwrap()
            .code,
        ErrorCode::InvalidArgument
    );
    assert_eq!(
        rpc(&module, "bots.unknown", Value::Null)
            .await
            .error
            .unwrap()
            .code,
        ErrorCode::NotFound
    );
}

#[tokio::test]
async fn schedule_tick_queues_once_and_settles_from_execution_outcome() {
    use elo_bots::{schedules::RunState, supervisor::ScheduleDispatchSettings};
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("moshi-core.sqlite");
    let store: Arc<dyn BotStoreApi> = Arc::new(SqliteBotStore::open(&path).unwrap());
    let desktop = rusqlite::Connection::open(path).unwrap();
    let now = OffsetDateTime::now_utc();
    let bot = store
        .save_bot(
            serde_json::from_value(json!({"name":"Scheduler"})).unwrap(),
            now,
        )
        .unwrap()
        .draft
        .id
        .unwrap();
    let room = store
        .save_conversation(
            serde_json::from_value(json!({
                "name":"Checks","kind":"direct","memberIds":[bot]
            }))
            .unwrap(),
            now,
        )
        .unwrap()
        .draft
        .id
        .unwrap();
    let schedule = store.save_schedule(serde_json::from_value(json!({
        "conversationId":room,"name":"Check","prompt":"Read project status","kind":"interval","intervalMinutes":10
    })).unwrap(), now).unwrap().draft.id.unwrap();
    let run = store
        .enqueue_manual_run(&schedule, "manual-1", now)
        .unwrap();
    let supervisor = BotSupervisor::new(store.clone(), Arc::new(Runtime::default()), 1).unwrap();
    let settings = ScheduleDispatchSettings {
        default_host_id: "local".into(),
        language: Language::SimplifiedChinese,
        limit: 10,
    };
    desktop
        .execute_batch(
            "INSERT INTO settings VALUES
            ('botsGloballyPaused', 'true'), ('botsPauseGeneration', '1'),
            ('maxRounds', '2'), ('maxDurationHours', '0.016666666666666666');",
        )
        .unwrap();
    assert_eq!(
        supervisor.tick_schedules(&settings, now).unwrap_err().code,
        ErrorCode::Conflict,
    );
    assert_eq!(
        store
            .enqueue_manual_run(&schedule, "paused", now)
            .unwrap_err()
            .code,
        ErrorCode::Conflict,
    );
    desktop
        .execute(
            "UPDATE settings SET value='false' WHERE key='botsGloballyPaused'",
            [],
        )
        .unwrap();
    let tick = supervisor.tick_schedules(&settings, now).unwrap();
    assert_eq!(tick.queued.len(), 1);
    assert_eq!(tick.queued[0].draft.max_rounds, 2);
    let deadline = tick.queued[0].draft.deadline_at.as_ref().unwrap();
    assert_eq!(
        OffsetDateTime::parse(deadline, &time::format_description::well_known::Rfc3339)
            .unwrap()
            .unix_timestamp(),
        now.unix_timestamp() + 60,
    );
    assert_eq!(
        tick.queued[0].draft.batch_id.as_deref(),
        Some(run.id.as_str())
    );
    assert!(
        supervisor
            .tick_schedules(&settings, now)
            .unwrap()
            .queued
            .is_empty()
    );
    let id = tick.queued[0].draft.id.as_deref().unwrap();
    let paused = supervisor.pause(id, tick.queued[0].revision).unwrap();
    assert_eq!(paused.waiting_for, Some(WaitReason::Pause));
    assert_eq!(
        supervisor.resume(id, paused.revision).await.unwrap().state,
        ExecutionState::Queued
    );
    let complete = supervisor.dispatch(id).await.unwrap();
    assert_eq!(complete.state, ExecutionState::Done);
    assert_eq!(complete.rounds, 1);
    assert_eq!(complete.draft.native_session_id.as_deref(), Some("session"));
    let tick = supervisor
        .tick_schedules(&settings, OffsetDateTime::now_utc())
        .unwrap();
    assert_eq!(tick.settled[0].id, run.id);
    assert_eq!(tick.settled[0].state, RunState::Succeeded);
}
