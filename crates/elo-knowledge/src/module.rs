//! CoreModule adapter for the Knowledge Wiki, collection services, and MCP.

use std::{
    collections::{BTreeMap, HashSet},
    path::PathBuf,
    sync::{
        Arc, Mutex, RwLock, Weak,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use elo_protocol::{
    domain::DomainId,
    error::{CoreError, CoreResult, ErrorCode},
    rpc::{RpcRequest, RpcResponse},
    traits::{CoreModule, RemoteCommandRunnerApi, ShellServicesApi},
};
use serde::Serialize;
use serde_json::{Value, json};
use tokio::{
    sync::{Mutex as AsyncMutex, watch},
    task::JoinHandle,
};
use uuid::Uuid;

pub use crate::collection::{CollectionHost, WrittenFileReader};
use crate::{
    Error, Result,
    app::{self, App, AppConfig, Live},
    coded,
    collection::Collector,
    drafting::{DraftQueue, stop_reason},
    engine::{Engine, lock},
    knowledge::{
        self, CommitOutcome, DAY_MS, DraftRules, EntryKind, KnowledgeModel, ModelRequest,
        PendingEdits, PendingItem, ProposeResult, ReportDraft, command_runs, fail_then_succeed,
    },
    mcp::{
        self, McpCallerInfo, McpToolResult, McpWriteAllowance, entry_kind, integer, optional,
        required,
    },
    now_ms,
    pr_distill::{
        distill_pr_review_with_count, format_recalled_lessons_prompt, recall_lessons_for_context,
    },
    prefix,
    redactor::{Redactor, RedactorOptions},
    store::{self, DocumentFilter, SessionFilter},
};

pub type SaveKey = Arc<dyn Fn(&str) -> CoreResult<()> + Send + Sync>;

pub struct KnowledgeOptions {
    pub data_dir: PathBuf,
    pub redact_key: String,
    /// Keeps the key the app handed over, so the next start redacts the same way from the beginning.
    pub save_redact_key: Option<SaveKey>,
    pub redaction: RedactorOptions,
    pub collect_hosts: Vec<CollectionHost>,
    pub collect_since_days: u32,
    pub collection_interval: Option<Duration>,
    pub quiet_period: Duration,
    pub raw_disk_cap_bytes: u64,
    pub search_include_pending: bool,
    pub knowledge_remote: String,
    /// Offset supplied by the host for date-only report ranges and report placement.
    pub report_utc_offset: time::UtcOffset,
    pub model: Option<Arc<dyn KnowledgeModel>>,
    pub written_files: Option<Arc<dyn WrittenFileReader>>,
}

impl KnowledgeOptions {
    pub fn new(data_dir: impl Into<PathBuf>, redact_key: impl Into<String>) -> Self {
        Self {
            data_dir: data_dir.into(),
            redact_key: redact_key.into(),
            save_redact_key: None,
            redaction: RedactorOptions {
                contacts: true,
                ..RedactorOptions::default()
            },
            collect_hosts: Vec::new(),
            collect_since_days: 0,
            collection_interval: None,
            quiet_period: Duration::from_secs(1800),
            raw_disk_cap_bytes: 20 * 1024 * 1024 * 1024,
            search_include_pending: false,
            knowledge_remote: String::new(),
            report_utc_offset: time::UtcOffset::UTC,
            model: None,
            written_files: None,
        }
    }
}

#[derive(Clone)]
pub struct KnowledgeModule {
    pub(crate) inner: Arc<Inner>,
}

pub(crate) struct Inner {
    pub engine: Mutex<Engine>,
    pub allowance: McpWriteAllowance,
    runner: Option<Arc<dyn RemoteCommandRunnerApi>>,
    shell: Option<Arc<dyn ShellServicesApi>>,
    model: Option<Arc<dyn KnowledgeModel>>,
    written_files: Option<Arc<dyn WrittenFileReader>>,
    live: RwLock<Arc<Live>>,
    /// The settings of the app that is connected, as stored under `APP_CONFIG`.
    attached: Mutex<Option<String>>,
    redact_key: Mutex<String>,
    save_redact_key: Option<SaveKey>,
    quiet_ms: i64,
    storage: Arc<AsyncMutex<()>>,
    collecting: AsyncMutex<()>,
    saving: AsyncMutex<()>,
    jobs: Mutex<Jobs>,
    pub(crate) drafts: Mutex<DraftQueue>,
    pub(crate) drafting: Mutex<Option<JoinHandle<()>>>,
    stop: watch::Sender<bool>,
    background: Mutex<Option<JoinHandle<()>>>,
    shutdown: AsyncMutex<()>,
    closed: AtomicBool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Job {
    job_id: String,
    kind: String,
    running: bool,
    started_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    finished_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    progress: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_code: Option<&'static str>,
}

#[derive(Default)]
struct Jobs {
    states: Vec<Job>,
    handles: BTreeMap<String, JoinHandle<()>>,
}

impl KnowledgeModule {
    /// Pass the legacy installation's redaction key to preserve existing fingerprint codes.
    pub fn open(
        options: KnowledgeOptions,
        runner: Option<Arc<dyn RemoteCommandRunnerApi>>,
        shell: Option<Arc<dyn ShellServicesApi>>,
    ) -> Result<Self> {
        if options.redact_key.is_empty() {
            return Err(Error::Invalid(
                "A per-installation redaction key is required".into(),
            ));
        }
        let mut hosts = HashSet::new();
        if options
            .collect_hosts
            .iter()
            .any(|host| host.id.trim().is_empty() || !hosts.insert(&host.id))
        {
            return Err(Error::Invalid(
                "Collection hosts require distinct nonempty IDs".into(),
            ));
        }
        let redactor = Redactor::new(&options.redact_key, options.redaction);
        let mut engine = Engine::new(
            options.data_dir,
            redactor,
            options.search_include_pending,
            options.knowledge_remote,
        )?;
        let mut live = Live {
            hosts: options.collect_hosts,
            collect_since_days: options.collect_since_days,
            disk_cap_bytes: options.raw_disk_cap_bytes,
            report_utc_offset: options.report_utc_offset,
        };
        // Until the app connects, what it last said still holds.
        if let Some(config) = store::get_meta(engine.db.connection(), APP_CONFIG)?
            .and_then(|raw| serde_json::from_str::<AppConfig>(&raw).ok())
        {
            live = Live::from(&config);
            configure(&mut engine, &config, &options.redact_key);
        }
        let (stop, _) = watch::channel(false);
        let module = Self {
            inner: Arc::new(Inner {
                engine: Mutex::new(engine),
                allowance: McpWriteAllowance::default(),
                runner,
                shell,
                model: options.model,
                written_files: options.written_files,
                live: RwLock::new(Arc::new(live)),
                attached: Mutex::new(None),
                redact_key: Mutex::new(options.redact_key),
                save_redact_key: options.save_redact_key,
                quiet_ms: i64::try_from(options.quiet_period.as_millis()).unwrap_or(i64::MAX),
                storage: Arc::new(AsyncMutex::new(())),
                collecting: AsyncMutex::new(()),
                saving: AsyncMutex::new(()),
                jobs: Mutex::new(Jobs::default()),
                drafts: Mutex::new(DraftQueue::default()),
                drafting: Mutex::new(None),
                stop,
                background: Mutex::new(None),
                shutdown: AsyncMutex::new(()),
                closed: AtomicBool::new(false),
            }),
        };
        if let Some(interval) = options.collection_interval {
            module.start_background_collection(interval)?;
        }
        Ok(module)
    }

    pub fn start_background_collection(&self, interval: Duration) -> Result<()> {
        if interval.is_zero() {
            return Err(Error::Invalid(
                "Collection interval must be positive".into(),
            ));
        }
        let runtime = tokio::runtime::Handle::try_current().map_err(|_| {
            Error::Unavailable("Background collection requires a Tokio runtime".into())
        })?;
        let mut task = lock(&self.inner.background)?;
        if self.inner.closed.load(Ordering::Acquire) {
            return Err(Error::Unavailable(
                "The Knowledge Base is shutting down".into(),
            ));
        }
        if task.is_none() {
            let module = Arc::downgrade(&self.inner);
            let stop = self.inner.stop.subscribe();
            *task = Some(runtime.spawn(background(module, stop, interval)));
        }
        Ok(())
    }

    pub async fn invoke_mcp(
        &self,
        tool: &str,
        args: &Value,
        caller: &McpCallerInfo,
    ) -> McpToolResult {
        if self.inner.closed.load(Ordering::Acquire) {
            return McpToolResult {
                text: "The Knowledge Base is shutting down".into(),
                is_error: true,
            };
        }
        mcp::invoke(self, tool, args, caller).await
    }

    pub(crate) fn is_closed(&self) -> bool {
        self.inner.closed.load(Ordering::Acquire)
    }

    pub(crate) fn live(&self) -> Arc<Live> {
        self.inner
            .live
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    fn app(&self) -> Option<App> {
        let attached = lock(&self.inner.attached).is_ok_and(|app| app.is_some());
        self.inner.shell.clone().filter(|_| attached).map(App)
    }

    pub(crate) fn model(&self) -> Option<Arc<dyn KnowledgeModel>> {
        let supplied = self.inner.model.clone();
        supplied.or_else(|| {
            self.app()
                .map(|app| Arc::new(app) as Arc<dyn KnowledgeModel>)
        })
    }

    /// Every model call goes through here, which is what the Wiki shows as the last inference.
    pub(crate) async fn complete(&self, request: ModelRequest) -> Result<String> {
        let model = self.model().ok_or_else(no_model)?;
        let result = model.complete(request).await;
        let mut run = json!({"at": now_ms()});
        if let Err(error) = &result {
            run["errorCode"] = json!(match stop_reason(error) {
                Some("config_error") => "model_unavailable",
                Some(reason) => reason,
                None => panel_error(error),
            });
        }
        self.with_engine(move |engine| {
            store::set_meta(
                engine.db.connection(),
                app::LAST_INFERENCE,
                &run.to_string(),
            )
        })
        .await?;
        result
    }

    pub(crate) async fn redact_error(&self, error: String) -> Result<String> {
        self.with_engine(move |engine| Ok(engine.redactor.redact(&error)))
            .await
    }

    /// Takes over the app's settings. Requests carry them, so a restarted core has them again
    /// before it does anything. The first request of an app also carries what only it stored.
    async fn attach(&self, input: &Value) -> Result<()> {
        let config: AppConfig = serde_json::from_value(input.clone())?;
        let raw = serde_json::to_string(&config)?;
        let saved = input["saved"].as_object().cloned().unwrap_or_default();
        let key = config.redact_key.clone().filter(|key| !key.is_empty());
        if saved.is_empty()
            && lock(&self.inner.attached)?.as_ref() == Some(&raw)
            && key.as_ref().is_none_or(|key| {
                lock(&self.inner.redact_key).is_ok_and(|current| *current == *key)
            })
        {
            return Ok(());
        }
        let first = self
            .storage_task(move |module| {
                let mut engine = lock(&module.inner.engine)?;
                let mut current = lock(&module.inner.redact_key)?;
                if let Some(key) = key.filter(|key| *key != *current) {
                    if let Some(save) = &module.inner.save_redact_key {
                        save(&key)?;
                    }
                    *current = key;
                }
                configure(&mut engine, &config, &current);
                engine.db.transaction(|tx| {
                    store::set_meta(tx, APP_CONFIG, &raw)?;
                    saved
                        .iter()
                        .try_for_each(|(name, value)| import_saved(tx, name, value))
                })?;
                *module
                    .inner
                    .live
                    .write()
                    .unwrap_or_else(std::sync::PoisonError::into_inner) =
                    Arc::new(Live::from(&config));
                Ok(lock(&module.inner.attached)?.replace(raw).is_none())
            })
            .await?;
        if first {
            self.review_changed().await;
            self.schedule_drafts();
        }
        Ok(())
    }

    /// Lets go of the data, for the Node engine to take over: nothing runs or writes afterwards.
    async fn release(&self) -> Result<()> {
        self.stop_tasks()?;
        let _collection = self.inner.collecting.lock().await;
        self.save_to_app().await;
        *lock(&self.inner.attached)? = None;
        self.with_engine(checkpoint).await
    }

    /// Abandons background work. Each step commits by itself, so the next run carries on from there.
    fn stop_tasks(&self) -> Result<()> {
        let handles = std::mem::take(&mut lock(&self.inner.jobs)?.handles);
        let drafting = lock(&self.inner.drafting)?.take();
        for task in handles.into_values().chain(drafting) {
            task.abort();
        }
        *lock(&self.inner.drafts)? = DraftQueue::default();
        for job in &mut lock(&self.inner.jobs)?.states {
            if job.running {
                job.running = false;
                job.finished_at = Some(now_ms());
                job.error_code = Some("cancelled");
            }
        }
        Ok(())
    }

    /// Stores in the app what this engine changed, for the Node engine to find.
    pub(crate) async fn save_to_app(&self) {
        let Some(app) = self.app() else {
            return;
        };
        let _order = self.inner.saving.lock().await;
        let changed = self
            .with_engine(|engine| {
                let db = engine.db.connection();
                let mut changed = Vec::new();
                for name in app::SHARED_KEYS {
                    let value = store::get_meta(db, name)?;
                    if value != store::get_meta(db, &synced(name))? {
                        changed.extend(value.map(|value| (name, value)));
                    }
                }
                Ok(changed)
            })
            .await
            .unwrap_or_default();
        for (name, raw) in changed {
            let Ok(value) = serde_json::from_str::<Value>(&raw) else {
                continue;
            };
            let stored = app
                .call("storage.set", json!({"key": name, "value": value}))
                .await;
            let noted = match stored {
                Ok(_) => {
                    self.with_engine(move |engine| {
                        store::set_meta(engine.db.connection(), &synced(name), &raw)
                    })
                    .await
                }
                Err(error) => Err(error),
            };
            if let Err(error) = noted {
                tracing::debug!(%error, name, "Could not store a Knowledge Base value in the app");
            }
        }
    }

    pub async fn collect(&self, hosts: Option<HashSet<String>>) -> Result<Value> {
        let _collection = self.inner.collecting.lock().await;
        let live = self.live();
        let app = self.app();
        let collector = Collector {
            module: self,
            runner: match &app {
                Some(app) => Some(app),
                None => self.inner.runner.as_deref(),
            },
            local_files: app.is_some(),
            documents: match (&self.inner.written_files, &app) {
                (Some(files), _) => Some(files.as_ref()),
                (None, Some(app)) => Some(app),
                (None, None) => None,
            },
            quiet_ms: self.inner.quiet_ms,
            since_days: live.collect_since_days,
            disk_cap_bytes: live.disk_cap_bytes,
        };
        let result = collector.collect(&live.hosts, hosts.as_ref()).await?;
        self.schedule_drafts();
        self.post("status.changed", Value::Null).await;
        Ok(
            json!({"changedSessions":result.changed_sessions,"bytesRead":result.bytes_read,"errors":result.errors,
                "errorCount":result.errors.len(),"hostResults":result.host_results}),
        )
    }

    pub(crate) async fn notify(&self, title: &str, body: &str) {
        let shown = if let Some(app) = self.app() {
            app.call("notifications.show", json!({"title": title, "body": body}))
                .await
                .map(drop)
        } else if let Some(shell) = &self.inner.shell {
            shell
                .show_notification(title, Some(body))
                .await
                .map_err(Error::from)
        } else {
            Ok(())
        };
        if let Err(error) = shown {
            tracing::debug!(%error, "Could not show a Knowledge Base notification");
        }
    }

    pub(crate) async fn post(&self, event: &str, payload: Value) {
        if let Some(shell) = &self.inner.shell
            && let Err(error) = shell.push_panel_event("knowledge", event, payload).await
        {
            tracing::debug!(%error,event,"Knowledge panel notification failed");
        }
    }

    pub(crate) async fn review_changed(&self) {
        let count = self
            .with_engine(|engine| Ok(engine.queue.list()?.len() as u32))
            .await;
        if let (Some(shell), Ok(count)) = (&self.inner.shell, count) {
            let _ = shell.set_badge("knowledge", count).await;
            self.post("pending.changed", json!({"count":count})).await;
        }
        self.post("status.changed", Value::Null).await;
    }

    pub(crate) async fn add_pending(&self, item: PendingItem) -> Result<ProposeResult> {
        let result = self
            .with_engine(move |engine| {
                let Engine {
                    queue,
                    redactor,
                    db,
                    repo,
                    ..
                } = engine;
                let mut item = item;
                if item.action == "update" {
                    let target = match item.target_id.as_deref() {
                        Some(id) => repo.get(id)?,
                        None => None,
                    };
                    let target = target
                        .filter(|target| {
                            target.kind == item.kind
                                && item
                                    .target_updated_at
                                    .is_none_or(|stamp| stamp == target.updated)
                        })
                        .ok_or_else(|| {
                            Error::Conflict("The target entry changed. Create a new draft.".into())
                        })?;
                    item.target_id = Some(target.id);
                    item.target_updated_at = Some(target.updated);
                    item.project = item.project.or(target.project);
                } else {
                    item.target_id = None;
                    item.target_updated_at = None;
                    if item.kind == EntryKind::Skill
                        && item.signature.is_some()
                        && repo.list()?.iter().any(|entry| {
                            entry.kind == EntryKind::Skill && entry.signature == item.signature
                        })
                    {
                        return Ok(ProposeResult::Exists {
                            message: "A skill already exists for this workflow".into(),
                        });
                    }
                }
                queue.add_with_sources(item, redactor, |id| {
                    Ok(store::session(db.connection(), id, None, None)?.is_some())
                })
            })
            .await?;
        self.review_changed().await;
        Ok(result)
    }

    pub(crate) async fn generate_report(
        &self,
        from: i64,
        to: i64,
    ) -> Result<(ReportDraft, CommitOutcome)> {
        knowledge::check_range(from, to)?;
        let offset = self.live().report_utc_offset;
        let mut report = self
            .with_engine(move |engine| {
                let sessions = engine.summaries(
                    &SessionFilter {
                        from: Some(from),
                        to: Some(to),
                        limit: Some(1000),
                        ..SessionFilter::default()
                    },
                    &DocumentFilter::default(),
                )?;
                knowledge::prepare_report_with_offset(from, to, sessions, offset)
            })
            .await?;
        let answer = self.complete(report.request.clone()).await?;
        let saved = self
            .with_engine(move |engine| {
                report
                    .entry
                    .body
                    .push_str(&knowledge::report_body(&answer, &engine.redactor)?);
                report.entry.body.push('\n');
                if let Some(previous) = engine.repo.get(&report.entry.id)? {
                    report.entry.created = previous.created;
                    report.entry.updated =
                        report.entry.updated.max(previous.updated.saturating_add(1));
                }
                let (entry, mut outcome) =
                    engine.repo.write(report.entry.clone(), false, None, None)?;
                report.entry = entry;
                if outcome.committed {
                    let pushed = engine.repo.push(&engine.knowledge_remote);
                    persist_push(engine, &pushed)?;
                    outcome.pushed = pushed.pushed;
                    outcome.push_error = pushed.push_error;
                }
                Ok((report, outcome))
            })
            .await?;
        self.post("status.changed", Value::Null).await;
        Ok(saved)
    }

    fn start_job(&self, kind: &str, input: Value) -> Result<Value> {
        let mut jobs = lock(&self.inner.jobs)?;
        if self.inner.closed.load(Ordering::Acquire) {
            return Err(Error::Unavailable(
                "The Knowledge Base is shutting down".into(),
            ));
        }
        let exclusive = !matches!(
            kind,
            "report.generate" | "pending.approveBatch" | "pending.rejectBatch"
        );
        if let Some(job) = jobs
            .states
            .iter()
            .find(|job| exclusive && job.kind == kind && job.running)
        {
            return Ok(json!(job));
        }
        jobs.handles.retain(|_, handle| !handle.is_finished());
        let job = Job {
            job_id: Uuid::new_v4().to_string(),
            kind: kind.into(),
            running: true,
            started_at: now_ms(),
            finished_at: None,
            progress: None,
            result: None,
            error_code: None,
        };
        jobs.states.push(job.clone());
        let instance = self.clone();
        let mut task = job.clone();
        let handle = tokio::spawn(async move {
            instance.post("job.state", json!(task)).await;
            match instance.run_job(&task.job_id, &task.kind, &input).await {
                Ok(result) => task.result = Some(result),
                Err(error) => {
                    task.error_code = Some(panel_error(&error));
                    tracing::debug!(kind = task.kind, "Knowledge job failed");
                }
            }
            task.running = false;
            task.finished_at = Some(now_ms());
            instance.save_to_app().await;
            if let Ok(mut jobs) = lock(&instance.inner.jobs) {
                if let Some(current) = jobs.states.iter_mut().find(|job| job.job_id == task.job_id)
                {
                    task.progress = current.progress.take();
                    *current = task.clone();
                }
                while jobs.states.iter().filter(|job| !job.running).count() > 10 {
                    if let Some(index) = jobs.states.iter().position(|job| !job.running) {
                        jobs.states.remove(index);
                    }
                }
            }
            instance.post("job.state", json!(task)).await;
            instance.post("status.changed", Value::Null).await;
        });
        jobs.handles.insert(job.job_id.clone(), handle);
        Ok(json!(job))
    }

    async fn progress(&self, id: &str, progress: Value) {
        let job = lock(&self.inner.jobs).ok().and_then(|mut jobs| {
            let job = jobs.states.iter_mut().find(|job| job.job_id == id)?;
            job.progress = Some(progress);
            Some(job.clone())
        });
        if let Some(job) = job {
            self.post("job.state", json!(job)).await;
        }
    }

    async fn run_job(&self, id: &str, kind: &str, args: &Value) -> Result<Value> {
        match kind {
            "collect.now" => {
                let result = self.collect(None).await?;
                Ok(
                    json!({"changedSessions":result["changedSessions"],"bytesRead":result["bytesRead"],"errorCount":result["errorCount"]}),
                )
            }
            "summaries.backfill" => {
                let since = args["sinceMs"]
                    .as_f64()
                    .map_or_else(|| now_ms() - 7 * DAY_MS, |ms| ms as i64);
                let max = args["max"].as_f64().map(|max| max as usize);
                let result = {
                    let _collection = self.inner.collecting.lock().await;
                    self.summarize_backlog(since, max, args["resetFailures"] == true)
                        .await?
                        .report
                };
                let stage = json!({"stage":"drafting","completed":result["succeeded"],"total":result["attempted"]});
                self.progress(id, stage).await;
                self.schedule_drafts();
                self.drafts_settled().await;
                Ok(result)
            }
            "skills.discover" => self.discover_skills(28, 3).await,
            "pending.approveBatch" | "pending.rejectBatch" => {
                let approve = kind == "pending.approveBatch";
                let items = review_items(approve, args)?;
                let stage = json!({"completed":0,"total":items.len()});
                self.progress(id, stage).await;
                let result = self
                    .storage_task(move |module| module.batch_review(approve, items))
                    .await?;
                self.review_changed().await;
                self.schedule_drafts();
                Ok(result)
            }
            "report.generate" => {
                let (from, to) = report_range(args, self.live().report_utc_offset)?;
                let (report, outcome) = self.generate_report(from, to).await?;
                Ok(
                    json!({"id":report.entry.id,"path":report.entry.path,"sessionCount":report.session_count,
                    "pendingSummaryCount":report.pending_summary_count,"pushed":outcome.pushed,"pushError":public_push_error(&outcome)}),
                )
            }
            "repo.retryPush" => {
                let outcome = self.storage_task(Self::push_approved).await?;
                Ok(json!({"pushed":outcome.pushed,"pushError":public_push_error(&outcome)}))
            }
            _ => Err(Error::NotFound("Unknown Knowledge Base job".into())),
        }
    }

    /// Waits for the drafting task that runs now.
    async fn drafts_settled(&self) {
        while lock(&self.inner.drafting)
            .is_ok_and(|task| task.as_ref().is_some_and(|task| !task.is_finished()))
        {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    fn approve(&self, input: &Value) -> Result<(String, String, CommitOutcome)> {
        let id = required(input, "id", 64)?;
        let revision = expected_revision(input)?;
        let edits = parse_edits(input)?;
        let mut engine = lock(&self.inner.engine)?;
        let Engine {
            queue,
            repo,
            redactor,
            ..
        } = &mut *engine;
        let (entry, outcome) = queue.approve(repo, id, edits, revision, redactor)?;
        Ok((entry.id, entry.path, outcome))
    }

    fn reject(&self, input: &Value) -> Result<()> {
        let id = required(input, "id", 64)?;
        let revision = expected_revision(input)?;
        let mut engine = lock(&self.inner.engine)?;
        if engine.repo.committed_pending(id)?.is_some() {
            engine.queue.remove(id)?;
            return Err(Error::Conflict(
                "This draft was already saved to the knowledge layer".into(),
            ));
        }
        engine.queue.reject(id, revision)?;
        Ok(())
    }

    fn push_approved(&self) -> Result<CommitOutcome> {
        let engine = lock(&self.inner.engine)?;
        let outcome = engine.repo.push(&engine.knowledge_remote);
        persist_push(&engine, &outcome)?;
        Ok(outcome)
    }

    fn batch_review(&self, approve: bool, items: Vec<Value>) -> Result<Value> {
        let mut succeeded = Vec::new();
        let mut failed = Vec::new();
        let mut committed = false;
        for item in items {
            let id = required(&item, "id", 64)?.to_owned();
            let result = if approve {
                self.approve(&item).map(|(_, _, outcome)| {
                    committed |= outcome.committed;
                })
            } else {
                self.reject(&item)
            };
            match result {
                Ok(()) => succeeded.push(id),
                Err(error) => failed.push(json!({"id":id,"errorCode":panel_error(&error)})),
            }
        }
        let outcome = if committed {
            self.push_approved()?
        } else {
            CommitOutcome::default()
        };
        Ok(
            json!({"succeeded":succeeded,"failed":failed,"pushed":outcome.pushed,"pushError":public_push_error(&outcome)}),
        )
    }

    // Acquire the synchronous engine mutex *inside* the blocking pool. Async
    // callers must not park a runtime worker behind a gzip/fsync or SQLite writer.
    pub(crate) async fn with_engine<T: Send + 'static>(
        &self,
        work: impl FnOnce(&mut Engine) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        self.storage_task(move |module| work(&mut *lock(&module.inner.engine)?))
            .await
    }

    pub(crate) async fn storage_task<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Self) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        // There is one engine. Wait asynchronously before occupying a
        // blocking thread, including when a previous caller was cancelled.
        let permit = self.inner.storage.clone().lock_owned().await;
        let module = self.clone();
        run_blocking(move || {
            let _permit = permit;
            work(&module)
        })
        .await
    }

    pub async fn panel_request(&self, name: &str, input: &Value) -> Result<Value> {
        if self.inner.closed.load(Ordering::Acquire) {
            return Err(Error::Unavailable(
                "The Knowledge Base is shutting down".into(),
            ));
        }
        match name {
            "dashboard" => self.dashboard(input["section"].as_str()).await,
            "collect.now"
            | "summaries.backfill"
            | "skills.discover"
            | "pending.approveBatch"
            | "pending.rejectBatch"
            | "report.generate"
            | "repo.retryPush" => {
                if matches!(name, "pending.approveBatch" | "pending.rejectBatch") {
                    review_items(name == "pending.approveBatch", input)?;
                }
                self.start_job(name, input.clone())
            }
            "jobs.list" => Ok(json!({"jobs":lock(&self.inner.jobs)?.states})),
            "skill.fromSession" | "experience.fromSession" => {
                let skill = name == "skill.fromSession";
                let draft = PendingItem {
                    kind: if skill {
                        EntryKind::Skill
                    } else {
                        EntryKind::Experience
                    },
                    origin: if skill {
                        "session-skill"
                    } else {
                        "session-end"
                    }
                    .into(),
                    ..PendingItem::default()
                };
                let id = required(input, "sessionId", 400)?;
                let result = self.draft_session(id, draft, true).await?;
                if !skill {
                    let id = id.to_owned();
                    self.with_engine(move |engine| {
                        engine.db.connection().execute(
                            "UPDATE sessions SET needs_draft=0,draft_failures=0 WHERE id=?1",
                            [id],
                        )?;
                        Ok(())
                    })
                    .await?;
                }
                Ok(match result {
                    Some(ProposeResult::Added { .. }) => {
                        json!({"status":"added","message":"Added to the review queue"})
                    }
                    Some(ProposeResult::Duplicate { message, .. }) => {
                        json!({"status":"duplicate","message":message})
                    }
                    Some(ProposeResult::Dismissed { message }) => {
                        json!({"status":"dismissed","message":message})
                    }
                    Some(ProposeResult::Exists { message }) => {
                        json!({"status":"exists","message":message})
                    }
                    None if skill => {
                        json!({"status":"skipped","message":"This session does not contain a reusable workflow"})
                    }
                    None => {
                        json!({"status":"skipped","message":"No lesson draft was generated"})
                    }
                })
            }
            _ => {
                let method = name.to_owned();
                let input = input.clone();
                let result = self
                    .storage_task(move |module| module.panel_storage(&method, &input))
                    .await?;
                match name {
                    "pending.approve" | "pending.reject" => {
                        self.review_changed().await;
                        self.schedule_drafts();
                    }
                    "pending.update" => self.review_changed().await,
                    "draftRules.set" if result["rules"]["autoDraftEnabled"] == true => {
                        self.schedule_drafts();
                    }
                    "document.delete" => self.post("status.changed", Value::Null).await,
                    _ => {}
                }
                Ok(result)
            }
        }
    }

    fn panel_storage(&self, name: &str, input: &Value) -> Result<Value> {
        match name {
            "pending.approve" => {
                let (id, path, mut outcome) = self.approve(input)?;
                if outcome.committed {
                    let pushed = self.push_approved()?;
                    outcome.pushed = pushed.pushed;
                    outcome.push_error = pushed.push_error;
                }
                Ok(
                    json!({"id":id,"path":path,"committed":outcome.committed,"pushed":outcome.pushed,"pushError":outcome.push_error}),
                )
            }
            "pending.reject" => {
                self.reject(input)?;
                Ok(json!({"ok":true}))
            }
            "pending.update" => {
                let item = {
                    let id = required(input, "id", 64)?;
                    let mut engine = lock(&self.inner.engine)?;
                    let Engine {
                        queue,
                        redactor,
                        repo,
                        ..
                    } = &mut *engine;
                    if repo.committed_pending(id)?.is_some() {
                        queue.remove(id)?;
                        return Err(Error::Conflict(
                            "This draft was already saved to the knowledge layer. Refresh the review list.".into(),
                        ));
                    }
                    queue.update(
                        id,
                        parse_edits(input)?.unwrap_or_default(),
                        expected_revision(input)?,
                        redactor,
                    )?
                };
                Ok(json!({"item":item}))
            }
            "document.delete" => {
                if !lock(&self.inner.engine)?.delete_document(required(input, "id", 400)?)? {
                    return Err(Error::NotFound("Document not found".into()));
                }
                Ok(json!({"ok":true}))
            }
            "draftRules.set" => {
                let rules = DraftRules::normalized(input);
                let stats = {
                    let mut engine = lock(&self.inner.engine)?;
                    engine.db.transaction(|tx| {
                        store::set_meta(tx, app::DRAFT_RULES, &serde_json::to_string(&rules)?)
                    })?;
                    engine.draft_stats()?
                };
                Ok(json!({"rules":rules,"stats":stats}))
            }
            _ => self.panel_read(name, input),
        }
    }

    fn panel_read(&self, name: &str, input: &Value) -> Result<Value> {
        let live = self.live();
        let mut engine = lock(&self.inner.engine)?;
        match name {
            "overview" => {
                let count = engine.repo.list()?.len();
                let pending = engine.queue.list()?.len();
                let remote = !engine.knowledge_remote.trim().is_empty();
                if !remote {
                    forget_push_error(&engine)?;
                }
                let push = push_status(&engine)?;
                let tab = take_open_tab(&mut engine)?;
                Ok(
                    json!({"pendingCount":pending,"entryCount":count,"remoteSet":remote,"lastPushError":push["lastPushError"],
                    "lastPushAt":push["lastPushAt"],"openTab":tab}),
                )
            }
            "feed" => {
                let limit = integer(input, "limit", 40, 1, 100)?;
                let mut items=engine.summaries(&SessionFilter{limit:Some(limit),..SessionFilter::default()},&DocumentFilter::default())?
                    .into_iter().map(|summary|json!({"type":"session","at":summary["endedAt"],"id":summary["id"],"title":summary["title"],
                        "hostId":live.label(text(&summary,"hostId")),"project":summary["project"],"outcome":summary["outcome"]})).collect::<Vec<_>>();
                items.extend(engine.repo.list()?.iter().take(limit).map(|entry|json!({"type":entry.kind,"at":entry.updated,"id":entry.id,"title":entry.title,"tags":entry.tags,"created":entry.created})));
                items.sort_by_key(|item| std::cmp::Reverse(item["at"].as_i64()));
                items.truncate(limit);
                Ok(json!({"items":items}))
            }
            "sessions.list" => {
                let host = optional(input, "hostId", 400)?.map(|host| {
                    live.hosts
                        .iter()
                        .find(|row| row.label == host)
                        .map_or(host, |row| &row.id)
                        .into()
                });
                let filter = SessionFilter {
                    from: panel_time(input, "from"),
                    to: panel_time(input, "to"),
                    host_id: host,
                    project: optional(input, "project", 500)?.map(str::to_owned),
                    limit: Some(integer(input, "limit", 200, 1, 500)?),
                    ..SessionFilter::default()
                };
                let sessions = engine
                    .summaries(&filter, &DocumentFilter::default())?
                    .into_iter()
                    .map(|mut row| {
                        row["hostId"] = json!(live.label(text(&row, "hostId")));
                        row["title"] = json!(prefix(text(&row, "title"), 300));
                        row["documents"] = json!([]);
                        // The rest of the summary comes with session.get.
                        if let Some(row) = row.as_object_mut() {
                            row.retain(|key, _| SESSION_ROW.contains(&key.as_str()));
                        }
                        row
                    })
                    .collect::<Vec<_>>();
                Ok(json!({"sessions":sessions}))
            }
            "session.get" => {
                let id = required(input, "id", 400)?;
                let session = store::session(engine.db.connection(), id, None, None)?
                    .ok_or_else(|| Error::NotFound("Session not found".into()))?;
                let around = if input["aroundIndex"].is_null() {
                    None
                } else {
                    Some(integer(input, "aroundIndex", 0, 0, usize::MAX)?)
                };
                let mut summary = store::session_summary(
                    engine.db.connection(),
                    &engine.root,
                    &session,
                    &DocumentFilter::default(),
                )?;
                summary["hostId"] = json!(live.label(&session.host_id));
                let (records, truncated) = engine.excerpt(&session, around, 60_000)?;
                Ok(json!({"summary":summary,"records":records,"truncated":truncated}))
            }
            "knowledge.list" => {
                let kind = entry_kind(input)?;
                let limit = integer(input, "limit", 2000, 1, 5000)?;
                let entries: Vec<_> = engine
                    .repo
                    .list()?
                    .iter()
                    .filter(|entry| kind.is_none_or(|kind| kind == entry.kind))
                    .collect();
                Ok(
                    json!({"total":entries.len(),"entries":entries.iter().take(limit).map(|entry|json!({"id":entry.id,"kind":entry.kind,
                    "path":entry.path,"title":prefix(&entry.title,300),"tags":entry.tags,"project":entry.project,"created":entry.created,"updated":entry.updated,
                    "name":entry.name})).collect::<Vec<_>>()}),
                )
            }
            "knowledge.get" => {
                let entry = engine
                    .repo
                    .get(required(input, "id", 300)?)?
                    .ok_or_else(|| Error::NotFound("Knowledge entry not found".into()))?;
                let visible = if input["redactSaved"] == true {
                    engine.redactor.redact(&entry.body)
                } else {
                    entry.body.clone()
                };
                let body = clip_json(&visible, 640 * 1024)?;
                let mut value = serde_json::to_value(&entry)?;
                value["body"] = json!(body);
                value["bodyTruncated"] = json!(body != visible);
                Ok(json!({"entry":value}))
            }
            "pending.list" => {
                let items=engine.queue.list()?.into_iter().map(|mut item|{
                    knowledge::sanitize(&mut item,&engine.redactor);
                    json!({"id":item.id,"kind":item.kind,"action":item.action,"targetId":item.target_id,"title":item.title,
                        "project":item.project,"tags":item.tags.into_iter().take(6).collect::<Vec<_>>(),"sourceCount":item.sources.len(),
                        "origin":item.origin,"proposedBy":item.proposed_by,"createdAt":item.created_at,"revision":item.revision})
                }).collect::<Vec<_>>();
                Ok(json!({"items":items}))
            }
            "pending.get" => {
                let mut item = engine
                    .queue
                    .get(required(input, "id", 64)?)?
                    .ok_or_else(|| {
                        Error::NotFound("This pending draft is no longer available".into())
                    })?;
                let brief = input["includeSources"] == false;
                let sources = if brief {
                    Vec::new()
                } else {
                    pending_sources(&engine, &live, &item.sources)?
                };
                for source in &mut item.sources {
                    if store::session(engine.db.connection(), source, None, None)?.is_none() {
                        *source = engine.redactor.redact(source);
                    }
                }
                knowledge::sanitize(&mut item, &engine.redactor);
                let target = match item.target_id.as_deref().filter(|_| !brief) {
                    Some(id) => engine.repo.get(id)?,
                    None => None,
                };
                let target = match &target {
                    Some(entry) => {
                        json!({"id":entry.id,"title":entry.title,"body":clip_json(&entry.body, 100_000)?})
                    }
                    None => Value::Null,
                };
                let body = clip_json(&item.body, 640 * 1024)?;
                let mut value = serde_json::to_value(&item)?;
                value["body"] = json!(body);
                value["bodyTruncated"] = json!(body != item.body);
                Ok(json!({"item":value,"sources":sources,"target":target}))
            }
            "documents.list" => {
                let (mut docs, total) = engine.list_documents(&DocumentFilter {
                    limit: Some(integer(input, "limit", 300, 1, 500)?),
                    offset: integer(input, "offset", 0, 0, usize::MAX)?,
                    ..DocumentFilter::default()
                })?;
                for doc in &mut docs {
                    if let Some(host) = doc["hostId"].as_str() {
                        doc["hostId"] = json!(live.label(host));
                    }
                }
                Ok(json!({"documents":docs,"total":total}))
            }
            "document.get" => {
                let (doc, content) = engine
                    .get_document(required(input, "id", 400)?, &DocumentFilter::default())?
                    .ok_or_else(|| Error::NotFound("Document not found".into()))?;
                let offset = if input.get("offsetBytes").is_none() {
                    0
                } else {
                    input["offsetBytes"]
                        .as_u64()
                        .and_then(|value| usize::try_from(value).ok())
                        .ok_or_else(|| Error::Invalid("Invalid document read offset".into()))?
                };
                if !content.is_char_boundary(offset) {
                    return Err(Error::Invalid("Invalid document read offset".into()));
                }
                let end = content
                    .floor_char_boundary(offset.saturating_add(128 * 1024).min(content.len()));
                Ok(
                    json!({"document":{"name":doc.name,"sessionId":doc.session_id,"content":&content[offset..end]},
                    "offsetBytes":offset,"nextOffsetBytes":(end<content.len()).then_some(end),"totalBytes":content.len()}),
                )
            }
            "search" => {
                let query = required(input, "query", 500)?;
                let scope = optional(input, "scope", 20)?.unwrap_or("all");
                let knowledge = if scope == "raw" {
                    Vec::new()
                } else {
                    let limit = input["limit"].as_f64().unwrap_or(50.0).clamp(1.0, 50.0) as usize;
                    let drafts = input["includeDrafts"].as_bool();
                    engine.knowledge_search(query, None, None, limit, false, drafts)?
                };
                let raw = if scope == "knowledge" {
                    Vec::new()
                } else {
                    store::search(
                        engine.db.connection(),
                        query,
                        &SessionFilter {
                            limit: Some(50),
                            ..SessionFilter::default()
                        },
                    )?
                };
                Ok(json!({"knowledge":knowledge,"raw":raw}))
            }
            "draftRules.get" => Ok(json!({"rules":engine.rules()?,"stats":engine.draft_stats()?})),
            "raw.status" => engine.raw_status(),
            "repo.recentCommits" => {
                Ok(json!({"commits":engine.repo.recent_commits(integer(input,"limit",30,1,200)?)?}))
            }
            _ => Err(Error::NotFound(format!(
                "Unknown Knowledge Base panel request: {name}"
            ))),
        }
    }

    fn dashboard_storage(&self, section: Option<&str>) -> Result<Value> {
        let only = |name| section.is_none_or(|section| section == name);
        let mut dashboard = json!({"assets":{}});
        let mut engine = lock(&self.inner.engine)?;
        if only("knowledge") {
            match engine.repo.list() {
                Ok(entries) => {
                    for kind in [EntryKind::Experience, EntryKind::Skill, EntryKind::Report] {
                        dashboard["assets"][kind.as_str()] =
                            json!(entries.iter().filter(|entry| entry.kind == kind).count());
                    }
                }
                Err(error) => {
                    dashboard["knowledgeError"] =
                        json!(probe_error(&error, "repository_unavailable"));
                }
            }
        }
        if section == Some("knowledge") || section == Some("mcp") {
            return Ok(dashboard);
        }
        let raw = engine.raw_status()?;
        if only("stats") {
            dashboard["assets"]["sessions"] = raw["sessionCount"].clone();
            dashboard["assets"]["documents"] = raw["documentCount"].clone();
            match engine.queue.list() {
                Ok(pending) => dashboard["assets"]["pending"] = json!(pending.len()),
                Err(error) => {
                    dashboard["pendingError"] = json!(probe_error(&error, "pending_unavailable"));
                }
            }
            let push = push_status(&engine)?;
            let remote = !engine.knowledge_remote.trim().is_empty();
            dashboard["push"] =
                json!({"value":{"remoteSet":remote,"lastPushAt":push["lastPushAt"]}});
            if remote && !push["lastPushError"].is_null() {
                dashboard["push"]["value"]["errorCode"] = json!("push_failed");
            }
            dashboard["openTab"] = json!(take_open_tab(&mut engine)?);
            let jobs = lock(&self.inner.jobs)?;
            let running: Vec<_> = jobs.states.iter().filter(|job| job.running).collect();
            dashboard["jobs"] = json!(running);
        }
        if only("collection") {
            let live = self.live();
            let chosen = || live.hosts.iter().filter(|host| host.collect);
            let named = |wanted: &dyn Fn(&CollectionHost) -> bool| {
                chosen()
                    .filter(|host| wanted(host))
                    .map(|host| json!({"hostId":host.id,"name":live.label(&host.id)}))
                    .collect::<Vec<_>>()
            };
            let reachable = |host: &CollectionHost| host.local || host.connected;
            let mut last = raw["lastCollect"].clone();
            if let Some(last) = last.as_object_mut() {
                last.remove("errors");
            }
            for host in last["hostResults"].as_array_mut().into_iter().flatten() {
                let code = match text(host, "status") {
                    "ok" => None,
                    "unreachable" => Some("host_unreachable"),
                    _ => Some("collect_failed"),
                };
                if let Some(host) = host.as_object_mut() {
                    host.remove("error");
                    host.extend(code.map(|code| ("errorCode".to_owned(), json!(code))));
                }
            }
            dashboard["collection"] = json!({"value":{
                "selected":named(&|_| true),
                "online":named(&|host| !host.missing && reachable(host)),
                "offline":named(&|host| !host.missing && !reachable(host)),
                "invalid":named(&|host| host.missing),
                "lastCollect":last,
            }});
        }
        if only("model") {
            dashboard["model"] = json!({"backlog":raw["needingSummaryCount"],"recentBacklog":raw["needingSummaryRecent7dCount"],
                "unrecoverable":raw["unrecoverableSummaryCount"]});
            if let Some(run) = store::get_meta(engine.db.connection(), app::LAST_INFERENCE)?
                .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
                .filter(|run| !run.is_null())
            {
                dashboard["model"]["lastInference"] = run;
            }
        }
        Ok(dashboard)
    }

    async fn dashboard(&self, section: Option<&str>) -> Result<Value> {
        let only = |name| section.is_none_or(|section| section == name);
        let requested = section.map(str::to_owned);
        let mut dashboard = self
            .storage_task(move |module| module.dashboard_storage(requested.as_deref()))
            .await?;
        if only("model") {
            let status = match self.model() {
                Some(model) => model.status().await,
                None => Err(no_model()),
            };
            match status {
                Ok(status) => dashboard["model"]["value"] = status,
                Err(error) => {
                    dashboard["model"]["errorCode"] =
                        json!(probe_error(&error, "model_unavailable"));
                }
            }
        }
        if only("mcp") {
            let status = match self.app() {
                Some(app) => app.call("mcp.status", json!({})).await,
                None => Err(Error::Unavailable("The app is not connected".into())),
            };
            dashboard["mcp"] = match status {
                Ok(status) => json!({"value":status}),
                Err(error) => json!({"errorCode":probe_error(&error, "mcp_unavailable")}),
            };
        }
        Ok(dashboard)
    }

    pub async fn invoke_command(&self, name: &str, input: &Value) -> Result<Value> {
        match name {
            "collect.now" => self.collect(selected_hosts(input)).await,
            "report.generate" => {
                let (from, to) = report_range(input, self.live().report_utc_offset)?;
                let (report, _) = self.generate_report(from, to).await?;
                self.notify("Knowledge Base: Work report generated", &report.entry.title)
                    .await;
                Ok(
                    json!({"id":report.entry.id,"path":report.entry.path,"sessionCount":report.session_count}),
                )
            }
            "skills.discover" => self.discover_skills(28, 3).await,
            "review.open" => {
                self.with_engine(|engine| {
                    store::set_meta(engine.db.connection(), "knowledge.openTab", "pending")
                })
                .await?;
                Ok(json!({"panel":"wiki","tab":"pending"}))
            }
            _ => Err(Error::NotFound(format!(
                "Unknown Knowledge Base command: {name}"
            ))),
        }
    }

    async fn route(&self, req: &RpcRequest) -> Result<Value> {
        let method = req
            .method
            .strip_prefix("knowledge.")
            .or_else(|| req.method.strip_prefix("knowledge/"))
            .ok_or_else(|| Error::NotFound("Unknown Knowledge RPC namespace".into()))?;
        let input = &req.params;
        if let Some(app) = input.get("app").filter(|app| !app.is_null()) {
            self.attach(app).await?;
        }
        let result = self.dispatch(method, input).await;
        self.save_to_app().await;
        result
    }

    async fn dispatch(&self, method: &str, input: &Value) -> Result<Value> {
        match method {
            "app.attach" => Ok(Value::Null),
            "app.release" => {
                self.release().await?;
                Ok(Value::Null)
            }
            "pr-distill" => {
                let input = serde_json::from_value(input.clone())?;
                let (drafts, skipped_duplicates) =
                    distill_pr_review_with_count(self, &input).await?;
                Ok(json!({ "drafts": drafts, "skippedDuplicates": skipped_duplicates }))
            }
            "recall" => {
                let query = serde_json::from_value(input.clone())?;
                let lessons = self
                    .storage_task(move |module| recall_lessons_for_context(module, &query))
                    .await?;
                let prompt = format_recalled_lessons_prompt(&lessons);
                Ok(json!({ "lessons": lessons, "promptMarkdown": prompt }))
            }
            "panel.request" | "panelRequest" => {
                let name = required(input, "name", 80)?;
                self.panel_request(name, &input["input"]).await
            }
            "command.invoke" | "invokeCommand" => {
                let command = required(input, "commandId", 80)?;
                self.invoke_command(command, &input["args"]).await
            }
            // elo-core's local RPC bridge injects the authenticated caller for the MCP route.
            "mcp.invoke" | "callMcpTool" => {
                let tool = required(input, "tool", 80)?;
                let caller: McpCallerInfo = serde_json::from_value(input["caller"].clone())?;
                Ok(serde_json::to_value(
                    self.invoke_mcp(tool, &input["args"], &caller).await,
                )?)
            }
            _ => self.panel_request(method, input).await,
        }
    }
}

pub(crate) async fn run_blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        return work();
    };
    runtime
        .spawn_blocking(work)
        .await
        .map_err(|error| Error::Unavailable(error.to_string()))?
}

async fn background(module: Weak<Inner>, mut stop: watch::Receiver<bool>, interval: Duration) {
    let mut timer = tokio::time::interval_at(tokio::time::Instant::now() + interval, interval);
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            biased;
            _=stop.changed()=>return,
            _=timer.tick()=>{
                let Some(inner)=module.upgrade() else {return};
                if let Err(error)=(KnowledgeModule{inner}).collect(None).await {
                    tracing::warn!(code=panel_error(&error),"Background knowledge collection failed");
                }
            }
        }
    }
}

#[async_trait]
impl CoreModule for KnowledgeModule {
    fn domain_id(&self) -> DomainId {
        DomainId::Knowledge
    }

    async fn handle_rpc(&self, req: RpcRequest) -> RpcResponse {
        let result = if self.inner.closed.load(Ordering::Acquire) {
            Err(Error::Unavailable(
                "The Knowledge Base is shutting down".into(),
            ))
        } else if let Some(timeout) = req.timeout_ms.filter(|timeout| *timeout > 0) {
            tokio::time::timeout(Duration::from_millis(u64::from(timeout)), self.route(&req))
                .await
                .unwrap_or_else(|_| {
                    Err(Error::Core(CoreError::retryable(
                        ErrorCode::Timeout,
                        "Knowledge RPC timed out",
                    )))
                })
        } else {
            self.route(&req).await
        };
        match result {
            Ok(value)
                if !req.method.starts_with("knowledge.mcp.")
                    && serde_json::to_vec(&value).is_ok_and(|body| body.len() > 1024 * 1024) =>
            {
                RpcResponse {
                    id: req.id,
                    ok: false,
                    result: None,
                    error: Some(CoreError::invalid_argument(
                        "Result is too large. Narrow the range and try again.",
                    )),
                }
            }
            Ok(value) => RpcResponse {
                id: req.id,
                ok: true,
                result: Some(value),
                error: None,
            },
            Err(error) => {
                let detail = error.to_string();
                let message = self
                    .with_engine(move |engine| Ok(engine.redactor.redact(&detail)))
                    .await
                    .unwrap_or_else(|_| "Knowledge request failed".into());
                RpcResponse {
                    id: req.id,
                    ok: false,
                    result: None,
                    error: Some(wire_error(&error, message)),
                }
            }
        }
    }

    async fn shutdown(&self) -> CoreResult<()> {
        let _shutdown = self.inner.shutdown.lock().await;
        self.inner.closed.store(true, Ordering::Release);
        self.inner.stop.send_replace(true);
        let background = lock(&self.inner.background).map_err(to_core)?.take();
        if let Some(task) = background {
            let _ = task.await;
        }
        let handles = std::mem::take(&mut lock(&self.inner.jobs).map_err(to_core)?.handles);
        let drafting = lock(&self.inner.drafting).map_err(to_core)?.take();
        for task in handles.into_values().chain(drafting) {
            let _ = task.await;
        }
        let _collection = self.inner.collecting.lock().await;
        self.with_engine(checkpoint).await.map_err(to_core)
    }
}

pub(crate) fn text<'a>(input: &'a Value, key: &str) -> &'a str {
    input[key].as_str().unwrap_or("")
}

fn no_model() -> Error {
    coded(
        "config_error",
        "No Knowledge Base model service is configured",
    )
}

const APP_CONFIG: &str = "knowledge.app";

/// What a row of the session list shows.
const SESSION_ROW: [&str; 11] = [
    "id",
    "hostId",
    "agent",
    "project",
    "title",
    "startedAt",
    "endedAt",
    "ended",
    "outcome",
    "rawEvicted",
    "documents",
];

fn configure(engine: &mut Engine, config: &AppConfig, redact_key: &str) {
    engine.redactor = config.redactor(redact_key);
    engine.include_pending = config.settings.search_include_pending;
    engine.knowledge_remote = config.settings.knowledge_remote.trim().to_owned();
}

fn checkpoint(engine: &mut Engine) -> Result<()> {
    engine
        .db
        .connection()
        .execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")?;
    Ok(())
}

/// The value both engines last agreed on.
fn synced(name: &str) -> String {
    format!("synced:{name}")
}

/// Takes over a value the Node engine changed since this one last stored it.
fn import_saved(tx: &rusqlite::Transaction<'_>, name: &str, value: &Value) -> Result<()> {
    if !app::SHARED_KEYS.contains(&name) || value.is_null() {
        return Ok(());
    }
    let parse = |raw: Option<String>| raw.and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
    let ours = parse(store::get_meta(tx, name)?);
    if parse(store::get_meta(tx, &synced(name))?).as_ref() == Some(value) {
        return Ok(());
    }
    store::set_meta(tx, &synced(name), &value.to_string())?;
    let merged = match &ours {
        // Both engines only ever add to this list.
        Some(ours) if name == app::DRAFTED_SESSIONS => {
            let mut all = knowledge::string_list(value);
            for id in knowledge::string_list(ours) {
                if !all.contains(&id) {
                    all.push(id);
                }
            }
            all.drain(..all.len().saturating_sub(app::MAX_DRAFTED));
            json!(all)
        }
        _ => value.clone(),
    };
    store::set_meta(tx, name, &merged.to_string())
}

fn public_push_error(outcome: &CommitOutcome) -> Option<&'static str> {
    outcome.push_error.as_ref().map(|_| "push_failed")
}

/// The Wiki sends whole milliseconds and leaves out what it has no date for.
fn panel_time(input: &Value, key: &str) -> Option<i64> {
    input[key].as_f64().map(|time| time as i64)
}

fn clip_lines(summary: &mut Value, key: &str, max: usize, length: usize) {
    if let Some(lines) = summary[key].as_array_mut() {
        lines.truncate(max);
        for line in lines {
            *line = json!(prefix(line.as_str().unwrap_or(""), length));
        }
    }
}

/// What a draft was made from, small enough for five sources to fit in one answer.
fn pending_sources(engine: &Engine, live: &Live, ids: &[String]) -> Result<Vec<Value>> {
    let flat = |text: &str, max| {
        prefix(&text.split_whitespace().collect::<Vec<_>>().join(" "), max).to_owned()
    };
    let size = |value: &Value| serde_json::to_vec(value).map(|body| body.len());
    let mut sources = Vec::new();
    for id in ids.iter().take(5) {
        let Some(row) = store::session(engine.db.connection(), id, None, None)? else {
            let id = engine.redactor.redact(id);
            let hidden = id.starts_with("[已脱敏:") && id.ends_with(']');
            sources.push(json!({"id":id,"missing":true,"redactedLegacy":hidden}));
            continue;
        };
        let mut summary = store::session_summary(
            engine.db.connection(),
            &engine.root,
            &row,
            &DocumentFilter::default(),
        )?;
        summary["hostId"] = json!(live.label(&row.host_id));
        for (key, max, length) in [
            ("did", 12, 400),
            ("problems", 12, 400),
            ("keyCommands", 20, 300),
        ] {
            clip_lines(&mut summary, key, max, length);
        }
        let (records, mut truncated) = engine.excerpt(&row, None, 120_000).unwrap_or_default();
        let runs = command_runs(&records);
        let mut evidence: Vec<_> = fail_then_succeed(&runs)
            .into_iter()
            .take(3)
            .map(|(failed, succeeded)| {
                json!({"failedCommand":prefix(failed.command,260),"failedOutput":flat(failed.output,240),
                "succeededCommand":prefix(succeeded.command,260),"succeededOutput":flat(succeeded.output,180)})
            })
            .collect();
        let units = |text: &str| text.encode_utf16().count();
        let (mut used, mut kept) = (0, Vec::new());
        for record in &records {
            let size = units(&record.text) + record.command.as_deref().map_or(0, units) + 120;
            if !kept.is_empty() && used + size > 12_000 {
                truncated = true;
                break;
            }
            used += size;
            kept.push(record);
        }
        let source = json!({"id":id,"summary":summary,"evidence":evidence,"records":kept,"truncated":truncated});
        if size(&source)? <= 48 * 1024 {
            sources.push(source);
            continue;
        }
        let source =
            json!({"id":id,"summary":summary,"evidence":evidence,"records":[],"truncated":true});
        if size(&source)? <= 42 * 1024 {
            sources.push(source);
            continue;
        }
        clip_lines(&mut summary, "did", 5, 400);
        clip_lines(&mut summary, "problems", 5, 400);
        summary["keyCommands"] = json!([]);
        summary["documents"] = json!([]);
        evidence.truncate(2);
        sources.push(
            json!({"id":id,"summary":summary,"evidence":evidence,"records":[],"truncated":true}),
        );
    }
    Ok(sources)
}
fn selected_hosts(input: &Value) -> Option<HashSet<String>> {
    input["hostIds"].as_array().map(|ids| {
        ids.iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect()
    })
}

fn expected_revision(input: &Value) -> Result<Option<u64>> {
    if input.get("expectedRevision").is_none() {
        return Ok(None);
    }
    input["expectedRevision"]
        .as_u64()
        .filter(|revision| *revision > 0)
        .map(Some)
        .ok_or_else(|| Error::Invalid("Invalid draft revision".into()))
}

fn parse_edits(input: &Value) -> Result<Option<PendingEdits>> {
    let Some(edits) = input.get("edits") else {
        return Ok(None);
    };
    let Some(edits) = edits.as_object() else {
        return Ok(Some(PendingEdits::default()));
    };
    let text = |key: &str, filled: bool, problem: &str| match edits.get(key) {
        None => Ok(None),
        Some(Value::String(text)) if !filled || !text.trim().is_empty() => Ok(Some(text.clone())),
        Some(_) => Err(coded("invalid_edits", problem)),
    };
    let strings = |value: &Value| -> Vec<String> {
        let items = value.as_array().map(Vec::as_slice).unwrap_or_default();
        items
            .iter()
            .filter_map(|item| item.as_str().map(str::to_owned))
            .collect()
    };
    let keywords = edits.get("keywords");
    if keywords.is_some_and(|value| {
        !value
            .as_array()
            .is_some_and(|items| items.iter().all(Value::is_string))
    }) {
        return Err(coded(
            "invalid_edits",
            "Keywords must be an array of strings",
        ));
    }
    Ok(Some(PendingEdits {
        title: text("title", true, "Title is required")?,
        body: text("body", true, "Body is required")?,
        name: text("name", true, "Skill name is required")?,
        project: text("project", false, "Project must be a string")?,
        tags: edits.get("tags").map(strings),
        keywords: keywords.map(strings),
        hosts: None,
    }))
}

fn review_items(approve: bool, input: &Value) -> Result<Vec<Value>> {
    let values = input[if approve { "items" } else { "ids" }]
        .as_array()
        .filter(|values| (1..=500).contains(&values.len()))
        .ok_or_else(|| Error::Invalid("Select between 1 and 500 drafts".into()))?;
    values
        .iter()
        .map(|value| {
            let item = if approve {
                value.clone()
            } else {
                json!({"id":value})
            };
            required(&item, "id", 64)?;
            expected_revision(&item)?;
            Ok(item)
        })
        .collect()
}

fn report_range(input: &Value, offset: time::UtcOffset) -> Result<(i64, i64)> {
    let now = now_ms();
    if let Some(from) = mcp::time(input, "from", offset)? {
        return Ok((from, mcp::time(input, "to", offset)?.unwrap_or(now)));
    }
    let zone = i64::from(offset.whole_seconds()) * 1000;
    let today = (now + zone).div_euclid(DAY_MS) * DAY_MS - zone;
    let days = integer(input, "days", 1, 1, 366)? as i64;
    Ok((today - (days - 1) * DAY_MS, today + DAY_MS))
}

fn clip_json(text: &str, max: usize) -> Result<&str> {
    if serde_json::to_vec(text)?.len() <= max {
        return Ok(text);
    }
    let mut low = 0;
    let mut high = text.len();
    while low < high {
        let middle = (low + high).div_ceil(2);
        let boundary = text.floor_char_boundary(middle);
        if serde_json::to_vec(&text[..boundary])?.len() <= max {
            low = middle;
        } else {
            high = middle - 1;
        }
    }
    Ok(&text[..text.floor_char_boundary(low)])
}

fn persist_push(engine: &Engine, outcome: &CommitOutcome) -> Result<()> {
    if outcome.pushed || outcome.push_error.is_some() {
        let last = if outcome.pushed {
            json!(now_ms())
        } else {
            push_status(engine)?["lastPushAt"].clone()
        };
        save_push_status(engine, outcome.push_error.as_deref(), last)?;
    }
    Ok(())
}

/// Leaves out what is not known, as the Node engine does.
fn save_push_status(engine: &Engine, error: Option<&str>, last: Value) -> Result<()> {
    let mut status = serde_json::Map::new();
    status.extend(error.map(|error| ("lastPushError".into(), json!(error))));
    status.extend((!last.is_null()).then(|| ("lastPushAt".into(), last)));
    store::set_meta(
        engine.db.connection(),
        app::PUSH_STATUS,
        &Value::Object(status).to_string(),
    )
}

fn push_status(engine: &Engine) -> Result<Value> {
    Ok(store::get_meta(engine.db.connection(), app::PUSH_STATUS)?
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default())
}

/// An error about a repository that is no longer set up means nothing.
fn forget_push_error(engine: &Engine) -> Result<()> {
    let status = push_status(engine)?;
    if status["lastPushError"].is_null() {
        return Ok(());
    }
    save_push_status(engine, None, status["lastPushAt"].clone())
}

fn take_open_tab(engine: &mut Engine) -> Result<Option<String>> {
    engine.db.transaction(|tx| {
        let value = store::get_meta(tx, "knowledge.openTab")?.filter(|value| !value.is_empty());
        if value.is_some() {
            store::set_meta(tx, "knowledge.openTab", "")?;
        }
        Ok(value)
    })
}

fn panel_error(error: &Error) -> &'static str {
    match error {
        Error::BudgetExhausted => return "budget_exhausted",
        Error::Coded { code, .. } => return code,
        _ => {}
    }
    match error_code(error) {
        ErrorCode::InvalidArgument => "invalid_params",
        ErrorCode::NotFound => "not_found",
        ErrorCode::Conflict => "conflict",
        ErrorCode::Unavailable => "unavailable",
        ErrorCode::Timeout => "timeout",
        ErrorCode::Cancelled => "cancelled",
        ErrorCode::Forbidden => "not_permitted",
        _ => "action_failed",
    }
}

/// A failed part of the dashboard names itself unless the cause is more precise.
fn probe_error(error: &Error, part: &'static str) -> &'static str {
    match panel_error(error) {
        "action_failed" => part,
        code => code,
    }
}

fn error_code(error: &Error) -> ErrorCode {
    match error {
        Error::Io(_) => ErrorCode::IoError,
        Error::Database(_) => ErrorCode::DatabaseError,
        Error::Invalid(_) | Error::Json(_) => ErrorCode::InvalidArgument,
        Error::NotFound(_) => ErrorCode::NotFound,
        Error::Conflict(_) => ErrorCode::Conflict,
        Error::Unavailable(_) => ErrorCode::Unavailable,
        Error::BudgetExhausted => ErrorCode::Internal,
        Error::Coded { code, .. } => match *code {
            "invalid_range" | "invalid_edits" => ErrorCode::InvalidArgument,
            "no_summaries" => ErrorCode::NotFound,
            "queue_full" => ErrorCode::Conflict,
            _ => ErrorCode::Internal,
        },
        Error::Core(error) => error.code.clone(),
    }
}

fn to_core(error: Error) -> CoreError {
    wire_error(&error, error.to_string())
}

fn wire_error(error: &Error, message: String) -> CoreError {
    CoreError {
        // The app tells a busy model from other failures by this.
        retryable: matches!(
            error,
            Error::Coded {
                code: "rate_limited",
                ..
            }
        ),
        ..CoreError::new(error_code(error), message)
    }
}
