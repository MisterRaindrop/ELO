use super::{Server, State, screen::ShellObserver};
use crate::agent::resume;
use crate::emulation::{AlacrittyEmulator, MIN_COLUMNS};
use crate::endpoint::{
    Paths, PidFile,
    control::Control,
    files::{atomic, ensure_dir, random_hex, read_private},
};
use crate::history::{
    self,
    owner::{self, Claimant, Meta, RestoreClaim},
};
use crate::protocol::{
    Error, Lineage, Result, integer, named_id, private_askpass_env, string_map, text, timestamp,
};
#[cfg(windows)]
use crate::session::pty::PtyCommand;
use crate::session::{Launch, Session, process, pty::Reader};
use crate::transport::{Capacity, event};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io;
#[cfg(unix)]
use std::os::unix::fs::DirBuilderExt;
use std::path::Path;
#[cfg(unix)]
use std::process::Command as PtyCommand;
use std::sync::Arc;
use std::time::{Duration, Instant};

const DEFAULT_COLS: u16 = 80;
const DEFAULT_ROWS: u16 = 24;

struct PreparedInstall {
    session: Session,
    reader: Reader,
}

pub fn dimensions(cols: i64, rows: i64) -> (u16, u16) {
    (
        if cols < 1 {
            DEFAULT_COLS
        } else {
            cols.clamp(i64::from(MIN_COLUMNS), 1000) as u16
        },
        if rows < 1 {
            DEFAULT_ROWS
        } else {
            rows.min(500) as u16
        },
    )
}

fn optional_text<'a>(request: &'a Map<String, Value>, name: &str) -> Result<Option<&'a str>> {
    request.get(name).map(|value| text(value, name)).transpose()
}

impl Server {
    pub(super) fn create(
        self: &Arc<Self>,
        state: &mut State,
        request: &Map<String, Value>,
    ) -> Result<Value> {
        let (cols, rows) = dimensions(
            integer(request.get("cols").unwrap_or(&Value::Null), "cols")?,
            integer(request.get("rows").unwrap_or(&Value::Null), "rows")?,
        );
        let id = match optional_text(request, "id")? {
            Some(id) => id.to_owned(),
            None => format!("d{}", random_hex(5)?),
        };
        let name = optional_text(request, "name")?.unwrap_or(&id).to_owned();
        let cwd = optional_text(request, "cwd")?;
        let requested_command = optional_text(request, "command")?.map(str::to_owned);
        let extra: BTreeMap<String, String> = request
            .get("env")
            .map(|value| string_map(value, "env", false))
            .transpose()?
            .into_iter()
            .flatten()
            .map(|(key, val)| (key.clone(), val.as_str().unwrap().to_owned()))
            .collect();
        if !named_id(&id, true) {
            return Err(Error::new(format!("Invalid terminal id {}", json!(id))));
        }
        if state.sessions.contains_key(&id) {
            return Err(Error::coded(
                format!("Terminal {id} already exists"),
                "EEXIST",
            ));
        }
        let dir = owner::session_dir(&self.config.paths.history, &id)?;
        let cwd = process::valid_cwd(cwd, &self.config.home);
        let lineage = Lineage {
            lineage_id: new_lineage()?,
            generation: 0,
        };
        let meta = Meta {
            cwd: cwd.to_string_lossy().into_owned(),
            cols,
            rows,
            started_at: timestamp(),
            ended_at: None,
            exit_code: None,
            name,
            command: requested_command,
            owner_pid: self.claimant.pid,
            owner_nonce: self.claimant.nonce.clone(),
            owner_started_at_ms: Some(self.claimant.started_at_ms),
            terminal_identity: Some(lineage.clone()),
        };
        let command = self.shell(&id, &cwd, meta.command.as_deref(), &extra);
        let emulator = AlacrittyEmulator::new(cols, rows)?;
        #[cfg(unix)]
        let created = fs::DirBuilder::new().mode(0o700).create(&dir);
        #[cfg(windows)]
        let created = crate::endpoint::files::create_private_dir(&dir);
        if let Err(error) = created {
            if error.kind() == io::ErrorKind::AlreadyExists {
                return Err(Error::coded(
                    format!("Terminal {id} already exists"),
                    "EEXIST",
                ));
            }
            return Err(error.into());
        }
        let launch = Launch {
            id: id.clone(),
            meta,
            dir: dir.clone(),
            identity: lineage,
            claim: None,
            emulator,
            command,
            record: None,
        };
        match self.install(state, launch, None) {
            Ok(info) => Ok(info),
            Err(error) => {
                let _ = fs::remove_dir_all(dir);
                Err(error.into())
            }
        }
    }

    fn install(
        self: &Arc<Self>,
        state: &mut State,
        launch: Launch,
        dead_agent_claim: Option<&Claimant>,
    ) -> io::Result<Value> {
        let prepared = self.prepare_install(launch, dead_agent_claim)?;
        self.publish_install(state, prepared)
    }

    fn prepare_install(
        self: &Arc<Self>,
        launch: Launch,
        dead_agent_claim: Option<&Claimant>,
    ) -> io::Result<PreparedInstall> {
        let (mut session, reader) = Session::spawn(launch)?;
        // Resume records and claim files are deliberately read and written before the caller
        // acquires Server.state. Recovery admission rechecks the claim before publication.
        if session.restored {
            session.begin_resume(&self.config.home, dead_agent_claim, &self.claimant);
        }
        Ok(PreparedInstall { session, reader })
    }

    fn publish_install(
        self: &Arc<Self>,
        state: &mut State,
        prepared: PreparedInstall,
    ) -> io::Result<Value> {
        let PreparedInstall { session, reader } = prepared;
        let id = session.id.clone();
        let lineage = session.identity.clone();
        let server = Arc::clone(self);
        let reader_id = id.clone();
        let reader_lineage = lineage.clone();
        // Insert under the same state lock as PTY startup. The reader cannot
        // deliver bytes or an exit to an unpublished Session.
        std::thread::Builder::new()
            .name(format!("pty-read-{}", session.pty.pid))
            .spawn(move || {
                server.run_pty(reader_id, reader_lineage, reader);
            })?;
        let info = state.info(&session);
        state.sessions.insert(id.clone(), session);
        let mut frame = event(&id, "created");
        frame["info"] = info.clone();
        state.broadcast(&id, &frame, false);
        Ok(info)
    }

    fn shell(
        &self,
        id: &str,
        cwd: &Path,
        command: Option<&str>,
        extra: &BTreeMap<String, String>,
    ) -> PtyCommand {
        #[cfg(unix)]
        let mut process = {
            let shell = self
                .config
                .shell
                .clone()
                .or_else(|| {
                    std::env::var("SHELL")
                        .ok()
                        .filter(|shell| Path::new(shell).exists())
                })
                .unwrap_or_else(|| "/bin/sh".into());
            let mut process = PtyCommand::new(shell);
            process.arg("-l");
            if let Some(command) = command.filter(|command| !command.is_empty()) {
                process.args(["-c", command]);
            }
            process
        };
        #[cfg(windows)]
        let mut process = crate::session::shell_command(self.config.shell.as_deref(), command);
        process.env_clear().current_dir(cwd);
        for (key, value) in std::env::vars_os() {
            let name = key.to_string_lossy();
            if private_askpass_env(&name) {
                continue;
            }
            #[cfg(windows)]
            if ![
                "SystemRoot",
                "windir",
                "ComSpec",
                "PATHEXT",
                "USERPROFILE",
                "APPDATA",
                "LOCALAPPDATA",
                "TEMP",
                "TMP",
                "ProgramData",
                "HOMEDRIVE",
                "HOMEPATH",
                "SYSTEMDRIVE",
                "PATH",
                "OS",
                "NUMBER_OF_PROCESSORS",
                "PROCESSOR_ARCHITECTURE",
                "PROCESSOR_ARCHITEW6432",
                "PROCESSOR_IDENTIFIER",
                "PROCESSOR_LEVEL",
                "PROCESSOR_REVISION",
                "ProgramFiles",
                "ProgramFiles(x86)",
                "ProgramW6432",
                "CommonProgramFiles",
                "CommonProgramFiles(x86)",
                "CommonProgramW6432",
                "PUBLIC",
                "USERNAME",
                "USERDOMAIN",
                "COMPUTERNAME",
                "PSModulePath",
                "LANG",
                "LC_ALL",
                "LC_CTYPE",
            ]
            .iter()
            .any(|allowed| name.eq_ignore_ascii_case(allowed))
            {
                continue;
            }
            #[cfg(unix)]
            if [
                "ELECTRON_",
                "MOSHI_DAEMON_",
                "CLAUDE_CODE_",
                "CODEX_",
                "ANTIGRAVITY_",
                "MOSHI_AGENT_ENV_",
            ]
            .iter()
            .any(|p| name.starts_with(p))
                || [
                    "TMUX",
                    "TMUX_PANE",
                    "MOSHI_PANE",
                    "MOSHI_DAEMON",
                    "MOSHI_NODE",
                    "MOSHI_PANE_TOOL",
                    "NO_COLOR",
                    "CLICOLOR",
                    "AI_AGENT",
                    "CLAUDECODE",
                    "CLAUDE_PID",
                    "CLAUDE_EFFORT",
                ]
                .contains(&name.as_ref())
            {
                continue;
            }
            process.env(key, value);
        }
        process
            .env("TERM", "xterm-256color")
            .env("COLORTERM", "truecolor");
        if ["LANG", "LC_ALL", "LC_CTYPE"]
            .iter()
            .all(|key| std::env::var_os(key).is_none_or(|value| value.is_empty()))
        {
            process.env("LANG", "en_US.UTF-8");
        }
        process
            .envs(extra.iter().filter(|(key, _)| !private_askpass_env(key)))
            .env("MOSHI_PANE", id)
            .envs(&self.config.terminal_env);
        process
    }

    pub fn restore(self: &Arc<Self>) -> Vec<String> {
        if !self.config.restore {
            return Vec::new();
        }
        let _restore = self.recovery.lock().unwrap();
        if !self.state.lock().unwrap().accepting() {
            return Vec::new();
        }
        let runtime = &self.config.paths.runtime;
        let Ok(dirs) = fs::read_dir(&self.config.paths.history) else {
            return Vec::new();
        };
        let mut candidates: Vec<_> = dirs
            .filter_map(|entry| {
                let entry = entry.ok()?;
                if !entry.file_type().ok()?.is_dir() {
                    return None;
                }
                let dir = entry.path();
                let id = owner::entry_id(&dir)?;
                if !named_id(&id, true) || self.state.lock().unwrap().sessions.contains_key(&id) {
                    return None;
                }
                let meta = Meta::read(&dir).ok()?;
                // Death proof precedes the tombstone check and every claim attempt.
                (meta.ended_at.is_none() && meta.dead(runtime) && !owner::tombstoned(&dir))
                    .then_some((id, dir, meta))
            })
            .collect();
        if candidates.is_empty() {
            return Vec::new();
        }
        let Some(elsewhere) = self.census() else {
            return Vec::new();
        };
        candidates.sort_by(|a, b| a.2.started_at.cmp(&b.2.started_at));
        let mut restored = Vec::new();
        for (id, dir, old) in candidates {
            if elsewhere.contains(&id) {
                continue;
            }
            let Ok(Some(claim)) = RestoreClaim::acquire(&dir, &self.claimant, runtime) else {
                continue;
            };
            let Ok(mut meta) = Meta::read(&dir) else {
                continue;
            };
            if meta.ended_at.is_some()
                || (meta.owner_pid, &meta.owner_nonce) != (old.owner_pid, &old.owner_nonce)
                || !meta.dead(runtime)
                || !claim.holds()
            {
                continue;
            }
            let emulator = match history::restore(&dir) {
                Ok(replay) => replay.emulator,
                Err(_) => {
                    let Ok(mut empty) = AlacrittyEmulator::new(meta.cols, meta.rows) else {
                        continue;
                    };
                    empty.set_cwd(meta.cwd.clone());
                    empty
                }
            };
            let snapshot = emulator.wire_snapshot(0);
            let cwd = process::valid_cwd(
                snapshot.cwd.as_deref().or(Some(&meta.cwd)),
                &self.config.home,
            );
            let lineage_id = meta
                .terminal_identity
                .as_ref()
                .map(|old| old.lineage_id.clone())
                .or_else(|| new_lineage().ok());
            let Some(lineage_id) = lineage_id else {
                continue;
            };
            let identity = Lineage {
                lineage_id,
                generation: claim.generation,
            };
            meta.owner_pid = self.claimant.pid;
            meta.owner_nonce.clone_from(&self.claimant.nonce);
            meta.owner_started_at_ms = Some(self.claimant.started_at_ms);
            meta.terminal_identity = Some(identity.clone());
            meta.cols = snapshot.cols;
            meta.rows = snapshot.rows;
            meta.cwd = cwd.to_string_lossy().into_owned();
            let record = resume::Record::read(&self.config.home, &id);
            let dead_agent_claim = record
                .as_ref()
                .and_then(|record| record.dead_foreign_claim(&self.claimant, runtime));
            let env = record
                .as_ref()
                .map(resume::Record::environment)
                .unwrap_or_default();
            let command = self.shell(&id, &cwd, meta.command.as_deref(), &env);
            let launch = Launch {
                id: id.clone(),
                meta,
                dir,
                identity,
                claim: Some(claim),
                emulator,
                command,
                record,
            };
            // PTY startup, claim validation, and resume-record I/O happen before
            // touching the global state mutex. The generation is checked again
            // immediately before publication.
            let mut prepared = match self.prepare_install(launch, dead_agent_claim.as_ref()) {
                Ok(prepared) => prepared,
                Err(error) => {
                    eprintln!("prepare restore terminal {id}: {error}");
                    continue;
                }
            };
            if prepared
                .session
                .claim
                .as_ref()
                .is_some_and(|claim| !claim.holds())
            {
                prepared.session.kill();
                continue;
            }
            let mut state = self.state.lock().unwrap();
            if !state.accepting() || state.sessions.contains_key(&id) {
                prepared.session.kill();
                continue;
            }
            match self.publish_install(&mut state, prepared) {
                Ok(_) => {
                    drop(state);
                    self.flush_history(&id);
                    restored.push(id);
                }
                Err(error) => eprintln!("restore terminal {id}: {error}"),
            }
        }
        restored
    }

    fn census(&self) -> Option<HashSet<String>> {
        let mut ids = HashSet::new();
        let our = &self.config.paths;
        for entry in fs::read_dir(&our.runtime).ok()? {
            let entry = entry.ok()?;
            let name = entry.file_name();
            let Some(name) = name
                .to_str()
                .filter(|name| name.starts_with("moshi-"))
                .and_then(|name| name.strip_suffix(".pid"))
            else {
                continue;
            };
            if entry.path() == our.pid {
                continue;
            }
            let record: PidFile = match read_private(&entry.path(), 4096)
                .ok()
                .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            {
                Some(record) => record,
                None => continue, // The Node census likewise ignores invalid PID records.
            };
            if owner::owner_dead(
                record.pid,
                &record.launch_nonce,
                Some(record.started_at_ms),
                &our.runtime,
            ) {
                continue;
            }
            let socket = Paths::socket_for_name(&self.config.runtime_argument, name).ok()?;
            let token = our.runtime.join(format!("{name}.token"));
            let mut client = Control::connect(
                &socket,
                &token,
                Instant::now() + Duration::from_secs(2),
                Some(&record),
            )
            .ok()?;
            let list = client.request("list", Value::Null).ok()?;
            for item in list.as_array()? {
                ids.insert(item["id"].as_str()?.to_owned());
            }
        }
        Some(ids)
    }

    fn run_pty(&self, id: String, lineage: Lineage, reader: Reader) {
        let mut shell = alacritty_terminal::vte::Parser::<1024>::new();
        let (code, signal) = reader.run(|mut data| {
            let mut state = self.state.lock().unwrap();
            // The state lock keeps subscriptions stable across all OSC boundaries
            // in this read. An empty collection doesn't allocate a backing buffer.
            let streams: Vec<_> = state
                .clients
                .values()
                .filter_map(|client| {
                    if client.attached.get(&id) != Some(&true) {
                        return None;
                    }
                    client.stream.as_ref().map(|(_, stream)| Arc::clone(stream))
                })
                .collect();
            let suppress_transient = !streams.iter().any(|stream| stream.authority);
            while !data.is_empty() {
                let mut observer = ShellObserver {
                    suppress_transient,
                    ..Default::default()
                };
                let count = shell.advance_until_terminated(&mut observer, data);
                let (part, rest) = data.split_at(count);
                data = rest;
                self.terminal_output(&mut state, &id, &lineage, part, observer, &streams);
            }
            drop(state);
            // Let the PTY apply backpressure independently of control RPCs.
            loop {
                let mut active = 0;
                let mut saturated = 0;
                let mut waiter = None;
                for stream in &streams {
                    match stream.capacity(&id) {
                        Capacity::Saturated => {
                            active += 1;
                            saturated += 1;
                            waiter.get_or_insert_with(|| Arc::clone(stream));
                        }
                        Capacity::Ready => active += 1,
                        Capacity::Gapped | Capacity::Closed => {}
                    }
                }
                // A slow subscriber is removed from the live set by dataGap. Only
                // throttle the PTY while every remaining subscriber is saturated.
                if active == 0 || active != saturated {
                    break;
                }
                {
                    let state = self.state.lock().unwrap();
                    if state.stopping.is_some()
                        || state.sessions.get(&id).is_none_or(|s| s.killing.is_some())
                    {
                        break;
                    }
                }
                if let Some(stream) = waiter {
                    let _ = stream.wait_for_capacity(&id);
                } else {
                    break;
                }
            }
        });
        let writer = {
            let state = self.state.lock().unwrap();
            let Some(session) = state.sessions.get(&id).filter(|s| s.identity == lineage) else {
                return;
            };
            Arc::clone(&session.journal)
        };
        // Fence directory removal against a concurrent rotation. Keep the
        // session visible until the final shutdown batch is durable.
        let mut journal = writer.lock().unwrap();
        let mut state = self.state.lock().unwrap();
        let keep = state.stopping.is_some_and(|(kill, _)| !kill);
        if keep {
            drop(state);
            if let Err(error) = self.write_history(&id, &writer, &mut journal) {
                eprintln!("final flush terminal {id}: {error}");
            }
            state = self.state.lock().unwrap();
        } else {
            let mut exit = event(&id, "exit");
            exit["exitCode"] = json!(code);
            exit["signal"] = json!(signal);
            state.broadcast(&id, &exit, true);
            state.broadcast(&id, &event(&id, "closed"), false);
        }
        state.screens.remove(&id);
        state.screen_history.retain(|page| page.session != id);
        state.attached_counts.remove(&id);
        let mut session = state.sessions.remove(&id).unwrap();
        for client in state.clients.values_mut() {
            client.attached.remove(&id);
        }
        if (!keep || session.meta.ended_at.is_some())
            && end_history(&mut session, Some(code)).is_ok()
        {
            resume::cleanup(&self.config.home, &id);
            if let Err(error) = fs::remove_dir_all(&session.dir) {
                eprintln!("remove ended terminal {id}: {error}");
            }
        }
    }

    fn terminal_output(
        &self,
        state: &mut State,
        id: &str,
        lineage: &Lineage,
        data: &[u8],
        observer: ShellObserver,
        streams: &[Arc<crate::transport::Stream>],
    ) {
        let stopping = state.stopping;
        let Some(session) = state
            .sessions
            .get_mut(id)
            .filter(|s| s.identity == *lineage)
        else {
            return;
        };
        let history_before = session.emulator.history_start();
        let (data, events, status_changed, roster_changed) =
            session.output(data, !streams.is_empty());
        let history_start = session.emulator.history_start();
        if history_before != history_start
            && let Some(screen) = state.screens.get_mut(id)
        {
            screen.trim_history(history_start);
        }
        let roster_changed = roster_changed
            | (stopping.is_none()
                && session.check_agent(
                    &self.config.home,
                    events
                        .shell_marks
                        .iter()
                        .any(|mark| matches!(mark, 'A' | 'D')),
                ));
        if stopping.is_some_and(|(kill, _)| !kill) {
            return;
        }
        if status_changed {
            let mut frame = event(id, "programStatus");
            if let Some(status) = session.program.snapshot.clone() {
                frame["programStatus"] = status;
            }
            state.broadcast(id, &frame, false);
        }
        if roster_changed {
            state.broadcast_roster(id);
        }
        if !streams.is_empty() && !data.is_empty() {
            let seq = state.next_seq(id);
            let data: Arc<str> = Arc::from(data);
            let units = data.encode_utf16().count();
            for stream in streams {
                stream.data_shared(id, seq, &data, units);
            }
        }
        if let Some(shell) = observer
            .action
            .and_then(|action| state.shell_action(id, action, !observer.suppress_transient))
        {
            let mut frame = event(id, "shell");
            frame["shell"] = shell;
            let seq = state.next_seq(id);
            for stream in streams.iter().filter(|stream| stream.authority) {
                stream.control(id, seq, &frame);
            }
        }
    }
}

pub fn end_history(session: &mut Session, code: Option<i32>) -> io::Result<()> {
    if session.meta.ended_at.is_some() {
        return Ok(());
    }
    if session.claim.as_ref().is_some_and(|claim| !claim.holds()) {
        return Err(io::Error::other(
            "terminal restore generation changed before history close",
        ));
    }
    let mut ended = session.meta.clone();
    ended.ended_at = Some(timestamp());
    ended.exit_code = code;
    // Node checks endedAt. Rust also keeps a tombstone until directory removal
    // completes, so interrupted cleanup cannot turn a confirmed exit into an orphan.
    ended.write(&session.dir)?;
    session.meta = ended;
    atomic(&session.dir.join("tombstone"), b"ended\n")
}

pub fn init_history(paths: &Paths) -> io::Result<()> {
    ensure_dir(&paths.history, false, 0o022)
}

fn new_lineage() -> io::Result<String> {
    let mut hex = random_hex(16)?.into_bytes();
    hex[12] = b'4';
    let variant = (hex[16] as char).to_digit(16).unwrap() as usize;
    hex[16] = b"89ab"[variant & 3];
    let hex = std::str::from_utf8(&hex).unwrap();
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    ))
}
