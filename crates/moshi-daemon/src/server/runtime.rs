//! The registry owns stable handles. Never wait for a terminal or its disk
//! writers while holding Server.state. A terminal may briefly re-enter the
//! registry to validate a lease or publish an attachment.
use super::{Server, screen::ScreenState};
use crate::session::Session;
use crate::transport::{Stream, event};
use serde_json::{Value, json};
use std::ops::{Deref, DerefMut};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

pub(super) struct Terminal {
    inner: Mutex<Runtime>,
    pub identity: crate::protocol::Lineage,
    pub pid: u32,
    pub adopted_at: Option<Instant>,
    pub history_progress: std::sync::Condvar,
    // Serialize record persistence with hook, resume and cleanup operations.
    pub resume_io: Mutex<()>,
}

impl Terminal {
    pub fn new(session: Session) -> Self {
        Self {
            identity: session.identity.clone(),
            pid: session.pty.pid,
            #[cfg(unix)]
            adopted_at: session.pty.adopted_start.map(|_| Instant::now()),
            #[cfg(windows)]
            adopted_at: None,
            inner: Mutex::new(Runtime {
                session,
                screen: ScreenState::default(),
                subscribers: Arc::default(),
                pending: Vec::new(),
                closed: false,
                history_queued: false,
                history_again: false,
            }),
            resume_io: Mutex::new(()),
            history_progress: Default::default(),
        }
    }

    pub fn descriptor(&self, id: &str) -> crate::protocol::TerminalIdentity {
        crate::protocol::TerminalIdentity {
            id: id.into(),
            pid: self.pid,
            lineage: self.identity.clone(),
        }
    }

    pub fn verify(&self, id: &str, payload: &Value) -> crate::protocol::Result<()> {
        if ["expectedLineageId", "expectedGeneration", "expectedPid"]
            .iter()
            .any(|k| payload.get(k).is_some())
            && !self.descriptor(id).matches(payload)
        {
            return Err(crate::protocol::Error::coded(
                "Terminal identity changed",
                "ESTALE",
            ));
        }
        Ok(())
    }

    pub fn lock(&self) -> MutexGuard<'_, Runtime> {
        self.inner.lock().unwrap()
    }
}

pub(super) struct Runtime {
    pub session: Session,
    pub screen: ScreenState,
    pub subscribers: Arc<[Subscriber]>,
    pending: Vec<Replay>,
    pub closed: bool,
    pub history_queued: bool,
    pub history_again: bool,
}

impl Deref for Runtime {
    type Target = Session;
    fn deref(&self) -> &Session {
        &self.session
    }
}
impl DerefMut for Runtime {
    fn deref_mut(&mut self) -> &mut Session {
        &mut self.session
    }
}

#[derive(Clone)]
pub(super) struct Subscriber {
    pub generation: u64,
    pub stream: Arc<Stream>,
    pub enabled: bool,
    pub final_viewport: bool,
}

// Only in-flight attaches need a journal. A view can share a stream with
// earlier views, so defer that stream's live delivery until the barrier rather
// than replaying bytes already visible to another view.
const REPLAY_BYTES: usize = 1024 * 1024;
const REPLAY_TIME: Duration = Duration::from_millis(250);

struct Replay {
    generation: u64,
    cut: u64,
    stream: Arc<Stream>,
    was_live: bool,
    started: Instant,
    bytes: usize,
    events: Vec<(u64, Delta)>,
}

#[derive(Clone)]
pub(super) enum Delta {
    Data(Arc<str>, usize),
    Shell(Arc<Value>),
    Broadcast(Arc<Value>, usize),
}

impl Delta {
    fn cost(&self) -> usize {
        256 + match self {
            Self::Data(data, units) => data.len().max(units * 2),
            Self::Shell(frame) => frame["shell"]["path"].as_str().map_or(0, str::len),
            Self::Broadcast(_, size) => *size,
        }
    }

    fn send(&self, stream: &Stream, id: &str, seq: u64) {
        match self {
            Self::Data(data, units) => stream.data_shared(id, seq, data, *units),
            Self::Shell(frame) if stream.authority => stream.control(id, seq, frame),
            Self::Shell(_) => {}
            Self::Broadcast(frame, _) => stream.control(id, seq, frame),
        }
    }
}

impl Replay {
    fn flush(self, id: &str, commit: bool) {
        for (seq, event) in self.events {
            // Unconditional controls also belong to clients that were not
            // subscribed before this attempt and whose cut was invalidated.
            if commit || self.was_live || matches!(event, Delta::Broadcast(..)) {
                event.send(&self.stream, id, seq);
            }
        }
    }
}

impl Runtime {
    pub fn next_seq(&mut self) -> u64 {
        self.stream_seq += 1;
        self.stream_seq
    }

    pub fn set_subscriber(&mut self, generation: u64, stream: Option<Arc<Stream>>, enabled: bool) {
        self.pending.retain(|p| p.generation != generation);
        let mut next: Vec<_> = self
            .subscribers
            .iter()
            .filter(|s| s.generation != generation)
            .cloned()
            .collect();
        if let Some(stream) = stream {
            next.push(Subscriber {
                generation,
                stream,
                enabled,
                final_viewport: self
                    .subscribers
                    .iter()
                    .any(|s| s.generation == generation && s.final_viewport),
            });
        }
        self.subscribers = next.into();
    }

    pub fn wants_output(&self) -> bool {
        !self.pending.is_empty() || self.subscribers.iter().any(|s| s.enabled)
    }

    pub fn wants_shell(&self) -> bool {
        self.pending.iter().any(|p| p.stream.authority)
            || self
                .subscribers
                .iter()
                .any(|s| s.enabled && s.stream.authority)
    }

    pub fn start_replay(&mut self, generation: u64, stream: Arc<Stream>, cut: u64) {
        let was_live = self
            .subscribers
            .iter()
            .any(|s| s.generation == generation && s.enabled);
        self.pending.push(Replay {
            generation,
            stream,
            cut,
            was_live,
            started: Instant::now(),
            bytes: 0,
            events: Vec::new(),
        });
    }

    pub fn replay_ready(&self, cut: u64) -> bool {
        self.pending
            .iter()
            .any(|p| p.cut == cut && (p.events.is_empty() || p.started.elapsed() < REPLAY_TIME))
    }

    pub fn finish_replay(&mut self, cut: u64, commit: bool) {
        if let Some(index) = self.pending.iter().position(|p| p.cut == cut) {
            self.pending.swap_remove(index).flush(&self.id, commit);
        }
    }

    pub fn invalidate_cuts(&mut self) {
        for pending in self.pending.drain(..) {
            pending.flush(&self.session.id, false);
        }
    }

    fn buffer(&mut self, seq: u64, event: &Delta) {
        let id = &self.session.id;
        let mut index = 0;
        while index < self.pending.len() {
            let pending = &mut self.pending[index];
            pending.bytes += event.cost();
            if pending.bytes > REPLAY_BYTES || pending.started.elapsed() >= REPLAY_TIME {
                self.pending.swap_remove(index).flush(id, false);
                continue;
            }
            pending.events.push((seq, event.clone()));
            index += 1;
        }
    }

    pub fn deliver(&mut self, event: Delta) {
        let seq = self.next_seq();
        self.buffer(seq, &event);
        for subscriber in self.subscribers.iter().filter(|s| s.enabled) {
            if !self
                .pending
                .iter()
                .any(|p| p.generation == subscriber.generation)
            {
                event.send(&subscriber.stream, &self.id, seq);
            }
        }
    }

    pub fn broadcast(&mut self, server: &Server, frame: &Value) {
        let seq = self.next_seq();
        if !self.pending.is_empty() {
            let bytes = crate::protocol::encoded_len(frame).unwrap_or(REPLAY_BYTES);
            self.buffer(seq, &Delta::Broadcast(Arc::new(frame.clone()), bytes));
        }
        let streams = Arc::clone(&server.audience.lock().unwrap());
        for stream in streams.iter() {
            if !self.pending.iter().any(|p| Arc::ptr_eq(&p.stream, stream)) {
                stream.control(&self.id, seq, frame);
            }
        }
    }

    pub fn broadcast_options(&mut self, server: &Server) {
        let mut frame = event(&self.id, "options");
        frame["options"] = json!(self.options);
        self.broadcast(server, &frame);
    }

    pub fn broadcast_roster(&mut self, server: &Server) {
        let mut frame = event(&self.id, "subagents");
        let (observed_at, subagents) = self.subagent_snapshot();
        frame["subagents"] = subagents;
        frame["observedAtMs"] = json!(observed_at);
        self.broadcast(server, &frame);
    }
}
