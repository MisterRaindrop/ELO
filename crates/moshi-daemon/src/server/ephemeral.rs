use crate::askpass::Askpass;
use crate::endpoint::PeerStream;
use crate::protocol::{
    self, ASKPASS_ENDPOINT_ENV, Error, Request, Result,
    ephemeral::{self, Create, Spawn},
    private_askpass_env,
};
#[cfg(windows)]
use crate::session::pty::PtyCommand;
use crate::session::pty::{Pty, Reader};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io;
use std::net::Shutdown;
#[cfg(unix)]
use std::process::Command as PtyCommand;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
    mpsc::{self, SyncSender},
};
use std::time::{Duration, Instant};

const MAX_TERMINALS: usize = 64;
const MAX_REQUESTS: usize = 65_536;
const KILL_GRACE: Duration = Duration::from_millis(300);
#[cfg(unix)]
const HANGUP: i32 = libc::SIGHUP;
#[cfg(windows)]
const HANGUP: i32 = crate::session::FORCE_KILL;

pub(super) fn handles(method: &str) -> bool {
    matches!(
        method,
        "ephemeral_create"
            | "ephemeral_write"
            | "ephemeral_resize"
            | "ephemeral_pause"
            | "ephemeral_resume"
            | "ephemeral_kill"
    )
}

#[derive(Default)]
pub(super) struct EphemeralHost {
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    terminals: HashMap<String, Terminal>,
    // Keep a compact outcome for every admitted request until daemon exit.
    // Evicting an outcome would let a late retry run the program again.
    requests: HashMap<(String, String), Option<Spawn>>,
    starting: usize,
    next_id: u64,
    stopping: bool,
}

struct Terminal {
    owner: u64,
    pty: Pty,
    askpass: Option<Askpass>,
    paused: Arc<AtomicBool>,
    killing: Option<Instant>,
    forced: bool,
    exited: bool,
}

pub(super) struct StartOutput {
    start: SyncSender<Reader>,
    reader: Reader,
}

impl StartOutput {
    // Called after the create response so that even a short-lived child cannot
    // publish data or exit before its id is known to the client.
    pub(super) fn send(self) {
        let _ = self.start.send(self.reader);
    }
}

impl EphemeralHost {
    pub(super) fn create(
        self: &Arc<Self>,
        client: &str,
        generation: u64,
        leased: &AtomicBool,
        may_start: bool,
        payload: &Value,
        writer: &Arc<Mutex<PeerStream>>,
    ) -> Result<(Value, Option<StartOutput>)> {
        let spec = Create::parse(payload)?;
        if client.is_empty() || client.len() > 128 {
            return Err(Error::coded("Invalid ephemeral PTY client id", "EINVAL"));
        }
        let key = (client.to_owned(), spec.request_id.clone());
        let mut state = self.state.lock().unwrap();
        if !leased.load(Ordering::Acquire) || state.stopping {
            return Err(unavailable());
        }
        if let Some(previous) = state.requests.get(&key) {
            let previous = previous.as_ref().ok_or_else(|| {
                Error::coded(
                    "Ephemeral create is still in progress; retry the same request_id",
                    "EINPROGRESS",
                )
            })?;
            let mut reply = serde_json::to_value(previous).unwrap();
            if let Spawn::Spawned { id, .. } = previous {
                reply["active"] = json!(state.terminals.get(id).is_some_and(|pty| {
                    pty.owner == generation && pty.killing.is_none() && !pty.exited
                }));
            }
            return Ok((reply, None));
        }
        if !may_start {
            return Err(Error::coded("Daemon is retiring; reconnect", "ERETIRING"));
        }
        // Exit notifications can still be in flight after a PTY releases its slot.
        let running = state.terminals.values().filter(|pty| !pty.exited).count();
        if running + state.starting >= MAX_TERMINALS {
            return Err(Error::coded("Too many ephemeral PTYs", "EBUSY"));
        }
        if state.requests.len() >= MAX_REQUESTS {
            return Err(Error::coded("Ephemeral request ledger is full", "ENOSPC"));
        }
        state.next_id += 1;
        let id = format!("ephemeral-{}", state.next_id);
        state.starting += 1;
        state.requests.insert(key.clone(), None);
        drop(state);

        let launched = self.launch(spec, &id, generation, writer);
        let mut state = self.state.lock().unwrap();
        state.starting -= 1;
        let (spawn, start, active) = match launched {
            Ok((mut terminal, start)) => {
                let active = leased.load(Ordering::Acquire) && !state.stopping;
                if !active {
                    terminal.terminate();
                }
                let spawn = Spawn::Spawned {
                    id: id.clone(),
                    pid: terminal.pty.pid,
                };
                state.terminals.insert(id, terminal);
                (spawn, Some(start), active)
            }
            Err(spawn) => (spawn, None, false),
        };
        let mut reply = serde_json::to_value(&spawn).unwrap();
        if start.is_some() {
            reply["active"] = json!(active);
        }
        state.requests.insert(key, Some(spawn));
        Ok((reply, start))
    }

    fn launch(
        self: &Arc<Self>,
        spec: Create,
        id: &str,
        owner: u64,
        writer: &Arc<Mutex<PeerStream>>,
    ) -> std::result::Result<(Terminal, StartOutput), Spawn> {
        let mut command = PtyCommand::new(&spec.executable);
        command.args(&spec.args).current_dir(&spec.cwd).env_clear();
        command.envs(std::env::vars_os().filter(|(key, _)| child_env(&key.to_string_lossy())));
        command.env("TERM", "xterm-256color");
        if let Some(env) = spec.env {
            command.envs(env.into_iter().filter(|(key, _)| child_env(key)));
        }
        let askpass = spec
            .askpass_secret
            .map(Askpass::start)
            .transpose()
            .map_err(|error| {
                Spawn::failed("Could not prepare the private askpass endpoint", error)
            })?;
        if let Some(askpass) = &askpass {
            command.env(ASKPASS_ENDPOINT_ENV, &askpass.endpoint);
            #[cfg(unix)]
            command
                .env("SSH_ASKPASS", &askpass.helper)
                .env("SSH_ASKPASS_REQUIRE", "force")
                .env("DISPLAY", "moshi-hub:0");
        }

        let paused = Arc::new(AtomicBool::new(false));
        let read_pause = Arc::clone(&paused);
        let (start, ready) = mpsc::sync_channel(1);
        let host = Arc::clone(self);
        let worker_id = id.to_owned();
        let writer = Arc::clone(writer);
        // Start all fallible workers before attempting to exec the executable.
        std::thread::Builder::new()
            .name("ephemeral-pty-output".into())
            .spawn(move || {
                if let Ok(reader) = ready.recv() {
                    host.deliver(&worker_id, reader, &read_pause, &writer);
                }
            })
            .map_err(|error| Spawn::failed("Could not prepare the PTY output worker", error))?;
        let (pty, reader) = Pty::spawn_direct(command, spec.cols, spec.rows)
            .map_err(|error| Spawn::failed("Could not start the PTY executable", error))?;
        let terminal = Terminal {
            owner,
            pty,
            askpass,
            paused,
            killing: None,
            forced: false,
            exited: false,
        };
        Ok((terminal, StartOutput { start, reader }))
    }

    fn deliver(&self, id: &str, reader: Reader, paused: &AtomicBool, writer: &Mutex<PeerStream>) {
        let mut connected = true;
        let (code, signal) = reader.run_ephemeral(
            || !paused.load(Ordering::Acquire),
            |bytes| {
                if connected
                    && send_event(
                        writer,
                        &json!({
                            "type": "event", "event": "ephemeral_data", "sessionId": id,
                            "encoding": "base64", "data": STANDARD.encode(bytes)
                        }),
                    )
                    .is_err()
                {
                    connected = false;
                    // A broken control stream cannot consume further output.
                    let mut state = self.state.lock().unwrap();
                    if let Some(terminal) = state.terminals.get_mut(id) {
                        terminal.terminate();
                    }
                }
            },
        );
        if let Some(terminal) = self.state.lock().unwrap().terminals.get_mut(id) {
            terminal.exited = true;
            terminal.askpass.take();
        }
        if connected {
            let _ = send_event(
                writer,
                &json!({
                    "type": "event", "event": "ephemeral_exit", "sessionId": id,
                    "code": code, "signal": signal
                }),
            );
        }
        self.state.lock().unwrap().terminals.remove(id);
    }

    pub(super) fn request(
        &self,
        owner: u64,
        leased: &AtomicBool,
        request: &Request,
    ) -> Result<Value> {
        let payload = request.payload.as_ref().unwrap_or(&Value::Null);
        let id = protocol::text(&payload["id"], "id")?;
        let mut state = self.state.lock().unwrap();
        if !leased.load(Ordering::Acquire) || state.stopping {
            return Err(unavailable());
        }
        let terminal = state
            .terminals
            .get_mut(id)
            .filter(|pty| pty.owner == owner)
            .ok_or_else(|| Error::coded("No owned ephemeral PTY", "ENOTERMINAL"))?;
        if request.method == "ephemeral_kill" {
            terminal.terminate();
            return Ok(json!({"killed": true}));
        }
        if terminal.killing.is_some() || terminal.exited {
            return Err(Error::coded("Ephemeral PTY is closing", "EPTYCLOSED"));
        }
        match request.method.as_str() {
            "ephemeral_write" => {
                let bytes = ephemeral::input(payload)?;
                let len = bytes.len();
                if !terminal.pty.write(bytes) {
                    return Err(Error::coded(
                        "Ephemeral PTY could not queue input",
                        "EPTYINPUT",
                    ));
                }
                Ok(json!({"accepted": len}))
            }
            "ephemeral_resize" => {
                let size = ephemeral::resize(payload)?;
                terminal.pty.resize(size.cols, size.rows)?;
                Ok(json!({"resized": true}))
            }
            "ephemeral_pause" | "ephemeral_resume" => {
                let paused = request.method == "ephemeral_pause";
                terminal.paused.store(paused, Ordering::Release);
                Ok(json!({"paused": paused}))
            }
            _ => unreachable!(),
        }
    }

    pub(super) fn revoke(&self, owner: u64, leased: &AtomicBool) -> bool {
        leased.store(false, Ordering::Release);
        let mut draining = false;
        for terminal in self.state.lock().unwrap().terminals.values_mut() {
            if terminal.owner == owner {
                terminal.terminate();
                draining = true;
            }
        }
        draining
    }

    pub(super) fn stop(&self) {
        let mut state = self.state.lock().unwrap();
        state.stopping = true;
        for terminal in state.terminals.values_mut() {
            terminal.terminate();
        }
    }

    pub(super) fn tick(&self, now: Instant) -> bool {
        let mut state = self.state.lock().unwrap();
        for terminal in state.terminals.values_mut() {
            if !terminal.forced && terminal.killing.is_some_and(|deadline| now >= deadline) {
                terminal.pty.signal_ephemeral(crate::session::FORCE_KILL);
                terminal.forced = true;
            }
        }
        state.terminals.is_empty() && state.starting == 0
    }
}

impl Terminal {
    fn terminate(&mut self) {
        if self.killing.is_none() {
            self.askpass.take();
            self.paused.store(false, Ordering::Release);
            self.pty.signal_ephemeral(HANGUP);
            self.killing = Some(Instant::now() + KILL_GRACE);
        }
    }
}

fn send_event(writer: &Mutex<PeerStream>, frame: &Value) -> io::Result<()> {
    let mut writer = writer.lock().unwrap();
    let result = protocol::send(&mut *writer, frame);
    if result.is_err() {
        let _ = writer.shutdown(Shutdown::Both);
    }
    result
}

fn unavailable() -> Error {
    Error::coded("Ephemeral owner connection is closing", "EPTYCLOSED")
}

fn child_env(name: &str) -> bool {
    !private_askpass_env(name)
        && ![
            "MOSHI_PANE",
            "MOSHI_DAEMON",
            "MOSHI_DAEMON_TOKEN_FILE",
            "MOSHI_NODE",
            "MOSHI_PANE_TOOL",
        ]
        .iter()
        .any(|key| name.eq_ignore_ascii_case(key))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::endpoint::Paths;
    use crate::server::{Config, Server, init_history};
    use std::collections::BTreeMap;
    use std::io::{BufReader, Read};
    use std::os::unix::net::UnixStream;

    #[test]
    fn ephemeral_control_lease_drains_after_half_close() {
        let root = tempfile::tempdir().unwrap();
        let runtime = root.path().to_str().unwrap();
        let paths = Paths::new(runtime, "socketpair").unwrap();
        init_history(&paths).unwrap();
        let history = paths.history.clone();
        let server = Server::new(Config {
            home: root.path().into(),
            runtime_argument: runtime.into(),
            shell: None,
            terminal_env: BTreeMap::new(),
            paths,
            identity: protocol::Identity {
                pid: std::process::id(),
                started_at_ms: protocol::now_ms(),
                launch_nonce: "ephemeral-test".into(),
                daemon_version: "socketpair".into(),
                protocol_version: protocol::VERSION,
                capabilities: protocol::CAPABILITIES,
                engine: "rust",
            },
            token: "test-token".into(),
            restore: false,
            relay_only: false,
            adoption: Duration::from_secs(5),
            history_flush: Duration::from_secs(1),
            agent_check: Duration::from_secs(1),
        });
        let (daemon, peer) = UnixStream::pair().unwrap();
        peer.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        server.accept(daemon);
        let mut writer = &peer;
        let mut reader = BufReader::new(&peer);
        protocol::send(
            &mut writer,
            &json!({
                "type": "hello", "version": 1, "token": "test-token",
                "clientId": "socketpair-client", "role": "control"
            }),
        )
        .unwrap();
        assert_eq!(
            protocol::read_hello(&mut reader).unwrap().unwrap()["capabilities"],
            json!(["ephemeral.pty.v1"])
        );

        protocol::send(&mut writer, &json!({
            "type": "ephemeral_create", "id": "create", "payload": {
                "executable": "/bin/sh", "cwd": runtime, "cols": 80, "rows": 24,
                "request_id": "socketpair",
                "args": [
                    "-c", "trap 'printf :tail; exit 21' HUP; printf '%s' \"$1\"; while :; do sleep 1; done",
                    "literal", "$(false); 'quoted'"
                ]
            }
        })).unwrap();
        let reply = protocol::read_frame(&mut reader).unwrap().unwrap();
        assert_eq!(reply["id"], "create", "{reply}");
        assert_eq!(reply["payload"]["status"], "Spawned", "{reply}");
        let id = &reply["payload"]["id"];
        let mut before = Vec::new();
        while before.len() < b"$(false); 'quoted'".len() {
            let event = protocol::read_frame(&mut reader).unwrap().unwrap();
            assert_eq!(event["event"], "ephemeral_data");
            assert_eq!(event["sessionId"], *id);
            before.extend(STANDARD.decode(event["data"].as_str().unwrap()).unwrap());
        }
        assert_eq!(before, b"$(false); 'quoted'");

        protocol::send(
            &mut writer,
            &json!({
                "type": "ephemeral_pause", "id": "pause", "payload": {"id": id}
            }),
        )
        .unwrap();
        assert_eq!(
            protocol::read_frame(&mut reader).unwrap().unwrap()["payload"]["paused"],
            true
        );
        peer.shutdown(Shutdown::Write).unwrap();
        let mut tail = Vec::new();
        loop {
            let event = protocol::read_frame(&mut reader).unwrap().unwrap();
            assert_eq!(event["sessionId"], *id);
            if event["event"] == "ephemeral_exit" {
                assert_eq!(event["code"], 21);
                assert!(event["signal"].is_null());
                break;
            }
            tail.extend(STANDARD.decode(event["data"].as_str().unwrap()).unwrap());
        }
        assert!(tail.ends_with(b":tail"));
        assert_eq!(reader.read(&mut [0]).unwrap(), 0);
        assert_eq!(std::fs::read_dir(history).unwrap().count(), 0);
        server.close();
    }
}
