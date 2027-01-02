//! Wire state for a *live* PTY. Neither the cold restore claim nor a path
//! supplied by the peer is used to open an existing history directory.
use super::*;
use crate::emulation::{LiveParser, Snapshot, valid_size};
use crate::history::{JournalCursor, owner};
use crate::protocol::named_id;
use serde::{Deserialize, Serialize};
use std::fs::File;

#[derive(Serialize, Deserialize)]
pub(crate) struct Transfer {
    pub id: String,
    meta: Meta,
    identity: Lineage,
    created_at: u64,
    activity_at: u64,
    input_at: u64,
    activity_seq: u64,
    input_seq: u64,
    last_mark: Option<char>,
    prompt_seq: u64,
    restored: bool,
    program: ProgramStatus,
    resize_generation: u64,
    agent_check_pending: bool,
    snapshot: Snapshot,
    parser: LiveParser,
    pid: u32,
    pid_start_ms: u64,
    journal: JournalCursor,
}

impl Session {
    pub(crate) fn transfer(&mut self, journal: JournalCursor) -> io::Result<(File, Transfer)> {
        if self.pending_owner.is_some() {
            // Retry publication before extending a chain of committed owners.
            self.write_meta(self.meta.clone())?;
        }
        if self.killing.is_some()
            || self.meta.ended_at.is_some()
            || !self.owns_history()
            || self.resume.as_ref().is_some_and(|r| r.work.is_some())
        {
            return Err(io::Error::other("terminal exiting or resuming"));
        }
        let (master, pid_start_ms) = self.pty.export()?;
        Ok((
            master,
            Transfer {
                id: self.id.clone(),
                meta: self.meta.clone(),
                identity: self.identity.clone(),
                created_at: self.created_at,
                activity_at: self.activity_at,
                input_at: self.input_at,
                activity_seq: self.activity_seq,
                input_seq: self.input_seq,
                last_mark: self.last_mark,
                prompt_seq: self.prompt_seq,
                restored: self.restored,
                program: self.program.clone(),
                resize_generation: self.resize_generation,
                agent_check_pending: self.agent_check_pending,
                snapshot: self.emulator.export_snapshot(),
                parser: self.emulator.live_parser(),
                pid: self.pty.pid,
                pid_start_ms,
                journal,
            },
        ))
    }
}

impl Transfer {
    pub(crate) fn adopt(
        self,
        master: File,
        history: &Path,
        source: &Claimant,
        target: &Claimant,
    ) -> io::Result<(Session, pty::Reader)> {
        let mut meta = self.meta;
        if !named_id(&self.id, true)
            || !valid_size(meta.cols, meta.rows)
            || (meta.cols, meta.rows) != (self.snapshot.cols, self.snapshot.rows)
            || meta.ended_at.is_some()
            || meta.terminal_identity.as_ref() != Some(&self.identity)
        {
            return Err(io::Error::other("invalid terminal state"));
        }
        let dir = owner::session_dir(history, &self.id)?;
        let entry = std::fs::symlink_metadata(&dir)?;
        use std::os::unix::fs::MetadataExt;
        if !entry.is_dir()
            || entry.uid() != crate::endpoint::files::uid()
            || entry.mode() & 0o022 != 0
        {
            return Err(io::Error::other("unsafe terminal directory"));
        }
        let disk = Meta::read(&dir)?;
        if disk.terminal_identity != meta.terminal_identity
            || disk.ended_at.is_some()
            || disk.owner_pid != source.pid
            || disk.owner_nonce != source.nonce
            || disk.owner_started_at_ms != Some(source.started_at_ms)
            || dir.join("tombstone").try_exists()?
        {
            return Err(io::Error::other("terminal owner changed"));
        }
        meta.owner_pid = target.pid;
        meta.owner_nonce.clone_from(&target.nonce);
        meta.owner_started_at_ms = Some(target.started_at_ms);
        let journal = Journal::resume(&dir, self.journal)?;
        let mut emulator = AlacrittyEmulator::new(meta.cols, meta.rows)?;
        emulator.restore_live(&self.snapshot, self.parser)?;
        let (pty, reader) = pty::Pty::adopt(master, self.pid, self.pid_start_ms)?;
        Ok((
            Session {
                pty,
                emulator,
                id: self.id,
                meta,
                dir,
                identity: self.identity,
                created_at: self.created_at,
                activity_at: self.activity_at,
                input_at: self.input_at,
                activity_seq: self.activity_seq,
                input_seq: self.input_seq,
                last_mark: self.last_mark,
                prompt_seq: self.prompt_seq,
                restored: self.restored,
                claim: None,
                pending_owner: Some(source.clone()),
                killing: None,
                escalated: false,
                guarded: Arc::default(),
                options: BTreeMap::new(),
                hook_payloads: BTreeMap::new(),
                subagents: BTreeMap::new(),
                pending_launch: None,
                record: None,
                resume: None,
                observation: Default::default(),
                program: self.program,
                stream_seq: 0,
                resize_generation: self.resize_generation,
                journal: Arc::new(Mutex::new(Some(journal))),
                pending_output: Vec::new(),
                pending_bytes: 0,
                checkpoint: false,
                agent_check_pending: self.agent_check_pending,
            },
            reader,
        ))
    }
}

// CLI hooks remain live on the source during the expensive grid transfer.
// Capture their effects and the final stream position together at the last cut.
#[derive(Serialize, Deserialize)]
pub(crate) struct HookState {
    pub id: String,
    options: BTreeMap<String, String>,
    hook_payloads: BTreeMap<String, String>,
    subagents: BTreeMap<String, Value>,
    observation: SubagentObservation,
    record: Option<resume::Record>,
    pending_launch: Option<resume::Noted>,
    resume: Option<resume::Resume>,
    stream_seq: u64,
}

impl Session {
    pub(crate) fn hook_state(&self) -> HookState {
        HookState {
            id: self.id.clone(),
            options: self.options.clone(),
            hook_payloads: self.hook_payloads.clone(),
            subagents: self.subagents.clone(),
            observation: self.observation.borrow().clone(),
            record: self.record.clone(),
            pending_launch: self.pending_launch.clone(),
            resume: self.resume.as_ref().map(resume::Resume::settled),
            stream_seq: self.stream_seq,
        }
    }

    pub(crate) fn apply_hook_state(&mut self, state: HookState) {
        self.options = state.options;
        self.hook_payloads = state.hook_payloads;
        self.subagents = state.subagents;
        self.observation = state.observation.into();
        self.record = state.record;
        self.pending_launch = state.pending_launch;
        self.resume = state.resume;
        self.stream_seq = state.stream_seq;
    }
}
