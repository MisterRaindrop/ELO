#[cfg(unix)]
mod direct_exec;
#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(crate) mod handover;
pub(crate) mod input;
pub mod keys;
pub mod process;
#[cfg(unix)]
pub mod pty;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub mod pty {
    pub use super::windows::{Pty, PtyCommand, Reader};
}

#[cfg(unix)]
pub const FORCE_KILL: i32 = libc::SIGKILL;
#[cfg(windows)]
pub const FORCE_KILL: i32 = 1;

use crate::agent::{program_status::ProgramStatus, resume};
use crate::emulation::{AlacrittyEmulator, FeedEvents, LiveEvent, MIN_COLUMNS, TerminalEmulator};
use crate::history::{
    Journal,
    log::Record,
    owner::{Claimant, Meta, RestoreClaim},
};
use crate::protocol::{Lineage, now_ms};
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[cfg(windows)]
pub(crate) use windows::{default_shell, shell_command};

pub struct Session {
    pub pty: pty::Pty,
    pub emulator: AlacrittyEmulator,
    pub id: String,
    pub meta: Meta,
    pub dir: PathBuf,
    pub identity: Lineage,
    pub options: BTreeMap<String, String>,
    pub hook_payloads: BTreeMap<String, String>,
    pub created_at: u64,
    activity_at: u64,
    input_at: u64,
    activity_seq: u64,
    input_seq: u64,
    last_mark: Option<char>,
    prompt_seq: u64,
    pub restored: bool,
    pub claim: Option<RestoreClaim>,
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    pending_owner: Option<Claimant>,
    pub killing: Option<Instant>,
    pub escalated: bool,
    pub guarded: Arc<Mutex<()>>,
    pub subagents: BTreeMap<String, Value>,
    observation: RefCell<SubagentObservation>,
    pub program: ProgramStatus,
    pub record: Option<resume::Record>,
    pub pending_launch: Option<resume::Noted>,
    pub resume: Option<resume::Resume>,
    pub stream_seq: u64,
    resize_generation: u64,
    pub(crate) journal: Arc<Mutex<Option<Journal>>>,
    pending_output: Vec<Record>,
    pending_bytes: usize,
    checkpoint: bool,
    pub(crate) agent_check_pending: bool,
}

pub(crate) enum HistoryBatch {
    Append(Vec<Record>),
    Checkpoint(Box<dyn FnOnce() -> crate::emulation::Snapshot>),
}

pub struct Launch {
    pub id: String,
    pub meta: Meta,
    pub dir: PathBuf,
    pub identity: Lineage,
    pub claim: Option<RestoreClaim>,
    pub emulator: AlacrittyEmulator,
    #[cfg(unix)]
    pub command: Command,
    #[cfg(windows)]
    pub command: pty::PtyCommand,
    pub record: Option<resume::Record>,
}

const FLUSH_BYTES: usize = 256 * 1024;
const PENDING_BYTES: usize = 2 * 1024 * 1024;
const RESUME_PROMPT_TIMEOUT_MS: u64 = 20_000;

// TerminalInfo.observedAtMs also drives the hook-to-OSC fallback in
// shared/program-status/state.ts. Advance once when that deadline passes.
const HOOK_SILENCE_MS: u64 = 12_000;

#[derive(serde::Serialize)]
struct TerminalTimes {
    #[serde(rename = "observedAtMs")]
    observed_at_ms: u64,
    #[serde(rename = "daemonNowMs", skip_serializing_if = "Option::is_none")]
    daemon_now_ms: Option<u64>,
}

impl TerminalTimes {
    fn snapshot(observed_at_ms: u64) -> Self {
        Self {
            observed_at_ms,
            daemon_now_ms: Some(now_ms()),
        }
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct TerminalInfo<'a> {
    #[serde(flatten)]
    times: TerminalTimes,
    id: &'a str,
    name: &'a str,
    pid: u32,
    cols: u16,
    rows: u16,
    created_at_ms: u64,
    last_activity_at_ms: u64,
    attached_clients: usize,
    osc_cwd: Option<&'a str>,
    title: Option<&'a str>,
    alternate_screen: bool,
    mouse_tracking: bool,
    cold_restored: bool,
    shell_prompt_ready: bool,
    daemon: Value,
    options: &'a BTreeMap<String, String>,
}

#[derive(Clone, Default, serde::Serialize, serde::Deserialize)]
struct SubagentObservation {
    at_ms: u64,
    hooks: BTreeMap<String, Value>,
    children: BTreeMap<String, Value>,
    nested: Value,
    #[serde(skip)]
    last_probe: Option<Instant>,
}

impl SubagentObservation {
    fn advance(&mut self, now: u64) {
        self.at_ms = now.max(self.at_ms.saturating_add(1));
    }

    fn observe_processes(&mut self, nested: &Value, started: Instant, now: u64) {
        // Background probes may complete out of dispatch order.
        if self.last_probe.is_some_and(|last| last > started) {
            return;
        }
        self.last_probe = Some(started);
        if self.nested != *nested {
            self.nested.clone_from(nested);
            self.advance(now);
        }
    }

    fn observe_children(&mut self, status: Option<&Value>, now: u64) {
        // An OSC re-report moves its record to the end of the list. Compare
        // by child ID so that reporting order alone cannot advance the clock.
        let children = status
            .and_then(|s| s["children"].as_array())
            .map(Vec::as_slice)
            .unwrap_or_default();
        if children.len() == self.children.len()
            && children.iter().all(|child| {
                child["id"].as_str().and_then(|id| self.children.get(id)) == Some(child)
            })
        {
            return;
        }
        self.children = children
            .iter()
            .filter_map(|child| Some((child["id"].as_str()?.to_owned(), child.clone())))
            .collect();
        self.advance(now);
    }

    fn observe(
        &mut self,
        hooks: &BTreeMap<String, Value>,
        status: Option<&Value>,
        options: &BTreeMap<String, String>,
        now: u64,
    ) {
        // Keep the raw hook timestamps for eviction and PID checks. A heartbeat
        // alone must not change the timestamps exposed in the projected roster.
        let mut changed = self.hooks.len() != hooks.len();
        self.hooks.retain(|id, _| hooks.contains_key(id));
        for (id, entry) in hooks {
            if let Some(previous) = self.hooks.get(id)
                && (previous == entry || same_hook_content(previous, entry))
            {
                continue;
            }
            self.hooks.insert(id.clone(), entry.clone());
            changed = true;
        }
        if changed || self.at_ms == 0 {
            self.advance(now);
        } else if status.is_some()
            && let Some(seconds) = options
                .get("@moshi_ts")
                .and_then(|ts| ts.parse::<f64>().ok())
        {
            let deadline = ((seconds * 1000.0).ceil() as u64).saturating_add(HOOK_SILENCE_MS);
            if self.at_ms < deadline && now >= deadline {
                self.at_ms = now;
            }
        }
    }
}

fn same_hook_content(previous: &Value, next: &Value) -> bool {
    let (Some(previous), Some(next)) = (previous.as_object(), next.as_object()) else {
        return false;
    };
    previous.len() == next.len()
        && previous
            .iter()
            .all(|(key, value)| key == "updatedAtMs" || next.get(key) == Some(value))
}

impl Session {
    pub fn spawn(launch: Launch) -> io::Result<(Self, pty::Reader)> {
        let Launch {
            id,
            meta,
            dir,
            identity,
            claim,
            emulator,
            command,
            record,
        } = launch;
        if claim.as_ref().is_some_and(|claim| !claim.holds()) {
            return Err(io::Error::other(
                "terminal restore generation changed before PTY spawn",
            ));
        }
        let (pty, reader) = pty::Pty::spawn(command, meta.cols, meta.rows)?;
        if claim.as_ref().is_some_and(|claim| !claim.holds()) {
            return Err(io::Error::other(
                "terminal restore generation changed before owner publication",
            ));
        }
        meta.write(&dir)?;
        let restored = claim.is_some();
        let now = now_ms();
        Ok((
            Self {
                pty,
                emulator,
                id,
                meta,
                dir,
                identity,
                options: BTreeMap::new(),
                hook_payloads: BTreeMap::new(),
                created_at: now,
                activity_at: now,
                input_at: 0,
                activity_seq: 0,
                input_seq: 0,
                last_mark: None,
                prompt_seq: 0,
                restored,
                claim,
                #[cfg(any(target_os = "macos", target_os = "linux"))]
                pending_owner: None,
                killing: None,
                escalated: false,
                guarded: Arc::new(Mutex::new(())),
                subagents: BTreeMap::new(),
                observation: RefCell::default(),
                program: ProgramStatus::default(),
                record,
                pending_launch: None,
                resume: None,
                stream_seq: 0,
                resize_generation: 0,
                journal: Arc::default(),
                pending_output: Vec::new(),
                pending_bytes: 0,
                checkpoint: true,
                agent_check_pending: false,
            },
            reader,
        ))
    }

    pub fn info(&self, attachments: usize) -> Value {
        let modes = self.emulator.modes();
        let (cwd, title) = self.emulator.labels();
        let mut daemon = serde_json::to_value(&self.identity).unwrap();
        if let Some(record) = self
            .record
            .as_ref()
            .and_then(resume::Record::public_session)
        {
            daemon["agentSession"] = record;
        }
        if let Some(resume) = &self.resume {
            daemon["resume"] = resume.status.clone();
        }
        let (observed_at, subagents) = self.subagent_snapshot();
        let mut info = json!(TerminalInfo {
            times: TerminalTimes::snapshot(observed_at),
            id: &self.id,
            name: &self.meta.name,
            pid: self.pty.pid,
            cols: self.meta.cols,
            rows: self.meta.rows,
            created_at_ms: self.created_at,
            last_activity_at_ms: self.activity_at,
            attached_clients: attachments,
            osc_cwd: cwd.as_deref(),
            title: title.as_deref(),
            alternate_screen: modes.alternate_screen,
            mouse_tracking: modes.mouse_tracking,
            cold_restored: self.restored,
            shell_prompt_ready: self.last_mark == Some('A') && self.input_seq < self.prompt_seq,
            daemon,
            options: &self.options,
        });
        if let Some(status) = &self.program.snapshot {
            info["programStatus"] = status.clone();
        }
        if !self.subagents.is_empty() {
            info["subagents"] = subagents;
        }
        info
    }

    pub fn observe_process_info(&self, info: &Value, started: Instant) {
        self.observation
            .borrow_mut()
            .observe_processes(&info["nestedAgents"], started, now_ms());
    }

    pub fn subagent_snapshot(&self) -> (u64, Value) {
        let mut observation = self.observation.borrow_mut();
        observation.observe(
            &self.subagents,
            self.program.snapshot.as_ref(),
            &self.options,
            now_ms(),
        );
        let mut entries: Vec<_> = observation.hooks.values().collect();
        entries.sort_by_key(|entry| {
            (
                entry["state"] != "waiting",
                entry["startedAtMs"].as_u64(),
                entry["id"].as_str(),
            )
        });
        (observation.at_ms, json!(entries))
    }

    pub fn write(&mut self, bytes: Vec<u8>) -> bool {
        self.enqueue(bytes).is_ok()
    }

    pub(crate) fn enqueue(&mut self, bytes: Vec<u8>) -> Result<input::Credit, Vec<u8>> {
        let credit = self.pty.input().try_write(bytes)?;
        self.activity_seq += 1;
        self.input_seq = self.activity_seq;
        self.input_at = now_ms();
        Ok(credit)
    }

    pub fn resize(&mut self, cols: u16, rows: u16) -> io::Result<bool> {
        let cols = cols.max(MIN_COLUMNS);
        if (cols, rows) == (self.meta.cols, self.meta.rows) {
            return Ok(true);
        }
        self.pty.resize(cols, rows)?;
        self.emulator.resize(cols, rows)?;
        self.resize_generation = self.resize_generation.wrapping_add(1);
        self.meta.cols = cols;
        self.meta.rows = rows;
        if self.reserve_journal(std::mem::size_of::<Record>()) {
            self.pending_output.push(Record::Resize { cols, rows });
        }
        Ok(true)
    }

    pub fn output(&mut self, data: &[u8], deliver: bool) -> (String, FeedEvents, bool, bool) {
        let (mut text, events) = self.emulator.feed_live(data);
        self.activity_at = now_ms();
        self.activity_seq += 1;
        let mut roster_changed = false;
        for event in &events.live {
            match event {
                LiveEvent::Mark(mark @ ('A' | 'C' | 'D')) => {
                    self.last_mark = Some(*mark);
                    if matches!(mark, 'A' | 'D') {
                        self.agent_check_pending |=
                            self.record.is_some() || !self.subagents.is_empty();
                    }
                    if *mark == 'A' {
                        self.prompt_seq = self.activity_seq;
                        roster_changed |= !self.subagents.is_empty();
                        self.subagents.clear();
                    }
                }
                LiveEvent::Reset => {
                    self.last_mark = None;
                    roster_changed |= !self.subagents.is_empty();
                    self.subagents.clear();
                }
                LiveEvent::Report(_) | LiveEvent::Mark(_) => {}
            }
        }
        let status_changed = self
            .program
            .process(&events, self.activity_at, self.hook_seq());
        if status_changed {
            self.observation
                .get_mut()
                .observe_children(self.program.snapshot.as_ref(), self.activity_at);
        }
        for reply in &events.replies {
            self.pty.write(reply.as_bytes().to_vec());
        }
        let overhead = if matches!(self.pending_output.last(), Some(Record::Output(_))) {
            0
        } else {
            std::mem::size_of::<Record>()
        };
        if !text.is_empty() && self.reserve_journal(text.len() + overhead) {
            // With no output consumers the journal can own the decoded text.
            // Appending to an existing journal record needs no temporary copy.
            if let Some(Record::Output(previous)) = self.pending_output.last_mut() {
                previous.push_str(&text);
            } else {
                let record = if deliver {
                    text.clone()
                } else {
                    std::mem::take(&mut text)
                };
                self.pending_output.push(Record::Output(record));
            }
        }
        (text, events, status_changed, roster_changed)
    }

    pub fn hook_seq(&self) -> u64 {
        self.options
            .get("@moshi_seq")
            .and_then(|s| s.parse().ok())
            .filter(|seq| *seq < (1u64 << 53))
            .unwrap_or(0)
    }

    pub(crate) fn resize_generation(&self) -> u64 {
        self.resize_generation
    }

    pub(crate) fn write_meta(&mut self, next: Meta) -> io::Result<()> {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        if let Some(source) = &self.pending_owner {
            self.claim = crate::history::owner::handover::publish(&self.dir, source, &next)?;
            self.pending_owner = None;
            self.meta = next;
            return Ok(());
        }
        next.write(&self.dir)?;
        self.meta = next;
        Ok(())
    }

    pub fn owns_history(&self) -> bool {
        self.claim.as_ref().is_none_or(RestoreClaim::holds)
    }

    pub fn begin_resume(&mut self, home: &Path, dead_claim: Option<&Claimant>, owner: &Claimant) {
        if let Some(claim) = self.claim.clone() {
            self.resume = Some(resume::Resume::begin(
                home,
                &self.id,
                &self.meta.cwd,
                dead_claim,
                claim,
                owner,
                &mut self.pending_launch,
            ));
            self.record = resume::Record::read(home, &self.id);
        }
    }

    pub fn resume_probe(&self) -> Option<(u64, u32)> {
        (self.resume.as_ref().is_some_and(|attempt| {
            attempt.work.is_some()
                && now_ms().saturating_sub(attempt.started) < RESUME_PROMPT_TIMEOUT_MS
        }) && self.resume_prompt_ready()
            && self.pty.foreground() == Some(self.pty.pid))
        .then_some((self.activity_seq, self.pty.pid))
    }

    fn resume_prompt_ready(&self) -> bool {
        self.last_mark == Some('A')
            && self.input_seq < self.prompt_seq
            && now_ms().saturating_sub(self.activity_at.max(self.input_at)) >= 400
    }

    pub fn tick_resume(&mut self, home: &Path, owner: &Claimant, shell_at: Option<u64>) {
        let Some(mut attempt) = self.resume.take() else {
            return;
        };
        let elapsed = now_ms().saturating_sub(attempt.started);
        if let Some(work) = &attempt.work {
            let lost = "The agent recovery claim is no longer valid.";
            if elapsed >= RESUME_PROMPT_TIMEOUT_MS {
                self.record = attempt.fail_waiting(
                    home,
                    &self.id,
                    owner,
                    "Timed out waiting for the shell prompt.",
                );
                self.pending_launch = None;
            } else if !work.claim.holds()
                || resume::Resume::agent_claim(home, &self.id, owner).is_none()
            {
                self.record = attempt.fail_waiting(home, &self.id, owner, lost);
                self.pending_launch = None;
            } else if shell_at == Some(self.activity_seq) && self.resume_prompt_ready() {
                let guard = Arc::clone(&self.guarded);
                if let Ok(_guard) = guard.try_lock()
                    && self.pty.foreground() == Some(self.pty.pid)
                    && work.claim.holds()
                {
                    let bytes = format!(
                        "{}\r",
                        keys::paste(&work.command, self.emulator.modes().bracketed_paste)
                    );
                    if let Some(record) = resume::Resume::agent_claim(home, &self.id, owner)
                        && resume::Resume::prepare_write(home, &self.id, record).is_ok()
                        && work.claim.holds()
                        && let Some(record) = resume::Resume::agent_claim(home, &self.id, owner)
                    {
                        let written = self.pty.foreground() == Some(self.pty.pid)
                            && self.write(bytes.into_bytes());
                        attempt.finish_write(home, &self.id, record, written);
                        self.record = resume::Record::read(home, &self.id);
                    } else {
                        self.record = attempt.fail_waiting(home, &self.id, owner, lost);
                    }
                    if attempt.status["state"] == "failed" {
                        self.pending_launch = None;
                    }
                }
            }
        } else if attempt.status["state"] == "pending" && elapsed >= 60_000 {
            attempt.fail("Agent recovery timed out while waiting for the hook to confirm the original conversation.");
        }
        self.resume = Some(attempt);
    }

    fn reserve_journal(&mut self, bytes: usize) -> bool {
        if self.checkpoint {
            return false;
        }
        if bytes > PENDING_BYTES - self.pending_bytes {
            // Resize RPCs cannot wait for the PTY reader's backpressure. Use
            // the authoritative grid on the next flush (including reflow),
            // releasing the old batch instead of accumulating more records.
            self.pending_output = Vec::new();
            self.pending_bytes = PENDING_BYTES;
            self.checkpoint = true;
            return false;
        }
        self.pending_bytes += bytes;
        true
    }

    pub(crate) fn history_due(&self) -> bool {
        self.pending_bytes >= FLUSH_BYTES
    }

    pub(crate) fn history_full(&self) -> bool {
        // Leave room for the next 16 KiB PTY read and UTF-8 expansion.
        self.pending_bytes >= PENDING_BYTES - 64 * 1024
    }

    pub(crate) fn history_dirty(&self) -> bool {
        self.meta.ended_at.is_none() && (self.checkpoint || !self.pending_output.is_empty())
    }

    // Called with the per-terminal writer locked. Output arriving while the
    // batch is on disk belongs to the next batch, including after a rotation.
    pub(crate) fn needs_checkpoint(&self) -> bool {
        self.checkpoint
    }

    pub(crate) fn take_history(
        &mut self,
        force: bool,
        lines: usize,
        rows: crate::emulation::HistoryRows,
    ) -> Option<HistoryBatch> {
        if self.meta.ended_at.is_some() || (!force && !self.history_dirty()) {
            return None;
        }
        self.pending_bytes = 0;
        if !force && !self.checkpoint {
            return Some(HistoryBatch::Append(std::mem::take(
                &mut self.pending_output,
            )));
        }
        self.checkpoint = false;
        self.pending_output.clear();
        let export = rows.export(&self.emulator, lines);
        let cwd = self.meta.cwd.clone();
        Some(HistoryBatch::Checkpoint(Box::new(move || {
            let mut snapshot = export();
            snapshot.cwd.get_or_insert(cwd);
            snapshot
        })))
    }

    pub(crate) fn retry_checkpoint(&mut self) {
        self.checkpoint = true;
    }

    pub fn kill(&mut self) {
        if self.killing.is_none() {
            #[cfg(unix)]
            self.pty.signal(libc::SIGHUP);
            #[cfg(windows)]
            self.pty.signal(FORCE_KILL);
            self.killing = Some(Instant::now() + Duration::from_secs(3));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_time_is_current_even_when_the_roster_is_unchanged() {
        let mut clock = SubagentObservation::default();
        clock.observe(&BTreeMap::new(), None, &BTreeMap::new(), 10);
        let before = now_ms();
        clock.observe(&BTreeMap::new(), None, &BTreeMap::new(), before);
        let info = json!(TerminalTimes::snapshot(clock.at_ms));
        assert_eq!(info["observedAtMs"], 10);
        let now = info["daemonNowMs"].as_u64().unwrap();
        assert!((before..=now_ms()).contains(&now));
        assert!(now > clock.at_ms);
    }

    #[test]
    fn repeated_process_and_osc_samples_keep_the_roster_clock() {
        let mut clock = SubagentObservation::default();
        let hooks = BTreeMap::new();
        let options = BTreeMap::new();
        clock.observe(&hooks, None, &options, 10);
        clock.observe(&hooks, None, &options, 20);
        assert_eq!(clock.at_ms, 10);

        let nested = json!([{"pid": 42, "agent": "codex", "command": "codex exec"}]);
        let start = Instant::now();
        let next = start + Duration::from_millis(1);
        clock.observe_processes(&nested, start, 30);
        clock.observe_processes(&nested, next, 40);
        assert_eq!(clock.at_ms, 30);
        let mut status =
            json!({"children":[{"id":"a","state":"working"},{"id":"b","state":"blocked"}]});
        clock.observe_children(Some(&status), 50);
        status["observedAt"] = json!(60);
        status["children"].as_array_mut().unwrap().reverse();
        clock.observe_children(Some(&status), 60);
        assert_eq!(clock.at_ms, 50);
        status["children"][0]["progress"] = json!(15);
        clock.observe_children(Some(&status), 70);
        assert_eq!(clock.at_ms, 70);
        clock.observe_processes(&Value::Null, next, 80);
        clock.observe_processes(&nested, start, 85);
        clock.observe(&hooks, Some(&status), &options, 90);
        assert_eq!(clock.at_ms, 80);
        clock.observe_children(None, 100);
        clock.observe(&hooks, None, &options, 110);
        assert_eq!(clock.at_ms, 100);
    }

    #[test]
    fn hook_silence_can_expire_while_osc_children_stay_unchanged() {
        let mut clock = SubagentObservation::default();
        let hooks = BTreeMap::new();
        let options = BTreeMap::from([("@moshi_ts".into(), "1.5".into())]);
        let status = json!({"state":"done","children":[{"id":"child","state":"working"}]});
        clock.observe_children(Some(&status), 2000);
        for now in [2000, 13_499, 13_500, 20_000] {
            clock.observe(&hooks, Some(&status), &options, now);
            assert_eq!(clock.at_ms, if now < 13_500 { 2000 } else { 13_500 });
        }
    }
}
