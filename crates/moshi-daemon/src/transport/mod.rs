use crate::endpoint::PeerStream;
use crate::protocol::{
    self,
    stream_v2::{self, Kind},
};
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::io::{self, Write};
use std::net::Shutdown;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

const SLICE_UNITS: usize = 64 * 1024;
const FAST_UNITS: usize = 512;
const FAST_COOLDOWN: Duration = Duration::from_millis(4);
const BATCH_WINDOW: Duration = Duration::from_millis(2);
const HIGH_WATER: usize = 128 * 1024;
const LOW_WATER: usize = 32 * 1024;
const MAX_BACKLOG: usize = 4 * 1024 * 1024;
// Keep space for other sessions, small interactive writes and recovery controls.
const SESSION_BACKLOG: usize = MAX_BACKLOG / 4;
const DATA_BACKLOG: usize = MAX_BACKLOG - 256 * 1024;
const BULK_BACKLOG: usize = DATA_BACKLOG - HIGH_WATER;
const PRIORITY_BURST: usize = 3;
const STALL: Duration = Duration::from_secs(10);
const WRITE_STALL: Duration = Duration::from_secs(30);
const ENTRY_COST: usize = 256;

enum Event {
    Data(DataPayload),
    Control(Vec<u8>),
    Binary(Kind, Vec<u8>),
}

/// A PTY chunk is shared by every subscriber. Coalescing appends Arc pointers and never copies
/// the UTF-8 payload. Binary frames copy directly into the reusable wire buffer.
struct DataPayload {
    chunks: Vec<Arc<str>>,
    bytes: usize,
    utf16_units: usize,
}

impl DataPayload {
    fn new(data: &Arc<str>, utf16_units: usize) -> Self {
        Self {
            chunks: vec![Arc::clone(data)],
            bytes: data.len(),
            utf16_units,
        }
    }

    fn append(&mut self, data: &Arc<str>, utf16_units: usize) {
        self.chunks.push(Arc::clone(data));
        self.bytes += data.len();
        self.utf16_units += utf16_units;
    }

    fn cost(&self) -> usize {
        self.bytes.max(2 * self.utf16_units) + self.chunks.len() * std::mem::size_of::<Arc<str>>()
    }

    fn joined(&self) -> String {
        if self.chunks.len() == 1 {
            return self.chunks[0].to_string();
        }
        let mut joined = String::with_capacity(self.bytes);
        for chunk in &self.chunks {
            joined.push_str(chunk);
        }
        joined
    }
}

struct Entry {
    session: String,
    stream_seq: u64,
    event: Event,
}

impl Entry {
    fn cost(&self) -> usize {
        ENTRY_COST
            + match &self.event {
                Event::Data(data) => data.cost(),
                Event::Control(data) | Event::Binary(_, data) => data.len(),
            }
    }
}

#[derive(Default)]
struct SessionQueue {
    entries: VecDeque<Entry>,
    // Charge each entry through completion of write_all, including in-flight bytes.
    bytes: usize,
    inflight: usize,
    pressure: Option<Instant>,
    ready_at: Option<Instant>,
    last_fast: Option<Instant>,
    attached: bool,
    gapped: bool,
}

impl SessionQueue {
    fn update_pressure(&mut self) {
        if self.bytes >= HIGH_WATER {
            self.pressure.get_or_insert_with(Instant::now);
        } else if self.bytes <= LOW_WATER {
            self.pressure = None;
        }
    }

    fn idle(&self) -> bool {
        self.bytes == 0 && !self.attached && !self.gapped
    }
}

#[derive(Default)]
struct Queue {
    sessions: HashMap<String, SessionQueue>,
    // Exactly one slot per nonempty session. A control cannot overtake its own data.
    active: VecDeque<String>,
    bytes: usize,
    priority_run: usize,
    closed: bool,
}

impl Queue {
    fn lane(&mut self, id: &str) -> &mut SessionQueue {
        if !self.sessions.contains_key(id) {
            self.sessions.insert(id.to_owned(), SessionQueue::default());
        }
        self.sessions.get_mut(id).unwrap()
    }

    fn enqueue(&mut self, entry: Entry, fast: bool) {
        let cost = entry.cost();
        let lane = self.lane(&entry.session);
        let activate = lane.entries.is_empty();
        let now = Instant::now();
        if let Event::Data(data) = &entry.event {
            if activate {
                let fast = fast
                    && data.utf16_units <= FAST_UNITS
                    && lane.inflight == 0
                    && lane
                        .last_fast
                        .is_none_or(|at| now.duration_since(at) >= FAST_COOLDOWN);
                lane.ready_at = Some(if fast { now } else { now + BATCH_WINDOW });
                if fast {
                    lane.last_fast = Some(now);
                }
            }
        } else {
            lane.ready_at = Some(now);
        }
        lane.bytes += cost;
        lane.update_pressure();
        lane.entries.push_back(entry);
        if activate {
            let id = lane.entries.front().unwrap().session.clone();
            self.active.push_back(id);
        }
        self.bytes += cost;
    }

    fn clear_data(&mut self, id: &str) {
        let Some(lane) = self.sessions.get_mut(id) else {
            return;
        };
        let before = lane.bytes;
        lane.entries
            .retain(|entry| !matches!(entry.event, Event::Data(..)));
        lane.bytes = lane.inflight + lane.entries.iter().map(Entry::cost).sum::<usize>();
        self.bytes -= before - lane.bytes;
        lane.update_pressure();
        if lane.entries.is_empty() {
            self.active.retain(|sid| sid != id);
            lane.ready_at = None;
        }
        if lane.idle() {
            self.sessions.remove(id);
        }
    }

    fn capacity(&self, id: &str) -> Capacity {
        if self.closed {
            return Capacity::Closed;
        }
        match self.sessions.get(id) {
            Some(lane) if lane.gapped => Capacity::Gapped,
            Some(lane) if lane.pressure.is_some_and(|at| at.elapsed() < STALL) => {
                Capacity::Saturated
            }
            _ => Capacity::Ready,
        }
    }

    // Prefer control and small interactive heads, then force a round-robin turn.
    // A delayed bulk batch never sleeps on behalf of another ready session.
    fn next(&mut self, now: Instant) -> Result<Entry, Option<Duration>> {
        let mut delay = None;
        let mut first = None;
        let mut priority = None;
        for (index, id) in self.active.iter().enumerate() {
            let lane = &self.sessions[id];
            if let Some(wait) = lane.ready_at.and_then(|at| at.checked_duration_since(now))
                && !wait.is_zero()
            {
                delay = Some(delay.map_or(wait, |d: Duration| d.min(wait)));
                continue;
            }
            first.get_or_insert(index);
            if self.priority_run == PRIORITY_BURST {
                break;
            }
            if !matches!(&lane.entries[0].event, Event::Data(data) if data.utf16_units > FAST_UNITS)
            {
                priority = Some(index);
                break;
            }
        }
        let index = priority.or(first).ok_or(delay)?;
        self.priority_run = if priority.is_some() {
            self.priority_run + 1
        } else {
            0
        };
        let id = self.active.remove(index).unwrap();
        let lane = self.sessions.get_mut(&id).unwrap();
        let entry = lane.entries.pop_front().unwrap();
        lane.inflight += entry.cost();
        lane.ready_at = None;
        if !lane.entries.is_empty() {
            self.active.push_back(id);
        }
        Ok(entry)
    }

    fn complete(&mut self, entries: &[Entry]) {
        if self.closed {
            return;
        }
        for entry in entries {
            let lane = self.sessions.get_mut(&entry.session).unwrap();
            let cost = entry.cost();
            lane.inflight -= cost;
            lane.bytes -= cost;
            self.bytes -= cost;
            lane.update_pressure();
            if lane.idle() {
                self.sessions.remove(&entry.session);
            }
        }
    }
}

pub struct Stream {
    socket: PeerStream,
    queue: Mutex<Queue>,
    changed: Condvar,
    fast: bool,
    pub binary: bool,
    pub authority: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Capacity {
    Ready,
    Saturated,
    Gapped,
    Closed,
}

impl Stream {
    pub fn new(socket: PeerStream, binary: bool, authority: bool) -> Self {
        Self {
            socket,
            binary,
            authority,
            queue: Mutex::new(Queue::default()),
            changed: Condvar::new(),
            fast: std::env::var("MOSHI_DISABLE_FASTPATH").as_deref() != Ok("1"),
        }
    }

    #[cfg(test)]
    pub fn data(&self, session: &str, stream_seq: u64, data: &str) {
        let data: Arc<str> = Arc::from(data);
        let units = data.encode_utf16().count();
        self.data_shared(session, stream_seq, &data, units);
    }

    pub(crate) fn data_shared(
        &self,
        session: &str,
        stream_seq: u64,
        data: &Arc<str>,
        units: usize,
    ) {
        let mut queue = self.queue.lock().unwrap();
        if queue.closed || data.is_empty() {
            return;
        }
        let cost = ENTRY_COST + data.len().max(units * 2) + std::mem::size_of::<Arc<str>>();
        if !self.admit_output(&mut queue, session, stream_seq, cost, units <= FAST_UNITS) {
            return;
        }
        let lane = queue.lane(session);
        if let Some(entry) = lane.entries.back_mut()
            && let Event::Data(previous) = &mut entry.event
            && previous.utf16_units + units <= SLICE_UNITS
        {
            let old_cost = previous.cost();
            previous.append(data, units);
            entry.stream_seq = stream_seq;
            let delta = previous.cost() - old_cost;
            lane.bytes += delta;
            lane.update_pressure();
            queue.bytes += delta;
        } else {
            queue.enqueue(
                Entry {
                    session: session.to_owned(),
                    stream_seq,
                    event: Event::Data(DataPayload::new(data, units)),
                },
                self.fast,
            );
        }
        self.changed.notify_all();
    }

    // Shell events share the PTY's pressure and gap state. A stream of bells
    // must not consume the reserved capacity for barriers or another session.
    fn admit_output(
        &self,
        queue: &mut Queue,
        session: &str,
        stream_seq: u64,
        cost: usize,
        small: bool,
    ) -> bool {
        let total = queue.bytes;
        let lane = queue.lane(session);
        if lane.gapped {
            return false;
        }
        let limit = if small && lane.bytes < LOW_WATER {
            DATA_BACKLOG
        } else {
            BULK_BACKLOG
        };
        if lane.bytes + cost > SESSION_BACKLOG
            || total + cost > limit
            || lane.pressure.is_some_and(|at| at.elapsed() >= STALL)
        {
            lane.gapped = true;
            queue.clear_data(session);
            self.push_control(queue, session, stream_seq, &event(session, "dataGap"));
            return false;
        }
        true
    }

    fn push_control(&self, queue: &mut Queue, session: &str, stream_seq: u64, control: &Value) {
        if let Some(entry) = self.encode_control(session, stream_seq, control) {
            self.push(queue, entry);
        }
    }

    fn encode_control(&self, session: &str, stream_seq: u64, control: &Value) -> Option<Entry> {
        let bytes = if self.binary {
            serde_json::to_vec(control).map_err(io::Error::from)
        } else {
            protocol::encode(control)
        };
        let bytes = match bytes {
            Ok(bytes) => bytes,
            Err(error) => {
                eprintln!("warning: dropped daemon stream control frame: {error}");
                return None;
            }
        };
        let event = if self.binary {
            Event::Binary(Kind::ControlJson, bytes)
        } else {
            Event::Control(bytes)
        };
        Some(Entry {
            session: session.to_owned(),
            stream_seq,
            event,
        })
    }

    fn push(&self, queue: &mut Queue, entry: Entry) {
        if queue.closed || queue.bytes + entry.cost() > MAX_BACKLOG {
            self.close_queue(queue);
            return;
        }
        queue.enqueue(entry, false);
        self.changed.notify_all();
    }

    pub fn control(&self, session: &str, stream_seq: u64, control: &Value) {
        let Some(entry) = self.encode_control(session, stream_seq, control) else {
            return;
        };
        let mut queue = self.queue.lock().unwrap();
        if queue.closed
            || (control["event"] == "shell"
                && !self.admit_output(&mut queue, session, stream_seq, entry.cost(), false))
        {
            return;
        }
        // Closed is broadcast even to detached viewers. Release cooldown and gap
        // state after the last ordered frame so a reused id starts clean.
        if control["event"] == "closed"
            && let Some(lane) = queue.sessions.get_mut(session)
        {
            lane.attached = false;
            lane.gapped = false;
        }
        self.push(&mut queue, entry);
    }

    pub fn attach(
        &self,
        session: &str,
        stream_seq: u64,
        attachment: Option<&str>,
        generation: u64,
    ) {
        let mut queue = self.queue.lock().unwrap();
        self.barrier(
            &mut queue, session, stream_seq, attachment, generation, true,
        );
    }

    // The registry remains locked through both frames. No subscription is
    // installed, so this lane can be reclaimed immediately after the exit.
    pub fn replay_final_exit(
        &self,
        session: &str,
        seq: u64,
        attachment: Option<&str>,
        generation: u64,
        exit: &Value,
    ) {
        let mut queue = self.queue.lock().unwrap();
        self.barrier(
            &mut queue,
            session,
            seq.saturating_sub(1),
            attachment,
            generation,
            false,
        );
        self.push_control(&mut queue, session, seq, exit);
    }

    fn barrier(
        &self,
        queue: &mut Queue,
        session: &str,
        stream_seq: u64,
        attachment: Option<&str>,
        generation: u64,
        attached: bool,
    ) {
        let lane = queue.lane(session);
        lane.gapped = false;
        lane.attached = attached;
        if let Some(attachment) = attachment {
            let barrier = json!({"attachmentId": attachment, "generation": generation, "snapshotSeq": stream_seq});
            if self.binary {
                self.push(
                    queue,
                    Entry {
                        session: session.to_owned(),
                        stream_seq,
                        event: Event::Binary(
                            Kind::AttachBarrier,
                            serde_json::to_vec(&barrier).unwrap(),
                        ),
                    },
                );
            } else {
                let mut marker = event(session, "attached");
                marker["attachmentId"] = json!(attachment);
                if self.authority {
                    marker["generation"] = barrier["generation"].clone();
                    marker["snapshotSeq"] = barrier["snapshotSeq"].clone();
                }
                self.push_control(queue, session, stream_seq, &marker);
            }
        } else {
            queue.clear_data(session);
        }
    }

    pub fn detach(&self, session: &str) {
        let mut queue = self.queue.lock().unwrap();
        if let Some(lane) = queue.sessions.get_mut(session) {
            lane.gapped = false;
            lane.attached = false;
        }
        queue.clear_data(session);
        self.changed.notify_all();
    }

    pub fn wait_for_capacity(&self, session: &str) -> bool {
        let queue = self.queue.lock().unwrap();
        if queue.capacity(session) == Capacity::Saturated {
            let (queue, _) = self
                .changed
                .wait_timeout(queue, Duration::from_millis(25))
                .unwrap();
            return queue.capacity(session) == Capacity::Saturated;
        }
        false
    }

    pub(crate) fn capacity(&self, session: &str) -> Capacity {
        self.queue.lock().unwrap().capacity(session)
    }

    pub fn write_loop(&self) -> io::Result<()> {
        let mut socket = &self.socket;
        socket.set_write_timeout(Some(WRITE_STALL))?;
        let mut batch = Vec::new();
        let mut entries = Vec::new();
        loop {
            batch.clear();
            entries.clear();
            let mut pending = 0;
            let mut queue = self.queue.lock().unwrap();
            while pending < HIGH_WATER {
                if queue.closed {
                    return Ok(());
                }
                match queue.next(Instant::now()) {
                    Ok(entry) => {
                        pending += entry.cost();
                        entries.push(entry);
                    }
                    Err(_) if !entries.is_empty() => break,
                    Err(Some(delay)) => queue = self.changed.wait_timeout(queue, delay).unwrap().0,
                    Err(None) => queue = self.changed.wait(queue).unwrap(),
                }
            }
            drop(queue);
            for entry in &entries {
                let start = batch.len();
                let encoded = match &entry.event {
                    Event::Data(data) if self.binary => stream_v2::encode_header(
                        Kind::Data,
                        &entry.session,
                        entry.stream_seq,
                        data.bytes,
                        &mut batch,
                    )
                    .map(|()| {
                        for chunk in &data.chunks {
                            batch.extend_from_slice(chunk.as_bytes());
                        }
                    }),
                    Event::Data(data) => {
                        let mut frame = event(&entry.session, "data");
                        frame["data"] = Value::String(data.joined());
                        protocol::encode(&frame).map(|line| batch.extend(line))
                    }
                    Event::Control(frame) => {
                        batch.extend_from_slice(frame);
                        Ok(())
                    }
                    Event::Binary(kind, payload) => stream_v2::encode(
                        *kind,
                        &entry.session,
                        entry.stream_seq,
                        payload,
                        &mut batch,
                    ),
                };
                if let Err(error) = encoded {
                    batch.truncate(start);
                    eprintln!("warning: dropped daemon stream frame: {error}");
                }
            }
            socket.write_all(&batch)?;
            self.queue.lock().unwrap().complete(&entries);
            self.changed.notify_all();
        }
    }

    pub fn drained(&self) -> bool {
        self.queue.lock().unwrap().bytes == 0
    }

    pub fn close(&self) {
        self.close_queue(&mut self.queue.lock().unwrap());
    }

    fn close_queue(&self, queue: &mut Queue) {
        queue.closed = true;
        queue.sessions.clear();
        queue.active.clear();
        queue.bytes = 0;
        let _ = self.socket.shutdown(Shutdown::Both);
        self.changed.notify_all();
    }
}

pub fn event(session: &str, name: &str) -> Value {
    json!({ "type": "event", "event": name, "sessionId": session })
}

pub fn is_timeout(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_shot_exit_barriers_release_every_lane() {
        for binary in [false, true] {
            let (server, _peer) = PeerStream::pair().unwrap();
            let stream = Stream::new(server, binary, true);
            for n in 0..100 {
                let id = format!("exit-{n}");
                stream.replay_final_exit(&id, 42, Some("view"), 2, &event(&id, "exit"));
                let mut queue = stream.queue.lock().unwrap();
                let barrier = queue.next(Instant::now()).unwrap();
                let exit = queue.next(Instant::now()).unwrap();
                assert_eq!((barrier.stream_seq, exit.stream_seq), (41, 42));
                queue.complete(&[barrier, exit]);
                assert!(queue.sessions.is_empty());
            }
        }
    }

    #[test]
    fn peer_read_timeout_is_recognized() {
        use std::io::Read;

        let (mut server, _peer) = PeerStream::pair().unwrap();
        server
            .set_read_timeout(Some(Duration::from_millis(10)))
            .unwrap();
        let error = server.read(&mut [0]).unwrap_err();
        assert!(is_timeout(&error), "{error}");
    }

    #[test]
    fn batch_budget_preserves_unicode_and_the_attach_and_exit_order() {
        let (server, _) = PeerStream::pair().unwrap();
        let stream = Stream::new(server, false, false);
        stream.data("term", 1, "😺");
        stream.data("term", 2, "字");
        stream.attach("term", 3, Some("attach"), 1);
        stream.data("term", 4, "tail");
        stream.control("term", 5, &event("term", "exit"));
        let queue = stream.queue.lock().unwrap();
        let queue = &queue.sessions["term"];
        assert_eq!(
            queue
                .entries
                .iter()
                .map(|entry| entry.stream_seq)
                .collect::<Vec<_>>(),
            [2, 3, 4, 5]
        );
        assert!(
            matches!(&queue.entries[0].event, Event::Data(text) if text.joined() == "😺字" && text.utf16_units == 3)
        );
        assert!(
            matches!(&queue.entries[2].event, Event::Data(text) if text.joined() == "tail" && text.utf16_units == 4)
        );
    }

    #[test]
    fn binary_gap_uses_the_same_queue_as_the_replacement_cut_and_exit() {
        let (server, mut peer) = PeerStream::pair().unwrap();
        peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let stream = std::sync::Arc::new(Stream::new(server, true, true));
        stream.data("term", 1, "stale");
        stream.queue.lock().unwrap().lane("term").pressure = Some(Instant::now() - STALL);
        stream.data("term", 2, "dropped");
        stream.data("term", 3, "also dropped");
        stream.attach("term", 4, Some("replacement"), 11);
        stream.data("term", 5, "new data");
        stream.control("term", 6, &event("term", "exit"));

        let writer = std::sync::Arc::clone(&stream);
        let thread = std::thread::spawn(move || writer.write_loop());
        let frames: Vec<_> = (0..4)
            .map(|_| stream_v2::read(&mut peer).unwrap().unwrap())
            .collect();
        stream.close();
        thread.join().unwrap().unwrap();
        assert_eq!(
            frames
                .iter()
                .map(|frame| (frame.kind, frame.seq))
                .collect::<Vec<_>>(),
            [
                (Kind::ControlJson, 2),
                (Kind::AttachBarrier, 4),
                (Kind::Data, 5),
                (Kind::ControlJson, 6)
            ]
        );
        let gap: Value = serde_json::from_slice(&frames[0].payload).unwrap();
        assert_eq!(gap["event"], "dataGap");
        let barrier: Value = serde_json::from_slice(&frames[1].payload).unwrap();
        assert_eq!(
            barrier,
            json!({"generation":11, "attachmentId":"replacement", "snapshotSeq":4})
        );
        assert_eq!(frames[2].payload, b"new data");
        let exit: Value = serde_json::from_slice(&frames[3].payload).unwrap();
        assert_eq!(exit["event"], "exit");
    }

    #[test]
    fn oversized_binary_control_is_dropped_without_interrupting_output() {
        let (server, mut peer) = PeerStream::pair().unwrap();
        peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let stream = std::sync::Arc::new(Stream::new(server, true, true));
        stream.data("term", 1, "before");
        let oversized = "x".repeat(Kind::ControlJson.max_payload());
        stream.control("term", 2, &json!({ "oversized": oversized }));
        stream.data("term", 3, "after");

        let writer = std::sync::Arc::clone(&stream);
        let thread = std::thread::spawn(move || writer.write_loop());
        let frames = (0..2)
            .map(|_| stream_v2::read(&mut peer).unwrap().unwrap())
            .collect::<Vec<_>>();
        stream.close();
        thread.join().unwrap().unwrap();
        assert_eq!(frames[0].seq, 1);
        assert_eq!(frames[0].payload, b"before");
        assert_eq!(frames[1].seq, 3);
        assert_eq!(frames[1].payload, b"after");
    }

    #[test]
    fn stalled_producer_releases_into_one_gap_until_snapshot() {
        let (server, _) = PeerStream::pair().unwrap();
        let stream = Stream::new(server, false, false);
        stream.data("term", 1, "stale");
        stream.queue.lock().unwrap().lane("term").pressure = Some(Instant::now() - STALL);
        assert!(!stream.wait_for_capacity("term"));
        stream.data("term", 2, "dropped");
        stream.data("term", 3, "also dropped");
        {
            let queue = stream.queue.lock().unwrap();
            let queue = &queue.sessions["term"];
            assert_eq!(queue.entries.len(), 1);
            assert!(
                matches!(&queue.entries[0].event, Event::Control(line) if line.windows(7).any(|s| s == b"dataGap"))
            );
        }
        stream.attach("term", 4, Some("new-snapshot"), 1);
        stream.data("term", 5, "live");
        let queue = stream.queue.lock().unwrap();
        let queue = &queue.sessions["term"];
        assert_eq!(queue.entries.len(), 3);
        assert!(
            matches!(&queue.entries[2].event, Event::Data(text) if text.joined() == "live" && text.utf16_units == 4)
        );
    }

    #[test]
    fn a_slow_stream_gaps_without_blocking_a_healthy_stream() {
        let (slow_socket, _) = PeerStream::pair().unwrap();
        let (healthy_socket, _) = PeerStream::pair().unwrap();
        let slow = Stream::new(slow_socket, false, false);
        let healthy = Stream::new(healthy_socket, false, false);
        let payload: Arc<str> = Arc::from("live output 😺");
        let units = payload.encode_utf16().count();

        slow.data_shared("term", 1, &payload, units);
        slow.queue.lock().unwrap().lane("term").pressure = Some(Instant::now() - STALL);
        slow.data_shared("term", 2, &payload, units);
        healthy.data_shared("term", 2, &payload, units);

        let slow_queue = slow.queue.lock().unwrap();
        assert!(slow_queue.sessions["term"].gapped);
        assert!(slow_queue.sessions["term"].entries.iter().any(|entry| {
            matches!(&entry.event, Event::Control(frame) if String::from_utf8_lossy(frame).contains("dataGap"))
        }));
        drop(slow_queue);
        let healthy_queue = healthy.queue.lock().unwrap();
        assert!(!healthy_queue.sessions["term"].gapped);
        assert!(healthy_queue.sessions["term"].entries.iter().any(|entry| {
            matches!(&entry.event, Event::Data(data) if data.joined() == "live output 😺")
        }));
        drop(healthy_queue);
        assert_eq!(slow.capacity("term"), Capacity::Gapped);
        assert_eq!(healthy.capacity("term"), Capacity::Ready);
    }

    #[test]
    fn saturated_session_does_not_delay_or_gap_another_on_the_same_stream() {
        let (socket, _) = PeerStream::pair().unwrap();
        let stream = Stream::new(socket, true, true);
        stream.data("bulk", 1, &"x".repeat(SLICE_UNITS));
        stream.data("bulk", 2, &"x".repeat(SLICE_UNITS));
        assert_eq!(stream.capacity("bulk"), Capacity::Saturated);
        assert_eq!(stream.capacity("edit"), Capacity::Ready);
        assert!(!stream.wait_for_capacity("edit"));
        stream.data("edit", 1, "a");
        stream.data("bulk", 3, "b");
        stream.data("edit", 2, "字");
        stream.control("other", 1, &event("other", "exit"));
        let mut queue = stream.queue.lock().unwrap();
        let now = Instant::now() + BATCH_WINDOW;
        let edit = queue.next(now).unwrap();
        assert_eq!(edit.session, "edit");
        assert!(matches!(&edit.event, Event::Data(data) if data.joined() == "a字"));
        let exit = queue.next(now).unwrap();
        assert_eq!(exit.session, "other");
        let bulk = queue.next(now).unwrap();
        assert_eq!(bulk.session, "bulk");
        queue.sessions.get_mut("bulk").unwrap().pressure = Some(Instant::now() - STALL);
        drop(queue);
        stream.data("edit", 3, "echo");
        stream.data("bulk", 4, "excess");
        assert_eq!(stream.capacity("bulk"), Capacity::Gapped);
        assert_eq!(stream.capacity("edit"), Capacity::Ready);
        stream.detach("bulk");
        let mut queue = stream.queue.lock().unwrap();
        queue.complete(&[edit, exit, bulk]);
        let mut rest = Vec::new();
        while let Ok(entry) = queue.next(Instant::now() + BATCH_WINDOW) {
            rest.push(entry);
        }
        assert_eq!(rest.len(), 2);
        assert!(
            rest.iter()
                .any(|e| e.session == "edit" && e.stream_seq == 3)
        );
        assert!(
            rest.iter()
                .any(|e| e.session == "bulk" && e.stream_seq == 4)
        );
        queue.complete(&rest);
        assert_eq!(queue.bytes, 0);
        assert!(queue.sessions.is_empty());
    }

    #[test]
    fn priority_is_bounded_and_bulk_queues_take_turns() {
        let (socket, _) = PeerStream::pair().unwrap();
        let stream = Stream::new(socket, true, true);
        for session in ["first", "second"] {
            for seq in 1..=2 {
                stream.data(session, seq, &"x".repeat(SLICE_UNITS));
            }
        }
        for seq in 1..=10 {
            stream.control("interactive", seq, &event("interactive", "shell"));
        }
        let mut queue = stream.queue.lock().unwrap();
        let now = Instant::now() + BATCH_WINDOW;
        for expected in ["first", "second"] {
            for _ in 0..PRIORITY_BURST {
                assert_eq!(queue.next(now).unwrap().session, "interactive");
            }
            assert_eq!(queue.next(now).unwrap().session, expected);
        }
    }

    #[test]
    fn backlog_reserves_capacity_for_a_new_interactive_session() {
        let (socket, _) = PeerStream::pair().unwrap();
        let stream = Stream::new(socket, true, true);
        let chunk: Arc<str> = Arc::from("x".repeat(SLICE_UNITS));
        for i in 0..32 {
            let id = i.to_string();
            stream.data_shared(&id, 1, &chunk, SLICE_UNITS);
        }
        assert_eq!(stream.capacity("31"), Capacity::Gapped);
        stream.data("interactive", 1, "typed");
        assert_eq!(stream.capacity("interactive"), Capacity::Ready);
        assert!(stream.queue.lock().unwrap().bytes <= MAX_BACKLOG);
    }

    #[test]
    fn bell_flood_cannot_exhaust_another_terminals_exit_reserve() {
        let (socket, _) = PeerStream::pair().unwrap();
        let stream = Stream::new(socket, true, true);
        let mut bell = event("bulk", "shell");
        bell["shell"] = json!({"kind": "bell"});
        for seq in 0..15_000 {
            stream.control("bulk", seq, &bell);
        }
        assert_eq!(stream.capacity("bulk"), Capacity::Gapped);
        assert_eq!(stream.capacity("edit"), Capacity::Ready);
        stream.control("edit", 1, &event("edit", "exit"));
        let mut queue = stream.queue.lock().unwrap();
        assert!(!queue.closed);
        let now = Instant::now() + BATCH_WINDOW;
        let _first = queue.next(now).unwrap();
        assert_eq!(queue.next(now).unwrap().session, "edit");
    }
}
