//! Control stays on v1 NDJSON. Streams negotiate binary v2 independently.
//! Only locally discovered paths may be dialed. Neither paths nor tokens go to iOS.
use std::collections::HashSet;
use std::env;
use std::io;
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::path::{Path, PathBuf};
use std::time::Duration;

use elo_mobile::auth::token_hash;
use elo_mobile::handlers::OpenedEntry;
use elo_mobile::relay::{uplink_uds::effective_uid, verify_peer_uid};
use elo_mobile::server::gateway_timestamp;
use elo_mobile::terminal_stream::MAX_PAYLOAD;
use elo_terminal_delivery::AuthorityScreen;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::JoinSet;
use tokio::time::{Instant, sleep_until, timeout};

use super::terminal::{Action, Control, Delta, Output, Request, apply_input};
use super::{owned_bytes, random_id, session};
use crate::serve::tier_a::{canonical_agent, hook_identity};

const MAX_DAEMONS: usize = 32;

#[derive(Clone, Default)]
struct Endpoint {
    socket: PathBuf,
    token: PathBuf,
}

pub(super) struct Target {
    pub session: Value,
    endpoint: Endpoint,
    id: String,
}

impl Endpoint {
    fn route(&self, id: &str) -> String {
        let key = u64::from_be_bytes(
            token_hash(&self.socket.to_string_lossy())[..8]
                .try_into()
                .unwrap(),
        );
        format!("daemon:{key:016x}:{id}")
    }

    fn credentials(&self) -> io::Result<String> {
        let meta = self.socket.symlink_metadata()?;
        if !meta.file_type().is_socket() || meta.uid() != effective_uid() {
            return Err(invalid());
        }
        let canonical = system_path(&self.socket);
        let parent = canonical.parent().ok_or_else(invalid)?;
        OpenedEntry::walk(parent, Path::new(""), true).map_err(|_| invalid())?;
        let bytes = owned_bytes(&self.token, 4096, true)?;
        let token = String::from_utf8(bytes).map_err(|_| invalid())?;
        if token.trim().is_empty() {
            return Err(invalid());
        }
        Ok(token)
    }
}

fn live_pid(pid: &Value) -> bool {
    unsafe extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    let Some(pid) = pid
        .as_i64()
        .and_then(|n| i32::try_from(n).ok())
        .filter(|p| *p > 0)
    else {
        return false;
    };
    // SAFETY: a positive PID and signal zero only test process existence.
    unsafe { kill(pid, 0) == 0 }
}

// Darwin's system aliases are the only symlinks allowed in descriptor walks.
fn system_path(path: &Path) -> PathBuf {
    #[cfg(target_os = "macos")]
    if path.starts_with("/tmp") || path.starts_with("/var") {
        return Path::new("/private").join(path.strip_prefix("/").unwrap());
    }
    path.to_owned()
}

fn ready(path: &Path) -> Option<Endpoint> {
    let bytes = owned_bytes(path, 64 * 1024, false).ok()?;
    let line = std::str::from_utf8(&bytes)
        .ok()?
        .lines()
        .find_map(|line| line.strip_prefix("MOSHI_DAEMON_READY "))?;
    let record: Value = serde_json::from_str(line).ok()?;
    if record.get("pid").is_some_and(|pid| !live_pid(pid)) {
        return None;
    }
    let socket = PathBuf::from(record["socketPath"].as_str()?);
    let token = system_path(Path::new(record["tokenPath"].as_str()?));
    if !socket.is_absolute()
        || !token.is_absolute()
        || (token.parent() != path.parent()
            && token != system_path(&socket.with_extension("token")))
    {
        return None;
    }
    Some(Endpoint { socket, token })
}

fn announcements(home: &Path) -> Vec<Endpoint> {
    let run = home.join(".moshi/daemon/run");
    let Ok(root) = OpenedEntry::walk(&run, Path::new(""), true) else {
        return vec![];
    };
    let Ok(dirs) = root.children() else {
        return vec![];
    };
    let mut files = Vec::new();
    let mut budget = 8192;
    'scan: for profile in dirs.flatten().take(512) {
        let Ok(dir) = root.child(&profile.file_name(), Some(true)) else {
            continue;
        };
        let Ok(entries) = dir.children() else {
            continue;
        };
        for file in entries.flatten() {
            if budget == 0 {
                break 'scan;
            }
            budget -= 1;
            if file.path().extension().is_some_and(|ext| ext == "ready")
                && let Ok(meta) = file.metadata()
                && meta.is_file()
                && meta.uid() == effective_uid()
            {
                files.push((
                    meta.modified().unwrap_or(std::time::UNIX_EPOCH),
                    file.path(),
                ));
            }
        }
    }
    files.sort_unstable_by(|a, b| b.cmp(a));
    files
        .into_iter()
        .take(MAX_DAEMONS * 2)
        .filter_map(|(_, path)| ready(&path))
        .collect()
}

fn sockets(home: &Path) -> Vec<PathBuf> {
    let mut pending = vec![(home.join(".moshi"), 0)];
    if let Some(dir) = env::var_os("XDG_RUNTIME_DIR") {
        pending.push((PathBuf::from(dir).join("moshi"), 1));
    }
    let mut paths = Vec::new();
    while let Some((dir, depth)) = pending.pop() {
        let Ok(entries) = dir.read_dir() else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if kind.is_socket()
                && name.ends_with(".sock")
                && (name.starts_with("moshi-v1-")
                    || name.starts_with("moshi-daemon")
                    || name == "daemon.sock")
            {
                paths.push(entry.path());
                if paths.len() == MAX_DAEMONS {
                    return paths;
                }
            } else if kind.is_dir()
                && depth < 4
                && (depth != 0
                    || matches!(
                        name.as_ref(),
                        "daemon" | "daemons" | "run" | "runtime" | "profiles"
                    ))
                && !matches!(name.as_ref(), "history" | "versions" | "node_modules")
            {
                // Includes ~/.moshi/daemon/run/<profile>, used by Mac SSH.
                pending.push((entry.path(), depth + 1));
            }
        }
    }
    paths
}

async fn endpoints(home: &Path) -> Vec<Endpoint> {
    let home = home.to_owned();
    tokio::task::spawn_blocking(move || {
        let legacy = sockets(&home).into_iter().map(|socket| Endpoint {
            token: system_path(&socket.with_extension("token")),
            socket,
        });
        let mut seen = HashSet::new();
        announcements(&home)
            .into_iter()
            .chain(legacy)
            .filter(|ep| seen.insert((ep.socket.clone(), ep.token.clone())))
            .take(MAX_DAEMONS)
            .collect()
    })
    .await
    .unwrap_or_default()
}

pub(super) async fn discover(home: &Path) -> Vec<Target> {
    let mut queries = JoinSet::new();
    for (rank, endpoint) in endpoints(home).await.into_iter().enumerate() {
        queries.spawn(async move {
            let mut control = Channel::connect(&endpoint, &random_id()?, "control").await?;
            let list = control.request("list", Value::Null).await?;
            Ok::<_, io::Error>((rank, endpoint, list))
        });
    }
    let mut replies = Vec::new();
    let _ = timeout(Duration::from_secs(2), async {
        while let Some(result) = queries.join_next().await {
            if let Ok(Ok(reply)) = result {
                replies.push(reply);
            }
        }
    })
    .await;
    let state = home.join(".moshi/state");
    tokio::task::spawn_blocking(move || collect_targets(&state, replies))
        .await
        .unwrap_or_default()
}

fn collect_targets(state: &Path, mut replies: Vec<(usize, Endpoint, Value)>) -> Vec<Target> {
    // Concurrent replies can arrive out of order during daemon upgrades.
    replies.sort_by_key(|(rank, _, _)| *rank);
    let mut seen = HashSet::new();
    let mut targets = Vec::new();
    for (_, endpoint, list) in replies {
        for info in list.as_array().into_iter().flatten() {
            if let Some(target) = target(state, &endpoint, info)
                && seen.insert(target.id.clone())
            {
                targets.push(target);
            }
        }
    }
    targets.sort_by(|a, b| a.session["id"].as_str().cmp(&b.session["id"].as_str()));
    targets
}

fn field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value[key]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 4096 && !s.contains('\0'))
}

fn launch_wrapper(title: &str) -> bool {
    if title.contains("MOSHI_LAUNCH_ID=") {
        return true;
    }
    let mut words = title.split_whitespace();
    words.next() == Some("env")
        && words
            .filter_map(|word| word.split_once('='))
            .any(|(key, _)| {
                key.starts_with("AGY_CLI_")
                    || key.starts_with("CLAUDE_")
                    || key.starts_with("CODEX_")
            })
}

fn target(state_dir: &Path, endpoint: &Endpoint, info: &Value) -> Option<Target> {
    let id = field(info, "id").filter(|s| s.len() <= 128 && !s.chars().any(char::is_control))?;
    let name = field(info, "name").unwrap_or(id);
    let dir = field(info, "oscCwd")
        .filter(|dir| *dir != "~")
        .or_else(|| field(info, "cwd"))
        .or_else(|| field(info, "directory"))
        .unwrap_or("~");
    // MoshiCore uses the tmux kind for persistent, chat-capable terminals.
    // The daemon: ID, not the display kind, determines attachment routing.
    let mut row = session(&endpoint.route(id), name, "tmux", dir);
    let program = &info["programStatus"];
    let binding = &info["daemon"]["agentSession"];
    let options = &info["options"];
    let hook_state = field(options, "@moshi_state");
    let newer_hook = hook_state.is_some()
        && field(options, "@moshi_seq")
            .and_then(|s| s.parse::<u64>().ok())
            .zip(program["hookSeq"].as_u64())
            .is_some_and(|(hook, observed)| hook > observed);
    let active = program["active"] != false && !newer_hook;
    let kind = field(program, "kind");
    let app = field(info, "agentType")
        .or_else(|| field(binding, "agent"))
        .or_else(|| field(options, "@moshi_agent"))
        .or_else(|| field(program, "app").filter(|_| active))
        .or_else(|| field(program, "agentType").filter(|_| active))
        .or_else(|| {
            kind.filter(|k| active && (*k == "claude-code" || canonical_agent(k).is_some()))
        });
    if let Some(agent) = app {
        row["agentType"] = json!(if agent == "claude-code" {
            "claude"
        } else {
            canonical_agent(agent).unwrap_or(agent)
        });
    }
    if let Some(native) = field(info, "agentSessionID")
        .or_else(|| field(info, "agentSessionId"))
        .or_else(|| field(binding, "sessionId"))
        .or_else(|| field(binding, "sessionID"))
        .or_else(|| field(options, "@moshi_agent_session_id"))
        .or_else(|| field(program, "agentSessionID"))
        .or_else(|| field(program, "agentSessionId"))
    {
        row["agentSessionID"] = json!(native);
    } else if !id.contains('/')
        && let Some(pid) = info["pid"].as_u64().and_then(|n| u32::try_from(n).ok())
        && let Some((agent, native)) =
            hook_identity(&state_dir.join(format!("moshi-{id}.transcript.json")), pid)
    {
        row["agentType"] = json!(agent);
        row["agentSessionID"] = json!(native);
    }
    if let Some(title) = field(info, "title").filter(|title| !launch_wrapper(title)) {
        row["title"] = json!(title);
    }
    if let Some(status) = field(info, "status") {
        row["status"] = json!(status);
    }
    if let Some(ms) = info["lastActivityAtMs"]
        .as_i64()
        .filter(|ms| (1..=253_402_300_799_999).contains(ms))
    {
        row["lastActivityAtMs"] = json!(ms);
        row["lastActivityAt"] = json!(gateway_timestamp(ms));
    }
    for (key, value) in [
        ("Kind", kind),
        ("State", field(program, "state")),
        (
            "Label",
            field(program, "label").or_else(|| field(program, "message")),
        ),
    ] {
        if let Some(value) = value {
            row[format!("programStatus{key}")] = json!(value);
            row["programStatus"][key.to_lowercase()] = json!(value);
        }
    }
    // A live PTY can be blocked or finished even when its transport is
    // "running". A newer hook supersedes the last program report. The daemon
    // retains a final done/error report when control returns to the shell.
    let state = field(program, "state")
        .filter(|state| {
            active
                || (!newer_hook
                    && info["shellPromptReady"] == true
                    && matches!(*state, "done" | "error"))
        })
        .or(hook_state)
        .or_else(|| field(info, "status"));
    if let Some(state) = state {
        row["state"] = json!(match state {
            "blocked" | "waiting" if kind == Some("permission") => "waiting_permission",
            "blocked" | "waiting" => "waiting",
            "working" | "running" => "running",
            "error" => "failed",
            other => other,
        });
        if matches!(state, "blocked" | "waiting")
            && let Some(attention @ ("permission" | "question")) = kind
        {
            row["attentionType"] = json!(attention);
        }
    }
    Some(Target {
        session: row,
        endpoint: endpoint.clone(),
        id: id.to_owned(),
    })
}

fn create_payload(name: &str, cwd: &Path, argv: &[String]) -> io::Result<Value> {
    let mut payload = json!({"name":name, "cwd":cwd,"cols":100,"rows":30});
    if let Some((program, args)) = argv.split_first() {
        // Daemon v1 only accepts a login-shell command string. Keep that
        // program entirely static: untrusted argv values travel via env,
        // quoted once at expansion and removed from the child's environment.
        let program = match program.as_str() {
            program @ ("codex" | "claude") => program,
            "antigravity" | "agy" => "agy",
            _ => return Err(invalid()),
        };
        let mut command = String::from("exec /usr/bin/env");
        let mut vars = json!({});
        for (index, arg) in args.iter().enumerate() {
            let key = format!("ELO_LAUNCH_{index}");
            command.push_str(&format!(" -u {key}"));
            vars[key] = json!(arg);
        }
        command.push_str(&format!(" {program}"));
        for index in 0..args.len() {
            command.push_str(&format!(" \"$ELO_LAUNCH_{index}\""));
        }
        payload["command"] = json!(command);
        payload["env"] = vars;
    }
    Ok(payload)
}

pub(super) async fn create(
    home: &Path,
    name: &str,
    cwd: &Path,
    argv: &[String],
) -> io::Result<Option<String>> {
    let payload = create_payload(name, cwd, argv)?;
    let candidates = endpoints(home).await;
    let client = random_id()?;
    let selected = timeout(Duration::from_secs(3), async {
        for endpoint in candidates {
            if let Ok(Ok(channel)) = timeout(
                Duration::from_millis(500),
                Channel::connect(&endpoint, &client, "control"),
            )
            .await
            {
                return Some((endpoint, channel));
            }
        }
        None
    })
    .await
    .unwrap_or_default();
    let Some((endpoint, mut channel)) = selected else {
        return Ok(None);
    };
    // Once create was sent, a lost response must never launch a second PTY.
    let created = timeout(REQUEST_TIMEOUT, channel.request("create", payload)).await??;
    let id = field(&created, "id").ok_or_else(invalid)?;
    Ok(Some(endpoint.route(id)))
}

const BINARY: &str = "stream.binary.v2";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);

struct Channel {
    reader: BufReader<UnixStream>,
    binary: bool,
}

struct Event {
    seq: Option<u64>,
    body: Body,
}

enum Body {
    Data(String),
    Control(Value),
    Barrier(Value),
}

fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}

impl Channel {
    fn new(socket: UnixStream) -> Self {
        Self {
            reader: BufReader::new(socket),
            binary: false,
        }
    }

    async fn connect(endpoint: &Endpoint, client: &str, role: &str) -> io::Result<Self> {
        let ep = endpoint.clone();
        let token = tokio::task::spawn_blocking(move || ep.credentials()).await??;
        let socket = UnixStream::connect(&endpoint.socket).await?;
        verify_peer_uid(&socket)?;
        Self::hello(socket, token.trim(), client, role).await
    }

    async fn hello(socket: UnixStream, token: &str, client: &str, role: &str) -> io::Result<Self> {
        let mut channel = Self::new(socket);
        let mut hello = json!({
            "type":"hello","version":1,"token":token,"clientId":client,"role":role
        });
        if role == "stream" {
            hello["capabilities"] = json!([BINARY]);
        }
        let reply = channel.exchange(hello).await?;
        if reply["type"] != "hello" || reply["daemon"]["protocolVersion"] != 1 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        channel.binary = role == "stream"
            && reply["capabilities"]
                .as_array()
                .is_some_and(|caps| caps.iter().any(|cap| cap == BINARY));
        Ok(channel)
    }

    // Keep using the hello reader: a daemon may pipeline the first frame. Check
    // kind-specific stream_v2 limits before allocating any peer-sized buffer.
    async fn event(&mut self, id: &str) -> io::Result<Event> {
        loop {
            if !self.binary {
                let mut value = self.read().await?;
                if value["sessionId"] != id {
                    continue;
                }
                let body = match value["event"].as_str() {
                    Some("data") => match value["data"].take() {
                        Value::String(text) => Body::Data(text),
                        _ => return Err(invalid()),
                    },
                    Some("attached") => Body::Barrier(value),
                    _ => Body::Control(value),
                };
                return Ok(Event { seq: None, body });
            }
            let len = self.reader.read_u32().await? as usize;
            if len < 11 {
                return Err(invalid());
            }
            let kind = self.reader.read_u8().await?;
            let limit = match kind {
                1 => 1024 * 1024,
                2 => 256 * 1024,
                3 => 64 * 1024,
                _ => return Err(invalid()),
            };
            let sid_len = self.reader.read_u16().await? as usize;
            if sid_len > 128 || len < 11 + sid_len || len - 11 - sid_len > limit {
                return Err(invalid());
            }
            let seq = self.reader.read_u64().await?;
            let mut sid = [0; 128];
            self.reader.read_exact(&mut sid[..sid_len]).await?;
            let mut bytes = vec![0; len - 11 - sid_len];
            self.reader.read_exact(&mut bytes).await?;
            if &sid[..sid_len] != id.as_bytes() {
                continue;
            }
            let body = match kind {
                1 => Body::Data(String::from_utf8(bytes).map_err(|_| invalid())?),
                2 => Body::Control(serde_json::from_slice(&bytes)?),
                _ => Body::Barrier(serde_json::from_slice(&bytes)?),
            };
            return Ok(Event {
                seq: Some(seq),
                body,
            });
        }
    }

    async fn read(&mut self) -> io::Result<Value> {
        let mut buf = Vec::new();
        (&mut self.reader)
            .take(16 * 1024 * 1024 + 1)
            .read_until(b'\n', &mut buf)
            .await?;
        if buf.last() != Some(&b'\n') {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        Ok(serde_json::from_slice(&buf)?)
    }

    async fn exchange(&mut self, frame: Value) -> io::Result<Value> {
        let mut bytes = serde_json::to_vec(&frame)?;
        bytes.push(b'\n');
        self.reader.get_mut().write_all(&bytes).await?;
        let reply = self.read().await?;
        if reply["ok"] != true || reply["id"] != frame["id"] {
            return Err(io::Error::other("moshi-daemon rejected request"));
        }
        Ok(reply)
    }

    async fn write_prompt(&mut self, id: &str, text: &str) -> io::Result<()> {
        let result = self
            .request(
                "write",
                json!({
                    "id":id, "data":format!("{text}\r"), "waitForWrite":true
                }),
            )
            .await?;
        if result["written"] != true {
            return Err(io::ErrorKind::WriteZero.into());
        }
        Ok(())
    }

    async fn request(&mut self, method: &str, payload: Value) -> io::Result<Value> {
        // Exactly one outstanding request per control socket.
        let mut reply = self
            .exchange(json!({"id":"1","type":method,"payload":payload}))
            .await?;
        Ok(reply["payload"].take())
    }
}

pub(super) struct Attachment {
    control: DaemonControl,
    events: Channel,
    initial: Snapshot,
}

struct Snapshot {
    ansi: String,
    text: Option<String>,
    size: (u16, u16),
    attachment: Option<String>,
    seq: Option<u64>,
    generation: Option<u64>,
}

impl Snapshot {
    fn matches(&self, event: &Event) -> bool {
        let Body::Barrier(marker) = &event.body else {
            return false;
        };
        self.attachment.as_deref() == marker["attachmentId"].as_str()
            && self.seq == event.seq
            && self.seq == marker["snapshotSeq"].as_u64()
            && self.generation == marker["generation"].as_u64()
    }
}

impl Target {
    pub async fn prompt(&self, text: &str) -> io::Result<()> {
        timeout(REQUEST_TIMEOUT, async {
            let mut channel = Channel::connect(&self.endpoint, &random_id()?, "control").await?;
            channel.write_prompt(&self.id, text).await
        })
        .await?
    }

    pub async fn attach(&self, size: (u16, u16)) -> io::Result<Attachment> {
        timeout(Duration::from_secs(3), async {
            let client = random_id()?;
            let control = Channel::connect(&self.endpoint, &client, "control").await?;
            let events = Channel::connect(&self.endpoint, &client, "stream").await?;
            self.attach_channels(size, control, events).await
        })
        .await?
    }

    async fn attach_channels(
        &self,
        size: (u16, u16),
        control: Channel,
        mut events: Channel,
    ) -> io::Result<Attachment> {
        let mut control = DaemonControl {
            channel: control,
            id: self.id.clone(),
            binary: events.binary,
            size,
        };
        let initial = control.snapshot(Capture::Initial).await?;
        if initial.attachment.is_some() {
            while !initial.matches(&events.event(&self.id).await?) {}
        }
        control.apply(&Action::Resize(size)).await?;
        Ok(Attachment {
            control,
            events,
            initial,
        })
    }
}

enum Capture {
    Initial,
    Viewport,
    Screen,
}

enum RecoveryRequest {
    Gap,
    Viewport(u64, oneshot::Sender<Delta>),
    Screen(oneshot::Sender<io::Result<Value>>),
}

struct Recovery {
    snapshot: Option<Snapshot>,
    gap: bool,
    request: RecoveryRequest,
    deadline: Instant,
}

impl Recovery {
    fn publish(self, output: &watch::Sender<Output>) {
        let snapshot = self.snapshot.expect("matched attach barrier");
        output.send_modify(|out| {
            out.set_viewport(snapshot.ansi);
            match self.request {
                RecoveryRequest::Gap => {}
                RecoveryRequest::Viewport(cursor, reply) => {
                    if let Some(delta) = out.delta(cursor, true) {
                        let _ = reply.send(delta);
                    }
                }
                RecoveryRequest::Screen(reply) => {
                    let result = snapshot
                        .text
                        .as_deref()
                        .map(|text| out.screen_response(text, snapshot.size))
                        .ok_or_else(invalid);
                    let _ = reply.send(result);
                }
            }
        });
    }
}

impl Attachment {
    pub fn initialize(&mut self, out: &mut Output) {
        out.initialize_daemon(std::mem::take(&mut self.initial.ansi));
    }

    pub async fn run(
        mut self,
        mut input: mpsc::Receiver<Request>,
        output: &watch::Sender<Output>,
    ) -> io::Result<(i32, Option<String>)> {
        let id = self.control.id.clone();
        let mut last_seq = self.initial.seq;
        let mut pending: Option<Recovery> = None;
        loop {
            // Never cancel an in-progress read_exact/read_until when a write,
            // resize, or late mobile subscriber arrives on the other socket.
            let mut next = std::pin::pin!(self.events.event(&id));
            let event = loop {
                let deadline = pending.as_ref().map_or_else(Instant::now, |r| r.deadline);
                tokio::select! {
                    event = &mut next => break event?,
                    _ = sleep_until(deadline), if pending.is_some() => return Err(io::ErrorKind::TimedOut.into()),
                    request = input.recv(), if pending.is_none() => match request {
                        None => return Ok((-1, None)),
                        Some(Request::Input(action, reply)) => {
                            apply_input(&mut self.control, output, action, reply).await?;
                        }
                        Some(Request::Screen(reply)) => {
                            if !reply.is_closed() {
                                pending = self.control.recover(output, RecoveryRequest::Screen(reply)).await?;
                            }
                        }
                        Some(Request::Viewport(cursor, reply)) => {
                            if !reply.is_closed() {
                                let cached = output.borrow().delta(cursor, true);
                                if let Some(delta) = cached {
                                    let _ = reply.send(delta);
                                } else {
                                    pending = self.control.recover(output, RecoveryRequest::Viewport(cursor, reply)).await?;
                                }
                            }
                        }
                    },
                }
            };

            if let Some(snapshot) = pending.as_ref().and_then(|r| r.snapshot.as_ref())
                && snapshot.matches(&event)
            {
                last_seq = event.seq;
                pending.take().unwrap().publish(output);
                continue;
            }
            // Coalesced data reports the final sequence in the batch. Only an
            // explicit dataGap means bytes were dropped; jumps alone are normal.
            if event.seq.is_some() && event.seq <= last_seq {
                continue;
            }
            last_seq = event.seq;
            match event.body {
                Body::Data(data) => {
                    if !pending.as_ref().is_some_and(|r| r.gap) {
                        output.send_modify(|out| out.push_text(data));
                    }
                }
                Body::Control(value) => match value["event"].as_str() {
                    Some("exit") => {
                        // The final cut is carried by the ordered exit event.
                        // A legacy or oversized cut must never hide the code.
                        let code = value["exitCode"].as_i64().unwrap_or(-1) as i32;
                        let viewport = mobile_ansi(&value["finalViewport"], self.control.size).ok();
                        return Ok((code, viewport));
                    }
                    Some("closed") => return Ok((-1, None)),
                    Some("dataGap") => {
                        output.send_modify(Output::invalidate_history);
                        if let Some(recovery) = &mut pending {
                            recovery.gap = true;
                        } else {
                            pending = self.control.recover(output, RecoveryRequest::Gap).await?;
                        }
                    }
                    _ => {}
                },
                Body::Barrier(_) => {}
            }
        }
    }
}

struct DaemonControl {
    channel: Channel,
    id: String,
    binary: bool,
    size: (u16, u16),
}

fn snapshot_size(snapshot: &Value) -> Option<(u16, u16)> {
    Some((
        snapshot["cols"].as_u64()?.try_into().ok()?,
        snapshot["rows"].as_u64()?.try_into().ok()?,
    ))
}

fn render(ansi: &str, size: (u16, u16)) -> io::Result<AuthorityScreen> {
    let mut screen = AuthorityScreen::new(size.0, size.1, 0).map_err(|_| invalid())?;
    screen.feed(ansi.as_bytes());
    Ok(screen)
}

// The daemon's JSON budget is larger than a complete mobile reset frame.
// Remove the saved grid first. Normal-buffer scrollback can also be embedded
// in snapshotAnsi itself, so rebuild only its visible rows on that slow path.
fn mobile_ansi(snapshot: &Value, size: (u16, u16)) -> io::Result<String> {
    let history = snapshot["scrollbackAnsi"].as_str().unwrap_or_default();
    let modes = snapshot["rehydrateSequences"].as_str().unwrap_or_default();
    let grid = snapshot["snapshotAnsi"].as_str().ok_or_else(invalid)?;
    let tail = snapshot["pendingEscapeTailAnsi"]
        .as_str()
        .unwrap_or_default();
    let active_len = modes.len() + grid.len() + tail.len();
    if active_len + history.len() <= MAX_PAYLOAD {
        return Ok([history, modes, grid, tail].concat());
    }
    if active_len <= MAX_PAYLOAD {
        return Ok([modes, grid, tail].concat());
    }
    let screen = render(&[modes, grid].concat(), size)?;
    let mut styled = screen.snapshot_ansi(0);
    if styled.len() + tail.len() <= MAX_PAYLOAD {
        styled.push_str(tail);
        return Ok(styled);
    }

    // Dense true-colour cells may still be too large. Only the plain text
    // can be shortened. Keep complete mode, cursor and pending escape bytes.
    let (x, y) = screen.cursor();
    let cursor = format!("\x1b[{};{}H", y + 1, x + 1);
    let prefix = "\x1bc";
    let budget = MAX_PAYLOAD
        .checked_sub(prefix.len() + modes.len() + cursor.len() + tail.len())
        .ok_or_else(invalid)?;
    let mut text = screen.screen_text(0).replace('\n', "\r\n");
    text.truncate(text.floor_char_boundary(budget));
    Ok([prefix, modes, &text, &cursor, tail].concat())
}

impl DaemonControl {
    async fn snapshot(&mut self, capture: Capture) -> io::Result<Snapshot> {
        let initial = matches!(capture, Capture::Initial);
        let screen = matches!(capture, Capture::Screen);
        let mut payload = json!({"id":self.id,"scrollbackRows":if initial { 100 } else { 0 },
            "finalViewport":true});
        if screen {
            payload["screenText"] = json!(true);
        }
        if self.binary || !initial {
            payload["attachmentId"] = json!(random_id()?);
        }
        let attached = self.channel.request("attach", payload.clone()).await?;
        let attachment = attached["attachmentId"].as_str().map(str::to_owned);
        let seq = attached["snapshotSeq"].as_u64();
        let generation = attached["generation"].as_u64();
        if self.binary && (attachment.is_none() || seq.is_none() || generation.is_none())
            || attachment.is_some() && attached["attachmentId"] != payload["attachmentId"]
        {
            return Err(invalid());
        }
        let snapshot = &attached["snapshot"];
        let size = snapshot_size(snapshot).unwrap_or(self.size);
        let ansi = mobile_ansi(snapshot, size)?;
        let text = if screen {
            // A marker is essential to pair text and cursor. Older daemons
            // can omit screenText, in which case render that same cut once.
            if attachment.is_none() {
                return Err(io::ErrorKind::Unsupported.into());
            }
            Some(match attached["screenText"].as_str() {
                Some(text) => text.to_owned(),
                None => render(&ansi, size)?.screen_text(0),
            })
        } else {
            None
        };
        Ok(Snapshot {
            ansi,
            text,
            size,
            attachment,
            seq,
            generation,
        })
    }

    async fn recover(
        &mut self,
        output: &watch::Sender<Output>,
        request: RecoveryRequest,
    ) -> io::Result<Option<Recovery>> {
        let capture = match request {
            RecoveryRequest::Screen(_) => Capture::Screen,
            _ => Capture::Viewport,
        };
        let snapshot = match timeout(REQUEST_TIMEOUT, self.snapshot(capture)).await? {
            Ok(snapshot) => Some(snapshot),
            Err(err) => {
                if let RecoveryRequest::Screen(reply) = request {
                    let _ = reply.send(Err(err));
                    return Ok(None);
                }
                // The session can disappear from the control registry while
                // its exit is still queued on the other socket. Drain that
                // stream up to the same deadline before declaring failure.
                None
            }
        };
        let markerless = snapshot.as_ref().is_some_and(|s| s.attachment.is_none());
        let recovery = Recovery {
            snapshot,
            gap: matches!(request, RecoveryRequest::Gap),
            request,
            deadline: Instant::now() + REQUEST_TIMEOUT,
        };
        if markerless {
            // Legacy NDJSON without attach markers resumes on the attach reply.
            recovery.publish(output);
            Ok(None)
        } else {
            Ok(Some(recovery))
        }
    }
}

impl Control for DaemonControl {
    async fn apply(&mut self, action: &Action) -> io::Result<()> {
        match action {
            Action::Resize((cols, rows)) => {
                self.channel
                    .request("resize", json!({"id":self.id,"cols":cols,"rows":rows}))
                    .await?;
                self.size = (*cols, *rows);
            }
            Action::Write(data) => {
                let reply = self
                    .channel
                    .request("write", json!({"id":self.id,"data":data}))
                    .await?;
                if reply["written"] != true {
                    return Err(io::ErrorKind::WriteZero.into());
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::super::terminal::{Backend, Terminal};
    use super::*;
    use elo_mobile::terminal_stream::{FrameKind, TerminalFrame};

    async fn reply(stream: &mut Channel, frame: Value) {
        stream
            .reader
            .get_mut()
            .write_all(format!("{frame}\n").as_bytes())
            .await
            .unwrap();
    }

    #[test]
    fn ready_discovery_orders_fresh_records_and_rejects_unsafe_files() {
        use std::fs;
        use std::os::unix::fs::{PermissionsExt, symlink};
        use std::time::UNIX_EPOCH;
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().canonicalize().unwrap();
        let dir = home.join(".moshi/daemon/run/profile");
        fs::create_dir_all(&dir).unwrap();
        let token = dir.join("moshi-v1-test.token");
        fs::write(&token, "T").unwrap();
        fs::set_permissions(&token, fs::Permissions::from_mode(0o600)).unwrap();
        let socket = format!("/tmp/moshi-d-{}/hash/s-1.sock", effective_uid());
        let write = |name: &str, pid: u32, socket: &str, token: &Path| {
            let path = dir.join(format!("moshi-v1-{name}.ready"));
            let record = json!({"pid":pid,"socketPath":socket,"tokenPath":token,"capabilities":["stream.binary.v2"]});
            fs::write(&path, format!("log line\nMOSHI_DAEMON_READY {record}\n")).unwrap();
            path
        };
        let pid = std::process::id();
        let old = write("old", pid, "/tmp/old.sock", &token);
        fs::File::open(old)
            .unwrap()
            .set_modified(UNIX_EPOCH + Duration::from_secs(10))
            .unwrap();
        let fresh = write("fresh", pid, &socket, &token);
        write("dead", i32::MAX as u32, &socket, &token);
        write("invalid", 0, &socket, &token);
        write(
            "other",
            pid,
            &socket,
            &home.join(".config/elo-uplink/host_secret"),
        );
        symlink(&fresh, dir.join("link.ready")).unwrap();
        fs::write(dir.join("broken.ready"), "MOSHI_DAEMON_READY {").unwrap();
        let all = announcements(&home);
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].socket, Path::new(&socket));
        assert_eq!(all[0].token, token);
        assert_eq!(all[1].socket, Path::new("/tmp/old.sock"));
        assert_eq!(owned_bytes(&token, 4096, true).unwrap(), b"T");
        fs::set_permissions(&token, fs::Permissions::from_mode(0o640)).unwrap();
        assert!(owned_bytes(&token, 4096, true).is_err());
        fs::remove_file(&token).unwrap();
        symlink(&fresh, &token).unwrap();
        assert!(owned_bytes(&token, 4096, true).is_err());
        let fake = dir.join("regular.sock");
        fs::write(&fake, "not a socket").unwrap();
        assert!(
            Endpoint {
                socket: fake,
                token
            }
            .credentials()
            .is_err()
        );
    }

    #[test]
    fn daemon_hook_requires_a_matching_pane_pid() {
        let temp = tempfile::tempdir().unwrap();
        let state = temp.path().canonicalize().unwrap();
        std::fs::write(state.join("moshi-d1.transcript.json"),
            json!({"panePid":42,"agent":"claude","payload":{"session_id":"abc","transcript_path":"/ignored"}}).to_string()).unwrap();
        let row = |pid| {
            target(&state, &Endpoint::default(), &json!({"id":"d1","pid":pid}))
                .unwrap()
                .session
        };
        assert_eq!(row(42)["agentSessionID"], "abc");
        assert_eq!(row(42)["agentType"], "claude");
        assert!(row(41)["agentSessionID"].is_null());
        let explicit = target(
            &state,
            &Endpoint::default(),
            &json!({
                "id":"d1","pid":42,"agentType":"codex","agentSessionID":"explicit"
            }),
        )
        .unwrap();
        assert_eq!(explicit.session["agentSessionID"], "explicit");
        assert_eq!(explicit.session["agentType"], "codex");
    }

    #[test]
    fn daemon_ignores_launch_wrappers_but_keeps_descriptive_osc_titles() {
        let row = |title: &str| {
            let info = json!({"id":"d1","title":title,"programStatus":{"app":"agy"}});
            target(Path::new("."), &Endpoint::default(), &info)
                .unwrap()
                .session
        };
        for title in [
            "env MOSHI_LAUNCH_ID=7961f1fdedde468d AGY_CLI_DISABLE_AUTO_UPDATE=true agy    ",
            "cd /work && env MOSHI_LAUNCH_ID=abc agy",
            "  env AGY_CLI_DISABLE_AUTO_UPDATE=true agy",
            "env FOO=1 CLAUDE_CONFIG_DIR=/tmp claude",
            "env CODEX_HOME=/tmp codex",
            " \t ",
        ] {
            assert!(row(title).get("title").is_none(), "{title:?}");
        }
        assert_eq!(row("Review search")["agentType"], "antigravity");
        assert_eq!(
            row("env variables in CODEX_HOME")["title"],
            "env variables in CODEX_HOME"
        );
    }

    fn daemon_host(home: &Path, reports: Value) -> super::super::HostHandlers {
        use super::super::{Agents, Discovery, Files, HostHandlers, HostSessionMetaV1, Summarizer};
        use std::sync::Arc;

        let daemons = collect_targets(
            &home.join(".moshi/state"),
            vec![(0, Endpoint::default(), reports)],
        );
        let meta = HostSessionMetaV1::new(home, "h");
        HostHandlers {
            home: home.to_owned(),
            display_name: "Test".into(),
            address: String::new(),
            username: String::new(),
            host_id: "h".into(),
            always_on: true,
            discovery: tokio::sync::Mutex::new(Some(Arc::new(Discovery {
                completed: std::time::Instant::now(),
                tmux: vec![],
                daemons,
            }))),
            terminals: Default::default(),
            files: Files::new(vec![], home).unwrap(),
            agents: Agents::new(home.to_owned(), Arc::default(), None),
            summaries: Summarizer::new(home, meta.clone(), Arc::default()),
            meta,
        }
    }

    #[tokio::test]
    async fn antigravity_sessions_and_inbox_share_native_titles_and_program_state() {
        use super::super::{MobileHandlers, RequestContext};
        use std::fs;

        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().canonicalize().unwrap();
        let state = home.join(".moshi/state");
        let cli = home.join(".gemini/antigravity-cli");
        fs::create_dir_all(&state).unwrap();
        fs::create_dir_all(&cli).unwrap();
        let first = "0011ac34-14de-4756-bb54-3e5bd92cd0cb";
        let second = "d576e891-51ed-44ea-a600-59309fcd4303";
        let english = "Remove sidebar docking and optimize code search…";
        let chinese = "调研外部和本地网页无法打开问题";
        let db = rusqlite::Connection::open(cli.join("conversation_summaries.db")).unwrap();
        db.execute_batch(
            "CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT)",
        )
        .unwrap();
        db.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2)",
            [first, english],
        )
        .unwrap();
        let meta = json!({"v":1,"hostId":"h","entries":{
            format!("antigravity:{first}"):{"title":"Earlier title","titleSource":"native","titleLocked":true},
            format!("antigravity:{second}"):{"title":chinese,"titleSource":"native","titleLocked":true}
        }});
        fs::write(state.join("host-session-meta.json"), meta.to_string()).unwrap();
        for (daemon, pid, id) in [
            ("d8152622c7b", 55807, first),
            ("d15ed0e3cf6", 55806, second),
        ] {
            let hook = json!({"panePid":pid,"agent":"antigravity","payload":{"conversationId":id}});
            fs::write(
                state.join(format!("moshi-{daemon}.transcript.json")),
                hook.to_string(),
            )
            .unwrap();
        }
        let endpoint = Endpoint::default();
        let wrapper =
            "env MOSHI_LAUNCH_ID=4e2cf92ba78ba611 AGY_CLI_DISABLE_AUTO_UPDATE=true agy    ";
        for (a, b) in [("done", "idle"), ("running", "waiting")] {
            let host = daemon_host(
                &home,
                json!([
                    {"id":"d8152622c7b","name":"ELO-2191161b-antigravity","pid":55807,"title":wrapper,
                     "status":"running","programStatus":{"app":"antigravity","state":a}},
                    {"id":"d15ed0e3cf6","name":"ELO-9782f9c5-antigravity","pid":55806,"title":wrapper,
                     "status":"running","programStatus":{"app":"agy","state":b}}
                ]),
            );
            let sessions = host.sessions().await;
            let inbox = host
                .command(
                    RequestContext {
                        device_id: "test",
                        relay: true,
                    },
                    elo_mobile::firewall::lookup("mobile:inbox").unwrap(),
                    json!({}),
                )
                .await
                .unwrap();
            let items = inbox["items"].as_array().unwrap();
            assert_eq!(sessions.len(), 2);
            assert_eq!(items.len(), 2);
            for (daemon, id, title, state) in [
                ("d8152622c7b", first, english, a),
                ("d15ed0e3cf6", second, chinese, b),
            ] {
                let route = endpoint.route(daemon);
                let row = sessions.iter().find(|r| r["id"] == route).unwrap();
                let item = items.iter().find(|i| i["sessionId"] == route).unwrap();
                assert_eq!(row["agentType"], "antigravity");
                assert_eq!(row["agentSessionID"], id);
                assert_eq!(
                    host.binding(&route).await,
                    Some(format!("antigravity:{id}"))
                );
                assert_eq!(row["title"], title);
                assert_eq!(row["state"], state);
                assert_eq!(item["agentType"], "antigravity");
                assert_eq!(item["title"], title);
                assert_eq!(item["summaryTitle"], title);
                assert_eq!(
                    item["state"],
                    if state == "done" { "completed" } else { state }
                );
            }
        }
    }

    #[tokio::test]
    async fn daemon_program_status_and_inferred_chat_share_the_live_route() {
        use super::super::{MobileHandlers, RequestContext};
        use std::fs;

        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().canonicalize().unwrap();
        let logs = home.join(".claude/projects/app");
        fs::create_dir_all(&logs).unwrap();
        fs::write(
            logs.join("chat.jsonl"),
            format!(
                "{}\n{}\n",
                json!({"type":"user","cwd":home,"message":{"content":"Fix the live session"}}),
                json!({"type":"assistant","message":{"content":"Ready"}})
            ),
        )
        .unwrap();
        let endpoint = Endpoint::default();
        let reports = json!([
            {"id":"live","status":"running","oscCwd":home,
             "programStatus":{"state":"blocked","kind":"question","app":"claude-code"}},
            {"id":"permission","programStatus":{"state":"blocked","kind":"permission"}},
            {"id":"auth","programStatus":{"state":"blocked","kind":"auth"}},
            {"id":"busy","status":"idle","programStatus":{"state":"working"}},
            {"id":"running","programStatus":{"state":"running"}},
            {"id":"done","status":"running","programStatus":{"state":"done"}},
            {"id":"returned","shellPromptReady":true,"programStatus":{"state":"done","active":false}},
            {"id":"idle","status":"running","programStatus":{"state":"idle"}},
            {"id":"inactive","status":"running","programStatus":{"state":"blocked","active":false}},
            {"id":"new-hook","options":{"@moshi_state":"waiting_permission","@moshi_seq":"7"},
             "programStatus":{"state":"working","hookSeq":6}}
        ]);
        let host = daemon_host(&home, reports);
        let sessions = host.sessions().await;
        let inbox = host.inbox().await;
        let items = inbox["items"].as_array().unwrap();
        assert_eq!(sessions.len(), 10);
        assert_eq!(items.len(), sessions.len());
        for (name, state, projected) in [
            ("live", "waiting", "waiting"),
            ("permission", "waiting_permission", "waiting"),
            ("auth", "waiting", "waiting"),
            ("busy", "running", "running"),
            ("running", "running", "running"),
            ("done", "done", "completed"),
            ("returned", "done", "completed"),
            ("idle", "idle", "idle"),
            ("inactive", "running", "running"),
            ("new-hook", "waiting_permission", "waiting"),
        ] {
            let id = endpoint.route(name);
            let row = sessions.iter().find(|s| s["id"] == id).unwrap();
            let item = items.iter().find(|i| i["sessionId"] == id).unwrap();
            assert_eq!(row["state"], state, "{name}");
            assert_eq!(item["state"], projected, "{name}");
            assert_eq!(item["canApprove"], false);
            assert_eq!(item["bell"], projected == "waiting");
            if name == "live" {
                assert_eq!(row["agentSessionID"], "chat");
                assert_eq!(row["title"], "Fix the live session");
                assert_eq!(item["waitingKind"], "question");
            }
        }
        let request = |name| {
            host.command(
                RequestContext {
                    device_id: "test",
                    relay: true,
                },
                elo_mobile::firewall::lookup(name).unwrap(),
                json!({"sessionId":endpoint.route("live")}),
            )
        };
        let chat = request("mobile:session-chat").await.unwrap();
        assert_eq!(chat["agentSessionID"], "chat");
        let mut pending = Box::pin(
            host.agents.approvals.request(
                json!({"sessionId":"claude:chat","tool":"Bash"})
                    .as_object()
                    .unwrap()
                    .clone(),
                std::future::pending(),
            ),
        );
        tokio::select! {
            _ = &mut pending => panic!("approval resolved early"),
            _ = tokio::task::yield_now() => {},
        }
        let approval = request("mobile:session-approval").await.unwrap();
        let inbox = host.inbox().await;
        let items = inbox["items"].as_array().unwrap();
        assert_eq!(items.len(), sessions.len());
        let live = items
            .iter()
            .find(|i| i["sessionId"] == endpoint.route("live"))
            .unwrap();
        assert_eq!(live["canApprove"], true);
        assert_eq!(live["approvalId"], approval["id"]);
        assert_eq!(live["waitingKind"], "permission");
    }

    #[tokio::test]
    async fn list_prefers_newest_daemon_and_prompt_uses_control_channel() {
        let (client, peer) = UnixStream::pair().unwrap();
        let mut peer = Channel::new(peer);
        let handle = tokio::spawn(async move {
            let list = peer.read().await.unwrap();
            assert_eq!(list["type"], "list");
            let row = json!({"id":"d1","name":"live","cwd":"/a","oscCwd":"/b","status":"running",
                "daemon":{"agentSession":{"agent":"codex","sessionId":"thread"}},
                "programStatus":{"kind":"thinking","state":"working","message":"Reading files"},
                "options":{"secret":"never-forward"}});
            reply(
                &mut peer,
                json!({"ok":true,"id":list["id"],"payload":[row]}),
            )
            .await;
            let write = peer.read().await.unwrap();
            assert_eq!(write["type"], "write");
            assert_eq!(
                write["payload"],
                json!({"id":"d1","data":"a;\nb\r","waitForWrite":true})
            );
            reply(
                &mut peer,
                json!({"ok":true,"id":write["id"],"payload":{"written":true}}),
            )
            .await;
        });
        let mut channel = Channel::new(client);
        let list = channel.request("list", Value::Null).await.unwrap();
        let newest = Endpoint {
            socket: "/tmp/new.sock".into(),
            ..Default::default()
        };
        let route = newest.route("d1");
        let targets = collect_targets(
            Path::new("/"),
            vec![
                (1, Endpoint::default(), json!([{"id":"d1","name":"old"}])),
                (0, newest, list),
            ],
        );
        assert_eq!(targets.len(), 1);
        let row = &targets[0].session;
        assert_eq!(row["id"], route);
        assert_eq!(row["remoteSessionID"], route);
        assert_eq!(row["directory"], "/b");
        assert_eq!(row["agentSessionID"], "thread");
        assert_eq!(row["agentType"], "codex");
        assert_eq!(row["programStatusLabel"], "Reading files");
        assert_eq!(row["programStatusKind"], "thinking");
        assert_eq!(row["programStatusState"], "working");
        assert!(!row.to_string().contains("never-forward"));
        channel.write_prompt(&targets[0].id, "a;\nb").await.unwrap();
        handle.await.unwrap();
    }

    #[test]
    fn daemon_launch_passes_literal_arguments_through_the_real_shell_contract() {
        use std::os::unix::fs::PermissionsExt;
        let home = tempfile::tempdir().unwrap();
        for program in ["claude", "agy"] {
            let exe = home.path().join(program);
            std::fs::write(&exe, "#!/bin/sh\nprintf '%s\\0' \"$@\"\n").unwrap();
            std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let text = "'$HOME; $(touch unexpected)\n--another-option";
        for (agent, program, flag) in [
            ("claude", "claude", "--"),
            ("agy", "agy", "--prompt-interactive"),
            ("antigravity", "agy", "--prompt-interactive"),
        ] {
            let start = create_payload("n", home.path(), &[agent.into()]).unwrap();
            assert_eq!(start["command"], format!("exec /usr/bin/env {program}"));
            let args = [agent, "--resume", "one", flag, text].map(String::from);
            let payload = create_payload("n", home.path(), &args).unwrap();
            assert!(!payload["command"].as_str().unwrap().contains(text));
            let mut cmd = std::process::Command::new("/bin/sh");
            cmd.arg("-c")
                .arg(payload["command"].as_str().unwrap())
                .env_clear()
                .env("PATH", format!("{}:/usr/bin:/bin", home.path().display()))
                .current_dir(home.path());
            for (key, value) in payload["env"].as_object().unwrap() {
                cmd.env(key, value.as_str().unwrap());
            }
            let result = cmd.output().unwrap();
            assert!(result.status.success());
            assert_eq!(
                result.stdout,
                format!("--resume\0one\0{flag}\0{text}\0").as_bytes()
            );
            assert!(!home.path().join("unexpected").exists());
        }
        assert!(create_payload("n", home.path(), &["agy --resume".into()]).is_err());
    }

    async fn binary(stream: &mut UnixStream, kind: u8, seq: u64, payload: &[u8]) {
        stream.write_u32((15 + payload.len()) as u32).await.unwrap();
        stream.write_u8(kind).await.unwrap();
        stream.write_u16(4).await.unwrap();
        stream.write_u64(seq).await.unwrap();
        stream.write_all(b"term").await.unwrap();
        stream.write_all(payload).await.unwrap();
    }

    async fn attach_reply(peer: &mut Channel, stream: &mut UnixStream, seq: u64, ansi: &str) {
        let request = peer.read().await.unwrap();
        assert_eq!(request["type"], "attach");
        assert_eq!(request["payload"]["finalViewport"], true);
        assert_eq!(
            request["payload"]["scrollbackRows"],
            if seq == 2 { 100 } else { 0 }
        );
        let marker = json!({"attachmentId":request["payload"]["attachmentId"],"snapshotSeq":seq,"generation":42});
        let mut payload = marker.clone();
        payload["snapshot"] = json!({"snapshotAnsi":ansi});
        reply(
            peer,
            json!({"id":request["id"],"ok":true,"payload":payload}),
        )
        .await;
        binary(stream, 3, seq, marker.to_string().as_bytes()).await;
    }

    async fn binary_terminal(initial: &str) -> (Terminal, Channel, UnixStream) {
        let (control, peer) = UnixStream::pair().unwrap();
        let (events, stream) = UnixStream::pair().unwrap();
        let mut peer = Channel::new(peer);
        let mut stream = Channel::new(stream);
        let target = Target {
            session: Value::Null,
            endpoint: Endpoint::default(),
            id: "term".into(),
        };
        let (attached, ()) = tokio::join!(
            async {
                let events = Channel::hello(events, "token", "client", "stream")
                    .await
                    .unwrap();
                target
                    .attach_channels((80, 24), Channel::new(control), events)
                    .await
                    .unwrap()
            },
            async {
                let hello = stream.read().await.unwrap();
                assert_eq!(hello["capabilities"], json!([BINARY]));
                reply(&mut stream, json!({"type":"hello","ok":true,"daemon":{"protocolVersion":1},"capabilities":[BINARY]})).await;
                binary(stream.reader.get_mut(), 1, 1, b"before-cut").await;
                attach_reply(&mut peer, stream.reader.get_mut(), 2, initial).await;
                let request = peer.read().await.unwrap();
                assert_eq!(request["type"], "resize");
                reply(
                    &mut peer,
                    json!({"id":request["id"],"ok":true,"payload":{"resized":true}}),
                )
                .await;
            }
        );
        let term = Terminal::start(
            "id".into(),
            "dev".into(),
            "src".into(),
            "moshi-daemon",
            (80, 24),
            Backend::Daemon(attached),
        )
        .unwrap();
        (term, peer, stream.reader.into_inner())
    }

    #[tokio::test]
    async fn binary_stream_recovers_both_gap_types_at_the_matching_attach_barrier() {
        timeout(Duration::from_secs(5), async {
            let (term, mut peer, mut stream) = binary_terminal("start").await;
            let stream = &mut stream;
            let mut strict = term.subscribe(0, false).unwrap().frames;
            assert_eq!(strict.recv().await.unwrap().payload, b"start");
            binary(stream, 1, 5, "合并".as_bytes()).await;
            binary(stream, 1, 5, b"duplicate").await;
            assert_eq!(strict.recv().await.unwrap().payload, "合并".as_bytes());
            // Overflow replay history. A strict subscriber sends no attach request.
            binary(stream, 1, 6, &vec![b'x'; 300_000]).await;
            let error = strict.recv().await.unwrap();
            assert_eq!(error.kind, FrameKind::GapError);
            assert!(error.payload.is_empty());
            let poll = json!({"cursor":0});
            let (a, b, ()) = tokio::join!(
                term.clone().poll(&poll),
                term.clone().poll(&poll),
                attach_reply(&mut peer, stream, 7, "viewport")
            );
            let a = a.unwrap();
            assert_eq!(a, b.unwrap());
            assert_eq!(a["data"], "viewport");
            assert_eq!(a["reset"], true);
            assert_eq!(a["cursor"], error.cursor);
            let mut resumed = term.subscribe(error.cursor, true).unwrap().frames;
            binary(stream, 2, 8, br#"{"event":"dataGap","sessionId":"term"}"#).await;
            binary(stream, 1, 9, b"discarded").await;
            attach_reply(&mut peer, stream, 10, "recovered").await;
            let reset = resumed.recv().await.unwrap();
            assert_eq!(reset.kind, FrameKind::Reset);
            assert_eq!(reset.payload, b"recovered");
            binary(stream, 1, 10, b"covered").await;
            binary(stream, 1, 11, b"live").await;
            let next = resumed.recv().await.unwrap();
            assert_eq!(next.kind, FrameKind::Data);
            assert_eq!(next.payload, b"live");
            binary(
                stream,
                2,
                12,
                br#"{"event":"exit","sessionId":"term","exitCode":7}"#,
            )
            .await;
            assert_eq!(
                resumed.recv().await.unwrap(),
                elo_mobile::terminal_stream::TerminalFrame::exit(next.cursor, 7)
            );
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn screen_text_waits_for_the_matching_cut_and_preserves_later_data() {
        timeout(Duration::from_secs(5), async {
            let (term, mut peer, mut stream) = binary_terminal("start").await;
            let (screen, ()) = tokio::join!(term.screen(), async {
                let request = peer.read().await.unwrap();
                assert_eq!(request["type"], "attach");
                assert_eq!(request["payload"]["screenText"], true);
                assert_eq!(request["payload"]["scrollbackRows"], 0);
                let marker = json!({"attachmentId":request["payload"]["attachmentId"],"snapshotSeq":5,"generation":42});
                let mut payload = marker.clone();
                payload["snapshot"] = json!({"snapshotAnsi":"startbefore","cols":90,"rows":30});
                payload["screenText"] = json!("authority");
                reply(&mut peer, json!({"id":request["id"],"ok":true,"payload":payload})).await;
                binary(&mut stream, 1, 4, b"before").await;
                binary(&mut stream, 3, 5, marker.to_string().as_bytes()).await;
                binary(&mut stream, 1, 6, b"after").await;
            });
            let screen = screen.unwrap();
            assert_eq!(screen, json!({"ok":true,"text":"authority","cursor":2,"columns":90,"rows":30}));
            let next = term.clone().poll(&json!({"cursor":screen["cursor"]})).await.unwrap();
            assert_eq!(next["data"], "after");
        }).await.unwrap();
    }

    #[tokio::test]
    async fn final_viewport_survives_an_overflow_and_a_racing_rejected_attach() {
        timeout(Duration::from_secs(5), async {
            let (term, mut peer, mut stream) = binary_terminal("start").await;
            let mut strict = term.subscribe(0, false).unwrap().frames;
            assert_eq!(strict.recv().await.unwrap().payload, b"start");
            binary(&mut stream, 1, 3, &vec![b'x'; 300_000]).await;
            let gap = strict.recv().await.unwrap();
            assert_eq!(gap.kind, FrameKind::GapError);
            let input = json!({"cursor":0});
            let (poll, ()) = tokio::join!(term.clone().poll(&input), async {
                let request = peer.read().await.unwrap();
                assert_eq!(request["type"], "attach");
                reply(&mut peer, json!({"id":request["id"],"ok":false})).await;
                binary(
                    &mut stream,
                    2,
                    4,
                    br#"{"event":"exit","exitCode":17,"finalViewport":{"snapshotAnsi":"final"}}"#,
                )
                .await;
            });
            let poll = poll.unwrap();
            assert_eq!(poll["reset"], true);
            assert_eq!(poll["data"], "final");
            assert_eq!(poll["exitCode"], 17);
            assert_eq!(poll["cursor"], gap.cursor);
            assert_eq!(term.clone().poll(&input).await.unwrap(), poll);
            let mut frames = term.subscribe(0, true).unwrap().frames;
            let reset = frames.recv().await.unwrap();
            assert_eq!(reset.kind, FrameKind::Reset);
            assert_eq!(reset.payload, b"final");
            assert_eq!(
                frames.recv().await.unwrap(),
                TerminalFrame::exit(reset.cursor, 17)
            );
            assert!(frames.recv().await.is_none());
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn legacy_exit_without_a_final_cut_reports_an_unrecoverable_gap_and_exit() {
        timeout(Duration::from_secs(5), async {
            let (term, mut peer, mut stream) = binary_terminal("start").await;
            binary(&mut stream, 2, 3, br#"{"event":"dataGap"}"#).await;
            let request = peer.read().await.unwrap();
            reply(&mut peer, json!({"id":request["id"],"ok":false})).await;
            binary(&mut stream, 2, 4, br#"{"event":"exit","exitCode":5}"#).await;
            let mut frames = term.subscribe(1, true).unwrap().frames;
            let gap = frames.recv().await.unwrap();
            assert_eq!(gap.kind, FrameKind::GapError);
            assert_eq!(
                frames.recv().await.unwrap(),
                TerminalFrame::exit(gap.cursor, 5)
            );
            let poll = term.poll(&json!({"cursor":0})).await.unwrap();
            assert_eq!(poll["gap"], true);
            assert_eq!(poll["data"], "");
            assert_eq!(poll["exitCode"], 5);
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn large_initial_and_gap_snapshots_recover_inside_a_single_mobile_frame() {
        timeout(Duration::from_secs(10), async {
            let large = format!("{}hello", "\x1b[0m".repeat(MAX_PAYLOAD / 4));
            let (term, mut peer, mut stream) = binary_terminal(&large).await;
            let mut frames = term.subscribe(0, true).unwrap().frames;
            let initial = frames.recv().await.unwrap();
            assert!(initial.encode().is_ok());
            assert!(
                String::from_utf8(initial.payload)
                    .unwrap()
                    .contains("hello")
            );
            binary(&mut stream, 2, 3, br#"{"event":"dataGap"}"#).await;
            attach_reply(&mut peer, &mut stream, 4, &large).await;
            let reset = frames.recv().await.unwrap();
            assert_eq!(reset.kind, FrameKind::Reset);
            assert!(reset.encode().is_ok());
            assert!(String::from_utf8(reset.payload).unwrap().contains("hello"));
            binary(&mut stream, 1, 5, b"later").await;
            assert_eq!(frames.recv().await.unwrap().payload, b"later");
        })
        .await
        .unwrap();
    }

    #[test]
    fn oversized_history_and_dense_colour_preserve_visible_text_and_the_pending_escape() {
        let modes = "\x1b[?2004h";
        let tail = "\x1b[38;";
        let mut snapshot = json!({
            "scrollbackAnsi":"x".repeat(MAX_PAYLOAD),
            "rehydrateSequences":modes,
            "snapshotAnsi":"now",
            "pendingEscapeTailAnsi":tail
        });
        assert_eq!(
            mobile_ansi(&snapshot, (80, 24)).unwrap(),
            format!("{modes}now{tail}")
        );
        snapshot["snapshotAnsi"] =
            json!("\x1b[38;2;255;110;100mA\x1b[38;2;110;255;100mB".repeat(60_000));
        let ansi = mobile_ansi(&snapshot, (500, 240)).unwrap();
        assert!(ansi.len() <= MAX_PAYLOAD);
        assert!(ansi.starts_with("\x1bc"));
        assert!(ansi.ends_with(tail));
        assert_eq!(
            render(&ansi, (500, 240)).unwrap().screen_text(0),
            vec!["AB".repeat(250); 240].join("\n")
        );
    }

    #[tokio::test]
    async fn binary_length_is_checked_before_allocating_or_reading_a_payload() {
        let (events, mut stream) = UnixStream::pair().unwrap();
        let mut events = Channel::new(events);
        events.binary = true;
        stream.write_u32(u32::MAX).await.unwrap();
        stream.write_u8(1).await.unwrap();
        stream.write_u16(4).await.unwrap();
        assert!(
            matches!(events.event("term").await, Err(err) if err.kind() == io::ErrorKind::InvalidData)
        );
    }

    #[tokio::test]
    async fn daemon_control_and_stream_share_a_client_and_replay_live_output() {
        let (control, peer) = UnixStream::pair().unwrap();
        let (events, stream) = UnixStream::pair().unwrap();
        let server = tokio::spawn(async move {
            let mut peer = Channel::new(peer);
            let mut stream = Channel::new(stream);
            for (role, socket) in [("control", &mut peer), ("stream", &mut stream)] {
                let hello = socket.read().await.unwrap();
                assert_eq!(hello["role"], role);
                assert_eq!(hello["clientId"], "same");
                assert_eq!(hello["token"], "private");
                reply(
                    socket,
                    json!({"type":"hello","ok":true,"daemon":{"protocolVersion":1}}),
                )
                .await;
            }
            for (method, result) in [
                ("attach", json!({"snapshot":{"snapshotAnsi":"before"}})),
                ("resize", json!({"resized":true})),
                ("write", json!({"written":true})),
            ] {
                let request = peer.read().await.unwrap();
                assert_eq!(request["type"], method);
                assert_eq!(request["payload"]["id"], "term");
                if method == "write" {
                    assert_eq!(request["payload"]["data"], "test");
                }
                reply(
                    &mut peer,
                    json!({"id":request["id"],"ok":true,"payload":result}),
                )
                .await;
            }
            reply(
                &mut stream,
                json!({"type":"event","event":"data","sessionId":"term","data":"after"}),
            )
            .await;
            let request = peer.read().await.unwrap();
            assert_eq!(request["type"], "attach");
            assert_eq!(request["payload"]["screenText"], true);
            reply(&mut peer, json!({"id":request["id"],"ok":false})).await;
            reply(
                &mut stream,
                json!({"event":"data","sessionId":"term","data":"still live"}),
            )
            .await;
            // A v1 peer can support attach markers without either the binary
            // sequence header or the optional screenText response field.
            let request = peer.read().await.unwrap();
            assert_eq!(request["type"], "attach");
            let marker = &request["payload"]["attachmentId"];
            reply(
                &mut peer,
                json!({"id":request["id"],"ok":true,"payload":{
                    "attachmentId":marker,"snapshot":{"snapshotAnsi":"beforeafterstill live"}
                }}),
            )
            .await;
            reply(
                &mut stream,
                json!({"event":"attached","sessionId":"term","attachmentId":marker}),
            )
            .await;
            // Closing an attachment must disconnect the client, never send kill.
            assert!(peer.read().await.is_err());
        });
        timeout(Duration::from_secs(3), async {
            let control = Channel::hello(control, "private", "same", "control")
                .await
                .unwrap();
            let events = Channel::hello(events, "private", "same", "stream")
                .await
                .unwrap();
            let target = Target {
                session: Value::Null,
                endpoint: Endpoint::default(),
                id: "term".into(),
            };
            let attach = target
                .attach_channels((80, 24), control, events)
                .await
                .unwrap();
            let term = Terminal::start(
                "id".into(),
                "device".into(),
                "source".into(),
                "moshi-daemon",
                (80, 24),
                Backend::Daemon(attach),
            )
            .unwrap();
            term.send(Action::Write("test".into())).await.unwrap();
            let mut frames = term.subscribe(0, true).unwrap().frames;
            let mut output = Vec::new();
            while output.len() < "beforeafter".len() {
                output.extend(frames.recv().await.unwrap().payload);
            }
            assert_eq!(output, b"beforeafter");
            assert!(term.screen().await.is_err());
            assert_eq!(frames.recv().await.unwrap().payload, b"still live");
            let screen = term.screen().await.unwrap();
            assert_eq!(screen["text"], "beforeafterstill live");
            assert_eq!(screen["cursor"], 3);
            term.close();
            server.await.unwrap();
        })
        .await
        .unwrap();
    }
}
