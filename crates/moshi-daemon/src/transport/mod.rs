use crate::endpoint::PeerStream;
use crate::protocol::{
    self,
    stream_v2::{self, Kind},
};
use serde_json::{Value, json};
use std::collections::{HashSet, VecDeque};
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
const STALL: Duration = Duration::from_secs(10);
const WRITE_STALL: Duration = Duration::from_secs(30);
const ENTRY_COST: usize = 256;

enum Event {
    Data(DataPayload),
    Control(Vec<u8>),
    Binary(Kind, Vec<u8>),
}

/// A PTY chunk is shared by every subscriber. Coalescing appends Arc pointers and never copies
/// the UTF-8 payload, while the writer performs one final join for the wire frame.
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
                Event::Data(data) => data.bytes.max(2 * data.utf16_units),
                Event::Control(data) | Event::Binary(_, data) => data.len(),
            }
    }
}

#[derive(Default)]
struct Queue {
    entries: VecDeque<Entry>,
    gapped: HashSet<String>,
    bytes: usize,
    inflight: usize,
    pressure: Option<Instant>,
    ready_at: Option<Instant>,
    last_fast: Option<Instant>,
    closed: bool,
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
        if queue.closed || queue.gapped.contains(session) || data.is_empty() {
            return;
        }
        if queue.bytes + queue.inflight + ENTRY_COST + data.len().max(units * 2) > MAX_BACKLOG
            || queue.pressure.is_some_and(|at| at.elapsed() >= STALL)
        {
            queue.gapped.insert(session.to_owned());
            queue.entries.retain(|entry| {
                entry.session != session || !matches!(entry.event, Event::Data(..))
            });
            queue.bytes = queue.entries.iter().map(Entry::cost).sum();
            self.push_control(&mut queue, session, stream_seq, &event(session, "dataGap"));
            return;
        }
        let previous = queue.entries.back_mut().and_then(|entry| {
            if entry.session == session
                && let Event::Data(previous) = &mut entry.event
                && previous.utf16_units + units <= SLICE_UNITS
            {
                let old_cost = previous.bytes.max(previous.utf16_units * 2);
                previous.append(data, units);
                entry.stream_seq = stream_seq;
                return Some(previous.bytes.max(previous.utf16_units * 2) - old_cost);
            }
            None
        });
        if let Some(delta) = previous {
            queue.bytes += delta;
        } else {
            let entry = Entry {
                session: session.to_owned(),
                stream_seq,
                event: Event::Data(DataPayload::new(data, units)),
            };
            queue.bytes += entry.cost();
            if queue.entries.is_empty() {
                let now = Instant::now();
                let fast = self.fast
                    && units <= FAST_UNITS
                    && queue.inflight == 0
                    && queue
                        .last_fast
                        .is_none_or(|last| now.duration_since(last) >= FAST_COOLDOWN);
                queue.ready_at = Some(if fast { now } else { now + BATCH_WINDOW });
                if fast {
                    queue.last_fast = Some(now);
                }
            }
            queue.entries.push_back(entry);
        }
        update_pressure(&mut queue);
        self.changed.notify_all();
    }

    fn push_control(&self, queue: &mut Queue, session: &str, stream_seq: u64, control: &Value) {
        let bytes = if self.binary {
            serde_json::to_vec(control).map_err(io::Error::from)
        } else {
            protocol::encode(control)
        };
        let bytes = match bytes {
            Ok(bytes) => bytes,
            Err(error) => {
                eprintln!("warning: dropped daemon stream control frame: {error}");
                return;
            }
        };
        let event = if self.binary {
            Event::Binary(Kind::ControlJson, bytes)
        } else {
            Event::Control(bytes)
        };
        self.push(
            queue,
            Entry {
                session: session.to_owned(),
                stream_seq,
                event,
            },
        );
    }

    fn push(&self, queue: &mut Queue, entry: Entry) {
        if queue.closed || queue.bytes + queue.inflight + entry.cost() > MAX_BACKLOG {
            self.close_queue(queue);
            return;
        }
        queue.bytes += entry.cost();
        queue.entries.push_back(entry);
        queue.ready_at = Some(Instant::now());
        update_pressure(queue);
        self.changed.notify_all();
    }

    pub fn control(&self, session: &str, stream_seq: u64, control: &Value) {
        let mut queue = self.queue.lock().unwrap();
        self.push_control(&mut queue, session, stream_seq, control);
    }

    pub fn attach(
        &self,
        session: &str,
        stream_seq: u64,
        attachment: Option<&str>,
        generation: u64,
    ) {
        let mut queue = self.queue.lock().unwrap();
        queue.gapped.remove(session);
        if let Some(attachment) = attachment {
            let barrier = json!({"attachmentId": attachment, "generation": generation, "snapshotSeq": stream_seq});
            if self.binary {
                self.push(
                    &mut queue,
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
                self.push_control(&mut queue, session, stream_seq, &marker);
            }
        } else {
            Self::clear_data(&mut queue, session);
        }
    }

    pub fn detach(&self, session: &str) {
        let mut queue = self.queue.lock().unwrap();
        queue.gapped.remove(session);
        Self::clear_data(&mut queue, session);
        self.changed.notify_all();
    }

    fn clear_data(queue: &mut Queue, session: &str) {
        queue
            .entries
            .retain(|entry| entry.session != session || !matches!(entry.event, Event::Data(..)));
        queue.bytes = queue.entries.iter().map(Entry::cost).sum();
        update_pressure(queue);
    }

    pub fn wait_for_capacity(&self, session: &str) -> bool {
        let queue = self.queue.lock().unwrap();
        if !queue.closed
            && queue.pressure.is_some_and(|at| at.elapsed() < STALL)
            && !queue.gapped.contains(session)
        {
            let (queue, _) = self
                .changed
                .wait_timeout(queue, Duration::from_millis(25))
                .unwrap();
            return !queue.closed
                && queue.pressure.is_some_and(|at| at.elapsed() < STALL)
                && !queue.gapped.contains(session);
        }
        false
    }

    pub(crate) fn capacity(&self, session: &str) -> Capacity {
        let queue = self.queue.lock().unwrap();
        if queue.closed {
            Capacity::Closed
        } else if queue.gapped.contains(session) {
            Capacity::Gapped
        } else if queue.pressure.is_some_and(|at| at.elapsed() < STALL) {
            Capacity::Saturated
        } else {
            Capacity::Ready
        }
    }

    pub fn write_loop(&self) -> io::Result<()> {
        let mut socket = &self.socket;
        socket.set_write_timeout(Some(WRITE_STALL))?;
        loop {
            let mut queue = self.queue.lock().unwrap();
            let mut entries = Vec::new();
            loop {
                if queue.closed {
                    return Ok(());
                }
                if queue.entries.is_empty() {
                    queue = self.changed.wait(queue).unwrap();
                } else if let Some(delay) = queue
                    .ready_at
                    .and_then(|at| at.checked_duration_since(Instant::now()))
                {
                    queue = self.changed.wait_timeout(queue, delay).unwrap().0;
                } else {
                    break;
                }
            }
            while let Some(entry) = queue.entries.pop_front() {
                let cost = entry.cost();
                queue.bytes -= cost;
                queue.inflight += cost;
                entries.push(entry);
                if queue.inflight >= HIGH_WATER {
                    break;
                }
            }
            queue.ready_at = None;
            drop(queue);
            let mut batch = Vec::new();
            for entry in entries {
                let start = batch.len();
                let encoded = match entry.event {
                    Event::Data(data) if self.binary => stream_v2::encode(
                        Kind::Data,
                        &entry.session,
                        entry.stream_seq,
                        data.joined().as_bytes(),
                        &mut batch,
                    ),
                    Event::Data(data) => {
                        let mut frame = event(&entry.session, "data");
                        frame["data"] = json!(data.joined());
                        protocol::encode(&frame).map(|line| batch.extend(line))
                    }
                    Event::Control(frame) => {
                        batch.extend(frame);
                        Ok(())
                    }
                    Event::Binary(kind, payload) => stream_v2::encode(
                        kind,
                        &entry.session,
                        entry.stream_seq,
                        &payload,
                        &mut batch,
                    ),
                };
                if let Err(error) = encoded {
                    batch.truncate(start);
                    eprintln!("warning: dropped daemon stream frame: {error}");
                }
            }
            socket.write_all(&batch)?;
            let mut queue = self.queue.lock().unwrap();
            queue.inflight = 0;
            update_pressure(&mut queue);
            self.changed.notify_all();
        }
    }

    pub fn drained(&self) -> bool {
        let queue = self.queue.lock().unwrap();
        queue.entries.is_empty() && queue.inflight == 0
    }

    pub fn close(&self) {
        self.close_queue(&mut self.queue.lock().unwrap());
    }

    fn close_queue(&self, queue: &mut Queue) {
        queue.closed = true;
        queue.entries.clear();
        let _ = self.socket.shutdown(Shutdown::Both);
        self.changed.notify_all();
    }
}

fn update_pressure(queue: &mut Queue) {
    let bytes = queue.bytes + queue.inflight;
    if bytes >= HIGH_WATER {
        queue.pressure.get_or_insert_with(Instant::now);
    } else if bytes <= LOW_WATER {
        queue.pressure = None;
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
        stream.queue.lock().unwrap().pressure = Some(Instant::now() - STALL);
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
        stream.queue.lock().unwrap().pressure = Some(Instant::now() - STALL);
        assert!(!stream.wait_for_capacity("term"));
        stream.data("term", 2, "dropped");
        stream.data("term", 3, "also dropped");
        {
            let queue = stream.queue.lock().unwrap();
            assert_eq!(queue.entries.len(), 1);
            assert!(
                matches!(&queue.entries[0].event, Event::Control(line) if line.windows(7).any(|s| s == b"dataGap"))
            );
        }
        stream.attach("term", 4, Some("new-snapshot"), 1);
        stream.data("term", 5, "live");
        let queue = stream.queue.lock().unwrap();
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
        slow.queue.lock().unwrap().pressure = Some(Instant::now() - STALL);
        slow.data_shared("term", 2, &payload, units);
        healthy.data_shared("term", 2, &payload, units);

        let slow_queue = slow.queue.lock().unwrap();
        assert!(slow_queue.gapped.contains("term"));
        assert!(slow_queue.entries.iter().any(|entry| {
            matches!(&entry.event, Event::Control(frame) if String::from_utf8_lossy(frame).contains("dataGap"))
        }));
        drop(slow_queue);
        let healthy_queue = healthy.queue.lock().unwrap();
        assert!(!healthy_queue.gapped.contains("term"));
        assert!(healthy_queue.entries.iter().any(|entry| {
            matches!(&entry.event, Event::Data(data) if data.joined() == "live output 😺")
        }));
        drop(healthy_queue);
        assert_eq!(slow.capacity("term"), Capacity::Gapped);
        assert_eq!(healthy.capacity("term"), Capacity::Ready);
    }
}
