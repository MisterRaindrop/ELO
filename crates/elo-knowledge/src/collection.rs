#[cfg(unix)]
use std::os::unix::fs::MetadataExt as _;
use std::{
    collections::{BTreeMap, HashSet},
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use elo_protocol::traits::{RemoteCommandRunnerApi, RemoteEntry, RemoteReadResult};
use rusqlite::{OptionalExtension, named_params, params};
use serde::{Deserialize, Serialize};
use serde_json::json;
use walkdir::WalkDir;
#[cfg(unix)]
use walkdir::os::unix::MetadataExt as _;

use crate::{
    Error, KnowledgeModule, Result,
    engine::{Engine, safe_name},
    files,
    knowledge::{DAY_MS, hash, reserved_name},
    now_ms,
    parsers::{self, AgentKind, LineResult, ParseContext, clip_middle},
    prefix, rawfiles,
    store::{self, CursorRow, DocumentRow, RecordIndexRow, SessionRow},
};

const MIB: usize = 1024 * 1024;
const MAX_LINE: usize = 64 * MIB;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CollectionHost {
    pub id: String,
    pub label: String,
    pub local: bool,
    pub claude_root: String,
    pub codex_root: String,
    /// Chosen for collection. The others are only known by name.
    pub collect: bool,
    /// The app has a live connection to it now.
    pub connected: bool,
    /// Chosen for collection, but the app no longer knows it.
    pub missing: bool,
}

impl Default for CollectionHost {
    fn default() -> Self {
        Self {
            id: String::new(),
            label: String::new(),
            local: false,
            collect: true,
            connected: true,
            missing: false,
            claude_root: "~/.claude/projects".into(),
            codex_root: "~/.codex/sessions".into(),
        }
    }
}

/// Implementations must authorize the file against the original transcript on the same host,
/// and cap reads to one MiB. Used for Edit operations without embedded whole-file content.
#[async_trait::async_trait]
pub trait WrittenFileReader: Send + Sync {
    async fn read_written_file(
        &self,
        host: &str,
        transcript: &str,
        path: &str,
    ) -> Result<Option<String>>;
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CollectResult {
    pub changed_sessions: usize,
    pub bytes_read: u64,
    pub errors: Vec<String>,
    pub host_results: Vec<HostResult>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HostResult {
    host_id: String,
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

/// Leaves the rest to the next pass, so one large import does not hold up collection for hours.
const SUMMARIES_PER_PASS: usize = 10;

pub(crate) struct Collector<'a> {
    pub module: &'a KnowledgeModule,
    pub runner: Option<&'a dyn RemoteCommandRunnerApi>,
    /// Read this computer's transcripts here instead of through `runner`.
    pub local_files: bool,
    pub documents: Option<&'a dyn WrittenFileReader>,
    pub quiet_ms: i64,
    pub since_days: u32,
    pub disk_cap_bytes: u64,
}

impl Collector<'_> {
    pub async fn collect(
        &self,
        hosts: &[CollectionHost],
        selected: Option<&HashSet<String>>,
    ) -> Result<CollectResult> {
        let started = now_ms();
        let mut result = CollectResult::default();
        let mut changed = HashSet::new();
        let mut reached = HashSet::new();
        for host in hosts
            .iter()
            .filter(|host| host.collect && selected.is_none_or(|ids| ids.contains(&host.id)))
        {
            let before = result.errors.len();
            let listed = if host.missing {
                Err(Error::NotFound(format!(
                    "Configured host not found: {}",
                    host.id
                )))
            } else if !host.local && !host.connected {
                Err(Error::Unavailable(format!(
                    "{}: Host is not connected",
                    host.label
                )))
            } else {
                self.host(host, &mut result, &mut changed).await
            };
            let refused = listed.is_err();
            let listed = match listed {
                Ok(listed) => listed,
                Err(error) => {
                    let error = self.module.redact_error(error.to_string()).await?;
                    result.errors.push(error);
                    false
                }
            };
            if listed {
                reached.insert(host.id.clone());
            }
            let error = result
                .errors
                .get(before)
                .map(|error| prefix(error, 500).to_owned());
            result.host_results.push(HostResult {
                host_id: host.id.clone(),
                status: match &error {
                    None => "ok",
                    Some(error) if refused || !listed && is_unreachable(error) => "unreachable",
                    Some(_) => "error",
                },
                error,
            });
        }
        self.finalize(&reached, &mut changed, &mut result.errors)
            .await?;
        if self.module.model().is_some() {
            let summaries = self
                .module
                .summarize_backlog(i64::MIN, Some(SUMMARIES_PER_PASS), false)
                .await?;
            result.errors.extend(summaries.errors);
            changed.extend(summaries.changed);
        }
        let cap = self.disk_cap_bytes;
        self.module
            .with_engine(move |engine| Self::evict(engine, cap))
            .await?;
        result.changed_sessions = changed.len();
        let progress = result.changed_sessions > 0
            || result.bytes_read > 0
            || result.host_results.iter().any(|host| host.status == "ok");
        let status = match (result.errors.is_empty(), progress) {
            (true, true) => "ok",
            (true, false) => "skipped",
            (false, true) => "partial",
            (false, false) => "error",
        };
        let shown: Vec<_> = result
            .errors
            .iter()
            .take(20)
            .map(|error| prefix(error, 500))
            .collect();
        let payload = json!({"startedAt":started,"finishedAt":now_ms(),"status":status,"changedSessions":result.changed_sessions,
            "bytesRead":result.bytes_read,"errorCount":result.errors.len(),"errors":shown,"hostResults":result.host_results});
        self.module
            .with_engine(move |engine| {
                engine
                    .db
                    .transaction(|tx| store::set_meta(tx, "collect.last", &payload.to_string()))
            })
            .await?;
        Ok(result)
    }

    fn runner_for(&self, host: &CollectionHost) -> Option<&dyn RemoteCommandRunnerApi> {
        self.runner.filter(|_| !(self.local_files && host.local))
    }

    async fn list(
        &self,
        host: &CollectionHost,
        root: &str,
        since: Option<i64>,
    ) -> Result<(Vec<RemoteEntry>, bool)> {
        if let Some(runner) = self.runner_for(host) {
            return Ok(runner
                .list_directory(&host.id, root, true, since, Some(20_000))
                .await?);
        }
        if !host.local {
            return Err(Error::Unavailable(
                "No remote file runner is configured".into(),
            ));
        }
        let root = expand_home(root)?;
        tokio::task::spawn_blocking(move || list_local(&root, since))
            .await
            .map_err(|error| Error::Unavailable(error.to_string()))?
    }

    /// Newest modification time already listed, which starts over when the chosen window changes:
    /// a wider window lists the older files once, and their cursors keep them from being read twice.
    async fn watermark(&self, host: &str, agent: AgentKind) -> Result<i64> {
        let mark = format!("watermark:{host}:{}", agent.as_str());
        let window = format!("window:{host}:{}", agent.as_str());
        let days = self.since_days.to_string();
        self.module
            .with_engine(move |engine| {
                engine.db.transaction(|tx| {
                    if store::get_meta(tx, &window)?.as_deref().unwrap_or("0") != days {
                        store::set_meta(tx, &mark, "0")?;
                        store::set_meta(tx, &window, &days)?;
                    }
                    Ok(store::get_meta(tx, &mark)?
                        .and_then(|value| value.parse::<f64>().ok())
                        .unwrap_or(0.0) as i64)
                })
            })
            .await
    }

    /// Returns whether the host could be listed, which makes it reachable for its documents too.
    async fn host(
        &self,
        host: &CollectionHost,
        result: &mut CollectResult,
        changed: &mut HashSet<String>,
    ) -> Result<bool> {
        let mut candidates = BTreeMap::new();
        let window = (self.since_days != 0).then(|| now_ms() - i64::from(self.since_days) * DAY_MS);
        let mut listed = false;
        let mut marks = Vec::new();
        for (agent, root) in [
            (AgentKind::Claude, &host.claude_root),
            (AgentKind::Codex, &host.codex_root),
        ] {
            if root.is_empty() {
                continue;
            }
            let mark = self.watermark(&host.id, agent).await?;
            let since = window.max((mark > 0).then(|| mark - 3_600_000));
            let (entries, truncated) = match self.list(host, root, since).await {
                Ok(found) => found,
                Err(error) if is_missing(&error.to_string()) => {
                    listed = true;
                    continue;
                }
                Err(error) => {
                    let error = format!("{}: Could not list {root}: {error}", host.label);
                    result.errors.push(self.module.redact_error(error).await?);
                    continue;
                }
            };
            listed = true;
            let mut newest = mark;
            for entry in entries.into_iter().filter(|entry| !entry.is_dir) {
                if let Some(target) = classify(agent, &entry.path, root) {
                    newest = newest.max(entry.mtime_ms);
                    candidates.insert(entry.path.clone(), (target, entry));
                }
            }
            if truncated {
                result
                    .errors
                    .push(format!("Transcript listing limit reached on {}", host.id));
            } else if newest > mark {
                marks.push((
                    format!("watermark:{}:{}", host.id, agent.as_str()),
                    newest.to_string(),
                ));
            }
        }
        let host_id = host.id.clone();
        let pending = self
            .module
            .with_engine(move |engine| store::pending_cursors(engine.db.connection(), &host_id))
            .await?;
        for row in pending {
            let agent = if row.agent == "claude" {
                AgentKind::Claude
            } else {
                AgentKind::Codex
            };
            let root = if agent == AgentKind::Claude {
                &host.claude_root
            } else {
                &host.codex_root
            };
            if root.is_empty() || candidates.contains_key(&row.path) {
                continue;
            }
            if let Some(target) = classify(agent, &row.path, root) {
                candidates.insert(
                    row.path.clone(),
                    (
                        target,
                        RemoteEntry {
                            path: row.path,
                            size: row.size,
                            mtime_ms: row.mtime,
                            inode: row.inode,
                            is_dir: false,
                        },
                    ),
                );
            }
        }
        let mut candidates: Vec<_> = candidates.into_values().collect();
        candidates.sort_by(|a, b| {
            b.1.mtime_ms
                .cmp(&a.1.mtime_ms)
                .then(a.1.path.cmp(&b.1.path))
        });
        let mut budget = if host.local { 512 * MIB } else { 64 * MIB };
        let mut failures = 0;
        for (target, entry) in candidates {
            if budget == 0 {
                // An unvisited file may have no cursor yet, so the next pass has to list it again.
                return Ok(listed);
            }
            let Err(error) = self
                .transcript(
                    host,
                    &target,
                    &entry,
                    &mut budget,
                    &mut result.bytes_read,
                    changed,
                )
                .await
            else {
                failures = 0;
                continue;
            };
            if is_missing(&error.to_string()) {
                // Deleted since it was listed: agents remove old transcripts. Nothing more to read.
                self.forget_rest(&host.id, entry.path).await?;
                continue;
            }
            let error = self
                .module
                .redact_error(format!("{}: {error}", entry.path))
                .await?;
            result.errors.push(error);
            failures += 1;
            if failures >= 3 {
                result.errors.push(format!(
                    "{}: Collection stopped after repeated failures",
                    host.label
                ));
                return Ok(false);
            }
        }
        if failures == 0 && !marks.is_empty() {
            self.module
                .with_engine(move |engine| {
                    engine.db.transaction(|tx| {
                        marks
                            .iter()
                            .try_for_each(|(key, value)| store::set_meta(tx, key, value))
                    })
                })
                .await?;
        }
        Ok(listed)
    }

    /// Ends the cursor of a transcript that no longer exists, so later passes leave it alone.
    async fn forget_rest(&self, host: &str, path: String) -> Result<()> {
        let host = host.to_owned();
        self.module
            .with_engine(move |engine| {
                engine.db.transaction(|tx| {
                    tx.execute(
                        "UPDATE cursors SET size=offset,mid_line=0,context_json=NULL,updated_at=MAX(?3,updated_at+1)
                         WHERE host_id=?1 AND path=?2",
                        params![host, path, now_ms()],
                    )?;
                    Ok(())
                })
            })
            .await
    }

    async fn remote_read(
        &self,
        host: &CollectionHost,
        path: &str,
        offset: u64,
        max: usize,
    ) -> Result<RemoteReadResult> {
        if let Some(runner) = self.runner_for(host) {
            return Ok(runner.read_file_chunk(&host.id, path, offset, max).await?);
        }
        let path = PathBuf::from(path);
        tokio::task::spawn_blocking(move || read_local(&path, offset, max))
            .await
            .map_err(|error| Error::Unavailable(error.to_string()))?
    }

    async fn transcript(
        &self,
        host: &CollectionHost,
        target: &FileTarget,
        entry: &RemoteEntry,
        budget: &mut usize,
        total: &mut u64,
        changed: &mut HashSet<String>,
    ) -> Result<()> {
        let host_id = host.id.clone();
        let path = entry.path.clone();
        let mut saved = self
            .module
            .with_engine(move |engine| store::cursor(engine.db.connection(), &host_id, &path))
            .await?;
        let fresh = || CursorRow {
            host_id: host.id.clone(),
            path: entry.path.clone(),
            agent: target.agent.as_str().into(),
            kind: if target.subagent.is_some() {
                "sub"
            } else {
                "main"
            }
            .into(),
            session_id: Some(session_key(&host.id, target.agent, &target.id)),
            subagent: target.subagent.clone(),
            mtime: entry.mtime_ms,
            size: entry.size,
            inode: safe_inode(entry.inode),
            ..CursorRow::default()
        };
        let mut row = saved.clone().unwrap_or_else(&fresh);
        let inode = safe_inode(entry.inode);
        let replaced = inode.zip(row.inode).is_some_and(|(a, b)| a != b);
        if replaced || entry.size < row.offset {
            let max_line = row.max_line;
            row = fresh();
            row.max_line = max_line;
        } else if saved.is_some()
            && entry.size == row.size
            && entry.mtime_ms == row.mtime
            && row.offset >= entry.size
            && !row.mid_line
        {
            return Ok(());
        }
        let mut context = ParseContext::restore(
            row.context_json.as_deref().filter(|_| row.offset > 0),
            entry.mtime_ms,
        );
        let mut skipping = row.mid_line;
        let mut tail = row.tail.clone().unwrap_or_else(|| "\n".into());
        let mut verify =
            row.offset > 0 && !skipping && !tail.is_empty() && row.offset >= tail.len() as u64;
        let mut read_at = row.offset - if verify { tail.len() as u64 } else { 0 };
        let mut restarted = false;
        let mut carry = String::new();
        let mut batch = Vec::new();
        let mut batch_bytes = 0usize;
        while *budget > 0 || !carry.is_empty() {
            if row.kind == "skip" {
                row.offset = row.size.max(entry.size);
                break;
            }
            let want = (*budget).clamp(4096, MIB);
            let chunk = self.remote_read(host, &entry.path, read_at, want).await?;
            if chunk.bytes_read > want as u64 || chunk.data.len() as u64 != chunk.bytes_read {
                return Err(Error::Invalid(
                    "Remote transcript read returned inconsistent UTF-8 byte counts".into(),
                ));
            }
            *total = total.saturating_add(chunk.bytes_read);
            *budget = budget.saturating_sub(chunk.bytes_read as usize);
            let chunk_inode = safe_inode(chunk.inode);
            let changed_file = chunk_inode.zip(row.inode).is_some_and(|(a, b)| a != b)
                || chunk.size < row.offset
                || (verify && !chunk.data.starts_with(&tail));
            if changed_file {
                if restarted {
                    return Err(Error::Conflict(
                        "Transcript changed while it was being read".into(),
                    ));
                }
                restarted = true;
                let max_line = row.max_line;
                row = fresh();
                row.max_line = max_line;
                row.inode = chunk_inode;
                context = ParseContext::restore(None, chunk.mtime_ms);
                carry.clear();
                batch.clear();
                batch_bytes = 0;
                skipping = false;
                verify = false;
                read_at = 0;
                continue;
            }
            read_at = read_at.saturating_add(chunk.bytes_read);
            row.mtime = chunk.mtime_ms;
            row.inode = chunk_inode.or(row.inode);
            row.size = chunk.size;
            let data = if verify {
                verify = false;
                &chunk.data[tail.len()..]
            } else {
                &chunk.data
            };
            for piece in data.split_inclusive('\n') {
                let full_line = piece.ends_with('\n');
                let part = piece.strip_suffix('\n').unwrap_or(piece);
                let buffered = carry.len();
                if !skipping {
                    if carry.len() + part.len() > MAX_LINE {
                        skipping = true;
                    } else {
                        carry.push_str(part);
                        if carry.len() > 256 * 1024
                            && parsers::line_is_dropped(
                                target.agent,
                                &carry[..carry.floor_char_boundary(400)],
                            )
                        {
                            skipping = true;
                        }
                    }
                }
                if skipping {
                    row.offset = row.offset.saturating_add((buffered + piece.len()) as u64);
                    carry.clear();
                    if full_line {
                        row.line = row.line.saturating_add(1);
                        skipping = false;
                        tail = "\n".into();
                    }
                } else if full_line {
                    row.offset = row.offset.saturating_add((carry.len() + 1) as u64);
                    tail = tail_of(&format!("{}\n", tail_of(&carry)));
                    consume_line(
                        &mut row,
                        &mut context,
                        &carry,
                        &mut batch,
                        &mut batch_bytes,
                        target.agent,
                    );
                    carry.clear();
                }
                if row.kind == "skip" {
                    row.offset = row.size.max(row.offset);
                    batch.clear();
                    break;
                }
            }
            let eof = chunk.eof || chunk.bytes_read == 0;
            if eof && now_ms().saturating_sub(row.mtime) > self.quiet_ms && row.kind != "skip" {
                if skipping {
                    row.line = row.line.saturating_add(1);
                    skipping = false;
                    tail.clear();
                } else if !carry.is_empty() {
                    row.offset = row.offset.saturating_add(carry.len() as u64);
                    tail = tail_of(&carry);
                    consume_line(
                        &mut row,
                        &mut context,
                        &carry,
                        &mut batch,
                        &mut batch_bytes,
                        target.agent,
                    );
                    carry.clear();
                }
            }
            row.mid_line = skipping;
            row.tail = Some(tail.clone());
            if batch_bytes >= 8 * MIB
                || eof
                || (*budget == 0 && carry.is_empty())
                || row.kind == "skip"
            {
                self.flush(&mut row, &context, &mut batch, saved.take(), changed)
                    .await?;
                saved = Some(row.clone());
                batch_bytes = 0;
            }
            if eof || row.kind == "skip" {
                break;
            }
        }
        row.mid_line = skipping;
        row.tail = Some(tail);
        if saved.as_ref().is_none_or(|saved| {
            saved.offset != row.offset || saved.size != row.size || saved.mtime != row.mtime
        }) || !batch.is_empty()
        {
            self.flush(&mut row, &context, &mut batch, saved.take(), changed)
                .await?;
        }
        Ok(())
    }

    async fn flush(
        &self,
        row: &mut CursorRow,
        context: &ParseContext,
        batch: &mut Vec<ParsedLine>,
        previous: Option<CursorRow>,
        changed: &mut HashSet<String>,
    ) -> Result<()> {
        // Move the batch rather than cloning transcript bodies. Keep preparation,
        // raw durability, and cursor compare-and-commit in one serialized job.
        let mut next = std::mem::take(row);
        let batch = std::mem::take(batch);
        let context = context.clone();
        let (committed, ids) = self
            .module
            .with_engine(move |engine| {
                let ids = Self::persist(engine, &mut next, &context, batch, previous.as_ref())?;
                Ok((next, ids))
            })
            .await?;
        *row = committed;
        changed.extend(ids);
        Ok(())
    }

    fn persist(
        engine: &mut Engine,
        row: &mut CursorRow,
        context: &ParseContext,
        batch: Vec<ParsedLine>,
        previous: Option<&CursorRow>,
    ) -> Result<Vec<String>> {
        row.updated_at =
            now_ms().max(previous.map_or(0, |saved| saved.updated_at.saturating_add(1)));
        row.max_line = row.max_line.max(row.line);
        row.size = row.size.max(row.offset);
        row.context_json = (row.offset > 0 && row.kind != "skip")
            .then(|| serde_json::to_string(context))
            .transpose()?;
        let Engine {
            db, root, redactor, ..
        } = engine;
        let mut groups: BTreeMap<String, Vec<ParsedLine>> = BTreeMap::new();
        for line in batch {
            groups
                .entry(line.session_id.clone())
                .or_default()
                .push(line);
        }

        // If the process died after compact's rename, inspect and validate the shorter
        // committed boundary before beginning any CPU-heavy preparation. The repair itself is
        // a tiny metadata transaction and does not decode, redact, or compress transcript data.
        let mut repairs = Vec::new();
        for id in groups.keys() {
            let Some(old) = store::session(db.connection(), id, None, None)? else {
                continue;
            };
            if old.raw_bytes == 0 {
                continue;
            }
            let path = files::inside(root, &old.raw_path)?;
            let physical = fs::metadata(&path)?.len();
            if physical < old.raw_bytes {
                let count = rawfiles::iter_records(&path, Some(physical))?
                    .try_fold(0u64, |count, record| record.map(|_| count + 1))?;
                if count != old.record_count {
                    return Err(Error::Conflict("Committed raw records are missing".into()));
                }
                repairs.push((id.clone(), physical));
            }
        }
        if !repairs.is_empty() {
            db.transaction(|tx| {
                for (id, physical) in &repairs {
                    tx.execute(
                        "UPDATE sessions SET raw_bytes=?2,raw_members=1 WHERE id=?1",
                        params![id, physical],
                    )?;
                }
                Ok(())
            })?;
        }

        // Redaction, duplicate fingerprints, search text, JSON encoding, and gzip compression
        // all happen before BEGIN IMMEDIATE. The engine mutex still gives this collector a
        // single raw-file writer, while SQLite remains available to readers and other work.
        let source_path = redactor.redact(&row.path);
        let mut prepared = Vec::with_capacity(groups.len());
        for (id, lines) in groups {
            let existing = store::session(db.connection(), &id, Some(&row.host_id), None)?;
            if existing.is_none() && store::session(db.connection(), &id, None, None)?.is_some() {
                return Err(Error::Conflict(
                    "Session key belongs to another host".into(),
                ));
            }
            let agent_id = id
                .strip_prefix(&format!("{}/{}/", row.host_id, row.agent))
                .unwrap_or(&id)
                .to_owned();
            let raw_path = if let Some(session) = &existing {
                session.raw_path.clone()
            } else {
                let preferred = format!(
                    "raw/{}/{}/{}.jsonl.gz",
                    safe_segment(&row.host_id),
                    row.agent,
                    safe_segment(&agent_id)
                );
                let collision: bool = db.connection().query_row(
                    "SELECT EXISTS(SELECT 1 FROM sessions WHERE raw_path=?1 COLLATE NOCASE AND id!=?2)",
                    params![preferred, id],
                    |r| r.get(0),
                )?;
                if collision {
                    format!(
                        "raw/{}/{}/{}-{}.jsonl.gz",
                        safe_segment(&row.host_id),
                        row.agent,
                        safe_segment(&agent_id),
                        &hash(&id)[..8]
                    )
                } else {
                    preferred
                }
            };
            let existed = existing.is_some();
            let mut session = existing.unwrap_or_else(|| SessionRow {
                id: id.clone(),
                host_id: row.host_id.clone(),
                agent: row.agent.clone(),
                agent_session_id: agent_id,
                raw_path,
                ..SessionRow::default()
            });
            let base_raw_bytes = session.raw_bytes;
            let base_raw_members = session.raw_members;
            let base_record_count = session.record_count;
            let base_updated_at = session.updated_at;
            let mut records = Vec::new();
            let mut writes = Vec::new();
            let mut source_keys = HashSet::new();
            for mut line in lines {
                if let Some(meta) = line.parsed.meta.take() {
                    if session.cwd.is_none() {
                        session.cwd = meta.cwd.as_ref().map(|cwd| redactor.redact(cwd));
                    }
                    if line.subagent.is_none() {
                        if let Some(branch) = meta.git_branch {
                            session.git_branch = Some(redactor.redact(&branch));
                        }
                        if let Some(title) = meta
                            .title
                            .filter(|_| meta.title_is_custom || !session.title_custom)
                        {
                            session.title = Some(prefix(&redactor.redact(&title), 200).into());
                            session.title_custom = meta.title_is_custom;
                        }
                        if let Some(remote) = meta.remote_url.as_deref().and_then(remote_key) {
                            session.remote_key = Some(redactor.redact(&remote));
                        }
                    }
                }
                for item in line.parsed.records {
                    let mut record = item.record;
                    record.source.path.clone_from(&source_path);
                    record.subagent = line.subagent.clone();
                    if record.subagent.is_none()
                        && record.role == "user"
                        && session.first_user.is_none()
                    {
                        session.first_user = Some(
                            prefix(&redactor.redact(preclip(&record.text).as_ref()), 200).into(),
                        );
                    }
                    let limit = if item.long { 4096 } else { 64 * 1024 };
                    record.text = redact_clip(redactor, &record.text, limit);
                    record.command = record
                        .command
                        .map(|command| redact_clip(redactor, &command, 4096));
                    record.path = record.path.map(|path| redactor.redact(&path));
                    record.tool = record.tool.map(|tool| redactor.redact(&tool));
                    let text = record.search_text();
                    let fingerprint = sha1_short(&format!("{}\0{text}", record.role));
                    let key = (record.source.line, item.part, fingerprint.clone());
                    if !source_keys.insert(key) {
                        continue;
                    }
                    if previous.is_some_and(|previous| record.source.line <= previous.max_line) {
                        let exists: bool = db.connection().prepare_cached(
                            "SELECT EXISTS(SELECT 1 FROM records WHERE session_id=?1 AND src_path=?2 AND src_line=?3 AND part=?4 AND (hash=?5 OR (role=?6 AND text=?7)))",
                        )?.query_row(
                            params![
                                id,
                                record.source.path,
                                record.source.line,
                                item.part,
                                fingerprint,
                                record.role,
                                text
                            ],
                            |r| r.get(0),
                        )?;
                        if exists {
                            continue;
                        }
                    }
                    records.push(PreparedRecord {
                        record,
                        part: item.part,
                        text,
                        hash: fingerprint,
                    });
                }
                for write in line.parsed.writes {
                    let content = write
                        .content
                        .filter(|body| body.len() <= MIB)
                        .map(|body| redactor.redact(&body));
                    writes.push(PreparedWrite {
                        path: write.path,
                        content,
                        ts: write.ts,
                    });
                }
            }
            let member = rawfiles::prepare_records(records.iter().map(|item| &item.record))?;
            prepared.push(PreparedSession {
                id,
                session,
                existed,
                base_raw_bytes,
                base_raw_members,
                base_record_count,
                base_updated_at,
                records,
                writes,
                member,
                new_raw_bytes: base_raw_bytes,
                new_raw_members: base_raw_members,
            });
        }

        // Persist each prepared member before opening the SQLite write transaction. If the
        // process stops before the commit, SQLite still owns the old raw byte boundary and the
        // next collection truncates this tail before appending again.
        for group in &mut prepared {
            if group.records.is_empty() {
                continue;
            }
            let path = files::inside(root, &group.session.raw_path)?;
            if group.base_raw_bytes > 0
                && fs::metadata(&path)
                    .map(|metadata| metadata.len() < group.base_raw_bytes)
                    .unwrap_or(true)
            {
                return Err(Error::Conflict(
                    "Raw file was compacted concurrently. Retry collection.".into(),
                ));
            }
            group.new_raw_bytes =
                rawfiles::append_prepared(&path, group.base_raw_bytes, &group.member)?;
            group.new_raw_members = group.base_raw_members.saturating_add(1);
        }

        db.transaction(|tx| {
            let stored = store::cursor(tx, &row.host_id, &row.path)?;
            if cursor_stamp(stored.as_ref()) != cursor_stamp(previous) {
                return Err(Error::Conflict(
                    "Transcript cursor changed during collection".into(),
                ));
            }
            let mut changed = Vec::new();
            for group in &prepared {
                if !group.existed {
                    tx.execute(
                        "INSERT OR IGNORE INTO sessions(id,host_id,agent,agent_session_id,raw_path,updated_at) VALUES(?1,?2,?3,?4,?5,?6)",
                        params![
                            group.id,
                            row.host_id,
                            row.agent,
                            group.session.agent_session_id,
                            group.session.raw_path,
                            row.updated_at
                        ],
                    )?;
                }
                let current = store::session(tx, &group.id, Some(&row.host_id), None)?
                    .ok_or_else(|| Error::Conflict("Session key belongs to another host".into()))?;
                if current.raw_path != group.session.raw_path
                    || current.raw_bytes != group.base_raw_bytes
                    || current.raw_members != group.base_raw_members
                    || current.record_count != group.base_record_count
                    || group.existed && current.updated_at != group.base_updated_at
                {
                    return Err(Error::Conflict(
                        "Session changed during collection".into(),
                    ));
                }
                let mut session = group.session.clone();
                session.raw_bytes = group.new_raw_bytes;
                session.raw_members = group.new_raw_members;
                if !group.records.is_empty() {
                    for item in &group.records {
                        store::insert_record(
                            tx,
                            &RecordIndexRow {
                                session_id: &group.id,
                                idx: session.record_count,
                                ts: item.record.ts,
                                role: &item.record.role,
                                src_path: &item.record.source.path,
                                src_line: item.record.source.line,
                                part: item.part,
                                hash: &item.hash,
                                text: &item.text,
                            },
                        )?;
                        session.record_count += 1;
                        session.text_bytes += item.text.len() as u64;
                        if item.record.ts != 0 {
                            session.started_at = Some(
                                session
                                    .started_at
                                    .map_or(item.record.ts, |ts| ts.min(item.record.ts)),
                            );
                            session.ended_at = Some(
                                session
                                    .ended_at
                                    .map_or(item.record.ts, |ts| ts.max(item.record.ts)),
                            );
                        }
                    }
                    session.ended = false;
                    session.needs_summary = true;
                    session.summary_failures = 0;
                    session.needs_draft = false;
                    session.draft_failures = 0;
                    session.raw_evicted = false;
                    changed.push(group.id.clone());
                }
                for write in &group.writes {
                    tx.execute(
                        "INSERT INTO writes(session_id,path,transcript_path,content,ts) VALUES(?1,?2,?3,?4,?5)
                        ON CONFLICT(session_id,path) DO UPDATE SET transcript_path=excluded.transcript_path,
                        content=COALESCE(excluded.content,writes.content),ts=excluded.ts WHERE excluded.ts>=writes.ts",
                        params![group.id, write.path, row.path, write.content, write.ts],
                    )?;
                }
                session.last_activity = session
                    .last_activity
                    .max(session.ended_at.unwrap_or(0))
                    .max(row.mtime);
                update_session(tx, &session, row.updated_at)?;
            }
            store::save_cursor(tx, row)?;
            Ok(changed)
        })
    }

    async fn finalize(
        &self,
        reached: &HashSet<String>,
        changed: &mut HashSet<String>,
        errors: &mut Vec<String>,
    ) -> Result<()> {
        let now = now_ms();
        let before = now.saturating_sub(self.quiet_ms);
        let candidates = self
            .module
            .with_engine(move |engine| store::finalizable_sessions(engine.db.connection(), before))
            .await?;
        for snapshot in candidates {
            let reachable = reached.contains(&snapshot.host_id);
            if !reachable && snapshot.last_activity > now - DAY_MS {
                continue;
            }
            if let Err(error) = self.finalize_one(&snapshot, reachable).await {
                errors.push(self.module.redact_error(error.to_string()).await?);
            } else {
                changed.insert(snapshot.id);
            }
        }
        Ok(())
    }

    async fn finalize_one(&self, row: &SessionRow, reachable: bool) -> Result<()> {
        let id = row.id.clone();
        let writes = self
            .module
            .with_engine(move |engine| {
                let mut stmt = engine.db.connection().prepare(
                    "SELECT path,transcript_path,content FROM writes WHERE session_id=?1 ORDER BY ts",
                )?;
                Ok(stmt
                    .query_map([&id], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, Option<String>>(2)?,
                        ))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?)
            })
            .await?;
        for (path, transcript, fallback) in
            writes.into_iter().filter(|(path, ..)| is_document(path))
        {
            let mut content = None;
            if let Some(reader) = self.documents.filter(|_| reachable) {
                content = reader
                    .read_written_file(&row.host_id, &transcript, &path)
                    .await
                    .ok()
                    .flatten()
                    .filter(|body| body.len() <= MIB && !body.contains('\0'));
            }
            if let Some(body) = content.or(fallback) {
                let row = row.clone();
                self.module.with_engine(move |engine| {
                    let Engine { db, redactor, root, .. } = engine;
                    let content = redactor.redact(&body);
                    db.transaction(|tx| {
                        if !snapshot_current(tx, &row)? {
                            return Ok(());
                        }
                        let id = sha1_short(&format!("{}\0{path}", row.id));
                        let shown = redactor.redact(&path);
                        let mut name = safe_name(shown.rsplit(['/', '\\']).next().unwrap_or("document"));
                        let duplicate: bool = tx.query_row(
                            "SELECT EXISTS(SELECT 1 FROM documents WHERE session_id=?1 AND name=?2 AND id!=?3)",
                            params![row.id, name, id], |r| r.get(0),
                        )?;
                        if duplicate {
                            name = format!("{}-{name}", &id[..6]);
                        }
                        let relative = format!(
                            "docs/{}/{}/{}/{}", safe_segment(&row.host_id), row.agent,
                            safe_segment(&row.agent_session_id), name
                        );
                        let file = files::inside(root, &relative)?;
                        let prior: Option<i64> = tx.query_row(
                            "SELECT created_at FROM documents WHERE id=?1", [&id], |r| r.get(0),
                        ).optional()?;
                        files::write_text(&file, &content)?;
                        store::save_document(tx, &DocumentRow {
                            id,
                            session_id: Some(row.id.clone()),
                            source_host_id: Some(row.host_id.clone()),
                            origin: "collected".into(),
                            name,
                            rel_path: relative,
                            source_path: Some(shown),
                            size: content.len() as u64,
                            created_at: prior.unwrap_or_else(now_ms),
                            updated_at: now_ms(),
                        })
                    })
                }).await?;
            }
        }
        let row = row.clone();
        self.module.with_engine(move |engine| {
            let Engine { db, root, .. } = engine;
            db.transaction(|tx| {
                if !snapshot_current(tx, &row)? {
                    return Ok(());
                }
                let new_bytes = if row.raw_members > 1 {
                    rawfiles::compact(&files::inside(root, &row.raw_path)?, row.raw_bytes)?
                } else {
                    row.raw_bytes
                };
                tx.execute(
                    "UPDATE sessions SET ended=1,raw_bytes=?2,raw_members=MIN(raw_members,1) WHERE id=?1",
                    params![row.id, new_bytes],
                )?;
                Ok(())
            })
        }).await
    }

    fn evict(engine: &mut Engine, cap: u64) -> Result<()> {
        let Engine { db, root, .. } = engine;
        crate::engine::remove_queued_files(db, root)?;
        if cap == 0 {
            return Ok(());
        }
        let protected = now_ms() - 7 * DAY_MS;
        let evicted = db.transaction(|tx| evict_over_cap(tx, cap, protected))?;
        if evicted {
            crate::engine::remove_queued_files(db, root)?;
            db.connection()
                .execute_batch("PRAGMA incremental_vacuum; PRAGMA wal_checkpoint(PASSIVE)")?;
        }
        Ok(())
    }
}

fn evict_over_cap(tx: &rusqlite::Transaction<'_>, cap: u64, protected: i64) -> Result<bool> {
    let raw: u64 = tx.query_row("SELECT COALESCE((SELECT SUM(raw_bytes) FROM sessions),0)+COALESCE((SELECT SUM(size) FROM documents),0)",[],|row|row.get(0))?;
    let pages: u64 = tx.pragma_query_value(None, "page_count", |row| row.get(0))?;
    let free_pages: u64 = tx.pragma_query_value(None, "freelist_count", |row| row.get(0))?;
    let page_size: u64 = tx.pragma_query_value(None, "page_size", |row| row.get(0))?;
    let mut total = raw.saturating_add(pages.saturating_sub(free_pages).saturating_mul(page_size));
    if total <= cap {
        return Ok(false);
    }
    let mut evicted = false;
    let mut sessions = tx.prepare("SELECT id,raw_path,raw_bytes,text_bytes FROM sessions WHERE ended=1 AND raw_evicted=0 AND
        (raw_bytes>0 OR EXISTS(SELECT 1 FROM documents WHERE session_id=sessions.id AND origin='collected'))
        ORDER BY (needs_summary=1 AND summary_failures<3 AND COALESCE(ended_at,last_activity)>=?1),COALESCE(ended_at,last_activity),id")?;
    let sessions = sessions
        .query_map([protected], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, u64>(2)?,
                row.get::<_, u64>(3)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (id, path, bytes, text_bytes) in sessions {
        if total <= cap {
            break;
        }
        evicted = true;
        crate::engine::queue_file_removal(tx, &path)?;
        // Approximate pages freed by the record text and trigram index during this pass.
        total = total
            .saturating_sub(bytes.saturating_add(text_bytes.saturating_mul(4)))
            .max(page_size);
        store::delete_records(tx, &id)?;
        let mut docs = tx.prepare(
            "SELECT rel_path,size FROM documents WHERE session_id=?1 AND origin='collected'",
        )?;
        for doc in docs.query_map([&id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, u64>(1)?))
        })? {
            let (path, size) = doc?;
            crate::engine::queue_file_removal(tx, &path)?;
            total = total.saturating_sub(size).max(page_size);
        }
        tx.execute(
            "DELETE FROM documents WHERE session_id=?1 AND origin='collected'",
            [&id],
        )?;
        tx.execute("DELETE FROM writes WHERE session_id=?1", [&id])?;
        store::refresh_document_bytes(tx, &id)?;
        tx.execute(
            "UPDATE sessions SET raw_evicted=1,evicted_before=1,raw_bytes=0,raw_members=0,
            record_count=0,text_bytes=0,updated_at=MAX(?2,updated_at+1) WHERE id=?1",
            params![id, now_ms()],
        )?;
    }
    let mut docs = tx.prepare("SELECT id,rel_path,size,session_id FROM documents WHERE origin='saved' OR session_id IS NULL ORDER BY updated_at,id")?;
    let docs = docs
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, u64>(2)?,
                row.get::<_, Option<String>>(3)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (id, path, size, session) in docs {
        if total <= cap {
            break;
        }
        evicted = true;
        tx.execute("DELETE FROM documents WHERE id=?1", [id])?;
        if let Some(session) = session {
            store::refresh_document_bytes(tx, &session)?;
        }
        crate::engine::queue_file_removal(tx, &path)?;
        total = total.saturating_sub(size).max(page_size);
    }
    Ok(evicted)
}

fn update_session(tx: &rusqlite::Transaction<'_>, session: &SessionRow, time: i64) -> Result<()> {
    if let (Some(cwd), Some(remote)) = (&session.cwd, &session.remote_key) {
        tx.execute(
            "INSERT INTO project_remotes(host_id,cwd,remote_key) VALUES(?1,?2,?3)
            ON CONFLICT(host_id,cwd) DO UPDATE SET remote_key=excluded.remote_key",
            params![session.host_id, cwd, remote],
        )?;
        tx.execute(
            "UPDATE sessions SET project=?3 WHERE host_id=?1 AND cwd=?2 AND remote_key IS NULL",
            params![session.host_id, cwd, remote],
        )?;
    }
    let project = if let Some(key) = &session.remote_key {
        Some(key.clone())
    } else if let Some(cwd) = &session.cwd {
        tx.query_row(
            "SELECT remote_key FROM project_remotes WHERE host_id=?1 AND cwd=?2",
            params![session.host_id, cwd],
            |r| r.get(0),
        )
        .optional()?
        .or_else(|| Some(cwd.clone()))
    } else {
        session.project.clone()
    };
    tx.execute("UPDATE sessions SET project=:project,cwd=:cwd,git_branch=:branch,remote_key=:remote,title=:title,title_custom=:custom,
        first_user=:first,started_at=:started,ended_at=:end,last_activity=:activity,ended=:ended,needs_summary=:summary,
        summary_failures=:failures,needs_draft=:draft,draft_failures=:draft_failures,raw_evicted=:evicted,
        raw_bytes=:bytes,raw_members=:members,record_count=:count,text_bytes=:text,updated_at=MAX(updated_at+1,:time) WHERE id=:id",
        named_params!{":project":project,":cwd":session.cwd,":branch":session.git_branch,":remote":session.remote_key,":title":session.title,
            ":custom":session.title_custom,":first":session.first_user,":started":session.started_at,":end":session.ended_at,
            ":activity":session.last_activity,":ended":session.ended,":summary":session.needs_summary,":failures":session.summary_failures,
            ":draft":session.needs_draft,":draft_failures":session.draft_failures,":evicted":session.raw_evicted,
            ":bytes":session.raw_bytes,":members":session.raw_members,":count":session.record_count,
            ":text":session.text_bytes,":time":time,":id":session.id})?;
    Ok(())
}

struct ParsedLine {
    session_id: String,
    subagent: Option<String>,
    parsed: LineResult,
}

struct PreparedRecord {
    record: rawfiles::RawRecord,
    part: u64,
    text: String,
    hash: String,
}

struct PreparedWrite {
    path: String,
    content: Option<String>,
    ts: i64,
}

struct PreparedSession {
    id: String,
    session: SessionRow,
    existed: bool,
    base_raw_bytes: u64,
    base_raw_members: u64,
    base_record_count: u64,
    base_updated_at: i64,
    records: Vec<PreparedRecord>,
    writes: Vec<PreparedWrite>,
    member: Vec<u8>,
    new_raw_bytes: u64,
    new_raw_members: u64,
}

fn consume_line(
    row: &mut CursorRow,
    context: &mut ParseContext,
    line: &str,
    batch: &mut Vec<ParsedLine>,
    bytes: &mut usize,
    agent: AgentKind,
) {
    row.line = row.line.saturating_add(1);
    let parsed = parsers::parse_line(agent, line, row.line, context);
    if let Some(meta) = &parsed.meta {
        if meta.skip {
            row.kind = "skip".into();
            return;
        }
        if agent == AgentKind::Codex {
            if let Some(parent) = meta
                .parent_session_id
                .as_deref()
                .filter(|parent| Some(*parent) != meta.agent_session_id.as_deref())
            {
                row.kind = "sub".into();
                row.subagent = meta.agent_session_id.clone().or_else(|| {
                    row.session_id
                        .as_ref()
                        .and_then(|id| id.rsplit('/').next())
                        .map(str::to_owned)
                });
                row.session_id = Some(session_key(&row.host_id, agent, parent));
            } else if let Some(id) = meta.agent_session_id.as_deref().filter(|_| row.line <= 2) {
                row.session_id = Some(session_key(&row.host_id, agent, id));
            }
        }
    }
    if parsed.records.is_empty() && parsed.writes.is_empty() && parsed.meta.is_none() {
        return;
    }
    if let Some(id) = &row.session_id {
        *bytes = bytes.saturating_add(line.len());
        batch.push(ParsedLine {
            session_id: id.clone(),
            subagent: row.subagent.clone(),
            parsed,
        });
    }
}

fn snapshot_current(db: &rusqlite::Connection, row: &SessionRow) -> Result<bool> {
    Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM sessions WHERE id=?1 AND updated_at=?2 AND record_count=?3 AND ended=0
        AND NOT EXISTS(SELECT 1 FROM cursors WHERE session_id=?1 AND kind!='skip' AND offset<size))",
        params![row.id,row.updated_at,row.record_count],|r|r.get(0))?)
}

fn cursor_stamp(cursor: Option<&CursorRow>) -> Option<(u64, u64, i64, Option<u64>)> {
    cursor.map(|cursor| (cursor.offset, cursor.line, cursor.updated_at, cursor.inode))
}

struct FileTarget {
    agent: AgentKind,
    id: String,
    subagent: Option<String>,
}

fn classify(agent: AgentKind, path: &str, root: &str) -> Option<FileTarget> {
    let path = path.replace('\\', "/");
    let root = root.replace('\\', "/");
    let root_name = root.trim_end_matches('/').rsplit('/').next()?;
    let relative = path.rsplit_once(&format!("/{root_name}/"))?.1;
    let (id, subagent) = match agent {
        AgentKind::Claude => {
            let pieces = relative.split('/').collect::<Vec<_>>();
            match pieces.as_slice() {
                [_, file] => (file.strip_suffix(".jsonl")?, None),
                [_, id, "subagents", file] => (*id, Some(file.strip_suffix(".jsonl")?.to_owned())),
                _ => return None,
            }
        }
        AgentKind::Codex => {
            if !re!(r"^(?:\d{4}/\d{2}/\d{2}/)?[^/]+\.jsonl$").is_match(relative) {
                return None;
            }
            let basename = relative.rsplit('/').next()?.strip_suffix(".jsonl")?;
            let id = re!(r"(?i)[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$")
                .find(basename)
                .map_or(basename, |m| m.as_str());
            (id, None)
        }
    };
    if id.is_empty() {
        return None;
    }
    Some(FileTarget {
        agent,
        id: id.into(),
        subagent,
    })
}

fn tail_of(text: &str) -> String {
    let start = text.char_indices().rev().nth(31).map_or(0, |(i, _)| i);
    text[start..].into()
}

fn session_key(host: &str, agent: AgentKind, id: &str) -> String {
    format!("{host}/{}/{id}", agent.as_str())
}

fn safe_segment(value: &str) -> String {
    let segment = value
        .trim_start_matches('.')
        .chars()
        .take(120)
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_') {
                ch
            } else {
                '_'
            }
        })
        .collect::<String>();
    let segment = segment.trim_end_matches('.');
    if segment.is_empty() {
        "_".into()
    } else if reserved_name(segment) {
        format!("_{segment}")
    } else {
        segment.into()
    }
}

fn safe_inode(inode: Option<u64>) -> Option<u64> {
    inode.filter(|number| *number <= 9_007_199_254_740_991)
}

fn remote_key(value: &str) -> Option<String> {
    let value = value.trim();
    let (host, path) = if let Some((_, tail)) = value.split_once("://") {
        let (authority, path) = tail.split_once('/')?;
        let host = authority.rsplit('@').next()?.split(':').next()?;
        (host, path.split(['?', '#']).next()?)
    } else {
        let (authority, path) = value.split_once(':')?;
        let host = authority.rsplit('@').next()?;
        if host.contains(['/', '\\']) || host.chars().any(char::is_whitespace) {
            return None;
        }
        (host, path)
    };
    let path = path.trim_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    (!host.is_empty() && !path.is_empty()).then(|| format!("{}/{path}", host.to_ascii_lowercase()))
}

fn preclip(text: &str) -> std::borrow::Cow<'_, str> {
    let size = 64 * 1024;
    if text.len() <= 2 * size + 1024 {
        return text.into();
    }
    format!(
        "{}\n{}",
        &text[..text.floor_char_boundary(size)],
        &text[text.ceil_char_boundary(text.len() - size)..]
    )
    .into()
}

fn redact_clip(redactor: &crate::redactor::Redactor, text: &str, limit: usize) -> String {
    clip_middle(
        &redactor.redact(&preclip(text)),
        limit,
        limit / 2,
        text.len(),
    )
}

fn is_document(path: &str) -> bool {
    path.rsplit(['/', '\\'])
        .next()
        .and_then(|name| name.rsplit_once('.'))
        .is_some_and(|(_, extension)| {
            matches!(
                extension.to_ascii_lowercase().as_str(),
                "md" | "markdown"
                    | "mdx"
                    | "txt"
                    | "rst"
                    | "adoc"
                    | "asciidoc"
                    | "org"
                    | "csv"
                    | "tsv"
                    | "html"
                    | "htm"
                    | "log"
                    | "tex"
            )
        })
}

fn is_missing(error: &str) -> bool {
    re!(r"(?i)ENOENT|no such file|not exist|不存在|没有这个文件").is_match(error)
}

fn is_unreachable(error: &str) -> bool {
    re!(r"(?i)connection (?:refused|closed|reset|timed out)|not connected|unreachable|offline|ETIMEDOUT|ECONNREFUSED|未连接|无法连接|离线").is_match(error)
}

fn expand_home(path: &str) -> Result<PathBuf> {
    if let Some(relative) = path.strip_prefix("~/") {
        let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
            .ok_or_else(|| Error::Unavailable("Home directory is unavailable".into()))?;
        Ok(PathBuf::from(home).join(relative))
    } else {
        Ok(PathBuf::from(path))
    }
}

fn list_local(root: &Path, since: Option<i64>) -> Result<(Vec<RemoteEntry>, bool)> {
    if !root.exists() {
        return Ok((Vec::new(), false));
    }
    let mut entries = Vec::new();
    for item in WalkDir::new(root).follow_links(false) {
        let item = item.map_err(std::io::Error::other)?;
        if !item.file_type().is_file()
            || item.path().extension().is_none_or(|value| value != "jsonl")
        {
            continue;
        }
        let meta = item.metadata().map_err(std::io::Error::other)?;
        let mtime_ms = mtime(meta.modified());
        if since.is_some_and(|since| mtime_ms < since) {
            continue;
        }
        entries.push(RemoteEntry {
            path: item.path().to_string_lossy().into_owned(),
            size: meta.len(),
            mtime_ms,
            #[cfg(unix)]
            inode: safe_inode(Some(meta.ino())),
            #[cfg(not(unix))]
            inode: None,
            is_dir: false,
        });
        if entries.len() >= 20_000 {
            return Ok((entries, true));
        }
    }
    Ok((entries, false))
}

fn read_local(path: &Path, offset: u64, max: usize) -> Result<RemoteReadResult> {
    let mut file = File::open(path)?;
    let meta = file.metadata()?;
    file.seek(SeekFrom::Start(offset))?;
    let mut bytes = Vec::with_capacity(meta.len().saturating_sub(offset).min(max as u64) as usize);
    file.take(max as u64).read_to_end(&mut bytes)?;
    let data = String::from_utf8(bytes).unwrap_or_else(|error| text_of(error.as_bytes()));
    let bytes_read = data.len() as u64;
    Ok(RemoteReadResult {
        data,
        bytes_read,
        size: meta.len(),
        mtime_ms: mtime(meta.modified()),
        #[cfg(unix)]
        inode: safe_inode(Some(meta.ino())),
        #[cfg(not(unix))]
        inode: None,
        eof: offset.saturating_add(bytes_read) >= meta.len(),
    })
}

/// Text of the same length as `bytes`, so positions in the file stay right: a byte that is no text
/// becomes `?`. A character cut at the end is left out, for the next read to return whole.
fn text_of(bytes: &[u8]) -> String {
    let mut text = String::with_capacity(bytes.len());
    let mut chunks = bytes.utf8_chunks().peekable();
    while let Some(chunk) = chunks.next() {
        text.push_str(chunk.valid());
        let cut = chunks.peek().is_none()
            && std::str::from_utf8(chunk.invalid()).is_err_and(|error| error.error_len().is_none());
        if !cut {
            text.extend(std::iter::repeat_n('?', chunk.invalid().len()));
        }
    }
    text
}

fn mtime(modified: std::io::Result<SystemTime>) -> i64 {
    modified
        .ok()
        .and_then(|stamp| stamp.duration_since(UNIX_EPOCH).ok())
        .and_then(|elapsed| i64::try_from(elapsed.as_millis()).ok())
        .unwrap_or(0)
}

// Compatibility identifier for legacy record fingerprints and collected document IDs.
// SHA-1 here identifies content in the existing index and is never used for authentication.
fn sha1_short(text: &str) -> String {
    let mut state = [
        0x67452301u32,
        0xefcdab89,
        0x98badcfe,
        0x10325476,
        0xc3d2e1f0,
    ];
    let bytes = text.as_bytes();
    let (blocks, remainder) = bytes.as_chunks::<64>();
    for block in blocks {
        sha1_block(&mut state, block);
    }
    let length = if remainder.len() < 56 { 64 } else { 128 };
    let mut ending = [0u8; 128];
    ending[..remainder.len()].copy_from_slice(remainder);
    ending[remainder.len()] = 0x80;
    ending[length - 8..length].copy_from_slice(&(bytes.len() as u64 * 8).to_be_bytes());
    for chunk in ending[..length].as_chunks::<64>().0 {
        sha1_block(&mut state, chunk);
    }
    format!("{:08x}{:08x}", state[0], state[1])
}

fn sha1_block(state: &mut [u32; 5], bytes: &[u8; 64]) {
    let mut words = [0u32; 80];
    for (word, part) in words.iter_mut().zip(bytes.as_chunks::<4>().0) {
        *word = u32::from_be_bytes(*part);
    }
    for index in 16..80 {
        words[index] =
            (words[index - 3] ^ words[index - 8] ^ words[index - 14] ^ words[index - 16])
                .rotate_left(1);
    }
    let [mut a, mut b, mut c, mut d, mut e] = *state;
    for (index, word) in words.into_iter().enumerate() {
        let (f, k) = match index {
            0..=19 => ((b & c) | (!b & d), 0x5a827999),
            20..=39 => (b ^ c ^ d, 0x6ed9eba1),
            40..=59 => ((b & c) | (b & d) | (c & d), 0x8f1bbcdc),
            _ => (b ^ c ^ d, 0xca62c1d6),
        };
        let t = a
            .rotate_left(5)
            .wrapping_add(f)
            .wrapping_add(e)
            .wrapping_add(k)
            .wrapping_add(word);
        (a, b, c, d, e) = (t, a, b.rotate_left(30), c, d);
    }
    for (state, word) in state.iter_mut().zip([a, b, c, d, e]) {
        *state = state.wrapping_add(word);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::RawStore;

    #[test]
    fn transcript_listing_and_read_agree_on_file_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.jsonl");
        fs::write(&path, "{}\n").unwrap();
        let chunk = read_local(&path, 0, 3).unwrap();
        let (entries, _) = list_local(dir.path(), Some(chunk.mtime_ms)).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].size, chunk.size);
        assert_eq!(entries[0].mtime_ms, chunk.mtime_ms);
        assert_eq!(entries[0].inode, chunk.inode);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn collection_yields_while_another_storage_job_holds_the_engine() {
        let dir = tempfile::tempdir().unwrap();
        let module = KnowledgeModule::open(
            crate::KnowledgeOptions::new(dir.path(), "test-key"),
            None,
            None,
        )
        .unwrap();
        let (locked, acquired) = tokio::sync::oneshot::channel();
        let (release, wait) = std::sync::mpsc::channel();
        let other = module.clone();
        let writer = tokio::spawn(async move {
            other
                .with_engine(move |_| {
                    locked.send(()).unwrap();
                    // The timeout makes a regression fail instead of deadlocking the test.
                    wait.recv_timeout(std::time::Duration::from_secs(3))
                        .unwrap();
                    Ok(())
                })
                .await
                .unwrap();
        });
        acquired.await.unwrap();
        let mut collecting = std::pin::pin!(module.collect(None));
        tokio::select! {
            biased;
            _ = &mut collecting => panic!("collection bypassed the engine lock"),
            () = std::future::ready(()) => release.send(()).unwrap(),
        }
        writer.await.unwrap();
        collecting.await.unwrap();
    }

    #[test]
    fn prepared_raw_member_is_durable_before_cursor_commit() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("raw/session.jsonl.gz");
        let record = rawfiles::RawRecord {
            ts: 1,
            role: "user".into(),
            text: "prepared outside transaction".into(),
            source: rawfiles::RecordSource {
                path: "transcript".into(),
                line: 1,
            },
            ..rawfiles::RawRecord::default()
        };
        let member = rawfiles::prepare_records([&record]).unwrap();
        let committed = rawfiles::append_prepared(&path, 0, &member).unwrap();
        assert_eq!(
            rawfiles::iter_records(&path, Some(committed))
                .unwrap()
                .collect::<Result<Vec<_>>>()
                .unwrap(),
            [record]
        );

        let mut database = RawStore::open(":memory:").unwrap();
        let previous = CursorRow {
            host_id: "host".into(),
            path: "transcript".into(),
            agent: "claude".into(),
            kind: "main".into(),
            offset: 10,
            line: 1,
            updated_at: 20,
            inode: Some(7),
            ..CursorRow::default()
        };
        database
            .transaction(|tx| store::save_cursor(tx, &previous))
            .unwrap();
        let changed = CursorRow {
            offset: 11,
            ..previous.clone()
        };
        let stored = store::cursor(database.connection(), "host", "transcript")
            .unwrap()
            .unwrap();
        assert_ne!(cursor_stamp(Some(&stored)), cursor_stamp(Some(&changed)));
    }
}
