use super::{
    Server, State,
    runtime::{Delta, Runtime, Terminal},
    screen::ShellObserver,
};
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
use std::sync::{Arc, atomic::Ordering};
use std::time::{Duration, Instant};

// A terminal can finish after rename but before Main receives the reply.
// Retain only a bounded screen cut, never the PTY, journal or subscribers.
const EXIT_TTL: Duration = Duration::from_secs(30);
pub(super) struct FinalExit {
    pub identity: crate::protocol::TerminalIdentity,
    pub info: Value,
    pub snapshot: Value,
    pub event: Value,
    pub seq: u64,
    at: Instant,
    bytes: usize,
}

impl FinalExit {
    pub fn fresh(&self) -> bool {
        self.at.elapsed() < EXIT_TTL
    }
}

impl State {
    pub(super) fn final_exit(&self, id: &str, payload: &Value) -> Option<Arc<FinalExit>> {
        // A reused id has its own stream lane. Never inject an old barrier
        // or Exit into that lane, even if its previous cut is still cached.
        if self.restoring.contains_key(id)
            || self
                .sessions
                .get(id)
                .is_some_and(|t| t.verify(id, payload).is_err())
        {
            return None;
        }
        self.recent_exits
            .iter()
            .find(|e| e.fresh() && e.identity.id == id && e.identity.matches(payload))
            .cloned()
    }

    fn remember_exit(&mut self, exit: FinalExit) {
        let mut bytes = exit.bytes + self.recent_exits.iter().map(|e| e.bytes).sum::<usize>();
        while self.recent_exits.len() >= 128 || bytes > 32 * 1024 * 1024 {
            let Some(old) = self.recent_exits.pop_front() else {
                break;
            };
            bytes -= old.bytes;
        }
        self.recent_exits.push_back(Arc::new(exit));
    }
}

const DEFAULT_COLS: u16 = 80;
const DEFAULT_ROWS: u16 = 24;

pub(super) struct Pending {
    pub id: String,
    pub created_at: u64,
    meta: Meta,
    pub identity: Lineage,
    resume: Option<Value>,
    claim: RestoreClaim,
    published: std::sync::OnceLock<std::sync::Weak<Terminal>>,
    pub viewport: Option<history::Viewport>,
}

impl Pending {
    pub fn info(&self) -> Value {
        let view = self.viewport.as_ref().map(|v| &v.snapshot);
        // v1 pane adapters keep daemon but discard the top-level restoring flag.
        // Keep the supervisor waiting for the original conversation. A pending
        // status is never evidence that a new agent has actually resumed.
        let mut daemon = json!(self.identity);
        if let Some(resume) = &self.resume {
            daemon["resume"] = resume.clone();
        }
        json!({
            "id": self.id, "name": self.meta.name, "daemon": daemon,
            "createdAtMs": self.created_at, "lastActivityAtMs": self.created_at,
            "coldRestored": true, "restoring": true, "pid": 0, "attachedClients": 0,
            "cols": view.map_or(self.meta.cols, |v| v.cols),
            "rows": view.map_or(self.meta.rows, |v| v.rows),
            "oscCwd": view.and_then(|v| v.cwd.as_ref()).unwrap_or(&self.meta.cwd),
            "title": view.and_then(|v| v.last_title.as_ref()),
            "alternateScreen": view.is_some_and(|v| v.modes.alternate_screen),
            "mouseTracking": view.is_some_and(|v| v.modes.mouse_tracking),
            "options": {}
        })
    }

    // Called by the sole owner of replay, after dropping any unpublished PTY.
    // Keep the registry reservation until all of this I/O has finished.
    fn end(&self, home: &Path) -> io::Result<()> {
        if !self.claim.holds() {
            return Err(io::Error::other(
                "terminal restore claim lost during shutdown",
            ));
        }
        let mut ended = self.meta.clone();
        ended.ended_at = Some(timestamp());
        ended.write(&self.claim.dir)?;
        atomic(&self.claim.dir.join("tombstone"), b"ended\n")?;
        resume::cleanup(home, &self.id);
        fs::remove_dir_all(&self.claim.dir)
    }
}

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
        if state.sessions.contains_key(&id) || state.restoring.contains_key(&id) {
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
        let server = Arc::clone(self);
        let terminal = Arc::new(Terminal::new(session));
        let reader_terminal = terminal.clone();
        let reader_id = id.clone();
        // This handle is still private. Fence the first read behind publication.
        let mut session = terminal.lock();
        std::thread::Builder::new()
            .name(format!("pty-read-{}", session.pty.pid))
            .spawn(move || server.run_pty(reader_id, reader_terminal, reader))?;
        let info = state.info(&session);
        state.sessions.insert(id.clone(), terminal.clone());
        let mut frame = event(&id, "created");
        frame["info"] = info.clone();
        session.broadcast(self, &frame);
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
                    "MOSHI_LAUNCH_ID",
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

    // Claims and small read-only previews are visible to list/census before READY.
    // PTY spawn, agent recovery, ANSI replay and history writes run independently.
    pub fn restore_startup(self: &Arc<Self>) -> io::Result<()> {
        // The RPC path already holds this guard. Startup must also exclude
        // an export between orphan discovery, claiming and registration.
        #[cfg(unix)]
        let _transition = self.handover.read().unwrap();
        let pending = self.discover();
        let count = pending.len().min(2);
        self.state.lock().unwrap().restore_order.extend(pending);
        for i in 0..count {
            let server = self.clone();
            let worker = std::thread::Builder::new()
                .name("daemon-restore".into())
                .spawn(move || {
                    loop {
                        let pending = server.state.lock().unwrap().restore_order.pop_front();
                        let Some(pending) = pending else { break };
                        server.finish_restore(&pending);
                    }
                });
            if i == 0 {
                worker?;
            }
        }
        Ok(())
    }

    // The explicit RPC returns only sessions it actually recovered.
    pub fn restore(self: &Arc<Self>) -> Vec<String> {
        self.discover()
            .into_iter()
            .filter(|p| self.finish_restore(p))
            .map(|p| p.id.clone())
            .collect()
    }

    fn discover(&self) -> Vec<Arc<Pending>> {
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
        let Ok(recovery) = owner::Recovery::load(runtime, Some(&self.config.paths.history)) else {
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
                {
                    let state = self.state.lock().unwrap();
                    if !named_id(&id, true)
                        || state.sessions.contains_key(&id)
                        || state.restoring.contains_key(&id)
                    {
                        return None;
                    }
                }
                let meta = recovery.meta(&dir).ok()?;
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
            if !self.state.lock().unwrap().accepting() {
                break;
            }
            if elsewhere.contains(&id) {
                continue;
            }
            let Ok(Some(claim)) = RestoreClaim::acquire_in(&dir, &self.claimant, &recovery) else {
                continue;
            };
            let Ok(meta) = recovery.meta(&dir) else {
                continue;
            };
            if meta.ended_at.is_some()
                || (meta.owner_pid, &meta.owner_nonce) != (old.owner_pid, &old.owner_nonce)
                || meta.terminal_identity != old.terminal_identity
                || meta.owner_started_at_ms != old.owner_started_at_ms
                || !meta.dead(runtime)
                || !claim.holds()
            {
                continue;
            }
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
            let pending = Arc::new(Pending {
                id: id.clone(),
                created_at: crate::protocol::now_ms(),
                meta,
                identity,
                claim,
                resume: resume::Record::read(&self.config.home, &id)
                    .and_then(|record| record.pending_status()),
                published: Default::default(),
                viewport: history::Viewport::read(&dir),
            });
            let mut state = self.state.lock().unwrap();
            if state.can_finish_restore() && !state.sessions.contains_key(&id) {
                state.restoring.insert(id, pending.clone());
                restored.push(pending);
            }
        }
        restored
    }

    fn finish_restore(self: &Arc<Self>, pending: &Pending) -> bool {
        let result = self.replay(pending);
        if result.is_err() {
            let mut state = self.state.lock().unwrap();
            if matches!(state.stopping, Some((true, _))) {
                drop(state);
                let cleanup = pending.end(&self.config.home);
                state = self.state.lock().unwrap();
                if let Err(error) = cleanup {
                    eprintln!("clean up restoring terminal {}: {error}", pending.id);
                    state.shutdown_failed = true;
                }
            }
            state.restoring.remove(&pending.id);
            self.main_thread.unpark();
        }
        self.recovered.notify_all();
        match result {
            Ok(terminal) => {
                self.schedule_history(&terminal, &mut terminal.lock());
                true
            }
            Err(error) => {
                eprintln!("restore terminal {}: {error}", pending.id);
                false
            }
        }
    }

    fn replay(self: &Arc<Self>, pending: &Pending) -> io::Result<Arc<Terminal>> {
        let id = pending.id.as_str();
        let mut meta = pending.meta.clone();
        let claim = pending.claim.clone();
        let identity = pending.identity.clone();
        let dir = claim.dir.clone();
        if !self.state.lock().unwrap().can_finish_restore() || !claim.holds() {
            return Err(io::Error::other("terminal recovery cancelled"));
        }
        let emulator = match history::restore(&dir) {
            Ok(replay) => replay.emulator,
            Err(_) => {
                let mut empty = AlacrittyEmulator::new(meta.cols, meta.rows)?;
                empty.set_cwd(meta.cwd.clone());
                empty
            }
        };
        let snapshot = emulator.wire_snapshot(0);
        let cwd = process::valid_cwd(
            snapshot.cwd.as_deref().or(Some(&meta.cwd)),
            &self.config.home,
        );
        if !self.state.lock().unwrap().can_finish_restore() || !claim.holds() {
            return Err(io::Error::other("terminal recovery cancelled"));
        }
        meta.owner_pid = self.claimant.pid;
        meta.owner_nonce.clone_from(&self.claimant.nonce);
        meta.owner_started_at_ms = Some(self.claimant.started_at_ms);
        meta.terminal_identity = Some(identity.clone());
        meta.cols = snapshot.cols;
        meta.rows = snapshot.rows;
        meta.cwd = cwd.to_string_lossy().into_owned();
        let record = resume::Record::read(&self.config.home, id);
        let dead_agent_claim = record.as_ref().and_then(|record| {
            record.dead_foreign_claim(&self.claimant, &self.config.paths.runtime)
        });
        let env = record
            .as_ref()
            .map(resume::Record::environment)
            .unwrap_or_default();
        let command = self.shell(id, &cwd, meta.command.as_deref(), &env);
        let launch = Launch {
            id: id.to_owned(),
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
        let mut prepared = self.prepare_install(launch, dead_agent_claim.as_ref())?;
        prepared.session.created_at = pending.created_at;
        if !prepared.session.owns_history() {
            prepared.session.kill();
            return Err(io::Error::other("terminal restore claim lost"));
        }
        let mut state = self.state.lock().unwrap();
        if !state.can_finish_restore() || state.sessions.contains_key(id) {
            prepared.session.kill();
            return Err(io::Error::other("terminal recovery cancelled"));
        }
        self.publish_install(&mut state, prepared)?;
        let _ = pending.published.set(Arc::downgrade(&state.sessions[id]));
        state.restoring.remove(id);
        Ok(state.sessions[id].clone())
    }

    // Only requests needing live state wait. Put their terminal ahead of idle
    // history and never hold the registry mutex across replay.
    pub(super) fn await_restore<'a>(
        &self,
        mut state: std::sync::MutexGuard<'a, State>,
        id: &str,
    ) -> Result<std::sync::MutexGuard<'a, State>> {
        let Some(expected) = state.restoring.get(id).cloned() else {
            return Ok(state);
        };
        if let Some(index) = state
            .restore_order
            .iter()
            .position(|pending| pending.id == id)
        {
            let pending = state.restore_order.remove(index).unwrap();
            state.restore_order.push_front(pending);
        }
        let (state, _) = self
            .recovered
            .wait_timeout_while(state, Duration::from_secs(5), |state| {
                state.restoring.contains_key(id) && state.stopping.is_none()
            })
            .unwrap();
        if state.restoring.contains_key(id) || state.stopping.is_some() {
            return Err(Error::coded("Terminal is still restoring", "EBUSY"));
        }
        // A command that waited for recovery must never target a replacement
        // PTY if the recovered one exited and the id was reused before wakeup.
        if !expected
            .published
            .get()
            .and_then(std::sync::Weak::upgrade)
            .is_some_and(|terminal| {
                state
                    .sessions
                    .get(id)
                    .is_some_and(|current| Arc::ptr_eq(current, &terminal))
            })
        {
            return Err(Error::missing(id));
        }
        Ok(state)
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

    pub(super) fn run_pty(self: &Arc<Self>, id: String, terminal: Arc<Terminal>, reader: Reader) {
        let mut shell = alacritty_terminal::vte::Parser::<1024>::new();
        #[cfg(unix)]
        {
            let session = terminal.lock();
            if session.pty.adopted_start.is_some() {
                shell.advance(
                    &mut ShellObserver::default(),
                    session.emulator.pending_escape(),
                );
            }
        }
        let (code, signal) = reader.run(|mut data| {
            let mut session = terminal.lock();
            while !data.is_empty() {
                let mut observer = ShellObserver {
                    suppress_transient: !session.wants_shell(),
                    ..Default::default()
                };
                let count = shell.advance_until_terminated(&mut observer, data);
                let (part, rest) = data.split_at(count);
                data = rest;
                self.terminal_output(&mut session, part, observer);
                if session.agent_check_pending {
                    drop(session);
                    let _record = terminal.resume_io.lock().unwrap();
                    self.check_agents_locked(&terminal, false);
                    session = terminal.lock();
                }
            }
            if session.history_due() {
                self.schedule_history(&terminal, &mut session);
                // If storage cannot keep up, stop reading *this* PTY at the high
                // watermark instead of discarding its journal or growing without bound.
                while session.history_full()
                    && session.history_queued
                    && session.killing.is_none()
                    && !self.quiet_shutdown.load(Ordering::Acquire)
                {
                    session = terminal
                        .history_progress
                        .wait_timeout(session, Duration::from_millis(50))
                        .unwrap()
                        .0;
                }
            }
            let mut subscribers = Arc::clone(&session.subscribers);
            drop(session);
            // Only throttle when every live subscriber is saturated. A newly
            // attached viewer must be able to break the wait on a slow stream.
            loop {
                let mut waiter = None;
                for sub in subscribers.iter().filter(|s| s.enabled) {
                    match sub.stream.capacity(&id) {
                        Capacity::Saturated => waiter = Some(&sub.stream),
                        Capacity::Ready => return,
                        Capacity::Gapped | Capacity::Closed => {}
                    }
                }
                let Some(stream) = waiter else { break };
                let _ = stream.wait_for_capacity(&id);
                let session = terminal.lock();
                if session.killing.is_some() || self.quiet_shutdown.load(Ordering::Acquire) {
                    break;
                }
                subscribers = Arc::clone(&session.subscribers);
            }
        });

        #[cfg(unix)]
        if terminal.lock().pty.gate.detached() {
            return;
        }

        // Keep the handle published until disk cleanup is complete, preventing
        // a reused id from inheriting a late journal or resume-record write.
        let writer = Arc::clone(&terminal.lock().journal);
        let mut journal = writer.lock().unwrap();
        let _record = terminal.resume_io.lock().unwrap();
        if self.quiet_shutdown.load(Ordering::Acquire) {
            self.check_agents_locked(&terminal, false);
        }
        let mut session = terminal.lock();
        session.closed = true;
        #[cfg(unix)]
        if session.pty.adopted_start.is_some() {
            self.process_cache.adopted(session.pty.pid, None);
        }
        session.invalidate_cuts();
        let keep = self.quiet_shutdown.load(Ordering::Acquire);
        if keep {
            drop(session);
            if let Err(error) = self.write_history(&terminal, &mut journal) {
                eprintln!("final flush terminal {id}: {error}");
            }
            session = terminal.lock();
        } else {
            let mut exit = event(&id, "exit");
            let identity = terminal.descriptor(&id);
            exit["terminal"] = json!(identity);
            if terminal.adopted_at.is_some() {
                exit["exitStatusUnknown"] = json!(true);
            }
            exit["exitCode"] = json!(code);
            exit["signal"] = json!(signal);
            let seq = session.next_seq();
            if terminal
                .adopted_at
                .is_some_and(|at| at.elapsed() < EXIT_TTL)
            {
                let capture = session.emulator.snapshot_capture(256);
                if let Ok((snapshot, _, _)) =
                    super::router::snapshot(&capture, 256, 2 * 1024 * 1024)
                {
                    let info = session.info(0);
                    let bytes = crate::protocol::encoded_len(&snapshot).unwrap_or_default()
                        + crate::protocol::encoded_len(&info).unwrap_or_default();
                    self.state.lock().unwrap().remember_exit(FinalExit {
                        identity,
                        info,
                        snapshot,
                        event: exit.clone(),
                        seq,
                        at: Instant::now(),
                        bytes,
                    });
                }
            }
            // The live attachment is about to disappear. Opted-in peers may
            // need to recover past their last in-memory delta even after Exit.
            let final_exit = session
                .subscribers
                .iter()
                .any(|s| s.final_viewport)
                .then(|| {
                    let capture = session.emulator.snapshot_capture(0);
                    let limit = crate::protocol::stream_v2::Kind::ControlJson.max_payload() - 1024;
                    let mut frame = exit.clone();
                    if let Ok((viewport, _, _)) = super::router::snapshot(&capture, 0, limit) {
                        frame["finalViewport"] = viewport;
                    }
                    frame
                });
            for sub in session.subscribers.iter() {
                let frame = if sub.final_viewport {
                    final_exit.as_ref().unwrap()
                } else {
                    &exit
                };
                sub.stream.control(&id, seq, frame);
            }
        }
        if (!keep || session.meta.ended_at.is_some())
            && end_history(&mut session, terminal.adopted_at.is_none().then_some(code)).is_ok()
        {
            let dir = session.dir.clone();
            drop(session);
            resume::cleanup(&self.config.home, &id);
            if let Err(error) = fs::remove_dir_all(dir) {
                eprintln!("remove ended terminal {id}: {error}");
            }
            session = terminal.lock();
        }
        let mut state = self.state.lock().unwrap();
        if state
            .sessions
            .get(&id)
            .is_some_and(|current| Arc::ptr_eq(current, &terminal))
        {
            state.attached_counts.remove(&id);
            state.sessions.remove(&id);
            for client in state.clients.values_mut() {
                client.attached.remove(&id);
            }
            // Queue Closed after removal, still serialized with the next
            // create. No disk or socket I/O under the registry lock.
            if !keep {
                let mut closed = event(&id, "closed");
                closed["terminal"] = json!(terminal.descriptor(&id));
                session.broadcast(self, &closed);
            }
        }
    }

    fn terminal_output(&self, session: &mut Runtime, data: &[u8], observer: ShellObserver) {
        let history_before = session.emulator.history_start();
        let deliver = session.wants_output();
        let (data, _, status_changed, roster_changed) = session.output(data, deliver);
        let history_start = session.emulator.history_start();
        if history_before != history_start {
            session.screen.trim_history(history_start);
        }
        if self.quiet_shutdown.load(Ordering::Acquire) {
            return;
        }
        if status_changed {
            let mut frame = event(&session.id, "programStatus");
            if let Some(status) = session.program.snapshot.clone() {
                frame["programStatus"] = status;
            }
            session.broadcast(self, &frame);
        }
        if roster_changed {
            session.broadcast_roster(self);
        }
        if deliver && !data.is_empty() {
            let data: Arc<str> = Arc::from(data);
            let units = data.encode_utf16().count();
            session.deliver(Delta::Data(data, units));
        }
        if let Some(shell) = observer
            .action
            .and_then(|action| session.shell_action(action, !observer.suppress_transient))
        {
            let mut frame = event(&session.id, "shell");
            frame["shell"] = shell;
            session.deliver(Delta::Shell(Arc::new(frame)));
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
    session.write_meta(ended)?;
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

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
fn claimed_restore(root: &tempfile::TempDir) -> (Arc<Server>, Arc<Pending>) {
    let mut server = super::history_tests::test_server(root);
    Arc::get_mut(&mut server).unwrap().config.restore = true;
    let dir = server.config.paths.history.join("claimed");
    ensure_dir(&dir, false, 0o077).unwrap();
    let mut child =
        crate::cloexec_guard::spawn(&mut std::process::Command::new("/usr/bin/true")).unwrap();
    assert!(child.wait().unwrap().success());
    let meta = Meta {
        cwd: root.path().to_string_lossy().into_owned(),
        cols: 80,
        rows: 24,
        started_at: timestamp(),
        ended_at: None,
        exit_code: None,
        name: "claimed".into(),
        command: Some("read line".into()),
        owner_pid: child.id(),
        owner_nonce: "gone".into(),
        owner_started_at_ms: Some(1),
        terminal_identity: Some(Lineage {
            lineage_id: "line".into(),
            generation: 0,
        }),
    };
    meta.write(&dir).unwrap();
    let pending = server.discover().pop().unwrap();
    assert!(pending.claim.holds());
    (server, pending)
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
#[test]
fn stale_input_never_enters_a_replacement_restore_queue() {
    use crate::protocol::{read_frame, send};
    for delayed in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let (server, pending) = claimed_restore(&root);
        let mut client = super::history_tests::test_control(&server, "restoring", true);
        let valid = json!({"id":"claimed", "expectedLineageId":"line", "expectedGeneration":1, "data":"suffix\r", "receipt":true});
        let mut stale = valid.clone();
        stale["data"] = json!("prefix");
        if delayed {
            // Matches the preview. The PID is no longer zero after replay,
            // so the worker must fence the already-queued second fragment.
            stale["expectedPid"] = json!(0);
        } else {
            stale["expectedLineageId"] = json!("previous");
            send(
                client.get_mut(),
                &json!({"id":"rpc","type":"write","payload":stale}),
            )
            .unwrap();
            assert_eq!(read_frame(&mut client).unwrap().unwrap()["code"], "ESTALE");
        }
        send(
            client.get_mut(),
            &json!({"id":"notify_1","type":"write","payload":stale}),
        )
        .unwrap();
        if !delayed {
            let event = read_frame(&mut client).unwrap().unwrap();
            assert_eq!(event["event"], "inputInterrupted");
            assert_eq!(event["terminal"]["lineageId"], "previous");
            assert_eq!(event["terminal"]["pid"], 0);
        }
        send(
            client.get_mut(),
            &json!({"id":"notify_2","type":"write","payload":valid}),
        )
        .unwrap();
        if delayed {
            // A stale client frame can be rejected immediately while the
            // current lineage's first two fragments await publication.
            let mut previous = valid.clone();
            previous["expectedLineageId"] = json!("previous");
            previous["expectedPid"] = json!(234);
            send(
                client.get_mut(),
                &json!({"id":"notify_old","type":"write","payload":previous}),
            )
            .unwrap();
            let event = read_frame(&mut client).unwrap().unwrap();
            assert_eq!(event["terminal"]["lineageId"], "previous");
        }
        send(client.get_mut(), &json!({"id":"barrier","type":"ping"})).unwrap();
        assert_eq!(read_frame(&mut client).unwrap().unwrap()["id"], "barrier");
        assert!(server.finish_restore(&pending));
        if delayed {
            for notification in ["notify_1", "notify_2"] {
                let event = read_frame(&mut client).unwrap().unwrap();
                assert_eq!(event["event"], "inputInterrupted");
                assert_eq!(event["notificationId"], notification);
            }
            let terminal = server.terminals().pop().unwrap();
            assert!(
                !terminal
                    .lock()
                    .emulator
                    .capture(0, false)
                    .contains("suffix")
            );
            terminal.lock().kill();
        } else {
            let receipt = read_frame(&mut client).unwrap().unwrap();
            assert_eq!(receipt["id"], "notify_2");
            assert_eq!(receipt["payload"]["written"], true);
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        while !server.terminals().is_empty() {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
#[test]
fn retired_claim_finishes_replay_without_accepting_creates() {
    let root = tempfile::tempdir().unwrap();
    let (server, pending) = claimed_restore(&root);
    server.state.lock().unwrap().retired = true;
    assert!(server.finish_restore(&pending));
    let state = server.state.lock().unwrap();
    assert!(!state.accepting());
    assert!(state.restoring.is_empty());
    let terminal = state.sessions["claimed"].clone();
    drop(state);
    assert_eq!(terminal.identity.generation, 1);
    terminal.lock().kill();
    let timeout = Instant::now() + Duration::from_secs(5);
    while !server.terminals().is_empty() {
        assert!(Instant::now() < timeout);
        std::thread::sleep(Duration::from_millis(10));
    }
}
