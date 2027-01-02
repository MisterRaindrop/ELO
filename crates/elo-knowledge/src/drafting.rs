//! Turns finished sessions into summaries, and summaries into drafts for review.

use std::collections::HashMap;

use elo_protocol::error::ErrorCode;
use rusqlite::params;
use serde_json::{Value, json};

use crate::{
    Error, Result, coded,
    engine::{Engine, lock},
    files,
    knowledge::{
        self, CommandRun, DAY_MS, Entry, EntryKind, ModelRequest, PendingItem, ProposeResult,
        SessionCommands, command_runs, fail_then_succeed, repeated_sequences,
    },
    module::{KnowledgeModule, text},
    now_ms, re,
    store::{self, DocumentFilter, SessionFilter, SessionRow},
};

const QUEUE_LIMIT: usize = 500;
const DRAFT_BATCH: usize = 20;
const LESSON_READ_CHARS: usize = 120_000;
const SKILL_READ_CHARS: usize = 200_000;
const SUMMARY_ATTEMPTS: u32 = 3;
const SUMMARY_FALLBACK: &str =
    "The model repeatedly failed to summarize this session. The original record is available.";

/// Whether the drafting task runs, and whether it was asked to look at the queue again.
#[derive(Default)]
pub(crate) struct DraftQueue {
    running: bool,
    wanted: bool,
}

enum Lesson {
    Proposed(ProposeResult),
    /// Nothing worth drafting. The session is done.
    Skipped,
    /// The model's answer held no usable draft, so the session may be tried again.
    Invalid,
    /// Automatic drafting was turned off. The session keeps its place.
    Deferred,
}

enum Prepared {
    Done(Lesson),
    Ask {
        request: ModelRequest,
        context: Box<LessonContext>,
    },
}

struct LessonContext {
    session: String,
    host: String,
    session_project: Option<String>,
    candidates: Vec<Entry>,
    item: PendingItem,
    forced: bool,
}

pub(crate) struct Summaries {
    pub report: Value,
    pub errors: Vec<String>,
    /// Sessions that have a new summary.
    pub changed: Vec<String>,
}

enum SummaryInput {
    Ask(ModelRequest),
    /// The session holds no conversation to summarize.
    Empty,
    Stale,
}

enum SummaryOutcome {
    Saved,
    Stale,
    Failed,
    Stop(&'static str),
}

/// Why no further model call is worth making now. `None` blames the one session being handled.
pub(crate) fn stop_reason(error: &Error) -> Option<&'static str> {
    let message = error.to_string();
    let code = match error {
        Error::BudgetExhausted => "budget_exhausted",
        Error::Coded { code, .. } => code,
        Error::Core(error) => match error.code {
            ErrorCode::Cancelled => "cancelled",
            ErrorCode::Unauthorized => "config_error",
            _ => "",
        },
        _ => "",
    };
    if code == "cancelled" {
        return Some("cancelled");
    }
    if code == "budget_exhausted"
        || re!(r"(?i)\b402\b|余额不足|insufficient[ _-]balance|\bbudget[\s_]+(?:exhausted|exceeded|depleted)\b|预算.{0,12}(?:耗尽|用完|不足|上限)|(?:耗尽|用完).{0,12}预算|达到.{0,12}每日预算").is_match(&message)
    {
        return Some("budget_exhausted");
    }
    if code == "rate_limited"
        || re!(r"(?i)\b429\b|rate[\s_-]*limit|too many requests|限流|请求太频繁").is_match(&message)
    {
        return Some("rate_limited");
    }
    if code == "config_error"
        || re!(r"(?i)还没有设置|读不到插件用的模型设置|检查钥匙串|(?:模型名|基础地址)无效|拒绝了密钥|检查模型名|未登录|本机 CLI 不可用|缺少.{0,12}(?:模型|密钥|API\s*Key)|(?:missing|invalid|no)\s+(?:(?:an? |the )?api[ _-]?key|model|base url)|(?:model|api[ _-]?key)\s+(?:is )?not configured|not logged in|\b(?:401|403)\b").is_match(&message)
    {
        return Some("config_error");
    }
    None
}

fn temporary(error: &Error) -> bool {
    match error {
        Error::Unavailable(_) => true,
        Error::Core(error) => {
            matches!(error.code, ErrorCode::Unavailable | ErrorCode::Timeout)
        }
        _ => false,
    }
}

impl KnowledgeModule {
    pub(crate) async fn draft_session(
        &self,
        id: &str,
        item: PendingItem,
        force: bool,
    ) -> Result<Option<ProposeResult>> {
        if item.kind == EntryKind::Skill {
            return self.draft_skill_from(id, item).await;
        }
        Ok(match self.draft_lesson(id, item, force).await? {
            Lesson::Proposed(result) => Some(result),
            Lesson::Skipped | Lesson::Invalid | Lesson::Deferred => None,
        })
    }

    async fn draft_lesson(&self, id: &str, item: PendingItem, force: bool) -> Result<Lesson> {
        let id = id.to_owned();
        let prepared = self
            .with_engine(move |engine| prepare_lesson(engine, &id, item, force))
            .await?;
        let (request, context) = match prepared {
            Prepared::Done(lesson) => return Ok(lesson),
            Prepared::Ask { request, context } => (request, context),
        };
        let answer = self.complete(request).await?;
        let session = context.session.clone();
        let item = match self
            .with_engine(move |engine| finish_lesson(engine, &answer, *context))
            .await?
        {
            Ok(item) => item,
            Err(lesson) => return Ok(lesson),
        };
        let result = self.add_pending(item).await?;
        let duplicate = matches!(result, ProposeResult::Duplicate { .. });
        self.with_engine(move |engine| {
            if duplicate {
                engine.record_draft_stat("mergedDuplicates")?;
            }
            engine.remember_drafted(&session)
        })
        .await?;
        Ok(Lesson::Proposed(result))
    }

    async fn draft_skill_from(
        &self,
        id: &str,
        mut item: PendingItem,
    ) -> Result<Option<ProposeResult>> {
        let id = id.to_owned();
        let offset = self.live().report_utc_offset;
        let (request, item) = self
            .with_engine(move |engine| {
                let row = require_session(engine, &id)?;
                let summary = summary_of(engine, &row)?;
                let templates = knowledge::session_templates(
                    commands_of(engine, &row)?.iter().map(String::as_str),
                );
                if templates.is_empty() {
                    return Err(Error::Invalid(
                        "This session contains no executed commands".into(),
                    ));
                }
                let target = target_of(engine, &item)?;
                let did = knowledge::string_list(&summary["did"]);
                let mut context = format!(
                    "Session: {} ({}, host {}).",
                    text(&summary, "title"),
                    knowledge::local_date(summary["startedAt"].as_i64().unwrap_or(0), offset),
                    row.host_id
                );
                if !did.is_empty() {
                    context.push_str(&format!(" Work done: {}", did.join("; ")));
                }
                if let Some(target) = &target {
                    context.push_str(&format!(
                        "\nMerge the steps from this session into the existing skill and return the complete revised version.\nid: {}\n{}",
                        target.id,
                        crate::prefix(&target.body, 8000)
                    ));
                }
                if item.project.is_none() {
                    item.project = target
                        .and_then(|target| target.project)
                        .or_else(|| summary["project"].as_str().map(str::to_owned));
                }
                if item.sources.iter().all(|source| *source != id) {
                    item.sources.insert(0, id);
                }
                let steps = &templates[..templates.len().min(60)];
                Ok((knowledge::skill_request(steps, &context), item))
            })
            .await?;
        self.propose_skill(request, item).await
    }

    async fn propose_skill(
        &self,
        request: ModelRequest,
        mut item: PendingItem,
    ) -> Result<Option<ProposeResult>> {
        let answer = self.complete(request).await?;
        let keywords = item.keywords.take();
        match knowledge::apply_model_proposal(&answer, &mut item) {
            Ok(Some(_)) => {}
            Ok(None) => return Ok(None),
            Err(error) => {
                tracing::warn!(%error, "Skipped an invalid skill draft");
                return Ok(None);
            }
        }
        if keywords.is_some() {
            item.keywords = keywords;
        }
        self.add_pending(item).await.map(Some)
    }

    pub(crate) async fn discover_skills(&self, days: i64, top: usize) -> Result<Value> {
        let offset = self.live().report_utc_offset;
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
                    let summary = summary_of(engine, &row)?;
                    if rules.ignored_bot(
                        text(&summary, "title"),
                        row.cwd.as_deref(),
                        row.project.as_deref(),
                    ) {
                        continue;
                    }
                    let commands = match commands_of(engine, &row) {
                        Ok(commands) => commands,
                        Err(error) => {
                            tracing::warn!(%error, "Failed to read a session for workflow discovery");
                            continue;
                        }
                    };
                    let templates =
                        knowledge::session_templates(commands.iter().map(String::as_str));
                    if templates.len() >= 3 {
                        sessions.push(SessionCommands {
                            day: knowledge::local_date(
                                row.started_at.unwrap_or(row.last_activity),
                                offset,
                            ),
                            id: row.id,
                            templates,
                        });
                    }
                }
                Ok(repeated_sequences(&sessions))
            })
            .await?;
        let total = candidates.len();
        let (mut added, mut proposed) = (0, 0);
        for candidate in candidates {
            if added >= top || proposed >= 10 {
                break;
            }
            let signature = candidate.signature.clone();
            // A rejected, waiting or published workflow is not worth a model call.
            let known = self
                .with_engine(move |engine| {
                    let pending = engine.queue.list()?;
                    queue_has_room(pending.len())?;
                    let same = |other: &Option<String>| other.as_deref() == Some(&*signature);
                    Ok(pending.iter().any(|item| same(&item.signature))
                        || engine.queue.dismissed_signature(&signature)?
                        || engine
                            .repo
                            .list()?
                            .iter()
                            .any(|entry| entry.kind == EntryKind::Skill && same(&entry.signature)))
                })
                .await?;
            if known {
                continue;
            }
            let context = format!(
                "This workflow appeared in {} sessions across {} days ({}).",
                candidate.sessions.len(),
                candidate.days.len(),
                candidate.days.join(", ")
            );
            let request = knowledge::skill_request(&candidate.steps, &context);
            let draft = PendingItem {
                kind: EntryKind::Skill,
                sources: candidate.sessions,
                signature: Some(candidate.signature),
                origin: "skills.discover".into(),
                ..PendingItem::default()
            };
            if let Some(result) = self.propose_skill(request, draft).await? {
                proposed += 1;
                if matches!(result, ProposeResult::Added { .. }) {
                    added += 1;
                }
            }
        }
        if added > 0 {
            self.notify(
                "Knowledge Base: Reusable workflows found",
                &format!("{added} drafts to review"),
            )
            .await;
        }
        Ok(json!({"candidates": total, "added": added}))
    }

    /// Drafts lessons from the sessions waiting for it, one task at a time. A call during a run
    /// makes that run look at the queue again, so a session that ends meanwhile is not missed.
    pub(crate) fn schedule_drafts(&self) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        if self.is_closed() || self.model().is_none() {
            return;
        }
        let Ok(mut queue) = lock(&self.inner.drafts) else {
            return;
        };
        queue.wanted = true;
        if queue.running {
            return;
        }
        queue.running = true;
        drop(queue);
        let module = self.clone();
        let task = runtime.spawn(async move { module.drain_drafts().await });
        if let Ok(mut drafting) = lock(&self.inner.drafting) {
            *drafting = Some(task);
        }
    }

    async fn drain_drafts(&self) {
        let (mut added, mut changed, mut last_title) = (0, false, String::new());
        loop {
            {
                let Ok(mut queue) = lock(&self.inner.drafts) else {
                    return;
                };
                if !queue.wanted || self.is_closed() {
                    queue.running = false;
                    break;
                }
                queue.wanted = false;
            }
            match self
                .draft_batch(&mut added, &mut changed, &mut last_title)
                .await
            {
                Ok(true) => {
                    if let Ok(mut queue) = lock(&self.inner.drafts) {
                        queue.wanted = true;
                    }
                }
                Ok(false) => {}
                // The session stays queued for the next collection, backfill or review.
                Err(error) => tracing::warn!(%error, "Failed to draft a lesson"),
            }
        }
        if added > 0 {
            let body = if added == 1 {
                last_title
            } else {
                format!("{added} lessons to review")
            };
            self.notify("Knowledge Base: New lessons to review", &body)
                .await;
        }
        if changed {
            self.post("status.changed", Value::Null).await;
        }
        self.save_to_app().await;
    }

    /// Returns whether more sessions may be waiting.
    async fn draft_batch(
        &self,
        added: &mut usize,
        changed: &mut bool,
        last_title: &mut String,
    ) -> Result<bool> {
        let waiting = self
            .with_engine(|engine| {
                if !engine.rules()?.auto_draft_enabled {
                    return Ok(Vec::new());
                }
                store::queued_sessions(engine.db.connection(), i64::MIN, DRAFT_BATCH, true)
            })
            .await?;
        let full = waiting.len() == DRAFT_BATCH;
        for row in waiting {
            if self.is_closed() {
                return Ok(false);
            }
            let draft = PendingItem {
                origin: "session-end".into(),
                ..PendingItem::default()
            };
            let handled = match self.draft_lesson(&row.id, draft, false).await {
                Ok(Lesson::Deferred) => return Ok(false),
                Ok(Lesson::Invalid) => false,
                Ok(Lesson::Skipped) => true,
                Ok(Lesson::Proposed(result)) => {
                    match result {
                        ProposeResult::Added { item } => {
                            *added += 1;
                            *changed = true;
                            *last_title = item.title;
                        }
                        ProposeResult::Duplicate { .. } => *changed = true,
                        ProposeResult::Dismissed { .. } | ProposeResult::Exists { .. } => {}
                    }
                    true
                }
                Err(error) => {
                    tracing::warn!(%error, "Failed to draft a lesson from a session");
                    // A full queue, missing model or outage says nothing about this session.
                    if stop_reason(&error).is_some()
                        || temporary(&error)
                        || matches!(
                            error,
                            Error::Coded {
                                code: "queue_full",
                                ..
                            }
                        )
                    {
                        return Ok(false);
                    }
                    false
                }
            };
            self.with_engine(move |engine| {
                let sql = if handled {
                    "UPDATE sessions SET needs_draft=0,draft_failures=0 WHERE id=?1"
                } else {
                    "UPDATE sessions SET draft_failures=draft_failures+1,
                     needs_draft=CASE WHEN draft_failures+1>=3 THEN 0 ELSE needs_draft END WHERE id=?1"
                };
                engine.db.connection().execute(sql, [&row.id])?;
                Ok(())
            })
            .await?;
        }
        Ok(full)
    }

    pub(crate) async fn summarize_backlog(
        &self,
        since: i64,
        max: Option<usize>,
        reset: bool,
    ) -> Result<Summaries> {
        let queued = self
            .with_engine(move |engine| {
                let db = engine.db.connection();
                if reset {
                    db.execute(
                        "UPDATE sessions SET needs_summary=1,summary_failures=0 WHERE ended=1 AND raw_evicted=0
                         AND summary_failures>0 AND COALESCE(ended_at,last_activity)>=?1",
                        [since],
                    )?;
                }
                let max = max.unwrap_or(i32::MAX as usize);
                store::queued_sessions(db, since, max, false)
            })
            .await?;
        let (mut attempted, mut succeeded, mut failed, mut skipped) = (0, 0, 0, 0);
        let mut stop = "completed";
        let (mut errors, mut changed) = (Vec::new(), Vec::new());
        let mut model_failures = 0;
        for row in queued {
            if self.is_closed() {
                stop = "cancelled";
                break;
            }
            attempted += 1;
            let snapshot = row.clone();
            let input = self
                .with_engine(move |engine| prepare_summary(engine, &snapshot))
                .await?;
            let answer = match input {
                SummaryInput::Stale => {
                    skipped += 1;
                    continue;
                }
                SummaryInput::Empty => None,
                SummaryInput::Ask(request) => Some(self.complete(request).await),
            };
            let id = row.id.clone();
            let refused = matches!(answer, Some(Err(_)));
            if let Some(Err(error)) = &answer {
                let error = format!("Could not save the summary for session {id}: {error}");
                errors.push(self.redact_error(error).await?);
            }
            let give_up = refused && {
                model_failures += 1;
                succeeded == 0 && model_failures >= 2
            };
            let outcome = self
                .with_engine(move |engine| save_summary(engine, row, answer, give_up))
                .await?;
            match outcome {
                SummaryOutcome::Saved => {
                    changed.push(id);
                    succeeded += 1;
                    model_failures = 0;
                }
                SummaryOutcome::Stale => skipped += 1,
                SummaryOutcome::Failed => {
                    failed += 1;
                    if !refused {
                        errors.push(format!(
                            "Could not save the summary for session {id}: The model did not return a usable summary"
                        ));
                    }
                }
                SummaryOutcome::Stop(reason) => {
                    stop = reason;
                    if reason == "unavailable" {
                        failed += 1;
                    }
                    break;
                }
            }
        }
        Ok(Summaries {
            report: json!({"attempted":attempted,"succeeded":succeeded,"failed":failed,"skipped":skipped,
                "errorCount":errors.len(),"stoppedReason":stop}),
            errors,
            changed,
        })
    }
}

fn queue_has_room(pending: usize) -> Result<()> {
    if pending >= QUEUE_LIMIT {
        return Err(coded(
            "queue_full",
            "The review queue is full. Review some drafts before submitting more.",
        ));
    }
    Ok(())
}

fn require_session(engine: &Engine, id: &str) -> Result<SessionRow> {
    store::session(engine.db.connection(), id, None, None)?
        .ok_or_else(|| Error::NotFound(format!("Session not found: {id}")))
}

fn summary_of(engine: &Engine, row: &SessionRow) -> Result<Value> {
    store::session_summary(
        engine.db.connection(),
        &engine.root,
        row,
        &DocumentFilter::default(),
    )
}

fn target_of(engine: &mut Engine, item: &PendingItem) -> Result<Option<Entry>> {
    match item.target_id.as_deref() {
        Some(id) => engine.repo.get(id),
        None => Ok(None),
    }
}

/// The commands a session ran, or those its summary kept once the record is gone.
fn commands_of(engine: &Engine, row: &SessionRow) -> Result<Vec<String>> {
    let commands: Vec<_> = engine
        .excerpt(row, None, SKILL_READ_CHARS)?
        .0
        .into_iter()
        .filter(|record| record.role == "tool_call")
        .filter_map(|record| record.command)
        .filter(|command| !command.is_empty())
        .collect();
    if !commands.is_empty() {
        return Ok(commands);
    }
    Ok(store::summary(engine.db.connection(), &row.id)?
        .map(|summary| store::parse_list(&summary.key_commands))
        .unwrap_or_default())
}

fn prepare_lesson(
    engine: &mut Engine,
    id: &str,
    mut item: PendingItem,
    forced: bool,
) -> Result<Prepared> {
    let skip = |engine: &mut Engine, stat: &str| {
        engine.remember_drafted(id)?;
        engine.record_draft_stat(stat)?;
        Ok(Prepared::Done(Lesson::Skipped))
    };
    let row = require_session(engine, id)?;
    let rules = engine.rules()?;
    let summary = summary_of(engine, &row)?;
    if !forced {
        if !rules.auto_draft_enabled {
            return Ok(Prepared::Done(Lesson::Deferred));
        }
        if !row.ended
            || summary["outcome"] != "success"
            || row.raw_evicted
            || engine.was_drafted(id)?
        {
            return Ok(Prepared::Done(Lesson::Skipped));
        }
        if rules.ignored_bot(
            text(&summary, "title"),
            row.cwd.as_deref(),
            row.project.as_deref(),
        ) {
            return skip(engine, "skippedBots");
        }
    }
    let records = engine.excerpt(&row, None, LESSON_READ_CHARS)?.0;
    let runs = command_runs(&records);
    let mut pairs = fail_then_succeed(&runs);
    if !forced {
        if pairs.is_empty() {
            return Ok(Prepared::Done(Lesson::Skipped));
        }
        pairs.retain(|(failed, _)| !rules.noise_failure(failed.command, failed.output));
        if pairs.is_empty() {
            return skip(engine, "skippedNoise");
        }
    }
    item.command_signature = knowledge::command_signature(&pairs);
    let target = target_of(engine, &item)?;
    let session_project = summary["project"].as_str().map(str::to_owned);
    if item.project.is_none() {
        item.project = target.as_ref().and_then(|target| target.project.clone());
    }
    let title = text(&summary, "title");
    if !forced && target.is_none() && rules.merge_pending_duplicates {
        let project = item.project.as_ref().or(session_project.as_ref());
        let signature = item.command_signature.as_deref();
        let pending = engine.queue.list()?;
        if let Some(similar) = similar_draft(&pending, project, title, signature, None) {
            let (source, host) = (id.to_owned(), row.host_id.clone());
            if let Some(merged) = merge(engine, &similar.id, &source, &host)? {
                return Ok(Prepared::Done(Lesson::Proposed(merged)));
            }
        }
    }
    queue_has_room(engine.queue.list()?.len())?;
    let candidates = match &target {
        Some(_) => Vec::new(),
        None => related_lessons(engine, title, &pairs)?,
    };
    let request = knowledge::lesson_request(&summary, &runs, &pairs, &candidates, target.as_ref());
    Ok(Prepared::Ask {
        request,
        context: Box::new(LessonContext {
            session: id.to_owned(),
            host: row.host_id,
            session_project,
            candidates,
            item,
            forced,
        }),
    })
}

/// The draft to put in review, or what became of the session instead.
fn finish_lesson(
    engine: &mut Engine,
    answer: &str,
    context: LessonContext,
) -> Result<std::result::Result<PendingItem, Lesson>> {
    let LessonContext {
        session,
        host,
        session_project,
        candidates,
        mut item,
        forced,
    } = context;
    let keywords = item.keywords.take();
    let update_of = match knowledge::apply_model_proposal(answer, &mut item) {
        Ok(Some(update_of)) => update_of,
        Ok(None) => {
            if !forced {
                engine.remember_drafted(&session)?;
                engine.record_draft_stat("skippedNoise")?;
            }
            return Ok(Err(Lesson::Skipped));
        }
        Err(error) => {
            tracing::warn!(%error, "Skipped an invalid lesson draft");
            return Ok(Err(Lesson::Invalid));
        }
    };
    if keywords.is_some() {
        item.keywords = keywords;
    }
    if item.target_id.is_none() {
        let target = candidates
            .iter()
            .find(|entry| Some(&entry.id) == update_of.as_ref())
            .or_else(|| {
                candidates
                    .iter()
                    .find(|entry| knowledge::title_similarity(&entry.title, &item.title) >= 0.6)
            });
        if let Some(target) = target {
            item.action = "update".into();
            item.target_id = Some(target.id.clone());
            item.target_updated_at = Some(target.updated);
            item.project = item.project.or_else(|| target.project.clone());
        } else if engine.rules()?.merge_pending_duplicates {
            let project = item.project.as_ref().or(session_project.as_ref());
            let extra: Vec<_> = item
                .tags
                .iter()
                .chain(item.keywords.iter().flatten())
                .cloned()
                .collect();
            let pending = engine.queue.list()?;
            let signature = item.command_signature.as_deref();
            if let Some(similar) =
                similar_draft(&pending, project, &item.title, signature, Some(&extra))
                && let Some(merged) = merge(engine, &similar.id, &session, &host)?
            {
                return Ok(Err(Lesson::Proposed(merged)));
            }
        }
    }
    item.project = item.project.or(session_project);
    if item.hosts.is_empty() {
        item.hosts.push(host);
    }
    if item.sources.iter().all(|source| *source != session) {
        item.sources.insert(0, session);
    }
    Ok(Ok(item))
}

fn merge(
    engine: &mut Engine,
    draft: &str,
    session: &str,
    host: &str,
) -> Result<Option<ProposeResult>> {
    let merged = engine
        .queue
        .merge_sources(draft, &[session.to_owned()], &[host.to_owned()])?;
    let Some(item) = merged else {
        return Ok(None);
    };
    engine.remember_drafted(session)?;
    engine.record_draft_stat("mergedDuplicates")?;
    Ok(Some(ProposeResult::Duplicate {
        item: Box::new(item),
        message: "Merged into a similar draft pending review".into(),
    }))
}

/// A lesson already waiting for review that covers the same problem. Before the model ran only the
/// session's own title is known; `drafted` holds the draft's tags and keywords afterwards.
fn similar_draft<'a>(
    pending: &'a [PendingItem],
    project: Option<&String>,
    title: &str,
    signature: Option<&str>,
    drafted: Option<&[String]>,
) -> Option<&'a PendingItem> {
    let key = |project: Option<&String>| project.map_or(String::new(), |p| p.trim().to_lowercase());
    let project = key(project);
    let drafted = drafted.filter(|terms| !terms.is_empty());
    let terms_of = |title: &str, extra: &[String]| {
        knowledge::query_terms(&format!("{title} {}", extra.join(" ")))
    };
    let wanted = terms_of(title, drafted.unwrap_or_default());
    let mut best: Option<(&PendingItem, f64)> = None;
    for item in pending {
        if item.kind != EntryKind::Experience
            || item.action != "create"
            || key(item.project.as_ref()) != project
        {
            continue;
        }
        let mut score = knowledge::title_similarity(&item.title, title);
        if let Some(signature) = signature
            && item.command_signature.as_deref() == Some(signature)
            && !project.is_empty()
            && (score >= 0.25
                || !knowledge::generic_signature(signature) && (score >= 0.12 || drafted.is_none()))
        {
            return Some(item);
        }
        if score < if drafted.is_some() { 0.45 } else { 0.55 } {
            if drafted.is_none() {
                continue;
            }
            let extra = [item.tags.clone(), item.keywords.clone().unwrap_or_default()].concat();
            let existing = terms_of(&item.title, &extra);
            let shared = wanted.intersection(&existing).count();
            score = shared as f64 / wanted.len().min(existing.len()).max(1) as f64;
            if shared < 4 || score < 0.55 {
                continue;
            }
        }
        if best.is_none_or(|(_, top)| score > top) {
            best = Some((item, score));
        }
    }
    best.map(|(item, _)| item)
}

/// Up to three saved lessons the new one may belong to, for the model to choose from.
fn related_lessons(
    engine: &mut Engine,
    title: &str,
    pairs: &[(&CommandRun<'_>, &CommandRun<'_>)],
) -> Result<Vec<Entry>> {
    let lessons: Vec<_> = engine
        .repo
        .list()?
        .iter()
        .filter(|entry| entry.kind == EntryKind::Experience)
        .collect();
    let mut words: Vec<String> = knowledge::query_terms(title).into_iter().collect();
    for (_, succeeded) in pairs.iter().take(3) {
        words.extend(
            knowledge::command_tokens(succeeded.command)
                .into_iter()
                .take(2),
        );
    }
    words.sort();
    words.dedup();
    let mut scores: HashMap<String, f64> = HashMap::new();
    for word in words.iter().filter(|word| word.chars().count() >= 2) {
        for hit in knowledge::search_entries(lessons.iter().copied(), word, None, 10) {
            *scores.entry(hit.id).or_default() += hit.score;
        }
    }
    for entry in &lessons {
        let similarity = knowledge::title_similarity(&entry.title, title);
        if similarity >= 0.3 {
            *scores.entry(entry.id.clone()).or_default() += similarity * 20.0;
        }
    }
    let mut ranked: Vec<_> = lessons
        .into_iter()
        .filter_map(|entry| scores.get(&entry.id).map(|score| (entry, *score)))
        .collect();
    ranked.sort_by(|a, b| b.1.total_cmp(&a.1));
    Ok(ranked
        .into_iter()
        .take(3)
        .map(|(entry, _)| entry.clone())
        .collect())
}

fn snapshot_current(engine: &Engine, row: &SessionRow) -> Result<bool> {
    Ok(store::session(engine.db.connection(), &row.id, None, None)?
        .is_some_and(|now| now.needs_summary && now.updated_at == row.updated_at))
}

fn prepare_summary(engine: &mut Engine, row: &SessionRow) -> Result<SummaryInput> {
    if !snapshot_current(engine, row)? {
        return Ok(SummaryInput::Stale);
    }
    let path = files::inside(&engine.root, &row.raw_path)?;
    let previous = if row.evicted_before {
        store::summary(engine.db.connection(), &row.id)?
    } else {
        None
    };
    let records = crate::rawfiles::iter_records(&path, Some(row.raw_bytes))?;
    Ok(
        match knowledge::summary_request(row, records, previous.as_ref())? {
            Some(request) => SummaryInput::Ask(request),
            None => SummaryInput::Empty,
        },
    )
}

fn save_summary(
    engine: &mut Engine,
    row: SessionRow,
    answer: Option<Result<String>>,
    give_up: bool,
) -> Result<SummaryOutcome> {
    let fallback = |row: &SessionRow| {
        row.title
            .clone()
            .filter(|title| !title.is_empty())
            .or_else(|| row.first_user.clone().filter(|title| !title.is_empty()))
            .unwrap_or_else(|| row.agent_session_id.clone())
    };
    let empty = |title| store::SummaryRow {
        session_id: row.id.clone(),
        title,
        did: "[]".into(),
        outcome: "unknown".into(),
        problems: "[]".into(),
        key_commands: "[]".into(),
        created_at: now_ms(),
    };
    let previous = store::summary(engine.db.connection(), &row.id)?;
    let summary = match answer {
        // Without a conversation an earlier summary still stands.
        None if previous.is_some() => None,
        None => Some(empty(fallback(&row))),
        Some(Ok(answer)) => match knowledge::parse_summary(&answer, &row, &engine.redactor) {
            Ok(summary) => Some(summary),
            Err(_) => return count_failure(engine, &row, previous, empty(fallback(&row))),
        },
        Some(Err(error)) => {
            if let Some(reason) = stop_reason(&error) {
                return Ok(SummaryOutcome::Stop(reason));
            }
            // An outage never uses up the attempts of the session it happened to hit.
            if temporary(&error) || give_up {
                return Ok(SummaryOutcome::Stop("unavailable"));
            }
            return count_failure(engine, &row, previous, empty(fallback(&row)));
        }
    };
    engine.db.transaction(|tx| {
        let changed = tx.execute(
            "UPDATE sessions SET needs_summary=0,summary_failures=0,needs_draft=?4,
             draft_failures=CASE WHEN ?4 THEN 0 ELSE draft_failures END
             WHERE id=?1 AND updated_at=?2 AND record_count=?3 AND needs_summary=1 AND ended=1 AND raw_evicted=0",
            params![row.id, row.updated_at, row.record_count, summary.is_some() || row.needs_draft],
        )?;
        if changed == 0 {
            return Ok(SummaryOutcome::Stale);
        }
        if let Some(summary) = summary {
            store_summary(tx, &summary)?;
        }
        Ok(SummaryOutcome::Saved)
    })
}

/// After three unusable answers the session gets a summary that says so, and keeps what it had.
fn count_failure(
    engine: &mut Engine,
    row: &SessionRow,
    previous: Option<store::SummaryRow>,
    empty: store::SummaryRow,
) -> Result<SummaryOutcome> {
    engine.db.transaction(|tx| {
        let changed = tx.execute(
            "UPDATE sessions SET summary_failures=summary_failures+1 WHERE id=?1 AND updated_at=?2",
            params![row.id, row.updated_at],
        )?;
        if changed > 0 && row.summary_failures + 1 >= SUMMARY_ATTEMPTS {
            let mut summary = previous.unwrap_or(empty);
            let mut problems = store::parse_list(&summary.problems);
            if !problems.iter().any(|problem| problem == SUMMARY_FALLBACK) {
                problems.push(SUMMARY_FALLBACK.into());
            }
            summary.problems = json!(problems).to_string();
            summary.outcome = "unknown".into();
            summary.created_at = now_ms();
            store_summary(tx, &summary)?;
            tx.execute(
                "UPDATE sessions SET needs_summary=0,needs_draft=1 WHERE id=?1",
                [&row.id],
            )?;
        }
        Ok(SummaryOutcome::Failed)
    })
}

fn store_summary(tx: &rusqlite::Transaction<'_>, summary: &store::SummaryRow) -> Result<()> {
    let lists = [&summary.did, &summary.problems, &summary.key_commands]
        .map(|list| store::parse_list(list).join("\n"));
    let searchable = std::iter::once(summary.title.as_str())
        .chain(lists.iter().map(String::as_str))
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    store::save_summary(tx, summary, &searchable)
}
