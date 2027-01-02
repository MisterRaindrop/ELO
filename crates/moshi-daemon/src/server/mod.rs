pub use terminal_host::init_history;

#[cfg(unix)]
pub(crate) mod agent_relay;
mod ephemeral;
#[cfg(any(target_os = "macos", target_os = "linux"))]
mod handover;
mod history_writer;
#[cfg(unix)]
mod mcp_relay;
mod router;
mod runtime;
use runtime::Terminal;
mod screen;
mod terminal_host;
mod writes;

use crate::endpoint::{Paths, PeerStream};
use crate::history::{Journal, owner::Claimant};
use crate::protocol::{
    self, EPHEMERAL_PTY_CAPABILITY, Hello, Identity, Request, SCREEN_CAPABILITY, VERSION, stream_v2,
};
use crate::session::HistoryBatch;
use crate::session::{Session, process};
use crate::transport::Stream;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::io::{self, BufReader};
use std::net::Shutdown;
use std::path::PathBuf;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    mpsc,
};
use std::time::{Duration, Instant};

const SOCKET_TIMEOUT: Duration = Duration::from_secs(10);
const TRANSPORT_LIMIT: usize = 256;
const REQUEST_WORKERS: usize = 32;
const PROCESS_WORKERS: usize = 3;
const PROCESS_QUEUE: usize = 64;
type ProcessJob = Box<dyn FnOnce() + Send>;

fn process_workers() -> mpsc::SyncSender<ProcessJob> {
    let (tx, rx) = mpsc::sync_channel::<ProcessJob>(PROCESS_QUEUE);
    let rx = Arc::new(Mutex::new(rx));
    for _ in 0..PROCESS_WORKERS {
        let rx = Arc::clone(&rx);
        if let Err(error) = std::thread::Builder::new()
            .name("daemon-process-info".into())
            .spawn(move || {
                loop {
                    // Release the receiver before doing any work. Dropping the server
                    // closes the channel and wakes the waiting workers.
                    let next = rx.lock().unwrap().recv();
                    let Ok(job) = next else { break };
                    job();
                }
            })
        {
            eprintln!("could not start processInfo worker: {error}");
        }
    }
    tx
}

pub struct Config {
    pub home: PathBuf,
    pub runtime_argument: String,

    pub shell: Option<String>,
    pub terminal_env: BTreeMap<String, String>,
    pub paths: Paths,
    pub identity: Identity,
    pub token: String,
    pub restore: bool,
    pub relay_only: bool,
    pub adoption: Duration,
    pub history_flush: Duration,
    pub agent_check: Duration,
}

struct Client {
    generation: u64,
    leased: Arc<AtomicBool>,
    control: PeerStream,
    connection_generation: Option<String>,
    authority: bool,
    stream: Option<(u64, Arc<Stream>)>,
    // False retains exit delivery while suspending PTY output until the next attach.
    attached: HashMap<String, bool>,
}

struct State {
    sessions: HashMap<String, Arc<Terminal>>,
    recent_exits: std::collections::VecDeque<Arc<terminal_host::FinalExit>>,
    restoring: HashMap<String, Arc<terminal_host::Pending>>,
    restore_order: std::collections::VecDeque<Arc<terminal_host::Pending>>,
    attached_counts: HashMap<String, usize>,
    clients: HashMap<String, Client>,
    mcp_connections: usize,
    retired: bool,
    handed_over: bool,
    displaced: bool,
    adopted: bool,
    idle_after_disconnect: bool,
    idle_since: Option<Instant>,
    had_connection: bool,
    stopping: Option<(bool, Instant)>,
    stop_dispatched: bool,
    shutdown_failed: bool,
}

pub struct Server {
    config: Config,
    claimant: Claimant,
    state: Mutex<State>,
    audience: Mutex<Arc<[Arc<Stream>]>>,
    quiet_shutdown: AtomicBool,
    #[cfg(unix)]
    handover: std::sync::RwLock<()>,
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    input_gate: Arc<writes::InputGate>,
    #[cfg(unix)]
    hook_cut: std::sync::RwLock<()>,
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    offering: AtomicBool,
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    decisions: Mutex<handover::Decisions>,
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    hook_aliases: Mutex<Vec<crate::endpoint::Registry>>,
    recovery: Mutex<()>,
    recovered: std::sync::Condvar,
    history_writer: history_writer::Writer,
    main_thread: std::thread::Thread,
    next_socket: AtomicU64,
    transports: AtomicUsize,
    request_workers: AtomicUsize,
    process_jobs: mpsc::SyncSender<ProcessJob>,
    process_cache: process::InfoCache,
    ephemeral: Arc<ephemeral::EphemeralHost>,
    #[cfg(unix)]
    mcp_relay: Arc<mcp_relay::McpRelay>,
    #[cfg(unix)]
    agent_relay: Option<Arc<agent_relay::AgentRelayHost>>,
    started: Instant,
}

impl runtime::Runtime {
    // The PTY reader feeds the runtime under the same lock used by detach.
    // A delivered Data delta advances stream_seq in Runtime::deliver. When
    // everyone is parked (or the decoder only buffered a partial character)
    // there is no such delta, but the next pause check must see the write.
    fn output(
        &mut self,
        bytes: &[u8],
        deliver: bool,
    ) -> (String, crate::emulation::FeedEvents, bool, bool) {
        let output = self.session.output(bytes, deliver);
        if !bytes.is_empty() && (!deliver || output.0.is_empty()) {
            self.next_seq();
        }
        output
    }
}

impl Server {
    pub fn new(config: Config) -> Arc<Self> {
        let claimant = Claimant {
            pid: config.identity.pid,
            nonce: config.identity.launch_nonce.clone(),
            started_at_ms: config.identity.started_at_ms,
        };
        #[cfg(unix)]
        let agent_relay = if config.relay_only {
            None
        } else {
            match agent_relay::AgentRelayHost::start(&config.paths) {
                Ok(host) => Some(host),
                Err(error) => {
                    eprintln!("agent relay start failed: {error}");
                    None
                }
            }
        };
        Arc::new(Self {
            #[cfg(unix)]
            mcp_relay: mcp_relay::McpRelay::new(&config.paths, &config.identity),
            #[cfg(unix)]
            agent_relay,
            config,
            claimant,
            #[cfg(unix)]
            handover: Default::default(),
            #[cfg(any(target_os = "macos", target_os = "linux"))]
            input_gate: Default::default(),
            #[cfg(unix)]
            hook_cut: Default::default(),
            #[cfg(any(target_os = "macos", target_os = "linux"))]
            offering: AtomicBool::new(false),
            #[cfg(any(target_os = "macos", target_os = "linux"))]
            decisions: Default::default(),
            #[cfg(any(target_os = "macos", target_os = "linux"))]
            hook_aliases: Default::default(),
            recovery: Mutex::new(()),
            recovered: Default::default(),
            history_writer: history_writer::Writer::new(),
            main_thread: std::thread::current(),
            next_socket: AtomicU64::new(1),
            transports: AtomicUsize::new(0),
            request_workers: AtomicUsize::new(0),
            process_jobs: process_workers(),
            process_cache: Default::default(),
            ephemeral: Arc::default(),
            started: Instant::now(),
            audience: Mutex::default(),
            quiet_shutdown: AtomicBool::new(false),
            state: Mutex::new(State {
                recent_exits: Default::default(),
                sessions: HashMap::new(),
                restoring: HashMap::new(),
                restore_order: Default::default(),
                attached_counts: HashMap::new(),
                clients: HashMap::new(),
                mcp_connections: 0,
                retired: false,
                handed_over: false,
                displaced: false,
                adopted: false,
                idle_after_disconnect: false,
                idle_since: None,
                had_connection: false,
                stopping: None,
                stop_dispatched: false,
                shutdown_failed: false,
            }),
        })
    }

    pub fn accept(self: &Arc<Self>, socket: PeerStream) {
        if self.transports.fetch_add(1, Ordering::Relaxed) >= TRANSPORT_LIMIT {
            self.transports.fetch_sub(1, Ordering::Relaxed);
            return;
        }
        let server = Arc::clone(self);
        if std::thread::Builder::new()
            .name("daemon-connection".into())
            .spawn(move || {
                if let Err(error) = server.connection(socket)
                    && error.kind() == io::ErrorKind::InvalidData
                {
                    eprintln!("daemon connection: {error}");
                }
                server.transports.fetch_sub(1, Ordering::Relaxed);
            })
            .is_err()
        {
            self.transports.fetch_sub(1, Ordering::Relaxed);
        }
    }

    fn connection(self: &Arc<Self>, mut socket: PeerStream) -> io::Result<()> {
        socket.set_nonblocking(false)?;
        socket.set_read_timeout(Some(SOCKET_TIMEOUT))?;
        socket.set_write_timeout(Some(SOCKET_TIMEOUT))?;
        let mut reader = BufReader::new(socket.try_clone()?);
        let frame = match protocol::read_hello(&mut reader) {
            Ok(Some(frame)) => frame,
            Ok(None) => return Ok(()),
            Err(error) if crate::transport::is_timeout(&error) => return Ok(()),
            Err(error) => return Err(error),
        };
        let hello = serde_json::from_value::<Hello>(frame)
            .ok()
            .filter(|hello| hello.kind == "hello");
        let rejected = match hello.as_ref() {
            None => Some("Expected hello"),
            Some(hello) if hello.version != f64::from(VERSION) => Some("Protocol version mismatch"),
            Some(hello) if !protocol::token_matches(&hello.token, &self.config.token) => {
                Some("Invalid token")
            }
            Some(hello)
                if !matches!(hello.role.as_str(), "control" | "stream")
                    && !(cfg!(unix) && hello.role == "mcp") =>
            {
                Some("Invalid role")
            }
            _ => None,
        };
        if let Some(error) = rejected {
            return protocol::send(
                &mut socket,
                &json!({"type":"hello", "ok":false, "error":error}),
            );
        }
        let hello = hello.unwrap();
        let generation = self.next_socket.fetch_add(1, Ordering::Relaxed);
        let mut state = self.state.lock().unwrap();
        if state.stopping.is_some() {
            drop(state);
            return protocol::send(
                &mut socket,
                &json!({"type":"hello", "ok":false,
                "error":"Daemon temporarily unavailable; reconnect", "retryable":true}),
            );
        }
        let mut ready = json!({"type":"hello", "ok":true, "daemon":self.config.identity});
        #[cfg(unix)]
        if hello.role == "mcp" {
            state.mcp_connections += 1;
            drop(state);
            ready["capabilities"] = json!([protocol::MCP_REVERSE_CAPABILITY]);
            let result = protocol::send(&mut socket, &ready)
                .and_then(|()| self.mcp_relay.upstream(generation, socket, reader));
            self.state.lock().unwrap().mcp_connections -= 1;
            return result;
        }
        let authority = hello
            .capabilities
            .iter()
            .any(|cap| cap == SCREEN_CAPABILITY);
        if authority {
            ready["capabilities"] = json!([SCREEN_CAPABILITY]);
        }
        let supports_input_receipt = hello
            .capabilities
            .iter()
            .any(|cap| cap == protocol::INPUT_RECEIPT_CAPABILITY);
        let id = hello.client_id;
        if hello.role == "stream" {
            let Some(client) = state.clients.get_mut(&id) else {
                drop(state);
                return protocol::send(
                    &mut socket,
                    &json!({"type":"hello", "ok":false, "error":"Stream before control"}),
                );
            };
            if client.connection_generation != hello.connection_generation
                || client.stream.is_some()
            {
                drop(state);
                return protocol::send(
                    &mut socket,
                    &json!({"type":"hello", "ok":false, "error":"Stream does not match its control connection"}),
                );
            }
            let binary = hello
                .capabilities
                .iter()
                .any(|cap| cap == stream_v2::CAPABILITY);
            let authority = authority && client.authority;
            ready["capabilities"] = json!(
                [
                    (binary, stream_v2::CAPABILITY),
                    (authority, SCREEN_CAPABILITY)
                ]
                .into_iter()
                .filter_map(|(enabled, cap)| enabled.then_some(cap))
                .collect::<Vec<_>>()
            );
            let stream = Arc::new(Stream::new(socket.try_clone()?, binary, authority));
            let control_generation = client.generation;
            client.stream = Some((generation, Arc::clone(&stream)));
            let attached: Vec<_> = client.attached.keys().cloned().collect();
            state.adopted = true;
            state.idle_after_disconnect = false;
            self.refresh_audience(&state);
            drop(state);
            for terminal_id in attached {
                let Ok(terminal) = self.state.lock().unwrap().session(&terminal_id) else {
                    continue;
                };
                let mut session = terminal.lock();
                let state = self.state.lock().unwrap();
                if let Some(enabled) = state
                    .clients
                    .get(&id)
                    .filter(|c| c.generation == control_generation)
                    .and_then(|c| c.attached.get(&terminal_id))
                {
                    session.set_subscriber(control_generation, Some(stream.clone()), *enabled);
                }
            }
            let result = (|| {
                protocol::send(&mut socket, &ready)?;
                socket.set_read_timeout(None)?;
                let watcher = Arc::clone(self);
                let watcher_id = id.clone();
                let inbound = Arc::clone(&stream);
                std::thread::Builder::new()
                    .name("daemon-stream-watch".into())
                    .spawn(move || {
                        if let Err(error) = read_stream(&mut reader, &inbound) {
                            eprintln!("daemon stream: {error}");
                        }
                        watcher.disconnect(&watcher_id, control_generation, Some(generation));
                    })?;
                stream.write_loop()
            })();
            self.disconnect(&id, control_generation, Some(generation));
            result
        } else {
            if !self.config.relay_only {
                ready["capabilities"] = if authority {
                    json!([SCREEN_CAPABILITY, EPHEMERAL_PTY_CAPABILITY])
                } else {
                    json!([EPHEMERAL_PTY_CAPABILITY])
                };
            }
            let writer = Arc::new(Mutex::new(socket.try_clone()?));
            let previous = state.clients.insert(
                id.clone(),
                Client {
                    generation,
                    leased: Arc::new(AtomicBool::new(true)),
                    control: socket.try_clone()?,
                    connection_generation: hello.connection_generation,
                    authority,
                    stream: None,
                    attached: HashMap::new(),
                },
            );
            if let Some(previous) = &previous {
                self.refresh_audience(&state);
                for session in previous.attached.keys() {
                    state.remove_attachment(session);
                }
            }
            state.had_connection = true;
            drop(state);
            if let Some(previous) = previous {
                self.close_client(previous, false);
            }
            let result = (|| {
                protocol::send(&mut *writer.lock().unwrap(), &ready)?;
                socket.set_read_timeout(None)?;
                self.control_loop(
                    &id,
                    generation,
                    &writer,
                    &mut reader,
                    supports_input_receipt,
                )
            })();
            self.disconnect(&id, generation, None);
            result
        }
    }

    fn control_loop(
        self: &Arc<Self>,
        client: &str,
        generation: u64,
        writer: &Arc<Mutex<PeerStream>>,
        reader: &mut BufReader<PeerStream>,
        supports_input_receipt: bool,
    ) -> io::Result<()> {
        let mut writes = writes::Writes::new(supports_input_receipt);
        loop {
            let frame = match protocol::read_frame(reader) {
                Ok(Some(frame)) => frame,
                Ok(None) => return Ok(()),
                Err(e)
                    if e.kind() == io::ErrorKind::InvalidData
                        && e.to_string() != "NDJSON line too long" =>
                {
                    continue;
                }
                Err(e) => return Err(e),
            };
            let request: Request = serde_json::from_value(frame).map_err(|_| {
                io::Error::new(io::ErrorKind::InvalidData, "Invalid control request")
            })?;
            if ephemeral::handles(&request.method) && !self.config.relay_only {
                let result = self.ephemeral_request(client, generation, &request, writer);
                let (result, output) = match result {
                    Ok((payload, output)) => (Ok(payload), output),
                    Err(error) => (Err(error), None),
                };
                let response = respond(writer, &request.id, result);
                if let Some(output) = output {
                    output.send();
                }
                response?;
                continue;
            }
            let notify = request.id.starts_with("notify_");
            if notify && !matches!(request.method.as_str(), "write" | "resize") {
                continue;
            }
            if request.method == "clearInputInterrupted" && !self.config.relay_only {
                let result = writes.clear_interruption(self, &request);
                respond(writer, &request.id, result)?;
                continue;
            }
            if writes.interrupted(self, &request) {
                writes.finish_input(
                    self,
                    writer,
                    &request,
                    Err(protocol::Error::coded(
                        "Input interrupted; discard pending input before acknowledging",
                        "EHANDOVER",
                    )),
                )?;
                continue;
            }
            if !self.config.relay_only {
                let cold = self.restoring_target(&request);
                if request.method == "write" || cold.is_some() {
                    writes.dispatch(self, client, generation, writer, request, cold)?;
                    continue;
                }
            }
            if request.method == "processInfo" && !self.config.relay_only {
                if let Err(error) = self.queue_process_info(client, generation, &request, writer) {
                    respond(writer, &request.id, Err(error))?;
                }
                continue;
            }
            if !self.config.relay_only
                && matches!(request.method.as_str(), "guardedWrite" | "restoreOrphans")
            {
                if self.request_workers.fetch_add(1, Ordering::Relaxed) >= REQUEST_WORKERS {
                    self.request_workers.fetch_sub(1, Ordering::Relaxed);
                    respond(
                        writer,
                        &request.id,
                        Err(protocol::Error::coded("Daemon is busy", "EBUSY")),
                    )?;
                    continue;
                }
                let server = Arc::clone(self);
                let client = client.to_owned();
                let writer = Arc::clone(writer);
                if std::thread::Builder::new()
                    .name("daemon-request".into())
                    .spawn(move || {
                        let result = server.route(&client, generation, &request);
                        let _ = respond(&writer, &request.id, result);
                        server.request_workers.fetch_sub(1, Ordering::Relaxed);
                    })
                    .is_err()
                {
                    self.request_workers.fetch_sub(1, Ordering::Relaxed);
                    return Err(io::Error::other("could not start request worker"));
                }
            } else {
                let result = self.route(client, generation, &request);
                if let Ok(value) = &result {
                    match request.method.as_str() {
                        "attach" if value["exited"] != true => writes.rebind(&value["info"]),
                        "create" => writes.rebind(value),
                        _ => {}
                    }
                }
                let shutdown = if request.method == "shutdown" && result.is_ok() {
                    Some(
                        request
                            .payload
                            .as_ref()
                            .is_some_and(|payload| payload["killTerminals"] == true),
                    )
                } else {
                    None
                };
                let response = writes.finish_input(self, writer, &request, result);
                if let Some(kill) = shutdown {
                    self.stop(kill);
                }
                response?;
            }
        }
    }

    fn ephemeral_request(
        &self,
        id: &str,
        generation: u64,
        request: &Request,
        writer: &Arc<Mutex<PeerStream>>,
    ) -> protocol::Result<(Value, Option<ephemeral::StartOutput>)> {
        let state = self.state.lock().unwrap();
        let client = state
            .clients
            .get(id)
            .filter(|client| client.generation == generation && state.stopping.is_none())
            .ok_or_else(|| {
                protocol::Error::coded("Ephemeral owner connection is closing", "EPTYCLOSED")
            })?;
        let leased = Arc::clone(&client.leased);
        let create = request.method == "ephemeral_create";
        let accepting = state.accepting();
        drop(state);
        if create {
            self.ephemeral.create(
                id,
                generation,
                &leased,
                accepting,
                request.payload.as_ref().unwrap_or(&Value::Null),
                writer,
            )
        } else {
            self.ephemeral
                .request(generation, &leased, request)
                .map(|result| (result, None))
        }
    }

    fn disconnect(&self, id: &str, generation: u64, stream: Option<u64>) {
        let mut state = self.state.lock().unwrap();
        if state.clients.get(id).is_some_and(|client| {
            client.generation == generation
                && stream.is_none_or(|generation| {
                    client
                        .stream
                        .as_ref()
                        .is_some_and(|(seq, _)| *seq == generation)
                })
        }) {
            let client = state.clients.remove(id).unwrap();
            self.refresh_audience(&state);
            for session in client.attached.keys() {
                state.remove_attachment(session);
            }
            if client.stream.is_some()
                && !state.clients.values().any(|other| other.stream.is_some())
            {
                state.idle_after_disconnect = state.adopted;
            }
            drop(state);
            self.close_client(client, false);
        }
    }

    pub fn displace(&self) {
        self.state.lock().unwrap().displaced = true;
    }

    fn refresh_audience(&self, state: &State) {
        *self.audience.lock().unwrap() = state
            .clients
            .values()
            .filter_map(|c| c.stream.as_ref().map(|(_, s)| s.clone()))
            .collect();
    }

    fn flush_history(&self, id: &str) {
        let Ok(terminal) = self.state.lock().unwrap().session(id) else {
            return;
        };
        self.flush_terminal(&terminal);
    }

    fn flush_terminal(&self, terminal: &Terminal) {
        let writer = {
            let session = terminal.lock();
            if session.closed || !session.history_dirty() {
                return;
            }
            Arc::clone(&session.journal)
        };
        let mut journal = writer.lock().unwrap();
        if terminal.lock().closed {
            return;
        }
        if let Err(error) = self.write_history(terminal, &mut journal) {
            eprintln!("flush terminal {}: {error}", terminal.lock().id);
        }
    }

    fn write_history(&self, terminal: &Terminal, journal: &mut Option<Journal>) -> io::Result<()> {
        let mut force = false;
        let mut lines = usize::MAX;
        loop {
            let (batch, dir, claim, viewport) = {
                let mut prefix = crate::emulation::HistoryRows::default();
                let mut session = terminal.lock();
                if force || session.needs_checkpoint() {
                    // Bound retries under continuous reflow. The last iteration
                    // takes any remaining rows together with the live viewport.
                    const MAX_BLOCKS: usize = 320; // 10,000 rows at >=32 rows/block
                    for block in 1..=MAX_BLOCKS {
                        if prefix.collect(&session.emulator, session.resize_generation(), lines)
                            || block == MAX_BLOCKS
                        {
                            break;
                        }
                        drop(session);
                        std::thread::yield_now();
                        session = terminal.lock();
                    }
                }
                let Some(batch) = session.take_history(force, lines, prefix) else {
                    return Ok(());
                };
                terminal.history_progress.notify_all();
                let viewport = (usize::from(session.meta.cols) * usize::from(session.meta.rows)
                    <= 32 * 1024)
                    .then(|| session.emulator.snapshot_capture(0));
                (batch, session.dir.clone(), session.claim.clone(), viewport)
            };
            if claim.is_some_and(|claim| !claim.holds()) {
                return Ok(());
            }
            force = true;
            let snapshot = match batch {
                HistoryBatch::Append(records) => {
                    if let Some(active) = journal.as_mut()
                        && active.append(&records).is_ok()
                    {
                        active.cache_viewport(viewport);
                        return Ok(());
                    }
                    // A full or damaged log requires a fresh snapshot. Include
                    // any bytes received since we took the failed batch.
                    continue;
                }
                HistoryBatch::Checkpoint(export) => export(),
            };
            let at = protocol::timestamp();
            let result = match journal.as_ref() {
                Some(active) => active.rotate(snapshot, at),
                None => Journal::checkpoint(&dir, snapshot, at),
            };
            match result {
                Ok(next) => {
                    next.cache_viewport(viewport);
                    *journal = Some(next);
                    return Ok(());
                }
                Err(error)
                    if error.to_string() == "checkpoint exceeds Node history byte limit"
                        && lines > 0 =>
                {
                    lines = if lines == usize::MAX { 5000 } else { lines / 2 };
                }
                Err(error) => {
                    // Rename may have succeeded before fsync failed. Reconcile
                    // the disk generation and retry a full snapshot next time.
                    *journal = None;
                    terminal.lock().retry_checkpoint();
                    return Err(error);
                }
            }
        }
    }

    fn terminals(&self) -> Vec<Arc<Terminal>> {
        self.state
            .lock()
            .unwrap()
            .sessions
            .values()
            .cloned()
            .collect()
    }

    fn flush_all(&self) {
        for terminal in self.terminals() {
            self.flush_terminal(&terminal);
        }
    }

    pub fn stop(&self, kill: bool) {
        #[cfg(unix)]
        let _transition = self.handover.read().unwrap();
        // Finish admitting claims already in discovery before closing admission.
        let discovery = self.recovery.lock().unwrap();
        let mut state = self.state.lock().unwrap();
        if state.stopping.is_some() {
            return;
        }
        state.stopping = Some((kill, Instant::now() + Duration::from_secs(5)));
        self.quiet_shutdown.store(!kill, Ordering::Release);
        self.recovered.notify_all();
        drop(state);
        drop(discovery);
        self.main_thread.unpark();
        self.ephemeral.stop();
        if !kill {
            for terminal in self.terminals() {
                let _record = terminal.resume_io.lock().unwrap();
                // Some shells omit OSC marks. Probe once while an active
                // agent can still be distinguished from our own SIGHUP.
                self.check_agents_locked(&terminal, true);
            }
            self.flush_all();
        }
        for terminal in self.terminals() {
            let mut session = terminal.lock();
            if session.closed {
                continue;
            }
            if kill && let Err(error) = terminal_host::end_history(&mut session, None) {
                eprintln!("mark terminal {} ended: {error}", session.id);
            }
            session.kill();
        }
        self.state.lock().unwrap().stop_dispatched = true;
        self.main_thread.unpark();
    }

    pub fn shutdown_failed(&self) -> bool {
        self.state.lock().unwrap().shutdown_failed
    }

    fn tick_terminal(&self, terminal: &Terminal, stopping: bool, check_agents: bool) {
        let _record = terminal.resume_io.lock().unwrap();
        let mut session = terminal.lock();
        if session.closed {
            return;
        }
        if !session.escalated
            && session
                .killing
                .is_some_and(|deadline| Instant::now() >= deadline)
        {
            #[cfg(unix)]
            {
                session.escalated = session.pty.signal(crate::session::FORCE_KILL);
            }
            #[cfg(windows)]
            {
                session.pty.signal(crate::session::FORCE_KILL);
                session.escalated = true;
            }
        }
        if stopping || session.killing.is_some() {
            return;
        }
        if session.resume.is_some() {
            let probe = session.resume_probe();
            drop(session);
            let shell_at = probe
                .filter(|(_, pid)| process::is_shell(&process::process_name(*pid)))
                .map(|(seq, _)| seq);
            session = terminal.lock();
            if session.killing.is_some() {
                return;
            }
            session.tick_resume(&self.config.home, &self.claimant, shell_at);
        }
        drop(session);
        self.check_agents_locked(terminal, check_agents);
    }

    // The caller serializes probes, hooks, and writes with resume_io. A
    // shutdown must drain real shell boundaries before terminating the child.
    fn check_agents_locked(&self, terminal: &Terminal, periodic: bool) {
        let mut session = terminal.lock();
        if session.closed || !periodic && !session.agent_check_pending {
            return;
        }
        session.agent_check_pending = false;
        let pid = session
            .record
            .as_ref()
            .and_then(|record| record.probe_pid());
        let claim = session.claim.clone();
        let mut children: Vec<_> = session
            .subagents
            .iter()
            .filter_map(|(id, entry)| Some((id.clone(), entry["pid"].as_u64()? as u32)))
            .collect();
        if pid.is_none() && children.is_empty() {
            return;
        }
        drop(session);

        // Process checks and durable record writes never hold the VT lock.
        children.retain(|(_, pid)| !process::alive(*pid));
        let dead = pid.filter(|pid| !process::alive(*pid));
        let mut session = terminal.lock();
        if session.closed
            || session.killing.is_some() && !self.quiet_shutdown.load(Ordering::Acquire)
        {
            return;
        }
        let before = session.subagents.len();
        for (id, pid) in children {
            if session
                .subagents
                .get(&id)
                .is_some_and(|entry| entry["pid"] == pid)
            {
                session.subagents.remove(&id);
            }
        }
        if before != session.subagents.len() {
            session.broadcast_roster(self);
        }
        if let Some(pid) = dead
            && let Some(record) = session
                .record
                .as_mut()
                .filter(|r| r.probe_pid() == Some(pid))
        {
            let mut exited = record.clone();
            exited.mark_exited();
            let id = session.id.clone();
            drop(session);
            if claim.as_ref().is_some_and(|claim| !claim.holds()) {
                return;
            }
            match exited.write(&self.config.home, &id) {
                Ok(()) => terminal.lock().record = Some(exited),
                Err(error) => {
                    eprintln!("record exited agent {id}: {error}");
                    terminal.lock().agent_check_pending = true;
                }
            }
        }
    }

    pub fn tick(self: &Arc<Self>, flush: bool, check_agents: bool) -> bool {
        #[cfg(unix)]
        self.mcp_relay.tick();
        // Tick the isolated Agent Relay outside `self.state` so relay lock contention can never
        // stall terminal PTY operations.
        #[cfg(unix)]
        let agent_relay_idle = self
            .agent_relay
            .as_ref()
            .is_none_or(|host| host.tick(Instant::now()));
        #[cfg(not(unix))]
        let agent_relay_idle = true;
        #[cfg(unix)]
        let Ok(_transition) = self.handover.try_read() else {
            return false;
        };
        let stopping = self.state.lock().unwrap().stopping;
        let terminals = self.terminals();
        for terminal in &terminals {
            if flush && stopping.is_none() {
                self.schedule_history(terminal, &mut terminal.lock());
            }
            self.tick_terminal(terminal, stopping.is_some(), check_agents);
        }
        let now = Instant::now();
        let ephemeral_idle = self.ephemeral.tick(now);
        let mut state = self.state.lock().unwrap();
        if let Some((_, deadline)) = state.stopping {
            // A deadline can cut short stream draining, never persistence or
            // PTY reaping. tick_terminal escalates stuck processes separately.
            return state.stop_dispatched
                && state.sessions.is_empty()
                && state.restoring.is_empty()
                && (now >= deadline
                    || ephemeral_idle && agent_relay_idle && state.streams_drained());
        }
        state.recent_exits.retain(|exit| exit.fresh());
        let idle = state.sessions.is_empty()
            && state.restoring.is_empty()
            && ephemeral_idle
            && agent_relay_idle
            && (state.retired
                || state.displaced
                || state.idle_after_disconnect
                    && state.recent_exits.is_empty()
                    && self.transports.load(Ordering::Relaxed) == 0
                || !state.had_connection
                    && state.mcp_connections == 0
                    && self.started.elapsed() >= self.config.adoption);
        if idle {
            let since = *state.idle_since.get_or_insert(now);
            return since.elapsed() > Duration::from_millis(250) && state.streams_drained()
                || since.elapsed() >= Duration::from_secs(2);
        }
        state.idle_since = None;
        false
    }

    pub fn close(&self) {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        self.hook_aliases.lock().unwrap().clear();
        #[cfg(unix)]
        if let Some(host) = &self.agent_relay {
            host.close();
        }
        #[cfg(unix)]
        self.mcp_relay.close();
        let clients = std::mem::take(&mut self.state.lock().unwrap().clients);
        for (_, client) in clients {
            self.close_client(client, true);
        }
    }

    fn close_client(&self, client: Client, force: bool) {
        for id in client.attached.keys() {
            let terminal = self.state.lock().unwrap().session(id);
            if let Ok(terminal) = terminal {
                let mut session = terminal.lock();
                session.set_subscriber(client.generation, None, false);
                session.forget_pages(client.generation);
            }
        }
        let draining = self.ephemeral.revoke(client.generation, &client.leased);
        client.close(force || !draining);
    }
}

fn read_stream(reader: &mut BufReader<PeerStream>, stream: &Stream) -> io::Result<()> {
    if !stream.binary {
        return io::copy(reader, &mut io::sink()).map(|_| ());
    }
    while let Some(frame) = stream_v2::read(reader)? {
        if frame.kind != stream_v2::Kind::CreditAck {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Unexpected inbound stream frame",
            ));
        }
        // Credit-based flow control is reserved for a future negotiation.
    }
    Ok(())
}

fn respond(
    writer: &Mutex<PeerStream>,
    id: &str,
    result: protocol::Result<Value>,
) -> io::Result<()> {
    let value = match result {
        Ok(payload) => json!({"id":id, "ok":true, "payload":payload}),
        Err(error) => error.reply(id),
    };
    let line = protocol::encode(&value)
        .or_else(|_| protocol::encode(&protocol::Error::new("NDJSON line too long").reply(id)))?;
    use std::io::Write;
    writer.lock().unwrap().write_all(&line)
}

impl Client {
    fn close(self, force: bool) {
        if let Some((_, stream)) = self.stream {
            stream.close();
        }
        // Wake the reader and let an ephemeral worker drain to a half-closed
        // peer. The worker holds the last writer until its exit event is sent.
        let _ = self.control.shutdown(if force {
            Shutdown::Both
        } else {
            Shutdown::Read
        });
    }
}

impl State {
    fn accepting(&self) -> bool {
        !self.retired && self.can_finish_restore()
    }

    fn can_finish_restore(&self) -> bool {
        !self.handed_over && !self.displaced && self.stopping.is_none()
    }

    fn session(&self, id: &str) -> protocol::Result<Arc<Terminal>> {
        self.sessions
            .get(id)
            .cloned()
            .ok_or_else(|| protocol::Error::missing(id))
    }

    fn info(&self, session: &Session) -> Value {
        session.info(self.attachments(&session.id))
    }

    fn attachments(&self, id: &str) -> usize {
        self.attached_counts.get(id).copied().unwrap_or_default()
    }

    fn add_attachment(&mut self, id: &str) {
        *self.attached_counts.entry(id.to_owned()).or_default() += 1;
    }

    fn remove_attachment(&mut self, id: &str) {
        let Some(count) = self.attached_counts.get_mut(id) else {
            return;
        };
        *count = count.saturating_sub(1);
        if *count == 0 {
            self.attached_counts.remove(id);
        }
    }

    fn streams_drained(&self) -> bool {
        self.clients.values().all(|client| {
            client
                .stream
                .as_ref()
                .is_none_or(|(_, stream)| stream.drained())
        })
    }
}

#[cfg(all(test, unix))]
mod history_tests {
    use super::*;
    use crate::{emulation::TerminalEmulator, history};
    use std::fs::OpenOptions;
    use std::os::unix::fs::OpenOptionsExt;
    use std::time::Instant;

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    pub(super) fn test_control(
        server: &Arc<Server>,
        client: &str,
        modern: bool,
    ) -> BufReader<PeerStream> {
        let (mut control, peer) = PeerStream::pair().unwrap();
        control
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        server.accept(peer);
        let mut hello = json!({"type":"hello", "role":"control", "clientId":client, "token":server.config.token, "version":VERSION});
        if modern {
            hello["capabilities"] = json!([protocol::INPUT_RECEIPT_CAPABILITY]);
        }
        protocol::send(&mut control, &hello).unwrap();
        let mut reader = BufReader::new(control);
        let reply = protocol::read_frame(&mut reader).unwrap().unwrap();
        assert_eq!(reply["ok"], true);
        assert!(
            reply["daemon"]["capabilities"]
                .as_array()
                .unwrap()
                .contains(&json!(protocol::TERMINAL_IDENTITY_CAPABILITY))
        );
        reader
    }

    pub(super) fn test_server(root: &tempfile::TempDir) -> Arc<Server> {
        let runtime = root.path().to_str().unwrap();
        let paths = Paths::new(runtime, "flush").unwrap();
        init_history(&paths).unwrap();
        Server::new(Config {
            home: root.path().into(),
            runtime_argument: runtime.into(),
            shell: Some("/bin/sh".into()),
            terminal_env: Default::default(),
            paths,
            identity: Identity {
                pid: std::process::id(),
                started_at_ms: protocol::now_ms(),
                launch_nonce: "history-test".into(),
                daemon_version: "flush".into(),
                protocol_version: protocol::VERSION,
                capabilities: protocol::CAPABILITIES,
                engine: "rust",
            },
            token: "test".into(),
            restore: false,
            relay_only: false,
            adoption: Duration::from_secs(5),
            history_flush: Duration::from_secs(1),
            agent_check: Duration::from_secs(1),
        })
    }

    #[test]
    fn prompt_exit_checks_run_without_a_tick_and_drain_before_quiet_shutdown() {
        use crate::agent::resume::Record;
        let root = tempfile::tempdir().unwrap();
        let server = test_server(&root);
        let mut child = std::process::Command::new("/usr/bin/true").spawn().unwrap();
        let pid = child.id();
        assert!(child.wait().unwrap().success());
        let deadline = Instant::now() + Duration::from_secs(5);
        for id in ["prompt", "shutdown"] {
            let command = r"read ready; printf '\033]133;D;0\007'; exec sleep 30";
            let req = json!({"id":id,"cols":40,"rows":4,"command":command});
            let terminal = {
                let mut state = server.state.lock().unwrap();
                assert!(server.create(&mut state, req.as_object().unwrap()).is_ok());
                state.sessions[id].clone()
            };
            let record: Record = serde_json::from_value(json!({
                "version":2,"pid":pid,"agent":"codex","running":true,
                "session":{"id":"c5e6276a-6d40-421d-aca4-601d5d25b89b"}
            }))
            .unwrap();
            record.write(root.path(), id).unwrap();
            let mut session = terminal.lock();
            session.record = Some(record);
            if id == "prompt" {
                assert!(session.write(b"go\r".to_vec()));
                drop(session);
                // No main tick: the PTY reader must persist D immediately.
                while Record::read(root.path(), id).unwrap().running {
                    assert!(
                        Instant::now() < deadline,
                        "shell exit did not invalidate resume"
                    );
                    std::thread::sleep(Duration::from_millis(5));
                }
            } else {
                // Freeze between decoding A and the reader taking resume_io.
                session.output(b"\x1b]133;A\x07", false);
                assert!(session.agent_check_pending);
            }
        }
        server.stop(false);
        while !server.tick(false, false) {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(5));
        }
        for id in ["prompt", "shutdown"] {
            assert!(!Record::read(root.path(), id).unwrap().running);
        }
    }

    #[test]
    fn resize_at_journal_capacity_checkpoints_the_final_grid() {
        let root = tempfile::tempdir().unwrap();
        let server = test_server(&root);
        let terminal = {
            let mut state = server.state.lock().unwrap();
            let req = json!({"id":"resize","cols":40,"rows":4,"command":"exec sleep 30"});
            assert!(server.create(&mut state, req.as_object().unwrap()).is_ok());
            state.sessions["resize"].clone()
        };
        server.flush_history("resize");
        let dir = {
            let mut session = terminal.lock();
            // No history writer can drain this batch until we release the VT.
            session.output(&vec![0; 2 * 1024 * 1024 - 64], false);
            assert!(session.history_full());
            assert!(!session.needs_checkpoint());
            for i in 0..256 {
                session.resize(48 + i % 2, 4).unwrap();
            }
            assert!(session.needs_checkpoint());
            assert!(session.history_full());
            session.output(b"after-resize", false);
            session.dir.clone()
        };
        server.flush_history("resize");
        assert!(!terminal.lock().history_full());
        let cut = history::read_checkpoint(&dir).unwrap().unwrap();
        assert_eq!(cut.snapshot.cols, 49);
        assert!(cut.snapshot.snapshot_ansi.contains("after-resize"));
        server.stop(true);
        let deadline = Instant::now() + Duration::from_secs(5);
        while !server.tick(false, false) {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn independent_readers_advance_while_registry_and_another_terminal_are_locked() {
        let root = tempfile::tempdir().unwrap();
        let server = test_server(&root);
        {
            let mut registry = server.state.lock().unwrap();
            for index in 0..8 {
                let request = json!({"id":format!("term-{index}"),"cols":80,"rows":12,"command":"exec /bin/cat"});
                assert!(
                    server
                        .create(&mut registry, request.as_object().unwrap())
                        .is_ok()
                );
            }
        }
        let terminals = server.terminals();
        let deadline = Instant::now() + Duration::from_secs(5);
        {
            let _slow = terminals[0].lock();
            let _registry = server.state.lock().unwrap();
            for (index, terminal) in terminals.iter().enumerate().skip(1) {
                assert!(
                    terminal
                        .lock()
                        .write(format!("independent-{index}\n").into_bytes())
                );
            }
            for (index, terminal) in terminals.iter().enumerate().skip(1) {
                while !terminal
                    .lock()
                    .emulator
                    .capture(0, false)
                    .contains(&format!("independent-{index}"))
                {
                    assert!(
                        Instant::now() < deadline,
                        "reader {index} blocked on another session"
                    );
                    std::thread::sleep(Duration::from_millis(2));
                }
            }
        }
        server.stop(true);
        while !server.tick(false, false) {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn shared_stream_replays_each_delta_once_after_the_cut_and_aborts_on_overflow() {
        use super::runtime::Delta;
        use crate::protocol::stream_v2::Kind;
        let root = tempfile::tempdir().unwrap();
        let server = test_server(&root);
        let terminal = {
            let mut state = server.state.lock().unwrap();
            let request = json!({"id":"term","cols":80,"rows":12,"command":"exec /bin/sleep 30"});
            assert!(
                server
                    .create(&mut state, request.as_object().unwrap())
                    .is_ok()
            );
            state.sessions["term"].clone()
        };
        let (socket, mut peer) = PeerStream::pair().unwrap();
        peer.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        let stream = Arc::new(Stream::new(socket, true, true));
        let mut session = terminal.lock();
        session.set_subscriber(1, Some(stream.clone()), true);
        let original = session.subscribers.clone();
        let cut = session.next_seq();
        session.start_replay(1, stream.clone(), cut);
        session.deliver(Delta::Data(Arc::from("first"), 5));
        session.broadcast(&server, &crate::transport::event("term", "programStatus"));
        session.deliver(Delta::Shell(Arc::new(
            json!({"type":"event","event":"shell","sessionId":"term","shell":{"kind":"bell"}}),
        )));
        assert!(Arc::ptr_eq(&session.subscribers, &original));
        assert!(stream.drained());
        assert!(session.replay_ready(cut));
        stream.attach("term", cut, Some("view"), 1);
        session.finish_replay(cut, true);
        session.deliver(Delta::Data(Arc::from("live"), 4));
        let writer = stream.clone();
        let thread = std::thread::spawn(move || writer.write_loop().unwrap());
        for (index, kind) in [
            Kind::AttachBarrier,
            Kind::Data,
            Kind::ControlJson,
            Kind::ControlJson,
            Kind::Data,
        ]
        .into_iter()
        .enumerate()
        {
            let event = stream_v2::read(&mut peer).unwrap().unwrap();
            assert_eq!(event.seq, cut + index as u64);
            assert_eq!(event.kind, kind);
            if index == 1 {
                assert_eq!(event.payload, b"first");
            }
            if index == 4 {
                assert_eq!(event.payload, b"live");
            }
        }
        session.set_subscriber(1, None, false);
        assert!(session.subscribers.is_empty());
        assert_eq!(original.len(), 1);
        let cut = session.next_seq();
        session.start_replay(1, stream.clone(), cut);
        let chunk = Delta::Data(Arc::from("x".repeat(16384)), 16384);
        for _ in 0..40 {
            session.deliver(chunk.clone());
        }
        assert!(
            !session.replay_ready(cut),
            "an oversized journal must force a new cut"
        );
        drop(session);
        stream.close();
        thread.join().unwrap();
        server.stop(true);
        let deadline = Instant::now() + Duration::from_secs(5);
        while !server.tick(false, false) {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn attach_and_snapshot_finish_during_continuous_output_and_page_at_the_original_cut() {
        let root = tempfile::tempdir().unwrap();
        let server = test_server(&root);
        let (socket, _peer) = PeerStream::pair().unwrap();
        let (control, _requests) = PeerStream::pair().unwrap();
        let stream = Arc::new(Stream::new(socket, true, true));
        let terminal = {
            let mut state = server.state.lock().unwrap();
            let request = json!({"id":"term","cols":120,"rows":40,"command":"exec /bin/sleep 30"});
            assert!(
                server
                    .create(&mut state, request.as_object().unwrap())
                    .is_ok()
            );
            state.clients.insert(
                "viewer".into(),
                Client {
                    generation: 1,
                    leased: Arc::new(AtomicBool::new(true)),
                    control,
                    connection_generation: None,
                    authority: true,
                    stream: Some((2, stream.clone())),
                    attached: HashMap::new(),
                },
            );
            state.sessions["term"].clone()
        };
        let call = |method: &str, payload| {
            server
                .route(
                    "viewer",
                    1,
                    &Request {
                        id: "request".into(),
                        method: method.into(),
                        payload: Some(payload),
                    },
                )
                .map_err(|e| e.reply("test"))
                .unwrap()
        };
        let history = (0..2500)
            .map(|i| format!("row-{i:04}\r\n"))
            .collect::<String>();
        terminal.lock().output(history.as_bytes(), false);
        let running = Arc::new(AtomicBool::new(true));
        let writer = terminal.clone();
        let flag = running.clone();
        let producer = std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(4);
            let mut count = 0;
            while flag.load(Ordering::Relaxed) && Instant::now() < deadline {
                let mut session = writer.lock();
                let (data, _, _, _) = session.output(b"\rrepainting", true);
                if session.wants_output() {
                    session.deliver(super::runtime::Delta::Data(Arc::from(data), 11));
                }
                drop(session);
                count += 1;
                std::thread::sleep(Duration::from_micros(100));
            }
            count
        });
        let start = Instant::now();
        let value = call("snapshot", json!({"id":"term"}));
        assert!(value["snapshotAnsi"].as_str().unwrap().contains("row-0000"));
        let attached = call(
            "attach",
            json!({"id":"term","attachmentId":"cut","screenViewport":true}),
        );
        running.store(false, Ordering::Relaxed);
        assert!(producer.join().unwrap() > 1);
        assert!(start.elapsed() < Duration::from_secs(3));
        assert_eq!(attached["screen"]["snapshotTailLines"], 350);
        assert!(
            !attached["snapshot"]["snapshotAnsi"]
                .as_str()
                .unwrap()
                .contains("row-0000")
        );
        let page = || {
            call(
                "screenHistoryPage",
                json!({"id":"term","snapshotId":"cut","lines":2}),
            )
        };
        let earlier = page();
        assert_eq!(earlier["lines"], json!(["row-2149", "row-2150"]));
        terminal.lock().output(&b"new row\r\n".repeat(100), false);
        assert_eq!(page(), earlier);
        terminal.lock().output(b"\x1b[?1049halternate", false);
        let alternate = call(
            "attach",
            json!({"id":"term","attachmentId":"alt","screenViewport":true}),
        );
        assert_eq!(alternate["screen"]["snapshotTailLines"], 350);
        assert_eq!(alternate["snapshot"]["modes"]["alternateScreen"], true);
        assert!(
            !alternate["snapshot"]["scrollbackAnsi"]
                .as_str()
                .unwrap()
                .contains("row-0000")
        );
        call("resize", json!({"id":"term","cols":80,"rows":40}));
        assert_eq!(page()["staleSnapshot"], true);
        stream.close();
        server.stop(true);
        let deadline = Instant::now() + Duration::from_secs(5);
        while !server.tick(false, false) {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn slow_process_info_does_not_block_write_resize_or_attach_on_the_same_socket() {
        let root = tempfile::tempdir().unwrap();
        let server = test_server(&root);
        let (socket, peer) = PeerStream::pair().unwrap();
        peer.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        let mut reader = BufReader::new(peer.try_clone().unwrap());
        let send = |frame| protocol::send(&mut &peer, &frame).unwrap();
        let mut read = || protocol::read_frame(&mut reader).unwrap().unwrap();
        server.accept(socket);
        send(json!({"type":"hello","version":1,"token":"test","clientId":"ctl","role":"control"}));
        assert_eq!(read()["ok"], true);
        send(json!({"type":"create","id":"start","payload":{
            "id":"term","cols":80,"rows":12,"command":"exec /bin/cat"
        }}));
        let pid = read()["payload"]["pid"].as_u64().unwrap() as u32;
        let deadline = Instant::now() + Duration::from_secs(5);
        while server.state.lock().unwrap().sessions["term"]
            .lock()
            .pty
            .foreground()
            != Some(pid)
        {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(2));
        }

        // Hold the real single-flight result unpublished until both replies
        // arrive. This cannot accidentally pass because the OS scan was fast.
        let flight = server.process_cache.flight(pid, Some(pid), None);
        flight.get_or_init(|| {
            for i in 0..18 {
                send(json!({"type":"processInfo","id":i.to_string(),"payload":{"id":"term"}}));
            }
            let start = Instant::now();
            send(json!({"type":"write","id":"w","payload":{"id":"term","data":"x"}}));
            send(json!({"type":"resize","id":"notify_size","payload":{"id":"term","cols":90,"rows":12}}));
            send(json!({"type":"attach","id":"a","payload":{"id":"term","scrollbackRows":0}}));
            let write = read();
            let attach = read();
            let elapsed = start.elapsed();
            assert_eq!(write["id"], "w");
            assert_eq!(write["payload"]["written"], true);
            assert_eq!(attach["id"], "a");
            assert_eq!(attach["payload"]["info"]["cols"], 90);
            assert!(elapsed < Duration::from_millis(50), "{elapsed:?}");
            assert_eq!(Arc::strong_count(&flight), 19);
            server.process_cache.read(pid, Some(pid), None)
        });
        let mut replies = std::collections::HashSet::new();
        for _ in 0..18 {
            let reply = read();
            assert_eq!(reply["payload"]["pid"], pid);
            assert!(replies.insert(reply["id"].as_str().unwrap().parse::<usize>().unwrap()));
        }
        assert_eq!(replies, (0..18).collect());
        server.stop(true);
        while !server.tick(false, false) {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(5));
        }
        server.close();
    }

    #[test]
    fn paused_output_queues_nothing_and_reattaches_at_a_fresh_cut() {
        let root = tempfile::tempdir().unwrap();
        let server = test_server(&root);
        let (socket, _peer) = PeerStream::pair().unwrap();
        let (control, _requests) = PeerStream::pair().unwrap();
        // No writer thread: a single queued frame would keep drained() false.
        let stream = Arc::new(Stream::new(socket, true, true));
        {
            let mut state = server.state.lock().unwrap();
            let params = json!({"id":"term","cols":80,"rows":12,"command":"exec /bin/cat"});
            assert!(
                server
                    .create(&mut state, params.as_object().unwrap())
                    .is_ok()
            );
            state.clients.insert(
                "viewer".into(),
                Client {
                    generation: 1,
                    leased: Arc::new(AtomicBool::new(true)),
                    control,
                    connection_generation: None,
                    authority: true,
                    stream: Some((1, stream.clone())),
                    attached: HashMap::from([("term".into(), true)]),
                },
            );
            state.attached_counts.insert("term".into(), 1);
        }
        let call = |method: &str, payload| {
            server
                .route(
                    "viewer",
                    1,
                    &Request {
                        id: "request".into(),
                        method: method.into(),
                        payload: Some(payload),
                    },
                )
                .ok()
                .unwrap()
        };
        let pause = |paused| call("detach", json!({"id":"term","pauseOutput":paused}));
        let idle = pause(true);
        assert_eq!(idle["detached"], false);
        assert!(idle["streamSeq"].is_u64());
        assert_eq!(idle["resizeGeneration"], 0);
        assert_eq!(idle["cols"], 80);
        assert_eq!(idle["rows"], 12);
        call("resize", json!({"id":"term","cols":80,"rows":12}));
        assert_eq!(pause(false), idle);

        assert_eq!(pause(true), idle);
        call("resize", json!({"id":"term","cols":90,"rows":15}));
        let resized = pause(false);
        assert_eq!(resized["resizeGeneration"], 1);
        assert_eq!(resized["cols"], 90);
        assert_eq!(resized["rows"], 15);
        assert_eq!(pause(true), resized);
        call("resize", json!({"id":"term","cols":80,"rows":12}));
        call("resize", json!({"id":"term","cols":90,"rows":15}));
        let round_trip = pause(false);
        assert_eq!(round_trip["resizeGeneration"], 3);
        assert_ne!(round_trip, resized);

        let terminal = server.state.lock().unwrap().sessions["term"].clone();
        // A partial character has no Data frame yet. Finishing it and
        // resetting the grid while parked must advance the cut again.
        assert!(terminal.lock().output(b"\xf0", true).0.is_empty());
        let partial = pause(true);
        assert_ne!(partial["streamSeq"], round_trip["streamSeq"]);
        terminal.lock().output(b"\x9f\x99\x82\x1bc", false);
        let reset = pause(false);
        assert_ne!(reset["streamSeq"], partial["streamSeq"]);
        assert!(stream.drained());

        terminal
            .lock()
            .deliver(runtime::Delta::Data(Arc::from("queued"), 6));
        assert!(!stream.drained());
        let before_output = pause(true);
        assert_ne!(before_output["streamSeq"], reset["streamSeq"]);
        assert!(stream.drained());
        let deadline = Instant::now() + Duration::from_secs(5);
        for i in 0..12 {
            let marker = format!("paused-row-{i:02}");
            call("write", json!({"id":"term","data":format!("{marker}\n")}));
            while !call("screenText", json!({"id":"term"}))["text"]
                .as_str()
                .unwrap()
                .contains(&marker)
            {
                assert!(Instant::now() < deadline);
                std::thread::sleep(Duration::from_millis(2));
            }
            assert!(stream.drained());
        }
        let after_output = pause(false);
        assert!(
            after_output["streamSeq"].as_u64().unwrap()
                > before_output["streamSeq"].as_u64().unwrap()
        );
        assert_eq!(
            after_output["resizeGeneration"],
            before_output["resizeGeneration"]
        );
        pause(true);
        let result = call(
            "attach",
            json!({"id":"term","attachmentId":"resume","scrollbackRows":0}),
        );
        assert!(
            result["snapshot"]["snapshotAnsi"]
                .as_str()
                .unwrap()
                .contains("paused-row-11")
        );
        assert_eq!(result["info"]["attachedClients"], 1);
        assert!(!stream.drained()); // Ordered attach barrier
        assert!(server.state.lock().unwrap().clients["viewer"].attached["term"]);
        stream.close();
        server.stop(true);
        while !server.tick(false, false) {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn attachment_counts_update_incrementally() {
        let root = tempfile::tempdir().unwrap();
        let server = test_server(&root);
        let mut state = server.state.lock().unwrap();
        let request = json!({"id":"term","cols":80,"rows":12,"command":"exec /bin/cat"});
        server
            .create(&mut state, request.as_object().unwrap())
            .unwrap_or_else(|error| panic!("create failed: {}", error.reply("test")));
        state.add_attachment("term");
        state.add_attachment("term");
        assert_eq!(
            state.info(&state.sessions["term"].lock())["attachedClients"],
            2
        );
        state.remove_attachment("term");
        assert_eq!(
            state.info(&state.sessions["term"].lock())["attachedClients"],
            1
        );
        state.remove_attachment("term");
        assert_eq!(
            state.info(&state.sessions["term"].lock())["attachedClients"],
            0
        );
        drop(state);
        server.stop(true);
        while !server.tick(false, false) {
            std::thread::sleep(Duration::from_millis(5));
        }
        server.close();
    }

    #[test]
    fn blocked_checkpoint_allows_other_pty_io_and_preserves_the_next_batch() {
        let root = tempfile::tempdir().unwrap();
        let server = test_server(&root);
        let dir = {
            let mut state = server.state.lock().unwrap();
            for id in ["slow", "live"] {
                let request = json!({"id":id,"cols":80,"rows":24,"command":"exec /bin/cat"});
                assert!(
                    server
                        .create(&mut state, request.as_object().unwrap())
                        .is_ok()
                );
            }
            let mut slow = state.sessions["slow"].lock();
            slow.output(b"before-cut ", false);
            slow.dir.clone()
        };
        // Hold the first journal open at its generation-header read. Opening the
        // writer proves the flush is already in disk I/O, without a timing guess.
        let fifo = dir.join("output.log");
        let name = std::ffi::CString::new(fifo.as_os_str().as_encoded_bytes()).unwrap();
        // SAFETY: the path is a live, nul-terminated string in our private directory.
        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
        let other = server.clone();
        let flush = std::thread::spawn(move || other.flush_history("slow"));
        let deadline = Instant::now() + Duration::from_secs(3);
        let gate = loop {
            match OpenOptions::new()
                .write(true)
                .custom_flags(libc::O_NONBLOCK)
                .open(&fifo)
            {
                Ok(writer) => break writer,
                Err(e) if e.raw_os_error() == Some(libc::ENXIO) && Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(e) => panic!("journal did not reach its disk read: {e}"),
            }
        };
        {
            let state = loop {
                match server.state.try_lock() {
                    Ok(state) => break state,
                    Err(std::sync::TryLockError::WouldBlock) if Instant::now() < deadline => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(error) => panic!("flush must release global state: {error}"),
                }
            };
            assert!(
                state
                    .sessions
                    .get("live")
                    .unwrap()
                    .lock()
                    .write(b"active-pty\n".to_vec())
            );
            state
                .sessions
                .get("slow")
                .unwrap()
                .lock()
                .output(b"after-cut", false);
        }
        while !server.state.lock().unwrap().sessions["live"]
            .lock()
            .emulator
            .capture(0, false)
            .contains("active-pty")
        {
            assert!(
                Instant::now() < deadline,
                "the other PTY did not deliver output"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        drop(gate);
        flush.join().unwrap();
        let first = history::read_checkpoint(&dir).unwrap().unwrap();
        assert!(first.snapshot.snapshot_ansi.contains("before-cut"));
        assert!(!first.snapshot.snapshot_ansi.contains("after-cut"));
        server.flush_history("slow");
        let restored = history::restore(&dir).unwrap();
        assert!(
            restored
                .emulator
                .export_snapshot()
                .snapshot_ansi
                .contains("before-cut after-cut")
        );
        server.stop(false);
        while !server.tick(false, false) {
            assert!(Instant::now() < deadline, "PTY shutdown stalled");
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(history::restore(&dir).is_ok());
    }
}
