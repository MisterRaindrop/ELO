//! Both control clients are already authenticated. prepareHandover issues a
//! one-use rendezvous ticket, never a caller-selected socket path. The target
//! must prove possession before the first descriptor leaves the source.
mod wire;

use super::{Server, Terminal, screen::ShellState};
use crate::endpoint::{
    self, EndpointListener,
    files::{ensure_dir, random_hex, uid},
};
use crate::history::owner::{Claimant, handover::Transaction};
use crate::protocol;
use crate::protocol::TerminalIdentity;
use crate::session::{
    handover::{HookState, Transfer},
    pty::ReadGate,
};
use std::collections::HashMap;
use std::fs;
use std::io;
use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock, RwLockWriteGuard, atomic::Ordering};
use std::time::{Duration, Instant};
use wire::Wire;

const TIMEOUT: Duration = Duration::from_secs(8);
const MAX_TERMINALS: usize = 4096;

// A foreground paste or a disk-backed hook can already hold a read guard.
// Do not let its (longer) RPC timeout stall the whole upgrade.
fn exclusive_cut(lock: &RwLock<()>, deadline: Instant) -> io::Result<RwLockWriteGuard<'_, ()>> {
    let deadline = deadline.min(Instant::now() + Duration::from_millis(500));
    while Instant::now() < deadline {
        if let Ok(cut) = lock.try_write() {
            return Ok(cut);
        }
        std::thread::sleep(Duration::from_millis(2));
    }
    Err(io::ErrorKind::TimedOut.into())
}

// Short-lived decisions are independent of the live registry and the exit
// cache. A reconnecting client must get the entire manifest, even after exit.
#[derive(Default)]
pub(super) struct Decisions(std::collections::VecDeque<(String, Instant, serde_json::Value)>);

impl Decisions {
    fn record(&mut self, id: &str, decision: &str, terminals: &[TerminalIdentity]) {
        self.0
            .retain(|(key, at, _)| key != id && at.elapsed() < Duration::from_secs(60));
        while self.0.len() >= 128 {
            self.0.pop_front();
        }
        self.0.push_back((
            id.to_owned(),
            Instant::now(),
            serde_json::json!({"decision":decision,"terminals":terminals}),
        ));
    }
    pub fn lookup(&self, id: &str) -> serde_json::Value {
        self.0
            .iter()
            .find(|(key, at, _)| key == id && at.elapsed() < Duration::from_secs(60))
            .map(|(_, _, status)| status.clone())
            .unwrap_or_else(|| serde_json::json!({"decision":"unknown"}))
    }
}

struct Ticket {
    id: String,
    socket: PathBuf,
    pending: PathBuf,
    committed: PathBuf,
    secret: String,
    #[cfg(test)]
    crash_at: Option<String>,
}

impl Ticket {
    fn new(runtime: &Path, secret: &str) -> io::Result<Self> {
        if secret.len() != 64 || !secret.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(io::Error::other("invalid handover ticket"));
        }
        ensure_dir(runtime, false, 0o077)?;
        let name = format!(".h{}", endpoint::hash(secret, 16));
        let socket = endpoint::Paths::socket_for_name(&runtime.to_string_lossy(), &name)?;
        endpoint::trust_socket_path(&socket)?;
        Ok(Self {
            id: name.clone(),
            socket,
            pending: runtime.join(format!("{name}.pending")),
            committed: runtime.join(format!("{name}.committed")),
            secret: secret.to_owned(),
            #[cfg(test)]
            crash_at: None,
        })
    }

    #[cfg(test)]
    fn checkpoint(&self, point: &str) {
        if self.crash_at.as_deref() == Some(point) {
            // Subprocess-only fault injection. Do not run any Rust destructors.
            std::process::exit(73);
        }
    }

    fn check_socket(&self) -> io::Result<(u64, u64)> {
        let entry = fs::symlink_metadata(&self.socket)?;
        if !entry.file_type().is_socket() || entry.uid() != uid() || entry.mode() & 0o7777 != 0o600
        {
            return Err(io::Error::other("unsafe handover socket"));
        }
        Ok((entry.dev(), entry.ino()))
    }

    // Independent halves authenticate opposite directions; no secret appears in a filename.
    fn authenticate(&self, wire: &mut Wire, source: bool) -> io::Result<()> {
        let (first, second) = self.secret.split_at(32);
        if !source {
            wire.send(first.as_bytes())?;
        }
        let mut proof = [0; 32];
        wire.read(&mut proof)?;
        if !protocol::token_matches(
            std::str::from_utf8(&proof).unwrap_or_default(),
            if source { first } else { second },
        ) {
            return Err(io::Error::other("handover authentication failed"));
        }
        if source {
            wire.send(second.as_bytes())?;
        }
        Ok(())
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Decision {
    ConfirmedCommitted,
    ConfirmedRevoked,
    Unknown,
}

// After C, only successful unlink proves that rename can never succeed.
// D is authoritative even when the directory subsequently becomes unreadable.
fn decide(
    ack: bool,
    revoke: impl FnOnce() -> io::Result<()>,
    committed: impl FnOnce() -> io::Result<bool>,
) -> Decision {
    if ack {
        return Decision::ConfirmedCommitted;
    }
    match revoke() {
        Ok(()) => Decision::ConfirmedRevoked,
        Err(e) if e.kind() == io::ErrorKind::NotFound && matches!(committed(), Ok(true)) => {
            Decision::ConfirmedCommitted
        }
        Err(_) => Decision::Unknown,
    }
}

// On every early return wake the source's original reader threads and discard
// the target's unopened readers. No rollback path needs to allocate a thread.
struct Readers {
    gates: Vec<Arc<ReadGate>>,
    detach: bool,
}

impl Drop for Readers {
    fn drop(&mut self) {
        for gate in &self.gates {
            gate.release(self.detach);
        }
    }
}

fn manifest_frame(
    id: &str,
    terminals: &[TerminalIdentity],
    target: &Claimant,
) -> io::Result<serde_json::Value> {
    let session = terminals.first().map_or("handover", |t| &t.id);
    let mut frame = crate::transport::event(session, "handoverUnknown");
    frame["transactionId"] = serde_json::json!(id);
    frame["terminals"] = serde_json::json!(terminals);
    frame["target"] = serde_json::json!(target);
    frame["ids"] = serde_json::json!(terminals.iter().map(|t| &t.id).collect::<Vec<_>>());
    if protocol::encoded_len(&frame)? > protocol::stream_v2::Kind::ControlJson.max_payload() {
        return Err(io::Error::other(
            "handover manifest exceeds stream frame limit",
        ));
    }
    Ok(frame)
}

struct Offer {
    server: Arc<Server>,
    ticket: Ticket,
    listener: EndpointListener,
    inode: (u64, u64),
}

impl Offer {
    fn accept(&self) -> io::Result<()> {
        let deadline = Instant::now() + TIMEOUT;
        while Instant::now() < deadline {
            endpoint::wait_for_client(&self.listener)?;
            match self.listener.accept() {
                Ok((socket, _)) => {
                    let mut wire = Wire::new(socket, Instant::now() + TIMEOUT)?;
                    return self.server.export_terminals(&self.ticket, &mut wire);
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => continue,
                Err(error) => return Err(error),
            }
        }
        Err(io::ErrorKind::TimedOut.into())
    }
}

impl Drop for Offer {
    fn drop(&mut self) {
        if endpoint::socket_inode(&self.ticket.socket).ok() == Some(self.inode) {
            let _ = fs::remove_file(&self.ticket.socket);
        }
        self.server.offering.store(false, Ordering::Release);
    }
}

impl Server {
    fn cancel_pending(&self, ticket: &Ticket) {
        let mut decisions = self.decisions.lock().unwrap();
        if decisions.lookup(&ticket.id)["decision"] != "pending" {
            return;
        }
        decisions.record(&ticket.id, "cancel", &[]);
        drop(decisions);
        // Authentication, freeze or lock acquisition can fail before there is
        // any session to broadcast on. Use a separate control lane.
        let mut frame = crate::transport::event("handover", "handoverCancel");
        frame["transactionId"] = serde_json::json!(ticket.id);
        for stream in self.audience.lock().unwrap().iter() {
            stream.control("handover", 0, &frame);
        }
    }

    pub(super) fn prepare_handover(self: &Arc<Self>) -> io::Result<(String, String)> {
        let secret = random_hex(32)?;
        let ticket = Ticket::new(&self.config.paths.runtime, &secret)?;
        if self.offering.swap(true, Ordering::AcqRel) {
            return Err(io::Error::other("handover already pending"));
        }
        let listener = EndpointListener::bind(&ticket.socket)
            .inspect_err(|_| self.offering.store(false, Ordering::Release))?;
        let inode = endpoint::socket_inode(&ticket.socket)
            .inspect_err(|_| self.offering.store(false, Ordering::Release))?;
        let offer = Offer {
            server: self.clone(),
            ticket,
            listener,
            inode,
        };
        fs::set_permissions(&offer.ticket.socket, fs::Permissions::from_mode(0o600))?;
        offer.listener.set_nonblocking(true)?;
        let id = offer.ticket.id.clone();
        self.decisions.lock().unwrap().record(&id, "pending", &[]);
        std::thread::Builder::new()
            .name("pty-handover".into())
            .spawn(move || {
                if let Err(error) = offer.accept() {
                    offer.server.cancel_pending(&offer.ticket);
                    eprintln!("terminal handover: {error}");
                }
            })?;
        Ok((secret, id))
    }

    pub(super) fn receive_handover(
        self: &Arc<Self>,
        secret: &str,
    ) -> io::Result<Vec<TerminalIdentity>> {
        let ticket = Ticket::new(&self.config.paths.runtime, secret)?;
        let deadline = Instant::now() + TIMEOUT;
        let inode = ticket.check_socket()?;
        let socket = endpoint::connect(&ticket.socket, deadline)?;
        if inode != ticket.check_socket()? {
            return Err(io::Error::other("handover socket changed"));
        }
        self.import_terminals(&ticket, &mut Wire::new(socket, deadline)?)
    }

    fn export_terminals(&self, ticket: &Ticket, wire: &mut Wire) -> io::Result<()> {
        ticket.authenticate(wire, true)?;
        let target: Claimant = wire.receive()?;
        if !target.valid() || self.claimant.same(&target) {
            return Err(io::Error::other("invalid handover target"));
        }
        // An admitted write may need a handover read lock to finish.
        let mut freeze = self.input_gate.freeze(
            wire.deadline
                .min(Instant::now() + Duration::from_millis(500)),
        )?;
        let _transition = exclusive_cut(&self.handover, wire.deadline)?;
        let (terminals, retired, frame) = {
            let mut state = self.state.lock().unwrap();
            if !state.restoring.is_empty()
                || state.stopping.is_some()
                || state.displaced
                || state.sessions.len() > MAX_TERMINALS
            {
                return Err(io::Error::other("daemon busy"));
            }
            let identities: Vec<_> = state
                .sessions
                .iter()
                .map(|(id, t)| t.descriptor(id))
                .collect();
            // Validate the longest possible decision before parking any reader
            // or broadcasting start. Every subsequent frame is no larger.
            let frame = manifest_frame(&ticket.id, &identities, &target)?;
            let retired = state.retired;
            state.retired = true;
            (state.sessions.clone(), retired, frame)
        };
        // Other local desktop instances may have active views too. Let them
        // buffer input while the PTY is parked, including during a rollback.
        let announce = |event: &str| {
            let mut frame = frame.clone();
            frame["event"] = serde_json::json!(event);
            if event != "handoverStart" {
                let decision = match event {
                    "handover" => "committed",
                    "handoverCancel" => "cancel",
                    _ => "unknown",
                };
                let identities: Vec<_> = terminals.iter().map(|(id, t)| t.descriptor(id)).collect();
                self.decisions
                    .lock()
                    .unwrap()
                    .record(&ticket.id, decision, &identities);
            }
            if let Some(terminal) = terminals.get(frame["sessionId"].as_str().unwrap()) {
                terminal.lock().broadcast(self, &frame);
            }
        };
        announce("handoverStart");
        let mut readers = Readers {
            gates: Vec::new(),
            detach: false,
        };
        let mut hooks = None;
        let mut prepare = || -> io::Result<()> {
            // Drain with the reader still running: a full slave output buffer
            // can otherwise prevent a program from consuming pending input.
            let deadline = wire.deadline.min(Instant::now() + Duration::from_secs(2));
            for terminal in terminals.values() {
                let session = terminal.lock();
                if session.closed || session.killing.is_some() {
                    return Err(io::Error::other("terminal closing"));
                }
                let input = session.pty.input().clone();
                readers.gates.push(session.pty.gate.clone());
                drop(session);
                if !input.wait_for_credit(crate::session::input::MAX_INPUT_BYTES, deadline) {
                    return Err(io::Error::other("PTY input not drained"));
                }
            }
            for gate in &readers.gates {
                gate.pause();
            }
            for gate in &readers.gates {
                gate.wait(deadline)?;
            }
            wire.send_json(&(
                &self.claimant,
                terminals.len(),
                &self.config.identity.daemon_version,
            ))?;
            for terminal in terminals.values() {
                let writer = terminal.lock().journal.clone();
                let (master, transfer) = {
                    let mut journal = writer.lock().unwrap();
                    self.write_history(terminal, &mut journal)?;
                    let cursor = journal
                        .as_ref()
                        .ok_or_else(|| io::Error::other("missing journal"))?
                        .cursor()?;
                    let mut session = terminal.lock();
                    session.pty.drain(deadline)?;
                    let (master, state) = session.transfer(cursor)?;
                    (master, (state, session.screen.shell_state()))
                };
                wire.send_fd(&master)?;
                wire.send_json(&transfer)?;
            }
            wire.expect(b'S')?;
            wire.deadline = wire
                .deadline
                .min(Instant::now() + Duration::from_millis(900));
            hooks = Some(exclusive_cut(&self.hook_cut, wire.deadline)?);
            for terminal in terminals.values() {
                let latest = terminal.lock().hook_state();
                wire.send_json(&latest)?;
            }
            let mut ack = [0; 3];
            wire.read(&mut ack)?;
            if &ack != b"ACK" {
                return Err(io::Error::other("target rejected handover"));
            }
            Ok(())
        };
        if let Err(error) = prepare() {
            // C was never sent, so the receiver cannot commit.
            let _ = fs::remove_file(&ticket.pending);
            self.state.lock().unwrap().retired = retired;
            drop(freeze);
            announce("handoverCancel");
            return Err(error);
        }

        // Fail closed from the instant C might reach the receiver.
        readers.detach = true;
        #[cfg(test)]
        ticket.checkpoint("before-C");
        let ack = wire
            .send(b"C")
            .and_then(|()| {
                #[cfg(test)]
                ticket.checkpoint("after-C");
                wire.expect(b'D')
            })
            .is_ok();
        let decision = decide(
            ack,
            || fs::remove_file(&ticket.pending),
            || ticket.committed.try_exists(),
        );
        if decision == Decision::ConfirmedRevoked {
            readers.detach = false;
            self.state.lock().unwrap().retired = retired;
            drop(freeze);
            announce("handoverCancel");
            return Err(io::Error::other("handover revoked"));
        }
        freeze.seal();
        if ack {
            // The target sends D only after all owner writes are durable.
            let _ = fs::remove_file(&ticket.committed);
        }
        // No fallible work after the decision. The target owns the open file
        // descriptions. Bypass the exit path, including SIGHUP and tombstones.
        for terminal in terminals.values() {
            let mut session = terminal.lock();
            session.closed = true;
            session.invalidate_cuts();
        }
        {
            let mut state = self.state.lock().unwrap();
            state.handed_over = true;
            for id in terminals.keys() {
                state.sessions.remove(id);
                state.attached_counts.remove(id);
                for client in state.clients.values_mut() {
                    client.attached.remove(id);
                }
            }
        }
        announce(if decision == Decision::Unknown {
            "handoverUnknown"
        } else {
            "handover"
        });
        drop(readers);
        drop(hooks);
        if decision == Decision::Unknown {
            return Err(io::Error::other(
                "ambiguous handover decision; verify target ownership",
            ));
        }
        Ok(())
    }

    fn import_terminals(
        self: &Arc<Self>,
        ticket: &Ticket,
        wire: &mut Wire,
    ) -> io::Result<Vec<TerminalIdentity>> {
        ticket.authenticate(wire, false)?;
        let _transition = exclusive_cut(&self.handover, wire.deadline)?;
        {
            let state = self.state.lock().unwrap();
            if !state.accepting() || !state.restoring.is_empty() {
                return Err(io::Error::other("handover target busy"));
            }
        }
        wire.send_json(&self.claimant)?;
        let (source, count, version): (Claimant, usize, String) = wire.receive()?;
        if count > MAX_TERMINALS || !source.valid() || source.same(&self.claimant) {
            return Err(io::Error::other("invalid handover offer"));
        }
        let mut staged = HashMap::new();
        let mut readers = Readers {
            gates: Vec::new(),
            detach: true,
        };
        for _ in 0..count {
            let master = wire.receive_fd()?;
            let (transfer, shell): (Transfer, ShellState) = wire.receive()?;
            if staged.contains_key(&transfer.id)
                || self
                    .state
                    .lock()
                    .unwrap()
                    .sessions
                    .contains_key(&transfer.id)
            {
                return Err(io::Error::other("handover terminal already exists"));
            }
            let (session, reader) =
                transfer.adopt(master, &self.config.paths.history, &source, &self.claimant)?;
            let id = session.id.clone();
            readers.gates.push(session.pty.gate.clone());
            let terminal = Arc::new(Terminal::new(session));
            terminal.lock().screen.resume_shell(shell);
            staged.insert(id.clone(), terminal.clone());
            let server = self.clone();
            std::thread::Builder::new()
                .name("pty-adopt".into())
                .spawn(move || server.run_pty(id, terminal, reader))?;
        }
        for gate in &readers.gates {
            gate.wait(wire.deadline)?;
        }
        // The target may already have been running when a late source
        // published an older executable into the shared hook registry.
        let tool = endpoint::HookTool::prepare(&self.config.paths)?;
        wire.send(b"S")?;
        let mut ids = Vec::with_capacity(count);
        for _ in 0..count {
            let hooks: HookState = wire.receive()?;
            let terminal = staged
                .get(&hooks.id)
                .filter(|_| !ids.contains(&hooks.id))
                .ok_or_else(|| io::Error::other("unknown terminal hook state"))?;
            ids.push(hooks.id.clone());
            terminal.lock().apply_hook_state(hooks);
        }
        let tx = Transaction {
            source,
            target: self.claimant.clone(),
            terminals: ids.iter().map(|id| staged[id].descriptor(id)).collect(),
        };
        if ticket.committed.try_exists()? {
            return Err(io::Error::other("handover decision already exists"));
        }
        tx.stage(&ticket.pending)?;
        // Only the sender may revoke after ACK. If it dies before C, no
        // owner has changed and the pending ticket has no authority.
        wire.send(b"ACK")?;
        wire.expect(b'C')?;
        fs::rename(&ticket.pending, &ticket.committed)?;
        #[cfg(test)]
        ticket.checkpoint("after-commit");
        // Irreversible. Never abandon a staged PTY after this point, even
        // if a metadata write fails. The transaction then remains authoritative.
        let mut published = fs::File::open(&self.config.paths.runtime)
            .and_then(|d| d.sync_all())
            .is_ok();
        readers.detach = false;
        for terminal in staged.values() {
            let mut s = terminal.lock();
            let next = s.meta.clone();
            if let Err(error) = s.write_meta(next) {
                eprintln!("publish terminal handover owner: {error}");
                published = false;
            }
            #[cfg(test)]
            ticket.checkpoint("after-first-owner");
        }
        for terminal in staged.values() {
            let s = terminal.lock();
            self.process_cache.adopted(s.pty.pid, s.pty.adopted_start);
        }
        self.state.lock().unwrap().sessions.extend(staged);
        self.decisions
            .lock()
            .unwrap()
            .record(&ticket.id, "committed", &tx.terminals);
        drop(readers);
        if count > 0 {
            match endpoint::Registry::redirect(
                &self.config.home,
                &self.config.runtime_argument,
                &version,
                &self.config.paths,
                &tool,
            ) {
                Ok(aliases) => self.hook_aliases.lock().unwrap().extend(aliases),
                Err(error) => eprintln!("hook registry redirect: {error}"),
            }
        }
        let _ = wire.send(if published { b"D" } else { b"M" });
        Ok(tx.terminals)
    }
}

#[cfg(test)]
mod tests;
