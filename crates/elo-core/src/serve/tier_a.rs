//! Local, bounded projections of agent identities, titles and JSONL. A phone can select
//! an indexed session, never supply a transcript path or a tmux target.
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{Read, Seek, SeekFrom};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use elo_mobile::handlers::{OpenedEntry, approvals::MobileApprovals, sha256_hex};
use elo_mobile::relay::uplink_uds::effective_uid;
use elo_mobile::server::{gateway_timestamp, gateway_timestamp_nanos};
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};
use tokio::sync::Mutex;

use super::tier_f::Files;
use super::tier_t::{chat_host::ChatHost, terminal_command};
use crate::io_error;

const PAGE: u64 = 1024 * 1024;
const TAIL: u64 = PAGE / 4;
const EXCERPT_BYTES: usize = 6 * 1024;
const BIND_MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);
type Stamp = (SystemTime, u64, u64, u64);

#[derive(Default)]
struct Index {
    completed: Option<Instant>,
    items: Arc<Vec<Transcript>>,
    codex_stamp: Option<Stamp>,
    codex_titles: HashMap<String, String>,
}

pub(super) struct Agents {
    pub(super) chat_host: ChatHost,
    home: PathBuf,
    scope: Option<Files>,
    cache: Mutex<Index>,
    pub approvals: Arc<MobileApprovals>,
}

struct Pane {
    active_session: Option<String>,
    id: String,
    transcript: String,
    state: String,
    writable: bool,
}

#[derive(Clone)]
enum Source {
    Jsonl(PathBuf),
    SummaryOnly,
    // A later turn or a deletion invalidates a queued or in-flight summary.
    Chat(Arc<AtomicBool>),
}

#[derive(Clone)]
pub(super) struct Transcript {
    pub(super) agent: &'static str,
    source: Source,
    native: String,
    pub(super) id: String,
    pub(super) cwd: String,
    pub(super) canonical_cwd: Option<PathBuf>,
    pub(super) updated: i64,
    stamp: Stamp,
    pub(super) native_title: Option<String>,
    pub(super) rule_title: String,
    pub(super) content_hash: String,
    pub(super) excerpt: String,
}

fn invalid() -> CoreError {
    CoreError::invalid_argument("invalid agent request")
}

fn stale() -> CoreError {
    CoreError::new(ErrorCode::Conflict, "agent session or prompt changed")
}

pub(super) fn session_id(input: &Value) -> CoreResult<&str> {
    input["sessionId"]
        .as_str()
        .or(input["sessionID"].as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(invalid)
}

impl Agents {
    pub fn new(home: PathBuf, approvals: Arc<MobileApprovals>, scope: Option<Files>) -> Self {
        Self {
            chat_host: ChatHost::new(&home),
            home,
            scope,
            approvals,
            cache: Mutex::default(),
        }
    }

    pub(super) async fn index(&self) -> Arc<Vec<Transcript>> {
        let mut cache = self.cache.lock().await;
        if cache
            .completed
            .is_some_and(|at| at.elapsed() < Duration::from_secs(2))
        {
            return cache.items.clone();
        }
        let home = self.home.clone();
        let scope = self.scope.clone();
        let mut index = std::mem::take(&mut *cache);
        *cache = tokio::task::spawn_blocking(move || {
            index.refresh_codex(&home);
            index.items = Arc::new(discover(&home, scope.as_ref(), &index));
            index.completed = Some(Instant::now());
            index
        })
        .await
        .unwrap_or_default();
        cache.items.clone()
    }

    pub async fn invalidate(&self) {
        self.cache.lock().await.completed = None;
    }

    pub(super) async fn antigravity_titles(&self, rows: &[Value]) -> HashMap<String, String> {
        let ids: HashSet<_> = rows
            .iter()
            .filter_map(agent_identity)
            .filter(|(agent, _)| *agent == "antigravity")
            .map(|(_, id)| id.to_owned())
            .collect();
        if ids.is_empty() {
            return HashMap::new();
        }
        let home = self.home.clone();
        tokio::task::spawn_blocking(move || read_antigravity_titles(&home, ids))
            .await
            .unwrap_or_default()
    }

    pub async fn qualify(&self, key: String) -> Option<String> {
        if qualified_id(&key).is_some() {
            return Some(key);
        }
        let index = self.index().await;
        find(&index, &key).map(|pos| index[pos].id.clone())
    }

    pub async fn resume(&self, id: &str) -> CoreResult<(&'static str, String, String)> {
        let index = self.index().await;
        let t =
            &index[find(&index, id).ok_or_else(|| CoreError::not_found("unknown transcript"))?];
        if !Path::new(&t.cwd).is_absolute() {
            return Err(invalid());
        }
        Ok((t.agent, t.native.clone(), t.cwd.clone()))
    }

    pub async fn project(&self, rows: &mut Vec<Value>) -> Arc<Vec<Transcript>> {
        let tmux = rows
            .iter()
            .any(|r| r["id"].as_str().is_some_and(|id| id.starts_with("tmux:")));
        let (index, panes) = tokio::join!(self.index(), async {
            if tmux { self.panes().await } else { vec![] }
        });
        for row in rows.iter_mut() {
            let id = row["id"].as_str().unwrap_or_default();
            let mut matches = panes
                .iter()
                .filter(|p| p.active_session.as_deref() == Some(id));
            if let Some(pane) = matches.next()
                && matches.next().is_none()
            {
                if !pane.state.is_empty() {
                    row["state"] = json!(pane.state);
                }
                if let Some((agent, native)) = pane.transcript.split_once(':') {
                    row["agentType"] = json!(agent);
                    row["agentSessionID"] = json!(native);
                }
            }
        }
        bind_daemons(rows, &index, &panes).await;
        let pending = self.approvals.list();
        let lookup = |id: &str| Self::pending_card(&pending, id);
        let mut live = HashSet::new();
        for row in rows.iter_mut() {
            let bound = binding(row);
            let mut card = row["id"].as_str().and_then(lookup);
            if let Some(pos) = bound.as_deref().and_then(|key| find(&index, key)) {
                let t = &index[pos];
                live.insert(pos);
                row["agentType"] = json!(t.agent);
                row["agentSessionID"] = json!(t.native);
                row["title"] = json!(t.title());
                if row["directory"]
                    .as_str()
                    .is_none_or(|dir| matches!(dir, "" | "~"))
                {
                    row["directory"] = json!(t.cwd);
                }
                if row["lastActivityAtMs"]
                    .as_i64()
                    .is_none_or(|ms| ms < t.updated)
                {
                    row["lastActivityAtMs"] = json!(t.updated);
                    row["lastActivityAt"] = json!(gateway_timestamp(t.updated));
                }
                card = card.or_else(|| lookup(&t.id));
            }
            if let Some(key) = bound {
                card = card.or_else(|| lookup(&key));
            }
            add_card(row, card);
        }
        // History belongs in mobile:agent-history. Only an unresolved approval
        // needs a standalone row, even when it is deep in the index.
        for (pos, t) in index.iter().enumerate() {
            if live.contains(&pos) {
                continue;
            }
            let Some(card) = lookup(&t.id) else { continue };
            let mut row = json!({"id":t.id,"remoteSessionID":t.id,"kind":"tmux","agentType":t.agent,
                "agentSessionID":t.native,"name":format!("{} · {}",t.agent,t.native), "title":t.title(),
                "directory":t.cwd,"lastActivityAt":gateway_timestamp(t.updated),"lastActivityAtMs":t.updated});
            add_card(&mut row, Some(card));
            rows.push(row);
        }
        index
    }

    fn card(&self, session: &str) -> Option<Value> {
        Self::pending_card(&self.approvals.list(), session)
    }

    fn pending_card(pending: &Value, session: &str) -> Option<Value> {
        let mut card = pending
            .as_array()?
            .iter()
            .find(|v| v["sessionId"] == session)?
            .clone();
        // A UUID-derived, JSON-safe sequence prevents a stale decision from
        // resolving the next pending card for this session, even after restart.
        let id = card["id"].as_str()?.replace('-', "");
        let seq = u64::from_str_radix(&id[..13], 16).ok()?;
        card["permissionSeq"] = json!(seq);
        card["open"] = json!(true);
        card["canAnswer"] = json!(true);
        if !card["input"].is_null() && !card["input"].is_string() {
            card["input"] = json!(card["input"].to_string());
        }
        Some(card)
    }

    pub async fn approval(
        &self,
        input: &Value,
        decide: bool,
        bound: Option<&str>,
    ) -> CoreResult<Value> {
        let id = session_id(input)?;
        // Recheck the active pane on every decision. A validated hook takes
        // precedence over a transcript whose native ID matches the tmux name.
        let pane = if id.starts_with("tmux:") {
            self.pane(id).await?
        } else {
            None
        };
        let transcript = pane.as_ref().map(|p| p.transcript.as_str()).or(bound);
        let card = self
            .card(id)
            .or_else(|| transcript.and_then(|key| self.card(key)));
        if !decide {
            return Ok(card.unwrap_or_else(|| json!({"open":false})));
        }
        let allowed = input["approve"].as_bool().ok_or_else(invalid)?;
        let card = card
            .filter(|v| v["permissionSeq"] == input["permissionSeq"])
            .ok_or_else(stale)?;
        self.approvals
            .resolve(&json!({"id":card["id"],"allowed":allowed}))?;
        Ok(json!({"sent":true,"resolved":true}))
    }

    // Moshi hooks atomically publish a transcript identity keyed by pane.
    // Never trust transcript_path in a hook. Match its ID to our own index,
    // and require the live PID so tmux pane number reuse cannot redirect text.
    async fn panes(&self) -> Vec<Pane> {
        let mut cmd = terminal_command("tmux");
        cmd.kill_on_drop(true).args(["list-panes","-a","-F",
            "#{pane_id}\t#{pane_pid}\t#{window_active}\t#{pane_active}\t#{pane_in_mode}\t#{pane_current_command}\t#{@moshi_state}\t#{session_name}"]);
        let Ok(Ok(result)) = tokio::time::timeout(Duration::from_secs(2), cmd.output()).await
        else {
            return vec![];
        };
        if !result.status.success() {
            return vec![];
        }
        let state = self.home.join(".moshi/state");
        tokio::task::spawn_blocking(move || {
            let mut found = Vec::new();
            for row in String::from_utf8_lossy(&result.stdout).lines().take(256) {
                let fields = row.split('\t').collect::<Vec<_>>();
                let [pane, pid, window, active, mode, command, status, name] = fields.as_slice()
                else {
                    continue;
                };
                let Some(number) = pane.strip_prefix('%').and_then(|s| s.parse::<u32>().ok())
                else {
                    continue;
                };
                let Ok(pid) = pid.parse::<u32>() else {
                    continue;
                };
                let key = format!("pane-{number}.transcript.json");
                let Some((agent, sid)) = hook_identity(&state.join(key), pid) else {
                    continue;
                };
                let transcript = format!("{agent}:{sid}");
                let writable = *mode == "0"
                    && matches!(*status, "idle" | "")
                    && (*command == agent
                        || *command == "node"
                        || (agent == "claude" && command.starts_with("claude-")));
                found.push(Pane {
                    active_session: (*window == "1" && *active == "1")
                        .then(|| format!("tmux:{name}")),
                    id: format!("%{number}"),
                    transcript,
                    state: status.to_string(),
                    writable,
                });
            }
            found
        })
        .await
        .unwrap_or_default()
    }

    async fn pane(&self, requested: &str) -> CoreResult<Option<Pane>> {
        let mut panes = self.panes().await.into_iter().filter(|pane| {
            if requested.starts_with("tmux:") {
                pane.active_session.as_deref() == Some(requested)
            } else {
                pane.transcript == requested
            }
        });
        let first = panes.next();
        if panes.next().is_some() {
            return Err(stale());
        }
        Ok(first)
    }

    pub async fn chat(&self, input: Value, bound: Option<&str>) -> CoreResult<Value> {
        let id = session_id(&input)?;
        let pane = if id.starts_with("tmux:") {
            self.pane(id).await?
        } else {
            None
        };
        let transcript = pane.as_ref().map_or(bound.unwrap_or(id), |p| &p.transcript);
        let waiting = self.card(id).is_some() || self.card(transcript).is_some();
        let index = self.index().await;
        let Some(pos) = find(&index, transcript) else {
            return Ok(
                json!({"available":false,"reason":"No local transcript for this session","events":[]}),
            );
        };
        let state = if waiting {
            "waiting_permission".to_owned()
        } else {
            pane.map(|p| p.state)
                .filter(|v| !v.is_empty())
                .unwrap_or_else(|| "idle".into())
        };
        if matches!(index[pos].source, Source::SummaryOnly) {
            return Ok(
                json!({"available":false,"reason":"Only a conversation summary is available","events":[]}),
            );
        }
        tokio::task::spawn_blocking(move || index[pos].page(&input, &state))
            .await
            .map_err(|_| stale())?
    }

    pub async fn target(&self, input: &Value, bound: Option<&str>) -> CoreResult<String> {
        let id = session_id(input)?;
        if self.card(id).is_some() || bound.is_some_and(|key| self.card(key).is_some()) {
            return Err(stale());
        }
        let index = self.index().await;
        let mut pane = if id.starts_with("tmux:") {
            self.pane(id).await?
        } else {
            None
        };
        let transcript = pane.as_ref().map_or(bound.unwrap_or(id), |p| &p.transcript);
        if let Some(pos) = find(&index, transcript) {
            let t = &index[pos];
            if self.card(&t.id).is_some() {
                return Err(stale());
            }
            let Source::Jsonl(path) = &t.source else {
                return Err(stale());
            };
            let meta = tokio::fs::symlink_metadata(path)
                .await
                .map_err(|_| stale())?;
            if !meta.is_file()
                || input
                    .get("identity")
                    .is_some_and(|v| v != &t.identity(&meta))
                || input
                    .get("sequence")
                    .is_some_and(|v| v.as_u64() != Some(meta.len()))
            {
                return Err(stale());
            }
            if id.starts_with("daemon:") {
                return Ok(id.to_owned());
            }
            if pane.is_none() && !id.starts_with("tmux:") {
                pane = self.pane(&t.id).await?;
            }
            if let Some(pane) = pane {
                if !pane.writable {
                    return Err(stale());
                }
                return Ok(pane.id);
            }
            // Without hooks, only an explicitly named terminal is eligible.
            if !id.starts_with("tmux:") {
                return Err(CoreError::not_found("no active agent terminal"));
            }
            return Ok(id.to_owned());
        }
        if pane.is_some()
            || input.get("identity").is_some_and(|v| v != "")
            || !["tmux:", "daemon:", "shell:"]
                .iter()
                .any(|prefix| id.starts_with(prefix))
        {
            return Err(stale());
        }
        Ok(id.into())
    }
}

pub(super) fn canonical_agent(name: &str) -> Option<&'static str> {
    match name {
        "claude" => Some("claude"),
        "codex" => Some("codex"),
        "antigravity" | "agy" => Some("antigravity"),
        _ => None,
    }
}

// The hook payload is advisory. Only its identity and the live PTY PID
// are used. In particular, never open the supplied transcript path.
pub(super) fn hook_identity(path: &Path, pid: u32) -> Option<(&'static str, String)> {
    let bytes = super::tier_t::owned_bytes(path, 131072, false).ok()?;
    let meta: Value = serde_json::from_slice(&bytes).ok()?;
    if pid == 0 || meta["panePid"] != pid {
        return None;
    }
    let agent = canonical_agent(meta["agent"].as_str()?)?;
    let sid = [
        "session_id",
        "sessionId",
        "thread_id",
        "conversationId",
        "conversation_id",
    ]
    .iter()
    .find_map(|key| meta["payload"][*key].as_str())
    .filter(|s| !s.is_empty() && s.len() <= 200 && !s.chars().any(char::is_control))?;
    Some((agent, sid.to_owned()))
}

fn add_card(row: &mut Value, card: Option<Value>) {
    if let Some(card) = card {
        row["state"] = json!("waiting_permission");
        row["attentionType"] = json!("permission");
        row["pendingTool"] = card["tool"].clone();
        row["permissionSeq"] = card["permissionSeq"].clone();
        row["approvalId"] = card["id"].clone();
    }
}

fn native_id(row: &Value) -> Option<&str> {
    row["agentSessionID"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn qualified_id(id: &str) -> Option<(&'static str, &str)> {
    let (agent, native) = id.split_once(':')?;
    Some((canonical_agent(agent)?, native))
}

pub(super) fn agent_identity(row: &Value) -> Option<(&'static str, &str)> {
    let agent = canonical_agent(row["agentType"].as_str()?)?;
    let native = native_id(row)?;
    Some(qualified_id(native).unwrap_or((agent, native)))
}

pub(super) fn binding(row: &Value) -> Option<String> {
    // A coincidental tmux display name is not proof of a binding.
    if let Some((agent, native)) = agent_identity(row) {
        return Some(format!("{agent}:{native}"));
    }
    native_id(row).map(str::to_owned)
}

// Resolve every explicit identity first, including PID-checked pane hooks.
// An inactive pane still owns its transcript even though it has no sidebar row.
async fn bind_daemons(rows: &mut [Value], index: &[Transcript], panes: &[Pane]) {
    if index.is_empty() {
        return;
    }
    let mut claimed: HashSet<_> = panes.iter().map(|p| p.transcript.clone()).collect();
    let mut unbound = HashMap::new();
    for (i, row) in rows.iter().enumerate() {
        if let Some(id) = binding(row) {
            claimed.insert(id);
            continue;
        }
        if !row["id"]
            .as_str()
            .is_some_and(|id| id.starts_with("daemon:"))
        {
            continue;
        }
        let Some(dir) = row["directory"]
            .as_str()
            .filter(|dir| Path::new(dir).is_absolute())
        else {
            continue;
        };
        if let Ok(dir) = tokio::fs::canonicalize(dir).await {
            unbound
                .entry(dir)
                .and_modify(|slot| *slot = None)
                .or_insert(Some(i));
        }
    }
    for (dir, slot) in unbound {
        let Some(i) = slot else { continue };
        let row = &mut rows[i];
        let Some(agent @ ("claude" | "codex")) = row["agentType"].as_str() else {
            continue;
        };
        // The index is newest first. Never break a time tie by transcript ID.
        let mut candidates = index.iter().filter(|t| {
            t.agent == agent
                && t.canonical_cwd.as_ref() == Some(&dir)
                && !claimed.contains(&t.id)
                && !claimed.contains(&t.native)
        });
        if let Some(t) = candidates.next()
            && t.stamp.0.elapsed().is_ok_and(|age| age <= BIND_MAX_AGE)
            && candidates
                .next()
                .is_none_or(|next| next.stamp.0 != t.stamp.0)
        {
            row["agentSessionID"] = json!(t.native);
        }
    }
}

fn find(index: &[Transcript], id: &str) -> Option<usize> {
    if let Some(native) = id.strip_prefix("agy:") {
        return index
            .iter()
            .position(|s| s.agent == "antigravity" && s.native == native);
    }
    if let Some(pos) = index.iter().position(|s| s.id == id) {
        return Some(pos);
    }
    let name = id.strip_prefix("tmux:").unwrap_or(id);
    let mut candidates = index.iter().enumerate().filter(|(_, t)| t.native == name);
    let (pos, _) = candidates.next()?;
    candidates.next().is_none().then_some(pos)
}

fn open_transcript(path: &Path) -> CoreResult<OpenedEntry> {
    let parent = path.parent().ok_or_else(invalid)?;
    let name = path.file_name().ok_or_else(invalid)?;
    OpenedEntry::walk(parent, Path::new(name), false)
}

fn file_stamp(meta: &std::fs::Metadata) -> Stamp {
    (
        meta.modified().unwrap_or(UNIX_EPOCH),
        meta.dev(),
        meta.ino(),
        meta.len(),
    )
}

// Read one extra byte to distinguish an incomplete first record from a record
// that happens to begin exactly on the boundary. Never parse a partial prefix.
fn window(entry: &mut OpenedEntry, start: u64, end: u64) -> Option<Vec<u8>> {
    let offset = start.saturating_sub(1);
    entry.file.seek(SeekFrom::Start(offset)).ok()?;
    let mut bytes = Vec::new();
    (&mut entry.file)
        .take(end - offset)
        .read_to_end(&mut bytes)
        .ok()?;
    if start > 0 {
        let skip = bytes.iter().position(|&b| b == b'\n')? + 1;
        bytes.drain(..skip);
    }
    if end < entry.metadata.len() {
        bytes.truncate(bytes.iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1));
    }
    Some(bytes)
}

impl Index {
    fn refresh_codex(&mut self, home: &Path) {
        let Ok(mut entry) = open_transcript(&home.join(".codex/session_index.jsonl")) else {
            self.codex_titles.clear();
            self.codex_stamp = None;
            return;
        };
        let stamp = file_stamp(&entry.metadata);
        if self.codex_stamp == Some(stamp) {
            return;
        }
        self.codex_titles.clear();
        self.codex_stamp = Some(stamp);
        // The index is append-only. Prefer the most recent names on large installs.
        let Some(bytes) = window(&mut entry, stamp.3.saturating_sub(2 * PAGE), stamp.3) else {
            return;
        };
        for line in bytes.split(|&b| b == b'\n') {
            if let Ok(record) = serde_json::from_slice::<Value>(line)
                && let Some(id) = record["id"]
                    .as_str()
                    .filter(|s| !s.is_empty() && s.len() <= 200)
                && let Some(name) = record["thread_name"].as_str()
            {
                if let Some(title) = codex_title(name) {
                    self.codex_titles.insert(id.to_owned(), title);
                } else {
                    self.codex_titles.remove(id);
                }
            }
        }
    }
}

fn clipped(text: &str) -> String {
    let mut chars = text.chars();
    let mut title: String = chars.by_ref().take(80).collect();
    if chars.next().is_some() {
        title.pop();
        title.truncate(title.trim_end().len());
        title.push('…');
    }
    title
}

fn codex_title(mut text: &str) -> Option<String> {
    loop {
        text = text.trim().trim_start_matches('#').trim_start();
        let Some(rest) = text.strip_prefix("Codex Companion Task:") else {
            break;
        };
        text = rest;
    }
    clean_native(text)
}

fn clean_native(text: &str) -> Option<String> {
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let text: String = text.chars().filter(|c| !c.is_control()).collect();
    (!text.trim().is_empty()).then(|| clipped(text.trim()))
}

fn open_antigravity_db(path: &Path) -> Option<Connection> {
    // Resolve platform aliases such as /var -> /private/var before asking
    // SQLite to reject symlinks. Never canonicalize the database file itself.
    let path = path.parent()?.canonicalize().ok()?.join(path.file_name()?);
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || meta.uid() != effective_uid() {
        return None;
    }
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_NO_MUTEX
            | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .ok()?;
    // A busy CLI must not hold up the mobile snapshot. Saved titles still work.
    db.busy_timeout(Duration::ZERO).ok()?;
    Some(db)
}

fn read_antigravity_titles(home: &Path, mut ids: HashSet<String>) -> HashMap<String, String> {
    let env_dir = |name: &str| {
        std::env::var_os(name)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
    };
    let dirs = [
        env_dir("ANTIGRAVITY_HOME"),
        env_dir("GEMINI_CLI_HOME").map(|dir| dir.join("antigravity-cli")),
        env_dir("GEMINI_CONFIG_DIR").map(|dir| dir.join("antigravity-cli")),
        Some(home.join(".gemini/antigravity-cli")),
        Some(home.join(".gemini/antigravity")),
    ];
    let mut titles = HashMap::new();
    for dir in dirs.into_iter().flatten() {
        let Some(db) = open_antigravity_db(&dir.join("conversation_summaries.db")) else {
            continue;
        };
        let Ok(mut query) =
            db.prepare("SELECT title FROM conversation_summaries WHERE conversation_id = ?1")
        else {
            continue;
        };
        // Query only live IDs, once per database. Earlier directories win per conversation.
        ids.retain(|id| {
            let title = query
                .query_row([id], |row| row.get::<_, String>(0))
                .ok()
                .and_then(|text| clean_native(&text));
            if let Some(title) = title {
                titles.insert(format!("antigravity:{id}"), title);
                return false;
            }
            true
        });
        if ids.is_empty() {
            break;
        }
    }
    titles
}

#[derive(Default)]
struct AgySummary {
    title: Option<String>,
    cwd: Option<String>,
    updated: Option<i64>,
    excluded: bool,
}

fn agy_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 200
        && !id.starts_with(['-', '.'])
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
}

fn agy_directory(raw: &str) -> Option<String> {
    let raw = raw.trim();
    let dir = if raw.starts_with("file://") {
        let url = elo_core_net::proxy::parse_pac_url(raw).ok()?;
        url.to_file_path()
            .ok()?
            .into_os_string()
            .into_string()
            .ok()?
    } else {
        raw.to_owned()
    };
    (dir.starts_with('/') && dir.len() <= 4096 && !dir.chars().any(char::is_control)).then_some(dir)
}

fn agy_timestamp(value: &str) -> Option<i64> {
    // The CLI stores SQLite datetimes with a space before the time and
    // microsecond precision. Older builds used epoch seconds or milliseconds.
    let ms = if let Ok(value) = value.parse::<i64>() {
        if value < 10_000_000_000 {
            value.checked_mul(1000)?
        } else {
            value
        }
    } else {
        let iso = value.replacen(' ', "T", 1);
        let ns = gateway_timestamp_nanos(&iso)
            .or_else(|| gateway_timestamp_nanos(&format!("{iso}Z")))?;
        i64::try_from(ns / 1_000_000).ok()?
    };
    (0..=253_402_300_799_999).contains(&ms).then_some(ms)
}

fn agy_summaries(dir: &Path, scope: Option<&Files>) -> HashMap<String, AgySummary> {
    let mut summaries = HashMap::new();
    let Some(db) = open_antigravity_db(&dir.join("conversation_summaries.db")) else {
        return summaries;
    };
    // Only select known scalar columns. In particular never load raw_summary
    // (a potentially large protobuf). Fallbacks cover older CLI schemas.
    let Ok(schema) = db.prepare("SELECT * FROM conversation_summaries LIMIT 0") else {
        return summaries;
    };
    let column = |names: &[&'static str]| {
        names
            .iter()
            .copied()
            .find(|key| schema.column_index(key).is_ok())
            .unwrap_or("NULL")
    };
    let cwd = column(&[
        "workspace_uris",
        "cwd",
        "directory",
        "workspace_uri",
        "workspace_path",
    ]);
    let time = column(&[
        "last_modified_time",
        "updated_at",
        "updated_at_ms",
        "last_user_input_time",
    ]);
    let title = column(&["title"]);
    let parent = column(&["parent_conversation_id"]);
    let nested = column(&["non_top_level", "nesting_depth"]);
    let sql = format!(
        "SELECT conversation_id, substr({title},1,512), substr({cwd},1,8192),
        CAST({time} AS TEXT), coalesce({parent},'') != '' OR coalesce({nested},0) != 0
        FROM conversation_summaries ORDER BY {time} DESC, conversation_id ASC LIMIT 500"
    );
    let Ok(mut query) = db.prepare(&sql) else {
        return summaries;
    };
    let Ok(mut rows) = query.query([]) else {
        return summaries;
    };
    while let Ok(Some(row)) = rows.next() {
        let Ok(id) = row.get::<_, String>(0) else {
            continue;
        };
        if !agy_id(&id) {
            continue;
        }
        let raw = row.get::<_, String>(2).unwrap_or_default();
        let uris = if raw.trim_start().starts_with('[') {
            serde_json::from_str::<Vec<String>>(&raw).unwrap_or_else(|_| vec![String::new()])
        } else if matches!(raw.trim(), "" | "null") {
            vec![]
        } else {
            vec![raw]
        };
        // A conversation may span several workspaces. Reject it if any
        // recorded directory is malformed or outside an explicit root.
        let directories = uris
            .iter()
            .map(|uri| agy_directory(uri))
            .collect::<Option<Vec<_>>>();
        let excluded = directories.as_ref().is_none_or(|dirs| {
            scope.is_some_and(|files| dirs.iter().any(|dir| files.directory(dir).is_err()))
        });
        let cwd = directories.and_then(|dirs| dirs.into_iter().next());
        summaries.insert(
            id,
            AgySummary {
                title: row.get::<_, String>(1).ok().and_then(|s| clean_native(&s)),
                updated: row.get::<_, String>(3).ok().and_then(|s| agy_timestamp(&s)),
                excluded: row.get::<_, bool>(4).unwrap_or(true) || excluded,
                cwd,
            },
        );
    }
    summaries
}

fn discover_antigravity(
    home: &Path,
    scope: Option<&Files>,
    previous: &Index,
    sessions: &mut Vec<Transcript>,
) {
    let dir = home.join(".gemini/antigravity-cli");
    if OpenedEntry::walk(&dir, Path::new(""), true).is_err() {
        return;
    }
    let mut summaries = agy_summaries(&dir, scope);
    let brain = dir.join("brain");
    let mut logs = Vec::new();
    if let Ok(root) = OpenedEntry::walk(&brain, Path::new(""), true)
        && let Ok(entries) = root.children()
    {
        for entry in entries.take(2000).flatten() {
            let Ok(id) = entry.file_name().into_string() else {
                continue;
            };
            if !agy_id(&id)
                || summaries.get(&id).is_some_and(|s| s.excluded)
                || !entry.file_type().is_ok_and(|kind| kind.is_dir())
            {
                continue;
            }
            let folder = brain.join(&id).join(".system_generated/logs");
            for name in ["transcript_full.jsonl", "transcript.jsonl"] {
                let path = folder.join(name);
                if let Ok(meta) = path.symlink_metadata()
                    && meta.is_file()
                    && meta.uid() == effective_uid()
                    && meta.len() > 0
                {
                    logs.push((file_stamp(&meta).0, id, path));
                    break;
                }
            }
        }
    }
    logs.sort_unstable_by(|a, b| b.cmp(a));
    let start = sessions.len();
    for (_, mut native, path) in logs.into_iter().take(100) {
        let Ok(entry) = open_transcript(&path) else {
            continue;
        };
        if entry.metadata.uid() != effective_uid() {
            continue;
        }
        let stamp = file_stamp(&entry.metadata);
        let summary = summaries.remove(&native).unwrap_or_default();
        let id = format!("antigravity:{native}");
        let overview = if let Some(old) = previous.items.iter().find(|t| {
            t.id == id
                && t.stamp == stamp
                && matches!(&t.source, Source::Jsonl(old) if old == &path)
        }) {
            Overview {
                cwd: old.cwd.clone(),
                native_title: None,
                rule_title: old.rule_title.clone(),
                excerpt: old.excerpt.clone(),
            }
        } else {
            let Some(overview) = summarize(entry, &mut native, "antigravity") else {
                continue;
            };
            overview
        };
        if let Some(files) = scope
            && overview.cwd != "~"
            && files.directory(&overview.cwd).is_err()
        {
            continue;
        }
        let cwd = summary.cwd.unwrap_or(overview.cwd);
        let canonical_cwd = canonical_cwd(&cwd, scope);
        if scope.is_some() && cwd != "~" && canonical_cwd.is_none() {
            continue;
        }
        let updated = summary.updated.unwrap_or_else(|| {
            stamp
                .0
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis()
                .min(253_402_300_799_999) as i64
        });
        sessions.push(Transcript {
            agent: "antigravity",
            source: Source::Jsonl(path),
            native,
            id,
            cwd,
            canonical_cwd,
            updated,
            stamp,
            native_title: summary.title,
            rule_title: overview.rule_title,
            content_hash: sha256_hex(overview.excerpt.as_bytes()),
            excerpt: overview.excerpt,
        });
    }
    // A summary may outlive the brain log. Such a row is discoverable and
    // resumable with a known directory, but the database is never a chat log.
    for (native, summary) in summaries {
        if summary.excluded {
            continue;
        }
        let cwd = summary.cwd.unwrap_or_else(|| "~".into());
        let canonical_cwd = canonical_cwd(&cwd, scope);
        if scope.is_some() && cwd != "~" && canonical_cwd.is_none() {
            continue;
        }
        let updated = summary.updated.unwrap_or(0);
        sessions.push(Transcript {
            agent: "antigravity",
            source: Source::SummaryOnly,
            id: format!("antigravity:{native}"),
            cwd,
            canonical_cwd,
            updated,
            stamp: (UNIX_EPOCH, 0, 0, 0),
            native_title: summary.title,
            rule_title: format!("Antigravity · {native}"),
            native,
            content_hash: String::new(),
            excerpt: String::new(),
        });
    }
    sessions[start..].sort_by(|a, b| b.updated.cmp(&a.updated).then_with(|| a.id.cmp(&b.id)));
    sessions.truncate(start + 100);
}

fn git_title(text: &str) -> Option<String> {
    let url = text
        .split_whitespace()
        .map(|word| word.trim_matches(['<', '>', '(', ')', '[', ']', ',', '.', '"', '`']))
        .find(|word| word.starts_with("https://") || word.starts_with("http://"))?;
    if !text
        .trim_start_matches(['<', '(', '[', '`'])
        .starts_with(url)
        && url.len() * 2 < text.len()
    {
        return None;
    }
    let (host, path) = url.split_once("://")?.1.split_once('/')?;
    let path = path.split(['#', '?']).next()?.trim_matches('/');
    let parts: Vec<_> = path.split('/').collect();
    let marker = parts.iter().position(|part| {
        matches!(
            *part,
            "-" | "issues"
                | "pull"
                | "pulls"
                | "merge_requests"
                | "tree"
                | "blob"
                | "commit"
                | "commits"
        )
    });
    let git = host.contains("github")
        || host.contains("gitlab")
        || host.starts_with("git.")
        || host.starts_with("code.")
        || path.ends_with(".git");
    if marker.is_none() && !git {
        return None;
    }
    let index = marker.unwrap_or(parts.len());
    let repo = parts.get(index.checked_sub(1)?)?.trim_end_matches(".git");
    if repo.is_empty() {
        return None;
    }
    let rest = parts[index..]
        .strip_prefix(&["-"])
        .unwrap_or(&parts[index..]);
    let label = match rest {
        [kind, number, ..] if !number.is_empty() && number.bytes().all(|b| b.is_ascii_digit()) => {
            match *kind {
                "issues" => format!("{repo} · issue #{number}"),
                "merge_requests" => format!("{repo} · MR !{number}"),
                "pull" | "pulls" => format!("{repo} · PR #{number}"),
                _ => repo.to_owned(),
            }
        }
        _ => repo.to_owned(),
    };
    Some(label)
}

fn strip_wrappers(mut text: &str) -> &str {
    loop {
        text = text.trim_start_matches(|c: char| c.is_whitespace() || c == '>');
        if text.starts_with("<pasted_content")
            && let Some((_, body)) = text.split_once('>')
        {
            text = match body.split_once("</pasted_content>") {
                Some((_, rest)) if !rest.trim().is_empty() => rest,
                Some((inner, _)) => inner,
                None => body,
            };
            continue;
        }
        let mut words = text.split_whitespace();
        if matches!(
            (words.next(), words.next()),
            (Some("claude" | "laude"), Some("--resume")) | (Some("codex"), Some("resume"))
        ) && words.next().is_some()
        {
            for _ in 0..3 {
                text = text
                    .trim_start()
                    .split_once(char::is_whitespace)
                    .map_or("", |(_, r)| r);
            }
            text = text.trim_start_matches([' ', ':', ';', '-', '\n', '\r']);
            continue;
        }
        return text;
    }
}

// Redact whole credential lines before clipping or collapsing whitespace. This
// includes short test tokens, quoted assignments and truncated PEM blocks.
pub(super) fn redacted(text: &str) -> String {
    let mut pem = false;
    let mut kept = Vec::new();
    for line in text.lines() {
        if line.contains("-----BEGIN ") {
            pem = true;
        }
        if pem || line.contains("-----END ") {
            pem = !line.contains("-----END ");
            continue;
        }
        let lower = line.to_ascii_lowercase();
        let assignment = line.trim_start();
        let assignment = assignment.strip_prefix("export ").unwrap_or(assignment);
        let env = assignment.split_once('=').is_some_and(|(name, _)| {
            let name = name.trim_end();
            name.starts_with(|c: char| c.is_ascii_uppercase())
                && name
                    .bytes()
                    .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == b'_')
        });
        let secret = env
            || lower.contains("ghp_")
            || lower.contains("github_pat_")
            || lower.contains("glpat-")
            || lower
                .match_indices("sk-")
                .any(|(i, _)| i == 0 || !lower.as_bytes()[i - 1].is_ascii_alphanumeric())
            || lower
                .match_indices("bearer")
                .any(|(i, _)| lower[i + 6..].starts_with(char::is_whitespace))
            || lower.split("://").skip(1).any(|s| {
                s.split(['/', '?', '#', ' ', '\t'])
                    .next()
                    .is_some_and(|v| v.contains('@'))
            })
            || lower.match_indices(['=', ':']).any(|(i, _)| {
                let label = lower[..i]
                    .trim_end_matches([' ', '\t', '"', '\'', '`'])
                    .rsplit(|c: char| !c.is_alphanumeric() && !matches!(c, '_' | '-'))
                    .next()
                    .unwrap_or("");
                [
                    "key",
                    "password",
                    "passwd",
                    "passphrase",
                    "secret",
                    "token",
                    "authorization",
                    "credential",
                    "credentials",
                    "cookie",
                    "密码",
                    "密钥",
                    "令牌",
                    "口令",
                ]
                .iter()
                .any(|suffix| label.ends_with(suffix))
            });
        if !secret {
            kept.push(line);
        }
    }
    kept.join("\n")
}

fn user_text(mut text: &str) -> Option<String> {
    if let Some((_, request)) = text.rsplit_once("## My request for Codex:") {
        text = request;
    }
    loop {
        text = text.trim();
        let Some(tag) = [
            "environment_context",
            "system-reminder",
            "local-command-caveat",
            "local-command-stdout",
            "command-name",
            "command-message",
            "command-args",
            "ide_opened_file",
            "ide_selection",
            "instructions",
            "permissions instructions",
        ]
        .into_iter()
        .find(|tag| text.starts_with(&format!("<{tag}>"))) else {
            break;
        };
        text = text.split_once(&format!("</{tag}>"))?.1;
    }
    if text.starts_with("# AGENTS.md instructions")
        || text.starts_with("[Request interrupted")
        || text.starts_with("This session is being continued from a previous conversation")
    {
        return None;
    }
    let text = strip_wrappers(text);
    if text.trim().is_empty() {
        return None;
    }
    // Pasted context may also follow the actual instruction.
    let mut remaining = text;
    let mut cleaned = String::new();
    while let Some((before, body)) = remaining.split_once("<pasted_content") {
        cleaned.push_str(before);
        cleaned.push(' ');
        remaining = body
            .split_once("</pasted_content>")
            .map_or("", |(_, rest)| rest);
    }
    cleaned.push_str(remaining);
    let safe = redacted(&cleaned);
    let text = safe.split_whitespace().collect::<Vec<_>>().join(" ");
    Some(if text.is_empty() {
        "[redacted]".into()
    } else {
        text
    })
}

fn probe(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    let message = lower.trim_end_matches(['.', '!', '?', ' ']);
    message.len() <= 120
        && (matches!(
            message,
            "hello" | "ping" | "test" | "ok" | "hi" | "healthcheck" | "health check"
        ) || message.starts_with("reply with exactly:")
            || message.starts_with("reply with exactly "))
}

#[derive(Default)]
struct Conversation {
    first: Option<String>,
    users: usize,
    replies: usize,
    requests: VecDeque<(usize, String)>,
    answers: VecDeque<(usize, String)>,
}

impl Conversation {
    fn observe(&mut self, order: usize, record: &Value) {
        let mut events = Vec::new();
        normalize(record, 0, &mut events, false);
        // Count each message once, even if it contains multiple text blocks.
        let mut user = false;
        let mut reply = false;
        for event in events {
            let text = event["text"].as_str().unwrap_or_default().trim();
            let (recent, text) = match event["role"].as_str() {
                Some("user") if !user => {
                    let Some(text) = user_text(text) else {
                        continue;
                    };
                    if self.first.as_deref().is_none_or(probe) {
                        self.first = Some(text.clone());
                    }
                    self.users += 1;
                    user = true;
                    (&mut self.requests, text)
                }
                Some("assistant") if !reply && !text.is_empty() && text != "(no content)" => {
                    self.replies += 1;
                    reply = true;
                    (&mut self.answers, redacted(text))
                }
                _ => continue,
            };
            if !text.is_empty() {
                if recent.len() == 3 {
                    recent.pop_front();
                }
                recent.push_back((order, text));
            }
        }
    }

    fn title(&self, fallback: &Self) -> Option<String> {
        let (text, users) = match &self.first {
            Some(text) => (text, self.users),
            None => (fallback.first.as_ref()?, fallback.users),
        };
        let replies = self.replies.max(fallback.replies);
        if replies == 0 || (users == 1 && replies <= 1 && probe(text)) {
            return None;
        }
        Some(clipped(git_title(text).as_deref().unwrap_or(text)))
    }

    fn excerpt(&self, fallback: &Self) -> String {
        let goal = self
            .first
            .as_ref()
            .or(fallback.first.as_ref())
            .map_or("", String::as_str);
        let mut result = format!(
            "Initial request: {}",
            &goal[..goal.floor_char_boundary(1536)]
        );
        // Reserve room for both sides even if several long assistant
        // messages follow the last user request. Prefer response_item over
        // Codex's duplicate event_msg, but retain a newer event-only turn.
        let mut turns = Vec::new();
        for (role, messages, secondary) in [
            ("user", &self.requests, &fallback.requests),
            ("assistant", &self.answers, &fallback.answers),
        ] {
            let mut remaining = (EXCERPT_BYTES - result.len()) / 2;
            let last = messages.back().map(|(i, _)| *i);
            let newer = secondary.iter().filter(|(i, text)| {
                last.is_none_or(|at| *i > at) && !messages.iter().any(|(_, t)| text == t)
            });
            for (order, text) in messages.iter().chain(newer).rev() {
                if role == "user" && text == goal {
                    continue;
                }
                let prefix = format!("\n{role}: ");
                if remaining < prefix.len() + 4 {
                    break;
                }
                let limit = (remaining - prefix.len()).min(2048);
                let tail = &text[text.ceil_char_boundary(text.len().saturating_sub(limit))..];
                remaining -= prefix.len() + tail.len();
                turns.push((*order, format!("{prefix}{tail}")));
            }
        }
        turns.sort_by_key(|(i, _)| *i);
        result.extend(turns.into_iter().map(|(_, text)| text));
        result
    }
}

struct Overview {
    cwd: String,
    native_title: Option<String>,
    rule_title: String,
    excerpt: String,
}

// A large tool result can separate the opening prompt, first reply and last
// title record by many megabytes. Always visit the tail, even after a complete
// exchange in the header. Adjacent windows are read together to avoid a split.
fn summarize(mut entry: OpenedEntry, native: &mut String, agent: &str) -> Option<Overview> {
    let mut cwd = None;
    let mut primary = Conversation::default();
    let mut fallback = Conversation::default();
    let mut titles = [None, None, None];
    let mut order = 0;
    let size = entry.metadata.len();
    // Brain logs can include large planner and tool records. The conversation
    // identity already comes from the directory, so a smaller prefix suffices.
    let (prefix, suffix) = if agent == "antigravity" {
        (64 * 1024, 64 * 1024)
    } else {
        (PAGE, TAIL)
    };
    let head = if size <= prefix + suffix {
        size
    } else {
        prefix
    };
    for (start, end) in [(0, head), (size.saturating_sub(suffix).max(head), size)] {
        if start >= end {
            continue;
        }
        let Some(bytes) = window(&mut entry, start, end) else {
            continue;
        };
        for line in bytes.split(|&b| b == b'\n') {
            let Ok(record) = serde_json::from_slice::<Value>(line) else {
                continue;
            };
            if record["isSidechain"] == true {
                continue;
            }
            if agent == "claude" {
                let field = match record["type"].as_str() {
                    Some("custom-title") => Some((0, "customTitle")),
                    Some("ai-title") => Some((1, "aiTitle")),
                    Some("summary") => Some((2, "summary")),
                    _ => None,
                };
                if let Some((slot, key)) = field {
                    if let Some(title) = [key, "title"]
                        .iter()
                        .find_map(|k| record[*k].as_str().and_then(clean_native))
                    {
                        titles[slot] = Some(title);
                    }
                    continue;
                }
            }
            if record["isMeta"] == true {
                continue;
            }
            let (meta, key) = match record["type"].as_str() {
                Some("session_meta") => (&record["payload"], "id"),
                Some("turn_context") => (&record["payload"], "sessionId"),
                _ => (&record, "sessionId"),
            };
            if agent != "antigravity"
                && start == 0
                && primary.first.is_none()
                && let Some(name) = meta[key]
                    .as_str()
                    .filter(|s| !s.is_empty() && s.len() <= 200 && !s.chars().any(char::is_control))
            {
                *native = name.to_owned();
            }
            if agent == "antigravity" && cwd.is_none() {
                cwd = ["cwd", "directory", "workspace_uri", "workspaceUri"]
                    .iter()
                    .find_map(|key| meta[*key].as_str().and_then(agy_directory));
            }
            if cwd.is_none()
                && let Some(dir) = meta["cwd"].as_str().filter(|s| {
                    s.starts_with('/') && s.len() <= 4096 && !s.chars().any(char::is_control)
                })
            {
                cwd = Some(dir.to_owned());
            }
            order += 1;
            if record["type"] == "event_msg" {
                fallback.observe(order, &record);
            } else {
                primary.observe(order, &record);
            }
        }
    }
    Some(Overview {
        cwd: cwd.unwrap_or_else(|| "~".into()),
        native_title: titles.into_iter().flatten().next(),
        rule_title: if agent == "antigravity" {
            primary
                .first
                .as_deref()
                .map(clipped)
                .unwrap_or_else(|| format!("Antigravity · {native}"))
        } else {
            primary.title(&fallback)?
        },
        excerpt: primary.excerpt(&fallback),
    })
}

// Preserve the recorded path for history and resume. Only a concrete,
// canonical directory can establish a match. Recheck symlinks on refresh.
fn canonical_cwd(cwd: &str, scope: Option<&Files>) -> Option<PathBuf> {
    let path = Path::new(cwd);
    if !path.is_absolute() {
        return None;
    }
    match scope {
        Some(files) => files.directory(cwd).ok(),
        None => path.canonicalize().ok(),
    }
}

fn discover(home: &Path, scope: Option<&Files>, previous: &Index) -> Vec<Transcript> {
    let mut sessions = Vec::new();
    for (agent, base) in [("claude", ".claude/projects"), ("codex", ".codex/sessions")] {
        let mut pending = vec![(home.join(base), 0)];
        let mut found = Vec::new();
        let mut visited = 0;
        'dirs: while let Some((dir, depth)) = pending.pop() {
            let Ok(root) = OpenedEntry::walk(&dir, Path::new(""), true) else {
                continue;
            };
            let Ok(entries) = root.children() else {
                continue;
            };
            for entry in entries.flatten() {
                visited += 1;
                if visited > 20_000 {
                    break 'dirs;
                }
                let path = entry.path();
                let Ok(meta) = entry.metadata() else { continue };
                if meta.is_dir() && depth < 10 {
                    pending.push((path, depth + 1));
                } else if meta.is_file() && path.extension().is_some_and(|e| e == "jsonl") {
                    found.push((meta.modified().unwrap_or(UNIX_EPOCH), path));
                }
            }
        }
        found.sort_unstable_by(|a, b| b.cmp(a));
        for (_, path) in found.into_iter().take(100) {
            let Ok(entry) = open_transcript(&path) else {
                continue;
            };
            let stamp = file_stamp(&entry.metadata);
            let time = stamp.0;
            if let Some(old) = previous.items.iter().find(|t| {
                matches!(&t.source, Source::Jsonl(old) if old == &path) && t.stamp == stamp
            }) {
                let canonical_cwd = canonical_cwd(&old.cwd, scope);
                if (scope.is_none() || canonical_cwd.is_some())
                    && !sessions.iter().any(|t: &Transcript| t.id == old.id)
                {
                    let mut item = old.clone();
                    item.canonical_cwd = canonical_cwd;
                    if agent == "codex" {
                        item.native_title = previous.codex_titles.get(&item.native).cloned();
                    }
                    sessions.push(item);
                }
                continue;
            }
            let mut native = path
                .file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned();
            // A Codex session_meta containing long base instructions may
            // extend past the bounded header read. Its rollout file ends in
            // the same UUID, after the timestamp.
            if agent == "codex"
                && native.starts_with("rollout-")
                && let Some(uuid) = native.get(native.len().saturating_sub(36)..)
                && uuid.len() == 36
                && uuid.bytes().enumerate().all(|(i, c)| {
                    if matches!(i, 8 | 13 | 18 | 23) {
                        c == b'-'
                    } else {
                        c.is_ascii_hexdigit()
                    }
                })
            {
                native = uuid.to_owned();
            }
            let Some(Overview {
                cwd,
                mut native_title,
                rule_title,
                excerpt,
            }) = summarize(entry, &mut native, agent)
            else {
                continue;
            };
            let canonical_cwd = canonical_cwd(&cwd, scope);
            if scope.is_some() && canonical_cwd.is_none() {
                continue;
            }
            let id = format!("{agent}:{native}");
            if sessions.iter().any(|s: &Transcript| s.id == id) {
                continue;
            }
            let ms = time
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis()
                .min(253_402_300_799_999) as i64;
            if agent == "codex" {
                native_title = previous.codex_titles.get(&native).cloned();
            }
            let nanos = time
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            let content_hash = sha256_hex(format!("{nanos}:{}:{excerpt}", stamp.3).as_bytes());
            sessions.push(Transcript {
                agent,
                source: Source::Jsonl(path),
                native,
                id,
                cwd,
                canonical_cwd,
                updated: ms,
                stamp,
                native_title,
                rule_title,
                content_hash,
                excerpt,
            });
        }
    }
    discover_antigravity(home, scope, previous, &mut sessions);
    sessions.sort_by(|a, b| {
        b.updated
            .cmp(&a.updated)
            .then_with(|| b.stamp.0.cmp(&a.stamp.0))
            .then_with(|| a.id.cmp(&b.id))
    });
    sessions
}

impl Transcript {
    pub(super) fn chat_turn(id: &str, result: &Value, current: Arc<AtomicBool>) -> Option<Self> {
        let chat = &result["chat"];
        if chat["id"] != id || chat["archived"] == true {
            return None;
        }
        let mut conversation = Conversation::default();
        for (i, event) in result["snapshot"]["events"].as_array()?.iter().enumerate() {
            if matches!(event["kind"].as_str(), Some("user" | "assistant"))
                && let Some(text) = event["text"].as_str()
            {
                conversation.observe(
                    i,
                    &json!({"type":event["kind"], "message":{"content":text}}),
                );
            }
        }
        if conversation.users + conversation.replies == 0 {
            return None;
        }
        let excerpt = conversation.excerpt(&Conversation::default());
        Some(Self {
            agent: canonical_agent(chat["agent"].as_str()?).unwrap_or("agent"),
            source: Source::Chat(current),
            native: id.to_owned(),
            id: format!("chat:{id}"),
            cwd: chat["cwd"].as_str().unwrap_or("~").into(),
            canonical_cwd: None,
            updated: elo_mobile::auth::now_ms(),
            stamp: (UNIX_EPOCH, 0, 0, 0),
            native_title: None,
            rule_title: chat["title"].as_str().unwrap_or("Chat").to_owned(),
            content_hash: sha256_hex(excerpt.as_bytes()),
            excerpt,
        })
    }

    fn title(&self) -> &str {
        self.native_title.as_deref().unwrap_or(&self.rule_title)
    }

    pub(super) fn current(&self) -> bool {
        match &self.source {
            Source::Jsonl(path) => path
                .symlink_metadata()
                .is_ok_and(|m| m.is_file() && file_stamp(&m) == self.stamp),
            Source::SummaryOnly => false,
            Source::Chat(current) => current.load(Ordering::Acquire),
        }
    }

    fn identity(&self, meta: &std::fs::Metadata) -> String {
        sha256_hex(format!("{}:{}:{}", self.id, meta.dev(), meta.ino()).as_bytes())
    }

    fn page(&self, input: &Value, state: &str) -> CoreResult<Value> {
        let Source::Jsonl(path) = &self.source else {
            return Err(stale());
        };
        let mut entry = open_transcript(path)?;
        let identity = self.identity(&entry.metadata);
        let size = entry.metadata.len();
        let cursor: Value = input["cursor"]
            .as_str()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default();
        let resume = cursor["offset"]
            .as_u64()
            .filter(|n| *n <= size && cursor["identity"] == identity);
        let tail = cursor["tail"].as_u64().unwrap_or(PAGE).min(PAGE);
        let start = if cursor["positionOnly"] == true {
            size
        } else {
            resume.unwrap_or_else(|| size.saturating_sub(tail))
        };
        let mut offset = start;
        let mut data = Vec::new();
        entry.file.seek(SeekFrom::Start(start)).map_err(io_error)?;
        entry
            .file
            .take(PAGE.min(size - start))
            .read_to_end(&mut data)
            .map_err(io_error)?;
        let mut events = Vec::new();
        let mut fallback = Vec::new();
        for line in data.split_inclusive(|b| *b == b'\n') {
            if events.len() >= 500 || fallback.len() >= 500 {
                break;
            }
            let complete = line.ends_with(b"\n");
            if !complete && offset > start && start + (data.len() as u64) < size {
                break;
            }
            let parsed = serde_json::from_slice::<Value>(line);
            if let Ok(record) = parsed {
                let target = if record["type"] == "event_msg" {
                    &mut fallback
                } else {
                    &mut events
                };
                normalize(&record, offset, target, true);
            } else if !complete && line.len() < PAGE as usize {
                // Retry an incomplete final JSONL record on the next poll.
                break;
            }
            offset += line.len() as u64;
        }
        // Codex may emit both event_msg and response_item for a turn.
        // Keep fallback messages only when their role is missing in this page.
        if !fallback.is_empty() {
            let mut supplemental: Vec<_> = fallback
                .into_iter()
                .filter(|f| !events.iter().any(|e| e["role"] == f["role"]))
                .collect();
            if !supplemental.is_empty() {
                events.append(&mut supplemental);
                events.sort_by_key(|event| {
                    event["id"]
                        .as_str()
                        .and_then(|id| id.split_once(':'))
                        .and_then(|(offset, _)| offset.parse::<u64>().ok())
                });
            }
        }
        let cursor = json!({"identity":identity,"offset":offset}).to_string();
        let mut result = json!({"available":true,"identity":identity,"agent":self.agent,"agentSessionID":self.native,
            "cursor":cursor,"sequence":size,"reset":resume.is_none(),"truncated":resume.is_none() && start>0,
            "hasMore":offset<size && offset>start,"state":state});
        // Old clients use either alias. New readers can request a single copy.
        if input["eventsOnly"] != true {
            result["turns"] = Value::Array(events.clone());
        }
        result["events"] = Value::Array(events);
        Ok(result)
    }
}

fn display(value: &Value) -> String {
    if value.is_null() {
        return String::new();
    }
    if let Some(s) = value.as_str() {
        return s.chars().take(24000).collect();
    }
    value.to_string().chars().take(24000).collect()
}

fn normalize(record: &Value, offset: u64, events: &mut Vec<Value>, include_tools: bool) {
    if record["isSidechain"] == true {
        return;
    }
    let kind = record["type"].as_str().unwrap_or_default();
    let msg = match kind {
        "user" | "assistant" => &record["message"],
        "response_item" | "event_msg" => &record["payload"],
        "USER_INPUT" | "PLANNER_RESPONSE" => record,
        _ => return,
    };
    let mut push = |i: usize, kind: &str, text: String, block: &Value| {
        if events.len() >= 500 || text.is_empty() {
            return;
        }
        let role = if kind == "result" { "tool" } else { kind };
        let timestamp = match record.get("timestamp").unwrap_or(&record["created_at"]) {
            value @ Value::Number(_) => value,
            value @ Value::String(s) if s.len() <= 80 => value,
            _ => &Value::Null,
        };
        let mut event = json!({"id":format!("{offset}:{i}"), "role":role,"kind":kind,
            "text":text, "timestamp":timestamp, "model":msg["model"].as_str().filter(|v| v.len()<=128)});
        if role == "tool" {
            let name = block["name"]
                .as_str()
                .filter(|s| s.len() <= 256)
                .unwrap_or("tool");
            event["name"] = json!(name);
            event["toolName"] = json!(name);
            event["callID"] = json!(
                ["call_id", "tool_use_id", "id"]
                    .iter()
                    .find_map(|k| block[*k].as_str())
            );
            event["failed"] = json!(block["is_error"] == true);
        }
        events.push(event);
    };
    match msg["type"].as_str().unwrap_or_default() {
        "USER_INPUT" => {
            let text = msg["content"].as_str().unwrap_or_default();
            let text = text
                .split_once("<USER_REQUEST>")
                .map_or(text, |(_, body)| body);
            let text = text
                .split_once("</USER_REQUEST>")
                .map_or(text, |(body, _)| body);
            let text = text
                .split_once("<ADDITIONAL_METADATA>")
                .map_or(text, |(body, _)| body);
            push(0, "user", text.trim().chars().take(24000).collect(), msg);
        }
        "PLANNER_RESPONSE" => push(0, "assistant", display(&msg["content"]), msg),
        "function_call" | "custom_tool_call" | "local_shell_call" if include_tools => {
            let v = msg
                .get("arguments")
                .or(msg.get("input"))
                .or(msg.get("action"))
                .unwrap_or(&Value::Null);
            push(0, "tool", display(v), msg);
        }
        "function_call_output" | "custom_tool_call_output" if include_tools => {
            push(0, "result", display(&msg["output"]), msg)
        }
        "user_message" => push(0, "user", display(&msg["message"]), msg),
        "agent_message" => push(0, "assistant", display(&msg["message"]), msg),
        _ => {
            let role = msg["role"].as_str().unwrap_or(kind);
            if !matches!(role, "user" | "assistant" | "tool") {
                return;
            }
            if let Some(blocks) = msg["content"].as_array() {
                for (i, block) in blocks.iter().enumerate() {
                    match block["type"].as_str().unwrap_or_default() {
                        "text" | "input_text" | "output_text" => {
                            push(i, role, display(&block["text"]), block)
                        }
                        "tool_use" if include_tools => {
                            push(i, "tool", display(&block["input"]), block)
                        }
                        "tool_result" if include_tools => {
                            push(i, "result", display(&block["content"]), block)
                        }
                        _ => {}
                    }
                }
            } else {
                push(0, role, display(&msg["content"]), msg);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn antigravity_hook_binds_the_live_conversation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir
            .path()
            .canonicalize()
            .unwrap()
            .join("moshi-d1.transcript.json");
        let id = "0011ac34-14de-4756-bb54-3e5bd92cd0cb";
        for agent in ["antigravity", "agy"] {
            let hook = json!({"panePid":55807,"agent":agent,"payload":{"conversationId":id}});
            fs::write(&path, hook.to_string()).unwrap();
            assert_eq!(
                hook_identity(&path, 55807),
                Some(("antigravity", id.into()))
            );
            assert!(hook_identity(&path, 55806).is_none());
            let row = json!({"agentType":agent,"agentSessionID":id});
            assert_eq!(binding(&row), Some(format!("antigravity:{id}")));
        }
    }

    #[test]
    fn antigravity_sqlite_is_read_only_and_skips_unavailable_titles() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let dir = home.join(".gemini/antigravity");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("conversation_summaries.db");
        let lookup = || {
            let ids = HashSet::from(["agy-test".into(), "blank".into(), "absent".into()]);
            read_antigravity_titles(home, ids)
        };
        assert!(lookup().is_empty());
        assert!(!path.exists());
        let writer = Connection::open(&path).unwrap();
        assert!(lookup().is_empty()); // No summaries table yet.
        writer
            .execute_batch(
                "CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT);
             INSERT INTO conversation_summaries VALUES
                ('agy-test', '  Native title '), ('blank', '   '), ('unrelated', 'Other');",
            )
            .unwrap();
        let reader = open_antigravity_db(&path).unwrap();
        assert!(reader.is_readonly("main").unwrap());
        drop(reader);
        writer.execute_batch("BEGIN EXCLUSIVE").unwrap();
        assert!(lookup().is_empty());
        writer.execute_batch("ROLLBACK").unwrap();
        assert_eq!(
            lookup(),
            HashMap::from([("antigravity:agy-test".into(), "Native title".into())])
        );
    }

    #[test]
    fn last_valid_claude_title_by_priority_in_both_windows() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().canonicalize().unwrap().join("session.jsonl");
        let mut log = format!(
            "{}\n{}\n{}\n{}\n{}\n{}\n",
            json!({"type":"user","sessionId":"s","cwd":"/project","message":{"content":"Initial goal"}}),
            json!({"type":"assistant","message":{"content":"First reply"}}),
            json!({"type":"summary","summary":"Early summary"}),
            json!({"type":"summary","title":"Last summary"}),
            json!({"type":"tool_result","output":"a".repeat(3 * PAGE as usize)}),
            json!({"type":"assistant","message":{"content":"Latest reply"}})
        );
        for (record, expected) in [
            (json!({"type":"summary","summary":"  "}), "Last summary"),
            (json!({"type":"ai-title","title":"Draft"}), "Draft"),
            (
                json!({"type":"ai-title","aiTitle":"SQLancer 向量化与非向量化","sessionId":"s"}),
                "SQLancer 向量化与非向量化",
            ),
            (
                json!({"type":"custom-title","title":"My title"}),
                "My title",
            ),
            (
                json!({"type":"custom-title","customTitle":"Final"}),
                "Final",
            ),
            (json!({"type":"custom-title","customTitle":false}), "Final"),
            (json!({"type":"ai-title","aiTitle":"Another"}), "Final"),
            (json!({"type":"summary","summary":"Other"}), "Final"),
        ] {
            log.push_str(&record.to_string());
            log.push('\n');
            fs::write(&path, &log).unwrap();
            let mut id = String::new();
            let summary = summarize(open_transcript(&path).unwrap(), &mut id, "claude").unwrap();
            assert_eq!(id, "s");
            assert_eq!(summary.native_title.as_deref(), Some(expected));
            assert_eq!(summary.rule_title, "Initial goal");
            assert!(summary.excerpt.contains("Latest reply"));
        }
    }

    #[tokio::test]
    async fn codex_index_uses_latest_name_even_if_only_index_changes() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().canonicalize().unwrap();
        let root = home.join(".codex/sessions");
        fs::create_dir_all(&root).unwrap();
        let path = root.join("rollout.jsonl");
        let log = format!(
            "{}\n{}\n{}\n",
            json!({"type":"session_meta","payload":{"id":"thread","cwd":"/code"}}),
            json!({"type":"event_msg","payload":{"type":"user_message","message":"Fix login"}}),
            json!({"type":"event_msg","payload":{"type":"agent_message","message":"First reply"}})
        );
        fs::write(&path, &log).unwrap();
        let index = home.join(".codex/session_index.jsonl");
        fs::write(
            &index,
            format!(
                "{}\n{}\n{}\n{}\n",
                "x".repeat(2 * PAGE as usize),
                json!({"id":"thread","thread_name":"old"}),
                json!({"id":"other","thread_name":"ignore"}),
                json!({"id":"thread","thread_name":"# Codex Companion Task: ##  Handle user login"})
            ),
        )
        .unwrap();
        let agents = Agents::new(home, Arc::new(MobileApprovals::default()), None);
        let old = agents.index().await;
        assert_eq!(old[0].title(), "Handle user login");
        assert_eq!(old[0].rule_title, "Fix login");
        fs::write(
            &index,
            json!({"id":"thread","thread_name":"Renamed"}).to_string(),
        )
        .unwrap();
        agents.invalidate().await;
        let new = agents.index().await;
        assert_eq!(new[0].title(), "Renamed");
        assert_eq!(new[0].content_hash, old[0].content_hash);
        fs::write(&path,format!("{log}{}",json!({"type":"event_msg","payload":{"type":"agent_message","message":"Last reply"}}))).unwrap();
        agents.invalidate().await;
        let changed = agents.index().await;
        assert_ne!(new[0].content_hash, changed[0].content_hash);
        assert!(changed[0].excerpt.contains("Last reply"));
    }

    #[test]
    fn clean_rule_titles_and_bounded_secret_free_excerpt() {
        for (input, expected) in [
            (
                "> <pasted_content id=\"123\">ignore</pasted_content>\n> Fix tests",
                "Fix tests",
            ),
            ("<pasted_content file=\"x\"> > Explain this", "Explain this"),
            (
                "Fix <pasted_content id=\"7\">large diff</pasted_content> tests",
                "Fix tests",
            ),
            (
                "<pasted_content>Review code</pasted_content>",
                "Review code",
            ),
            (
                "claude --resume abc\n > Continue migration",
                "Continue migration",
            ),
            ("laude --resume abc   Fix auth", "Fix auth"),
            (
                "codex resume 01234\nhttps://code.hashdata.xyz/cloudberry/database/-/issues/1154",
                "database · issue #1154",
            ),
            (
                "https://gitlab.com/org/database/-/merge_requests/42?x=1 please review",
                "database · MR !42",
            ),
            (
                "Review https://github.com/org/repo/pull/90#comments",
                "repo · PR #90",
            ),
            ("https://github.com/org/repo.git", "repo"),
        ] {
            let mut messages = Conversation::default();
            messages.observe(0, &json!({"type":"user","message":{"content":input}}));
            messages.observe(1, &json!({"type":"assistant","message":{"content":"OK"}}));
            assert_eq!(messages.title(&Conversation::default()).unwrap(), expected);
        }
        assert!(user_text("claude --resume abc").is_none());
        let mut c = Conversation::default();
        c.observe(0, &json!({"type":"user","message":{"content":"Design tests\n-----BEGIN CERTIFICATE-----\nnope\n-----END CERTIFICATE-----\nKEY=nope\nBearer nope\nsk-nope\nghp_nope\nhttps://u:nope@example.com\nexport API_KEY='nope'\n{\"password\":\"nope\"}"}}));
        c.observe(
            1,
            &json!({"type":"assistant","message":{"content":"First reply\nTOKEN=nope"}}),
        );
        c.observe(
            2,
            &json!({"type":"user","message":{"content":"Review tests"}}),
        );
        c.observe(3, &json!({"type":"assistant","message":{"content":format!("{} Latest result","数据库".repeat(1500))}}));
        let excerpt = c.excerpt(&Conversation::default());
        assert!(excerpt.len() <= EXCERPT_BYTES);
        assert!(!excerpt.contains("nope"));
        assert!(excerpt.contains("Design tests"));
        assert!(excerpt.contains("Review tests"));
        assert!(excerpt.ends_with("Latest result"));
    }

    #[test]
    fn titles_strip_injected_context_and_truncate_unicode_cleanly() {
        assert!(user_text("<environment_context>dev</environment_context>").is_none());
        assert!(user_text("# AGENTS.md instructions for /code").is_none());
        let request = format!(
            "# IDE\n## My request for Codex:\n   Explain\n  {}",
            "数据库".repeat(32)
        );
        let mut messages = Conversation::default();
        messages.observe(0, &json!({"type":"user","message":{"content":request}}));
        messages.observe(1, &json!({"type":"assistant","message":{"content":"OK"}}));
        let title = messages.title(&Conversation::default()).unwrap();
        assert!(title.starts_with("Explain 数据库"));
        assert!(title.ends_with('…'));
        assert_eq!(title.chars().count(), 80);
        assert!(!probe("test the migration on a real database"));
    }

    #[tokio::test]
    async fn daemon_fallback_requires_an_unclaimed_recent_exact_directory_and_agent() {
        use std::os::unix::fs::symlink;

        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().canonicalize().unwrap();
        let project = home.join("work");
        let nested = project.join("sub");
        let alias = home.join("alias");
        fs::create_dir_all(&nested).unwrap();
        symlink(&project, &alias).unwrap();
        let now = SystemTime::now();
        for (base, id, cwd, age) in [
            (".claude/projects/demo", "older", &alias, 100),
            (".claude/projects/demo", "newest", &project, 50),
            (".claude/projects/demo", "child", &nested, 10),
            (".codex/sessions", "newest", &project, 5),
            (".codex/sessions", "stale", &nested, 30 * 86_400),
        ] {
            let dir = home.join(base);
            fs::create_dir_all(&dir).unwrap();
            let path = dir.join(format!("{id}.jsonl"));
            fs::write(
                &path,
                format!(
                    "{}\n{}\n",
                    json!({"type":"user","cwd":cwd,"message":{"content":format!("Review {id}")}}),
                    json!({"type":"assistant","message":{"content":"done"}})
                ),
            )
            .unwrap();
            fs::File::open(&path)
                .unwrap()
                .set_modified(now - Duration::from_secs(age))
                .unwrap();
        }
        let agents = Agents::new(home.clone(), Arc::new(MobileApprovals::default()), None);
        let daemon = json!({"id":"daemon:host:1","agentType":"claude","directory":alias});
        let mut rows = vec![daemon.clone()];
        let index = agents.project(&mut rows).await;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["agentSessionID"], "newest");
        assert_eq!(rows[0]["title"], "Review newest");

        // A native ID without an agent could belong to either index.
        let mut rows = vec![
            daemon.clone(),
            json!({"id":"tmux:owner","agentSessionID":"newest"}),
        ];
        bind_daemons(&mut rows, &index, &[]).await;
        assert_eq!(rows[0]["agentSessionID"], "older");

        // Reserve all explicit bindings first, even those later in the list.
        let owner = json!({"id":"daemon:host:2","agentType":"claude","directory":project,
            "agentSessionID":"newest"});
        let mut rows = vec![daemon.clone(), owner.clone()];
        agents.project(&mut rows).await;
        assert_eq!(rows[0]["agentSessionID"], "older");
        assert_eq!(rows[1]["agentSessionID"], "newest");
        let mut rows = vec![
            daemon.clone(),
            owner,
            json!({"id":"tmux:owner","agentSessionID":"older"}),
        ];
        bind_daemons(&mut rows, &index, &[]).await;
        assert!(rows[0]["agentSessionID"].is_null());
        let mut rows = vec![
            daemon,
            json!({"id":"daemon:host:2","agentType":"claude","directory":project}),
            json!({"id":"daemon:host:3","agentType":"codex","directory":nested}),
            json!({"id":"daemon:host:4","agentType":"claude","directory":"~"}),
            json!({"id":"shell:open","directory":project,"agentType":"claude"}),
            json!({"id":"daemon:host:5","agentType":"claude","directory":project,"agentSessionID":"unknown"}),
        ];
        agents.project(&mut rows).await;
        assert!(rows[..5].iter().all(|r| r["agentSessionID"].is_null()));
        assert_eq!(rows[5]["agentSessionID"], "unknown");

        fs::File::open(home.join(".claude/projects/demo/older.jsonl"))
            .unwrap()
            .set_modified(now - Duration::from_secs(50))
            .unwrap();
        agents.invalidate().await;
        rows.truncate(1);
        agents.project(&mut rows).await;
        assert!(rows[0]["agentSessionID"].is_null(), "timestamp tie");
    }

    #[tokio::test]
    async fn one_live_daemon_keeps_its_route_and_history_stays_indexed() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().canonicalize().unwrap();
        for n in 0..38 {
            let dir = home.join(if n % 2 == 0 {
                ".claude/projects/demo"
            } else {
                ".codex/sessions/demo"
            });
            fs::create_dir_all(&dir).unwrap();
            let path = dir.join(format!("item{n}.jsonl"));
            fs::write(&path,format!("{}\n{}\n",
                json!({"type":"user","cwd":home,"message":{"content":format!("Review issue {n}")}}),
                json!({"type":"assistant","message":{"content":"done"}}))).unwrap();
            fs::File::open(path)
                .unwrap()
                .set_modified(UNIX_EPOCH + Duration::from_secs(n))
                .unwrap();
        }
        let agents = Agents::new(home.clone(), Arc::new(MobileApprovals::default()), None);
        let route = "daemon:f00:d1";
        let mut rows = vec![
            json!({"id":route,"remoteSessionID":route,"name":"live","agentSessionID":"item36","state":"working"}),
        ];
        let index = agents.project(&mut rows).await;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["id"], route);
        assert_eq!(rows[0]["remoteSessionID"], route);
        assert_eq!(rows[0]["title"], "Review issue 36");
        assert_eq!(rows[0]["agentType"], "claude");
        assert_eq!(rows[0]["state"], "working");
        assert_eq!(rows[0]["lastActivityAt"], "1970-01-01T00:00:36Z");
        assert_eq!(rows[0]["lastActivityAtMs"], 36_000);
        assert_eq!(rows[0]["directory"], json!(home));
        assert_eq!(index.len(), 38);
        assert_eq!(index[0].id, "codex:item37");
        let closed = agents
            .chat(json!({"sessionId":"codex:item37"}), None)
            .await
            .unwrap();
        assert_eq!(closed["agentSessionID"], "item37");
        assert_eq!(agents.resume("claude:item0").await.unwrap().1, "item0");
        let input = json!({"sessionId":route});
        let bound = agents.qualify(binding(&rows[0]).unwrap()).await;
        let page = agents.chat(input.clone(), bound.as_deref()).await.unwrap();
        assert_eq!(page["agentSessionID"], "item36");
        assert_eq!(agents.target(&json!({"sessionId":route,"identity":page["identity"],"sequence":page["sequence"]}),bound.as_deref()).await.unwrap(),route);
        assert!(
            agents
                .target(
                    &json!({"sessionId":route,"identity":"stale"}),
                    bound.as_deref()
                )
                .await
                .is_err()
        );
    }
}
