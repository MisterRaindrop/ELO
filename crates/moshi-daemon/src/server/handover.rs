//! Both control clients are already authenticated. prepareHandover issues a
//! one-use rendezvous ticket, never a caller-selected socket path. The target
//! must prove possession before the first descriptor leaves the source.
mod wire;

use super::{Server, Terminal, screen::ShellState};
use crate::endpoint::{
    self, EndpointListener,
    files::{ensure_dir, exclusive, random_hex, uid},
};
use crate::history::owner::Claimant;
use crate::protocol;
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

struct Ticket {
    socket: PathBuf,
    pending: PathBuf,
    committed: PathBuf,
    secret: String,
}

impl Ticket {
    fn new(runtime: &Path, secret: &str) -> io::Result<Self> {
        if secret.len() != 64 || !secret.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(io::Error::other("invalid handover ticket"));
        }
        ensure_dir(runtime, false, 0o077)?;
        let name = format!(".h{}", endpoint::hash(secret, 16));
        Ok(Self {
            socket: runtime.join(&name[..12]),
            pending: runtime.join(format!("{name}.pending")),
            committed: runtime.join(format!("{name}.committed")),
            secret: secret.to_owned(),
        })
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
    pub(super) fn prepare_handover(self: &Arc<Self>) -> io::Result<String> {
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
        std::thread::Builder::new()
            .name("pty-handover".into())
            .spawn(move || {
                if let Err(error) = offer.accept() {
                    eprintln!("terminal handover cancelled: {error}");
                }
            })?;
        Ok(secret)
    }

    pub(super) fn receive_handover(self: &Arc<Self>, secret: &str) -> io::Result<Vec<String>> {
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
        let _transition = exclusive_cut(&self.handover, wire.deadline)?;
        let (terminals, retired) = {
            let mut state = self.state.lock().unwrap();
            if !state.restoring.is_empty()
                || state.stopping.is_some()
                || state.displaced
                || Arc::strong_count(&self.input_drains) != 1
                || state.sessions.len() > MAX_TERMINALS
            {
                return Err(io::Error::other("daemon busy"));
            }
            let retired = state.retired;
            state.retired = true;
            (state.sessions.clone(), retired)
        };
        // Other local desktop instances may have active views too. Let them
        // buffer input while the PTY is parked, including during a rollback.
        let announce = |event: &str| {
            if let Some(terminal) = terminals.values().next() {
                let mut session = terminal.lock();
                let mut frame = crate::transport::event(&session.id, event);
                if event == "handover" {
                    frame["target"] = serde_json::json!(target);
                    frame["ids"] = serde_json::json!(terminals.keys().collect::<Vec<_>>());
                }
                session.broadcast(self, &frame);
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
                    let session = terminal.lock();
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
            if Arc::strong_count(&self.input_drains) != 1 {
                return Err(io::Error::other("input arrived during handover"));
            }
            // The target now has every reader parked and every journal open.
            // Publish the new claimant on its behalf while we still have all
            // original metadata available for rollback.
            let mut changed = Vec::new();
            let mut publish = || -> io::Result<()> {
                for terminal in terminals.values() {
                    wire.remaining()?;
                    let session = terminal.lock();
                    let mut next = session.meta.clone();
                    next.owner_pid = target.pid;
                    next.owner_nonce.clone_from(&target.nonce);
                    next.owner_started_at_ms = Some(target.started_at_ms);
                    changed.push((session.dir.clone(), session.meta.clone()));
                    next.write(&session.dir)?;
                }
                // Only a live receiver can commit. Race revocation against
                // rename if the final acknowledgement is lost.
                let decision = wire.send(b"C").and_then(|()| wire.expect(b'D'));
                if fs::remove_file(&ticket.pending).is_ok() || !ticket.committed.try_exists()? {
                    decision?;
                    return Err(io::Error::other("handover rolled back"));
                }
                let _ = fs::remove_file(&ticket.committed);
                Ok(())
            };
            if let Err(error) = publish() {
                for (dir, meta) in changed {
                    if let Err(e) = meta.write(&dir) {
                        eprintln!("restore terminal owner: {e}");
                    }
                }
                return Err(error);
            }
            Ok(())
        };
        if let Err(error) = prepare() {
            self.state.lock().unwrap().retired = retired;
            announce("handoverCancel");
            return Err(error);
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
            for id in terminals.keys() {
                state.sessions.remove(id);
                state.attached_counts.remove(id);
                for client in state.clients.values_mut() {
                    client.attached.remove(id);
                }
            }
        }
        announce("handover");
        readers.detach = true;
        drop(readers);
        drop(hooks);
        Ok(())
    }

    fn import_terminals(
        self: &Arc<Self>,
        ticket: &Ticket,
        wire: &mut Wire,
    ) -> io::Result<Vec<String>> {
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
        if ticket.committed.try_exists()? || !exclusive(&ticket.pending, b"ready")? {
            return Err(io::Error::other("handover decision already exists"));
        }
        // Rename is the commit point. Before it, disconnect or timeout drops
        // only the staged copies. A late commit cannot beat source revocation.
        let commit = wire
            .send(b"ACK")
            .and_then(|()| wire.expect(b'C'))
            .and_then(|()| fs::rename(&ticket.pending, &ticket.committed));
        if let Err(error) = commit {
            let _ = fs::remove_file(&ticket.pending);
            return Err(error);
        }
        for terminal in staged.values() {
            let s = terminal.lock();
            self.process_cache.adopted(s.pty.pid, s.pty.adopted_start);
        }
        self.state.lock().unwrap().sessions.extend(staged);
        readers.detach = false;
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
        let _ = wire.send(b"D");
        Ok(ids)
    }
}

#[cfg(test)]
mod tests;
