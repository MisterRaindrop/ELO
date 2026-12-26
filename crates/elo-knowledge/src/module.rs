//! CoreModule adapter for the Knowledge Wiki, collection services, and MCP.

use std::{
    collections::{BTreeMap, HashSet},
    path::PathBuf,
    sync::{
        Arc, Mutex, Weak,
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
use rusqlite::params;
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
    collection::Collector,
    engine::{Engine, lock},
    files,
    knowledge::{
        self, CommitOutcome, DAY_MS, DraftRules, EntryKind, KnowledgeModel, PendingEdits,
        PendingItem, ProposeResult, ReportDraft, SessionCommands, command_runs, date_label,
        fail_then_succeed, repeated_sequences,
    },
    mcp::{
        self, McpCallerInfo, McpToolResult, McpWriteAllowance, entry_kind, integer, optional,
        required, time,
    },
    now_ms,
    pr_distill::{
        distill_pr_review_with_count, format_recalled_lessons_prompt, recall_lessons_for_context,
    },
    prefix, rawfiles,
    redactor::{Redactor, RedactorOptions},
    store::{self, DocumentFilter, SessionFilter},
};

pub struct KnowledgeOptions {
    pub data_dir: PathBuf,
    pub redact_key: String,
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
    hosts: Vec<CollectionHost>,
    collect_since_days: u32,
    quiet_ms: i64,
    disk_cap_bytes: u64,
    pub(crate) report_utc_offset: time::UtcOffset,
    storage: Arc<AsyncMutex<()>>,
    collecting: AsyncMutex<()>,
    jobs: Mutex<Jobs>,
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
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_code: Option<&'static str>,
}

#[derive(Default)]
struct Jobs {
    states: Vec<Job>,
    handles: BTreeMap<String, JoinHandle<()>>,
}

enum DraftPreparation {
    Merged(Box<PendingItem>),
    Evidence(String),
}

enum SummaryOutcome {
    Saved,
    Stale,
    Failed,
    Stop(&'static str),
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
        let redactor = Redactor::new(options.redact_key, options.redaction);
        let engine = Engine::new(
            options.data_dir,
            redactor,
            options.search_include_pending,
            options.knowledge_remote,
        )?;
        let (stop, _) = watch::channel(false);
        let module = Self {
            inner: Arc::new(Inner {
                engine: Mutex::new(engine),
                allowance: McpWriteAllowance::default(),
                runner,
                shell,
                model: options.model,
                written_files: options.written_files,
                hosts: options.collect_hosts,
                collect_since_days: options.collect_since_days,
                quiet_ms: i64::try_from(options.quiet_period.as_millis()).unwrap_or(i64::MAX),
                disk_cap_bytes: options.raw_disk_cap_bytes,
                report_utc_offset: options.report_utc_offset,
                storage: Arc::new(AsyncMutex::new(())),
                collecting: AsyncMutex::new(()),
                jobs: Mutex::new(Jobs::default()),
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

    pub async fn collect(&self, hosts: Option<HashSet<String>>) -> Result<Value> {
        let _collection = self.inner.collecting.lock().await;
        let collector = Collector {
            module: self,
            runner: self.inner.runner.as_deref(),
            documents: self.inner.written_files.as_deref(),
            quiet_ms: self.inner.quiet_ms,
            since_days: self.inner.collect_since_days,
            disk_cap_bytes: self.inner.disk_cap_bytes,
        };
        let result = collector.collect(&self.inner.hosts, hosts.as_ref()).await?;
        if self.inner.model.is_some() {
            self.summarize_backlog(now_ms() - 7 * DAY_MS, 10, false)
                .await?;
            self.draft_backlog().await?;
        }
        self.post("status.changed", Value::Null).await;
        Ok(
            json!({"changedSessions":result.changed_sessions,"bytesRead":result.bytes_read,"errorCount":result.errors.len(),"errors":result.errors,"hostResults":result.host_results}),
        )
    }

    async fn post(&self, event: &str, payload: Value) {
        if let Some(shell) = &self.inner.shell
            && let Err(error) = shell.push_panel_event("knowledge", event, payload).await
        {
            tracing::debug!(%error,event,"Knowledge panel notification failed");
        }
    }

    pub(crate) async fn review_changed(&self, notify: bool) {
        let count = self
            .with_engine(|engine| Ok(engine.queue.list()?.len() as u32))
            .await;
        if let (Some(shell), Ok(count)) = (&self.inner.shell, count) {
            let _ = shell.set_badge("knowledge", count).await;
            if notify {
                let _ = shell
                    .show_notification("Knowledge Base: Draft ready for review", None)
                    .await;
            }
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
                    ..
                } = engine;
                queue.add_with_sources(item, redactor, |id| {
                    Ok(store::session(db.connection(), id, None, None)?.is_some())
                })
            })
            .await?;
        self.review_changed(matches!(result, ProposeResult::Added { .. }))
            .await;
        Ok(result)
    }

    pub(crate) async fn generate_report(
        &self,
        from: i64,
        to: i64,
    ) -> Result<(ReportDraft, CommitOutcome)> {
        if to <= from || to.saturating_sub(from) > 366 * DAY_MS {
            return Err(Error::Invalid(
                "Provide an increasing time range of at most one year".into(),
            ));
        }
        let model = self.inner.model.as_ref().ok_or_else(no_model)?;
        let offset = self.inner.report_utc_offset;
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
        let answer = model.complete(report.request.clone()).await?;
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

    fn prepare_draft(
        &self,
        id: &str,
        item: &mut PendingItem,
        force: bool,
    ) -> Result<Option<DraftPreparation>> {
        let (summary, records, rules, target) = {
            let mut engine = lock(&self.inner.engine)?;
            let row = store::session(engine.db.connection(), id, None, None)?
                .ok_or_else(|| Error::NotFound("Session not found".into()))?;
            let rules = engine.rules()?;
            if !force && (!rules.auto_draft_enabled || !row.ended || row.raw_evicted) {
                return Ok(None);
            }
            let summary = store::session_summary(
                engine.db.connection(),
                &engine.root,
                &row,
                &DocumentFilter::default(),
            )?;
            if !force
                && rules.ignored_bot(
                    text(&summary, "title"),
                    row.cwd.as_deref(),
                    row.project.as_deref(),
                )
            {
                engine.record_draft_stat("skippedBots")?;
                return Ok(None);
            }
            let target = item
                .target_id
                .as_deref()
                .map(|id| engine.repo.get(id))
                .transpose()?
                .flatten();
            (
                summary,
                engine
                    .excerpt(
                        &row,
                        None,
                        if item.kind == EntryKind::Skill {
                            200_000
                        } else {
                            120_000
                        },
                    )?
                    .0,
                rules,
                target,
            )
        };
        let mut evidence = format!(
            "Session: {} · Host: {} · Project: {}\nWork done: {}\nProblems: {}\n",
            text(&summary, "title"),
            text(&summary, "hostId"),
            text(&summary, "project"),
            knowledge::string_list(&summary["did"]).join("; "),
            knowledge::string_list(&summary["problems"]).join("; ")
        );
        if let Some(target) = target {
            if item.project.is_none() {
                item.project = target.project.clone();
            }
            evidence.push_str(&format!(
                "Existing entry {}. Return a complete revision.\n{}\n",
                target.id,
                prefix(&target.body, 8000)
            ));
        }
        if item.kind == EntryKind::Skill {
            let mut commands: Vec<_> = records
                .iter()
                .filter_map(|record| record.command.as_deref())
                .take(60)
                .collect();
            let saved = knowledge::string_list(&summary["keyCommands"]);
            if commands.is_empty() {
                commands.extend(saved.iter().map(String::as_str));
            }
            if commands.is_empty() {
                return Err(Error::Invalid(
                    "This session contains no executed commands".into(),
                ));
            }
            let mut templates: Vec<_> = commands
                .into_iter()
                .map(knowledge::template_command)
                .collect();
            templates.dedup();
            evidence.push_str(&templates.join("\n"));
        } else {
            let runs = command_runs(&records);
            let pairs = fail_then_succeed(&runs);
            if !force && pairs.is_empty() {
                return Ok(None);
            }
            let pairs: Vec<_> = pairs
                .into_iter()
                .filter(|(failed, _)| force || !rules.noise_failure(failed.command, failed.output))
                .collect();
            if !force && pairs.is_empty() {
                lock(&self.inner.engine)?.record_draft_stat("skippedNoise")?;
                return Ok(None);
            }
            if !pairs.is_empty() {
                let signature = pairs
                    .iter()
                    .take(6)
                    .map(|(failed, success)| {
                        format!(
                            "{} -> {}",
                            knowledge::template_command(failed.command),
                            knowledge::template_command(success.command)
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                item.command_signature = Some(knowledge::hash(&signature)[..16].into());
            }
            for (failed, success) in pairs.into_iter().take(8) {
                evidence.push_str(&format!(
                    "Failed: {}\nOutput: {}\nSucceeded: {}\n",
                    prefix(failed.command, 400),
                    prefix(failed.output, 1000),
                    prefix(success.command, 400)
                ));
            }
        }
        if item.sources.iter().all(|source| source != id) {
            item.sources.insert(0, id.into());
        }
        if item.hosts.is_empty() {
            item.hosts.push(text(&summary, "hostId").into());
        }
        if item.project.is_none() {
            item.project = summary["project"].as_str().map(str::to_owned);
        }
        if !force && rules.merge_pending_duplicates {
            let merged = {
                let mut engine = lock(&self.inner.engine)?;
                let similar = engine.queue.list()?.into_iter().find(|draft| {
                    draft.kind == item.kind
                        && draft.origin != "mcp"
                        && knowledge::normalize(draft.project.as_deref().unwrap_or(""))
                            == knowledge::normalize(item.project.as_deref().unwrap_or(""))
                        && ((item.command_signature.is_some()
                            && item.command_signature == draft.command_signature)
                            || knowledge::title_similarity(&draft.title, text(&summary, "title"))
                                >= 0.65)
                });
                if let Some(similar) = similar {
                    let updated =
                        engine
                            .queue
                            .merge_sources(&similar.id, &item.sources, &item.hosts)?;
                    engine.record_draft_stat("mergedDuplicates")?;
                    updated
                } else {
                    None
                }
            };
            if let Some(merged) = merged {
                return Ok(Some(DraftPreparation::Merged(Box::new(merged))));
            }
        }
        if lock(&self.inner.engine)?.queue.list()?.len() >= 500 {
            return Err(Error::Conflict(
                "The review queue is full (500 drafts)".into(),
            ));
        }
        Ok(Some(DraftPreparation::Evidence(evidence)))
    }

    pub(crate) async fn draft_session(
        &self,
        id: &str,
        mut item: PendingItem,
        force: bool,
    ) -> Result<Option<ProposeResult>> {
        let id = id.to_owned();
        let (mut item, prepared) = self
            .storage_task(move |module| {
                let prepared = module.prepare_draft(&id, &mut item, force)?;
                Ok((item, prepared))
            })
            .await?;
        let evidence = match prepared {
            None => return Ok(None),
            Some(DraftPreparation::Merged(item)) => {
                self.review_changed(false).await;
                return Ok(Some(ProposeResult::Duplicate {
                    item,
                    message: "Merged into a similar draft pending review".into(),
                }));
            }
            Some(DraftPreparation::Evidence(evidence)) => evidence,
        };
        let model = self.inner.model.as_ref().ok_or_else(no_model)?;
        let keywords = item.keywords.take();
        let answer = model
            .complete(knowledge::proposal_request(item.kind, &evidence))
            .await?;
        if !knowledge::apply_model_proposal(&answer, &mut item)? {
            return Ok(None);
        }
        if let Some(keywords) = keywords {
            item.keywords = Some(keywords);
        }
        if !force && item.target_id.is_none() {
            item = self
                .with_engine(move |engine| {
                    if let Some(target) = engine
                        .repo
                        .list()?
                        .iter()
                        .filter(|entry| entry.kind == item.kind && entry.project == item.project)
                        .find(|entry| knowledge::title_similarity(&entry.title, &item.title) >= 0.7)
                    {
                        item.action = "update".into();
                        item.target_id = Some(target.id.clone());
                        item.target_updated_at = Some(target.updated);
                    }
                    Ok(item)
                })
                .await?;
        }
        Ok(Some(self.add_pending(item).await?))
    }

    async fn draft_backlog(&self) -> Result<()> {
        let queued = self
            .with_engine(|engine| {
                if !engine.rules()?.auto_draft_enabled {
                    return Ok(Vec::new());
                }
                store::queued_sessions(engine.db.connection(), i64::MIN, 10, true)
            })
            .await?;
        for row in queued {
            if self
                .with_engine(|engine| Ok(engine.queue.list()?.len()))
                .await?
                >= 500
            {
                break;
            }
            let draft = PendingItem {
                origin: "session-end".into(),
                ..PendingItem::default()
            };
            let result = self.draft_session(&row.id, draft, false).await;
            let update = match result {
                Err(Error::Unavailable(_) | Error::BudgetExhausted) => break,
                Err(Error::Core(ref error))
                    if matches!(
                        error.code,
                        ErrorCode::Unavailable | ErrorCode::Timeout | ErrorCode::Cancelled
                    ) =>
                {
                    break;
                }
                Err(_) => "UPDATE sessions SET draft_failures=draft_failures+1,
                        needs_draft=CASE WHEN draft_failures+1>=3 THEN 0 ELSE needs_draft END WHERE id=?1 AND updated_at=?2",
                Ok(_) => "UPDATE sessions SET needs_draft=0,draft_failures=0 WHERE id=?1 AND updated_at=?2",
            };
            self.with_engine(move |engine| {
                engine
                    .db
                    .connection()
                    .execute(update, params![row.id, row.updated_at])?;
                Ok(())
            })
            .await?;
        }
        Ok(())
    }

    async fn summarize_backlog(&self, since: i64, max: usize, reset: bool) -> Result<Value> {
        let Some(model) = self.inner.model.as_ref() else {
            return Ok(
                json!({"attempted":0,"succeeded":0,"failed":0,"skipped":0,"errorCount":0,"stoppedReason":"unavailable"}),
            );
        };
        let queued = self.with_engine(move |engine| {
            let db = engine.db.connection();
            if reset {
                db.execute("UPDATE sessions SET needs_summary=1,summary_failures=0 WHERE ended=1 AND raw_evicted=0
                    AND summary_failures>0 AND COALESCE(ended_at,last_activity)>=?1",[since])?;
            }
            store::queued_sessions(db, since, max, false)
        }).await?;
        let (mut attempted, mut succeeded, mut failed, mut skipped) = (0, 0, 0, 0);
        let mut stop = "completed";
        for row in queued {
            let snapshot = row.clone();
            let request = self
                .storage_task(move |module| {
                    let row = &snapshot;
                    let (path, previous) = {
                        let engine = lock(&module.inner.engine)?;
                        let path = files::inside(&engine.root, &row.raw_path)?;
                        let previous = if row.evicted_before {
                            store::summary(engine.db.connection(), &row.id)?
                        } else {
                            None
                        };
                        (path, previous)
                    };
                    Ok(
                        rawfiles::iter_records(&path, Some(row.raw_bytes)).and_then(|records| {
                            knowledge::summary_request(row, records, previous.as_ref())
                        }),
                    )
                })
                .await?;
            attempted += 1;
            let answer = match request {
                Ok(request) => model.complete(request).await,
                Err(error) => Err(error),
            };
            let outcome = self
                .with_engine(move |engine| Self::save_summary(engine, row, answer))
                .await?;
            match outcome {
                SummaryOutcome::Saved => succeeded += 1,
                SummaryOutcome::Stale => skipped += 1,
                SummaryOutcome::Failed => failed += 1,
                SummaryOutcome::Stop(reason) => {
                    stop = reason;
                    skipped += 1;
                    break;
                }
            }
        }
        Ok(
            json!({"attempted":attempted,"succeeded":succeeded,"failed":failed,"skipped":skipped,"errorCount":failed,"stoppedReason":stop}),
        )
    }

    fn save_summary(
        engine: &mut Engine,
        row: store::SessionRow,
        answer: Result<String>,
    ) -> Result<SummaryOutcome> {
        let result =
            answer.and_then(|answer| knowledge::parse_summary(&answer, &row, &engine.redactor));
        match result {
            Ok(summary) => engine.db.transaction(|tx| {
                let changed = tx.execute(
                    "UPDATE sessions SET needs_summary=0,summary_failures=0,needs_draft=1,draft_failures=0
                     WHERE id=?1 AND updated_at=?2 AND record_count=?3 AND needs_summary=1 AND ended=1 AND raw_evicted=0",
                     params![row.id, row.updated_at, row.record_count],
                )?;
                if changed == 0 {
                    return Ok(SummaryOutcome::Stale);
                }
                let searchable = format!("{}\n{}\n{}\n{}", summary.title, summary.did, summary.problems, summary.key_commands);
                store::save_summary(tx, &summary, &searchable)?;
                Ok(SummaryOutcome::Saved)
            }),
            Err(Error::BudgetExhausted) => Ok(SummaryOutcome::Stop("budget_exhausted")),
            Err(Error::Unavailable(_)) => Ok(SummaryOutcome::Stop("unavailable")),
            Err(Error::Core(error)) if matches!(error.code, ErrorCode::Unavailable | ErrorCode::Timeout | ErrorCode::Cancelled | ErrorCode::Unauthorized) => {
                Ok(SummaryOutcome::Stop(match error.code {
                    ErrorCode::Cancelled => "cancelled",
                    ErrorCode::Unauthorized => "config_error",
                    _ => "unavailable",
                }))
            }
            Err(_) => engine.db.transaction(|tx| {
                let changed = tx.execute(
                    "UPDATE sessions SET summary_failures=summary_failures+1 WHERE id=?1 AND updated_at=?2",
                    params![row.id, row.updated_at],
                )?;
                if changed > 0 && row.summary_failures >= 2 && store::summary(tx, &row.id)?.is_none() {
                    let title = row.title.or(row.first_user).unwrap_or(row.agent_session_id);
                    let summary = store::SummaryRow {
                        session_id: row.id,
                        title: title.clone(),
                        did: "[]".into(),
                        outcome: "unknown".into(),
                        problems: json!(["The model repeatedly failed to summarize this session. The original record is available."]).to_string(),
                        key_commands: "[]".into(),
                        created_at: now_ms(),
                    };
                    store::save_summary(tx, &summary, &title)?;
                }
                Ok(SummaryOutcome::Failed)
            }),
        }
    }

    async fn discover_skills(&self, input: &Value) -> Result<Value> {
        let days = integer(input, "days", 28, 1, 90)? as i64;
        let top = integer(input, "top", 3, 1, 10)?;
        let candidates = self
            .with_engine(move |engine| {
                let rules = engine.rules()?;
                let filter = SessionFilter {
                    from: Some(now_ms() - days * DAY_MS),
                    to: Some(now_ms()),
                    limit: Some(300),
                    ..SessionFilter::default()
                };
                let mut sessions = Vec::new();
                for row in store::list_sessions(engine.db.connection(), &filter)? {
                    if rules.ignored_bot(
                        row.title
                            .as_deref()
                            .or(row.first_user.as_deref())
                            .unwrap_or(""),
                        row.cwd.as_deref(),
                        row.project.as_deref(),
                    ) {
                        continue;
                    }
                    let records = engine.excerpt(&row, None, 200_000)?.0;
                    let mut templates: Vec<_> = records
                        .iter()
                        .filter_map(|record| record.command.as_deref())
                        .take(400)
                        .map(knowledge::template_command)
                        .collect();
                    if templates.is_empty()
                        && let Some(summary) = store::summary(engine.db.connection(), &row.id)?
                    {
                        templates = store::parse_list(&summary.key_commands)
                            .iter()
                            .take(400)
                            .map(|command| knowledge::template_command(command))
                            .collect();
                    }
                    templates.retain(|command| !command.is_empty());
                    templates.dedup();
                    if templates.len() >= 3 {
                        sessions.push(SessionCommands {
                            id: row.id,
                            day: date_label(row.started_at.unwrap_or(row.last_activity)),
                            templates,
                        });
                    }
                }
                Ok(repeated_sequences(&sessions))
            })
            .await?;
        let total = candidates.len();
        let mut added = 0usize;
        let mut calls = 0usize;
        for candidate in candidates {
            if added >= top || calls >= 10 {
                break;
            }
            let signature = candidate.signature.clone();
            let duplicate = self
                .with_engine(move |engine| {
                    let pending = engine.queue.list()?;
                    if pending.len() >= 500 {
                        return Ok(None);
                    }
                    Ok(Some(
                        pending
                            .iter()
                            .any(|item| item.signature.as_deref() == Some(&signature))
                            || engine.queue.dismissed_signature(&signature)?
                            || engine
                                .repo
                                .list()?
                                .iter()
                                .any(|entry| entry.signature.as_deref() == Some(&signature)),
                    ))
                })
                .await?;
            match duplicate {
                None => break,
                Some(true) => continue,
                Some(false) => {}
            }
            let model = self.inner.model.as_ref().ok_or_else(no_model)?;
            let evidence = format!(
                "Repeated in {} sessions. Commands:\n{}",
                candidate.sessions.len(),
                candidate.steps.join("\n")
            );
            calls += 1;
            let answer = model
                .complete(knowledge::proposal_request(EntryKind::Skill, &evidence))
                .await?;
            let mut draft = PendingItem {
                kind: EntryKind::Skill,
                sources: candidate.sessions,
                signature: Some(candidate.signature),
                origin: "skills.discover".into(),
                ..PendingItem::default()
            };
            if knowledge::apply_model_proposal(&answer, &mut draft)?
                && matches!(self.add_pending(draft).await?, ProposeResult::Added { .. })
            {
                added += 1;
            }
        }
        Ok(json!({"candidates":total,"added":added}))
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
            result: None,
            error_code: None,
        };
        jobs.states.push(job.clone());
        let instance = self.clone();
        let mut task = job.clone();
        let handle = tokio::spawn(async move {
            instance.post("job.state", json!(task)).await;
            match instance.run_job(&task.kind, &input).await {
                Ok(result) => task.result = Some(result),
                Err(error) => {
                    task.error_code = Some(panel_error(&error));
                    tracing::debug!(kind = task.kind, "Knowledge job failed");
                }
            }
            task.running = false;
            task.finished_at = Some(now_ms());
            if let Ok(mut jobs) = lock(&instance.inner.jobs) {
                if let Some(current) = jobs.states.iter_mut().find(|job| job.job_id == task.job_id)
                {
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

    async fn run_job(&self, kind: &str, args: &Value) -> Result<Value> {
        match kind {
            "collect.now" => self.collect(selected_hosts(args)).await,
            "summaries.backfill" => {
                let _collection = self.inner.collecting.lock().await;
                let result = self
                    .summarize_backlog(
                        time(args, "sinceMs")?.unwrap_or_else(|| now_ms() - 7 * DAY_MS),
                        integer(args, "max", 100, 1, 1000)?,
                        args["resetFailures"] == true,
                    )
                    .await?;
                if self.inner.model.is_some() {
                    self.draft_backlog().await?;
                }
                Ok(result)
            }
            "skills.discover" => self.discover_skills(args).await,
            "pending.approveBatch" | "pending.rejectBatch" => {
                let approve = kind == "pending.approveBatch";
                let items = review_items(approve, args)?;
                let result = self
                    .storage_task(move |module| module.batch_review(approve, items))
                    .await?;
                self.review_changed(false).await;
                Ok(result)
            }
            "report.generate" => {
                let (from, to) = report_range(args, self.inner.report_utc_offset)?;
                let (report, outcome) = self.generate_report(from, to).await?;
                Ok(
                    json!({"id":report.entry.id,"path":report.entry.path,"sessionCount":report.session_count,
                    "pendingSummaryCount":report.pending_summary_count,"pushed":outcome.pushed,"pushError":outcome.push_error}),
                )
            }
            "repo.retryPush" => {
                let outcome = self.storage_task(Self::push_approved).await?;
                Ok(json!({"pushed":outcome.pushed,"pushError":outcome.push_error}))
            }
            _ => Err(Error::NotFound("Unknown Knowledge Base job".into())),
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
            json!({"succeeded":succeeded,"failed":failed,"pushed":outcome.pushed,"pushError":outcome.push_error}),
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
                    None => json!({"status":"skipped","message":"No reusable draft was generated"}),
                })
            }
            _ => {
                let method = name.to_owned();
                let input = input.clone();
                let result = self
                    .storage_task(move |module| module.panel_storage(&method, &input))
                    .await?;
                match name {
                    "pending.approve" | "pending.reject" | "pending.update" => {
                        self.review_changed(false).await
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
                    let mut engine = lock(&self.inner.engine)?;
                    let Engine {
                        queue, redactor, ..
                    } = &mut *engine;
                    queue.update(
                        required(input, "id", 64)?,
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
                        store::set_meta(tx, "knowledge.draftRules", &serde_json::to_string(&rules)?)
                    })?;
                    engine.draft_stats()?
                };
                Ok(json!({"rules":rules,"stats":stats}))
            }
            _ => self.panel_read(name, input),
        }
    }

    fn panel_read(&self, name: &str, input: &Value) -> Result<Value> {
        let mut engine = lock(&self.inner.engine)?;
        match name {
            "overview" => {
                let count = engine.repo.list()?.len();
                let pending = engine.queue.list()?.len();
                let remote = !engine.knowledge_remote.trim().is_empty();
                let push = push_status(&engine)?;
                let tab = take_open_tab(&mut engine)?;
                Ok(
                    json!({"pendingCount":pending,"entryCount":count,"remoteSet":remote,"lastPushError":if remote {push["pushError"].clone()} else {Value::Null},
                    "lastPushAt":push["lastPushAt"],"openTab":tab}),
                )
            }
            "feed" => {
                let limit = integer(input, "limit", 40, 1, 100)?;
                let mut items=engine.summaries(&SessionFilter{limit:Some(limit),..SessionFilter::default()},&DocumentFilter::default())?
                    .into_iter().map(|summary|json!({"type":"session","at":summary["endedAt"],"id":summary["id"],"title":summary["title"],
                        "hostId":self.host_label(text(&summary,"hostId")),"project":summary["project"],"outcome":summary["outcome"]})).collect::<Vec<_>>();
                items.extend(engine.repo.list()?.iter().take(limit).map(|entry|json!({"type":entry.kind,"at":entry.updated,"id":entry.id,"title":entry.title,"tags":entry.tags,"created":entry.created})));
                items.sort_by_key(|item| std::cmp::Reverse(item["at"].as_i64()));
                items.truncate(limit);
                Ok(json!({"items":items}))
            }
            "sessions.list" => {
                let host = optional(input, "hostId", 200)?.map(|host| {
                    self.inner
                        .hosts
                        .iter()
                        .find(|row| row.label == host)
                        .map_or(host, |row| &row.id)
                        .into()
                });
                let filter = SessionFilter {
                    from: time(input, "from")?,
                    to: time(input, "to")?,
                    host_id: host,
                    project: optional(input, "project", 500)?.map(str::to_owned),
                    limit: Some(integer(input, "limit", 200, 1, 500)?),
                    ..SessionFilter::default()
                };
                let sessions = engine
                    .summaries(&filter, &DocumentFilter::default())?
                    .into_iter()
                    .map(|mut row| {
                        row["hostId"] = json!(self.host_label(text(&row, "hostId")));
                        row["title"] = json!(prefix(text(&row, "title"), 300));
                        row["documents"] = json!([]);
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
                summary["hostId"] = json!(self.host_label(&session.host_id));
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
                let body = clip_json(&entry.body, 640 * 1024)?;
                let mut value = serde_json::to_value(&entry)?;
                value["body"] = json!(body);
                value["bodyTruncated"] = json!(body != entry.body);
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
                let sources = self.pending_sources(&engine, &item.sources)?;
                for source in &mut item.sources {
                    if store::session(engine.db.connection(), source, None, None)?.is_none() {
                        *source = engine.redactor.redact(source);
                    }
                }
                knowledge::sanitize(&mut item, &engine.redactor);
                let target = if let Some(id) = &item.target_id {
                    engine.repo.get(id)?.map(|entry|json!({"id":entry.id,"title":entry.title,"body":prefix(&entry.body,25_000)}))
                } else {
                    None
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
                        doc["hostId"] = json!(self.host_label(host));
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
                    engine.knowledge_search(query, None, None, 50, false)?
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

    fn pending_sources(&self, engine: &Engine, ids: &[String]) -> Result<Vec<Value>> {
        let mut sources = Vec::new();
        for id in ids.iter().take(5) {
            let row = store::session(engine.db.connection(), id, None, None)?;
            if let Some(row) = row {
                let mut summary = store::session_summary(
                    engine.db.connection(),
                    &engine.root,
                    &row,
                    &DocumentFilter {
                        limit: Some(10),
                        ..DocumentFilter::default()
                    },
                )?;
                summary["hostId"] = json!(self.host_label(&row.host_id));
                let (records, truncated) = engine.excerpt(&row, None, 120_000).unwrap_or_default();
                let runs = command_runs(&records);
                let evidence=fail_then_succeed(&runs).into_iter().take(3).map(|(failed,success)|json!({
                    "failedCommand":prefix(failed.command,260),"failedOutput":prefix(failed.output,700),"succeededCommand":prefix(success.command,260)
                })).collect::<Vec<_>>();
                let mut payload = json!({"id":id,"summary":summary,"evidence":evidence,"records":[],"truncated":truncated});
                let mut kept = Vec::new();
                let mut bytes = 0;
                for record in &records {
                    bytes += serde_json::to_vec(record)?.len();
                    if bytes > 12_000 {
                        payload["truncated"] = json!(true);
                        break;
                    }
                    kept.push(record);
                }
                payload["records"] = json!(kept);
                sources.push(payload);
            } else {
                let id = engine.redactor.redact(id);
                sources.push(
                    json!({"id":id,"missing":true,"redactedLegacy":id.starts_with("[已脱敏:")}),
                );
            }
        }
        Ok(sources)
    }

    fn host_label<'a>(&'a self, id: &'a str) -> &'a str {
        self.inner
            .hosts
            .iter()
            .find(|host| host.id == id && !host.label.is_empty())
            .map_or(id, |host| &host.label)
    }

    fn dashboard_storage(&self, section: Option<&str>) -> Result<Value> {
        let only = |name| section.is_none_or(|section| section == name);
        let mut dashboard = json!({"assets":{}});
        {
            let mut engine = lock(&self.inner.engine)?;
            if only("knowledge") {
                let entries = engine.repo.list()?;
                for kind in [EntryKind::Experience, EntryKind::Skill, EntryKind::Report] {
                    dashboard["assets"][kind.as_str()] =
                        json!(entries.iter().filter(|entry| entry.kind == kind).count());
                }
            }
            let raw = engine.raw_status()?;
            if only("stats") {
                dashboard["assets"]["sessions"] = raw["sessionCount"].clone();
                dashboard["assets"]["documents"] = raw["documentCount"].clone();
                dashboard["assets"]["pending"] = json!(engine.queue.list()?.len());
                let push = push_status(&engine)?;
                dashboard["push"] = json!({"value":{"remoteSet":!engine.knowledge_remote.trim().is_empty(),"lastPushAt":push["lastPushAt"],"errorCode":push["pushError"]}});
                dashboard["openTab"] = json!(take_open_tab(&mut engine)?);
                dashboard["jobs"] = json!(
                    lock(&self.inner.jobs)?
                        .states
                        .iter()
                        .filter(|job| job.running)
                        .collect::<Vec<_>>()
                );
            }
            if only("collection") {
                let offline_ids: HashSet<_> = raw["lastCollect"]["hostResults"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|host| host["status"] == "unreachable")
                    .filter_map(|host| host["hostId"].as_str())
                    .collect();
                let host_info = |host: &CollectionHost| json!({"hostId":host.id,"name":self.host_label(&host.id)});
                let selected = self.inner.hosts.iter().map(host_info).collect::<Vec<_>>();
                let online = self
                    .inner
                    .hosts
                    .iter()
                    .filter(|host| !offline_ids.contains(host.id.as_str()))
                    .map(host_info)
                    .collect::<Vec<_>>();
                let offline = self
                    .inner
                    .hosts
                    .iter()
                    .filter(|host| offline_ids.contains(host.id.as_str()))
                    .map(host_info)
                    .collect::<Vec<_>>();
                let mut last = raw["lastCollect"].clone();
                if let Some(object) = last.as_object_mut() {
                    object.remove("errors");
                }
                if let Some(hosts) = last.get_mut("hostResults").and_then(Value::as_array_mut) {
                    for host in hosts {
                        if let Some(host) = host.as_object_mut() {
                            host.remove("error");
                        }
                    }
                }
                dashboard["collection"] = json!({"value":{"selected":selected,"online":online,"offline":offline,"invalid":[],"lastCollect":last}});
            }
            if only("model") {
                dashboard["model"] = json!({"backlog":raw["needingSummaryCount"],"recentBacklog":raw["needingSummaryRecent7dCount"],
                "unrecoverable":raw["unrecoverableSummaryCount"]});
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
            dashboard["model"]["value"] = if let Some(model) = &self.inner.model {
                model.status().await?
            } else {
                json!({"ready":false,"mode":"none","reasonCode":"missing_model","provider":"","model":""})
            };
        }
        if only("mcp") {
            dashboard["mcp"] = json!({"errorCode":"mcp_unavailable"});
        }
        Ok(dashboard)
    }

    pub async fn invoke_command(&self, name: &str, input: &Value) -> Result<Value> {
        match name {
            "collect.now" => self.collect(selected_hosts(input)).await,
            "review.open" => {
                self.with_engine(|engine| {
                    store::set_meta(engine.db.connection(), "knowledge.openTab", "pending")
                })
                .await?;
                Ok(json!({"panel":"wiki","tab":"pending"}))
            }
            "report.generate" | "skills.discover" => self.run_job(name, input).await,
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
        match method {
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
                    error: Some(CoreError::new(error_code(&error), message)),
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
        for (_, task) in handles {
            let _ = task.await;
        }
        let _collection = self.inner.collecting.lock().await;
        self.with_engine(|engine| {
            engine
                .db
                .connection()
                .execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")?;
            Ok(())
        })
        .await
        .map_err(to_core)?;
        Ok(())
    }
}

fn text<'a>(input: &'a Value, key: &str) -> &'a str {
    input[key].as_str().unwrap_or("")
}
fn no_model() -> Error {
    Error::Unavailable("No Knowledge Base model service is configured".into())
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
    if !edits.is_object() {
        return Err(Error::Invalid("Invalid pending edits".into()));
    }
    for (key, max) in [
        ("title", 200),
        ("body", 100_000),
        ("name", 80),
        ("project", 500),
    ] {
        optional(edits, key, max)?;
    }
    Ok(Some(serde_json::from_value(edits.clone())?))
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
    if let Some(from) = mcp::report_time(input, "from", offset)? {
        return Ok((from, mcp::report_time(input, "to", offset)?.unwrap_or(now)));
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
        let push = json!({"pushError":outcome.push_error,"lastPushAt":now_ms()});
        store::set_meta(
            engine.db.connection(),
            "knowledge.pushStatus",
            &push.to_string(),
        )?;
    }
    Ok(())
}

fn push_status(engine: &Engine) -> Result<Value> {
    Ok(
        store::get_meta(engine.db.connection(), "knowledge.pushStatus")?
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default(),
    )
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
    if matches!(error, Error::BudgetExhausted) {
        return "budget_exhausted";
    }
    match error_code(error) {
        ErrorCode::InvalidArgument => "invalid_params",
        ErrorCode::NotFound => "not_found",
        ErrorCode::Conflict => "conflict",
        ErrorCode::Unavailable => "unavailable",
        ErrorCode::Timeout => "timeout",
        ErrorCode::Cancelled => "cancelled",
        _ => "action_failed",
    }
}

fn error_code(error: &Error) -> ErrorCode {
    match error {
        Error::Io(_) => ErrorCode::IoError,
        Error::Database(_) => ErrorCode::DatabaseError,
        Error::Invalid(_) | Error::Json(_) => ErrorCode::InvalidArgument,
        Error::NotFound(_) => ErrorCode::NotFound,
        Error::Conflict(_) => ErrorCode::Conflict,
        Error::Unavailable(_) | Error::BudgetExhausted => ErrorCode::Unavailable,
        Error::Core(error) => error.code.clone(),
    }
}

fn to_core(error: Error) -> CoreError {
    CoreError::new(error_code(&error), error.to_string())
}
