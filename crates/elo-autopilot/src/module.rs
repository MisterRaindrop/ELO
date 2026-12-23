use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use elo_protocol::domain::DomainId;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::rpc::{RpcRequest, RpcResponse};
use elo_protocol::traits::CoreModule;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::sync::Mutex;

use crate::browser::BrowserAction;
use crate::config::{Location, WorkspaceConfig};
use crate::control_server::{ControlServer, GrantOptions};
use crate::engine::{AutopilotEngine, optional_bool, optional_str};
use crate::forge::{ForgeInstance, ForgeProvider, normalize_base_url};
use crate::scheduler::{AutopilotScheduler, LoopScheduler};
use crate::store::{Entity, nonempty, object};

/// Canonical methods for mounting this domain in the desktop router. The
/// caller assigns window capabilities when registering these routes.
pub const RPC_METHODS: &[&str] = &[
    "autopilot:snapshot",
    "autopilot:status",
    "autopilot:project-list",
    "autopilot:project-get",
    "autopilot:project-save",
    "autopilot:project-delete",
    "autopilot:project-inspect-yaml",
    "autopilot:workspace-list",
    "autopilot:workspace-get",
    "autopilot:workspace-save",
    "autopilot:workspace-delete",
    "autopilot:workspace-config",
    "autopilot:forge-list",
    "autopilot:forge-get",
    "autopilot:forge-save",
    "autopilot:forge-delete",
    "autopilot:forge-test",
    "autopilot:loop-list",
    "autopilot:loop-get",
    "autopilot:loop-save",
    "autopilot:loop-delete",
    "autopilot:loop-run-now",
    "autopilot:task-list",
    "autopilot:task-get",
    "autopilot:task-save",
    "autopilot:task-delete",
    "autopilot:task-dispatch",
    "autopilot:task-links",
    "autopilot:run-list",
    "autopilot:run-create",
    "autopilot:run-detail",
    "autopilot:run-pause",
    "autopilot:run-resume",
    "autopilot:run-cancel",
    "autopilot:run-follow-up",
    "autopilot:run-mark-read",
    "autopilot:run-verify",
    "autopilot:run-delete",
    "autopilot:logs",
    "autopilot:iteration-list",
    "autopilot:iteration-get",
    "autopilot:verification-list",
    "autopilot:verification-get",
    "autopilot:verification-run-list",
    "autopilot:verification-run-get",
    "autopilot:artifact-list",
    "autopilot:artifact-get",
    "autopilot:artifact-save",
    "autopilot:artifact-delete",
    "autopilot:review-note-list",
    "autopilot:review-note-get",
    "autopilot:review-note-save",
    "autopilot:review-note-delete",
    "autopilot:comment-add",
    "autopilot:comment-delete",
    "autopilot:decision-answer",
    "autopilot:approval-decide",
    "autopilot:browser-navigate",
    "autopilot:browser-inspect",
    "autopilot:browser-capture-page",
    "autopilot:browser-send-capture",
    "autopilot:browser-close",
    "autopilot:settings-get",
    "autopilot:settings-save",
    "autopilot:control-start",
    "autopilot:control-grant",
];

/// Rust Autopilot domain. The core router can register the colon-delimited
/// desktop channels or the equivalent dot-delimited native methods.
pub struct AutopilotModule {
    engine: AutopilotEngine,
    loops: LoopScheduler,
    forge: Option<Arc<dyn ForgeProvider>>,
    services: Mutex<Option<Services>>,
    closed: AtomicBool,
}

struct Services {
    server: ControlServer,
    scheduler: AutopilotScheduler,
}

impl AutopilotModule {
    pub fn new(engine: AutopilotEngine) -> Self {
        Self {
            loops: LoopScheduler::new(engine.clone()),
            engine,
            forge: None,
            services: Mutex::new(None),
            closed: AtomicBool::new(false),
        }
    }

    pub fn with_forge(mut self, provider: Arc<dyn ForgeProvider>) -> Self {
        self.loops = self.loops.with_forge(provider.clone());
        self.forge = Some(provider);
        self
    }

    pub async fn start(&self) -> CoreResult<String> {
        let mut services = self.services.lock().await;
        self.check_open()?;
        if let Some(services) = services.as_ref() {
            return Ok(services.server.url().into());
        }
        let server = ControlServer::start(self.engine.clone()).await?;
        let scheduler = AutopilotScheduler::start(self.engine.clone(), self.loops.clone())?;
        let url = server.url().into();
        *services = Some(Services { server, scheduler });
        Ok(url)
    }

    pub fn engine(&self) -> &AutopilotEngine {
        &self.engine
    }

    fn check_open(&self) -> CoreResult<()> {
        if self.closed.load(Ordering::Acquire) {
            return Err(CoreError::new(
                ErrorCode::Unavailable,
                "Autopilot is shutting down",
            ));
        }
        Ok(())
    }

    async fn route(&self, request: &RpcRequest) -> CoreResult<Value> {
        let method = request
            .method
            .strip_prefix("autopilot:")
            .or_else(|| request.method.strip_prefix("autopilot."))
            .ok_or_else(|| CoreError::not_found(format!("Unknown method: {}", request.method)))?;
        let method = method.replace('.', "-");
        let params = &request.params;
        let store = self.engine.store();
        match method.as_str() {
            "snapshot" => store.read(|r| Ok(json!({
                "projects":r.list(Entity::Project,None)?,"forges":r.list(Entity::Forge,None)?,
                "loops":r.list(Entity::Loop,None)?,"runs":r.list(Entity::Run,None)?,
                "openDecisions":r.list(Entity::Decision,None)?.into_iter().filter(|v| v["status"] == "open").collect::<Vec<_>>(),
                "openApprovals":r.list(Entity::Approval,None)?.into_iter().filter(|v| v["status"] == "open").collect::<Vec<_>>(),
                "settings":r.settings()?,"backends":[]
            }))),
            "status" | "run-status" => self.engine.status(id(params,"runId")?),
            "run-create" => self.engine.create_run(decode(params)?),
            "run-detail" => match store.run_detail(id(params,"runId")?) {
                Err(e) if e.code == ErrorCode::NotFound => Ok(Value::Null),
                result => result,
            },
            "run-pause" => self.engine.pause(id(params,"runId")?),
            "run-resume" => self.engine.resume(id(params,"runId")?),
            "run-cancel" => self.engine.cancel(id(params,"runId")?).await,
            "run-follow-up" => self.engine.follow_up(id(params,"runId")?, nonempty(&params["prompt"],"prompt")?),
            "run-verify" => self.engine.verify(id(params,"runId")?, decode(&params["commands"])?, false).await,
            "run-mark-read" => store.update(Entity::Run,id(params,"runId")?,json!({"unread":false})),
            "run-list" => Ok(json!(store.list(Entity::Run, optional_str(params,"projectId")?)?)),
            "run-get" => Ok(store.get(Entity::Run,id(params,"runId")?)?.unwrap_or(Value::Null)),
            "run-delete" => Ok(json!(self.engine.delete_run(id(params,"runId")?)?)),
            "project-delete" => Ok(json!(self.engine.delete_project(id(params,"id")?)?)),
            "loop-run-now" => {
                let runs = self.loops.run_now(id(params,"id")?).await?;
                match runs.first() {
                    Some(id) => store.require(Entity::Run,id),
                    None => Ok(Value::Null),
                }
            }
            "task-dispatch" => {
                let (task_ids, batch) = task_dispatch_ids(params)?;
                let project_id = params
                    .get("projectId")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let kind = params.get("kind").and_then(Value::as_str).map(str::to_owned);
                let backend = params.get("backend").and_then(Value::as_str).map(str::to_owned);
                let read_only = params.get("readOnly").and_then(Value::as_bool);
                let verify_commands = params
                    .get("verifyCommands")
                    .and_then(Value::as_array)
                    .map(|commands| {
                        Value::Array(
                            commands
                                .iter()
                                .filter(|command| command.is_string())
                                .cloned()
                                .collect(),
                        )
                    });
                let cross_review_enabled = params
                    .get("crossReviewEnabled")
                    .and_then(Value::as_bool);
                let extra_prompt = params
                    .get("extraPrompt")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let mut runs = Vec::with_capacity(task_ids.len());
                for task_id in task_ids {
                    let task = if batch {
                        store.get(Entity::Task, &task_id)?
                    } else {
                        Some(store.require(Entity::Task, &task_id)?)
                    };
                    let Some(task) = task else { continue };
                    let resolved_project_id = project_id
                        .as_deref()
                        .or_else(|| task["projectId"].as_str())
                        .ok_or_else(|| CoreError::invalid_argument("Task projectId is required"))?;
                    let title = task["title"].as_str().unwrap_or_default();
                    let description = task["description"]
                        .as_str()
                        .filter(|value| !value.trim().is_empty());
                    let mut goal = description.unwrap_or(title).to_owned();
                    if let Some(extra_prompt) = extra_prompt.as_deref() {
                        if !goal.is_empty() {
                            goal.push_str("\n\n");
                        }
                        goal.push_str(extra_prompt);
                    }
                    if goal.trim().is_empty() {
                        return Err(CoreError::invalid_argument("Task title or description is required"));
                    }
                    let mut input = json!({
                        "taskId": task["id"],
                        "projectId": resolved_project_id,
                        "title": task["title"],
                        "goal": goal,
                    });
                    let input_object = input
                        .as_object_mut()
                        .expect("task dispatch input is an object");
                    if let Some(kind) = kind.as_deref() {
                        input_object.insert("kind".into(), json!(kind));
                    }
                    if let Some(backend) = backend.as_deref() {
                        input_object.insert("backend".into(), json!(backend));
                    }
                    if let Some(read_only) = read_only {
                        input_object.insert("readOnly".into(), json!(read_only));
                    }
                    if let Some(verify_commands) = verify_commands.as_ref() {
                        input_object.insert("verifyCommands".into(), verify_commands.clone());
                    }
                    if let Some(cross_review_enabled) = cross_review_enabled {
                        input_object.insert("crossReviewEnabled".into(), json!(cross_review_enabled));
                    }
                    runs.push(self.engine.create_run(decode(&input)?)?);
                }
                if runs.is_empty() {
                    return Err(CoreError::not_found("No matching tasks were found"));
                }
                if batch {
                    Ok(json!(runs))
                } else {
                    Ok(runs.into_iter().next().expect("single task dispatch run"))
                }
            }
            "task-links" => {
                let mut links = std::collections::BTreeMap::new();
                let runs = store.list(Entity::Run,None)?;
                for run in runs {
                    if let Some(task) = run["taskId"].as_str() {
                        let link = links.entry(task.to_owned()).or_insert_with(|| json!({ "updatedAt":"" }));
                        if run["updatedAt"].as_str() > link["updatedAt"].as_str() {
                            *link = json!({"taskId":task,"runId":run["id"],"projectId":run["projectId"],
                                "title":run["title"],"state":run["state"],"updatedAt":run["updatedAt"]});
                        }
                    }
                }
                Ok(json!(links.into_values().collect::<Vec<_>>()))
            }
            "logs" => Ok(json!(store.list(Entity::Event,Some(id(params,"runId")?))?)),
            "decision-answer" => self.engine.answer_decision(id(params,"decisionId")?,
                nonempty(&params["answer"],"answer")?,optional_str(params,"by")?.unwrap_or("desktop")),
            "approval-decide" => {
                let approval = id(params,"approvalId")?;
                let record = store.require(Entity::Approval,approval)?;
                let run_id = params["runId"].as_str().unwrap_or(nonempty(&record["runId"],"runId")?);
                let approve = optional_bool(params,"approved")?.or(optional_bool(params,"approve")?)
                    .or_else(|| match params["decision"].as_str() {
                        Some("approved") => Some(true),
                        Some("denied") => Some(false),
                        _ => None,
                    })
                    .ok_or_else(|| CoreError::invalid_argument("Approval decision is required"))?;
                self.engine.decide_approval(run_id,Some(approval),approve,optional_str(params,"by")?.unwrap_or("desktop"))
            }
            "browser" | "browser-action" => self.engine.browser_action(id(params,"runId")?,
                decode(&params["action"])?,optional_str(params,"url")?).await,
            "browser-navigate" => {
                let id = id(params,"runId")?;
                let url = nonempty(&params["url"],"url")?;
                self.engine.browser_action(id,BrowserAction::Open,Some(url)).await?;
                Ok(json!({"ok":true,"runId":id,"url":url}))
            }
            "browser-inspect" | "browser-screenshot" | "browser-capture-page" | "browser-close" => {
                let action = match method.as_str() {
                    "browser-inspect" => BrowserAction::Inspect,
                    "browser-close" => BrowserAction::Close,
                    _ => BrowserAction::Screenshot,
                };
                self.engine.browser_action(id(params,"runId")?,action,None).await
            }
            "browser-send-capture" => self.engine.design_follow_up(
                id(params,"runId")?, optional_str(params,"note")?.unwrap_or_default()).await,
            "settings-get" => store.settings(),
            "settings-save" => {
                let settings = store.save_settings(params.clone())?;
                self.engine.wake();
                Ok(settings)
            }
            "project-inspect-yaml" => {
                let location: Location = decode(&params["location"])?;
                let path = nonempty(&params["path"],"path")?;
                let config = crate::config::load_workspace_yaml(self.engine.runner(), &location, path).await?;
                Ok(json!(config))
            }
            "workspace-config" => {
                let config: WorkspaceConfig = self.engine.workspace_config(id(params,"projectId")?).await?;
                Ok(json!(config))
            }
            "forge-test" => {
                let provider = self.forge.as_ref().ok_or_else(|| CoreError::new(ErrorCode::Unavailable,"No forge provider configured"))?;
                let instance: ForgeInstance = if let Some(id) = optional_str(params,"id")? {
                    decode(&store.require(Entity::Forge,id)?)?
                } else { decode(params)? };
                provider.test_connection(&instance).await
            }
            "forge-save" => {
                let mut input = object(params.clone())?;
                if let Some(url) = input.get_mut("baseUrl") {
                    *url = json!(normalize_base_url(nonempty(url,"baseUrl")?)?);
                }
                store.save(Entity::Forge,Value::Object(input))
            }
            "control-start" => Ok(json!({"url":self.start().await?})),
            "control-grant" => {
                self.start().await?;
                let services = self.services.lock().await;
                let server = &services.as_ref().ok_or_else(|| CoreError::new(ErrorCode::Unavailable,"Control server stopped"))?.server;
                let grant = server.issue_grant(id(params,"runId")?, GrantOptions {
                    read_only:optional_bool(params,"readOnly")?.unwrap_or(false),
                    can_approve:optional_bool(params,"canApprove")?.unwrap_or(false),
                    expires_in:Some(Duration::from_secs(3600)),
                    ..GrantOptions::default()
                })?;
                Ok(json!({"url":grant.url,"token":grant.token,"runId":grant.run_id,"depth":grant.depth,"readOnly":grant.read_only}))
            }
            _ => self.record_rpc(&method, params),
        }
    }

    fn record_rpc(&self, method: &str, params: &Value) -> CoreResult<Value> {
        let (name, operation) = method.rsplit_once('-').unwrap_or_default();
        let (entity, owner) = match name {
            "project" => (Entity::Project, None),
            "forge" => (Entity::Forge, None),
            "workspace" => (Entity::Workspace, Some("projectId")),
            "loop" => (Entity::Loop, Some("projectId")),
            "task" => (Entity::Task, Some("projectId")),
            "iteration" => (Entity::Iteration, Some("runId")),
            "verification" | "verification-run" => (Entity::Verification, Some("runId")),
            "artifact" => (Entity::Artifact, Some("runId")),
            "review-note" => (Entity::ReviewNote, Some("runId")),
            "comment" => (Entity::Comment, Some("runId")),
            _ => {
                return Err(CoreError::not_found(format!(
                    "Unknown Autopilot method: {method}"
                )));
            }
        };
        let store = self.engine.store();
        let result = match operation {
            "list" => Ok(json!(
                store.list(
                    entity,
                    owner
                        .map(|field| optional_str(params, field))
                        .transpose()?
                        .flatten()
                )?
            )),
            "get" => Ok(store.get(entity, id(params, "id")?)?.unwrap_or(Value::Null)),
            "create" | "add" => store.create(entity, params.clone()),
            "save" => store.save(entity, params.clone()),
            "update" => store.update(
                entity,
                id(params, "id")?,
                params.get("patch").unwrap_or(params).clone(),
            ),
            "delete" => Ok(json!(store.delete(entity, id(params, "id")?)?)),
            _ => Err(CoreError::not_found(format!(
                "Unknown Autopilot method: {method}"
            ))),
        };
        if result.is_ok() && matches!(operation, "create" | "add" | "save" | "update" | "delete") {
            self.engine.wake();
        }
        result
    }
}

#[async_trait]
impl CoreModule for AutopilotModule {
    fn domain_id(&self) -> DomainId {
        DomainId::Autopilot
    }

    async fn handle_rpc(&self, request: RpcRequest) -> RpcResponse {
        let result = match self.check_open() {
            Err(error) => Err(error),
            Ok(()) => {
                if let Some(timeout) = request.timeout_ms.filter(|ms| *ms > 0) {
                    tokio::time::timeout(
                        Duration::from_millis(u64::from(timeout)),
                        self.route(&request),
                    )
                    .await
                    .unwrap_or_else(|_| {
                        Err(CoreError::new(
                            ErrorCode::Timeout,
                            "Autopilot RPC timed out",
                        ))
                    })
                } else {
                    self.route(&request).await
                }
            }
        };
        match result {
            Ok(result) => RpcResponse {
                id: request.id,
                ok: true,
                result: Some(result),
                error: None,
            },
            Err(error) => RpcResponse {
                id: request.id,
                ok: false,
                result: None,
                error: Some(error),
            },
        }
    }

    async fn shutdown(&self) -> CoreResult<()> {
        self.closed.store(true, Ordering::Release);
        if let Some(Services { server, scheduler }) = self.services.lock().await.take() {
            let (server, scheduler) = tokio::join!(server.shutdown(), scheduler.shutdown());
            server?;
            scheduler?;
        }
        Ok(())
    }
}

fn decode<T: DeserializeOwned>(value: &Value) -> CoreResult<T> {
    serde_json::from_value(value.clone()).map_err(|e| CoreError::invalid_argument(e.to_string()))
}

fn task_dispatch_ids(params: &Value) -> CoreResult<(Vec<String>, bool)> {
    if let Some(task_ids) = params.get("taskIds") {
        let task_ids = task_ids
            .as_array()
            .ok_or_else(|| CoreError::invalid_argument("taskIds must be an array"))?;
        if task_ids.is_empty() {
            return Err(CoreError::invalid_argument("taskIds must not be empty"));
        }
        if task_ids.len() > 50 {
            return Err(CoreError::invalid_argument(
                "taskIds must contain at most 50 tasks",
            ));
        }
        let task_ids = task_ids
            .iter()
            .map(|task_id| nonempty(task_id, "taskId").map(str::to_owned))
            .collect::<CoreResult<Vec<_>>>()?;
        return Ok((task_ids, true));
    }
    Ok((vec![id(params, "taskId")?.to_owned()], false))
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::sync::Arc;

    use async_trait::async_trait;
    use elo_protocol::error::{CoreError, CoreResult};
    use elo_protocol::rpc::{RpcRequest, RpcResponse};
    use elo_protocol::traits::{
        CommandOutput, CommandRequest, CoreModule, RemoteCommandRunnerApi, RemoteEntry,
        RemoteReadResult, ShellServicesApi,
    };
    use serde_json::{json, Value};

    use super::*;
    use crate::config::Language;
    use crate::engine::{AgentTurn, AutopilotDriver, EngineDependencies, TurnOutcome};
    use crate::store::{AutopilotStore, Entity};
    use crate::AutopilotDatabase;

    struct NoopRunner;

    #[async_trait]
    impl RemoteCommandRunnerApi for NoopRunner {
        async fn exec_command(&self, _: CommandRequest) -> CoreResult<CommandOutput> {
            Err(CoreError::internal(
                "Unexpected command in dispatch contract test",
            ))
        }

        async fn list_directory(
            &self,
            _: &str,
            _: &str,
            _: bool,
            _: Option<i64>,
            _: Option<usize>,
        ) -> CoreResult<(Vec<RemoteEntry>, bool)> {
            Err(CoreError::internal(
                "Unexpected directory in dispatch contract test",
            ))
        }

        async fn read_file_chunk(
            &self,
            _: &str,
            _: &str,
            _: u64,
            _: usize,
        ) -> CoreResult<RemoteReadResult> {
            Err(CoreError::internal(
                "Unexpected file read in dispatch contract test",
            ))
        }
    }

    struct NoopShell;

    #[async_trait]
    impl ShellServicesApi for NoopShell {
        async fn show_notification(&self, _: &str, _: Option<&str>) -> CoreResult<()> {
            Ok(())
        }

        async fn set_badge(&self, _: &str, _: u32) -> CoreResult<()> {
            Ok(())
        }

        async fn push_panel_event(&self, _: &str, _: &str, _: Value) -> CoreResult<()> {
            Ok(())
        }

        async fn request_ui_browser_action(&self, _: &str, _: Value, _: u32) -> CoreResult<Value> {
            Err(CoreError::internal(
                "Unexpected browser action in dispatch contract test",
            ))
        }
    }

    struct NoopDriver;

    #[async_trait]
    impl AutopilotDriver for NoopDriver {
        async fn execute(&self, _: &AgentTurn, _: &str) -> CoreResult<TurnOutcome> {
            Ok(TurnOutcome::default())
        }
    }

    fn module(path: &Path) -> AutopilotModule {
        let engine = AutopilotEngine::new(EngineDependencies {
            store: AutopilotStore::new(AutopilotDatabase::in_memory().unwrap()),
            runner: Arc::new(NoopRunner),
            shell: Arc::new(NoopShell),
            driver: Arc::new(NoopDriver),
            worktree_root: path.join("worktrees").to_string_lossy().into_owned(),
            language: Language::En,
        });
        AutopilotModule::new(engine)
    }

    async fn rpc(module: &AutopilotModule, params: Value) -> RpcResponse {
        module
            .handle_rpc(RpcRequest {
                id: "dispatch-contract".into(),
                method: "autopilot:task-dispatch".into(),
                params,
                timeout_ms: None,
            })
            .await
    }

    #[tokio::test]
    async fn task_dispatch_keeps_single_shape_and_returns_ordered_batch_array() {
        let directory = tempfile::tempdir().unwrap();
        let module = module(directory.path());
        module
            .engine()
            .store()
            .create(
                Entity::Project,
                json!({"id":"project","name":"Project","path":directory.path(),"isolation":"direct_lock"}),
            )
            .unwrap();
        for (id, title) in [("task-1", "First"), ("task-2", "Second")] {
            module
                .engine()
                .store()
                .create(
                    Entity::Task,
                    json!({"id":id,"projectId":"project","title":title,"description":format!("Do {title}")}),
                )
                .unwrap();
        }

        let single = rpc(
            &module,
            json!({"projectId":"project","taskId":"task-1","kind":"audit","backend":"codex","readOnly":true}),
        )
        .await;
        assert!(single.ok, "{:?}", single.error);
        let single_run = single.result.unwrap();
        assert_eq!(single_run["taskId"], "task-1");
        assert_eq!(single_run["kind"], "audit");
        assert_eq!(single_run["backend"], "codex");
        assert_eq!(single_run["readOnly"], true);

        let batch = rpc(
            &module,
            json!({"projectId":"project","taskIds":["task-2","task-1"],"kind":"general"}),
        )
        .await;
        assert!(batch.ok, "{:?}", batch.error);
        let runs = batch.result.unwrap();
        assert_eq!(runs.as_array().unwrap().len(), 2);
        assert_eq!(runs[0]["taskId"], "task-2");
        assert_eq!(runs[1]["taskId"], "task-1");
    }
}

fn id<'a>(params: &'a Value, field: &str) -> CoreResult<&'a str> {
    nonempty(
        if params.is_string() {
            params
        } else {
            params
                .get(field)
                .or_else(|| params.get("id"))
                .unwrap_or(&Value::Null)
        },
        field,
    )
}
