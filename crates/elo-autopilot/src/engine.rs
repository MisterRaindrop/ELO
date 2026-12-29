use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::traits::{RemoteCommandRunnerApi, ShellServicesApi};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{Mutex as AsyncMutex, Notify};
use tokio::time::Instant;
use uuid::Uuid;

use crate::browser::{BrowserAction, BrowserBridge, DesignCapture, design_follow_up};
use crate::config::{Isolation, Language, WorkspaceConfig, WorkspaceSettings};
use crate::control_server::{ControlAccess, GrantOptions};
use crate::db::db_error;
use crate::policy::{Risk, classify_risk, read_only_command_verdict};
use crate::process::{Cancellation, cancelled_error};
use crate::store::{AutopilotStore, Entity, Records, nonempty, now, object};
use crate::verification::{VerificationResult, VerificationRunner};
use crate::worktree::{RunWorktree, WorktreeRuntime};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunState {
    Queued,
    Preparing,
    Running,
    Verifying,
    CrossReviewing,
    WaitingDecision,
    WaitingApproval,
    RateLimited,
    Paused,
    InboxReady,
    SilentDone,
    Merged,
    PrOpened,
    Discarded,
    Failed,
    Cancelled,
}

impl RunState {
    pub fn terminal(self) -> bool {
        matches!(
            self,
            Self::SilentDone
                | Self::Merged
                | Self::PrOpened
                | Self::Discarded
                | Self::Failed
                | Self::Cancelled
        )
    }

    pub fn can_transition(self, next: Self) -> bool {
        use RunState::*;
        if next == Cancelled {
            return !self.terminal();
        }
        if next == Paused {
            return matches!(
                self,
                Queued
                    | Preparing
                    | Running
                    | Verifying
                    | CrossReviewing
                    | WaitingDecision
                    | WaitingApproval
                    | RateLimited
            );
        }
        if next == Failed {
            return matches!(
                self,
                Preparing
                    | Running
                    | Verifying
                    | CrossReviewing
                    | WaitingDecision
                    | WaitingApproval
            );
        }
        matches!(
            (self, next),
            (Queued, Preparing)
                | (Preparing, Running)
                | (
                    Running,
                    Verifying
                        | CrossReviewing
                        | WaitingDecision
                        | WaitingApproval
                        | RateLimited
                        | InboxReady
                        | SilentDone
                )
                | (
                    Verifying,
                    Running | CrossReviewing | WaitingApproval | InboxReady | SilentDone
                )
                | (
                    CrossReviewing,
                    Running | WaitingApproval | InboxReady | SilentDone
                )
                | (WaitingDecision, Running)
                | (WaitingApproval, InboxReady | SilentDone)
                | (
                    Paused | RateLimited | InboxReady | SilentDone | Failed,
                    Queued
                )
                | (InboxReady, Merged | PrOpened | Discarded)
        )
    }

    fn from_record(run: &Value) -> CoreResult<Self> {
        serde_json::from_value(run["state"].clone()).map_err(|e| CoreError::internal(e.to_string()))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum IterationPhase {
    Planning,
    Executing,
    Verifying,
    DesignReview,
    AwaitingApproval,
    Completed,
    Failed,
    Cancelled,
    Paused,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateRun {
    pub project_id: String,
    pub goal: String,
    pub title: Option<String>,
    pub kind: Option<String>,
    pub trigger: Option<String>,
    pub loop_id: Option<String>,
    pub task_id: Option<String>,
    pub read_only: Option<bool>,
    pub backend: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub verify_commands: Option<Vec<String>>,
    pub cross_review_enabled: Option<bool>,
    pub fingerprint: Option<String>,
}

#[derive(Clone)]
pub struct AgentTurn {
    pub run: Value,
    pub workspace: WorkspaceConfig,
    pub worktree: RunWorktree,
    pub prompt: String,
    pub iteration: u64,
    pub read_only: bool,
    pub cancellation: Cancellation,
    pub control_env: std::collections::BTreeMap<String, String>,
    /// SSH backends must apply these argv entries to expose the run's
    /// loopback-only control endpoint on the remote execution host.
    pub ssh_extra_args: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct TurnOutcome {
    pub summary: String,
    pub design_review: bool,
    pub approval: Option<ApprovalRequest>,
    pub artifacts: Vec<Artifact>,
}

#[derive(Debug, Clone)]
pub struct ApprovalRequest {
    pub title: String,
    pub detail: String,
    pub risk: Risk,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Artifact {
    pub kind: String,
    pub name: String,
    pub path: Option<String>,
    pub data: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewResult {
    pub backend: String,
    pub changes_requested: bool,
    pub findings: String,
}

/// Integration point for the agent backend. A read-only request must be run
/// with the backend's read-only sandbox and tool restrictions.
#[async_trait]
pub trait AutopilotDriver: Send + Sync {
    async fn plan(&self, turn: &AgentTurn) -> CoreResult<String> {
        Ok(turn.prompt.clone())
    }

    async fn execute(&self, turn: &AgentTurn, plan: &str) -> CoreResult<TurnOutcome>;

    async fn review(&self, turn: &AgentTurn) -> CoreResult<ReviewResult> {
        let _ = turn;
        Err(CoreError::new(
            ErrorCode::Unavailable,
            "No cross-review backend configured",
        ))
    }

    async fn worker(&self, turn: &AgentTurn, worker: &Value) -> CoreResult<String> {
        let _ = (turn, worker);
        Err(CoreError::new(
            ErrorCode::Unavailable,
            "No worker backend configured",
        ))
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnWorker {
    pub prompt: String,
    pub backend: Option<String>,
    pub read_only: Option<bool>,
    pub worktree: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AskDecision {
    pub title: String,
    pub question: String,
    pub options: Option<Vec<String>>,
    pub allow_custom: Option<bool>,
}

pub struct EngineDependencies {
    pub store: AutopilotStore,
    pub runner: Arc<dyn RemoteCommandRunnerApi>,
    pub shell: Arc<dyn ShellServicesApi>,
    pub driver: Arc<dyn AutopilotDriver>,
    pub worktree_root: String,
    pub language: Language,
}

#[derive(Clone)]
pub struct AutopilotEngine(Arc<Engine>);

struct Engine {
    store: AutopilotStore,
    runner: Arc<dyn RemoteCommandRunnerApi>,
    driver: Arc<dyn AutopilotDriver>,
    verification: VerificationRunner,
    worktrees: WorktreeRuntime,
    browser: BrowserBridge,
    language: Language,
    active: Mutex<HashSet<String>>,
    cancellations: Mutex<HashMap<String, Cancellation>>,
    direct_locks: Mutex<HashMap<String, std::sync::Weak<AsyncMutex<()>>>>,
    verification_locks: Mutex<HashMap<String, std::sync::Weak<AsyncMutex<()>>>>,
    control: Mutex<Option<ControlAccess>>,
    changed: Notify,
    scheduler_started: Arc<AtomicBool>,
}

impl AutopilotEngine {
    pub fn new(deps: EngineDependencies) -> Self {
        Self(Arc::new(Engine {
            store: deps.store,
            verification: VerificationRunner::new(deps.runner.clone()),
            worktrees: WorktreeRuntime::new(deps.runner.clone(), deps.worktree_root),
            browser: BrowserBridge::new(deps.shell),
            runner: deps.runner,
            driver: deps.driver,
            language: deps.language,
            active: Mutex::default(),
            cancellations: Mutex::default(),
            direct_locks: Mutex::default(),
            verification_locks: Mutex::default(),
            control: Mutex::default(),
            changed: Notify::new(),
            scheduler_started: Arc::default(),
        }))
    }

    pub fn store(&self) -> &AutopilotStore {
        &self.0.store
    }
    pub fn language(&self) -> Language {
        self.0.language
    }
    pub fn browser(&self) -> &BrowserBridge {
        &self.0.browser
    }
    pub(crate) fn runner(&self) -> &dyn RemoteCommandRunnerApi {
        self.0.runner.as_ref()
    }
    pub(crate) fn changed(&self) -> &Notify {
        &self.0.changed
    }
    pub(crate) fn wake(&self) {
        self.0.changed.notify_waiters();
        self.0.changed.notify_one();
    }

    pub(crate) fn scheduler_lease(&self) -> CoreResult<SchedulerLease> {
        let lease = self.0.scheduler_started.clone();
        if lease.swap(true, Ordering::AcqRel) {
            return Err(conflict("Autopilot scheduler is already running"));
        }
        Ok(SchedulerLease(lease))
    }

    pub(crate) fn set_control(&self, control: ControlAccess) -> CoreResult<()> {
        let mut current = self.0.control.lock().unwrap_or_else(|p| p.into_inner());
        if current.as_ref().is_some_and(ControlAccess::is_running) {
            return Err(conflict("Autopilot control server is already running"));
        }
        *current = Some(control);
        Ok(())
    }

    pub fn create_run(&self, input: CreateRun) -> CoreResult<Value> {
        let run = self
            .store()
            .transaction(|records| self.create_run_in(records, input))?;
        self.wake();
        Ok(run)
    }

    pub(crate) fn create_run_in(
        &self,
        records: &Records<'_>,
        input: CreateRun,
    ) -> CoreResult<Value> {
        let project = records.require(Entity::Project, &input.project_id)?;
        let settings = records.settings()?;
        if let Some(loop_id) = &input.loop_id
            && records.require(Entity::Loop, loop_id)?["projectId"] != input.project_id
        {
            return Err(CoreError::invalid_argument(
                "Loop belongs to a different project",
            ));
        }
        if let Some(task_id) = &input.task_id
            && let Some(task) = records.get(Entity::Task, task_id)?
            && task["projectId"] != input.project_id
        {
            return Err(CoreError::invalid_argument(
                "Task belongs to a different project",
            ));
        }
        let goal = input.goal.trim();
        if goal.is_empty() {
            return Err(CoreError::invalid_argument("Run goal must not be empty"));
        }
        let title = input
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| goal.chars().take(80).collect());
        let kind = input.kind.as_deref().unwrap_or("general");
        let resolve_backend = input.backend.is_none();
        let default_backend = project["defaultBackend"]
            .as_str()
            .or(settings["defaultBackend"].as_str());
        let backend = input.backend.as_deref().or(default_backend);
        // For an implicit backend, elo.yaml can still change the choice at execution.
        // Keep only explicit overrides until then so their provenance is unambiguous.
        let defaults = if !resolve_backend && backend == default_backend {
            &project
        } else {
            &Value::Null
        };
        let run = records.create(Entity::Run, json!({
            "projectId":input.project_id,"loopId":input.loop_id,"taskId":input.task_id,"title":title,"goal":goal,
            "kind":kind,"trigger":input.trigger.as_deref().unwrap_or("manual"),"readOnly":input.read_only.unwrap_or(kind == "audit"),
            "backend":backend,
            "model":input.model.as_deref().or(defaults["defaultModel"].as_str()),
            "effort":input.effort.as_deref().or(defaults["defaultEffort"].as_str()),
            "state":RunState::Queued,"verifyCommands":input.verify_commands,"crossReviewEnabled":input.cross_review_enabled,
            "fingerprint":input.fingerprint,"maxRounds":settings["defaultMaxRounds"],
            "maxVerifyRetries":settings["defaultMaxVerifyRetries"],"maxReviewRetries":settings["defaultMaxReviewRetries"]
        }))?;
        let id = nonempty(&run["id"], "id")?;
        if resolve_backend {
            records.create(Entity::Checkpoint, json!({"id":id,"resolveBackend":true}))?;
        }
        records.event(id, "state", self.copy("Run queued", "任务已排队"), None)?;
        Ok(run)
    }

    pub fn status(&self, run_id: &str) -> CoreResult<Value> {
        self.store().read(|r| {
            let run = r.require(Entity::Run, run_id)?;
            let project = r.require(Entity::Project, nonempty(&run["projectId"], "projectId")?)?;
            Ok(json!({
                "run":run,"project":{"id":project["id"],"name":project["name"],"location":project["location"],"isolation":project["isolation"]},
                "subWorkers":r.list(Entity::Worker, Some(run_id))?,
                "findingsCount":r.list(Entity::Finding, Some(run_id))?.len()
            }))
        })
    }

    pub async fn workspace_config(&self, project_id: &str) -> CoreResult<WorkspaceConfig> {
        let (project, saved) = self.store().read(|records| {
            let project = records.require(Entity::Project, project_id)?;
            let mut settings = serde_json::Map::new();
            for workspace in records.list(Entity::Workspace, Some(project_id))? {
                settings.extend(object(workspace["settings"].clone())?);
            }
            let saved: WorkspaceSettings = serde_json::from_value(Value::Object(settings))
                .map_err(|e| {
                    CoreError::invalid_argument(format!("Invalid workspace settings: {e}"))
                })?;
            Ok((project, saved))
        })?;
        WorkspaceConfig::load(self.runner(), &project, saved).await
    }

    pub async fn run_once(&self, id: &str) -> CoreResult<Value> {
        self.run_once_until(id, &Cancellation::default()).await
    }

    pub(crate) async fn run_once_until(&self, id: &str, stop: &Cancellation) -> CoreResult<Value> {
        stop.check()?;
        let _guard = self.claim(id)?;
        let cancellation = self.cancellation(id);
        let started =
            self.store().transaction(|records| {
                let run = records.require(Entity::Run, id)?;
                if RunState::from_record(&run)? != RunState::Queued {
                    return Err(conflict("Only a queued run can start"));
                }
                self.transition(records, &run, RunState::Preparing, None, json!({
                "startedAt":run["startedAt"].as_str().map(str::to_owned).unwrap_or_else(now),
                "finishedAt":null,"failure":null,
            }), self.copy("Preparing workspace", "正在准备工作区"))
            })?;
        let duration = Duration::from_secs(
            self.store().settings()?["maxDurationMinutes"]
                .as_u64()
                .unwrap_or(240)
                * 60,
        );
        let deadline = tokio::time::sleep(duration);
        tokio::pin!(deadline);
        let execution = self.execute_run(id, started, &cancellation);
        tokio::pin!(execution);
        let result = tokio::select! {
            result = &mut execution => result,
            () = stop.cancelled() => {
                let state = RunState::from_record(&self.store().require(Entity::Run, id)?)?;
                if matches!(state, RunState::Preparing | RunState::Running | RunState::Verifying | RunState::CrossReviewing | RunState::WaitingDecision) {
                    let _ = self.pause(id);
                }
                cancellation.cancel();
                execution.await
            }
            () = &mut deadline => {
                cancellation.cancel();
                // Let preparation and other transactional operations finish rollback.
                let result = execution.await;
                match result {
                    Err(e) if e.code == ErrorCode::Cancelled => Err(CoreError::new(ErrorCode::Timeout, self.copy("Run exceeded its duration limit", "任务超过运行时限"))),
                    other => other,
                }
            }
        };
        if let Err(error) = result {
            self.store().transaction(|records| {
                let run = records.require(Entity::Run, id)?;
                let state = RunState::from_record(&run)?;
                if state.can_transition(RunState::Failed) {
                    self.transition(
                        records,
                        &run,
                        RunState::Failed,
                        Some(IterationPhase::Failed),
                        json!({"failure":error.message,"finishedAt":now(),"unread":true}),
                        self.copy("Run failed", "任务失败"),
                    )?;
                    self.close_gates(records, id)?;
                }
                Ok(())
            })?;
        }
        self.end_control(id, &cancellation)?;
        self.store().require(Entity::Run, id)
    }

    async fn execute_run(
        &self,
        id: &str,
        mut run: Value,
        cancellation: &Cancellation,
    ) -> CoreResult<()> {
        let project_id = nonempty(&run["projectId"], "projectId")?;
        let workspace = cancel_on(cancellation, self.workspace_config(project_id)).await?;
        let read_only = run["readOnly"] == true || workspace.requires_read_only();
        let _direct_lock = if !read_only && workspace.isolation == Isolation::DirectLock {
            let path = if workspace.location.is_local() {
                std::fs::canonicalize(&workspace.path).map_or_else(
                    |_| workspace.path.clone(),
                    |p| p.to_string_lossy().into_owned(),
                )
            } else {
                workspace.path.clone()
            };
            let lock = named_lock(
                &self.0.direct_locks,
                &format!("{}:{path}", workspace.location.host_id()),
            );
            Some(cancel_on(cancellation, async { Ok(lock.lock_owned().await) }).await?)
        } else {
            None
        };
        let checkpoint = self
            .store()
            .get(Entity::Checkpoint, id)?
            .unwrap_or(Value::Null);
        let backend = if checkpoint["resolveBackend"] == true {
            workspace.default_backend.as_str()
        } else {
            nonempty(&run["backend"], "backend")?
        }
        .to_owned();
        enforce_backend(&workspace, &backend)?;
        let worktree = if checkpoint["worktreeSetupPending"] != true && !run["worktree"].is_null() {
            parse_worktree(&run["worktree"], &workspace)?
        } else {
            if checkpoint["worktreeSetupPending"] == true && !run["worktree"].is_null() {
                self.0
                    .worktrees
                    .rollback(&parse_worktree(&run["worktree"], &workspace)?)
                    .await?;
                self.store()
                    .update(Entity::Run, id, json!({"worktree":null}))?;
            }
            let id = id.to_owned();
            let store = self.store().clone();
            let checkpoint_id = id.clone();
            let worktree = self
                .0
                .worktrees
                .prepare_with_checkpoint(
                    &workspace,
                    &id,
                    read_only,
                    cancellation,
                    move |worktree| {
                        store.transaction(|r| {
                            r.update(Entity::Run, &checkpoint_id, json!({"worktree":worktree}))?;
                            r.save(
                                Entity::Checkpoint,
                                json!({"id":checkpoint_id,"worktreeSetupPending":true}),
                            )?;
                            Ok(())
                        })
                    },
                )
                .await?;
            self.store().transaction(|r| {
                r.update(Entity::Run, &id, json!({"worktree":worktree}))?;
                r.save(
                    Entity::Checkpoint,
                    json!({"id":id,"worktreeSetupPending":false}),
                )?;
                Ok(())
            })?;
            worktree
        };
        cancellation.check()?;
        let mut launch = json!({"readOnly":read_only,"backend":backend});
        if checkpoint["resolveBackend"] == true {
            let project = self.store().require(Entity::Project, project_id)?;
            let default_backend = project["defaultBackend"]
                .as_str()
                .or(run["backend"].as_str());
            if Some(backend.as_str()) == default_backend {
                for (field, default) in [("model", "defaultModel"), ("effort", "defaultEffort")] {
                    if run[field].is_null() {
                        launch[field] = project[default].clone();
                    }
                }
            }
        }
        run = self.change(
            id,
            RunState::Preparing,
            RunState::Running,
            None,
            launch,
            self.copy("Workspace ready", "工作区已就绪"),
        )?;
        let goal = nonempty(&run["goal"], "goal")?;
        let mut prompt = checkpoint["prompt"].as_str().unwrap_or(goal).to_owned();
        let mut retries = run["verifyRetries"].as_u64().unwrap_or_default();
        let mut review_retries = run["reviewRetries"].as_u64().unwrap_or_default();
        let control = self.control();
        let grant = control
            .as_ref()
            .map(|access| {
                access.issue(
                    id,
                    GrantOptions {
                        read_only,
                        ..GrantOptions::default()
                    },
                )
            })
            .transpose()?;

        let launch = grant
            .as_ref()
            .map(|grant| grant.launch_config(&worktree.location))
            .transpose()?
            .unwrap_or_default();

        loop {
            cancellation.check()?;
            let (iteration_id, number) = self.begin_iteration(id, &prompt)?;
            let turn = AgentTurn {
                run: self.store().require(Entity::Run, id)?,
                workspace: workspace.clone(),
                worktree: worktree.clone(),
                prompt: prompt.clone(),
                iteration: number,
                read_only,
                cancellation: cancellation.clone(),
                control_env: launch.env.clone(),
                ssh_extra_args: launch.ssh_args.clone(),
            };
            let plan = cancel_on(cancellation, self.0.driver.plan(&turn)).await?;
            self.phase(
                id,
                RunState::Running,
                IterationPhase::Executing,
                self.copy("Executing iteration", "正在执行迭代"),
            )?;
            let outcome = cancel_on(cancellation, self.0.driver.execute(&turn, &plan)).await?;
            self.save_outcome(id, &iteration_id, &outcome)?;

            let commands = effective_commands(&turn.run, &workspace, None)?;
            if !commands.is_empty() {
                self.change(
                    id,
                    RunState::Running,
                    RunState::Verifying,
                    Some(IterationPhase::Verifying),
                    json!({}),
                    self.copy("Running verification", "正在执行验证"),
                )?;
                let record = self
                    .verify_in_workspace(
                        id,
                        Some(&iteration_id),
                        &workspace,
                        &worktree,
                        &commands,
                        read_only,
                        cancellation,
                    )
                    .await?;
                if record["passed"] != true {
                    if retries >= run["maxVerifyRetries"].as_u64().unwrap_or_default() {
                        return Err(conflict(
                            self.copy("Verification retry limit reached", "已达到验证重试上限"),
                        ));
                    }
                    retries += 1;
                    prompt = verification_feedback(&record, self.language());
                    self.retry(
                        id,
                        RunState::Verifying,
                        &prompt,
                        json!({"verifyRetries":retries}),
                    )?;
                    continue;
                }
            }

            let mut state = RunState::from_record(&self.store().require(Entity::Run, id)?)?;
            let review = turn.run["crossReviewEnabled"]
                .as_bool()
                .or(workspace.cross_review.enabled)
                .unwrap_or(false);
            if review || outcome.design_review {
                self.change(
                    id,
                    state,
                    RunState::CrossReviewing,
                    Some(IterationPhase::DesignReview),
                    json!({}),
                    self.copy("Reviewing iteration", "正在审查迭代"),
                )?;
                state = RunState::CrossReviewing;
            }
            if outcome.design_review {
                self.design_review(id, &workspace, cancellation).await?;
            }
            if review {
                let mut review_turn = turn.clone();
                review_turn.read_only = true;
                // Verification/review can be read-only even when the main run is writable.
                // Never pass the parent write-capable grant to the reviewer.
                review_turn.control_env.clear();
                review_turn.ssh_extra_args.clear();
                let settings = self.store().settings()?;
                let reviewer = workspace
                    .cross_review
                    .reviewer_backend
                    .as_deref()
                    .or(settings["defaultCrossReviewBackend"].as_str())
                    .unwrap_or("codex");
                enforce_backend(&workspace, reviewer)?;
                review_turn.run["backend"] = json!(reviewer);
                let review = cancel_on(cancellation, self.0.driver.review(&review_turn)).await?;
                self.store().transaction(|records| {
                    let current = records.require(Entity::Run, id)?;
                    require_state(&current, RunState::CrossReviewing)?;
                    records.update(Entity::Run, id, json!({"lastCrossReview":{
                        "backend":review.backend,"verdict":if review.changes_requested {"changes_requested"} else {"approve"},
                        "findings":review.findings,"attempt":review_retries+1,"at":now()
                    }}))?;
                    records.event(id, "cross_review", self.copy("Cross-review finished", "交叉审查结束"), Some(&review.findings))?;
                    Ok(())
                })?;
                if review.changes_requested {
                    if review_retries >= run["maxReviewRetries"].as_u64().unwrap_or_default() {
                        return Err(conflict(
                            self.copy("Review retry limit reached", "已达到审查重试上限"),
                        ));
                    }
                    review_retries += 1;
                    prompt = review.findings;
                    self.retry(
                        id,
                        RunState::CrossReviewing,
                        &prompt,
                        json!({"reviewRetries":review_retries}),
                    )?;
                    continue;
                }
            }
            let latest = self.store().require(Entity::Run, id)?;
            require_state(&latest, state)?;
            if let Some(approval) = outcome.approval {
                self.open_approval(id, state, &approval)?;
            } else {
                let findings = self.store().list(Entity::Finding, Some(id))?;
                let next = if read_only
                    && outcome.summary.trim().is_empty()
                    && findings.is_empty()
                    && outcome.artifacts.is_empty()
                {
                    RunState::SilentDone
                } else {
                    RunState::InboxReady
                };
                self.change(id, state, next, Some(IterationPhase::Completed), json!({
                    "summary":outcome.summary,"finishedAt":now(),"unread":next == RunState::InboxReady
                }), self.copy("Run completed", "任务已完成"))?;
            }
            return Ok(());
        }
    }

    fn begin_iteration(&self, id: &str, prompt: &str) -> CoreResult<(String, u64)> {
        self.store().transaction(|r| {
            let run = r.require(Entity::Run, id)?;
            require_state(&run, RunState::Running)?;
            let number = run["rounds"].as_u64().unwrap_or_default() + 1;
            if number > run["maxRounds"].as_u64().unwrap_or_default() {
                return Err(conflict(self.copy("Run reached its round limit", "任务达到迭代上限")));
            }
            let iteration = r.create(Entity::Iteration, json!({"runId":id,"number":number,"phase":IterationPhase::Planning,"prompt":prompt}))?;
            r.update(Entity::Run, id, json!({"rounds":number}))?;
            r.event(id, "turn", self.copy("Planning iteration", "正在规划迭代"), None)?;
            Ok((iteration["id"].as_str().expect("iteration ID").to_owned(), number))
        })
    }

    fn save_outcome(&self, id: &str, iteration: &str, outcome: &TurnOutcome) -> CoreResult<()> {
        self.store().transaction(|r| {
            require_state(&r.require(Entity::Run, id)?, RunState::Running)?;
            r.update(
                Entity::Iteration,
                iteration,
                json!({"summary":outcome.summary}),
            )?;
            r.update(Entity::Run, id, json!({"summary":outcome.summary}))?;
            for artifact in &outcome.artifacts {
                let mut value = serde_json::to_value(artifact)
                    .map_err(|e| CoreError::internal(e.to_string()))?;
                value["runId"] = json!(id);
                r.create(Entity::Artifact, value)?;
            }
            Ok(())
        })
    }

    fn retry(&self, id: &str, expected: RunState, prompt: &str, counters: Value) -> CoreResult<()> {
        self.store().transaction(|r| {
            let run = r.require(Entity::Run, id)?;
            require_state(&run, expected)?;
            self.transition(
                r,
                &run,
                RunState::Running,
                Some(IterationPhase::Failed),
                counters,
                self.copy("Queuing another iteration", "正在安排下一次迭代"),
            )?;
            r.save(Entity::Checkpoint, json!({"id":id,"prompt":prompt}))?;
            Ok(())
        })
    }

    pub fn pause(&self, id: &str) -> CoreResult<Value> {
        let run = self.interrupt(
            id,
            RunState::Paused,
            IterationPhase::Paused,
            self.copy("Run paused", "任务已暂停"),
        )?;
        Ok(run)
    }

    pub async fn cancel(&self, id: &str) -> CoreResult<Value> {
        let run = self.interrupt(
            id,
            RunState::Cancelled,
            IterationPhase::Cancelled,
            self.copy("Run cancelled", "任务已取消"),
        )?;
        if self.browser().url(id).is_some() {
            let _ = self
                .browser()
                .request(id, BrowserAction::Close, None, &Cancellation::default())
                .await;
        }
        Ok(run)
    }

    fn interrupt(
        &self,
        id: &str,
        state: RunState,
        phase: IterationPhase,
        title: &str,
    ) -> CoreResult<Value> {
        // Order the persisted transition and the cancellation signal with
        // respect to claiming or resuming a run.
        let _active = self.0.active.lock().unwrap_or_else(|p| p.into_inner());
        let run = self.store().transaction(|r| {
            let run = r.require(Entity::Run, id)?;
            if RunState::from_record(&run)? == state {
                return Ok(run);
            }
            let patch = if state == RunState::Cancelled {
                json!({"finishedAt":now()})
            } else {
                json!({})
            };
            let run = self.transition(r, &run, state, Some(phase), patch, title)?;
            self.close_gates(r, id)?;
            Ok(run)
        })?;
        self.cancellation(id).cancel();
        if let Some(control) = self.control() {
            control.revoke_run(id)?;
        }
        self.wake();
        Ok(run)
    }

    pub fn resume(&self, id: &str) -> CoreResult<Value> {
        self.queue_again(id, None, None)
    }

    pub fn follow_up(&self, id: &str, prompt: &str) -> CoreResult<Value> {
        self.queue_again(id, Some(nonempty(&json!(prompt), "prompt")?), None)
    }

    fn queue_again(
        &self,
        id: &str,
        prompt: Option<&str>,
        note: Option<Value>,
    ) -> CoreResult<Value> {
        let active = self.0.active.lock().unwrap_or_else(|p| p.into_inner());
        if active.contains(id) {
            return Err(conflict("Run is still stopping"));
        }
        let run = self.store().transaction(|r| {
            let run = r.require(Entity::Run, id)?;
            let current = RunState::from_record(&run)?;
            if prompt.is_none() && !matches!(current, RunState::Paused | RunState::RateLimited) {
                return Err(conflict("Only paused or rate-limited runs can resume"));
            }
            let mut patch =
                json!({"finishedAt":null,"failure":null,"rateLimitResetsAt":null,"unread":false});
            let rounds = run["rounds"].as_u64().unwrap_or_default();
            let max = run["maxRounds"].as_u64().unwrap_or(1);
            if rounds >= max {
                patch["maxRounds"] =
                    json!(rounds + r.settings()?["defaultMaxRounds"].as_u64().unwrap_or(20));
            }
            if let Some(prompt) = prompt {
                patch["verifyRetries"] = json!(0);
                patch["reviewRetries"] = json!(0);
                r.save(Entity::Checkpoint, json!({"id":id,"prompt":prompt}))?;
            }
            if let Some(note) = note {
                r.create(Entity::ReviewNote, note)?;
            }
            self.transition(
                r,
                &run,
                RunState::Queued,
                None,
                patch,
                self.copy("Run queued", "任务已排队"),
            )
        })?;
        self.0
            .cancellations
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(id);
        self.wake();
        Ok(run)
    }

    pub async fn browser_action(
        &self,
        id: &str,
        action: BrowserAction,
        url: Option<&str>,
    ) -> CoreResult<Value> {
        let run = self.store().require(Entity::Run, id)?;
        if action != BrowserAction::Close && RunState::from_record(&run)? == RunState::Cancelled {
            return Err(cancelled_error());
        }
        let cancellation = if action == BrowserAction::Close {
            Cancellation::default()
        } else {
            self.cancellation(id)
        };
        let result = self
            .browser()
            .request(id, action, url, &cancellation)
            .await?;
        self.store().transaction(|r| {
            r.event(
                id,
                "browser",
                self.copy("Browser action completed", "浏览器操作已完成"),
                None,
            )?;
            Ok(())
        })?;
        Ok(result)
    }

    pub async fn design_follow_up(&self, id: &str, note: &str) -> CoreResult<Value> {
        let result = self
            .browser_action(id, BrowserAction::Inspect, None)
            .await?;
        let capture = result.get("capture").unwrap_or(&result);
        let parsed: DesignCapture = serde_json::from_value(capture.clone()).map_err(|_| {
            CoreError::new(
                ErrorCode::ProtocolError,
                "Shell response did not contain a Design Mode capture",
            )
        })?;
        let prompt = design_follow_up(&parsed, note, self.language());
        self.queue_again(
            id,
            Some(&prompt),
            Some(json!({"runId":id,"body":note.trim(),"capture":capture})),
        )
    }

    async fn design_review(
        &self,
        id: &str,
        workspace: &WorkspaceConfig,
        cancellation: &Cancellation,
    ) -> CoreResult<()> {
        if let Some(url) = workspace.preview_url.as_deref() {
            self.browser()
                .request(id, BrowserAction::Open, Some(url), cancellation)
                .await?;
        }
        let result = self
            .browser()
            .request(id, BrowserAction::Inspect, None, cancellation)
            .await?;
        self.store().create(Entity::Artifact, json!({
            "runId":id,"kind":"design-capture","name":self.copy("Design Mode capture","设计模式捕获"),"data":result
        }))?;
        Ok(())
    }

    pub async fn verify(
        &self,
        id: &str,
        requested: Option<Vec<String>>,
        grant_read_only: bool,
    ) -> CoreResult<Value> {
        let run = self.store().require(Entity::Run, id)?;
        let cancellation = self.cancellation(id);
        let config = cancel_on(
            &cancellation,
            self.workspace_config(nonempty(&run["projectId"], "projectId")?),
        )
        .await?;
        let worktree = parse_worktree(&run["worktree"], &config)?;
        let commands = effective_commands(&run, &config, requested)?;
        let read_only = run["readOnly"] == true || grant_read_only || config.requires_read_only();
        self.verify_in_workspace(
            id,
            None,
            &config,
            &worktree,
            &commands,
            read_only,
            &cancellation,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn verify_in_workspace(
        &self,
        id: &str,
        iteration: Option<&str>,
        config: &WorkspaceConfig,
        worktree: &RunWorktree,
        commands: &[String],
        read_only: bool,
        cancellation: &Cancellation,
    ) -> CoreResult<Value> {
        for command in commands {
            if classify_risk(command) == Risk::HardFloor {
                return Err(CoreError::forbidden(format!(
                    "{}: {command}",
                    self.copy(
                        "Verify command blocked by hard-floor policy",
                        "安全底线禁止执行验证命令"
                    )
                )));
            }
            if read_only {
                let verdict = read_only_command_verdict(command, self.language());
                if !verdict.allowed {
                    return Err(CoreError::forbidden(verdict.reason.unwrap_or_default()));
                }
            }
        }
        let lock = named_lock(&self.0.verification_locks, id);
        let _guard = cancel_on(cancellation, async { Ok(lock.lock_owned().await) }).await?;
        let VerificationResult { passed, checks } = self
            .0
            .verification
            .run(
                &worktree.location,
                &worktree.work_path,
                commands,
                Duration::from_secs(u64::from(config.verify_timeout_seconds)),
                cancellation,
            )
            .await?;
        cancellation.check()?;
        self.store().transaction(|r| {
            let run = r.require(Entity::Run, id)?;
            let last: u64 = r.0.query_row(
                "SELECT COALESCE(MAX(attempt), 0) FROM autopilot_verification_runs WHERE run_id=?1", [id], |row| row.get(0)
            ).map_err(db_error)?;
            let attempt = last.max(run["lastVerification"]["attempt"].as_u64().unwrap_or_default()) + 1;
            let summary = json!({"passed":passed,"checks":checks,"attempt":attempt,"at":now()});
            let mut record = summary.clone();
            record["runId"] = json!(id);
            record["iterationId"] = json!(iteration);
            r.create(Entity::Verification, record)?;
            r.update(Entity::Run, id, json!({"lastVerification":summary}))?;
            r.event(id, "verify", if passed { self.copy("Verification passed", "验证通过") }
                else { self.copy("Verification failed", "验证失败") }, None)?;
            Ok(summary)
        })
    }

    pub async fn ask(&self, id: &str, request: AskDecision) -> CoreResult<Value> {
        let title = nonempty(&json!(request.title), "title")?.to_owned();
        let question = nonempty(&json!(request.question), "question")?.to_owned();
        let options = request
            .options
            .unwrap_or_default()
            .into_iter()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>();
        let allow_custom = request.allow_custom.unwrap_or(true);
        if !allow_custom && options.is_empty() {
            return Err(CoreError::invalid_argument(
                "A decision must allow a custom answer or specify options",
            ));
        }
        let decision = self.store().transaction(|r| {
            let run = r.require(Entity::Run, id)?;
            require_state(&run, RunState::Running)?;
            let decision = r.create(Entity::Decision, json!({"runId":id,"title":title,"question":question,"options":options,"allowCustom":allow_custom}))?;
            self.transition(r, &run, RunState::WaitingDecision, None, json!({}), self.copy("Waiting for a decision", "正在等待决定"))?;
            Ok(decision)
        })?;
        let decision_id = decision["id"].as_str().expect("decision ID");
        let result = self
            .wait_record(
                Entity::Decision,
                decision_id,
                "status",
                "open",
                None,
                &self.cancellation(id),
            )
            .await?;
        if result["status"] != "answered" {
            return Err(cancelled_error());
        }
        Ok(json!({"decisionId":decision_id,"answer":result["answer"]}))
    }

    pub fn answer_decision(&self, decision_id: &str, answer: &str, by: &str) -> CoreResult<Value> {
        let answer = answer.trim();
        let result = self.store().transaction(|r| {
            let decision = r.require(Entity::Decision, decision_id)?;
            if decision["status"] != "open" {
                return Err(conflict("Decision is already closed"));
            }
            if answer.is_empty()
                || (decision["allowCustom"] != true
                    && !decision["options"]
                        .as_array()
                        .is_some_and(|choices| choices.iter().any(|choice| choice == answer)))
            {
                return Err(CoreError::invalid_argument(
                    "Answer is missing or is outside the decision options",
                ));
            }
            let run = r.require(Entity::Run, nonempty(&decision["runId"], "runId")?)?;
            require_state(&run, RunState::WaitingDecision)?;
            let decision = r.update(
                Entity::Decision,
                decision_id,
                json!({"status":"answered","answer":answer,"answeredBy":by,"answeredAt":now()}),
            )?;
            self.transition(
                r,
                &run,
                RunState::Running,
                None,
                json!({}),
                self.copy("Decision answered", "决定已答复"),
            )?;
            Ok(decision)
        })?;
        self.wake();
        Ok(result)
    }

    fn open_approval(
        &self,
        id: &str,
        expected: RunState,
        approval: &ApprovalRequest,
    ) -> CoreResult<()> {
        self.store().transaction(|r| {
            let run = r.require(Entity::Run, id)?;
            require_state(&run, expected)?;
            r.create(Entity::Approval, json!({"runId":id,"title":approval.title,"detail":approval.detail,"risk":approval.risk}))?;
            self.transition(r, &run, RunState::WaitingApproval, Some(IterationPhase::AwaitingApproval), json!({}),
                self.copy("Waiting for approval", "正在等待批准"))?;
            Ok(())
        })
    }

    pub fn decide_approval(
        &self,
        id: &str,
        approval_id: Option<&str>,
        approve: bool,
        by: &str,
    ) -> CoreResult<Value> {
        let result = self.store().transaction(|r| {
            let run = r.require(Entity::Run, id)?;
            require_state(&run, RunState::WaitingApproval)?;
            let approval = if let Some(approval_id) = approval_id {
                r.require(Entity::Approval, approval_id)?
            } else {
                r.list(Entity::Approval, Some(id))?.into_iter().find(|a| a["status"] == "open")
                    .ok_or_else(|| CoreError::not_found("No open approval for this run"))?
            };
            if approval["runId"] != id { return Err(CoreError::forbidden("Approval belongs to a different run")); }
            if approval["status"] != "open" { return Err(conflict("Approval is already closed")); }
            if approve && approval["risk"] == "hard_floor" {
                return Err(CoreError::forbidden("This approval is blocked by the hard-floor policy"));
            }
            let approval = r.update(Entity::Approval, nonempty(&approval["id"], "approvalId")?, json!({
                "status":if approve {"approved"} else {"denied"},"decidedBy":by,"decidedAt":now()
            }))?;
            let (state, phase, title) = if approve {
                (RunState::InboxReady, IterationPhase::Completed, self.copy("Run approved", "任务已批准"))
            } else {
                (RunState::Failed, IterationPhase::Failed, self.copy("Run denied", "任务未获批准"))
            };
            self.transition(r, &run, state, Some(phase), json!({"finishedAt":now(),"unread":true}), title)?;
            Ok(approval)
        })?;
        self.wake();
        Ok(result)
    }

    pub fn add_finding(&self, id: &str, input: Value) -> CoreResult<Value> {
        let severity = nonempty(&input["severity"], "severity")?;
        if !matches!(severity, "high" | "medium" | "low") {
            return Err(CoreError::invalid_argument(
                "Severity must be high, medium, or low",
            ));
        }
        let title = nonempty(&input["title"], "title")?;
        let evidence = nonempty(&input["evidence"], "evidence")?;
        if input
            .get("line")
            .is_some_and(|line| line.as_i64().is_none_or(|line| line < 1))
        {
            return Err(CoreError::invalid_argument(
                "Field \"line\" must be a positive integer",
            ));
        }
        let file = optional_str(&input, "file")?;
        let reproduced = optional_bool(&input, "reproduced")?.unwrap_or(false);
        self.store().transaction(|r| {
            let finding = r.create(Entity::Finding, json!({
                "runId":id,"severity":severity,"title":title,"file":file,"line":input["line"],"evidence":evidence,"reproduced":reproduced
            }))?;
            r.event(id, "turn", &format!("{} [{severity}] {title}", self.copy("Finding", "发现问题")), Some(evidence))?;
            Ok(finding)
        })
    }

    pub async fn spawn_worker(
        &self,
        id: &str,
        depth: u32,
        grant_read_only: bool,
        request: SpawnWorker,
    ) -> CoreResult<Value> {
        let run = self.store().require(Entity::Run, id)?;
        require_state(&run, RunState::Running)?;
        let settings = self.store().settings()?;
        if u64::from(depth) >= settings["maxSubWorkerDepth"].as_u64().unwrap_or_default() {
            return Err(CoreError::forbidden(
                "Maximum Autopilot worker depth reached",
            ));
        }
        let cancellation = self.cancellation(id);
        let workspace = cancel_on(
            &cancellation,
            self.workspace_config(nonempty(&run["projectId"], "projectId")?),
        )
        .await?;
        let parent_read_only =
            grant_read_only || run["readOnly"] == true || workspace.requires_read_only();
        let read_only = request.read_only.unwrap_or(false);
        if parent_read_only && !read_only {
            return Err(CoreError::forbidden(
                "Read-only run cannot spawn a write-capable sub-worker; set readOnly: true.",
            ));
        }
        let prompt = request.prompt.trim();
        if prompt.is_empty() {
            return Err(CoreError::invalid_argument(
                "Worker prompt must not be empty",
            ));
        }
        let backend = request
            .backend
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(nonempty(&run["backend"], "backend")?);
        enforce_backend(&workspace, backend)?;
        let worker_id = Uuid::new_v4().to_string();
        let mut worktree = parse_worktree(&run["worktree"], &workspace)?;
        let separate = request.worktree.unwrap_or(false) && !read_only;
        if separate {
            let mut isolated = workspace.clone();
            isolated.isolation = Isolation::Worktree;
            // Fork from the parent's current HEAD to keep committed iteration work.
            isolated.path = worktree.work_path.clone();
            isolated.base_branch = None;
            worktree = self
                .0
                .worktrees
                .prepare(&isolated, &worker_id, false, &cancellation)
                .await?;
        }
        let created = self.store().transaction(|r| {
            let current = r.require(Entity::Run, id)?;
            require_state(&current, RunState::Running)?;
            r.create(Entity::Worker, json!({
                "id":worker_id,"parentRunId":id,"prompt":prompt,"state":"running","readOnly":read_only,
                "backend":backend,
                "cwd":worktree.work_path
            }))
        });
        let worker = match created {
            Ok(worker) => worker,
            Err(error) => {
                if separate {
                    self.0.worktrees.rollback(&worktree).await?;
                }
                return Err(error);
            }
        };
        let engine = self.clone();
        let record = worker.clone();
        let id = id.to_owned();
        let prompt = prompt.to_owned();
        tokio::spawn(async move {
            let result = async {
                let control = engine.control();
                let grant = control
                    .as_ref()
                    .map(|access| {
                        access.issue(
                            &id,
                            GrantOptions {
                                depth: depth + 1,
                                read_only,
                                worker_id: Some(worker_id.clone()),
                                ..GrantOptions::default()
                            },
                        )
                    })
                    .transpose()?;
                let launch = grant
                    .as_ref()
                    .map(|grant| grant.launch_config(&worktree.location))
                    .transpose()?
                    .unwrap_or_default();
                let turn = AgentTurn {
                    run,
                    workspace,
                    worktree,
                    prompt,
                    iteration: 0,
                    read_only,
                    cancellation: cancellation.clone(),
                    control_env: launch.env,
                    ssh_extra_args: launch.ssh_args,
                };
                let evaluated =
                    cancel_on(&cancellation, engine.0.driver.worker(&turn, &record)).await;
                if let Some(grant) = grant {
                    grant.revoke()?;
                }
                evaluated
            }
            .await;
            let patch = match result {
                Ok(result) => json!({"state":"completed","result":result,"finishedAt":now()}),
                Err(error) => {
                    json!({"state":if error.code == ErrorCode::Cancelled {"cancelled"} else {"failed"},
                    "error":error.message,"finishedAt":now()})
                }
            };
            let _ = engine.store().transaction(|r| {
                if r.require(Entity::Worker, &worker_id)?["state"] == "running" {
                    r.update(Entity::Worker, &worker_id, patch)?;
                    r.event(
                        &id,
                        "worker",
                        engine.copy("Worker finished", "子任务已结束"),
                        Some(&worker_id),
                    )?;
                }
                Ok(())
            });
            engine.wake();
        });
        Ok(worker)
    }

    pub async fn wait_worker(
        &self,
        id: &str,
        worker_id: &str,
        timeout: Option<Duration>,
    ) -> CoreResult<Value> {
        if self.store().require(Entity::Worker, worker_id)?["parentRunId"] != id {
            return Err(CoreError::forbidden("Worker belongs to a different run"));
        }
        self.wait_record(
            Entity::Worker,
            worker_id,
            "state",
            "running",
            timeout,
            &self.cancellation(id),
        )
        .await
    }

    async fn wait_record(
        &self,
        entity: Entity,
        id: &str,
        field: &str,
        pending: &str,
        timeout: Option<Duration>,
        cancellation: &Cancellation,
    ) -> CoreResult<Value> {
        let deadline = timeout.and_then(|timeout| Instant::now().checked_add(timeout));
        loop {
            let changed = self.changed().notified();
            let record = self.store().require(entity, id)?;
            if record[field] != pending {
                return Ok(record);
            }
            let wait = async {
                tokio::select! {
                    () = cancellation.cancelled() => Err(cancelled_error()),
                    () = changed => Ok(()),
                    () = tokio::time::sleep(Duration::from_millis(250)) => Ok(()),
                }
            };
            if let Some(deadline) = deadline {
                tokio::time::timeout_at(deadline, wait)
                    .await
                    .map_err(|_| {
                        CoreError::new(
                            ErrorCode::Timeout,
                            "Timed out waiting for Autopilot response",
                        )
                    })??;
            } else {
                wait.await?;
            }
        }
    }

    /// Mark interrupted work as paused so it can be resumed with its durable
    /// worktree checkpoint. Open approvals remain available after a restart.
    pub fn recover_interrupted(&self) -> CoreResult<()> {
        let active = self.0.active.lock().unwrap_or_else(|p| p.into_inner());
        self.store().transaction(|r| {
            for run in r.list(Entity::Run, None)? {
                let id = nonempty(&run["id"], "id")?;
                if !active.contains(id)
                    && matches!(
                        RunState::from_record(&run)?,
                        RunState::Preparing
                            | RunState::Running
                            | RunState::Verifying
                            | RunState::CrossReviewing
                            | RunState::WaitingDecision
                    )
                {
                    self.transition(
                        r,
                        &run,
                        RunState::Paused,
                        Some(IterationPhase::Paused),
                        json!({}),
                        self.copy("Interrupted run paused", "中断的任务已暂停"),
                    )?;
                    self.close_gates(r, id)?;
                }
            }
            for worker in r.list(Entity::Worker, None)? {
                if worker["state"] == "running"
                    && !worker["parentRunId"]
                        .as_str()
                        .is_some_and(|id| active.contains(id))
                {
                    r.update(
                        Entity::Worker,
                        nonempty(&worker["id"], "id")?,
                        json!({"state":"cancelled","finishedAt":now()}),
                    )?;
                }
            }
            Ok(())
        })
    }

    pub(crate) fn delete_run(&self, id: &str) -> CoreResult<bool> {
        let active = self.0.active.lock().unwrap_or_else(|p| p.into_inner());
        self.store().transaction(|records| {
            let Some(run) = records.get(Entity::Run, id)? else {
                return Ok(false);
            };
            if active.contains(id) || !is_finished(&run)? {
                return Err(conflict("Run must finish before deletion"));
            }
            records.delete(Entity::Run, id)
        })
    }

    pub(crate) fn delete_project(&self, id: &str) -> CoreResult<bool> {
        let active = self.0.active.lock().unwrap_or_else(|p| p.into_inner());
        self.store().transaction(|records| {
            for run in records.list(Entity::Run, Some(id))? {
                if active.contains(nonempty(&run["id"], "id")?) || !is_finished(&run)? {
                    return Err(conflict("Project still has unfinished runs"));
                }
            }
            records.delete(Entity::Project, id)
        })
    }

    fn close_gates(&self, records: &Records<'_>, id: &str) -> CoreResult<()> {
        for decision in records.list(Entity::Decision, Some(id))? {
            if decision["status"] == "open" {
                records.update(
                    Entity::Decision,
                    nonempty(&decision["id"], "id")?,
                    json!({"status":"cancelled"}),
                )?;
            }
        }
        for approval in records.list(Entity::Approval, Some(id))? {
            if approval["status"] == "open" {
                records.update(
                    Entity::Approval,
                    nonempty(&approval["id"], "id")?,
                    json!({"status":"denied","decidedAt":now()}),
                )?;
            }
        }
        Ok(())
    }

    fn claim(&self, id: &str) -> CoreResult<RunClaim> {
        let mut active = self.0.active.lock().unwrap_or_else(|p| p.into_inner());
        if !active.insert(id.into()) {
            return Err(conflict("Run is already executing"));
        }
        Ok(RunClaim {
            engine: self.clone(),
            id: id.into(),
        })
    }

    fn cancellation(&self, id: &str) -> Cancellation {
        self.0
            .cancellations
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .entry(id.into())
            .or_default()
            .clone()
    }

    fn control(&self) -> Option<ControlAccess> {
        self.0
            .control
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
            .filter(ControlAccess::is_running)
    }

    fn end_control(&self, id: &str, cancellation: &Cancellation) -> CoreResult<()> {
        let _active = self.0.active.lock().unwrap_or_else(|p| p.into_inner());
        cancellation.cancel();
        if let Some(control) = self.control() {
            control.revoke_run(id)?;
        }
        let run = self.store().require(Entity::Run, id)?;
        if !matches!(
            RunState::from_record(&run)?,
            RunState::Paused | RunState::Cancelled
        ) {
            // A completed run still supports renderer preview and follow-up.
            self.0
                .cancellations
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .remove(id);
        }
        Ok(())
    }

    fn phase(
        &self,
        id: &str,
        state: RunState,
        phase: IterationPhase,
        title: &str,
    ) -> CoreResult<()> {
        self.store().transaction(|r| {
            let run = r.require(Entity::Run, id)?;
            require_state(&run, state)?;
            update_iteration_phase(r, id, phase)?;
            r.event(id, "turn", title, None)?;
            Ok(())
        })
    }

    fn change(
        &self,
        id: &str,
        expected: RunState,
        next: RunState,
        phase: Option<IterationPhase>,
        patch: Value,
        title: &str,
    ) -> CoreResult<Value> {
        let run = self.store().transaction(|r| {
            let run = r.require(Entity::Run, id)?;
            require_state(&run, expected)?;
            self.transition(r, &run, next, phase, patch, title)
        })?;
        self.wake();
        Ok(run)
    }

    fn transition(
        &self,
        records: &Records<'_>,
        run: &Value,
        next: RunState,
        phase: Option<IterationPhase>,
        mut patch: Value,
        title: &str,
    ) -> CoreResult<Value> {
        let current = RunState::from_record(run)?;
        if !current.can_transition(next) {
            return Err(conflict(format!(
                "Invalid run transition {current:?} → {next:?}"
            )));
        }
        let id = nonempty(&run["id"], "id")?;
        if let Some(phase) = phase {
            update_iteration_phase(records, id, phase)?;
        }
        patch["state"] = json!(next);
        let run = records.update(Entity::Run, id, patch)?;
        records.event(id, "state", title, run["failure"].as_str())?;
        Ok(run)
    }

    fn copy<'a>(&self, en: &'a str, zh: &'a str) -> &'a str {
        self.language().text(en, zh)
    }
}

pub(crate) struct SchedulerLease(Arc<AtomicBool>);

impl Drop for SchedulerLease {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

struct RunClaim {
    engine: AutopilotEngine,
    id: String,
}

impl Drop for RunClaim {
    fn drop(&mut self) {
        self.engine
            .0
            .active
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&self.id);
        self.engine.wake();
    }
}

fn update_iteration_phase(
    records: &Records<'_>,
    id: &str,
    phase: IterationPhase,
) -> CoreResult<()> {
    if let Some(iteration) = records.list(Entity::Iteration, Some(id))?.last()
        && !matches!(
            iteration["phase"].as_str(),
            Some("completed" | "cancelled" | "failed")
        )
    {
        records.update(
            Entity::Iteration,
            nonempty(&iteration["id"], "id")?,
            json!({"phase":phase}),
        )?;
    }
    Ok(())
}

fn require_state(run: &Value, expected: RunState) -> CoreResult<()> {
    if RunState::from_record(run)? != expected {
        return Err(conflict("Run state changed"));
    }
    Ok(())
}

fn named_lock(
    map: &Mutex<HashMap<String, std::sync::Weak<AsyncMutex<()>>>>,
    id: &str,
) -> Arc<AsyncMutex<()>> {
    let mut locks = map.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(lock) = locks.get(id).and_then(std::sync::Weak::upgrade) {
        return lock;
    }
    locks.retain(|_, lock| lock.strong_count() != 0);
    let lock = Arc::new(AsyncMutex::new(()));
    locks.insert(id.into(), Arc::downgrade(&lock));
    lock
}

fn is_finished(run: &Value) -> CoreResult<bool> {
    let state = RunState::from_record(run)?;
    Ok(state.terminal() || state == RunState::InboxReady)
}

fn enforce_backend(workspace: &WorkspaceConfig, backend: &str) -> CoreResult<()> {
    let allowed = workspace
        .contract
        .as_ref()
        .and_then(|contract| contract.agents.as_ref())
        .and_then(|agents| agents.allowed.as_ref());
    if allowed.is_some_and(|allowed| !allowed.iter().any(|name| name == backend)) {
        return Err(CoreError::forbidden(format!(
            "Agent backend is outside the elo.yaml allowlist: {backend}"
        )));
    }
    Ok(())
}

fn effective_commands(
    run: &Value,
    config: &WorkspaceConfig,
    explicit: Option<Vec<String>>,
) -> CoreResult<Vec<String>> {
    if let Some(commands) = explicit.filter(|commands| !commands.is_empty()) {
        return Ok(commands);
    }
    if !run["verifyCommands"].is_null() {
        return serde_json::from_value(run["verifyCommands"].clone())
            .map_err(|e| CoreError::invalid_argument(e.to_string()));
    }
    Ok(config.verify_commands.clone())
}

fn parse_worktree(value: &Value, config: &WorkspaceConfig) -> CoreResult<RunWorktree> {
    if value.is_null() {
        return Ok(RunWorktree {
            mode: config.isolation,
            location: config.location.clone(),
            repo_path: config.path.clone(),
            work_path: config.path.clone(),
            root_path: None,
            branch: None,
            base_commit: None,
            owner_ref: None,
            symlinked: Vec::new(),
            copied_ignored: None,
        });
    }
    let mut value = value.clone();
    if value["location"].is_null() {
        value["location"] = json!(config.location);
    }
    serde_json::from_value(value)
        .map_err(|e| CoreError::invalid_argument(format!("Invalid persisted worktree: {e}")))
}

fn verification_feedback(record: &Value, language: Language) -> String {
    let mut prompt = language
        .text(
            "Fix the failing verification and continue the task.",
            "请修复失败的验证并继续任务。",
        )
        .to_owned();
    if let Some(check) = record["checks"].as_array().and_then(|checks| checks.last()) {
        prompt.push_str("\n\n");
        prompt.extend(
            check["command"]
                .as_str()
                .unwrap_or_default()
                .chars()
                .take(1_000),
        );
        prompt.push('\n');
        prompt.extend(
            check["output"]
                .as_str()
                .unwrap_or_default()
                .chars()
                .take(12_000),
        );
    }
    prompt
}

pub(crate) fn optional_str<'a>(object: &'a Value, field: &str) -> CoreResult<Option<&'a str>> {
    object
        .get(field)
        .map(|v| {
            v.as_str().map(str::trim).ok_or_else(|| {
                CoreError::invalid_argument(format!("Field \"{field}\" must be a string."))
            })
        })
        .transpose()
        .map(|value| value.filter(|v| !v.is_empty()))
}

pub(crate) fn optional_bool(object: &Value, field: &str) -> CoreResult<Option<bool>> {
    object
        .get(field)
        .map(|v| {
            v.as_bool().ok_or_else(|| {
                CoreError::invalid_argument(format!("Field \"{field}\" must be a boolean."))
            })
        })
        .transpose()
}

fn conflict(message: impl Into<String>) -> CoreError {
    CoreError::new(ErrorCode::Conflict, message)
}

async fn cancel_on<T>(
    cancellation: &Cancellation,
    future: impl Future<Output = CoreResult<T>>,
) -> CoreResult<T> {
    tokio::select! {
        biased;
        () = cancellation.cancelled() => Err(cancelled_error()),
        result = future => result,
    }
}
