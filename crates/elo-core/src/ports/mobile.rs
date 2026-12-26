use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use elo_agents::AgentsModule;
use elo_agents::model::{ApprovalDecision, ApprovalRequest, TurnStatus};
use elo_autopilot::AutopilotEngine;
use elo_autopilot::store::Entity;
use elo_bots::state_machine::ExecutionState;
use elo_bots::store::{BotRecord, ConversationRecord, MessageDraft, MessageRecord, Sender};
use elo_bots::tasks::{TaskDraft, TaskRecord};
use elo_bots::{BotStoreApi, BotsModule, SqliteBotStore};
use elo_core_db::{CoreDatabase, CoreDbError};
use elo_core_infra::{HostStore, LOCAL_HOST_ID};
use elo_mobile::auth::{now_ms, token_hash};
use elo_mobile::firewall::Command;
use elo_mobile::handlers::{MobileHandlers, ProjectRoot, RequestContext};
use elo_mobile::server::gateway_timestamp;
use elo_protocol::error::{CoreError, CoreResult};
use elo_protocol::snapshot::{HostKind, HostRecord};
use elo_protocol::traits::HostStoreApi;
use elo_workspace::{UsageStatsModule, WorktreesModule};
use serde_json::{Value, json};

use super::{CoreTerminals, call, conflict, required_str};
use crate::BoxFuture;

#[derive(Clone)]
pub(crate) struct BoardStages(pub PathBuf);

impl BoardStages {
    fn stages(&self) -> CoreResult<Vec<Value>> {
        match std::fs::read(&self.0) {
            Ok(bytes) => {
                let file: Value = serde_json::from_slice(&bytes)
                    .map_err(|_| CoreError::invalid_argument("Invalid board stages file"))?;
                file["stages"]
                    .as_array()
                    .cloned()
                    .ok_or_else(|| CoreError::invalid_argument("Missing board stages"))
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok([
                ("plan", "计划", "#6b756f"),
                ("design", "设计", "#9975ff"),
                ("develop", "开发", "#45a4ff"),
                ("verify", "验证", "#ffbd59"),
                ("human_review", "人工审核", "#ff875f"),
                ("done", "完成", "#30f276"),
                ("unclassified", "未分类", "#7d8781"),
            ]
            .into_iter()
            .map(|(id, title, color)| json!({"id": id, "labelZh": title, "color": color}))
            .collect()),
            Err(error) => Err(crate::io_error(error)),
        }
    }

    pub(super) fn stage(&self, id: &str) -> CoreResult<Option<Value>> {
        Ok(self.stages()?.into_iter().find(|stage| stage["id"] == id))
    }
}

#[derive(Clone)]
pub(crate) struct CoreMobileWorkspace {
    pub hosts: Arc<HostStore>,
    pub reads: Arc<WorkspaceReads>,
    pub bots: BotsModule,
    pub bot_store: Arc<SqliteBotStore>,
    pub autopilot: AutopilotEngine,
    pub agents: Arc<AgentsModule>,
    pub terminals: CoreTerminals,
    pub board: BoardStages,
    pub tasks: TaskCreation,
    pub worktrees: Arc<WorktreesModule>,
    pub usage: Arc<UsageStatsModule>,
    pub headless: Option<Arc<crate::serve::HeadlessMobile>>,
}

#[derive(Default)]
pub(crate) struct WorkspaceReads {
    // One full model and one narrow projection for project checks. Access to
    // the shared SQLite connection is queued before spawning a blocking job.
    full: tokio::sync::Mutex<Option<ReadModel>>,
    project: tokio::sync::Mutex<Option<ReadModel>>,
    gate: Arc<tokio::sync::Mutex<WorkspaceRevision>>,
}

// The HTTP validator surrounds a separate model read. Even if A is restored
// after a model observed B, the second A must not validate B's response.
#[derive(Default)]
struct WorkspaceRevision {
    last: Option<[u8; 32]>,
    generation: u64,
}

impl WorkspaceRevision {
    fn observe(&mut self, digest: [u8; 32]) -> u64 {
        if self.last != Some(digest) {
            self.last = Some(digest);
            self.generation += 1;
        }
        self.generation
    }
}

type DatabaseVersions = ((u64, i64), (u64, i64));

struct WorkspaceInputs {
    databases: DatabaseVersions,
    hosts: Vec<Value>,
    stages: Vec<Value>,
    sessions: BTreeMap<String, Value>,
}

impl WorkspaceInputs {
    fn digest(&self) -> CoreResult<[u8; 32]> {
        let sources = (&self.databases, &self.hosts, &self.stages, &self.sessions);
        Ok(token_hash(
            &serde_json::to_string(&sources)
                .map_err(|error| CoreError::internal(error.to_string()))?,
        ))
    }
}

struct ReadModel {
    version: u64,
    value: Arc<Value>,
}

#[derive(Clone)]
pub(crate) struct TaskCreation(pub Arc<Mutex<CoreDatabase>>);

impl TaskCreation {
    /// The Bot store generates task IDs internally. Record the caller's durable
    /// creation key and insert into its task table in the same transaction.
    pub(super) fn create(&self, key: &str, draft: &TaskDraft) -> CoreResult<String> {
        draft.validate()?;
        let body =
            serde_json::to_string(draft).map_err(|error| CoreError::internal(error.to_string()))?;
        let hash = token_hash(&body);
        let id = format!("task-{key}");
        let mut db = self
            .0
            .lock()
            .map_err(|_| CoreError::internal("Core database lock poisoned"))?;
        let tx = db
            .connection_mut()
            .transaction()
            .map_err(CoreDbError::from)?;
        tx.execute_batch("CREATE TABLE IF NOT EXISTS elo_core_task_creates (id TEXT PRIMARY KEY, draft_hash BLOB NOT NULL)")
            .map_err(CoreDbError::from)?;
        let inserted = tx
            .execute(
                "INSERT OR IGNORE INTO elo_core_task_creates (id,draft_hash) VALUES (?1,?2)",
                (id.as_str(), hash.as_slice()),
            )
            .map_err(CoreDbError::from)?;
        if inserted == 1 {
            tx.execute(
                "INSERT INTO elo_bot_tasks (id,body_json,stage,position,revision,created_at,updated_at)
                 VALUES (?1,?2,?3,(SELECT COALESCE(MAX(position),0)+1 FROM elo_bot_tasks),1,
                    strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
                (&id, &body, &draft.stage),
            ).map_err(CoreDbError::from)?;
        } else {
            let (stored_hash, exists) = tx.query_row(
                "SELECT draft_hash, EXISTS(SELECT 1 FROM elo_bot_tasks WHERE id=?1) FROM elo_core_task_creates WHERE id=?1",
                [&id], |row| Ok((row.get::<_, Vec<u8>>(0)?, row.get::<_, bool>(1)?)),
            ).map_err(CoreDbError::from)?;
            if stored_hash != hash {
                return Err(conflict("Task creation key was used for different content"));
            }
            if !exists {
                return Err(CoreError::not_found(
                    "The task created by this operation was deleted",
                ));
            }
        }
        tx.commit().map_err(CoreDbError::from)?;
        Ok(id)
    }
}

impl CoreMobileWorkspace {
    async fn blocking<T: Send + 'static>(
        &self,
        operation: impl FnOnce(&Self) -> CoreResult<T> + Send + 'static,
    ) -> CoreResult<T> {
        let permit = self.reads.gate.clone().lock_owned().await;
        let workspace = self.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            operation(&workspace)
        })
        .await
        .map_err(|error| CoreError::internal(error.to_string()))?
    }

    fn database_versions(&self) -> CoreResult<DatabaseVersions> {
        let core = self
            .tasks
            .0
            .lock()
            .map_err(|_| CoreError::internal("Core database lock poisoned"))?
            .content_version()?;
        Ok((core, self.autopilot.store().content_version()?))
    }

    async fn inputs(&self) -> CoreResult<(u64, WorkspaceInputs)> {
        let mut revision = self.reads.gate.clone().lock_owned().await;
        let hosts = self.hosts.list_hosts().await?;
        let workspace = self.clone();
        tokio::task::spawn_blocking(move || {
            // The digest and the model consume exactly the same in-memory
            // projection. Do not resample approvals or reread configuration.
            let inputs = WorkspaceInputs {
                databases: workspace.database_versions()?,
                hosts: public_hosts(hosts),
                stages: workspace.board.stages()?,
                sessions: workspace.live_sessions(),
            };
            let digest = inputs.digest()?;
            let version = revision.observe(digest);
            Ok((version, inputs))
        })
        .await
        .map_err(|error| CoreError::internal(error.to_string()))?
    }

    async fn model(&self, project: bool) -> CoreResult<Arc<Value>> {
        let cache = if project {
            &self.reads.project
        } else {
            &self.reads.full
        };
        let mut entry = cache.lock().await;
        let (version, inputs) = self.inputs().await?;
        if let Some(current) = entry.as_ref()
            && current.version == version
        {
            return Ok(current.value.clone());
        }
        let before = inputs.databases;
        let (value, after) = self
            .blocking(move |workspace| {
                let value = workspace.snapshot(inputs, project)?;
                Ok((Arc::new(value), workspace.database_versions()?))
            })
            .await?;
        // The two databases are read during construction, so check their
        // monotonic change counters again before publishing a cached model.
        if after == before {
            *entry = Some(ReadModel {
                version,
                value: value.clone(),
            });
        }
        Ok(value)
    }

    fn snapshot(&self, inputs: WorkspaceInputs, project: bool) -> CoreResult<Value> {
        let hosts = inputs.hosts;
        let sessions = self.sessions(inputs.sessions)?;
        let mut stages = inputs.stages;
        let mut stage_ids = stages
            .iter()
            .filter_map(|stage| stage["id"].as_str().map(str::to_owned))
            .collect::<BTreeSet<_>>();
        let tasks = self.bot_store.list_tasks()?;
        for task in &tasks {
            if stage_ids.insert(task.draft.stage.clone()) {
                stages.push(json!({"id": task.draft.stage, "labelZh": task.draft.stage, "color": "#7d8781"}));
            }
        }
        let stages: Vec<_> = stages
            .into_iter()
            .map(|stage| {
                json!({
                    "id": stage["id"], "title": stage["labelZh"], "color": stage["color"],
                })
            })
            .collect();
        let (conversations, messages) = if project {
            (Vec::new(), Vec::new())
        } else {
            self.bot_store.root_history(100)?
        };
        let members: BTreeMap<_, _> = conversations
            .iter()
            .filter_map(|room| {
                let member = room
                    .draft
                    .lead_bot_id
                    .as_ref()
                    .or_else(|| room.draft.bot_ids.first())?;
                Some((room.draft.id.as_deref()?, member))
            })
            .collect();
        let times = unix_seconds(
            &self.tasks.0,
            tasks
                .iter()
                .map(|task| task.updated_at.as_str())
                .chain(messages.iter().map(|message| message.created_at.as_str())),
        )?;
        let (updated, created) = times.split_at(tasks.len());
        let tasks = tasks.iter().zip(updated).map(|(task, updated_at)| {
            Ok(json!({
                "id": task.id, "title": task.draft.title, "stageID": task.draft.stage,
                "sessionID": task.draft.session_id, "note": task.draft.description.as_deref().unwrap_or_default(),
                "updatedAt": updated_at, "completed": task.draft.completed,
                "priority": task.draft.priority, "checklist": task.draft.checklist, "repo": task.draft.repo,
                "assistant": "", "needsAttention": false, "editRevision": task.edit_revision()?,
            }))
        }).collect::<CoreResult<Vec<_>>>()?;
        if project {
            return Ok(json!({"hosts":hosts, "sessions":sessions, "stages":stages, "tasks":tasks}));
        }
        let messages = messages.into_iter().zip(created).map(|(message, created_at)| json!({
            "id": message.draft.id, "conversationId": message.draft.conversation_id,
            "botID": message.draft.sender_bot_id.as_ref().or_else(|| members.get(message.draft.conversation_id.as_str()).copied()).map_or("", String::as_str),
            "author": match message.draft.sender { Sender::Me => "user", Sender::Bot => "bot", Sender::System => "system" },
            "text": message.draft.text, "createdAt": created_at,
        })).collect::<Vec<_>>();
        let bots: Vec<_> = self
            .bot_store
            .list_bots()?
            .into_iter()
            .map(|bot| {
                json!({
                    "id": bot.draft.id, "name": bot.draft.name, "symbol": bot.draft.avatar,
                    "responsibility": bot.draft.responsibility, "runHostID": bot.draft.run_host_id,
                    "hostIDs": bot.draft.host_ids.unwrap_or_default(),
                })
            })
            .collect();
        let store = self.autopilot.store();
        Ok(json!({
            "hosts": hosts, "sessions": sessions, "stages": stages, "tasks": tasks,
            "bots": bots, "messages": messages, "conversations": conversations,
            "autopilotTasks": store.list(Entity::Task, None)?,
        }))
    }

    fn live_sessions(&self) -> BTreeMap<String, Value> {
        let mut sessions: BTreeMap<_, _> = self.terminals.active_ids().into_iter().map(|id| {
            let session = json!({
                "id": id, "name": id, "kind": "shell", "state": "running", "remoteSessionID": id,
                "hostID": LOCAL_HOST_ID, "directory": "~",
            });
            (id, session)
        }).collect();
        if self.headless.is_some() {
            let harness = self.agents.harness();
            let approvals: BTreeSet<_> = harness
                .pending_approvals(None)
                .into_iter()
                .map(|approval| approval.thread_id)
                .collect();
            for thread in harness.threads() {
                let turn = thread.turn_ids.last().and_then(|id| harness.turn(id).ok());
                let state = if approvals.contains(&thread.id) {
                    "waiting"
                } else {
                    match turn.as_ref().map(|turn| turn.status) {
                        Some(TurnStatus::Running) => "working",
                        Some(TurnStatus::Completed) => "completed",
                        Some(TurnStatus::Cancelled) => "interrupted",
                        Some(TurnStatus::Failed) => "failed",
                        None => "idle",
                    }
                };
                let updated_at = turn.as_ref().map_or(thread.created_at_ms, |turn| {
                    turn.finished_at_ms.unwrap_or(turn.started_at_ms)
                });
                let session = json!({
                    "id": thread.id, "name": thread.title.as_deref().unwrap_or(&thread.agent_id),
                    "kind": "shell", "agentType": thread.agent_id, "state": state,
                    "hostID": LOCAL_HOST_ID, "directory": "~",
                    "remoteSessionID": thread.remote_id.as_deref().unwrap_or(&thread.id),
                    "eventId": turn.as_ref().map(|turn| turn.id.as_str()).unwrap_or(&thread.id),
                    "updatedAt": updated_at, "lastActivityAt": gateway_timestamp(updated_at),
                });
                sessions.entry(thread.id).or_insert(session);
            }
        }
        sessions
    }

    fn sessions(&self, mut sessions: BTreeMap<String, Value>) -> CoreResult<Vec<Value>> {
        if self.headless.is_some() {
            let executions = self.bot_store.list_executions(None)?;
            let mut linked = BTreeMap::new();
            for execution in &executions {
                if let Some(id) = &execution.draft.session_id {
                    let row = linked.entry(id).or_insert(execution);
                    if execution.updated_at > row.updated_at {
                        *row = execution;
                    }
                }
            }
            for (id, execution) in linked {
                let draft = &execution.draft;
                let mut state = execution_state(execution.state);
                if state == "running" {
                    state = "working";
                }
                let session = json!({
                    "id": id, "name": id, "kind": if draft.transport == "tmux" { "tmux" } else { "shell" },
                    "agentType": draft.agent, "state": state, "hostID": draft.host_id,
                    "directory": draft.cwd.as_deref().unwrap_or("~"), "remoteSessionID": id,
                    "lastActivityAt": execution.updated_at,
                });
                sessions.entry(id.clone()).or_insert(session);
            }
        }
        Ok(sessions.into_values().collect())
    }

    async fn worktrees(&self, input: &Value) -> CoreResult<Value> {
        let host = input["hostId"].as_str().unwrap_or(LOCAL_HOST_ID);
        if let Some(repository) = input["repository"].as_str() {
            return call(
                self.worktrees.as_ref(),
                "worktrees.list",
                json!({
                    "hostId": host, "repository": repository,
                }),
            )
            .await;
        }
        let directories = if input["directories"].is_null() {
            let directories: BTreeSet<_> = self
                .blocking(|workspace| workspace.bot_store.list_executions(None))
                .await?
                .into_iter()
                .filter(|execution| execution.draft.host_id == host)
                .filter_map(|execution| execution.draft.cwd)
                .collect();
            json!(directories)
        } else {
            input["directories"].clone()
        };
        let shown = input["shownWorktrees"]
            .as_array()
            .map_or(&[][..], Vec::as_slice);
        call(
            self.worktrees.as_ref(),
            "worktrees.overview",
            json!({
                "hostId": host, "directories": directories, "shownWorktrees": shown,
            }),
        )
        .await
    }

    async fn usage(&self, input: Value) -> CoreResult<Value> {
        let report = call(self.usage.as_ref(), "usage-stats.report", input).await?;
        // Transcript usage is available in core. Account quota windows require
        // provider integrations and are reported as unavailable when absent.
        let providers: Vec<_> = ["claude", "codex", "gemini"]
            .into_iter()
            .map(|provider| {
                json!({
                    "provider": provider, "status": "unavailable", "windows": [], "accounts": [],
                    "usage": report["byProvider"][provider],
                })
            })
            .collect();
        Ok(json!({"providers": providers, "report": report}))
    }

    fn inbox(
        &self,
        headless: &crate::serve::HeadlessMobile,
        action: Option<&Value>,
    ) -> CoreResult<Value> {
        let mut items = BTreeMap::new();
        let names: BTreeMap<_, _> = self
            .bot_store
            .list_bots()?
            .into_iter()
            .filter_map(|bot| Some((bot.draft.id?, bot.draft.name)))
            .collect();
        let executions = self.bot_store.list_executions(None)?;
        let times = unix_seconds(
            &self.tasks.0,
            executions.iter().map(|e| e.updated_at.as_str()),
        )?;
        for (execution, updated) in executions.into_iter().zip(times) {
            let Some(id) = execution.draft.id else {
                continue;
            };
            let state = execution_state(execution.state);
            let key = format!("bot:{id}");
            let mut item = inbox_item(
                &key,
                format!("{id}:{}", execution.revision),
                "bot",
                state,
                updated * 1000.0,
            );
            item["hostId"] = json!(execution.draft.host_id);
            item["title"] = json!(
                names
                    .get(&execution.draft.bot_id)
                    .unwrap_or(&execution.draft.goal)
            );
            item["detail"] = json!(execution.draft.goal);
            item["executionId"] = json!(id);
            item["botConversationId"] = json!(execution.draft.conversation_id);
            item["sessionId"] = json!(execution.draft.session_id);
            item["directory"] = json!(execution.draft.cwd);
            item["agentType"] = json!(execution.draft.agent);
            items.insert(key, item);
        }
        for session in self.sessions(self.live_sessions())? {
            let id = required_str(&session, "id")?;
            let key = format!("session:{id}");
            let state = match session["state"].as_str().unwrap_or("idle") {
                "working" => "running",
                state => state,
            };
            let event = session["eventId"].as_str().unwrap_or(id);
            let mut item = inbox_item(
                &key,
                format!("{event}:{state}"),
                "session",
                state,
                session["updatedAt"].as_f64().unwrap_or(0.0),
            );
            item["title"] = session["name"].clone();
            item["sessionId"] = json!(id);
            item["hostId"] = session["hostID"].clone();
            item["directory"] = session["directory"].clone();
            item["agentType"] = session["agentType"].clone();
            items.insert(key, item);
        }
        let mut states = headless.inbox.lock().unwrap();
        states.retain(|key, (event, _, _)| {
            items.get(key).is_some_and(|item| item["eventId"] == *event)
        });
        if let Some(input) = action {
            let action = required_str(input, "action")?;
            let bulk = matches!(action, "markAllRead" | "archiveAll");
            let (unread, archived) = match action {
                "markRead" | "markAllRead" => (Some(false), None),
                "markUnread" => (Some(true), None),
                "archive" | "archiveAll" => (Some(false), Some(true)),
                "unarchive" => (None, Some(false)),
                _ => return Err(CoreError::invalid_argument("Invalid inbox action")),
            };
            let mut targets = Vec::new();
            if bulk && input["items"].is_null() {
                targets.extend(items.iter().filter(|(_, item)| {
                    input["hostId"].is_null() || item["hostId"] == input["hostId"]
                }));
            } else {
                let refs = if bulk {
                    input["items"]
                        .as_array()
                        .map(Vec::as_slice)
                        .ok_or_else(|| CoreError::invalid_argument("Invalid inbox items"))?
                } else {
                    std::slice::from_ref(input)
                };
                for reference in refs {
                    let key = required_str(reference, "threadKey")?;
                    let event = required_str(reference, "eventId")?;
                    let (key, item) = items
                        .get_key_value(key)
                        .filter(|(_, item)| item["eventId"] == event)
                        .ok_or_else(|| conflict("Inbox event has changed"))?;
                    targets.push((key, item));
                }
            }
            for (key, item) in targets {
                let (_, saved_unread, saved_archive) =
                    states.entry(key.clone()).or_insert_with(|| {
                        (
                            item["eventId"].as_str().unwrap().to_owned(),
                            item["unread"] == true,
                            false,
                        )
                    });
                if let Some(value) = unread {
                    *saved_unread = value;
                }
                if let Some(value) = archived {
                    *saved_archive = value;
                }
            }
        }
        let mut badge = 0;
        let mut items: Vec<_> = items
            .into_values()
            .map(|mut item| {
                if let Some((_, unread, archived)) = states.get(item["threadKey"].as_str().unwrap())
                {
                    item["unread"] = json!(unread);
                    item["archived"] = json!(archived);
                    if *archived {
                        item["bucket"] = json!("settled");
                    }
                }
                if item["archived"] == false
                    && (item["unread"] == true || item["state"] == "waiting")
                {
                    badge += 1;
                }
                item
            })
            .collect();
        items.sort_by(|left, right| {
            right["timestamp"]
                .as_f64()
                .unwrap_or_default()
                .total_cmp(&left["timestamp"].as_f64().unwrap_or_default())
        });
        Ok(
            json!({"items": items, "badgeCount": badge, "updatedAt": gateway_timestamp(now_ms()), "aiSummaryEnabled": false}),
        )
    }

    fn task_draft(&self, input: &Value) -> CoreResult<TaskDraft> {
        let mut draft: TaskDraft = serde_json::from_value(input.clone())
            .map_err(|error| CoreError::invalid_argument(error.to_string()))?;
        draft.session_id = draft.session_id.filter(|id| !id.trim().is_empty());
        if let Some(id) = &draft.session_id
            && !self.terminals.stats(id).is_ok_and(|stats| !stats.exited)
            && self.agents.harness().thread(id).is_err()
        {
            return Err(CoreError::not_found("Task session is unavailable"));
        }
        if self.board.stage(&draft.stage)?.is_none()
            && !self
                .bot_store
                .list_tasks()?
                .iter()
                .any(|task| task.draft.stage == draft.stage)
        {
            return Err(CoreError::not_found("Task stage not found"));
        }
        Ok(draft)
    }

    fn existing_task(&self, input: &Value) -> CoreResult<TaskRecord> {
        self.bot_store
            .get_task(required_str(input, "taskId")?)?
            .ok_or_else(|| CoreError::not_found("Task not found"))
    }

    async fn dispatch(
        &self,
        context: RequestContext<'_>,
        command: Command,
        input: Value,
    ) -> CoreResult<Value> {
        let store = &self.bot_store;
        if let Some(headless) = self.headless.as_deref() {
            match command.name() {
                "mobile:health" | "mobile:server-info" => {
                    return Ok(json!({
                        "mode": "elo-core-serve", "version": crate::CORE_VERSION, "domains": crate::DOMAINS,
                        "uptimeMs": headless.started.elapsed().as_millis() as u64,
                    }));
                }
                "mobile:hosts" => return Ok(json!(public_hosts(self.hosts.list_hosts().await?))),
                "mobile:worktrees" => return self.worktrees(&input).await,
                "mobile:usage" | "mobile:rate-limits" => return self.usage(input).await,
                "mobile:secret-requests" => return Ok(headless.secrets.list()),
                "mobile:secret-submit" => return headless.secrets.submit(input),
                "mobile:secret-cancel" => return headless.secrets.cancel(&input),
                _ => {}
            }
        }
        if let Some(method) = checkpoint_method(command) {
            return self.worktrees.checkpoint_rpc(method, input).await;
        }
        match command.name() {
            "mobile:bot-snapshot" => call(&self.bots, "bots.snapshot", Value::Null).await,
            "mobile:bot-send" => {
                if input["attachments"]
                    .as_array()
                    .is_some_and(|items| !items.is_empty())
                    || !input["replyToExecutionId"].is_null()
                    || !input["replyToMessageId"].is_null()
                {
                    return Err(CoreError::invalid_argument(
                        "This bot send requires a plain text message",
                    ));
                }
                let id = required_str(&input, "conversationId")?;
                let room = store
                    .get_conversation(id)?
                    .ok_or_else(|| CoreError::not_found("Conversation not found"))?;
                let bot_id = room
                    .draft
                    .lead_bot_id
                    .as_ref()
                    .or_else(|| room.draft.bot_ids.first())
                    .ok_or_else(|| CoreError::not_found("Conversation has no bot"))?;
                let bot = store
                    .get_bot(bot_id)?
                    .ok_or_else(|| CoreError::not_found("Bot not found"))?;
                let text = required_str(&input, "text")?;
                let key = required_str(&input, "clientMessageId")?;
                Ok(json!(
                    send_bot_message(&self.bots, store, &room, &bot, text, key).await?
                ))
            }
            "mobile:bot-answer-choice" => {
                let key = required_str(&input, "choiceId")?;
                let target = required_str(&input, "executionId")?;
                if !store
                    .get_choice(key)?
                    .is_some_and(|choice| choice.execution_id == target)
                {
                    return Err(CoreError::not_found("Choice not found for that execution"));
                }
                call(
                    &self.bots,
                    "executions.answerChoice",
                    json!({"id": key, "answer": {"selected": input["optionIds"]}}),
                )
                .await
            }
            "mobile:autopilot-run-action" if input["action"] == "cancel" => {
                self.autopilot.cancel(required_str(&input, "runId")?).await
            }
            _ => {
                let device_id = context.device_id.to_owned();
                self.blocking(move |workspace| workspace.dispatch_sync(&device_id, command, input))
                    .await
            }
        }
    }

    fn dispatch_sync(&self, device_id: &str, command: Command, input: Value) -> CoreResult<Value> {
        let store = &self.bot_store;
        let engine = &self.autopilot;
        if let Some(headless) = self.headless.as_deref() {
            match command.name() {
                "mobile:sessions" => return Ok(json!(self.sessions(self.live_sessions())?)),
                "mobile:inbox" => return self.inbox(headless, None),
                "mobile:inbox-action" => return self.inbox(headless, Some(&input)),
                _ => {}
            }
        }
        match command.name() {
            "mobile:bot-messages" => {
                let id = required_str(&input, "conversationId")?;
                store
                    .get_conversation(id)?
                    .ok_or_else(|| CoreError::not_found("Conversation not found"))?;
                let limit = input["limit"].as_u64().unwrap_or(100).clamp(1, 200) as usize;
                Ok(json!(store.recent_messages(
                    id,
                    input["beforeId"].as_str(),
                    limit
                )?))
            }
            "mobile:task-create" => {
                let key = required_str(&input, "operationKey")?;
                let task = self.task_draft(&input["task"])?;
                Ok(json!({"taskId": self.tasks.create(key, &task)?}))
            }
            "mobile:task-read" => Ok(json!({"taskId": required_str(&input, "taskId")?})),
            "mobile:task-edit" => {
                let current = self.existing_task(&input)?;
                if required_str(&input, "revision")? != current.edit_revision()? {
                    return Err(conflict("Task has changed"));
                }
                store.update_task(
                    &current.id,
                    current.revision,
                    self.task_draft(&input["task"])?,
                    SystemTime::now().into(),
                )?;
                Ok(json!({"taskId": current.id}))
            }
            "task:create" => {
                let task = store.create_task(self.task_draft(&input)?, SystemTime::now().into())?;
                Ok(json!({"taskId": task.id}))
            }
            "task:delete" => {
                let task = self.existing_task(&input)?;
                store.remove_task(&task.id, task.revision)?;
                Ok(json!({"taskId": task.id}))
            }
            "task:update" | "task:link-session" => {
                let task = self.existing_task(&input)?;
                let mut draft = json!(task.draft);
                if command.name() == "task:link-session" {
                    draft["sessionId"] = input["sessionId"].clone();
                } else {
                    let updates = input["update"]
                        .as_object()
                        .ok_or_else(|| CoreError::invalid_argument("Missing task update"))?;
                    draft
                        .as_object_mut()
                        .expect("task draft is an object")
                        .extend(updates.clone());
                }
                store.update_task(
                    &task.id,
                    task.revision,
                    self.task_draft(&draft)?,
                    SystemTime::now().into(),
                )?;
                Ok(json!({"taskId": task.id}))
            }
            "task:move" => {
                let task = self.existing_task(&input)?;
                let stage = required_str(&input, "stage")?;
                if self.board.stage(stage)?.is_none() {
                    return Err(CoreError::not_found("Task stage not found"));
                }
                store.move_task(
                    &task.id,
                    task.revision,
                    stage,
                    input["beforeTaskId"].as_str(),
                    SystemTime::now().into(),
                )?;
                Ok(json!({"taskId": task.id}))
            }
            "mobile:approvals" => Ok(json!(self.agents.harness().pending_approvals(None))),
            "mobile:session-approval" => {
                let id = required_str(&input, "sessionId")?;
                Ok(self.agents.harness().pending_approvals(Some(id)).first().map_or_else(
                    || json!({"open": false}),
                    |approval| json!({
                        "id": approval.id, "open": true, "canAnswer": true,
                        "permissionSeq": approval_sequence(approval), "tool": approval.method,
                        "details": approval.details,
                    }),
                ))
            }
            "mobile:approval-resolve" | "mobile:session-approval-decide" => {
                let (id, decision) = if command.name() == "mobile:session-approval-decide" {
                    let thread_id = required_str(&input, "sessionId")?;
                    let sequence = input["permissionSeq"]
                        .as_u64()
                        .ok_or_else(|| CoreError::invalid_argument("Invalid approval sequence"))?;
                    let pending = self.agents.harness().pending_approvals(Some(thread_id));
                    let mut candidates = pending
                        .iter()
                        .filter(|approval| approval_sequence(approval) == sequence);
                    let approval = candidates
                        .next()
                        .filter(|_| candidates.next().is_none())
                        .ok_or_else(|| CoreError::not_found("Session approval changed"))?;
                    (approval.id.clone(), "approve")
                } else {
                    (required_str(&input, "id")?.to_owned(), "allowed")
                };
                let allowed = input[decision]
                    .as_bool()
                    .ok_or_else(|| CoreError::invalid_argument("Invalid approval decision"))?;
                self.agents.harness().resolve_approval(
                    &id,
                    if allowed {
                        ApprovalDecision::Approve
                    } else {
                        ApprovalDecision::Deny
                    },
                )?;
                Ok(json!({"resolved": true}))
            }
            "mobile:autopilot-summary" => engine.store().summary(),
            "mobile:autopilot-approval" => {
                let approval_id = required_str(&input, "approvalId")?;
                let approval = engine.store().require(Entity::Approval, approval_id)?;
                engine.decide_approval(
                    required_str(&approval, "runId")?,
                    Some(approval_id),
                    input["approve"]
                        .as_bool()
                        .ok_or_else(|| CoreError::invalid_argument("Invalid approval decision"))?,
                    device_id,
                )
            }
            "mobile:autopilot-decision" => engine.answer_decision(
                required_str(&input, "decisionId")?,
                required_str(&input, "answer")?,
                device_id,
            ),
            "mobile:autopilot-run-action" => {
                let id = required_str(&input, "runId")?;
                match required_str(&input, "action")? {
                    "pause" => engine.pause(id),
                    "resume" => engine.resume(id),
                    _ => Err(CoreError::invalid_argument("Invalid Autopilot run action")),
                }
            }
            _ => Err(CoreError::not_found("Mobile command is unsupported")),
        }
    }
}

impl MobileHandlers for CoreMobileWorkspace {
    fn workspace<'a, 'f>(&'a self) -> BoxFuture<'f, CoreResult<Value>>
    where
        'a: 'f,
        Self: 'f,
    {
        Box::pin(async move {
            let value = self.model(false).await?;
            tokio::task::spawn_blocking(move || (*value).clone())
                .await
                .map_err(|error| CoreError::internal(error.to_string()))
        })
    }

    fn workspace_version<'a, 'f>(&'a self) -> BoxFuture<'f, CoreResult<Option<[u8; 32]>>>
    where
        'a: 'f,
        Self: 'f,
    {
        Box::pin(async move {
            let (version, _) = self.inputs().await?;
            Ok(Some(token_hash(&version.to_string())))
        })
    }

    fn project_workspace<'a, 'f>(&'a self) -> BoxFuture<'f, CoreResult<Arc<Value>>>
    where
        'a: 'f,
        Self: 'f,
    {
        Box::pin(self.model(true))
    }

    fn resolve_project<'a, 'b, 'f>(
        &'a self,
        id: &'b str,
    ) -> BoxFuture<'f, CoreResult<Option<ProjectRoot>>>
    where
        'a: 'f,
        'b: 'f,
        Self: 'f,
    {
        Box::pin(async move {
            let id = id.to_owned();
            Ok(self
                .blocking(move |workspace| workspace.autopilot.store().get(Entity::Project, &id))
                .await?
                .and_then(|project| {
                    let path = project["path"].as_str()?.to_owned();
                    let host_id = if project["location"]["kind"] == "local" {
                        LOCAL_HOST_ID.to_owned()
                    } else {
                        project["location"]["hostId"].as_str()?.to_owned()
                    };
                    Some(ProjectRoot { host_id, path })
                }))
        })
    }

    fn supports(&self, command: Command) -> bool {
        checkpoint_method(command).is_some()
            || (self.headless.is_some()
                && matches!(
                    command.name(),
                    "mobile:health"
                        | "mobile:server-info"
                        | "mobile:hosts"
                        | "mobile:sessions"
                        | "mobile:worktrees"
                        | "mobile:usage"
                        | "mobile:rate-limits"
                        | "mobile:inbox"
                        | "mobile:inbox-action"
                        | "mobile:secret-requests"
                        | "mobile:secret-submit"
                        | "mobile:secret-cancel"
                ))
            || matches!(
                command.name(),
                "mobile:bot-snapshot"
                    | "mobile:bot-messages"
                    | "mobile:bot-send"
                    | "mobile:bot-answer-choice"
                    | "mobile:task-create"
                    | "mobile:task-edit"
                    | "mobile:task-read"
                    | "task:create"
                    | "task:delete"
                    | "task:update"
                    | "task:move"
                    | "task:link-session"
                    | "mobile:approvals"
                    | "mobile:approval-resolve"
                    | "mobile:session-approval"
                    | "mobile:session-approval-decide"
                    | "mobile:autopilot-summary"
                    | "mobile:autopilot-approval"
                    | "mobile:autopilot-decision"
                    | "mobile:autopilot-run-action"
            )
    }

    fn command<'a, 'b, 'f>(
        &'a self,
        context: RequestContext<'b>,
        command: Command,
        input: Value,
    ) -> BoxFuture<'f, CoreResult<Value>>
    where
        'a: 'f,
        'b: 'f,
        Self: 'f,
    {
        Box::pin(self.dispatch(context, command, input))
    }
}

fn execution_state(state: ExecutionState) -> &'static str {
    match state {
        ExecutionState::WaitingApproval | ExecutionState::WaitingUser => "waiting",
        ExecutionState::Done => "completed",
        ExecutionState::Failed => "failed",
        ExecutionState::Cancelled => "interrupted",
        _ => "running",
    }
}

fn checkpoint_method(command: Command) -> Option<&'static str> {
    match command.name() {
        "mobile:checkpoint-create" => Some("checkpoints.create"),
        "mobile:checkpoint-list" => Some("checkpoints.list"),
        "mobile:checkpoint-diff" => Some("checkpoints.diff"),
        "mobile:checkpoint-restore" => Some("checkpoints.restore"),
        _ => None,
    }
}

fn public_hosts(hosts: Vec<HostRecord>) -> Vec<Value> {
    hosts.into_iter().map(|host| json!({
        "id": host.id, "name": host.name, "kind": host.kind,
        "address": host.hostname.as_deref().unwrap_or_default(),
        "username": host.username.as_deref().unwrap_or_default(), "port": host.port.unwrap_or(22),
        "isLocal": host.kind == HostKind::Local, "online": host.kind == HostKind::Local,
    })).collect()
}

fn inbox_item(key: &str, event: String, source: &str, state: &str, timestamp: f64) -> Value {
    let attention = matches!(state, "waiting" | "failed" | "completed" | "interrupted");
    let bucket = if attention {
        "inbox"
    } else if state == "running" {
        "working"
    } else {
        "settled"
    };
    json!({
        "threadKey": key, "eventId": event, "source": source, "state": state, "timestamp": timestamp,
        "unread": attention, "bell": false, "archived": false, "bucket": bucket,
        "priority": if state == "waiting" { 1 } else { 0 },
        "actions": ["open", "markRead", "markUnread", "archive", "unarchive"],
    })
}

fn approval_sequence(approval: &ApprovalRequest) -> u64 {
    let hash = token_hash(&approval.id);
    u64::from_be_bytes([0, 0, hash[0], hash[1], hash[2], hash[3], hash[4], hash[5]])
}

// Preserve SQLite's legacy date formats and millisecond rounding in one query.
// Serialize the input and assemble the response outside the shared database lock.
fn unix_seconds<'a>(
    database: &Mutex<CoreDatabase>,
    dates: impl Iterator<Item = &'a str>,
) -> CoreResult<Vec<f64>> {
    let dates = dates.collect::<Vec<_>>();
    if dates.is_empty() {
        return Ok(Vec::new());
    }
    let input = serde_json::to_string(&dates).map_err(|e| CoreError::internal(e.to_string()))?;
    let mut times = vec![0.0; dates.len()];
    let db = database
        .lock()
        .map_err(|_| CoreError::internal("Core database lock poisoned"))?;
    let mut statement = db
        .connection()
        .prepare_cached("SELECT key, unixepoch(value, 'subsec') FROM json_each(?1)")
        .map_err(CoreDbError::from)?;
    let mut rows = statement.query([input]).map_err(CoreDbError::from)?;
    while let Some(row) = rows.next().map_err(CoreDbError::from)? {
        // json_each returns zero-based indices for arrays, avoiding a SQL sort.
        let index: usize = row.get(0).map_err(CoreDbError::from)?;
        times[index] = row
            .get::<_, Option<f64>>(1)
            .map_err(CoreDbError::from)?
            .unwrap_or_default();
    }
    Ok(times)
}

pub(super) async fn send_bot_message(
    bots: &BotsModule,
    store: &Arc<SqliteBotStore>,
    room: &ConversationRecord,
    bot: &BotRecord,
    text: &str,
    client_key: &str,
) -> CoreResult<MessageRecord> {
    if store.pause_state()?.0 {
        return Err(conflict("Resume all bots first"));
    }
    let conversation_id = room
        .draft
        .id
        .as_deref()
        .ok_or_else(|| CoreError::internal("Missing conversation ID"))?;
    let bot_id = bot
        .draft
        .id
        .as_deref()
        .ok_or_else(|| CoreError::internal("Missing bot ID"))?;
    let message = store.append_message(
        MessageDraft {
            conversation_id: conversation_id.to_owned(),
            client_message_id: Some(client_key.to_owned()),
            id: None,
            sender: Sender::Me,
            sender_bot_id: None,
            text: text.to_owned(),
            meta: None,
            reply_to: None,
        },
        SystemTime::now().into(),
    )?;
    if message.draft.text != text {
        return Err(conflict("Message ID was used for different text"));
    }
    let id = format!("mobile-chat-{}", message.seq);
    let workspace = room.draft.workspace.as_ref().unwrap_or(&Value::Null);
    let execution = call(bots, "executions.create", json!({
        "id": id, "botId": bot_id, "conversationId": conversation_id,
        "hostId": workspace["hostId"].as_str().or(bot.draft.run_host_id.as_deref()).unwrap_or(LOCAL_HOST_ID),
        "cwd": workspace["worktree"]["path"].as_str().or(workspace["path"].as_str()), "target": conversation_id,
        "goal": text, "mode": "chat", "readOnly": true,
    })).await?;
    if execution["state"] == "queued" {
        let supervisor = bots.supervisor().expect("wired supervisor").clone();
        let store = store.clone();
        let conversation_id = conversation_id.to_owned();
        let bot_id = bot_id.to_owned();
        // Dispatch takes a lane lease. Replays can race for the lease, but only
        // one queued execution can transition to running.
        tokio::spawn(async move {
            match supervisor.dispatch(&id).await {
                Ok(execution) if execution.state == ExecutionState::Done => {
                    if let Some(text) = execution.last_reply {
                        let result = store.append_message(
                            MessageDraft {
                                conversation_id,
                                client_message_id: Some(format!("reply-{id}")),
                                id: None,
                                sender: Sender::Bot,
                                sender_bot_id: Some(bot_id),
                                text,
                                meta: None,
                                reply_to: None,
                            },
                            SystemTime::now().into(),
                        );
                        if let Err(error) = result {
                            tracing::debug!(code = ?error.code, "Unable to persist bot reply");
                        }
                    }
                }
                Err(error) => tracing::debug!(code = ?error.code, "Unable to dispatch bot message"),
                Ok(_) => {}
            }
        });
    }
    Ok(message)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workspace_revision_distinguishes_approval_aba_during_snapshot() -> CoreResult<()> {
        let capture = |state| WorkspaceInputs {
            databases: ((0, 1), (0, 1)),
            hosts: vec![],
            stages: vec![],
            sessions: BTreeMap::from([(
                "agent".into(),
                json!({
                    "id": "agent", "eventId": "turn", "updatedAt": 42, "state": state,
                }),
            )]),
        };
        let mut revision = WorkspaceRevision::default();
        let before = revision.observe(capture("working").digest()?);
        let model = capture("waiting");
        let cache_key = revision.observe(model.digest()?);
        let after = revision.observe(capture("working").digest()?);
        assert_ne!(
            before, after,
            "cannot reuse a validator across an observed change"
        );
        assert_ne!(cache_key, after, "waiting must not hit the working cache");
        assert_eq!(model.sessions["agent"]["state"], "waiting");
        assert_eq!(revision.observe(capture("working").digest()?), after);
        Ok(())
    }

    #[test]
    fn batched_mobile_timestamps_keep_order_subseconds_and_invalid_fallback() -> CoreResult<()> {
        let db = Mutex::new(CoreDatabase::open_in_memory()?);
        let dates = [
            "1970-01-01T00:00:02.125Z",
            "invalid",
            "1970-01-01 01:00:01.250+01:00",
            "1969-12-31T23:59:59.500Z",
            "1970-01-01T00:00:02.125Z",
        ];
        let times = unix_seconds(&db, dates.into_iter())?;
        assert_eq!(times, [2.125, 0.0, 1.25, -0.5, 2.125]);
        assert!(unix_seconds(&db, std::iter::empty())?.is_empty());
        Ok(())
    }
}
