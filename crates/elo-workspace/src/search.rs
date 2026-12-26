use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{File, Metadata, OpenOptions};
use std::io::{self, BufReader};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::traits::RemoteCommandRunnerApi;
use rusqlite::{Connection, OptionalExtension, Row, params, params_from_iter};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use tokio::sync::Semaphore;
use tokio::task::{JoinSet, spawn_blocking};
use walkdir::WalkDir;

use crate::{command_stdout, host_id, protocol_error, python_command, read_bounded_line};

pub const REMOTE_SEARCH_SCRIPT: &str = include_str!("remote_session_search.py");
const MAX_QUERY: usize = 512;
const MAX_LIMIT: usize = 100;
const MAX_MESSAGES: usize = 25_000;
const MAX_MESSAGE_CHARS: usize = 20_000;
const CANDIDATES: usize = 2_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SearchAgent {
    Claude,
    Codex,
}

impl SearchAgent {
    fn as_str(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
        }
    }

    fn from_sql(value: String) -> rusqlite::Result<Self> {
        match value.as_str() {
            "claude" => Ok(Self::Claude),
            "codex" => Ok(Self::Codex),
            _ => Err(rusqlite::Error::InvalidQuery),
        }
    }
}

fn default_agents() -> Vec<SearchAgent> {
    vec![SearchAgent::Claude, SearchAgent::Codex]
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    User,
    Assistant,
}

impl Role {
    fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Assistant => "assistant",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        match value {
            "user" => Some(Self::User),
            "assistant" => Some(Self::Assistant),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMessage {
    pub role: Role,
    pub at: Option<i64>,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDocument {
    pub agent: SearchAgent,
    pub session_id: String,
    pub path: String,
    pub cwd: Option<String>,
    pub title: String,
    pub created: Option<i64>,
    pub updated: Option<i64>,
    pub messages: Vec<SessionMessage>,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SearchSort {
    #[default]
    Relevance,
    Newest,
}

fn default_limit() -> usize {
    50
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchQuery {
    #[serde(default)]
    pub query: String,
    #[serde(default = "default_agents")]
    pub agents: Vec<SearchAgent>,
    #[serde(default)]
    pub sort: SearchSort,
    #[serde(default = "default_limit")]
    pub limit: usize,
}

impl Default for SearchQuery {
    fn default() -> Self {
        Self {
            query: String::new(),
            agents: default_agents(),
            sort: SearchSort::default(),
            limit: default_limit(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SnippetPart {
    pub text: String,
    #[serde(rename = "match", default)]
    pub matched: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub source: String,
    pub agent: SearchAgent,
    pub session_id: String,
    pub path: String,
    pub cwd: Option<String>,
    pub title: String,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
    pub message_count: u64,
    pub role: Option<Role>,
    pub at: Option<String>,
    pub snippet: Vec<SnippetPart>,
    pub score: f64,
    pub anchor: Option<String>,
    #[serde(skip)]
    updated: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct HostSearchResult {
    pub source: String,
    pub hits: Vec<SearchHit>,
    pub truncated: bool,
    pub error: Option<CoreError>,
}

#[derive(Debug, Serialize)]
pub struct SearchResult {
    pub hosts: Vec<HostSearchResult>,
    pub hits: Vec<SearchHit>,
    pub truncated: bool,
}

pub struct LocalSessionIndex {
    db: Connection,
    last_refresh: Option<Refresh>,
}

struct Refresh {
    roots: Vec<TranscriptRoot>,
    finished: Instant,
    partial: bool,
}

const SCHEMA: &str = "
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS search_sessions (
        rowid INTEGER PRIMARY KEY, agent TEXT NOT NULL, session_id TEXT NOT NULL,
        path TEXT NOT NULL, cwd TEXT, title TEXT NOT NULL, title_folded TEXT NOT NULL,
        created INTEGER, updated INTEGER, message_count INTEGER NOT NULL,
        UNIQUE(agent, path)
    );
    CREATE INDEX IF NOT EXISTS search_sessions_recent ON search_sessions(agent, updated DESC);
    CREATE TABLE IF NOT EXISTS search_messages (
        rowid INTEGER PRIMARY KEY, session INTEGER NOT NULL REFERENCES search_sessions(rowid) ON DELETE CASCADE,
        role TEXT NOT NULL, at INTEGER, body TEXT NOT NULL, folded TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS search_messages_session ON search_messages(session);
    CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
        folded, content='search_messages', content_rowid='rowid', tokenize='trigram case_sensitive 1'
    );
    CREATE TRIGGER IF NOT EXISTS search_messages_add AFTER INSERT ON search_messages BEGIN
        INSERT INTO search_fts(rowid, folded) VALUES(new.rowid, new.folded);
    END;
    CREATE TRIGGER IF NOT EXISTS search_messages_delete AFTER DELETE ON search_messages BEGIN
        INSERT INTO search_fts(search_fts, rowid, folded) VALUES('delete', old.rowid, old.folded);
    END;
    CREATE TABLE IF NOT EXISTS search_files (
        agent TEXT NOT NULL, path TEXT NOT NULL, fingerprint TEXT NOT NULL,
        PRIMARY KEY(agent, path)
    );
";

impl LocalSessionIndex {
    pub fn open(path: impl AsRef<Path>) -> CoreResult<Self> {
        let path = path.as_ref();
        let mut options = OpenOptions::new();
        options.read(true).write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        match options.open(path) {
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                let metadata = std::fs::symlink_metadata(path).map_err(search_io)?;
                if !metadata.is_file() {
                    return Err(CoreError::forbidden("Unsafe local session index path"));
                }
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    if metadata.permissions().mode() & 0o077 != 0 {
                        return Err(CoreError::forbidden(
                            "Local session index must have private permissions",
                        ));
                    }
                }
            }
            Err(error) => return Err(search_io(error)),
        }
        let db = Connection::open(path).map_err(db_error)?;
        db.pragma_update(None, "journal_mode", "WAL")
            .map_err(db_error)?;
        Self::from_connection(db)
    }

    pub fn in_memory() -> CoreResult<Self> {
        Self::from_connection(Connection::open_in_memory().map_err(db_error)?)
    }

    fn from_connection(db: Connection) -> CoreResult<Self> {
        db.busy_timeout(Duration::from_secs(2)).map_err(db_error)?;
        db.execute_batch(SCHEMA).map_err(db_error)?;
        Ok(Self {
            db,
            last_refresh: None,
        })
    }

    pub fn replace_session(&mut self, document: &SessionDocument) -> CoreResult<()> {
        if !valid_session_id(&document.session_id)
            || document.path.is_empty()
            || document.messages.len() > MAX_MESSAGES
            || document.path.contains('\0')
        {
            return Err(CoreError::invalid_argument("Invalid session document"));
        }
        self.replace(document.agent, &document.path, Some(document), None)
    }

    pub fn remove_session(&mut self, agent: SearchAgent, path: &str) -> CoreResult<()> {
        self.replace(agent, path, None, None)
    }

    fn replace(
        &mut self,
        agent: SearchAgent,
        path: &str,
        document: Option<&SessionDocument>,
        fingerprint: Option<&str>,
    ) -> CoreResult<()> {
        let tx = self.db.transaction().map_err(db_error)?;
        let agent = agent.as_str();
        tx.execute(
            "DELETE FROM search_sessions WHERE agent=? AND path=?",
            params![agent, path],
        )
        .map_err(db_error)?;
        tx.execute(
            "DELETE FROM search_files WHERE agent=? AND path=?",
            params![agent, path],
        )
        .map_err(db_error)?;
        if let Some(document) = document {
            let title: String = document.title.chars().take(400).collect();
            tx.execute("INSERT INTO search_sessions(agent, session_id, path, cwd, title, title_folded, created, updated, message_count)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", params![agent, document.session_id, path, document.cwd,
                    title, title.to_lowercase(), document.created, document.updated, document.messages.len()]).map_err(db_error)?;
            let id = tx.last_insert_rowid();
            let mut insert = tx.prepare_cached("INSERT INTO search_messages(session, role, at, body, folded) VALUES (?, ?, ?, ?, ?)")
                .map_err(db_error)?;
            for message in &document.messages {
                let body: String = message
                    .text
                    .trim()
                    .chars()
                    .take(MAX_MESSAGE_CHARS)
                    .collect();
                if !body.is_empty() {
                    insert
                        .execute(params![
                            id,
                            message.role.as_str(),
                            message.at,
                            body,
                            body.to_lowercase()
                        ])
                        .map_err(db_error)?;
                }
            }
        }
        if let Some(fingerprint) = fingerprint {
            tx.execute(
                "INSERT INTO search_files(agent, path, fingerprint) VALUES (?, ?, ?)",
                params![agent, path, fingerprint],
            )
            .map_err(db_error)?;
        }
        tx.commit().map_err(db_error)
    }

    pub fn search(&self, source: &str, query: &SearchQuery) -> CoreResult<HostSearchResult> {
        let limit = query.limit.clamp(1, MAX_LIMIT);
        let terms = query_terms(&query.query);
        // A deferred read transaction keeps candidate row IDs and their messages
        // in the same snapshot when another connection refreshes the database.
        let tx = self.db.unchecked_transaction().map_err(db_error)?;
        let mut hits = Vec::new();
        let mut truncated = false;
        let agents: Vec<_> = default_agents()
            .into_iter()
            .filter(|agent| query.agents.contains(agent))
            .collect();
        if terms.is_empty() {
            let filter = agent_filter(&agents);
            let sql = format!(
                "SELECT {} FROM search_sessions s WHERE {filter} AND s.message_count > 0
                ORDER BY s.updated DESC, s.rowid DESC",
                HIT_COLUMNS
            );
            let mut statement = tx.prepare(&sql).map_err(db_error)?;
            let mut rows = statement.query([]).map_err(db_error)?;
            let mut seen = HashSet::new();
            while let Some(row) = rows.next().map_err(db_error)? {
                let hit = read_hit(row, source, 0.0).map_err(db_error)?;
                if !seen.insert((hit.agent, hit.session_id.clone())) {
                    continue;
                }
                if hits.len() == limit {
                    truncated = true;
                    break;
                }
                hits.push(hit);
            }
        } else {
            let (mut picks, cut) = message_matches(&tx, &agents, &terms).map_err(db_error)?;
            truncated |= cut;
            if picks.is_empty() && terms.len() > 1 {
                let mut combined: HashMap<i64, (usize, f64, Pick)> = HashMap::new();
                for term in &terms {
                    let (found, cut) = message_matches(&tx, &agents, std::slice::from_ref(term))
                        .map_err(db_error)?;
                    truncated |= cut;
                    for (session, pick) in found {
                        let entry = combined.entry(session).or_insert((0, 0.0, pick));
                        entry.0 += 1;
                        entry.1 += pick.score;
                        if pick.score > entry.2.score {
                            entry.2 = pick;
                        }
                    }
                }
                let all = combined.values().any(|entry| entry.0 == terms.len());
                picks = combined
                    .into_iter()
                    .filter_map(|(session, (count, total, mut pick))| {
                        if all && count != terms.len() {
                            return None;
                        }
                        if all {
                            pick.score = total;
                        }
                        Some((session, pick))
                    })
                    .collect();
            }
            let (titles, cut) = title_matches(&tx, &agents, &terms).map_err(db_error)?;
            truncated |= cut;
            for id in titles {
                let pick = picks.entry(id).or_insert(Pick {
                    message: None,
                    score: 0.0,
                });
                pick.score = pick.score * 1.2 + 0.5;
            }
            let sql = format!(
                "SELECT {} FROM search_sessions s WHERE s.rowid=?",
                HIT_COLUMNS
            );
            let mut sessions = tx.prepare_cached(&sql).map_err(db_error)?;
            let mut ranked = Vec::new();
            for (session, pick) in picks {
                let hit = sessions
                    .query_row([session], |row| read_hit(row, source, pick.score))
                    .map_err(db_error)?;
                ranked.push((hit, pick.message));
            }
            ranked.sort_by(|(left, _), (right, _)| sort_hits(left, right, query.sort));
            let mut messages = tx
                .prepare_cached("SELECT role, at, body FROM search_messages WHERE rowid=?")
                .map_err(db_error)?;
            let mut seen = HashSet::new();
            for (mut hit, message) in ranked {
                if !seen.insert((hit.agent, hit.session_id.clone())) {
                    continue;
                }
                if hits.len() == limit {
                    truncated = true;
                    break;
                }
                if let Some(message) = message {
                    let (role, at, body): (String, Option<i64>, String) = messages
                        .query_row([message], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
                        .map_err(db_error)?;
                    hit.role = Role::parse(&role);
                    hit.at = iso(at);
                    hit.snippet = snippet(&body, &terms);
                }
                hits.push(hit);
            }
        }
        tx.commit().map_err(db_error)?;
        Ok(HostSearchResult {
            source: source.into(),
            hits,
            truncated,
            error: None,
        })
    }

    // Run under the index mutex so queued keystrokes share a single walk. A
    // budget-limited pass must still mark every result in this window partial.
    fn refresh_for_query(&mut self, roots: &[TranscriptRoot]) -> CoreResult<bool> {
        if let Some(last) = &self.last_refresh
            && last.roots == roots
            && last.finished.elapsed() < Duration::from_secs(2)
        {
            return Ok(last.partial);
        }
        Ok(self.refresh(roots, Duration::from_secs(2))?.partial)
    }

    /// Explicit search.index calls always force a refresh, even within the query window.
    pub fn refresh(&mut self, roots: &[TranscriptRoot], budget: Duration) -> CoreResult<IndexPass> {
        self.last_refresh = None;
        let pass = self.scan(roots, budget)?;
        self.last_refresh = Some(Refresh {
            roots: roots.to_vec(),
            finished: Instant::now(),
            partial: pass.partial,
        });
        Ok(pass)
    }

    fn scan(&mut self, roots: &[TranscriptRoot], budget: Duration) -> CoreResult<IndexPass> {
        let end = Instant::now() + budget.min(Duration::from_secs(120));
        let mut pass = IndexPass::default();
        let mut visited = 0;
        for root in roots {
            match std::fs::metadata(&root.path) {
                Ok(metadata) if metadata.is_dir() => {}
                Err(error) if error.kind() != io::ErrorKind::NotFound => {
                    pass.failed += 1;
                    continue;
                }
                _ => {
                    pass.removed += self.remove_missing(root, &HashSet::new())?;
                    continue;
                }
            }
            let mut complete = true;
            let mut seen = HashSet::new();
            let file_limit = 50_000;
            for entry in WalkDir::new(&root.path)
                .follow_links(false)
                .sort_by_file_name()
            {
                if Instant::now() >= end || visited == file_limit {
                    pass.partial = true;
                    return Ok(pass);
                }
                let entry = match entry {
                    Ok(entry) => entry,
                    Err(_) => {
                        complete = false;
                        pass.failed += 1;
                        continue;
                    }
                };
                if !entry.file_type().is_file()
                    || entry.path().extension().is_none_or(|ext| ext != "jsonl")
                {
                    continue;
                }
                visited += 1;
                let Some(path) = entry.path().to_str() else {
                    complete = false;
                    pass.failed += 1;
                    continue;
                };
                seen.insert(path.to_owned());
                match self.refresh_file(root.agent, entry.path(), path, end) {
                    Ok(true) => pass.indexed += 1,
                    Ok(false) => {}
                    Err(error) if error.code == ErrorCode::Timeout => {
                        pass.partial = true;
                        return Ok(pass);
                    }
                    Err(error) if error.code == ErrorCode::DatabaseError => return Err(error),
                    Err(_) => pass.failed += 1,
                }
            }
            if complete {
                pass.removed += self.remove_missing(root, &seen)?;
            }
        }
        Ok(pass)
    }

    fn remove_missing(
        &mut self,
        root: &TranscriptRoot,
        seen: &HashSet<String>,
    ) -> CoreResult<usize> {
        let mut lookup = self
            .db
            .prepare("SELECT path FROM search_files WHERE agent=?")
            .map_err(db_error)?;
        let paths = lookup
            .query_map([root.agent.as_str()], |row| row.get::<_, String>(0))
            .map_err(db_error)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(db_error)?;
        drop(lookup);
        let mut removed = 0;
        for path in paths {
            if Path::new(&path).starts_with(&root.path) && !seen.contains(&path) {
                self.remove_session(root.agent, &path)?;
                removed += 1;
            }
        }
        Ok(removed)
    }

    fn refresh_file(
        &mut self,
        agent: SearchAgent,
        path: &Path,
        textual_path: &str,
        deadline: Instant,
    ) -> CoreResult<bool> {
        let file = File::open(path).map_err(search_io)?;
        let stamp = fingerprint(&file.metadata().map_err(search_io)?)?;
        let previous: Option<String> = self
            .db
            .query_row(
                "SELECT fingerprint FROM search_files WHERE agent=? AND path=?",
                params![agent.as_str(), textual_path],
                |row| row.get(0),
            )
            .optional()
            .map_err(db_error)?;
        if previous.as_deref() == Some(&stamp) {
            return Ok(false);
        }
        let document = parse_transcript(agent, path, BufReader::new(&file), deadline)?;
        let current = fingerprint(&std::fs::metadata(path).map_err(search_io)?)?;
        if stamp != current {
            return Err(CoreError::retryable(
                ErrorCode::Conflict,
                "Transcript changed during indexing",
            ));
        }
        self.replace(agent, textual_path, document.as_ref(), Some(&stamp))?;
        Ok(true)
    }
}

fn fingerprint(metadata: &Metadata) -> CoreResult<String> {
    let modified = metadata
        .modified()
        .map_err(search_io)?
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(format!(
            "{}:{}:{}:{}:{}:{}",
            metadata.len(),
            modified.as_nanos(),
            metadata.dev(),
            metadata.ino(),
            metadata.ctime(),
            metadata.ctime_nsec()
        ))
    }
    #[cfg(not(unix))]
    {
        let created = metadata
            .created()
            .ok()
            .and_then(|stamp| stamp.duration_since(UNIX_EPOCH).ok());
        Ok(format!(
            "{}:{}:{created:?}",
            metadata.len(),
            modified.as_nanos()
        ))
    }
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexPass {
    pub indexed: usize,
    pub removed: usize,
    pub failed: usize,
    pub partial: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TranscriptRoot {
    pub agent: SearchAgent,
    pub path: PathBuf,
}

pub fn transcript_roots(home: &Path) -> Vec<TranscriptRoot> {
    let claude = std::env::var_os("CLAUDE_CONFIG_DIR")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".claude"));
    let codex = std::env::var_os("CODEX_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".codex"));
    vec![
        TranscriptRoot {
            agent: SearchAgent::Claude,
            path: claude.join("projects"),
        },
        TranscriptRoot {
            agent: SearchAgent::Codex,
            path: codex.join("sessions"),
        },
        TranscriptRoot {
            agent: SearchAgent::Codex,
            path: codex.join("archived_sessions"),
        },
    ]
}

fn valid_session_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn parse_transcript(
    agent: SearchAgent,
    path: &Path,
    mut reader: impl io::BufRead,
    deadline: Instant,
) -> CoreResult<Option<SessionDocument>> {
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("");
    let fallback = if agent == SearchAgent::Codex && stem.starts_with("rollout-") {
        stem.get(stem.len().saturating_sub(36)..).unwrap_or(stem)
    } else {
        stem
    };
    let mut document = SessionDocument {
        agent,
        session_id: fallback.into(),
        path: path.to_string_lossy().into(),
        cwd: None,
        title: String::new(),
        created: None,
        updated: None,
        messages: Vec::new(),
    };
    let mut configured_title = None;
    let mut ai_title = None;
    let mut codex_meta = false;
    let mut line = Vec::new();
    let mut message_bytes = 0;
    while let Some(allowed) =
        read_bounded_line(&mut reader, &mut line, 4 * 1024 * 1024).map_err(search_io)?
    {
        if Instant::now() >= deadline {
            return Err(CoreError::retryable(
                ErrorCode::Timeout,
                "Transcript indexing budget reached",
            ));
        }
        if !allowed {
            continue;
        }
        let Ok(value) = serde_json::from_slice::<Value>(&line) else {
            continue;
        };
        let kind = value["type"].as_str().unwrap_or("");
        let payload = &value["payload"];
        let (role, content, cwd) = match agent {
            SearchAgent::Claude => {
                if value["isSidechain"] == true {
                    continue;
                }
                if let Some(id) = value["sessionId"]
                    .as_str()
                    .filter(|id| valid_session_id(id))
                {
                    document.session_id = id.into();
                }
                if kind == "custom-title" {
                    configured_title = value["customTitle"].as_str().map(title);
                }
                if kind == "ai-title" {
                    ai_title = value["aiTitle"].as_str().map(title);
                }
                (
                    Role::parse(kind).filter(|_| value["isMeta"] != true),
                    &value["message"]["content"],
                    value["cwd"].as_str(),
                )
            }
            SearchAgent::Codex => {
                if kind == "session_meta" && !codex_meta {
                    codex_meta = true;
                    let thread = payload["thread_source"]
                        .as_str()
                        .or(payload["threadSource"].as_str());
                    let source = &payload["source"];
                    if thread != Some("user")
                        && (matches!(
                            thread,
                            Some("subagent" | "guardian_review" | "memory_consolidation")
                        ) || matches!(source.as_str(), Some("subagent" | "internal"))
                            || source.get("subagent").is_some()
                            || source.get("internal").is_some())
                    {
                        return Ok(None);
                    }
                    if let Some(id) = payload["id"].as_str().filter(|id| valid_session_id(id)) {
                        document.session_id = id.into();
                    }
                    configured_title = ["title", "thread_name", "threadName"]
                        .into_iter()
                        .find_map(|key| payload[key].as_str().map(title));
                    if let Some(cwd) = payload["cwd"].as_str() {
                        document.cwd = Some(cwd.into());
                    }
                }
                let role = if kind == "response_item" && payload["type"] == "message" {
                    payload["role"].as_str().and_then(Role::parse)
                } else {
                    None
                };
                (role, &payload["content"], payload["cwd"].as_str())
            }
        };
        if document.cwd.is_none() {
            document.cwd = cwd.map(str::to_owned);
        }
        let Some(role) = role else {
            continue;
        };
        let body = message_text(content);
        if body.is_empty() || (role == Role::User && injected(&body)) {
            continue;
        }
        let at = value["timestamp"]
            .as_str()
            .and_then(|stamp| OffsetDateTime::parse(stamp, &Rfc3339).ok())
            .map(OffsetDateTime::unix_timestamp);
        if let Some(at) = at {
            document.created = Some(document.created.map_or(at, |old| old.min(at)));
            document.updated = Some(document.updated.map_or(at, |old| old.max(at)));
        }
        if role == Role::User && document.title.is_empty() {
            document.title = title(&body);
        }
        // Retain the newest content within the per-transcript bound when a
        // conversation contains thousands of turns or bulky assistant output.
        if document.messages.len() >= MAX_MESSAGES || message_bytes + body.len() > 32 * 1024 * 1024
        {
            let count = document.messages.len() / 8;
            for old in document.messages.drain(..count) {
                message_bytes -= old.text.len();
            }
        }
        message_bytes += body.len();
        document.messages.push(SessionMessage {
            role,
            at,
            text: body,
        });
    }
    document.title = configured_title
        .filter(|name| !name.is_empty())
        .or(ai_title.filter(|name| !name.is_empty()))
        .unwrap_or(document.title);
    Ok(
        (valid_session_id(&document.session_id) && !document.messages.is_empty())
            .then_some(document),
    )
}

fn message_text(content: &Value) -> String {
    let mut body = String::new();
    if let Some(text) = content.as_str() {
        return text.trim().chars().take(MAX_MESSAGE_CHARS).collect();
    }
    let Some(blocks) = content.as_array() else {
        return body;
    };
    for block in blocks {
        if matches!(
            block["type"].as_str(),
            Some("input_text" | "output_text" | "text")
        ) && let Some(text) = block["text"].as_str()
        {
            if !body.is_empty() {
                body.push('\n');
            }
            body.extend(text.trim().chars().take(MAX_MESSAGE_CHARS));
            if body.len() >= MAX_MESSAGE_CHARS {
                break;
            }
        }
    }
    body.trim().chars().take(MAX_MESSAGE_CHARS).collect()
}

fn injected(value: &str) -> bool {
    let lead: String = value
        .chars()
        .take(256)
        .collect::<String>()
        .to_ascii_lowercase();
    [
        "# agents.md instructions",
        "<environment_context>",
        "<permissions instructions>",
        "<collaboration_mode>",
        "<system-reminder>",
        "<command-name>",
        "<local-command-caveat>",
    ]
    .iter()
    .any(|prefix| lead.starts_with(prefix))
}

fn title(text: &str) -> String {
    text.split_whitespace()
        .take(400)
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(400)
        .collect()
}

fn db_error(_: rusqlite::Error) -> CoreError {
    CoreError::new(
        ErrorCode::DatabaseError,
        "Could not read or update the local session index",
    )
}

fn search_io(_: io::Error) -> CoreError {
    CoreError::new(
        ErrorCode::IoError,
        "Could not read the transcript or open the session index",
    )
}

fn iso(epoch: Option<i64>) -> Option<String> {
    OffsetDateTime::from_unix_timestamp(epoch?)
        .ok()?
        .format(&Rfc3339)
        .ok()
}

const HIT_COLUMNS: &str =
    "s.agent, s.session_id, s.path, s.cwd, s.title, s.created, s.updated, s.message_count";

fn read_hit(row: &Row<'_>, source: &str, score: f64) -> rusqlite::Result<SearchHit> {
    let updated = row.get(6)?;
    Ok(SearchHit {
        source: source.into(),
        agent: SearchAgent::from_sql(row.get(0)?)?,
        session_id: row.get(1)?,
        path: row.get(2)?,
        cwd: row.get(3)?,
        title: row.get(4)?,
        created_at: iso(row.get(5)?),
        updated_at: iso(updated),
        message_count: row.get(7)?,
        role: None,
        at: None,
        snippet: Vec::new(),
        score,
        updated,
        anchor: None,
    })
}

fn query_terms(query: &str) -> Vec<String> {
    let text = query.chars().take(MAX_QUERY).collect::<String>();
    let mut remaining = text.trim_start();
    let mut terms = Vec::new();
    while !remaining.is_empty() && terms.len() < 12 {
        let first = remaining.chars().next().expect("nonempty query");
        let closing = matches!(first, '\'' | '"')
            .then(|| remaining[1..].find(first))
            .flatten();
        let (term, rest) = if let Some(end) = closing {
            (
                remaining[1..1 + end]
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" "),
                &remaining[end + 2..],
            )
        } else {
            let end = remaining
                .find(char::is_whitespace)
                .unwrap_or(remaining.len());
            (remaining[..end].to_owned(), &remaining[end..])
        };
        let term = term.to_lowercase();
        if !term.is_empty() && !terms.contains(&term) {
            terms.push(term);
        }
        remaining = rest.trim_start();
    }
    terms
}

fn agent_filter(agents: &[SearchAgent]) -> &'static str {
    match agents {
        [] => "0",
        [SearchAgent::Claude] => "s.agent='claude'",
        [SearchAgent::Codex] => "s.agent='codex'",
        _ => "1",
    }
}

#[derive(Clone, Copy)]
struct Pick {
    message: Option<i64>,
    score: f64,
}

fn message_matches(
    db: &Connection,
    agents: &[SearchAgent],
    terms: &[String],
) -> rusqlite::Result<(HashMap<i64, Pick>, bool)> {
    let (long, short): (Vec<_>, Vec<_>) = terms.iter().partition(|term| term.chars().count() >= 3);
    let mut values = Vec::new();
    let fts = if long.is_empty() {
        "1"
    } else {
        let phrase = long
            .iter()
            .map(|term| format!("\"{}\"", term.replace('"', "\"\"")))
            .collect::<Vec<_>>()
            .join(" AND ");
        values.push(phrase);
        "search_fts MATCH ?"
    };
    let filter = agent_filter(agents);
    let from = if long.is_empty() {
        "search_messages m"
    } else {
        "search_fts JOIN search_messages m ON m.rowid=search_fts.rowid"
    };
    let rank = if long.is_empty() {
        "0.0"
    } else {
        "-bm25(search_fts)"
    };
    let mut sql = format!(
        "SELECT m.session, m.rowid, m.role, {rank}
        FROM {from} JOIN search_sessions s ON s.rowid=m.session WHERE {filter} AND {fts}"
    );
    for term in short {
        sql.push_str(" AND instr(m.folded, ?) > 0");
        values.push(term.clone());
    }
    sql.push_str(" ORDER BY s.updated DESC, m.rowid DESC LIMIT 20001");
    let mut statement = db.prepare(&sql)?;
    let mut rows = statement.query(params_from_iter(values))?;
    let mut picks: HashMap<i64, Pick> = HashMap::new();
    let mut read = 0;
    while let Some(row) = rows.next()? {
        let session = row.get(0)?;
        if read == 20_000 || (picks.len() == CANDIDATES && !picks.contains_key(&session)) {
            return Ok((picks, true));
        }
        read += 1;
        let rank: f64 = row.get(3)?;
        let weight = if row.get::<_, String>(2)? == "user" {
            1.5
        } else {
            1.0
        };
        let pick = Pick {
            message: Some(row.get(1)?),
            score: weight * (1.0 + rank),
        };
        let previous = picks.entry(session).or_insert(pick);
        if pick.score > previous.score {
            *previous = pick;
        }
    }
    Ok((picks, false))
}

fn title_matches(
    db: &Connection,
    agents: &[SearchAgent],
    terms: &[String],
) -> rusqlite::Result<(Vec<i64>, bool)> {
    let filter = agent_filter(agents);
    let mut sql =
        format!("SELECT s.rowid FROM search_sessions s WHERE {filter} AND s.message_count>0");
    for _ in terms {
        sql.push_str(" AND instr(s.title_folded, ?) > 0");
    }
    sql.push_str(" ORDER BY s.updated DESC, s.rowid DESC LIMIT 2001");
    let mut statement = db.prepare(&sql)?;
    let mut ids = statement
        .query_map(params_from_iter(terms), |row| row.get(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let cut = ids.len() > CANDIDATES;
    ids.truncate(CANDIDATES);
    Ok((ids, cut))
}

fn sort_hits(left: &SearchHit, right: &SearchHit, sort: SearchSort) -> std::cmp::Ordering {
    let newer = right.updated.cmp(&left.updated);
    let score = right.score.total_cmp(&left.score);
    let order = match sort {
        SearchSort::Newest => newer.then(score),
        SearchSort::Relevance => score.then(newer),
    };
    order
        .then_with(|| left.source.cmp(&right.source))
        .then_with(|| left.session_id.cmp(&right.session_id))
        .then_with(|| left.path.cmp(&right.path))
}

fn snippet(body: &str, terms: &[String]) -> Vec<SnippetPart> {
    let mut folded = String::new();
    let mut offsets = Vec::new();
    for (index, ch) in body.char_indices() {
        offsets.push((folded.len(), index));
        folded.extend(ch.to_lowercase());
    }
    offsets.push((folded.len(), body.len()));
    let locate = |index: usize| offsets.partition_point(|(offset, _)| *offset < index);
    let center = terms
        .iter()
        .filter_map(|term| folded.find(term))
        .min()
        .map_or(0, locate);
    let mut ranges = Vec::new();
    let begin = center.saturating_sub(60);
    let end = (begin + 280).min(offsets.len() - 1);
    for term in terms {
        for (index, _) in folded.match_indices(term) {
            let left = locate(index).max(begin);
            let right = locate(index + term.len()).min(end);
            if left < right {
                ranges.push((left, right));
            }
        }
    }
    ranges.sort_unstable();
    let slice = |from: usize, to: usize| body[offsets[from].1..offsets[to].1].to_owned();
    let mut parts: Vec<SnippetPart> = Vec::new();
    let mut position = begin;
    for (left, right) in ranges {
        if right <= position {
            continue;
        }
        if left > position {
            parts.push(SnippetPart {
                text: slice(position, left),
                matched: false,
            });
        }
        if let Some(last) = parts.last_mut().filter(|last| last.matched) {
            last.text.push_str(&slice(left.max(position), right));
        } else {
            parts.push(SnippetPart {
                text: slice(left.max(position), right),
                matched: true,
            });
        }
        position = right;
    }
    if end > position {
        parts.push(SnippetPart {
            text: slice(position, end),
            matched: false,
        });
    }
    parts
}

#[derive(Debug, Deserialize)]
struct RemoteAnswer {
    v: u8,
    error: Option<String>,
    hits: Option<Vec<RemoteHit>>,
    #[serde(default)]
    truncated: bool,
}

#[derive(Debug, Deserialize)]
struct RemoteHit {
    agent: SearchAgent,
    id: String,
    path: String,
    cwd: Option<String>,
    title: String,
    created: Option<i64>,
    updated: Option<i64>,
    messages: u64,
    role: Option<Role>,
    at: Option<i64>,
    snippet: Option<Vec<(String, u8)>>,
    score: f64,
    anchor: Option<String>,
}

impl RemoteHit {
    fn into_hit(self, source: &str) -> Option<SearchHit> {
        if !valid_session_id(&self.id) || self.path.is_empty() {
            return None;
        }
        Some(SearchHit {
            source: source.into(),
            agent: self.agent,
            session_id: self.id,
            path: self.path.chars().take(4096).collect(),
            cwd: self.cwd.map(|text| text.chars().take(4096).collect()),
            title: self.title.chars().take(400).collect(),
            created_at: iso(self.created),
            updated_at: iso(self.updated),
            message_count: self.messages,
            role: self.role,
            at: iso(self.at),
            snippet: self
                .snippet
                .unwrap_or_default()
                .into_iter()
                .take(64)
                .map(|(text, matched)| SnippetPart {
                    text: text.chars().take(2_000).collect(),
                    matched: matched == 1,
                })
                .collect(),
            score: self.score,
            updated: self.updated,
            anchor: self
                .anchor
                .filter(|anchor| anchor.len() <= 256 && !anchor.chars().any(char::is_control)),
        })
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchRequest {
    /// Omitted hosts mean the configured local host. An empty list searches no sources.
    pub host_ids: Option<Vec<String>>,
    #[serde(flatten)]
    pub query: SearchQuery,
}

#[derive(Clone)]
pub struct SearchService {
    runner: Arc<dyn RemoteCommandRunnerApi>,
    local_host: String,
    local: Arc<Mutex<LocalSessionIndex>>,
    roots: Arc<Vec<TranscriptRoot>>,
    fanout: Arc<Semaphore>,
}

impl SearchService {
    pub fn new(
        runner: Arc<dyn RemoteCommandRunnerApi>,
        local_host: impl Into<String>,
        local: LocalSessionIndex,
    ) -> Self {
        let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" });
        let roots = home
            .map(|home| transcript_roots(Path::new(&home)))
            .unwrap_or_default();
        Self {
            runner,
            local_host: local_host.into(),
            local: Arc::new(Mutex::new(local)),
            roots: Arc::new(roots),
            fanout: Arc::new(Semaphore::new(8)),
        }
    }

    pub fn with_roots(mut self, roots: Vec<TranscriptRoot>) -> Self {
        self.roots = Arc::new(roots);
        self
    }

    pub async fn refresh_local(&self, budget: Duration) -> CoreResult<IndexPass> {
        let local = self.local.clone();
        let roots = self.roots.clone();
        spawn_blocking(move || {
            local
                .lock()
                .map_err(|_| CoreError::internal("Local index lock failed"))?
                .refresh(&roots, budget)
        })
        .await
        .map_err(|_| CoreError::internal("Local index task failed"))?
    }

    async fn search_host(&self, host: &str, query: SearchQuery) -> CoreResult<HostSearchResult> {
        if host == self.local_host {
            let local = self.local.clone();
            let roots = self.roots.clone();
            let host = host.to_owned();
            return spawn_blocking(move || {
                let mut local = local
                    .lock()
                    .map_err(|_| CoreError::internal("Local index lock failed"))?;
                let partial = local.refresh_for_query(&roots)?;
                let mut result = local.search(&host, &query)?;
                result.truncated |= partial;
                Ok(result)
            })
            .await
            .map_err(|_| CoreError::internal("Local index task failed"))?;
        }
        let req = python_command(
            host,
            REMOTE_SEARCH_SCRIPT,
            json!({
                "v": 1, "op": "search", "query": query.query.chars().take(MAX_QUERY).collect::<String>(),
                "agents": query.agents, "sort": query.sort, "limit": query.limit, "seconds": 3, "querySeconds": 8,
            }),
            26_000,
        )?;
        let output = self
            .runner
            .exec_command(req)
            .await
            .map_err(|err| CoreError::new(err.code, "Remote search command failed"))?;
        let output = command_stdout(output, "Remote search command failed")?;
        let line = output
            .split(|&byte| byte == b'\n')
            .rev()
            .find(|line| !line.iter().all(u8::is_ascii_whitespace))
            .ok_or_else(|| protocol_error("Remote search returned no result"))?;
        let answer: RemoteAnswer = serde_json::from_slice(line)
            .map_err(|_| protocol_error("Invalid remote search response"))?;
        if answer.v != 1 {
            return Err(protocol_error("Unsupported remote search protocol"));
        }
        if let Some(error) = answer.error {
            let code = match error.as_str() {
                "busy" => ErrorCode::Conflict,
                "no-sqlite" => ErrorCode::Unavailable,
                "unsafe" => ErrorCode::Forbidden,
                "write" | "index" => ErrorCode::DatabaseError,
                _ => ErrorCode::ProtocolError,
            };
            return Err(CoreError::new(code, "Remote session search failed"));
        }
        let hits = answer
            .hits
            .ok_or_else(|| protocol_error("Remote search omitted its results"))?;
        let truncated = answer.truncated || hits.len() > query.limit;
        Ok(HostSearchResult {
            source: host.into(),
            hits: hits
                .into_iter()
                .take(query.limit)
                .filter(|hit| query.agents.contains(&hit.agent))
                .filter_map(|hit| hit.into_hit(host))
                .collect(),
            truncated,
            error: None,
        })
    }

    pub async fn search(&self, request: SearchRequest) -> CoreResult<SearchResult> {
        let hosts = request
            .host_ids
            .unwrap_or_else(|| vec![self.local_host.clone()]);
        if hosts.len() > 64 {
            return Err(CoreError::invalid_argument("Too many session search hosts"));
        }
        let mut query = request.query;
        query.limit = query.limit.clamp(1, MAX_LIMIT);
        query.agents = default_agents()
            .into_iter()
            .filter(|agent| query.agents.contains(agent))
            .collect();
        let mut lanes = JoinSet::new();
        for host in hosts.into_iter().collect::<std::collections::BTreeSet<_>>() {
            host_id(&host)?;
            let service = self.clone();
            let query = query.clone();
            lanes.spawn(async move {
                let _permit = service.fanout.acquire().await;
                service
                    .search_host(&host, query)
                    .await
                    .unwrap_or_else(|error| HostSearchResult {
                        source: host,
                        hits: Vec::new(),
                        truncated: false,
                        error: Some(error),
                    })
            });
        }
        let mut hosts = BTreeMap::new();
        while let Some(result) = lanes.join_next().await {
            let result = result.map_err(|_| CoreError::internal("Search host task failed"))?;
            hosts.insert(result.source.clone(), result);
        }
        let mut ranked: Vec<_> = hosts
            .values()
            .flat_map(|host| host.hits.iter().enumerate())
            .collect();
        ranked.sort_by(|(left_rank, left), (right_rank, right)| {
            match query.sort {
                SearchSort::Newest => sort_hits(left, right, query.sort),
                // Each index has its own BM25 score distribution, so merge by rank within each source.
                SearchSort::Relevance => left_rank
                    .cmp(right_rank)
                    .then_with(|| right.updated.cmp(&left.updated))
                    .then_with(|| left.source.cmp(&right.source)),
            }
        });
        let truncated = ranked.len() > query.limit || hosts.values().any(|host| host.truncated);
        let hits = ranked
            .into_iter()
            .take(query.limit)
            .map(|(_, hit)| hit.clone())
            .collect();
        Ok(SearchResult {
            hosts: hosts.into_values().collect(),
            hits,
            truncated,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn query_burst_reuses_pass_including_partial_status_until_expiry_or_explicit_refresh() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test-session.jsonl");
        let roots = [TranscriptRoot {
            agent: SearchAgent::Claude,
            path: dir.path().into(),
        }];
        let mut index = LocalSessionIndex::in_memory().unwrap();
        let query = SearchQuery {
            query: "needle".into(),
            ..Default::default()
        };
        let hits =
            |index: &mut LocalSessionIndex| index.search("local", &query).unwrap().hits.len();
        std::fs::write(
            &path,
            r#"{"type":"user","sessionId":"test-session","message":{"content":"needle"}}"#,
        )
        .unwrap();
        assert!(index.refresh(&roots, Duration::ZERO).unwrap().partial);
        assert!(index.refresh_for_query(&roots).unwrap());
        assert_eq!(hits(&mut index), 0);
        assert_eq!(
            index
                .refresh(&roots, Duration::from_secs(2))
                .unwrap()
                .indexed,
            1
        );
        std::fs::remove_file(path).unwrap();
        assert!(!index.refresh_for_query(&roots).unwrap());
        assert_eq!(hits(&mut index), 1);
        index.last_refresh.as_mut().unwrap().finished -= Duration::from_secs(3);
        assert!(!index.refresh_for_query(&roots).unwrap());
        assert_eq!(hits(&mut index), 0);
    }
}
