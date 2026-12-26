//! Local, bounded projections of Claude and Codex JSONL. A phone can select
//! an indexed session, never supply a transcript path or a tmux target.
use std::io::{Read, Seek, SeekFrom};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, UNIX_EPOCH};

use elo_mobile::handlers::{OpenedEntry, approvals::MobileApprovals, sha256_hex};
use elo_mobile::server::gateway_timestamp;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde_json::{Value, json};
use tokio::sync::Mutex;

use crate::io_error;

const PAGE: u64 = 1024 * 1024;

pub(super) struct Agents {
    home: PathBuf,
    cache: Mutex<Option<(Instant, Arc<Vec<Transcript>>)>>,
    pub approvals: Arc<MobileApprovals>,
}

struct Pane {
    id: String,
    transcript: String,
    state: String,
    writable: bool,
}

struct Transcript {
    agent: &'static str,
    path: PathBuf,
    native: String,
    id: String,
    cwd: String,
    updated: String,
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
    pub fn new(home: PathBuf, approvals: Arc<MobileApprovals>) -> Self {
        Self {
            home,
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
        let items = Arc::new(
            tokio::task::spawn_blocking(move || discover(&home))
                .await
                .unwrap_or_default(),
        );
        *cache = Some((Instant::now(), items.clone()));
        items
    }

    pub async fn sessions(&self) -> Vec<Value> {
        let pending = self.approvals.list();
        self.index()
            .await
            .iter()
            .map(|t| {
                let card = pending
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|v| v["sessionId"] == t.id);
                // MoshiCore SessionKind has just shell and tmux. Only the latter
                // enables the chat tab. The ID is not a terminal routing address.
                json!({"id":t.id,"remoteSessionID":t.id,"kind":"tmux","agentType":t.agent,
                "agentSessionID":t.native,"name":format!("{} · {}",t.agent,t.native),
                "directory":t.cwd,"lastActivityAt":t.updated,"pendingTool":card.map(|v| &v["tool"]),
                "state":if card.is_some() { "waiting_permission" } else { "idle" }})
            })
            .collect()
    }

    fn card(&self, session: &str) -> Option<Value> {
        let mut card = self
            .approvals
            .list()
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

    pub async fn approval(&self, input: &Value, decide: bool) -> CoreResult<Value> {
        let id = session_id(input)?;
        let mut card = self.card(id);
        // A chat opened from the live tmux row sees the same card as its
        // transcript row. Recheck the binding on every decision.
        if card.is_none()
            && id.starts_with("tmux:")
            && let Some(pane) = self.pane(id).await?
        {
            card = self.card(&pane.transcript);
        }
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
    async fn pane(&self, requested: &str) -> CoreResult<Option<Pane>> {
        let mut cmd = tokio::process::Command::new("tmux");
        cmd.kill_on_drop(true).args(["list-panes","-a","-F",
            "#{pane_id}\t#{pane_pid}\t#{window_active}\t#{pane_active}\t#{pane_in_mode}\t#{pane_current_command}\t#{@moshi_state}\t#{session_name}"]);
        let Ok(Ok(result)) = tokio::time::timeout(Duration::from_secs(2), cmd.output()).await
        else {
            return Ok(None);
        };
        if !result.status.success() {
            return Ok(None);
        }
        let state = self.home.join(".moshi/state");
        let requested = requested.to_owned();
        tokio::task::spawn_blocking(move || {
            let mut found = None;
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
                let by_name = requested.strip_prefix("tmux:");
                if by_name.is_some_and(|s| s != *name || *window != "1" || *active != "1") {
                    continue;
                }
                let key = format!("pane-{number}.transcript.json");
                let Ok(file) = OpenedEntry::walk(&state, Path::new(&key), false) else {
                    continue;
                };
                let Ok(meta) = serde_json::from_reader::<_, Value>(file.file.take(131072)) else {
                    continue;
                };
                let Some(agent @ ("claude" | "codex")) = meta["agent"].as_str() else {
                    continue;
                };
                let Some(sid) = [
                    "session_id",
                    "sessionId",
                    "thread_id",
                    "conversationId",
                    "conversation_id",
                ]
                .iter()
                .find_map(|k| meta["payload"][*k].as_str()) else {
                    continue;
                };
                let transcript = format!("{agent}:{sid}");
                if meta["panePid"] != pid || (by_name.is_none() && transcript != requested) {
                    continue;
                }
                if found.is_some() {
                    return Err(stale());
                }
                let writable = *mode == "0"
                    && matches!(*status, "idle" | "")
                    && (*command == agent
                        || *command == "node"
                        || (agent == "claude" && command.starts_with("claude-")));
                found = Some(Pane {
                    id: format!("%{number}"),
                    transcript,
                    state: status.to_string(),
                    writable,
                });
            }
            Ok(found)
        })
        .await
        .map_err(|_| stale())?
    }

    pub async fn chat(&self, input: Value) -> CoreResult<Value> {
        let id = session_id(&input)?;
        let pane = if id.starts_with("tmux:") {
            self.pane(id).await?
        } else {
            None
        };
        let transcript = pane.as_ref().map_or(id, |p| &p.transcript);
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

    pub async fn target(&self, input: &Value) -> CoreResult<String> {
        let id = session_id(input)?;
        if self.card(id).is_some() {
            return Err(stale());
        }
        let index = self.index().await;
        let mut pane = if id.starts_with("tmux:") {
            self.pane(id).await?
        } else {
            None
        };
        let transcript = pane.as_ref().map_or(id, |p| &p.transcript);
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

fn discover(home: &Path) -> Vec<Transcript> {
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
            let mut head = Vec::new();
            if entry.file.take(32768).read_to_end(&mut head).is_err() {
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
            let mut cwd = "~".to_owned();
            for line in head.split(|b| *b == b'\n').take(20) {
                let Ok(record) = serde_json::from_slice::<Value>(line) else {
                    continue;
                };
                let (meta, key) = if record["type"] == "session_meta" {
                    (&record["payload"], "id")
                } else {
                    (&record, "sessionId")
                };
                if let Some(name) = meta[key]
                    .as_str()
                    .filter(|s| !s.is_empty() && s.len() <= 200 && !s.chars().any(char::is_control))
                {
                    native = name.to_owned();
                }
                if let Some(dir) = meta["cwd"]
                    .as_str()
                    .filter(|s| s.starts_with('/') && s.len() <= 4096)
                {
                    cwd = dir.to_owned();
                    break;
                }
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
                updated: gateway_timestamp(ms),
            });
        }
    }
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
