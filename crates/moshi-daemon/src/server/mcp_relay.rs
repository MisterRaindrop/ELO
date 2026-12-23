use crate::endpoint::{
    EndpointListener, Paths, PeerStream,
    files::{atomic, ensure_dir, remove_if},
    hash, socket_inode, trust_socket_path,
};
use crate::mcp_bridge::{
    DESCRIPTOR_LIMIT, MAX_CONCURRENT, McpProxyDescriptor, VERSION, Wire, encode, invalid,
    read_socket, save_tools,
};
use crate::protocol::{Identity, now_ms};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs;
use std::io::{self, BufReader};
use std::os::fd::AsRawFd;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const SUBSCRIBE_TIMEOUT: Duration = Duration::from_secs(5);
const PROXY_CLIENT_LIMIT: usize = 256;
const OFFLINE: &str =
    "The local ELO connection was lost. Try again. Write operations are not retried automatically.";

pub(super) struct McpRelay {
    paths: Paths,
    identity: Identity,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    closed: bool,
    proxy: Option<Proxy>,
    upstreams: HashMap<u64, Upstream>,
    subscribers: HashMap<u64, Subscriber>,
    next_registration: u64,
    next_subscriber: u64,
    next_request: u64,
    republish_at: Option<Instant>,
}

struct Upstream {
    wire: Wire,
    registration: Option<Registration>,
    pending: HashMap<String, Pending>,
}

#[derive(Clone)]
struct Registration {
    order: u64,
    registered_at_ms: u64,
    mac_label: String,
    profile: String,
    tools: Option<Vec<Value>>,
}

struct Pending {
    subscriber: u64,
    id: String,
    deadline: Instant,
}

struct Subscriber {
    wire: Wire,
    subscription: Subscription,
}

enum Subscription {
    Waiting,
    Active(Option<String>),
}

struct Proxy {
    listener: EndpointListener,
    socket: PathBuf,
    descriptor: PathBuf,
    cache: PathBuf,
    inode: (u64, u64),
    pid: u32,
    launch_nonce: String,
}

impl McpRelay {
    pub(super) fn new(paths: &Paths, identity: &Identity) -> Arc<Self> {
        Arc::new(Self {
            paths: paths.clone(),
            identity: identity.clone(),
            state: Mutex::new(State::default()),
        })
    }

    pub(super) fn upstream(
        &self,
        generation: u64,
        socket: PeerStream,
        mut reader: BufReader<PeerStream>,
    ) -> io::Result<()> {
        socket.set_read_timeout(None)?;
        let wire = Wire::new(socket)?;
        {
            let mut state = self.state.lock().unwrap();
            if state.closed {
                return Ok(());
            }
            state.upstreams.insert(
                generation,
                Upstream {
                    wire,
                    registration: None,
                    pending: HashMap::new(),
                },
            );
        }
        let result = (|| {
            while let Some(frame) = read_socket(&mut reader)? {
                self.mac_frame(generation, frame)?;
            }
            Ok(())
        })();
        let mut state = self.state.lock().unwrap();
        state.unregister(generation);
        if let Some(upstream) = state.upstreams.remove(&generation) {
            upstream.wire.abort();
        }
        result
    }

    fn mac_frame(&self, generation: u64, frame: Value) -> io::Result<()> {
        let mut state = self.state.lock().unwrap();
        if !state.upstreams.contains_key(&generation) {
            return Ok(());
        }
        match frame["type"].as_str() {
            Some("mcp.register") => {
                let label = string(&frame, "macLabel")?;
                let profile = string(&frame, "profile")?;
                let tools = frame.get("toolsCache").map(tools).transpose()?;
                state.next_registration += 1;
                let registered_at_ms = state.active().map_or(now_ms(), |(_, active)| {
                    now_ms().max(active.registered_at_ms)
                });
                let registration = Registration {
                    order: state.next_registration,
                    registered_at_ms,
                    mac_label: label.to_owned(),
                    profile: profile.to_owned(),
                    tools,
                };
                if state.proxy.is_none() {
                    state.proxy = Some(Proxy::open(&self.paths, &self.identity)?);
                }
                let proxy = state.proxy.as_ref().unwrap();
                if let Err(error) = proxy.publish(&registration) {
                    if state.active().is_none() {
                        state.proxy.take();
                    }
                    return Err(error);
                }
                let reply = json!({
                    "type": "mcp.registered", "proxySocketPath": proxy.socket,
                    "descriptorPath": proxy.descriptor, "active": true,
                });
                state.republish_at = None;
                let upstream = state.upstreams.get_mut(&generation).unwrap();
                upstream.registration = Some(registration);
                let sent = upstream.wire.send(&reply);
                state.broadcast();
                sent
            }
            Some("mcp.update_tools") => {
                let new_tools = tools(&frame["toolsCache"])?;
                let mut registration = state.upstreams[&generation]
                    .registration
                    .clone()
                    .ok_or_else(|| invalid("MCP upstream has not registered"))?;
                registration.tools = Some(new_tools);
                let (active_generation, active) = state.active().unwrap();
                let updated = if active_generation == generation {
                    &registration
                } else {
                    active
                };
                // Ensure this registration can also be published if it is promoted later.
                encode(&registration.ready())?;
                state.proxy.as_ref().unwrap().publish(updated)?;
                state.republish_at = None;
                state.upstreams.get_mut(&generation).unwrap().registration = Some(registration);
                state.broadcast();
                Ok(())
            }
            Some("mcp.response") => {
                let request_id = string(&frame, "requestId")?;
                let upstream = state.upstreams.get_mut(&generation).unwrap();
                if let Some(pending) = upstream.pending.remove(request_id) {
                    let reply = if let Some(error) = frame.get("error") {
                        rpc_error(
                            &pending.id,
                            error["code"].as_str().unwrap_or("internal_error"),
                            error["message"]
                                .as_str()
                                .unwrap_or("Invalid MCP upstream error"),
                        )
                    } else {
                        json!({"v": VERSION, "kind": "rpc_result", "id": pending.id,
                            "payload": frame["payload"]})
                    };
                    state.reply(&pending, &reply);
                }
                Ok(())
            }
            Some("mcp.unregister") => {
                state.unregister(generation);
                Ok(())
            }
            _ => Err(invalid("Invalid MCP upstream frame")),
        }
    }

    pub(super) fn tick(self: &Arc<Self>) {
        let mut state = self.state.lock().unwrap();
        let now = Instant::now();
        state.expire(now);
        if state.republish_at.is_some_and(|deadline| now >= deadline) {
            state.publish_active();
        }
        for _ in 0..32 {
            let Some(proxy) = &state.proxy else {
                break;
            };
            let socket = match proxy.listener.accept() {
                Ok((socket, _)) => socket,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                Err(error) => {
                    eprintln!("MCP proxy accept: {error}");
                    break;
                }
            };
            // Accept only the effective UID, before reading any client data.
            if state.subscribers.len() >= PROXY_CLIENT_LIMIT || !same_user(&socket) {
                continue;
            }
            if let Err(error) = self.attach_subscriber(&mut state, socket) {
                eprintln!("MCP proxy connection: {error}");
            }
        }
    }

    fn attach_subscriber(
        self: &Arc<Self>,
        state: &mut State,
        socket: PeerStream,
    ) -> io::Result<()> {
        socket.set_nonblocking(false)?;
        socket.set_read_timeout(Some(SUBSCRIBE_TIMEOUT))?;
        let reader = BufReader::new(socket.try_clone()?);
        let wire = Wire::new(socket)?;
        state.next_subscriber += 1;
        let id = state.next_subscriber;
        let relay = Arc::clone(self);
        let worker = thread::Builder::new()
            .name("mcp-proxy-client".into())
            .spawn(move || {
                let _ = relay.proxy_client(id, reader);
                let mut state = relay.state.lock().unwrap();
                if let Some(subscriber) = state.subscribers.remove(&id) {
                    subscriber.wire.abort();
                    state.cancel_subscriber(id);
                }
            })?;
        drop(worker);
        state.subscribers.insert(
            id,
            Subscriber {
                wire,
                subscription: Subscription::Waiting,
            },
        );
        Ok(())
    }

    fn proxy_client(&self, id: u64, mut reader: BufReader<PeerStream>) -> io::Result<()> {
        let Some(frame) = read_socket(&mut reader)? else {
            return Ok(());
        };
        if frame["v"].as_u64() != Some(VERSION) || frame["kind"] != "subscribe" {
            return Err(invalid("Expected MCP bridge subscribe"));
        }
        let profile = frame
            .get("profile")
            .map(|value| value.as_str().ok_or_else(|| invalid("Invalid MCP profile")))
            .transpose()?;
        {
            let mut state = self.state.lock().unwrap();
            let Some((_, active)) = state.active() else {
                return Ok(());
            };
            if profile.is_some_and(|profile| profile != active.profile) {
                return Err(invalid("MCP profile does not match the active upstream"));
            }
            let ready = active.ready();
            let Some(subscriber) = state.subscribers.get_mut(&id) else {
                return Ok(());
            };
            subscriber.wire.send(&ready)?;
            subscriber.subscription = Subscription::Active(profile.map(str::to_owned));
        }
        reader.get_ref().set_read_timeout(None)?;
        while let Some(frame) = read_socket(&mut reader)? {
            if frame["v"].as_u64() != Some(VERSION) {
                return Err(invalid("Invalid MCP bridge version"));
            }
            let request = string(&frame, "id")?;
            if request.is_empty() || request.encode_utf16().count() > 128 {
                return Err(invalid("Invalid MCP bridge request id"));
            }
            let mut state = self.state.lock().unwrap();
            if !state.subscribers.contains_key(&id) {
                return Ok(());
            }
            match frame["kind"].as_str() {
                Some("rpc") if frame.get("payload").is_some() => {
                    state.request(id, request, &frame["payload"]);
                }
                Some("cancel") => state.cancel(id, request),
                _ => return Err(invalid("Invalid MCP bridge frame")),
            }
        }
        Ok(())
    }

    pub(super) fn close(&self) {
        let writers = {
            let mut state = self.state.lock().unwrap();
            state.closed = true;
            let upstreams = std::mem::take(&mut state.upstreams);
            for (_, upstream) in upstreams {
                for pending in upstream.pending.values() {
                    state.offline(pending);
                }
                upstream.wire.abort();
            }
            state.unpublish()
        };
        let deadline = Instant::now() + Duration::from_millis(250);
        while writers.iter().any(|writer| !writer.is_finished()) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
    }
}

impl State {
    fn active(&self) -> Option<(u64, &Registration)> {
        self.upstreams
            .iter()
            .filter_map(|(&generation, upstream)| {
                Some((generation, upstream.registration.as_ref()?))
            })
            .max_by_key(|(_, record)| (record.registered_at_ms, record.order))
    }

    fn unregister(&mut self, generation: u64) {
        let was_active = self
            .active()
            .is_some_and(|(active, _)| active == generation);
        let Some(upstream) = self.upstreams.get_mut(&generation) else {
            return;
        };
        if upstream.registration.take().is_none() {
            return;
        }
        for (_, pending) in std::mem::take(&mut upstream.pending) {
            self.offline(&pending);
        }
        if was_active {
            if self.active().is_some() {
                self.publish_active();
                self.broadcast();
            } else {
                self.unpublish();
            }
        }
    }

    fn publish_active(&mut self) {
        self.republish_at = None;
        if let (Some(proxy), Some((_, active))) = (self.proxy.as_ref(), self.active())
            && let Err(error) = proxy.publish(active)
        {
            eprintln!("MCP proxy publication: {error}");
            proxy.remove_descriptor();
            self.republish_at = Some(Instant::now() + Duration::from_millis(500));
        }
    }

    fn unpublish(&mut self) -> Vec<JoinHandle<()>> {
        self.proxy.take();
        self.republish_at = None;
        // EOF signals offline after the writer drains the queued failures.
        self.subscribers
            .drain()
            .map(|(_, subscriber)| subscriber.wire.finish())
            .collect()
    }

    fn broadcast(&mut self) {
        let Some((_, active)) = self.active() else {
            return;
        };
        let mut message = json!({"v": VERSION, "kind": "tools_changed"});
        if let Some(tools) = &active.tools {
            message["tools"] = json!(tools);
        }
        let Ok(frame) = encode(&message) else {
            return;
        };
        let frame: Arc<[u8]> = frame.into();
        let mismatched: Vec<_> = self
            .subscribers
            .iter()
            .filter_map(|(&id, subscriber)| match &subscriber.subscription {
                Subscription::Active(Some(profile)) if profile != &active.profile => Some(id),
                Subscription::Active(_) => {
                    let _ = subscriber.wire.queue(Arc::clone(&frame));
                    None
                }
                Subscription::Waiting => None,
            })
            .collect();
        for id in mismatched {
            // A profile-scoped client must rescan before sending tools to a different profile.
            self.subscribers.remove(&id).unwrap().wire.finish();
            self.cancel_subscriber(id);
        }
    }

    fn request(&mut self, subscriber: u64, id: &str, payload: &Value) {
        let pending = Pending {
            subscriber,
            id: id.to_owned(),
            deadline: Instant::now() + REQUEST_TIMEOUT,
        };
        let Some((generation, _)) = self.active() else {
            self.offline(&pending);
            return;
        };
        if self.upstreams.values().any(|upstream| {
            upstream
                .pending
                .values()
                .any(|entry| entry.subscriber == subscriber && entry.id == id)
        }) {
            self.reply(
                &pending,
                &rpc_error(id, "bad_request", "Duplicate MCP request id"),
            );
            return;
        }
        if self.upstreams[&generation].pending.len() >= MAX_CONCURRENT {
            self.reply(
                &pending,
                &rpc_error(id, "internal_error", "MCP upstream is busy"),
            );
            return;
        }
        self.next_request += 1;
        let request_id = self.next_request.to_string();
        let frame = json!({"type": "mcp.request", "requestId": request_id, "payload": payload});
        let Ok(line) = encode(&frame) else {
            self.reply(
                &pending,
                &rpc_error(
                    id,
                    "payload_too_large",
                    "MCP request exceeds the frame limit",
                ),
            );
            return;
        };
        let upstream = self.upstreams.get_mut(&generation).unwrap();
        if upstream.wire.queue(line.into()).is_ok() {
            upstream.pending.insert(request_id, pending);
        } else {
            self.offline(&pending);
            self.unregister(generation);
        }
    }

    fn cancel(&mut self, subscriber: u64, id: &str) {
        for upstream in self.upstreams.values_mut() {
            if let Some(request_id) = upstream.pending.iter().find_map(|(key, pending)| {
                (pending.subscriber == subscriber && pending.id == id).then(|| key.clone())
            }) {
                upstream.cancel(&request_id);
                break;
            }
        }
    }

    fn cancel_subscriber(&mut self, subscriber: u64) {
        for upstream in self.upstreams.values_mut() {
            let requests: Vec<_> = upstream
                .pending
                .iter()
                .filter(|(_, pending)| pending.subscriber == subscriber)
                .map(|(key, _)| key.clone())
                .collect();
            for request_id in requests {
                upstream.cancel(&request_id);
            }
        }
    }

    fn expire(&mut self, now: Instant) {
        let mut expired = Vec::new();
        for upstream in self.upstreams.values_mut() {
            let requests: Vec<_> = upstream
                .pending
                .iter()
                .filter(|(_, pending)| now >= pending.deadline)
                .map(|(key, _)| key.clone())
                .collect();
            for request_id in requests {
                expired.push(upstream.cancel(&request_id));
            }
        }
        for pending in expired {
            self.reply(
                &pending,
                &rpc_error(&pending.id, "timeout", "MCP request timed out"),
            );
        }
    }

    fn offline(&self, pending: &Pending) {
        self.reply(
            pending,
            &rpc_error(&pending.id, "upstream_offline", OFFLINE),
        );
    }

    fn reply(&self, pending: &Pending, message: &Value) {
        if let Some(subscriber) = self.subscribers.get(&pending.subscriber) {
            let frame = encode(message).or_else(|_| {
                encode(&rpc_error(
                    &pending.id,
                    "payload_too_large",
                    "MCP response exceeds the frame limit",
                ))
            });
            if let Ok(frame) = frame {
                let _ = subscriber.wire.queue(frame.into());
            }
        }
    }
}

impl Upstream {
    fn cancel(&mut self, request_id: &str) -> Pending {
        let pending = self.pending.remove(request_id).unwrap();
        let _ = self
            .wire
            .send(&json!({"type": "mcp.cancel", "requestId": request_id}));
        pending
    }
}

impl Registration {
    fn ready(&self) -> Value {
        let mut ready = json!({
            "v": VERSION, "kind": "ready", "profile": self.profile, "macLabel": self.mac_label,
        });
        if let Some(tools) = &self.tools {
            ready["tools"] = json!(tools);
        }
        ready
    }
}

impl Proxy {
    fn open(paths: &Paths, identity: &Identity) -> io::Result<Self> {
        let runtime = std::path::absolute(&paths.runtime)?;
        let dir = runtime.join("mcp-proxies");
        ensure_dir(&dir, false, 0o077)?;
        let name = hash(
            &format!(
                "{}:{}:{}",
                identity.pid, identity.launch_nonce, identity.started_at_ms
            ),
            16,
        );
        let socket = Paths::socket_for_name(
            dir.to_str()
                .ok_or_else(|| invalid("MCP proxy directory requires UTF-8"))?,
            &name,
        )?;
        trust_socket_path(&socket)?;
        let listener = EndpointListener::bind(&socket)?;
        let inode = match socket_inode(&socket) {
            Ok(inode) => inode,
            Err(error) => {
                let _ = fs::remove_file(&socket);
                return Err(error);
            }
        };
        let proxy = Self {
            listener,
            socket,
            descriptor: dir.join(format!("{name}.json")),
            cache: runtime.join("mcp-tools-cache.json"),
            inode,
            pid: identity.pid,
            launch_nonce: identity.launch_nonce.clone(),
        };
        fs::set_permissions(&proxy.socket, fs::Permissions::from_mode(0o600))?;
        proxy.listener.set_nonblocking(true)?;
        Ok(proxy)
    }

    fn publish(&self, active: &Registration) -> io::Result<()> {
        encode(&active.ready())?;
        let descriptor = serde_json::to_vec(&McpProxyDescriptor {
            version: VERSION,
            pid: self.pid,
            launch_nonce: self.launch_nonce.clone(),
            socket_path: self.socket.clone(),
            registered_at_ms: active.registered_at_ms,
            mac_label: active.mac_label.clone(),
            profile: active.profile.clone(),
            engine: Some("rust".to_owned()),
        })?;
        if descriptor.len() > DESCRIPTOR_LIMIT {
            return Err(invalid("MCP descriptor exceeds the byte limit"));
        }
        save_tools(
            &self.cache,
            &active.profile,
            "remote",
            active.tools.as_deref().unwrap_or_default(),
        )?;
        atomic(&self.descriptor, &descriptor)
    }

    fn remove_descriptor(&self) {
        remove_if(&self.descriptor, DESCRIPTOR_LIMIT, |bytes, _| {
            serde_json::from_slice::<McpProxyDescriptor>(bytes).is_ok_and(|descriptor| {
                descriptor.pid == self.pid
                    && descriptor.launch_nonce == self.launch_nonce
                    && descriptor.socket_path == self.socket
            })
        });
    }
}

impl Drop for Proxy {
    fn drop(&mut self) {
        self.remove_descriptor();
        if socket_inode(&self.socket).ok() == Some(self.inode) {
            let _ = fs::remove_file(&self.socket);
        }
    }
}

fn string<'a>(frame: &'a Value, key: &str) -> io::Result<&'a str> {
    frame[key]
        .as_str()
        .ok_or_else(|| invalid("Invalid MCP string field"))
}

fn tools(value: &Value) -> io::Result<Vec<Value>> {
    value
        .as_array()
        .cloned()
        .ok_or_else(|| invalid("Invalid MCP toolsCache"))
}

fn rpc_error(id: &str, code: &str, message: &str) -> Value {
    json!({"v": VERSION, "kind": "rpc_error", "id": id, "code": code, "message": message})
}

fn same_user(socket: &PeerStream) -> bool {
    #[cfg(target_os = "linux")]
    {
        let mut cred = libc::ucred {
            pid: 0,
            uid: 0,
            gid: 0,
        };
        let mut len = std::mem::size_of_val(&cred) as libc::socklen_t;
        // SAFETY: the descriptor is live and the output buffer matches SO_PEERCRED.
        unsafe {
            libc::getsockopt(
                socket.as_raw_fd(),
                libc::SOL_SOCKET,
                libc::SO_PEERCRED,
                (&raw mut cred).cast(),
                &mut len,
            ) == 0
                && len as usize == std::mem::size_of_val(&cred)
                && cred.uid == libc::geteuid()
        }
    }
    #[cfg(any(
        target_os = "macos",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd",
        target_os = "dragonfly"
    ))]
    {
        let (mut uid, mut gid) = (0, 0);
        // SAFETY: the descriptor is live and both output pointers are valid.
        unsafe {
            libc::getpeereid(socket.as_raw_fd(), &mut uid, &mut gid) == 0 && uid == libc::geteuid()
        }
    }
    #[cfg(not(any(
        target_os = "linux",
        target_os = "macos",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd",
        target_os = "dragonfly"
    )))]
    {
        let _ = socket;
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp_bridge::send;
    use crate::protocol::{CAPABILITIES, VERSION as DAEMON_VERSION};

    #[test]
    fn real_proxy_limits_inflight_requests_and_expires_them_on_tick() {
        let root = tempfile::tempdir_in("/tmp").unwrap();
        let paths = Paths::new(root.path().to_str().unwrap(), "mcp-unit").unwrap();
        let identity = Identity {
            pid: std::process::id(),
            started_at_ms: now_ms(),
            launch_nonce: "mcp-unit".into(),
            daemon_version: "mcp-unit".into(),
            protocol_version: DAEMON_VERSION,
            capabilities: CAPABILITIES,
            engine: "rust",
        };
        let relay = McpRelay::new(&paths, &identity);
        let (daemon_socket, mac_socket) = PeerStream::pair().unwrap();
        let mac_thread = {
            let reader = BufReader::new(daemon_socket.try_clone().unwrap());
            let relay = Arc::clone(&relay);
            thread::spawn(move || relay.upstream(1, daemon_socket, reader).unwrap())
        };
        mac_socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut mac = BufReader::new(mac_socket);
        send(
            mac.get_mut(),
            &json!({"type":"mcp.register", "profile":"dev", "macLabel":"Mac"}),
        )
        .unwrap();
        let ack = read_socket(&mut mac).unwrap().unwrap();
        let socket = PeerStream::connect(ack["proxySocketPath"].as_str().unwrap()).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut subscriber = BufReader::new(socket);
        send(
            subscriber.get_mut(),
            &json!({"v":VERSION, "kind":"subscribe"}),
        )
        .unwrap();
        relay.tick();
        assert_eq!(
            read_socket(&mut subscriber).unwrap().unwrap()["kind"],
            "ready"
        );

        let start = Instant::now();
        for index in 0..MAX_CONCURRENT {
            send(
                subscriber.get_mut(),
                &json!({"v":VERSION, "kind":"rpc", "id":index.to_string(), "payload":{}}),
            )
            .unwrap();
            assert_eq!(
                read_socket(&mut mac).unwrap().unwrap()["type"],
                "mcp.request"
            );
        }
        send(
            subscriber.get_mut(),
            &json!({"v":VERSION, "kind":"rpc", "id":"overflow", "payload":{}}),
        )
        .unwrap();
        let refused = read_socket(&mut subscriber).unwrap().unwrap();
        assert_eq!(refused["id"], "overflow");
        assert_eq!(refused["code"], "internal_error");

        // Move the accepted requests to their deadline without sleeping for 60 seconds.
        let now = Instant::now();
        {
            let mut state = relay.state.lock().unwrap();
            for pending in state.upstreams.get_mut(&1).unwrap().pending.values_mut() {
                assert!(pending.deadline >= start + Duration::from_secs(60));
                pending.deadline = now;
            }
        }
        relay.tick();
        for _ in 0..MAX_CONCURRENT {
            assert_eq!(
                read_socket(&mut mac).unwrap().unwrap()["type"],
                "mcp.cancel"
            );
            assert_eq!(
                read_socket(&mut subscriber).unwrap().unwrap()["code"],
                "timeout"
            );
        }
        assert!(relay.state.lock().unwrap().upstreams[&1].pending.is_empty());

        send(
            subscriber.get_mut(),
            &json!({"v":VERSION, "kind":"rpc", "id":"next", "payload":{}}),
        )
        .unwrap();
        let next = read_socket(&mut mac).unwrap().unwrap();
        assert_eq!(next["type"], "mcp.request");
        relay.close();
        assert_eq!(
            read_socket(&mut subscriber).unwrap().unwrap()["code"],
            "upstream_offline"
        );
        mac_thread.join().unwrap();
    }
}
