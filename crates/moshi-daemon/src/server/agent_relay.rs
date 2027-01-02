//! Isolated Structured Agent Relay host (RFC 0005).
//!
//! Runs on a dedicated Unix domain socket with an independent 0600 auth token that is NEVER
//! injected into terminal PTY environments (`MOSHI_DAEMON` / `MOSHI_DAEMON_TOKEN_FILE`).
//! Owns local structured Agent child process groups across Electron restarts, provides
//! lossless bounded disk spooling with OS pipe backpressure, preserves pending JSON-RPC
//! server requests independently, and enforces single-attachment write ownership.

use crate::endpoint::{
    EndpointListener, Paths, PeerStream,
    files::{atomic_file, ensure_dir, random_hex},
    socket_inode, trust_socket_path, wait_for_client,
};
use crate::protocol::{now_ms, token_matches};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Seek, SeekFrom, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::os::unix::process::{CommandExt, ExitStatusExt};
#[cfg(test)]
use std::path::Path;
use std::path::PathBuf;
use std::process::{ChildStdin, Command, Stdio};
use std::sync::{
    Arc, Condvar, Mutex,
    atomic::{AtomicBool, AtomicU64, Ordering},
    mpsc::{self, SyncSender, TrySendError},
};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

const RELAY_PROTOCOL_VERSION: u64 = 1;
const MAX_CONTROL_LINE: usize = 2 * 1024 * 1024; // 2 MiB per chunked control frame
const MAX_STDOUT_LINE: usize = 16 * 1024 * 1024; // 16 MiB per Agent JSONL line
const SPOOL_MAX_BYTES: usize = 16 * 1024 * 1024; // 16 MiB lossless spool before backpressure
const MAX_PENDING_REQUESTS: usize = 64;
const MAX_INFLIGHT_WRITE_BYTES: usize = 256 * 1024 * 1024; // 256 MiB assembled multi-image turn
const STDIN_QUEUE_CAPACITY: usize = 64;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

fn is_forbidden_child_env(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    upper.starts_with("MOSHI_") || upper.starts_with("TMUX") || upper.starts_with("RELAY_")
}

fn json_id_key(value: &Value) -> Option<String> {
    match value {
        Value::String(s) if !s.is_empty() => Some(format!("s:{s}")),
        Value::Number(n) => Some(format!("n:{n}")),
        _ => None,
    }
}

/// Detects inbound JSON-RPC server requests (e.g. ACP `session/request_permission`,
/// Codex approval server requests, Claude `control_request`) that must survive
/// restarts independently of the output spool.
fn extract_server_request_id(line: &str) -> Option<String> {
    let parsed: Value = serde_json::from_str(line).ok()?;
    let obj = parsed.as_object()?;
    if obj.get("type").and_then(Value::as_str) == Some("control_request") {
        return obj
            .get("request_id")
            .and_then(json_id_key)
            .or_else(|| obj.get("id").and_then(json_id_key));
    }
    if obj.get("method").and_then(Value::as_str).is_some() {
        return obj.get("id").and_then(json_id_key);
    }
    None
}

/// Detects client JSON-RPC responses so answered server requests are removed from
/// the pending table.
fn extract_client_response_id(payload: &str) -> Option<String> {
    for line in payload.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(parsed) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let Some(obj) = parsed.as_object() else {
            continue;
        };
        if obj.get("type").and_then(Value::as_str) == Some("control_response") {
            if let Some(id) = obj
                .get("response")
                .and_then(|r| r.get("request_id"))
                .and_then(json_id_key)
                .or_else(|| obj.get("request_id").and_then(json_id_key))
            {
                return Some(id);
            }
        }
        if obj.get("method").is_none() && (obj.contains_key("result") || obj.contains_key("error"))
        {
            if let Some(id) = obj.get("id").and_then(json_id_key) {
                return Some(id);
            }
        }
    }
    None
}

fn write_json_line(stream: &Arc<Mutex<PeerStream>>, value: &Value) -> io::Result<()> {
    let mut bytes = serde_json::to_vec(value)?;
    bytes.push(b'\n');
    let mut guard = stream.lock().unwrap();
    guard.write_all(&bytes)?;
    guard.flush()
}

fn read_bounded_line<R: BufRead>(reader: &mut R, max_bytes: usize) -> io::Result<Option<String>> {
    let mut buf = Vec::new();
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            break;
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            if buf.len() + pos > max_bytes {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "Line exceeds maximum allowed length",
                ));
            }
            buf.extend_from_slice(&available[..pos]);
            reader.consume(pos + 1);
            break;
        }
        let len = available.len();
        if buf.len() + len > max_bytes {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Line exceeds maximum allowed length",
            ));
        }
        buf.extend_from_slice(available);
        reader.consume(len);
    }
    if buf.last() == Some(&b'\r') {
        buf.pop();
    }
    String::from_utf8(buf)
        .map(Some)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "Frame is not valid UTF-8"))
}

struct SpoolRecord {
    seq: u64,
    line: String,
    bytes: usize,
}

struct Attachment {
    id: String,
    conn_id: u64,
    writer: Arc<Mutex<PeerStream>>,
}

struct ChunkBuffer {
    next_index: u64,
    data: Vec<u8>,
}

struct RelayInner {
    relay_id: String,
    chat_id: String,
    operation_id: String,
    pid: u32,
    started_at_ms: u64,
    idle_stop_seconds: u64,
    spool_path: PathBuf,
    spool_file: Option<File>,
    spool_bytes: usize,
    stdin_tx: Option<SyncSender<Vec<u8>>>,
    next_seq: u64,
    acked_seq: u64,
    unacked_bytes: usize,
    records: VecDeque<SpoolRecord>,
    pending_requests: BTreeMap<String, String>,
    handshake_meta: Value,
    ownership_gen: u64,
    attachment: Option<Attachment>,
    chunks: HashMap<String, ChunkBuffer>,
    detached_since: Option<Instant>,
    live: bool,
    stdout_ended: bool,
    exit_code: Option<i32>,
    exit_signal: Option<String>,
    stopping_deadline: Option<Instant>,
    escalated_kill: bool,
    closed: bool,
}

impl RelayInner {
    fn is_reclaimable(&self) -> bool {
        !self.live
            && self.stdout_ended
            && self.attachment.is_none()
            && self.acked_seq + 1 >= self.next_seq
    }

    fn summary(&self) -> Value {
        json!({
            "relayId": self.relay_id,
            "chatId": self.chat_id,
            "operationId": self.operation_id,
            "pid": self.pid,
            "startedAtMs": self.started_at_ms,
            "live": self.live,
            "stdoutEnded": self.stdout_ended,
            "attached": self.attachment.is_some(),
            "ownershipGen": self.ownership_gen,
            "nextSeq": self.next_seq,
            "ackedSeq": self.acked_seq,
            "unackedBytes": self.unacked_bytes,
            "pendingCount": self.pending_requests.len(),
            "exitCode": self.exit_code,
            "exitSignal": self.exit_signal,
            "handshakeMeta": self.handshake_meta,
        })
    }

    fn cleanup_spool_file(&mut self) {
        self.spool_file = None;
        let _ = fs::remove_file(&self.spool_path);
    }
}

struct RelayEntry {
    inner: Mutex<RelayInner>,
    space_available: Condvar,
}

impl RelayEntry {
    fn stop_group(&self, grace_ms: u64) {
        let pid = {
            let mut inner = self.inner.lock().unwrap();
            inner.stdin_tx = None;
            inner.closed = true;
            if inner.live {
                let deadline = Instant::now() + Duration::from_millis(grace_ms);
                inner.stopping_deadline = Some(
                    inner
                        .stopping_deadline
                        .map_or(deadline, |existing| existing.min(deadline)),
                );
                if grace_ms == 0 {
                    inner.escalated_kill = true;
                }
            }
            inner.pid
        };
        self.space_available.notify_all();
        if pid > 0 {
            let sig = if grace_ms == 0 {
                libc::SIGKILL
            } else {
                libc::SIGTERM
            };
            // SAFETY: Child was placed into its own process group (`setpgid(0, 0)`).
            unsafe {
                libc::kill(-(pid as libc::pid_t), sig);
            }
        }
    }
}

pub struct AgentRelayHost {
    socket_path: PathBuf,
    token_path: PathBuf,
    spools_dir: PathBuf,
    token: String,
    inode: Option<(u64, u64)>,
    accepting: Arc<AtomicBool>,
    next_conn: AtomicU64,
    relays: Arc<Mutex<HashMap<String, Arc<RelayEntry>>>>,
    spawning_chats: Arc<Mutex<HashSet<String>>>,
    accept_thread: Mutex<Option<JoinHandle<()>>>,
}

struct SpawnReservation {
    spawning_chats: Arc<Mutex<HashSet<String>>>,
    chat_id: String,
    active: bool,
}

impl SpawnReservation {
    fn release(&mut self) {
        if self.active {
            self.active = false;
            self.spawning_chats.lock().unwrap().remove(&self.chat_id);
        }
    }
}

impl Drop for SpawnReservation {
    fn drop(&mut self) {
        self.release();
    }
}

impl AgentRelayHost {
    pub fn start(paths: &Paths) -> io::Result<Arc<Self>> {
        ensure_dir(&paths.relay_dir, true, 0o077)?;
        let _ = fs::set_permissions(&paths.relay_dir, fs::Permissions::from_mode(0o700));
        ensure_dir(&paths.relay_spools, true, 0o077)?;
        let _ = fs::set_permissions(&paths.relay_spools, fs::Permissions::from_mode(0o700));
        trust_socket_path(&paths.relay_socket)?;

        let token = random_hex(32)?;
        atomic_file(&paths.relay_token, token.as_bytes())?;
        let _ = fs::set_permissions(&paths.relay_token, fs::Permissions::from_mode(0o600));

        let _ = fs::remove_file(&paths.relay_socket);
        let listener = EndpointListener::bind(&paths.relay_socket)?;
        fs::set_permissions(&paths.relay_socket, fs::Permissions::from_mode(0o600))?;
        listener.set_nonblocking(true)?;
        let inode = socket_inode(&paths.relay_socket).ok();

        let host = Arc::new(Self {
            socket_path: paths.relay_socket.clone(),
            token_path: paths.relay_token.clone(),
            spools_dir: paths.relay_spools.clone(),
            token,
            inode,
            accepting: Arc::new(AtomicBool::new(true)),
            next_conn: AtomicU64::new(1),
            relays: Arc::new(Mutex::new(HashMap::new())),
            spawning_chats: Arc::new(Mutex::new(HashSet::new())),
            accept_thread: Mutex::new(None),
        });

        let host_clone = Arc::clone(&host);
        let handle = thread::Builder::new()
            .name("agent-relay-listen".into())
            .spawn(move || {
                while host_clone.accepting.load(Ordering::Relaxed) {
                    match listener.accept() {
                        Ok((stream, _)) => host_clone.spawn_client(stream),
                        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                            let _ = wait_for_client(&listener);
                        }
                        Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                        Err(_) => break,
                    }
                }
            })?;
        *host.accept_thread.lock().unwrap() = Some(handle);
        Ok(host)
    }

    #[cfg(test)]
    pub fn socket_path(&self) -> &Path {
        &self.socket_path
    }

    #[cfg(test)]
    pub fn token(&self) -> &str {
        &self.token
    }

    /// Reclaims settled relays, enforces detached idle timeouts and SIGKILL escalation,
    /// and returns `true` when no active or unacked relays remain (daemon idle check).
    pub fn tick(&self, now: Instant) -> bool {
        let snapshot: Vec<(String, Arc<RelayEntry>)> = {
            let relays = self.relays.lock().unwrap();
            relays
                .iter()
                .map(|(id, entry)| (id.clone(), Arc::clone(entry)))
                .collect()
        };
        let mut to_remove = Vec::new();
        for (id, entry) in snapshot {
            let mut kill_pid: Option<u32> = None;
            let mut idle_stop = false;
            {
                let mut inner = entry.inner.lock().unwrap();
                if inner.live {
                    if let Some(deadline) = inner.stopping_deadline {
                        if !inner.escalated_kill && now >= deadline {
                            inner.escalated_kill = true;
                            kill_pid = Some(inner.pid);
                        }
                    } else if inner.attachment.is_none()
                        && inner.idle_stop_seconds > 0
                        && inner.detached_since.is_some_and(|since| {
                            now.duration_since(since)
                                >= Duration::from_secs(inner.idle_stop_seconds)
                        })
                    {
                        idle_stop = true;
                    }
                } else if inner.is_reclaimable() {
                    inner.cleanup_spool_file();
                    to_remove.push(id);
                }
            }
            if let Some(pid) = kill_pid {
                unsafe {
                    libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
                }
            }
            if idle_stop {
                entry.stop_group(2_000);
            }
        }
        if !to_remove.is_empty() {
            let mut relays = self.relays.lock().unwrap();
            for id in to_remove {
                if let Some(entry) = relays.get(&id) {
                    if entry.inner.lock().unwrap().is_reclaimable() {
                        relays.remove(&id);
                    }
                }
            }
        }
        self.relays.lock().unwrap().is_empty()
    }

    pub fn close(&self) {
        self.accepting.store(false, Ordering::Relaxed);
        if let Some(handle) = self.accept_thread.lock().unwrap().take() {
            let _ = handle.join();
        }
        let entries: Vec<Arc<RelayEntry>> = self.relays.lock().unwrap().values().cloned().collect();
        for entry in entries {
            entry.stop_group(0);
            entry.inner.lock().unwrap().cleanup_spool_file();
        }
        self.relays.lock().unwrap().clear();
        if let Some(inode) = self.inode {
            if socket_inode(&self.socket_path).ok() == Some(inode) {
                let _ = fs::remove_file(&self.socket_path);
            }
        } else {
            let _ = fs::remove_file(&self.socket_path);
        }
        let _ = fs::remove_file(&self.token_path);
    }

    fn spawn_client(self: &Arc<Self>, stream: PeerStream) {
        let host = Arc::clone(self);
        let conn_id = self.next_conn.fetch_add(1, Ordering::Relaxed);
        let _ = thread::Builder::new()
            .name(format!("agent-relay-client-{conn_id}"))
            .spawn(move || {
                let _ = host.handle_client(conn_id, stream);
                host.detach_connection(conn_id);
            });
    }

    fn detach_connection(&self, conn_id: u64) {
        let entries: Vec<Arc<RelayEntry>> = self.relays.lock().unwrap().values().cloned().collect();
        for entry in entries {
            let mut inner = entry.inner.lock().unwrap();
            if inner
                .attachment
                .as_ref()
                .is_some_and(|a| a.conn_id == conn_id)
            {
                inner.attachment = None;
                inner.chunks.clear();
                inner.detached_since = Some(Instant::now());
            }
        }
    }

    fn handle_client(&self, conn_id: u64, stream: PeerStream) -> io::Result<()> {
        stream.set_nonblocking(false)?;
        stream.set_read_timeout(Some(HANDSHAKE_TIMEOUT))?;
        stream.set_write_timeout(Some(HANDSHAKE_TIMEOUT))?;
        let mut reader = BufReader::new(stream.try_clone()?);
        let writer = Arc::new(Mutex::new(stream));

        let Some(hello_line) = read_bounded_line(&mut reader, 64 * 1024)? else {
            return Ok(());
        };
        let hello: Value = match serde_json::from_str(&hello_line) {
            Ok(v) => v,
            Err(_) => {
                let _ = write_json_line(
                    &writer,
                    &json!({"type": "relay.hello_error", "code": "INVALID_HELLO", "message": "Malformed hello"}),
                );
                return Ok(());
            }
        };
        let kind_ok = hello.get("type").and_then(Value::as_str) == Some("relay.hello");
        let version_ok =
            hello.get("version").and_then(Value::as_u64) == Some(RELAY_PROTOCOL_VERSION);
        let token_ok = hello
            .get("token")
            .and_then(Value::as_str)
            .is_some_and(|t| token_matches(t, &self.token));
        if !kind_ok || !version_ok || !token_ok {
            let _ = write_json_line(
                &writer,
                &json!({
                    "type": "relay.hello_error",
                    "code": "PERMISSION_DENIED",
                    "message": "Invalid agent relay credentials",
                }),
            );
            return Ok(());
        }
        write_json_line(
            &writer,
            &json!({
                "type": "relay.hello_ok",
                "version": RELAY_PROTOCOL_VERSION,
                "capability": "agent_relay_v1",
            }),
        )?;

        // Authenticated: remove read timeout for long-lived bidirectional control + live stream.
        reader.get_ref().set_read_timeout(None)?;

        while let Some(line) = read_bounded_line(&mut reader, MAX_CONTROL_LINE)? {
            if line.trim().is_empty() {
                continue;
            }
            let Ok(req) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let req_id = req.get("id").cloned().unwrap_or(Value::Null);
            let method = req.get("method").and_then(Value::as_str).unwrap_or("");
            let params = req.get("params").cloned().unwrap_or_else(|| json!({}));

            let (reply, post_send_frames) = self.dispatch(conn_id, &writer, method, &params);
            let envelope = match reply {
                Ok(result) => {
                    json!({ "type": "relay.response", "id": req_id, "ok": true, "result": result })
                }
                Err((code, message, extra)) => {
                    let mut err = json!({ "code": code, "message": message });
                    if let (Some(map), Some(extra_map)) = (err.as_object_mut(), extra.as_object()) {
                        for (k, v) in extra_map {
                            map.insert(k.clone(), v.clone());
                        }
                    }
                    json!({ "type": "relay.response", "id": req_id, "ok": false, "error": err })
                }
            };
            write_json_line(&writer, &envelope)?;
            for frame in post_send_frames {
                write_json_line(&writer, &frame)?;
            }
        }
        Ok(())
    }

    fn dispatch(
        &self,
        conn_id: u64,
        writer: &Arc<Mutex<PeerStream>>,
        method: &str,
        params: &Value,
    ) -> (Result<Value, (&'static str, String, Value)>, Vec<Value>) {
        match method {
            "relay.list" => {
                let list: Vec<Value> = self
                    .relays
                    .lock()
                    .unwrap()
                    .values()
                    .map(|entry| entry.inner.lock().unwrap().summary())
                    .collect();
                (Ok(json!({ "relays": list })), Vec::new())
            }
            "relay.spawn" => (self.handle_spawn(params), Vec::new()),
            "relay.attach" => self.handle_attach(conn_id, writer, params),
            "relay.detach" => (self.handle_detach(params), Vec::new()),
            "relay.write_chunk" => (self.handle_write_chunk(params), Vec::new()),
            "relay.ack" => (self.handle_ack(params), Vec::new()),
            "relay.set_meta" => (self.handle_set_meta(params), Vec::new()),
            "relay.stop" => (self.handle_stop(params), Vec::new()),
            _ => (
                Err((
                    "METHOD_NOT_FOUND",
                    format!("Unknown relay method: {method}"),
                    json!({}),
                )),
                Vec::new(),
            ),
        }
    }

    fn handle_spawn(&self, params: &Value) -> Result<Value, (&'static str, String, Value)> {
        let chat_id = params
            .get("chatId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or(("INVALID_PARAMS", "Missing chatId".to_owned(), json!({})))?;
        let operation_id = params
            .get("operationId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or((
                "INVALID_PARAMS",
                "Missing operationId".to_owned(),
                json!({}),
            ))?;
        let command = params
            .get("command")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or(("INVALID_PARAMS", "Missing command".to_owned(), json!({})))?;
        let cwd = params
            .get("cwd")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or(("INVALID_PARAMS", "Missing cwd".to_owned(), json!({})))?;
        let args: Vec<String> = params
            .get("args")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(ToOwned::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        let idle_stop_seconds = params
            .get("idleStopSeconds")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let handshake_meta = params
            .get("handshakeMeta")
            .cloned()
            .unwrap_or_else(|| json!({}));

        // Enforce atomic single active relay per chatId + idempotency on (chatId, operationId).
        let mut reservation = {
            let relays = self.relays.lock().unwrap();
            let mut spawning = self.spawning_chats.lock().unwrap();
            for entry in relays.values() {
                let inner = entry.inner.lock().unwrap();
                if inner.chat_id == chat_id && inner.live {
                    if inner.operation_id == operation_id {
                        return Ok(json!({
                            "relayId": inner.relay_id,
                            "pid": inner.pid,
                            "alreadyRunning": true,
                        }));
                    }
                    return Err((
                        "ALREADY_RUNNING",
                        format!("Chat {chat_id} already has an active relay"),
                        json!({ "relayId": inner.relay_id }),
                    ));
                }
            }
            if !spawning.insert(chat_id.to_owned()) {
                return Err((
                    "ALREADY_RUNNING",
                    format!("Chat {chat_id} is already spawning a relay"),
                    json!({}),
                ));
            }
            SpawnReservation {
                spawning_chats: Arc::clone(&self.spawning_chats),
                chat_id: chat_id.to_owned(),
                active: true,
            }
        };

        let relay_id = random_hex(12).map_err(|e| ("IO_ERROR", e.to_string(), json!({})))?;
        let spool_path = self.spools_dir.join(format!("{relay_id}.jsonl"));
        let spool_file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .append(true)
            .mode(0o600)
            .open(&spool_path)
            .map_err(|e| ("IO_ERROR", format!("Could not open spool: {e}"), json!({})))?;

        let mut cmd = Command::new(command);
        cmd.args(&args)
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .env_clear();

        if let Some(env_map) = params.get("env").and_then(Value::as_object) {
            for (k, v) in env_map {
                if is_forbidden_child_env(k) {
                    continue;
                }
                if let Some(val) = v.as_str() {
                    cmd.env(k, val);
                }
            }
        }

        // Put the child in its own process group so stopping kills its entire tree.
        // SAFETY: `setpgid(0, 0)` is async-signal-safe.
        unsafe {
            cmd.pre_exec(|| {
                libc::setpgid(0, 0);
                Ok(())
            });
        }

        let mut child = crate::cloexec_guard::spawn(&mut cmd).map_err(|e| {
            (
                "SPAWN_FAILED",
                format!("Failed to spawn {command}: {e}"),
                json!({}),
            )
        })?;
        let pid = child.id();
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();

        let stdin_tx = stdin.map(|mut child_stdin: ChildStdin| {
            let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(STDIN_QUEUE_CAPACITY);
            let _ = thread::Builder::new()
                .name(format!("relay-stdin-{relay_id}"))
                .spawn(move || {
                    while let Ok(bytes) = rx.recv() {
                        if child_stdin.write_all(&bytes).is_err() || child_stdin.flush().is_err() {
                            break;
                        }
                    }
                });
            tx
        });

        let entry = Arc::new(RelayEntry {
            inner: Mutex::new(RelayInner {
                relay_id: relay_id.clone(),
                chat_id: chat_id.to_owned(),
                operation_id: operation_id.to_owned(),
                pid,
                started_at_ms: now_ms(),
                idle_stop_seconds,
                spool_path,
                spool_file: Some(spool_file),
                spool_bytes: 0,
                stdin_tx,
                next_seq: 1,
                acked_seq: 0,
                unacked_bytes: 0,
                records: VecDeque::new(),
                pending_requests: BTreeMap::new(),
                handshake_meta,
                ownership_gen: 0,
                attachment: None,
                chunks: HashMap::new(),
                detached_since: Some(Instant::now()),
                live: true,
                stdout_ended: stdout.is_none(),
                exit_code: None,
                exit_signal: None,
                stopping_deadline: None,
                escalated_kill: false,
                closed: false,
            }),
            space_available: Condvar::new(),
        });

        {
            let mut relays = self.relays.lock().unwrap();
            relays.insert(relay_id.clone(), Arc::clone(&entry));
            reservation.release();
        }

        if let Some(stdout) = stdout {
            let entry_out = Arc::clone(&entry);
            let _ = thread::Builder::new()
                .name(format!("relay-stdout-{relay_id}"))
                .spawn(move || Self::pump_stdout(entry_out, stdout));
        }

        let entry_wait = Arc::clone(&entry);
        let _ = thread::Builder::new()
            .name(format!("relay-wait-{relay_id}"))
            .spawn(move || Self::wait_child(entry_wait, child));

        Ok(json!({
            "relayId": relay_id,
            "pid": pid,
            "alreadyRunning": false,
        }))
    }

    fn pump_stdout(entry: Arc<RelayEntry>, stdout: std::process::ChildStdout) {
        let mut reader = BufReader::new(stdout);
        loop {
            let line = match read_bounded_line(&mut reader, MAX_STDOUT_LINE) {
                Ok(Some(line)) => line,
                Ok(None) | Err(_) => break,
            };
            let line_bytes = line.len() + 1;
            let mut inner = entry.inner.lock().unwrap();
            // Backpressure: pause reading child stdout when lossless spool hits 16 MiB cap.
            while inner.unacked_bytes + line_bytes > SPOOL_MAX_BYTES && !inner.closed {
                inner = entry.space_available.wait(inner).unwrap();
            }
            if inner.closed && inner.unacked_bytes + line_bytes > SPOOL_MAX_BYTES {
                break;
            }

            let seq = inner.next_seq;
            inner.next_seq += 1;
            inner.unacked_bytes += line_bytes;

            if let Some(req_id) = extract_server_request_id(&line) {
                if inner.pending_requests.len() < MAX_PENDING_REQUESTS
                    || inner.pending_requests.contains_key(&req_id)
                {
                    inner.pending_requests.insert(req_id, line.clone());
                }
            }

            if let Some(file) = inner.spool_file.as_mut() {
                let record = json!({ "seq": seq, "line": line });
                if let Ok(mut serialized) = serde_json::to_vec(&record) {
                    serialized.push(b'\n');
                    if file.write_all(&serialized).is_ok() {
                        inner.spool_bytes += serialized.len();
                    }
                }
            }

            inner.records.push_back(SpoolRecord {
                seq,
                line: line.clone(),
                bytes: line_bytes,
            });

            let live_target = inner.attachment.as_ref().map(|att| {
                (
                    att.id.clone(),
                    Arc::clone(&att.writer),
                    inner.relay_id.clone(),
                )
            });
            drop(inner);

            if let Some((_att_id, writer, relay_id)) = live_target {
                let frame = json!({
                    "type": "relay.frame",
                    "relayId": relay_id,
                    "seq": seq,
                    "line": line,
                });
                let _ = write_json_line(&writer, &frame);
            }
        }

        let notify = {
            let mut inner = entry.inner.lock().unwrap();
            inner.stdout_ended = true;
            if !inner.live {
                inner.attachment.as_ref().map(|att| {
                    (
                        Arc::clone(&att.writer),
                        json!({
                            "type": "relay.exit",
                            "relayId": inner.relay_id,
                            "code": inner.exit_code,
                            "signal": inner.exit_signal,
                        }),
                    )
                })
            } else {
                None
            }
        };
        if let Some((writer, frame)) = notify {
            let _ = write_json_line(&writer, &frame);
        }
    }

    fn wait_child(entry: Arc<RelayEntry>, mut child: std::process::Child) {
        let status = child.wait().ok();
        let exit_code = status.and_then(|s| s.code());
        let exit_signal = status
            .and_then(|s| s.signal())
            .map(|sig| format!("SIG{sig}"));
        let notify = {
            let mut inner = entry.inner.lock().unwrap();
            inner.live = false;
            inner.stdin_tx = None;
            inner.exit_code = exit_code;
            inner.exit_signal = exit_signal.clone();
            inner.pending_requests.clear();
            if inner.stdout_ended {
                inner.attachment.as_ref().map(|att| {
                    (
                        Arc::clone(&att.writer),
                        json!({
                            "type": "relay.exit",
                            "relayId": inner.relay_id,
                            "code": exit_code,
                            "signal": exit_signal,
                        }),
                    )
                })
            } else {
                None
            }
        };
        entry.space_available.notify_all();
        if let Some((writer, frame)) = notify {
            let _ = write_json_line(&writer, &frame);
        }
    }

    fn handle_attach(
        &self,
        conn_id: u64,
        writer: &Arc<Mutex<PeerStream>>,
        params: &Value,
    ) -> (Result<Value, (&'static str, String, Value)>, Vec<Value>) {
        let Some(relay_id) = params.get("relayId").and_then(Value::as_str) else {
            return (
                Err(("INVALID_PARAMS", "Missing relayId".to_owned(), json!({}))),
                Vec::new(),
            );
        };
        let from_seq = params.get("fromSeq").and_then(Value::as_u64).unwrap_or(0);
        let entry = {
            let relays = self.relays.lock().unwrap();
            relays.get(relay_id).cloned()
        };
        let Some(entry) = entry else {
            return (
                Err((
                    "NOT_FOUND",
                    format!("Relay {relay_id} not found"),
                    json!({}),
                )),
                Vec::new(),
            );
        };
        let attachment_id = match random_hex(16) {
            Ok(id) => id,
            Err(e) => return (Err(("IO_ERROR", e.to_string(), json!({}))), Vec::new()),
        };

        let mut inner = entry.inner.lock().unwrap();
        // Immediately supersede any prior attachment.
        inner.ownership_gen += 1;
        inner.chunks.clear();
        inner.detached_since = None;
        inner.attachment = Some(Attachment {
            id: attachment_id.clone(),
            conn_id,
            writer: Arc::clone(writer),
        });

        let pending_requests: Vec<String> = inner.pending_requests.values().cloned().collect();
        let mut replay_frames: Vec<Value> = inner
            .records
            .iter()
            .filter(|rec| rec.seq > from_seq)
            .map(|rec| {
                json!({
                    "type": "relay.frame",
                    "relayId": inner.relay_id,
                    "seq": rec.seq,
                    "line": rec.line,
                })
            })
            .collect();
        let replay_end_seq = inner.next_seq.saturating_sub(1);
        if !inner.live && inner.stdout_ended {
            replay_frames.push(json!({
                "type": "relay.exit",
                "relayId": inner.relay_id,
                "code": inner.exit_code,
                "signal": inner.exit_signal,
            }));
        }

        let response = json!({
            "relayId": inner.relay_id,
            "attachmentId": attachment_id,
            "ownershipGen": inner.ownership_gen,
            "live": inner.live,
            "stdoutEnded": inner.stdout_ended,
            "replayEndSeq": replay_end_seq,
            "ackedSeq": inner.acked_seq,
            "truncated": false,
            "exitCode": inner.exit_code,
            "exitSignal": inner.exit_signal,
            "handshakeMeta": inner.handshake_meta,
            "pendingRequests": pending_requests,
        });
        (Ok(response), replay_frames)
    }

    fn handle_detach(&self, params: &Value) -> Result<Value, (&'static str, String, Value)> {
        let relay_id = params.get("relayId").and_then(Value::as_str).ok_or((
            "INVALID_PARAMS",
            "Missing relayId".to_owned(),
            json!({}),
        ))?;
        let attachment_id = params.get("attachmentId").and_then(Value::as_str).ok_or((
            "INVALID_PARAMS",
            "Missing attachmentId".to_owned(),
            json!({}),
        ))?;
        let entry = self.relays.lock().unwrap().get(relay_id).cloned().ok_or((
            "NOT_FOUND",
            format!("Relay {relay_id} not found"),
            json!({}),
        ))?;
        let mut inner = entry.inner.lock().unwrap();
        if inner
            .attachment
            .as_ref()
            .is_some_and(|att| att.id == attachment_id)
        {
            inner.attachment = None;
            inner.chunks.clear();
            inner.detached_since = Some(Instant::now());
        }
        Ok(json!({ "detached": true }))
    }

    fn handle_write_chunk(&self, params: &Value) -> Result<Value, (&'static str, String, Value)> {
        let relay_id = params.get("relayId").and_then(Value::as_str).ok_or((
            "INVALID_PARAMS",
            "Missing relayId".to_owned(),
            json!({}),
        ))?;
        let attachment_id = params.get("attachmentId").and_then(Value::as_str).ok_or((
            "INVALID_PARAMS",
            "Missing attachmentId".to_owned(),
            json!({}),
        ))?;
        let stream_id = params
            .get("streamId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or(("INVALID_PARAMS", "Missing streamId".to_owned(), json!({})))?;
        let chunk_index = params
            .get("chunkIndex")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let data = params.get("data").and_then(Value::as_str).ok_or((
            "INVALID_PARAMS",
            "Missing data".to_owned(),
            json!({}),
        ))?;
        let eof = params.get("eof").and_then(Value::as_bool).unwrap_or(true);

        let entry = self.relays.lock().unwrap().get(relay_id).cloned().ok_or((
            "NOT_FOUND",
            format!("Relay {relay_id} not found"),
            json!({}),
        ))?;
        let mut inner = entry.inner.lock().unwrap();
        if !inner
            .attachment
            .as_ref()
            .is_some_and(|att| att.id == attachment_id)
        {
            return Err((
                "STALE_ATTACHMENT",
                "Attachment superseded or detached".to_owned(),
                json!({}),
            ));
        }
        if !inner.live || inner.stdin_tx.is_none() {
            return Err((
                "RELAY_EXITED",
                "Relay process is no longer running".to_owned(),
                json!({}),
            ));
        }

        let expected_index = {
            let buf = inner
                .chunks
                .entry(stream_id.to_owned())
                .or_insert_with(|| ChunkBuffer {
                    next_index: 0,
                    data: Vec::new(),
                });
            buf.next_index
        };
        if chunk_index != expected_index {
            inner.chunks.remove(stream_id);
            return Err((
                "OUT_OF_ORDER_CHUNK",
                format!("Expected chunk {expected_index}, got {chunk_index}"),
                json!({}),
            ));
        }
        let buf = inner.chunks.get_mut(stream_id).unwrap();
        if buf.data.len() + data.len() > MAX_INFLIGHT_WRITE_BYTES {
            inner.chunks.remove(stream_id);
            return Err((
                "PAYLOAD_TOO_LARGE",
                "Assembled write exceeds maximum allowed bytes".to_owned(),
                json!({}),
            ));
        }
        buf.data.extend_from_slice(data.as_bytes());
        buf.next_index += 1;

        if !eof {
            return Ok(json!({ "enqueued": false, "bufferedBytes": buf.data.len() }));
        }

        let completed = inner.chunks.remove(stream_id).unwrap().data;
        let bytes = completed.len();
        if let Ok(text) = std::str::from_utf8(&completed) {
            if let Some(resp_id) = extract_client_response_id(text) {
                inner.pending_requests.remove(&resp_id);
            }
        }
        let stdin_tx = inner.stdin_tx.clone().ok_or((
            "RELAY_EXITED",
            "Relay process is no longer running".to_owned(),
            json!({}),
        ))?;
        // Drop the relay state lock before queuing to the dedicated stdin writer thread so a
        // stalled child pipe can never block `stop_group()`, `pump_stdout()`, or daemon `tick()`.
        drop(inner);
        match stdin_tx.try_send(completed) {
            Ok(()) => Ok(json!({ "enqueued": true, "bytes": bytes })),
            Err(TrySendError::Full(_)) => Err((
                "BACKPRESSURE",
                "Child stdin write queue is full".to_owned(),
                json!({}),
            )),
            Err(TrySendError::Disconnected(_)) => Err((
                "WRITE_FAILED",
                "Child stdin writer closed".to_owned(),
                json!({}),
            )),
        }
    }

    fn handle_ack(&self, params: &Value) -> Result<Value, (&'static str, String, Value)> {
        let relay_id = params.get("relayId").and_then(Value::as_str).ok_or((
            "INVALID_PARAMS",
            "Missing relayId".to_owned(),
            json!({}),
        ))?;
        let attachment_id = params.get("attachmentId").and_then(Value::as_str).ok_or((
            "INVALID_PARAMS",
            "Missing attachmentId".to_owned(),
            json!({}),
        ))?;
        let seq = params.get("seq").and_then(Value::as_u64).unwrap_or(0);

        let entry = self.relays.lock().unwrap().get(relay_id).cloned().ok_or((
            "NOT_FOUND",
            format!("Relay {relay_id} not found"),
            json!({}),
        ))?;
        let mut inner = entry.inner.lock().unwrap();
        if !inner
            .attachment
            .as_ref()
            .is_some_and(|att| att.id == attachment_id)
        {
            return Err((
                "STALE_ATTACHMENT",
                "Attachment superseded or detached".to_owned(),
                json!({}),
            ));
        }
        if seq > inner.acked_seq {
            inner.acked_seq = seq.min(inner.next_seq.saturating_sub(1));
            while inner
                .records
                .front()
                .is_some_and(|rec| rec.seq <= inner.acked_seq)
            {
                if let Some(removed) = inner.records.pop_front() {
                    inner.unacked_bytes = inner.unacked_bytes.saturating_sub(removed.bytes);
                }
            }
            // Compact the on-disk spool file once every buffered frame has been ACKed so
            // long-lived sessions never grow disk usage without bound.
            if inner.records.is_empty() && inner.spool_bytes > 0 {
                if let Some(file) = inner.spool_file.as_mut() {
                    if file.set_len(0).is_ok() && file.seek(SeekFrom::Start(0)).is_ok() {
                        inner.spool_bytes = 0;
                    }
                }
            }
            entry.space_available.notify_all();
        }
        Ok(json!({ "ackedSeq": inner.acked_seq }))
    }

    fn handle_set_meta(&self, params: &Value) -> Result<Value, (&'static str, String, Value)> {
        let relay_id = params.get("relayId").and_then(Value::as_str).ok_or((
            "INVALID_PARAMS",
            "Missing relayId".to_owned(),
            json!({}),
        ))?;
        let attachment_id = params.get("attachmentId").and_then(Value::as_str).ok_or((
            "INVALID_PARAMS",
            "Missing attachmentId".to_owned(),
            json!({}),
        ))?;
        let meta = params.get("handshakeMeta").cloned().ok_or((
            "INVALID_PARAMS",
            "Missing handshakeMeta".to_owned(),
            json!({}),
        ))?;

        let entry = self.relays.lock().unwrap().get(relay_id).cloned().ok_or((
            "NOT_FOUND",
            format!("Relay {relay_id} not found"),
            json!({}),
        ))?;
        let mut inner = entry.inner.lock().unwrap();
        if !inner
            .attachment
            .as_ref()
            .is_some_and(|att| att.id == attachment_id)
        {
            return Err((
                "STALE_ATTACHMENT",
                "Attachment superseded or detached".to_owned(),
                json!({}),
            ));
        }
        inner.handshake_meta = meta;
        Ok(json!({ "updated": true }))
    }

    fn handle_stop(&self, params: &Value) -> Result<Value, (&'static str, String, Value)> {
        let relay_id = params.get("relayId").and_then(Value::as_str).ok_or((
            "INVALID_PARAMS",
            "Missing relayId".to_owned(),
            json!({}),
        ))?;
        let grace_ms = params
            .get("graceMs")
            .and_then(Value::as_u64)
            .unwrap_or(2_000);
        let entry = self.relays.lock().unwrap().get(relay_id).cloned().ok_or((
            "NOT_FOUND",
            format!("Relay {relay_id} not found"),
            json!({}),
        ))?;
        entry.stop_group(grace_ms);
        Ok(json!({ "stopping": true }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::net::UnixStream;
    use tempfile::tempdir;

    fn connect_and_hello(socket: &Path, token: &str) -> (BufReader<UnixStream>, UnixStream, Value) {
        let stream = UnixStream::connect(socket).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut writer = stream.try_clone().unwrap();
        let mut reader = BufReader::new(stream);
        let hello = json!({ "type": "relay.hello", "version": 1, "token": token });
        writeln!(writer, "{hello}").unwrap();
        writer.flush().unwrap();
        let reply_line = read_bounded_line(&mut reader, 64 * 1024).unwrap().unwrap();
        let reply: Value = serde_json::from_str(&reply_line).unwrap();
        (reader, writer, reply)
    }

    fn rpc(
        reader: &mut BufReader<UnixStream>,
        writer: &mut UnixStream,
        id: u64,
        method: &str,
        params: Value,
    ) -> Value {
        let req = json!({ "id": id, "method": method, "params": params });
        writeln!(writer, "{req}").unwrap();
        writer.flush().unwrap();
        loop {
            let line = read_bounded_line(reader, 1024 * 1024).unwrap().unwrap();
            let val: Value = serde_json::from_str(&line).unwrap();
            if val.get("type").and_then(Value::as_str) == Some("relay.response")
                && val.get("id").and_then(Value::as_u64) == Some(id)
            {
                return val;
            }
        }
    }

    #[test]
    fn rejects_wrong_token_and_strips_sensitive_child_env_and_supports_detach_reattach_and_pending_requests()
     {
        let dir = tempdir().unwrap();
        let paths = Paths::new(dir.path().to_str().unwrap(), "test-1").unwrap();
        let host = AgentRelayHost::start(&paths).unwrap();

        // 1. Wrong (e.g. PTY) token is strictly rejected with PERMISSION_DENIED.
        let (_r_bad, _w_bad, bad_reply) = connect_and_hello(host.socket_path(), "wrong-pty-token");
        assert_eq!(bad_reply["code"], "PERMISSION_DENIED");

        // 2. Valid relay token authenticates cleanly.
        let (mut r1, mut w1, ok_reply) = connect_and_hello(host.socket_path(), host.token());
        assert_eq!(ok_reply["type"], "relay.hello_ok");

        // 3. Spawn a tiny cat/echo script that emits env check + a JSON-RPC server permission request, then echoes stdin.
        let script = r#"
printf '{"env_moshi":"%s","env_ok":"%s"}\n' "${MOSHI_DAEMON:-}" "${SAFE_VAR:-}"
printf '{"jsonrpc":"2.0","id":77,"method":"session/request_permission","params":{"tool":"Bash"}}\n'
while IFS= read -r line; do
  printf '{"echo":%s}\n' "$line"
done
"#;
        let spawn_res = rpc(
            &mut r1,
            &mut w1,
            1,
            "relay.spawn",
            json!({
                "chatId": "chat-relay-1",
                "operationId": "op-1",
                "command": "/bin/sh",
                "args": ["-c", script],
                "cwd": dir.path().to_str().unwrap(),
                "env": {
                    "MOSHI_DAEMON": "/tmp/leaked.sock",
                    "MOSHI_DAEMON_TOKEN_FILE": "/tmp/leaked.token",
                    "TMUX": "/tmp/tmux-1",
                    "RELAY_SECRET": "nope",
                    "SAFE_VAR": "kept-ok",
                },
                "handshakeMeta": { "sessionId": "sess-1" }
            }),
        );
        assert_eq!(spawn_res["ok"], true);
        let relay_id = spawn_res["result"]["relayId"].as_str().unwrap().to_owned();

        // Duplicate spawn for same chatId with different operationId is rejected with ALREADY_RUNNING.
        let dup_res = rpc(
            &mut r1,
            &mut w1,
            2,
            "relay.spawn",
            json!({
                "chatId": "chat-relay-1",
                "operationId": "op-2",
                "command": "/bin/sh",
                "args": ["-c", "sleep 5"],
                "cwd": dir.path().to_str().unwrap(),
            }),
        );
        assert_eq!(dup_res["ok"], false);
        assert_eq!(dup_res["error"]["code"], "ALREADY_RUNNING");

        // Wait briefly for child to emit initial 2 lines.
        thread::sleep(Duration::from_millis(120));

        // 4. First client attaches, sees both lines + pending permission request, then detaches (simulating restart).
        let attach1 = rpc(
            &mut r1,
            &mut w1,
            3,
            "relay.attach",
            json!({ "relayId": relay_id, "fromSeq": 0 }),
        );
        assert_eq!(attach1["ok"], true);
        let att1 = attach1["result"]["attachmentId"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_eq!(
            attach1["result"]["pendingRequests"]
                .as_array()
                .unwrap()
                .len(),
            1
        );

        // Read the 2 replayed frames and verify MOSHI_* was stripped while SAFE_VAR survived!
        let f1: Value =
            serde_json::from_str(&read_bounded_line(&mut r1, 64 * 1024).unwrap().unwrap()).unwrap();
        let f2: Value =
            serde_json::from_str(&read_bounded_line(&mut r1, 64 * 1024).unwrap().unwrap()).unwrap();
        let env_line: Value = serde_json::from_str(f1["line"].as_str().unwrap()).unwrap();
        assert_eq!(env_line["env_moshi"], "");
        assert_eq!(env_line["env_ok"], "kept-ok");
        assert!(
            f2["line"]
                .as_str()
                .unwrap()
                .contains("session/request_permission")
        );

        // Ack only seq 1 so seq 2 must still be replayed on reattach!
        let ack1 = rpc(
            &mut r1,
            &mut w1,
            4,
            "relay.ack",
            json!({ "relayId": relay_id, "attachmentId": att1, "seq": 1 }),
        );
        assert_eq!(ack1["ok"], true);

        // 5. Second client (restarted app) attaches -> supersedes att1, replays seq 2 + preserves pendingRequest!
        let (mut r2, mut w2, _) = connect_and_hello(host.socket_path(), host.token());
        let attach2 = rpc(
            &mut r2,
            &mut w2,
            10,
            "relay.attach",
            json!({ "relayId": relay_id, "fromSeq": 1 }),
        );
        assert_eq!(attach2["ok"], true);
        let att2 = attach2["result"]["attachmentId"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_ne!(att1, att2);
        assert_eq!(
            attach2["result"]["pendingRequests"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        let replayed: Value =
            serde_json::from_str(&read_bounded_line(&mut r2, 64 * 1024).unwrap().unwrap()).unwrap();
        assert_eq!(replayed["seq"], 2);

        // Stale att1 write is strictly rejected!
        let stale_write = rpc(
            &mut r1,
            &mut w1,
            5,
            "relay.write_chunk",
            json!({ "relayId": relay_id, "attachmentId": att1, "streamId": "s1", "chunkIndex": 0, "data": "{}\n", "eof": true }),
        );
        assert_eq!(stale_write["ok"], false);
        assert_eq!(stale_write["error"]["code"], "STALE_ATTACHMENT");

        // 6. Client 2 answers pending request id=77 via chunked write -> removes it from pendingRequests & child echoes it.
        let part1 = r#"{"jsonrpc":"2.0","id":77,"#;
        let part2 = "\"result\":{\"outcome\":\"allow\"}}\n";
        let c0 = rpc(
            &mut r2,
            &mut w2,
            11,
            "relay.write_chunk",
            json!({ "relayId": relay_id, "attachmentId": att2, "streamId": "ans", "chunkIndex": 0, "data": part1, "eof": false }),
        );
        assert_eq!(c0["result"]["enqueued"], false);
        let c1 = rpc(
            &mut r2,
            &mut w2,
            12,
            "relay.write_chunk",
            json!({ "relayId": relay_id, "attachmentId": att2, "streamId": "ans", "chunkIndex": 1, "data": part2, "eof": true }),
        );
        assert_eq!(c1["result"]["enqueued"], true);

        // List shows pendingCount == 0 and does NOT leak env.
        let listed = rpc(&mut r2, &mut w2, 13, "relay.list", json!({}));
        let entry = &listed["result"]["relays"][0];
        assert_eq!(entry["pendingCount"], 0);
        assert!(entry.get("env").is_none());

        // Active relay keeps daemon tick non-idle.
        assert_eq!(host.tick(Instant::now()), false);

        // Stop & cleanup.
        let stop = rpc(
            &mut r2,
            &mut w2,
            14,
            "relay.stop",
            json!({ "relayId": relay_id, "graceMs": 100 }),
        );
        assert_eq!(stop["ok"], true);
        host.close();
    }
}
