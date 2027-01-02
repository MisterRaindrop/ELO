//! Host-native structured chat. The sidecar owns the agent processes and survives
//! gateway restarts. A request gets its own connection and is never replayed.
use std::collections::{HashMap, HashSet};
use std::env;
use std::io;
use std::os::unix::fs::{DirBuilderExt, MetadataExt};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use elo_mobile::events::EventHub;
use elo_mobile::handlers::OpenedEntry;
use elo_mobile::protocol::{PushEvent, PushKind};
use elo_mobile::relay::{uplink_uds::effective_uid, verify_peer_uid};
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::process::Command;
use tokio::sync::{Mutex as AsyncMutex, Notify, watch};
use tokio::task::JoinHandle;
use tokio::time::{sleep, timeout};

use super::{HostHandlers, PushWake, Transcript, WakeEvent, random_id};

const SCRIPT: &str = "elo-chat-host.mjs";
const LIST_TIMEOUT: Duration = Duration::from_millis(450);
const RPC_TIMEOUT: Duration = Duration::from_secs(30);
const CREATE_RPC_TIMEOUT: Duration = Duration::from_secs(120);
const FRAME_LIMIT: u64 = 16 * 1024 * 1024;

fn unavailable(reason: &str) -> CoreError {
    CoreError::new(ErrorCode::Unavailable, reason)
}

fn protocol() -> CoreError {
    CoreError::new(ErrorCode::ProtocolError, "invalid elo-chat-host response")
}

fn timed_out(_: tokio::time::error::Elapsed) -> CoreError {
    CoreError::new(ErrorCode::Timeout, "elo-chat-host timed out")
}

fn env_path(name: &str) -> Option<PathBuf> {
    env::var_os(name)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

fn bundled_script_path(executable: &Path) -> Option<PathBuf> {
    let dir = executable.parent()?;
    let adjacent = dir.join(SCRIPT);
    if adjacent.is_file() {
        return Some(adjacent);
    }
    // macOS bundles place elo-core in Resources/bin and the sidecar in Resources/chat-host.
    let sibling = dir.parent()?.join("chat-host").join(SCRIPT);
    sibling.is_file().then_some(sibling)
}

fn script_path(home: &Path) -> Option<PathBuf> {
    [
        env_path("ELO_CHAT_HOST_SCRIPT"),
        Some(home.join(".moshi/bin").join(SCRIPT)),
    ]
    .into_iter()
    .flatten()
    .find(|p| p.is_file())
    .or_else(|| bundled_script_path(&env::current_exe().ok()?))
}

fn rpc_timeout(method: &str) -> Duration {
    if method == "create" {
        CREATE_RPC_TIMEOUT
    } else {
        RPC_TIMEOUT
    }
}

fn has_saved_chats(path: &Path) -> bool {
    let Ok(meta) = path.symlink_metadata() else {
        return false;
    };
    if !meta.is_file() || meta.uid() != effective_uid() || meta.len() == 0 {
        return false;
    }
    // An empty store can remain after the last deletion. Only inspect small
    // files here, leaving actual recovery and validation to the sidecar.
    if meta.len() > 4096 {
        return true;
    }
    let Ok(bytes) = super::owned_bytes(path, 4096, false) else {
        return false;
    };
    match serde_json::from_slice::<Value>(&bytes) {
        Ok(Value::Array(rows)) => !rows.is_empty(),
        Ok(Value::Object(doc)) => doc
            .get("chats")
            .and_then(Value::as_array)
            .map_or(!doc.is_empty(), |chats| !chats.is_empty()),
        _ => false,
    }
}

#[derive(Clone, Default)]
struct Node {
    executable: Option<PathBuf>,
    version: Option<String>,
}

fn node_version(version: &str) -> Option<(u32, u32)> {
    let mut parts = version.strip_prefix('v').unwrap_or(version).split('.');
    Some((parts.next()?.parse().ok()?, parts.next()?.parse().ok()?))
}

fn needs_sqlite_flag(version: &str) -> bool {
    matches!(node_version(version), Some((22, 5..=12) | (23, 0..=3)))
}

async fn find_node(home: &Path) -> Node {
    let mut paths: Vec<_> = env_path("ELO_CHAT_HOST_NODE").into_iter().collect();
    if let Some(path) = env::var_os("PATH") {
        paths.extend(
            env::split_paths(&path)
                .filter(|p| p.is_absolute())
                .map(|p| p.join("node")),
        );
    }
    paths.extend([
        home.join(".local/bin/node"),
        "/opt/homebrew/bin/node".into(),
        "/usr/local/bin/node".into(),
        "/usr/bin/node".into(),
    ]);
    probe_nodes(paths).await
}

async fn probe_nodes(paths: Vec<PathBuf>) -> Node {
    let mut tried = HashSet::new();
    let mut node = Node::default();
    for path in paths {
        if !path.is_file() || !tried.insert(path.clone()) {
            continue;
        }
        let mut cmd = Command::new(&path);
        cmd.env_remove("ELO_CHAT_HOST_SOCKET")
            .arg("-v")
            .kill_on_drop(true);
        let Ok(Ok(out)) = timeout(Duration::from_secs(1), cmd.output()).await else {
            continue;
        };
        if !out.status.success() || out.stdout.len() > 80 {
            continue;
        }
        let version = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        if node_version(&version).is_some_and(|v| v >= (22, 5)) {
            return Node {
                executable: Some(path),
                version: Some(version),
            };
        }
        if version.starts_with('v') && node.version.is_none() {
            node.version = Some(version);
        }
    }
    node
}

type Stream = BufReader<UnixStream>;

// A socket pair exercises the same framing and peer checks on systems where
// binding a filesystem socket is forbidden. The override is task-local.
#[cfg(test)]
tokio::task_local! {
    pub(in crate::serve) static TEST_LISTENER: tokio::sync::mpsc::UnboundedSender<UnixStream>;
}

#[derive(Clone)]
struct Socket {
    path: PathBuf,
    #[cfg(test)]
    listener: Option<tokio::sync::mpsc::UnboundedSender<UnixStream>>,
}

impl Socket {
    async fn connect(&self) -> io::Result<Stream> {
        #[cfg(test)]
        if let Some(listener) = &self.listener {
            let (stream, peer) = UnixStream::pair()?;
            listener
                .send(peer)
                .map_err(|_| io::ErrorKind::ConnectionRefused)?;
            verify_peer_uid(&stream)?;
            return Ok(BufReader::new(stream));
        }
        let stream = UnixStream::connect(&self.path).await?;
        verify_peer_uid(&stream)?;
        Ok(BufReader::new(stream))
    }
}

async fn frame(stream: &mut Stream) -> CoreResult<Value> {
    let mut bytes = Vec::new();
    stream
        .take(FRAME_LIMIT + 1)
        .read_until(b'\n', &mut bytes)
        .await
        .map_err(|_| unavailable("elo-chat-host disconnected"))?;
    if bytes.is_empty() {
        return Err(unavailable("elo-chat-host disconnected"));
    }
    if !bytes.ends_with(b"\n") {
        return Err(protocol());
    }
    serde_json::from_slice(&bytes).map_err(|_| protocol())
}

async fn exchange(stream: &mut Stream, method: &str, params: &Value) -> CoreResult<Value> {
    let id = random_id().map_err(crate::io_error)?;
    let mut request = serde_json::to_vec(&json!({"id":id,"method":method,"params":params}))
        .map_err(|_| protocol())?;
    if request.len() as u64 > FRAME_LIMIT {
        return Err(CoreError::invalid_argument("chat request too large"));
    }
    request.push(b'\n');
    stream
        .write_all(&request)
        .await
        .map_err(|_| unavailable("elo-chat-host disconnected"))?;
    let mut reply = frame(stream).await?;
    if reply["id"] != id {
        return Err(protocol());
    }
    if reply["ok"] == false || !reply["error"].is_null() {
        let error = &reply["error"];
        let code = match error["code"].as_str().or(reply["code"].as_str()) {
            Some("INVALID_ARGUMENT" | "invalid_argument") => ErrorCode::InvalidArgument,
            Some("NOT_FOUND" | "not_found") => ErrorCode::NotFound,
            Some("FORBIDDEN" | "forbidden") => ErrorCode::Forbidden,
            Some("CONFLICT" | "conflict") => ErrorCode::Conflict,
            Some("TIMEOUT" | "timeout") => ErrorCode::Timeout,
            Some("INTERNAL" | "internal") => ErrorCode::Internal,
            _ => ErrorCode::Unavailable,
        };
        // Sidecar transport/stack details must not reach mobile clients.
        return Err(CoreError::new(
            code,
            format!("elo-chat-host {method} failed"),
        ));
    }
    reply
        .get_mut("result")
        .map(Value::take)
        .ok_or_else(protocol)
}

#[derive(Default)]
struct Cache {
    revision: u64,
    list: Option<(Instant, Vec<Value>)>,
}

pub(in crate::serve) struct ChatHost {
    home: PathBuf,
    data_dir: PathBuf,
    socket: Socket,
    roots: Vec<PathBuf>,
    node: AsyncMutex<Option<(Instant, Node)>>,
    startup: AsyncMutex<Option<Instant>>,
    refresh: AsyncMutex<()>,
    cache: Mutex<Cache>,
    subscribe: Arc<Notify>,
    subscribed: watch::Sender<bool>,
    watcher: Mutex<Option<JoinHandle<()>>>,
    turns: Mutex<HashMap<String, Weak<AtomicBool>>>,
}

impl Drop for ChatHost {
    fn drop(&mut self) {
        if let Some(task) = self.watcher.get_mut().unwrap().take() {
            task.abort();
        }
    }
}

impl ChatHost {
    pub(in crate::serve) fn new(home: &Path) -> Self {
        let data_dir = home.join(".moshi/chat-host");
        let socket =
            env_path("ELO_CHAT_HOST_SOCKET").unwrap_or_else(|| data_dir.join("chat-host.sock"));
        Self {
            home: home.into(),
            data_dir,
            socket: Socket {
                path: socket,
                #[cfg(test)]
                listener: TEST_LISTENER.try_with(Clone::clone).ok(),
            },
            roots: vec![home.into()],
            node: AsyncMutex::default(),
            startup: AsyncMutex::default(),
            refresh: AsyncMutex::default(),
            cache: Mutex::default(),
            subscribe: Arc::default(),
            subscribed: watch::channel(false).0,
            watcher: Mutex::default(),
            turns: Mutex::default(),
        }
    }

    pub(super) fn set_roots(&mut self, roots: Vec<PathBuf>) -> CoreResult<()> {
        if !roots.is_empty() {
            self.roots = roots
                .iter()
                .map(|r| r.canonicalize())
                .collect::<io::Result<_>>()
                .map_err(crate::io_error)?;
        }
        let worktrees = self.home.join(".moshi/worktrees");
        if !self.roots.iter().any(|r| worktrees.starts_with(r)) {
            self.roots.push(worktrees);
        }
        Ok(())
    }

    async fn node(&self) -> Node {
        let mut cached = self.node.lock().await;
        if let Some((at, node)) = &*cached
            && at.elapsed() < Duration::from_secs(30)
        {
            return node.clone();
        }
        let node = timeout(Duration::from_secs(3), find_node(&self.home))
            .await
            .unwrap_or_default();
        *cached = Some((Instant::now(), node.clone()));
        node
    }

    // A connected peer that times out or fails the handshake may still own
    // live turns. Only a missing/refused listener permits a new process.
    async fn ping(&self) -> CoreResult<Option<Value>> {
        timeout(LIST_TIMEOUT, async {
            match self.socket.connect().await {
                Ok(mut stream) => exchange(&mut stream, "ping", &json!({})).await.map(Some),
                Err(err)
                    if matches!(
                        err.kind(),
                        io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
                    ) =>
                {
                    Ok(None)
                }
                Err(_) => Err(unavailable("cannot connect to elo-chat-host")),
            }
        })
        .await
        .map_err(timed_out)?
    }

    pub(super) async fn health(&self) -> Value {
        let script = script_path(&self.home).is_some();
        let ping = self.ping().await;
        let info = ping
            .as_ref()
            .ok()
            .and_then(Option::as_ref)
            .unwrap_or(&Value::Null);
        // A live sidecar may run on a different Node than this process's PATH.
        let node = if let Some(version) = info["nodeVersion"].as_str() {
            Node {
                executable: None,
                version: Some(version.to_owned()),
            }
        } else {
            self.node().await
        };
        let running = matches!(ping, Ok(Some(_)));
        let reason = match &ping {
            Ok(Some(_)) => None,
            Err(error) => Some(error.message.as_str()),
            _ if !script => Some("elo-chat-host not installed"),
            _ if node.executable.is_none() => Some("Node.js >= 22.5 required"),
            _ => None,
        };
        if running {
            self.subscribe.notify_one();
        }
        json!({
            "available":reason.is_none(), "running":running, "scriptPresent":script,
            "nodeVersion":node.version,
            "version":info["version"].as_str(), "chatCount":info["chatCount"].as_u64().unwrap_or(0),
            "busyCount":info["busyCount"].as_u64().unwrap_or(0), "reason":reason,
        })
    }

    async fn spawn(&self) -> CoreResult<()> {
        let script =
            script_path(&self.home).ok_or_else(|| unavailable("elo-chat-host not installed"))?;
        let runtime = self.node().await;
        let node = runtime
            .executable
            .as_ref()
            .ok_or_else(|| unavailable("Node.js >= 22.5 required"))?;
        for dir in [self.home.join(".moshi"), self.data_dir.clone()] {
            if let Err(err) = std::fs::DirBuilder::new().mode(0o700).create(&dir)
                && err.kind() != io::ErrorKind::AlreadyExists
            {
                return Err(unavailable("cannot create chat host directory"));
            }
            let entry = OpenedEntry::walk(&dir, Path::new(""), true)?;
            if entry.metadata.uid() != effective_uid() || entry.metadata.mode() & 0o022 != 0 {
                return Err(CoreError::forbidden("unsafe chat host directory"));
            }
        }
        let mut cmd = Command::new(node);
        if runtime.version.as_deref().is_some_and(needs_sqlite_flag) {
            cmd.arg("--experimental-sqlite");
        }
        cmd.arg(script)
            .arg("--data-dir")
            .arg(&self.data_dir)
            .arg("--socket")
            .arg(&self.socket.path)
            .env_remove("ELO_CHAT_HOST_SOCKET")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(false);
        for root in &self.roots {
            cmd.arg("--root").arg(root);
        }
        unsafe extern "C" {
            fn setsid() -> i32;
        }
        // SAFETY: setsid is async-signal-safe. Detach from the gateway's
        // controlling terminal before exec so an SSH hangup cannot end a turn.
        unsafe {
            cmd.pre_exec(|| {
                if setsid() == -1 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let mut child = cmd
            .spawn()
            .map_err(|_| unavailable("cannot start elo-chat-host"))?;
        tokio::spawn(async move {
            let _ = child.wait().await;
        });
        Ok(())
    }

    async fn ensure(&self) -> CoreResult<()> {
        let mut last = self.startup.lock().await;
        if self.ping().await?.is_none() {
            if last.is_none_or(|time| time.elapsed() >= Duration::from_secs(5)) {
                self.spawn().await?;
                *last = Some(Instant::now());
            }
            timeout(Duration::from_secs(5), async {
                loop {
                    sleep(Duration::from_millis(50)).await;
                    if self.ping().await?.is_some() {
                        return Ok::<_, CoreError>(());
                    }
                }
            })
            .await
            .map_err(timed_out)??;
        }
        *last = None;
        self.subscribe.notify_one();
        Ok(())
    }

    async fn rpc(&self, method: &str, params: &Value) -> CoreResult<Value> {
        timeout(rpc_timeout(method), async {
            let mut stream = self
                .socket
                .connect()
                .await
                .map_err(|_| unavailable("cannot connect to elo-chat-host"))?;
            exchange(&mut stream, method, params).await
        })
        .await
        .map_err(timed_out)?
    }

    pub(super) async fn call(&self, method: &str, params: &Value) -> CoreResult<Value> {
        self.ensure().await?;
        let mutation = !matches!(method, "list" | "snapshot" | "models");
        if mutation && !*self.subscribed.borrow() {
            // A first create/send may publish a prompt before its RPC returns.
            // A broken event channel must not prevent a request indefinitely.
            let mut ready = self.subscribed.subscribe();
            let _ = timeout(LIST_TIMEOUT, ready.wait_for(|v| *v)).await;
        }
        let reply = self.rpc(method, params).await;
        // A lost reply doesn't mean the operation wasn't applied.
        if mutation {
            self.invalidate();
        }
        reply
    }

    fn invalidate(&self) {
        let mut cache = self.cache.lock().unwrap();
        cache.revision = cache.revision.wrapping_add(1);
        cache.list = None;
    }

    fn notify_change(&self, events: &EventHub) {
        self.invalidate();
        // Mobile clients track workspace and inbox revisions independently.
        events.workspace_changed();
        events.publish(PushEvent {
            kind: PushKind::Inbox,
            chat_id: None,
            revision: None,
            ts: Some(elo_mobile::auth::now_ms()),
        });
    }

    pub(super) async fn list_cached(&self) -> Vec<Value> {
        timeout(LIST_TIMEOUT, async {
            let _refresh = self.refresh.lock().await;
            let revision = {
                let cache = self.cache.lock().unwrap();
                if let Some((time, rows)) = &cache.list
                    && time.elapsed() < Duration::from_secs(2)
                {
                    return rows.clone();
                }
                cache.revision
            };
            // Projections never run Node discovery or start a sidecar.
            let Ok(mut reply) = self.rpc("list", &json!({"includeArchived":true})).await else {
                return Vec::new();
            };
            self.subscribe.notify_one();
            let Value::Array(rows) = reply.get_mut("chats").map(Value::take).unwrap_or(reply)
            else {
                return Vec::new();
            };
            let mut cache = self.cache.lock().unwrap();
            if cache.revision == revision {
                cache.list = Some((Instant::now(), rows.clone()));
            }
            rows
        })
        .await
        .unwrap_or_default()
    }
}

impl HostHandlers {
    fn chat_directory(&self, raw: &str) -> CoreResult<PathBuf> {
        match self.files.directory(raw) {
            Ok(dir) => Ok(dir),
            Err(error) => {
                // Worktrees created after startup are eligible, even on hosts
                // configured with a narrow --root. Never follow a replaced root.
                let root = self.home.join(".moshi/worktrees");
                let path = Path::new(raw);
                if raw.len() > 4096
                    || !path.is_absolute()
                    || raw.contains('\0')
                    || path
                        .components()
                        .any(|c| c == std::path::Component::ParentDir)
                {
                    return Err(error);
                }
                let Ok(canonical) = path.canonicalize() else {
                    return Err(error);
                };
                let Ok(relative) = canonical.strip_prefix(&root) else {
                    return Err(error);
                };
                OpenedEntry::walk(&root, relative, true)?;
                Ok(canonical)
            }
        }
    }

    fn check_directory(&self, input: &mut Value, import: bool) -> CoreResult<()> {
        let invalid = || CoreError::invalid_argument("invalid chat directory");
        let mut dir = None;
        for key in ["cwd", "directory"] {
            if let Some(value) = input.get(key) {
                let path = self.chat_directory(value.as_str().ok_or_else(invalid)?)?;
                if dir.as_ref().is_some_and(|d| d != &path) {
                    return Err(invalid());
                }
                dir = Some(path);
            }
        }
        let dir = match dir {
            Some(path) => path,
            None if !import => self.files.directory("")?,
            None => return Err(invalid()),
        };
        let object = input.as_object_mut().ok_or_else(invalid)?;
        object.remove("hostId");
        object.remove("hostID");
        for key in ["cwd", "directory"] {
            if object.contains_key(key) || key == if import { "cwd" } else { "directory" } {
                object.insert(key.to_owned(), json!(dir));
            }
        }
        Ok(())
    }

    pub(super) async fn remote_chat(&self, method: &str, mut params: Value) -> CoreResult<Value> {
        if params.is_null() {
            params = json!({});
        }
        let object = params
            .as_object_mut()
            .ok_or_else(|| CoreError::invalid_argument("invalid chat parameters"))?;
        object.remove("hostId");
        object.remove("hostID");
        match method {
            "create" => self.check_directory(&mut params, false)?,
            "import" => {
                if params.get("chats").is_none()
                    && (params.get("cwd").is_some() || params.get("directory").is_some())
                {
                    params = json!({"chats":[params]});
                }
                let chats = params["chats"]
                    .as_array_mut()
                    .filter(|rows| rows.len() <= 1000)
                    .ok_or_else(|| CoreError::invalid_argument("invalid chat import"))?;
                for chat in chats {
                    self.check_directory(chat, true)?;
                }
            }
            _ => {}
        }
        let result = self.agents.chat_host.call(method, &params).await?;
        if matches!(method, "rename" | "archive" | "delete") {
            self.sync_chat_meta(method, &params, &result).await?;
        }
        Ok(result)
    }

    pub(super) fn watch_chat_host(self: &Arc<Self>, events: Arc<EventHub>, wake: Option<PushWake>) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let chat = &self.agents.chat_host;
        let host = Arc::downgrade(self);
        let socket = chat.socket.clone();
        let store = chat.data_dir.join("structured-chats.json");
        let start = chat.subscribe.clone();
        let subscribed = chat.subscribed.clone();
        let task = runtime.spawn(async move {
            let saved = tokio::task::spawn_blocking(move || has_saved_chats(&store))
                .await
                .unwrap_or(false);
            if (saved || socket.path.exists())
                && let Some(host) = host.upgrade()
            {
                let chat = &host.agents.chat_host;
                if saved {
                    let _ = chat.ensure().await;
                } else if matches!(chat.ping().await, Ok(Some(_))) {
                    start.notify_one();
                }
            }
            start.notified().await;
            let mut delay = Duration::from_millis(200);
            loop {
                // Do not retain the host or the server across a blocking read.
                let subscribe = async {
                    let mut stream = socket.connect().await.ok()?;
                    exchange(&mut stream, "subscribe", &json!({})).await.ok()?;
                    Some(stream)
                };
                if let Ok(Some(mut stream)) = timeout(Duration::from_secs(3), subscribe).await {
                    delay = Duration::from_millis(200);
                    subscribed.send_replace(true);
                    if let Some(host) = host.upgrade() {
                        host.agents.chat_host.notify_change(&events);
                    }
                    while let Ok(event) = frame(&mut stream).await {
                        let Some(host) = host.upgrade() else { return };
                        host.chat_event(event, &events, wake.as_ref());
                    }
                    subscribed.send_replace(false);
                    if let Some(host) = host.upgrade() {
                        host.agents.chat_host.notify_change(&events);
                    }
                }
                tokio::select! {
                    _ = sleep(delay) => {},
                    _ = start.notified() => {},
                }
                delay = (delay * 2).min(Duration::from_secs(10));
            }
        });
        *chat.watcher.lock().unwrap() = Some(task);
    }

    fn chat_event(self: &Arc<Self>, event: Value, events: &EventHub, wake: Option<&PushWake>) {
        let Some(kind @ ("chat.summary" | "chat.patch" | "chat.prompt" | "chat.turn_end")) =
            event["event"].as_str()
        else {
            return;
        };
        let chat = &self.agents.chat_host;
        let data = &event["data"];
        chat.notify_change(events);
        if kind == "chat.prompt"
            && data["prompt"].is_object()
            && data["prompt"]["open"] != false
            && let Some(wake) = wake
        {
            wake.push_wake(WakeEvent::ApprovalNeeded);
        }
        if kind != "chat.turn_end" && !(kind == "chat.patch" && data["removed"] == true) {
            return;
        }
        let Some(id) = data["chatId"].as_str() else {
            return;
        };
        let current = Arc::new(AtomicBool::new(true));
        {
            let mut turns = chat.turns.lock().unwrap();
            turns.retain(|_, flag| flag.strong_count() > 0);
            if let Some(old) = turns
                .insert(id.to_owned(), Arc::downgrade(&current))
                .and_then(|flag| flag.upgrade())
            {
                old.store(false, Ordering::Release);
            }
        }
        if kind == "chat.turn_end" {
            let host = self.clone();
            let id = id.to_owned();
            tokio::spawn(async move {
                if host.summaries.config().await.is_none() {
                    return;
                }
                let Ok(doc) = host.meta.snapshot().await else {
                    return;
                };
                let entry = &doc["entries"][format!("chat:{id}")];
                if entry["archived"] == true || !current.load(Ordering::Acquire) {
                    return;
                }
                // The sidecar is the transcript authority. No paths, media,
                // tool output or reasoning blocks go to the summary provider.
                let params = json!({"chatId":id, "limit":100});
                if let Ok(snapshot) = host.agents.chat_host.rpc("snapshot", &params).await
                    && let Some(turn) = Transcript::chat_turn(&id, &snapshot, current)
                    && turn.current()
                {
                    host.summaries.enqueue(&turn, entry);
                }
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use tokio::sync::mpsc;

    #[test]
    fn finds_bundled_chat_host_after_checking_next_to_executable() {
        let dir = tempfile::tempdir().unwrap();
        let resources = dir.path().join("ELO.app/Contents/Resources");
        let executable = resources.join("bin/elo-core");
        let adjacent = executable.with_file_name(SCRIPT);
        let sibling = resources.join("chat-host").join(SCRIPT);
        fs::create_dir_all(executable.parent().unwrap()).unwrap();
        fs::create_dir_all(sibling.parent().unwrap()).unwrap();
        assert_eq!(bundled_script_path(&executable), None);
        fs::write(&sibling, "").unwrap();
        assert_eq!(bundled_script_path(&executable), Some(sibling));
        fs::write(&adjacent, "").unwrap();
        assert_eq!(bundled_script_path(&executable), Some(adjacent));
    }

    #[test]
    fn only_create_allows_extra_time_for_worktree_setup() {
        assert_eq!(rpc_timeout("create"), Duration::from_secs(120));
        for method in ["models", "send", "snapshot"] {
            assert_eq!(rpc_timeout(method), Duration::from_secs(30));
        }
    }

    #[tokio::test]
    async fn node_selection_checks_versions_and_launches_with_literal_roots() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().canonicalize().unwrap();
        let executable = |name: &str, version: &str| {
            let path = home.join(name);
            fs::write(&path,format!("#!/bin/sh\nif [ \"$1\" = -v ]; then echo {version}; exit; fi\nexec /bin/sh \"$@\"\n")).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
            // macOS scans a new program before its first run, for longer than the probe waits.
            std::process::Command::new(&path).arg("-v").output().unwrap();
            path
        };
        let old = executable("old", "v22.4.9");
        let new = executable("new", "v22.13.0");
        let failed = probe_nodes(vec![old.clone()]).await;
        assert_eq!(failed.version.as_deref(), Some("v22.4.9"));
        assert!(failed.executable.is_none());
        let node = probe_nodes(vec![old, new.clone()]).await;
        assert_eq!(node.executable, Some(new));
        assert!(needs_sqlite_flag("v22.5.0"));
        assert!(!needs_sqlite_flag("v22.13.0"));
        assert!(!needs_sqlite_flag("v24.0.0"));
        assert!(node_version("node error").is_none());

        let data = home.join(".moshi/chat-host");
        let script = home.join(".moshi/bin").join(SCRIPT);
        fs::create_dir_all(script.parent().unwrap()).unwrap();
        fs::write(
            &script,
            r#"test -z "$ELO_CHAT_HOST_SOCKET" || exit 1
printf '%s\n' "$@" > "$2/test.args.tmp"
mv "$2/test.args.tmp" "$2/test.args"
"#,
        )
        .unwrap();
        let root = home.join("folder with spaces");
        fs::create_dir(&root).unwrap();
        let mut client = ChatHost::new(&home);
        client.set_roots(vec![root.clone()]).unwrap();
        *client.node.lock().await = Some((Instant::now(), node));
        assert_eq!(client.health().await["available"], true);
        assert!(!data.exists(), "health must not start the sidecar");
        assert!(client.list_cached().await.is_empty());
        assert!(!data.exists(), "a projection must not start the sidecar");
        client.spawn().await.unwrap();
        drop(client);
        let args = timeout(Duration::from_secs(3), async {
            loop {
                if let Ok(text) = fs::read_to_string(data.join("test.args")) {
                    break text;
                }
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            args.lines().collect::<Vec<_>>(),
            vec![
                "--data-dir",
                data.to_str().unwrap(),
                "--socket",
                data.join("chat-host.sock").to_str().unwrap(),
                "--root",
                root.to_str().unwrap(),
                "--root",
                home.join(".moshi/worktrees").to_str().unwrap(),
            ]
        );
    }

    #[tokio::test]
    async fn cached_list_is_bounded_and_never_republishes_an_invalidated_reply() {
        let dir = tempfile::tempdir().unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel::<UnixStream>();
        let client = TEST_LISTENER.sync_scope(tx, || ChatHost::new(dir.path()));
        let (rows, ()) = tokio::join!(client.list_cached(), async {
            let mut peer = BufReader::new(rx.recv().await.unwrap());
            let mut line = String::new();
            peer.read_line(&mut line).await.unwrap();
            let req: Value = serde_json::from_str(&line).unwrap();
            client.invalidate();
            let reply = json!({"id":req["id"],"ok":true,"result":{"chats":[{"id":"old"}]}});
            peer.write_all(format!("{reply}\n").as_bytes())
                .await
                .unwrap();
        });
        assert_eq!(rows[0]["id"], "old");
        assert!(client.cache.lock().unwrap().list.is_none());
        // Leave the peer open without answering. The workspace is independent.
        let rows = timeout(Duration::from_millis(500), client.list_cached())
            .await
            .unwrap();
        assert!(rows.is_empty());
        assert!(rx.try_recv().is_ok());
    }

    #[tokio::test]
    async fn rpc_rejects_wrong_ids_and_truncated_frames_and_maps_sidecar_errors() {
        for (mode, expected) in [
            ("wrong", ErrorCode::ProtocolError),
            ("truncated", ErrorCode::ProtocolError),
            ("missing", ErrorCode::NotFound),
            ("closed", ErrorCode::Unavailable),
        ] {
            let (client, peer) = UnixStream::pair().unwrap();
            let mut client = BufReader::new(client);
            let params = json!({"chatId":"c"});
            let (result, ()) = tokio::join!(
                exchange(&mut client, "snapshot", &params),
                async move {
                    let mut peer = BufReader::new(peer);
                    let mut line = String::new();
                    peer.read_line(&mut line).await.unwrap();
                    let req: Value = serde_json::from_str(&line).unwrap();
                    let reply = match mode {
                        "wrong" => json!({"id":"old","ok":true,"result":{}}),
                        "truncated" => json!({"id":req["id"],"ok":true,"result":{}}),
                        "closed" => return,
                        _ => {
                            json!({"id":req["id"],"ok":false,"error":{"code":"not_found","message":"private path"}})
                        }
                    };
                    peer.write_all(reply.to_string().as_bytes()).await.unwrap();
                    if mode != "truncated" {
                        peer.write_all(b"\n").await.unwrap();
                    }
                }
            );
            let error = result.unwrap_err();
            assert_eq!(error.code, expected);
            assert!(!error.message.contains("private path"));
        }
    }

    #[test]
    fn chat_turn_keeps_only_redacted_dialogue_until_superseded() {
        let current = Arc::new(AtomicBool::new(true));
        let result = json!({"chat":{"agent":"codex","id":"abc","title":"Working"},"snapshot":{"events":[
            {"kind":"user","text":"Please check\nTOKEN=private"},
            {"kind":"tool","text":"private input"},
            {"kind":"thinking","text":"private reasoning"},
            {"kind":"assistant","text":"Verified\nAuthorization: Bearer private"}
        ]}});
        let turn = Transcript::chat_turn("abc", &result, current.clone()).unwrap();
        assert_eq!(turn.id, "chat:abc");
        assert!(turn.excerpt.contains("Please check"));
        assert!(turn.excerpt.contains("Verified"));
        assert!(!turn.excerpt.contains("private"));
        assert!(turn.current());
        current.store(false, Ordering::Release);
        assert!(!turn.current());
    }
}
