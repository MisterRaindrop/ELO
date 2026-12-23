use crate::endpoint::{PeerStream, connect, files::read_private};
use crate::mcp_bridge::{
    DESCRIPTOR_LIMIT, Frame, McpProxyDescriptor, VERSION, Wire, encode, invalid, load_tools,
    read_frame, read_socket, save_tools, send,
};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, SyncSender};
use std::thread;
use std::time::{Duration, Instant};

const MCP_VERSIONS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];
const RECONNECT_MIN: Duration = Duration::from_millis(500);
const RECONNECT_MAX: Duration = Duration::from_secs(5);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(1);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(90);
const OFFLINE: &str = "The ELO knowledge base is disconnected. Make sure ELO is open on your Mac and connected to this host, then try again. You can keep your current agent running.";
const TIMEOUT: &str = "The ELO tool call timed out. Try again in a moment.";

#[derive(Clone)]
struct Options {
    socket: Option<PathBuf>,
    proxy_dir: Option<PathBuf>,
    cache: Option<PathBuf>,
    profile: Option<String>,
    mode: String,
}

struct Online {
    writer: Wire,
    profile: String,
}

enum Event {
    Input(Frame),
    Eof,
    Ready(Online, Option<Vec<Value>>),
    Upstream(Value),
    Disconnected,
}

struct Pending {
    id: Value,
    method: String,
    deadline: Instant,
    tools_revision: u64,
}

struct Session<W> {
    options: Options,
    stdout: Option<W>,
    online: Option<Online>,
    pending: HashMap<String, Pending>,
    sequence: u64,
    tools_revision: u64,
    initialized: bool,
}

pub fn run(args: &[String]) -> io::Result<()> {
    let options = Options::parse(args)?;
    let (events, receiver) = mpsc::sync_channel(16);
    let input_events = events.clone();
    thread::Builder::new()
        .name("mcp-stdio-input".into())
        .spawn(move || {
            if let Err(error) = read_input(&mut io::stdin().lock(), &input_events) {
                eprintln!("mcp-stdio stdin: {error}");
            }
            let _ = input_events.send(Event::Eof);
        })?;
    let mut session = Session {
        options,
        stdout: Some(io::stdout().lock()),
        online: None,
        pending: HashMap::new(),
        sequence: 0,
        tools_revision: 0,
        initialized: false,
    };
    let mut retry_at = Some(Instant::now());
    let mut retry_delay = RECONNECT_MIN;
    loop {
        let now = Instant::now();
        session.expire(now);
        if retry_at.is_some_and(|deadline| now >= deadline) {
            retry_at = None;
            let options = session.options.clone();
            let events = events.clone();
            thread::Builder::new()
                .name("mcp-stdio-upstream".into())
                .spawn(move || {
                    connect_upstream(&options, &events);
                    let _ = events.send(Event::Disconnected);
                })?;
        }
        let next_deadline = session
            .pending
            .values()
            .map(|pending| pending.deadline)
            .chain(retry_at)
            .min();
        let event = match next_deadline {
            Some(deadline) => {
                match receiver.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                    Ok(event) => event,
                    Err(mpsc::RecvTimeoutError::Timeout) => continue,
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }
            None => match receiver.recv() {
                Ok(event) => event,
                Err(_) => break,
            },
        };
        match event {
            Event::Input(Frame::Json(request)) => session.input(request),
            Event::Input(Frame::Invalid) => session.error(Value::Null, -32700, "Parse error"),
            Event::Input(Frame::Oversized { .. }) => {
                session.error(Value::Null, -32600, "MCP request exceeds the frame limit");
            }
            Event::Eof => break,
            Event::Ready(online, tools) => {
                session.online = Some(online);
                retry_delay = RECONNECT_MIN;
                session.tools_changed(tools.as_deref());
            }
            Event::Upstream(frame) => session.upstream(frame),
            Event::Disconnected => {
                session.disconnect();
                retry_at = Some(Instant::now() + retry_delay);
                retry_delay = (retry_delay * 2).min(RECONNECT_MAX);
            }
        }
    }
    if let Some(online) = session.online.take() {
        online.writer.abort();
    }
    Ok(())
}

fn read_input(reader: &mut impl BufRead, events: &SyncSender<Event>) -> io::Result<()> {
    while let Some(frame) = read_frame(reader)? {
        let needs_drain = matches!(frame, Frame::Oversized { needs_drain: true });
        if events.send(Event::Input(frame)).is_err() {
            break;
        }
        if needs_drain {
            reader.skip_until(b'\n')?;
        }
    }
    Ok(())
}

impl Options {
    fn parse(args: &[String]) -> io::Result<Self> {
        let mut values = HashMap::new();
        for pair in args.chunks(2) {
            let [flag, value] = pair else {
                return Err(io::Error::other(format!("Missing value for {}", pair[0])));
            };
            let flag = flag.as_str();
            if !matches!(
                flag,
                "--socket" | "--proxy-dir" | "--cache" | "--profile" | "--mode"
            ) {
                return Err(io::Error::other(format!("Unknown MCP stdio option {flag}")));
            }
            if value.is_empty() || value.starts_with("--") {
                return Err(io::Error::other(format!("Missing value for {flag}")));
            }
            values.insert(flag, value.clone());
        }
        let mut value = |flag, env| {
            values
                .remove(flag)
                .or_else(|| std::env::var(env).ok())
                .filter(|value| !value.is_empty())
        };
        let socket = value("--socket", "MOSHI_MCP_SOCKET").map(PathBuf::from);
        let proxy_dir = value("--proxy-dir", "MOSHI_MCP_PROXY_DIR").map(PathBuf::from);
        if socket.is_none() && proxy_dir.is_none() {
            return Err(io::Error::other(
                "MCP stdio requires --socket or --proxy-dir",
            ));
        }
        let mode = value("--mode", "MOSHI_MCP_MODE").unwrap_or_else(|| {
            if proxy_dir.is_some() {
                "remote"
            } else {
                "local"
            }
            .into()
        });
        if !matches!(mode.as_str(), "local" | "remote") {
            return Err(io::Error::other("MCP stdio mode must be local or remote"));
        }
        Ok(Self {
            socket,
            proxy_dir,
            cache: value("--cache", "MOSHI_MCP_CACHE").map(PathBuf::from),
            profile: value("--profile", "MOSHI_MCP_PROFILE"),
            mode,
        })
    }

    fn candidates(&self) -> Vec<(PathBuf, Option<String>)> {
        let mut descriptors: Vec<_> = self
            .proxy_dir
            .as_ref()
            .into_iter()
            .filter_map(|dir| fs::read_dir(dir).ok())
            .flatten()
            .filter_map(|entry| {
                let path = entry.ok()?.path();
                if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
                    return None;
                }
                let bytes = read_private(&path, DESCRIPTOR_LIMIT).ok()?;
                let descriptor: McpProxyDescriptor = serde_json::from_slice(&bytes).ok()?;
                (descriptor.version == VERSION
                    && self
                        .profile
                        .as_ref()
                        .is_none_or(|profile| profile == &descriptor.profile))
                .then_some(descriptor)
            })
            .collect();
        descriptors.sort_unstable_by(|a, b| {
            (b.registered_at_ms, b.pid, &b.launch_nonce).cmp(&(
                a.registered_at_ms,
                a.pid,
                &a.launch_nonce,
            ))
        });
        let mut candidates: Vec<_> = descriptors
            .into_iter()
            .map(|descriptor| (descriptor.socket_path, Some(descriptor.profile)))
            .collect();
        if let Some(socket) = &self.socket
            && candidates.iter().all(|(candidate, _)| candidate != socket)
        {
            candidates.push((socket.clone(), self.profile.clone()));
        }
        candidates
    }
}

fn connect_upstream(options: &Options, events: &SyncSender<Event>) {
    for (path, profile) in options.candidates() {
        let Ok((mut reader, online, tools)) = handshake(&path, profile.as_deref()) else {
            continue;
        };
        if events.send(Event::Ready(online, tools)).is_err() {
            break;
        }
        while let Ok(Some(frame)) = read_socket(&mut reader) {
            let valid = frame["v"].as_u64() == Some(VERSION)
                && match frame["kind"].as_str() {
                    Some("tools_changed") => frame.get("tools").is_none_or(Value::is_array),
                    Some("rpc_result") => frame["id"].is_string() && frame.get("payload").is_some(),
                    Some("rpc_error") => {
                        frame["id"].is_string()
                            && frame["code"].is_string()
                            && frame["message"].is_string()
                    }
                    _ => false,
                };
            if !valid || events.send(Event::Upstream(frame)).is_err() {
                break;
            }
        }
        break;
    }
}

struct BridgeReader {
    socket: PeerStream,
    handshake_deadline: Option<Instant>,
}

impl Read for BridgeReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if let Some(deadline) = self.handshake_deadline {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "MCP subscribe timed out",
                ));
            }
            self.socket
                .set_read_timeout(Some(remaining.max(Duration::from_millis(1))))?;
        }
        self.socket.read(buf)
    }
}

type Handshake = (BufReader<BridgeReader>, Online, Option<Vec<Value>>);

fn handshake(path: &Path, profile: Option<&str>) -> io::Result<Handshake> {
    let mut socket = connect(path, Instant::now() + HANDSHAKE_TIMEOUT)?;
    socket.set_write_timeout(Some(HANDSHAKE_TIMEOUT))?;
    let mut subscribe = json!({"v": VERSION, "kind": "subscribe"});
    if let Some(profile) = profile {
        subscribe["profile"] = json!(profile);
    }
    send(&mut socket, &subscribe)?;
    let mut reader = BufReader::new(BridgeReader {
        socket: socket.try_clone()?,
        handshake_deadline: Some(Instant::now() + HANDSHAKE_TIMEOUT),
    });
    let frame =
        read_socket(&mut reader)?.ok_or_else(|| invalid("MCP socket closed during subscribe"))?;
    let accepted = frame["profile"]
        .as_str()
        .filter(|accepted| {
            frame["v"].as_u64() == Some(VERSION)
                && frame["kind"] == "ready"
                && profile.is_none_or(|profile| *accepted == profile)
                && frame.get("tools").is_none_or(Value::is_array)
        })
        .ok_or_else(|| invalid("Invalid MCP bridge ready frame"))?;
    socket.set_read_timeout(None)?;
    reader.get_mut().handshake_deadline = None;
    let online = Online {
        writer: Wire::new(socket)?,
        profile: accepted.to_owned(),
    };
    Ok((reader, online, frame["tools"].as_array().cloned()))
}

impl<W: Write> Session<W> {
    fn input(&mut self, request: Value) {
        let id = request.get("id");
        let Some(method) = request["method"]
            .as_str()
            .filter(|_| request["jsonrpc"] == "2.0" && id.is_none_or(json_rpc_id))
        else {
            self.error(Value::Null, -32600, "Invalid JSON-RPC request");
            return;
        };
        let Some(id) = id else {
            if method == "notifications/cancelled" {
                let id = &request["params"]["requestId"];
                if json_rpc_id(id)
                    && request["params"].get("requestId").is_some()
                    && let Some(bridge_id) = self
                        .pending
                        .iter()
                        .find(|(_, pending)| same_id(&pending.id, id))
                        .map(|(bridge_id, _)| bridge_id.clone())
                {
                    self.cancel(&bridge_id);
                }
            }
            return;
        };
        if self
            .pending
            .values()
            .any(|pending| same_id(&pending.id, id))
        {
            return;
        }
        match method {
            "initialize" => {
                self.initialized = true;
                let version = request["params"]["protocolVersion"]
                    .as_str()
                    .filter(|version| MCP_VERSIONS.contains(version))
                    .unwrap_or(MCP_VERSIONS[0]);
                self.result(
                    id.clone(),
                    json!({
                        "protocolVersion": version,
                        "capabilities": {"tools": {"listChanged": true}},
                        "serverInfo": {"name": "moshi", "version": "1.0.0"},
                    }),
                );
            }
            "ping" | "notifications/initialized" => self.result(id.clone(), json!({})),
            _ => self.forward(id, method, &request),
        }
    }

    fn forward(&mut self, id: &Value, method: &str, request: &Value) {
        let Some(online) = &self.online else {
            self.failure(id.clone(), method, "upstream_offline", OFFLINE);
            return;
        };
        self.sequence += 1;
        let bridge_id = self.sequence.to_string();
        let Ok(line) =
            encode(&json!({"v": VERSION, "kind": "rpc", "id": bridge_id, "payload": request}))
        else {
            self.failure(
                id.clone(),
                method,
                "payload_too_large",
                "MCP request exceeds the bridge frame limit",
            );
            return;
        };
        if online.writer.queue(line.into()).is_err() {
            self.disconnect();
            self.failure(id.clone(), method, "upstream_offline", OFFLINE);
            return;
        }
        self.pending.insert(
            bridge_id,
            Pending {
                id: id.clone(),
                method: method.to_owned(),
                deadline: Instant::now() + REQUEST_TIMEOUT,
                tools_revision: self.tools_revision,
            },
        );
    }

    fn upstream(&mut self, frame: Value) {
        if self.online.is_none() {
            return;
        }
        if frame["kind"] == "tools_changed" {
            self.tools_changed(frame["tools"].as_array().map(Vec::as_slice));
            return;
        }
        let Some(pending) = frame["id"].as_str().and_then(|id| self.pending.remove(id)) else {
            return;
        };
        if frame["kind"] == "rpc_result" {
            let payload = &frame["payload"];
            if payload["jsonrpc"] == "2.0"
                && payload.get("id").is_some_and(|id| same_id(id, &pending.id))
            {
                if let Some(result) = payload
                    .get("result")
                    .filter(|_| payload.get("error").is_none())
                {
                    if pending.method != "tools/list" {
                        self.result(pending.id, result.clone());
                        return;
                    }
                    if let Some(tools) = result["tools"].as_array() {
                        if self.tools_revision == pending.tools_revision {
                            self.save_tools(tools);
                        }
                        self.result(pending.id, result.clone());
                        return;
                    }
                }
                let error = &payload["error"];
                if pending.method != "tools/list"
                    && payload.get("result").is_none()
                    && error["code"].as_i64().is_some()
                    && error["message"].is_string()
                {
                    self.output(&json!({"jsonrpc": "2.0", "id": pending.id, "error": error}));
                    return;
                }
            }
            self.failure(
                pending.id,
                &pending.method,
                "internal_error",
                "Invalid response from ELO",
            );
        } else {
            self.failure(
                pending.id,
                &pending.method,
                frame["code"].as_str().unwrap(),
                frame["message"].as_str().unwrap(),
            );
        }
    }

    fn tools_changed(&mut self, tools: Option<&[Value]>) {
        self.tools_revision += 1;
        if let Some(tools) = tools {
            self.save_tools(tools);
        }
        if self.initialized {
            self.output(&json!({"jsonrpc": "2.0", "method": "notifications/tools/list_changed"}));
        }
    }

    fn save_tools(&self, tools: &[Value]) {
        if let (Some(path), Some(online)) = (&self.options.cache, &self.online)
            && let Err(error) = save_tools(path, &online.profile, &self.options.mode, tools)
        {
            eprintln!("mcp-stdio tool cache: {error}");
        }
    }

    fn cancel(&mut self, bridge_id: &str) -> Option<Pending> {
        let pending = self.pending.remove(bridge_id)?;
        if let Some(online) = &self.online {
            let _ = online
                .writer
                .send(&json!({"v": VERSION, "kind": "cancel", "id": bridge_id}));
        }
        Some(pending)
    }

    fn expire(&mut self, now: Instant) {
        let expired: Vec<_> = self
            .pending
            .iter()
            .filter(|(_, pending)| pending.deadline <= now)
            .map(|(id, _)| id.clone())
            .collect();
        for bridge_id in expired {
            if let Some(pending) = self.cancel(&bridge_id) {
                self.failure(pending.id, &pending.method, "timeout", TIMEOUT);
            }
        }
    }

    fn disconnect(&mut self) {
        if let Some(online) = self.online.take() {
            online.writer.abort();
        }
        for (_, pending) in std::mem::take(&mut self.pending) {
            self.failure(pending.id, &pending.method, "upstream_offline", OFFLINE);
        }
    }

    fn failure(&mut self, id: Value, method: &str, code: &str, message: &str) {
        if method == "tools/list" {
            let tools = self
                .options
                .cache
                .as_ref()
                .and_then(|path| {
                    load_tools(path, self.options.profile.as_deref(), &self.options.mode)
                })
                .unwrap_or_default();
            self.result(id, json!({"tools": tools}));
            return;
        }
        let (number, friendly) = match code {
            "upstream_offline" => (-32001, Some(OFFLINE)),
            "timeout" => (-32002, Some(TIMEOUT)),
            "unauthorized" => (
                -32603,
                Some("ELO has not authorized this tool, or access has been disabled."),
            ),
            _ => (-32603, None),
        };
        if method == "tools/call"
            && let Some(text) = friendly
        {
            self.result(
                id,
                json!({"isError": true, "content": [{"type": "text", "text": text}]}),
            );
        } else {
            self.error(id, number, friendly.unwrap_or(message));
        }
    }

    fn result(&mut self, id: Value, result: Value) {
        self.output(&json!({"jsonrpc": "2.0", "id": id, "result": result}));
    }

    fn error(&mut self, id: Value, code: i32, message: &str) {
        self.output(
            &json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}}),
        );
    }

    fn output(&mut self, frame: &Value) {
        let line = encode(frame).or_else(|_| {
            encode(&json!({
                "jsonrpc": "2.0", "id": frame["id"],
                "error": {"code": -32603, "message": "MCP response exceeds the frame limit"},
            }))
        });
        let Ok(line) = line else {
            return;
        };
        if let Some(stdout) = &mut self.stdout
            && let Err(error) = stdout.write_all(&line).and_then(|()| stdout.flush())
        {
            eprintln!("mcp-stdio stdout: {error}");
            self.stdout = None;
        }
    }
}

fn json_rpc_id(value: &Value) -> bool {
    value.is_null() || value.is_string() || value.is_number()
}

fn same_id(a: &Value, b: &Value) -> bool {
    match (a.as_number(), b.as_number()) {
        (Some(a), Some(b)) if a.is_f64() || b.is_f64() => a.as_f64() == b.as_f64(),
        _ => a == b,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::endpoint::files::atomic;

    #[test]
    fn tool_errors_are_english_and_keep_json_rpc_codes() {
        let mut session = Session {
            options: Options {
                socket: None,
                proxy_dir: None,
                cache: None,
                profile: None,
                mode: "remote".into(),
            },
            stdout: Some(Vec::new()),
            online: None,
            pending: HashMap::new(),
            sequence: 0,
            tools_revision: 0,
            initialized: false,
        };
        let cases = [
            (
                "upstream_offline",
                -32001,
                "The ELO knowledge base is disconnected. Make sure ELO is open on your Mac and connected to this host, then try again. You can keep your current agent running.",
            ),
            (
                "timeout",
                -32002,
                "The ELO tool call timed out. Try again in a moment.",
            ),
            (
                "unauthorized",
                -32603,
                "ELO has not authorized this tool, or access has been disabled.",
            ),
        ];
        for (code, number, message) in cases {
            session.failure(json!(1), "tools/call", code, "upstream detail");
            session.failure(json!(2), "custom/request", code, "upstream detail");
            let output = session.stdout.as_mut().unwrap();
            let replies: Vec<Value> = serde_json::Deserializer::from_slice(output)
                .into_iter()
                .collect::<Result<_, _>>()
                .unwrap();
            assert_eq!(
                replies,
                [
                    json!({"jsonrpc": "2.0", "id": 1, "result": {
                        "isError": true, "content": [{"type": "text", "text": message}]
                    }}),
                    json!({"jsonrpc": "2.0", "id": 2, "error": {"code": number, "message": message}}),
                ]
            );
            output.clear();
        }
    }

    #[test]
    fn descriptors_are_filtered_by_profile_and_probed_newest_first() {
        let dir = tempfile::tempdir().unwrap();
        for (name, version, profile, at) in [
            ("old", 1, "dev", 10),
            ("other-profile", 1, "preview", 30),
            ("recent", 1, "dev", 20),
            ("other-version", 2, "dev", 40),
        ] {
            let path = dir.path().join(format!("{name}.json"));
            let contents = serde_json::to_vec(&json!({
                "version": version, "pid": 1, "launchNonce": name,
                "socketPath": format!("/tmp/{name}.sock"), "registeredAtMs": at,
                "macLabel": "Mac", "profile": profile,
            }))
            .unwrap();
            atomic(&path, &contents).unwrap();
        }
        let mut options = Options {
            socket: Some("/tmp/direct.sock".into()),
            proxy_dir: Some(dir.path().to_owned()),
            cache: None,
            profile: Some("dev".into()),
            mode: "remote".into(),
        };
        let paths = |options: &Options| {
            options
                .candidates()
                .into_iter()
                .map(|(path, _)| path)
                .collect::<Vec<_>>()
        };
        assert_eq!(
            paths(&options),
            ["/tmp/recent.sock", "/tmp/old.sock", "/tmp/direct.sock"].map(PathBuf::from),
        );
        options.profile = None;
        assert_eq!(
            paths(&options),
            [
                "/tmp/other-profile.sock",
                "/tmp/recent.sock",
                "/tmp/old.sock",
                "/tmp/direct.sock"
            ]
            .map(PathBuf::from),
        );
    }
}
