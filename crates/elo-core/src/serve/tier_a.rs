//! Local, bounded projections of Claude and Codex JSONL. A phone can select
//! an indexed session, never supply a transcript path or a tmux target.
use std::collections::HashSet;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, UNIX_EPOCH};

use elo_mobile::handlers::{OpenedEntry, approvals::MobileApprovals, sha256_hex};
use elo_mobile::server::gateway_timestamp;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde_json::{Value, json};
use tokio::sync::Mutex;

use super::tier_f::Files;
use crate::io_error;

const PAGE: u64 = 1024 * 1024;

pub(super) struct Agents {
    home: PathBuf,
    scope: Option<Files>,
    cache: Mutex<Option<(Instant, Arc<Vec<Transcript>>)>>,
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
struct Transcript {
    agent: &'static str,
    path: PathBuf,
    native: String,
    id: String,
    cwd: String,
    updated: i64,
    stamp: (std::time::SystemTime, u64, u64, u64),
    title: String,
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
            home,
            scope,
            approvals,
            cache: Mutex::new(None),
        }
    }

    async fn index(&self) -> Arc<Vec<Transcript>> {
        let mut cache = self.cache.lock().await;
        if let Some((at, items)) = cache.as_ref()
            && at.elapsed() < Duration::from_secs(2)
        {
            return items.clone();
        }
        let home = self.home.clone();
        let scope = self.scope.clone();
        let previous = cache.take().map(|(_, old)| old).unwrap_or_default();
        let items = Arc::new(
            tokio::task::spawn_blocking(move || discover(&home, scope.as_ref(), &previous))
                .await
                .unwrap_or_default(),
        );
        *cache = Some((Instant::now(), items.clone()));
        items
    }

    pub async fn invalidate(&self) {
        *self.cache.lock().await = None;
    }

    pub async fn qualify(&self, key: String) -> Option<String> {
        if key.starts_with("claude:") || key.starts_with("codex:") {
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

    pub async fn project(&self, rows: &mut Vec<Value>) {
        let tmux = rows
            .iter()
            .any(|r| r["id"].as_str().is_some_and(|id| id.starts_with("tmux:")));
        let (index, panes) = tokio::join!(self.index(), async {
            if tmux { self.panes().await } else { vec![] }
        });
        let pending = self.approvals.list();
        let lookup = |id: &str| Self::pending_card(&pending, id);
        let mut live = HashSet::new();
        for row in rows.iter_mut() {
            let id = row["id"].as_str().unwrap_or_default().to_owned();
            let mut matches = panes
                .iter()
                .filter(|p| p.active_session.as_deref() == Some(&id));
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
            let bound = binding(row);
            let mut card = lookup(&id);
            if let Some(pos) = bound.as_deref().and_then(|key| find(&index, key)) {
                let t = &index[pos];
                live.insert(pos);
                row["agentType"] = json!(t.agent);
                row["agentSessionID"] = json!(t.native);
                row["title"] = json!(t.title);
                if row["directory"] == "~" {
                    row["directory"] = json!(t.cwd);
                }
                if row["lastActivityAtMs"].as_i64().unwrap_or(0) < t.updated {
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
        for (_, t) in index
            .iter()
            .enumerate()
            .filter(|(pos, _)| !live.contains(pos))
            .take(30)
        {
            // A transcript-only row enables chat, but never grants a PTY route.
            let mut row = json!({"id":t.id,"remoteSessionID":t.id,"kind":"tmux","agentType":t.agent,
                "agentSessionID":t.native,"name":format!("{} · {}",t.agent,t.native), "title":t.title,
                "directory":t.cwd,"lastActivityAt":gateway_timestamp(t.updated),"lastActivityAtMs":t.updated,
                "state":"idle"});
            add_card(&mut row, lookup(&t.id));
            rows.push(row);
        }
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
        let mut cmd = tokio::process::Command::new("tmux");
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
            let meta = tokio::fs::symlink_metadata(&t.path)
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

// The hook payload is advisory. Only its identity and the live PTY PID
// are used. In particular, never open the supplied transcript path.
pub(super) fn hook_identity(path: &Path, pid: u32) -> Option<(&'static str, String)> {
    let bytes = super::tier_t::owned_bytes(path, 131072, false).ok()?;
    let meta: Value = serde_json::from_slice(&bytes).ok()?;
    if pid == 0 || meta["panePid"] != pid {
        return None;
    }
    let agent = match meta["agent"].as_str()? {
        "claude" => "claude",
        "codex" => "codex",
        _ => return None,
    };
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
        row["pendingTool"] = card["tool"].clone();
        row["permissionSeq"] = card["permissionSeq"].clone();
        row["approvalId"] = card["id"].clone();
    }
}

pub(super) fn binding(row: &Value) -> Option<String> {
    // A coincidental tmux display name is not proof of a binding.
    let native = row["agentSessionID"].as_str()?;
    Some(match row["agentType"].as_str() {
        Some(agent @ ("claude" | "codex")) if !native.starts_with(&format!("{agent}:")) => {
            format!("{agent}:{native}")
        }
        _ => native.to_owned(),
    })
}

fn find(index: &[Transcript], id: &str) -> Option<usize> {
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
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    (!text.is_empty()).then_some(text)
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
}

impl Conversation {
    fn observe(&mut self, record: &Value) {
        let mut events = Vec::new();
        normalize(record, 0, &mut events);
        // Count each message once, even if it contains multiple text blocks.
        let mut user = false;
        let mut reply = false;
        for event in events {
            let text = event["text"].as_str().unwrap_or_default().trim();
            match event["role"].as_str() {
                Some("user") if !user => {
                    if let Some(text) = user_text(text) {
                        if self.first.as_deref().is_none_or(probe) {
                            self.first = Some(text);
                        }
                        self.users += 1;
                        user = true;
                    }
                }
                Some("assistant") if !reply && !text.is_empty() && text != "(no content)" => {
                    self.replies += 1;
                    reply = true;
                }
                _ => {}
            }
        }
    }

    fn title(self, fallback: Self) -> Option<String> {
        let (text, users) = match self.first {
            Some(text) => (text, self.users),
            None => (fallback.first?, fallback.users),
        };
        let replies = self.replies.max(fallback.replies);
        if replies == 0 || (users == 1 && replies <= 1 && probe(&text)) {
            return None;
        }
        let mut chars = text.chars();
        let mut title: String = chars.by_ref().take(80).collect();
        if chars.next().is_some() {
            title.pop();
            title.truncate(title.trim_end().len());
            title.push('…');
        }
        Some(title)
    }
}

// Bound both record size and work per file. A large tool result can separate
// the opening prompt from the first real assistant answer by many megabytes.
fn summarize(mut entry: OpenedEntry, native: &mut String) -> Option<(String, String)> {
    let mut cwd = None;
    let mut primary = Conversation::default();
    let mut fallback = Conversation::default();
    let size = entry.metadata.len();
    let mut buf = Vec::new();
    for start in [0, size.saturating_sub(PAGE / 4).max(PAGE)] {
        if start >= size {
            break;
        }
        entry.file.seek(SeekFrom::Start(start)).ok()?;
        let mut input = BufReader::new((&mut entry.file).take(PAGE));
        for _ in 0..2048 {
            buf.clear();
            if input.read_until(b'\n', &mut buf).ok()? == 0 {
                break;
            }
            let Ok(record) = serde_json::from_slice::<Value>(&buf) else {
                continue;
            };
            if record["isMeta"] == true || record["isSidechain"] == true {
                continue;
            }
            let (meta, key) = match record["type"].as_str() {
                Some("session_meta") => (&record["payload"], "id"),
                Some("turn_context") => (&record["payload"], "sessionId"),
                _ => (&record, "sessionId"),
            };
            if start == 0
                && primary.first.is_none()
                && let Some(name) = meta[key]
                    .as_str()
                    .filter(|s| !s.is_empty() && s.len() <= 200 && !s.chars().any(char::is_control))
            {
                *native = name.to_owned();
            }
            if cwd.is_none()
                && let Some(dir) = meta["cwd"].as_str().filter(|s| {
                    s.starts_with('/') && s.len() <= 4096 && !s.chars().any(char::is_control)
                })
            {
                cwd = Some(dir.to_owned());
            }
            if record["type"] == "event_msg" {
                fallback.observe(&record);
            } else {
                primary.observe(&record);
            }
            if primary.replies > 0
                && primary.first.as_deref().is_some_and(|text| !probe(text))
                && cwd.is_some()
            {
                break;
            }
        }
        if primary.replies > 0 && primary.first.as_deref().is_some_and(|text| !probe(text)) {
            break;
        }
    }
    Some((cwd.unwrap_or_else(|| "~".into()), primary.title(fallback)?))
}

fn discover(home: &Path, scope: Option<&Files>, previous: &[Transcript]) -> Vec<Transcript> {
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
        for (time, path) in found.into_iter().take(100) {
            let Ok(entry) = open_transcript(&path) else {
                continue;
            };
            let meta = &entry.metadata;
            let stamp = (time, meta.dev(), meta.ino(), meta.len());
            if let Some(old) = previous.iter().find(|t| t.path == path && t.stamp == stamp) {
                if scope.is_none_or(|files| files.directory(&old.cwd).is_ok())
                    && !sessions.iter().any(|t: &Transcript| t.id == old.id)
                {
                    sessions.push(old.clone());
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
            let Some((cwd, title)) = summarize(entry, &mut native) else {
                continue;
            };
            if let Some(files) = scope
                && (!Path::new(&cwd).is_absolute() || files.directory(&cwd).is_err())
            {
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
            sessions.push(Transcript {
                agent,
                path,
                native,
                id,
                cwd,
                updated: ms,
                stamp,
                title,
            });
        }
    }
    sessions.sort_by(|a, b| b.stamp.0.cmp(&a.stamp.0).then_with(|| a.id.cmp(&b.id)));
    sessions
}

impl Transcript {
    fn identity(&self, meta: &std::fs::Metadata) -> String {
        sha256_hex(format!("{}:{}:{}", self.id, meta.dev(), meta.ino()).as_bytes())
    }

    fn page(&self, input: &Value, state: &str) -> CoreResult<Value> {
        let mut entry = open_transcript(&self.path)?;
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
                normalize(&record, offset, target);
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

fn normalize(record: &Value, offset: u64, events: &mut Vec<Value>) {
    if record["isSidechain"] == true {
        return;
    }
    let kind = record["type"].as_str().unwrap_or_default();
    let msg = match kind {
        "user" | "assistant" => &record["message"],
        "response_item" | "event_msg" => &record["payload"],
        _ => return,
    };
    let mut push = |i: usize, kind: &str, text: String, block: &Value| {
        if events.len() >= 500 || text.is_empty() {
            return;
        }
        let role = if kind == "result" { "tool" } else { kind };
        let timestamp = match &record["timestamp"] {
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
        "function_call" | "custom_tool_call" | "local_shell_call" => {
            let v = msg
                .get("arguments")
                .or(msg.get("input"))
                .or(msg.get("action"))
                .unwrap_or(&Value::Null);
            push(0, "tool", display(v), msg);
        }
        "function_call_output" | "custom_tool_call_output" => {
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
                        "tool_use" => push(i, "tool", display(&block["input"]), block),
                        "tool_result" => push(i, "result", display(&block["content"]), block),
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
    fn titles_strip_injected_context_and_truncate_unicode_cleanly() {
        assert!(user_text("<environment_context>dev</environment_context>").is_none());
        assert!(user_text("# AGENTS.md instructions for /code").is_none());
        let request = format!(
            "# IDE\n## My request for Codex:\n   Explain\n  {}",
            "数据库".repeat(32)
        );
        let mut messages = Conversation::default();
        messages.observe(&json!({"type":"user","message":{"content":request}}));
        messages.observe(&json!({"type":"assistant","message":{"content":"OK"}}));
        let title = messages.title(Conversation::default()).unwrap();
        assert!(title.starts_with("Explain 数据库"));
        assert!(title.ends_with('…'));
        assert_eq!(title.chars().count(), 80);
        assert!(!probe("test the migration on a real database"));
    }

    #[tokio::test]
    async fn one_live_daemon_row_keeps_its_route_and_only_thirty_history_rows_survive() {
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
        let agents = Agents::new(home, Arc::new(MobileApprovals::default()), None);
        let route = "daemon:f00:d1";
        let mut rows = vec![
            json!({"id":route,"remoteSessionID":route,"name":"live","agentSessionID":"item36","state":"working"}),
        ];
        agents.project(&mut rows).await;
        assert_eq!(rows.len(), 31);
        assert_eq!(rows[0]["id"], route);
        assert_eq!(rows[0]["remoteSessionID"], route);
        assert_eq!(rows[0]["title"], "Review issue 36");
        assert_eq!(rows[0]["agentType"], "claude");
        assert_eq!(rows[0]["state"], "working");
        assert_eq!(rows[1]["id"], "codex:item37");
        assert_eq!(rows[2]["id"], "codex:item35");
        assert_eq!(rows[30]["id"], "codex:item7");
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
