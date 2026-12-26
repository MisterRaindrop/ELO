use std::collections::{BTreeMap, VecDeque};
use std::ops::Bound::{Excluded, Unbounded};

pub const WINDOW: u32 = 128 * 1024;
pub const MAX_SESSION_INFLIGHT: usize = WINDOW as usize;
pub const MAX_STREAMS: usize = 16;
pub const MAX_PAYLOAD: usize = 65_509;
pub const MAX_SESSION_BUFFER: usize = 2 * 1024 * 1024;
pub const CHUNK: usize = 32 * 1024;
// The default relay pair budget is 256 KiB, including record overhead.
// Leave room for the reverse direction. Never advertise this to legacy peers.
const WIDE_SESSION: usize = 192 * 1024;
const WIDE_WINDOW: u32 = 160 * 1024;
const INTERACTIVE_RESERVE: usize = 8 * 1024;
const MAX_CONTROL: usize = 256;
const HEADER: usize = 9;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum FrameType {
    Open = 1,
    Data = 2,
    Window = 3,
    Fin = 4,
    Reset = 5,
    Ping = 6,
    Pong = 7,
    OpenAck = 8,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MuxFrame {
    pub kind: FrameType,
    pub stream_id: u32,
    pub value: u32,
    pub payload: Vec<u8>,
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum MuxError {
    #[error("invalid StreamMux frame or stream state")]
    Protocol,
    #[error("StreamMux queue or stream limit reached")]
    Capacity,
    #[error("unknown or retired StreamMux stream")]
    UnknownStream,
}

impl MuxFrame {
    pub fn control(kind: FrameType, stream_id: u32, value: u32) -> Self {
        Self {
            kind,
            stream_id,
            value,
            payload: Vec::new(),
        }
    }

    fn validate(&self, payload_len: usize) -> Result<(), MuxError> {
        use FrameType::*;
        let valid = match self.kind {
            Ping | Pong => self.stream_id == 0 && payload_len == 0,
            Data => {
                self.stream_id != 0 && self.value == 0 && (1..=MAX_PAYLOAD).contains(&payload_len)
            }
            Open | OpenAck | Window => {
                self.stream_id != 0 && (1..=WIDE_WINDOW).contains(&self.value) && payload_len == 0
            }
            Fin => self.stream_id != 0 && self.value == 0 && payload_len == 0,
            Reset => self.stream_id != 0 && payload_len == 0,
        };
        valid.then_some(()).ok_or(MuxError::Protocol)
    }

    pub fn encode(&self) -> Result<Vec<u8>, MuxError> {
        let mut wire = Vec::new();
        self.encode_into(&mut wire)?;
        Ok(wire)
    }

    pub fn encode_into(&self, wire: &mut Vec<u8>) -> Result<(), MuxError> {
        self.validate(self.payload.len())?;
        wire.clear();
        wire.reserve(HEADER + self.payload.len());
        self.write_header(wire);
        wire.extend_from_slice(&self.payload);
        Ok(())
    }

    fn write_header(&self, wire: &mut Vec<u8>) {
        wire.push(self.kind as u8);
        wire.extend_from_slice(&self.stream_id.to_be_bytes());
        wire.extend_from_slice(&self.value.to_be_bytes());
    }

    pub fn decode(wire: &[u8]) -> Result<Self, MuxError> {
        let mut frame = Self::header(wire)?;
        frame.validate(wire.len() - HEADER)?;
        frame.payload.extend_from_slice(&wire[HEADER..]);
        Ok(frame)
    }

    fn header(wire: &[u8]) -> Result<Self, MuxError> {
        if !(HEADER..=HEADER + MAX_PAYLOAD).contains(&wire.len()) {
            return Err(MuxError::Protocol);
        }
        let kind = match wire[0] {
            1 => FrameType::Open,
            2 => FrameType::Data,
            3 => FrameType::Window,
            4 => FrameType::Fin,
            5 => FrameType::Reset,
            6 => FrameType::Ping,
            7 => FrameType::Pong,
            8 => FrameType::OpenAck,
            _ => return Err(MuxError::Protocol),
        };
        let frame = Self {
            kind,
            stream_id: u32::from_be_bytes(wire[1..5].try_into().unwrap()),
            value: u32::from_be_bytes(wire[5..9].try_into().unwrap()),
            payload: Vec::new(),
        };
        Ok(frame)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Initiator,
    Responder,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MuxEvent {
    Opened(u32),
    Ready(u32),
    Readable(u32),
    Finished(u32),
    Reset(u32, u32),
    Pong(u32),
}

#[derive(Default)]
struct Stream {
    send_window: u32,
    send_credit: u32,
    receive_window: u32,
    receive_credit: u32,
    received: VecDeque<u8>,
    delivered: usize,
    pending: VecDeque<u8>,
    local_fin: bool,
    fin_sent: bool,
    remote_fin: bool,
}

impl Stream {
    fn outstanding(&self) -> u32 {
        self.send_window - self.send_credit
    }
}

/// One session owns one pair of Noise counters. All outgoing frames, including
/// WINDOW and FIN, must be taken through `next_frame` in wire order.
pub struct StreamMux {
    role: Role,
    streams: BTreeMap<u32, Stream>,
    control: VecDeque<MuxFrame>,
    last_id: u32,
    last_sent: u32,
    inflight: usize,
    session_limit: usize,
    window: u32,
}

impl StreamMux {
    pub fn new(role: Role) -> Self {
        Self::negotiated(role, false)
    }

    /// Only use the wider limits after both NK peers select FLAG_WIDE_MUX.
    pub fn negotiated(role: Role, wide: bool) -> Self {
        Self {
            role,
            streams: BTreeMap::new(),
            control: VecDeque::new(),
            last_id: 0,
            last_sent: 0,
            inflight: 0,
            session_limit: if wide {
                WIDE_SESSION
            } else {
                MAX_SESSION_INFLIGHT
            },
            window: if wide { WIDE_WINDOW } else { WINDOW },
        }
    }

    pub fn open(&mut self) -> Result<u32, MuxError> {
        if self.role != Role::Initiator || self.streams.len() >= MAX_STREAMS {
            return Err(MuxError::Capacity);
        }
        let id = if self.last_id == 0 {
            1
        } else {
            self.last_id.checked_add(2).ok_or(MuxError::Capacity)?
        };
        let receive_window = self.next_receive_window();
        self.queue(MuxFrame::control(FrameType::Open, id, receive_window))?;
        self.last_id = id;
        self.streams.insert(
            id,
            Stream {
                receive_window,
                ..Default::default()
            },
        );
        Ok(id)
    }

    // Reserve the full advertised window until retirement, including bytes
    // still held by a slow adapter after both FINs. Leave at least one chunk
    // for every unopened stream so the last OPEN can always make progress.
    fn next_receive_window(&self) -> u32 {
        let reserved: usize = self
            .streams
            .values()
            .map(|s| s.receive_window as usize)
            .sum();
        let future = MAX_STREAMS - self.streams.len() - 1;
        self.window
            .min((MAX_SESSION_BUFFER - reserved - future * CHUNK) as u32)
    }

    pub fn ping(&mut self, value: u32) -> Result<(), MuxError> {
        self.queue(MuxFrame::control(FrameType::Ping, 0, value))
    }

    pub fn write(&mut self, id: u32, bytes: &[u8]) -> Result<usize, MuxError> {
        let stream = self.streams.get_mut(&id).ok_or(MuxError::UnknownStream)?;
        if stream.local_fin {
            return Err(MuxError::Protocol);
        }
        let count = bytes.len().min(WINDOW as usize - stream.pending.len());
        stream.pending.extend(&bytes[..count]);
        Ok(count)
    }

    pub fn pending_bytes(&self, id: u32) -> Option<usize> {
        self.streams.get(&id).map(|stream| stream.pending.len())
    }

    pub fn finish(&mut self, id: u32) -> Result<(), MuxError> {
        self.streams
            .get_mut(&id)
            .ok_or(MuxError::UnknownStream)?
            .local_fin = true;
        Ok(())
    }

    pub fn reset(&mut self, id: u32, reason: u32) -> Result<(), MuxError> {
        self.retire(id);
        self.queue(MuxFrame::control(FrameType::Reset, id, reason))
    }

    /// Bytes taken by an adapter still occupy receive credit until acknowledged.
    pub fn take(&mut self, id: u32, limit: usize) -> Result<Vec<u8>, MuxError> {
        let stream = self.streams.get_mut(&id).ok_or(MuxError::UnknownStream)?;
        let count = stream.received.len().min(limit);
        stream.delivered += count;
        Ok(stream.received.drain(..count).collect())
    }

    /// Copy directly into an adapter's read buffer, preserving ACK semantics.
    pub fn read_into(&mut self, id: u32, out: &mut [u8]) -> Result<usize, MuxError> {
        let stream = self.streams.get_mut(&id).ok_or(MuxError::UnknownStream)?;
        let count = stream.received.len().min(out.len());
        let (a, b) = stream.received.as_slices();
        let first = count.min(a.len());
        out[..first].copy_from_slice(&a[..first]);
        out[first..count].copy_from_slice(&b[..count - first]);
        stream.received.drain(..count);
        stream.delivered += count;
        Ok(count)
    }

    pub fn acknowledge(&mut self, id: u32, count: usize) -> Result<(), MuxError> {
        let stream = self.streams.get(&id).ok_or(MuxError::UnknownStream)?;
        if count == 0 || count > stream.delivered {
            return Err(MuxError::Protocol);
        }
        // Even after FIN, the peer counts these bytes against the whole session.
        if let Some(frame) = self
            .control
            .iter_mut()
            .find(|frame| frame.kind == FrameType::Window && frame.stream_id == id)
        {
            frame.value += count as u32;
        } else {
            self.queue(MuxFrame::control(FrameType::Window, id, count as u32))?;
        }
        self.streams.get_mut(&id).unwrap().delivered -= count;
        self.retire_finished(id);
        Ok(())
    }

    pub fn next_frame(&mut self) -> Option<MuxFrame> {
        self.pop_frame(|mut frame, bytes| {
            if let Some(data) = bytes {
                frame.payload.extend(data);
            }
            frame
        })
    }

    /// Drain the selected stream straight into the reusable plaintext buffer.
    /// Prefix space can hold a local UDS record length.
    pub fn encode_next(&mut self, wire: &mut Vec<u8>, prefix: usize) -> Option<u32> {
        self.pop_frame(|frame, bytes| {
            wire.clear();
            wire.reserve(prefix + HEADER + bytes.as_ref().map_or(0, ExactSizeIterator::len));
            wire.resize(prefix, 0);
            frame.write_header(wire);
            if let Some(data) = bytes {
                wire.extend(data);
            }
            frame.stream_id
        })
    }

    fn pop_frame<R>(
        &mut self,
        emit: impl FnOnce(MuxFrame, Option<std::collections::vec_deque::Drain<'_, u8>>) -> R,
    ) -> Option<R> {
        if let Some(frame) = self.control.pop_front() {
            if matches!(
                frame.kind,
                FrameType::Open | FrameType::OpenAck | FrameType::Window
            ) && let Some(stream) = self.streams.get_mut(&frame.stream_id)
            {
                stream.receive_credit += frame.value;
            }
            return Some(emit(frame, None));
        }
        if let Some((&id, stream)) = self.streams.iter_mut().find(|(_, stream)| {
            stream.send_window != 0
                && stream.local_fin
                && !stream.fin_sent
                && stream.pending.is_empty()
        }) {
            stream.fin_sent = true;
            self.retire_finished(id);
            return Some(emit(MuxFrame::control(FrameType::Fin, id, 0), None));
        }
        let available = self.session_limit - self.inflight;
        if available == 0 {
            return None;
        }
        // Keep a small tail for a short RPC or input burst on a different
        // stream. A long transfer split into small writes cannot claim it.
        let credit = |stream: &Stream| {
            if stream.pending.len() + stream.outstanding() as usize <= INTERACTIVE_RESERVE {
                available
            } else {
                available.saturating_sub(INTERACTIVE_RESERVE)
            }
        };
        let runnable = |stream: &Stream| {
            stream.send_credit > 0 && !stream.pending.is_empty() && credit(stream) > 0
        };
        let id = *self
            .streams
            .range((Excluded(self.last_sent), Unbounded))
            .chain(self.streams.range(..=self.last_sent))
            .find(|(_, stream)| runnable(stream))?
            .0;
        let stream = self.streams.get_mut(&id).unwrap();
        let length = CHUNK
            .min(credit(stream))
            .min(stream.send_credit as usize)
            .min(stream.pending.len());
        self.last_sent = id;
        stream.send_credit -= length as u32;
        self.inflight += length;
        Some(emit(
            MuxFrame::control(FrameType::Data, id, 0),
            Some(stream.pending.drain(..length)),
        ))
    }

    pub fn receive(&mut self, frame: MuxFrame) -> Result<Option<MuxEvent>, MuxError> {
        self.receive_parts(&frame, &frame.payload)
    }

    pub fn receive_wire(&mut self, wire: &[u8]) -> Result<Option<MuxEvent>, MuxError> {
        self.receive_parts(&MuxFrame::header(wire)?, &wire[HEADER..])
    }

    fn receive_parts(
        &mut self,
        frame: &MuxFrame,
        payload: &[u8],
    ) -> Result<Option<MuxEvent>, MuxError> {
        frame.validate(payload.len())?;
        if matches!(
            frame.kind,
            FrameType::Open | FrameType::OpenAck | FrameType::Window
        ) && frame.value > self.window
        {
            return Err(MuxError::Protocol);
        }
        let id = frame.stream_id;
        let count = payload.len();
        let value = frame.value;
        match frame.kind {
            FrameType::Ping => {
                self.queue(MuxFrame::control(FrameType::Pong, 0, value))?;
                return Ok(None);
            }
            FrameType::Pong => return Ok(Some(MuxEvent::Pong(value))),
            FrameType::Open => {
                if self.role != Role::Responder || id <= self.last_id || id.is_multiple_of(2) {
                    return Err(MuxError::Protocol);
                }
                self.last_id = id;
                if self.streams.len() >= MAX_STREAMS {
                    self.queue(MuxFrame::control(FrameType::Reset, id, 1))?;
                    return Ok(None);
                }
                let receive_window = self.next_receive_window();
                self.queue(MuxFrame::control(FrameType::OpenAck, id, receive_window))?;
                self.streams.insert(
                    id,
                    Stream {
                        receive_window,
                        send_window: value,
                        send_credit: value,
                        ..Default::default()
                    },
                );
                return Ok(Some(MuxEvent::Opened(id)));
            }
            _ => {}
        }
        let Some(stream) = self.streams.get_mut(&id) else {
            return if id <= self.last_id && !id.is_multiple_of(2) {
                Ok(None)
            } else {
                Err(MuxError::Protocol)
            };
        };
        let event = match frame.kind {
            FrameType::OpenAck if self.role == Role::Initiator && stream.send_window == 0 => {
                stream.send_window = value;
                stream.send_credit = value;
                MuxEvent::Ready(id)
            }
            FrameType::Data
                if stream.send_window > 0
                    && !stream.remote_fin
                    && count <= stream.receive_credit as usize =>
            {
                stream.receive_credit -= count as u32;
                stream.received.extend(payload);
                MuxEvent::Readable(id)
            }
            FrameType::Window if value <= stream.outstanding() => {
                stream.send_credit += value;
                self.inflight -= value as usize;
                MuxEvent::Ready(id)
            }
            FrameType::Fin if stream.send_window > 0 && !stream.remote_fin => {
                stream.remote_fin = true;
                self.retire_finished(id);
                MuxEvent::Finished(id)
            }
            FrameType::Reset => {
                self.retire(id);
                MuxEvent::Reset(id, value)
            }
            _ => return Err(MuxError::Protocol),
        };
        Ok(Some(event))
    }

    fn queue(&mut self, frame: MuxFrame) -> Result<(), MuxError> {
        if self.control.len() >= MAX_CONTROL {
            return Err(MuxError::Capacity);
        }
        self.control.push_back(frame);
        Ok(())
    }

    fn retire_finished(&mut self, id: u32) {
        if self.streams.get(&id).is_some_and(|stream| {
            stream.fin_sent
                && stream.remote_fin
                && stream.received.is_empty()
                && stream.delivered == 0
        }) {
            self.retire(id);
        }
    }

    fn retire(&mut self, id: u32) {
        if let Some(stream) = self.streams.remove(&id) {
            self.inflight -= stream.outstanding() as usize;
            // On graceful close the peer may still be draining the reverse
            // direction. Keep its final WINDOW queued until it reaches the wire.
            if !stream.fin_sent || !stream.remote_fin {
                self.control
                    .retain(|frame| frame.stream_id != id || frame.kind == FrameType::Open);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pump(from: &mut StreamMux, to: &mut StreamMux) {
        while let Some(frame) = from.next_frame() {
            to.receive(MuxFrame::decode(&frame.encode().unwrap()).unwrap())
                .unwrap();
        }
    }

    #[test]
    fn half_closed_stream_returns_session_credit_before_reverse_fin() {
        let mut sender = StreamMux::new(Role::Initiator);
        let mut receiver = StreamMux::new(Role::Responder);
        let a = sender.open().unwrap();
        let b = sender.open().unwrap();
        pump(&mut sender, &mut receiver);
        pump(&mut receiver, &mut sender);

        let data = vec![1; MAX_SESSION_INFLIGHT - INTERACTIVE_RESERVE];
        assert_eq!(sender.write(a, &data).unwrap(), data.len());
        sender.finish(a).unwrap();
        pump(&mut sender, &mut receiver);
        assert!(receiver.streams[&a].remote_fin);
        assert_eq!(sender.inflight, data.len());
        sender.write(b, &vec![2; CHUNK]).unwrap();
        assert!(sender.next_frame().is_none());

        assert_eq!(receiver.take(a, usize::MAX).unwrap(), data);
        receiver.acknowledge(a, CHUNK).unwrap();
        receiver.acknowledge(a, data.len() - CHUNK).unwrap();
        assert_eq!(receiver.acknowledge(a, 1), Err(MuxError::Protocol));
        pump(&mut receiver, &mut sender);
        assert_eq!(sender.inflight, 0);
        pump(&mut sender, &mut receiver);
        assert_eq!(receiver.take(b, usize::MAX).unwrap(), vec![2; CHUNK]);

        // Closing A must leave B's outstanding bytes charged to the session.
        receiver.finish(a).unwrap();
        pump(&mut receiver, &mut sender);
        assert_eq!(sender.pending_bytes(a), None);
        assert_eq!(sender.inflight, CHUNK);
        receiver.acknowledge(b, CHUNK).unwrap();
        pump(&mut receiver, &mut sender);
        assert_eq!(sender.inflight, 0);
    }

    #[test]
    fn retirement_refunds_only_the_unacknowledged_balance() {
        let mut sender = StreamMux::new(Role::Initiator);
        let mut receiver = StreamMux::new(Role::Responder);
        let a = sender.open().unwrap();
        let b = sender.open().unwrap();
        pump(&mut sender, &mut receiver);
        pump(&mut receiver, &mut sender);
        sender.write(a, b"abcdef").unwrap();
        sender.finish(a).unwrap();
        sender.write(b, b"other").unwrap();
        pump(&mut sender, &mut receiver);
        receiver.take(a, 6).unwrap();
        receiver.acknowledge(a, 2).unwrap();
        pump(&mut receiver, &mut sender);
        assert_eq!(sender.inflight, 4 + 5);

        // FIN retires the sender's stream before the last WINDOW arrives.
        // That late WINDOW must not refund B's bytes.
        receiver.finish(a).unwrap();
        pump(&mut receiver, &mut sender);
        assert_eq!(sender.inflight, 5);
        receiver.acknowledge(a, 4).unwrap();
        let late = receiver.next_frame().unwrap();
        assert_eq!(late, MuxFrame::control(FrameType::Window, a, 4));
        assert_eq!(sender.receive(late).unwrap(), None);
        assert_eq!(sender.inflight, 5);
    }

    #[test]
    fn reverse_fin_and_delayed_reads_cannot_overcommit_advertised_windows() {
        // Exercise both OPEN and OPEN_ACK as the slow receiver's grant.
        for wide in [false, true] {
            for reverse in [false, true] {
                let mut initiator = StreamMux::negotiated(Role::Initiator, wide);
                let mut responder = StreamMux::negotiated(Role::Responder, wide);
                let mut held = Vec::new();
                let mut reserved = 0;
                for _ in 0..MAX_STREAMS {
                    let id = initiator.open().unwrap();
                    pump(&mut initiator, &mut responder);
                    pump(&mut responder, &mut initiator);
                    let (tx, rx) = if reverse {
                        (&mut responder, &mut initiator)
                    } else {
                        (&mut initiator, &mut responder)
                    };
                    let grant = tx.streams[&id].send_window as usize;
                    assert!(grant >= CHUNK);
                    if !wide {
                        assert_eq!(grant, WINDOW as usize);
                    }
                    rx.finish(id).unwrap();
                    pump(rx, tx);
                    let size = grant.min(tx.session_limit - INTERACTIVE_RESERVE);
                    for bytes in vec![id as u8; size].chunks(CHUNK) {
                        assert_eq!(tx.write(id, bytes).unwrap(), bytes.len());
                        pump(tx, rx);
                    }
                    tx.finish(id).unwrap();
                    pump(tx, rx);
                    assert_eq!(tx.inflight, 0);
                    reserved += grant;
                    assert!(reserved <= MAX_SESSION_BUFFER);
                    held.push((id, size));
                }
                assert_eq!(reserved, MAX_SESSION_BUFFER);
                let rx = if reverse {
                    &mut initiator
                } else {
                    &mut responder
                };
                for (id, size) in held {
                    assert_eq!(rx.take(id, usize::MAX).unwrap(), vec![id as u8; size]);
                    rx.acknowledge(id, size).unwrap();
                }
                assert!(rx.streams.is_empty());
                assert_eq!(rx.next_receive_window(), rx.window);
            }
        }
    }

    #[test]
    fn legacy_bulk_cannot_block_input_and_wider_credit_requires_negotiation() {
        for wide in [false, true] {
            let mut tx = StreamMux::negotiated(Role::Initiator, wide);
            let mut rx = StreamMux::negotiated(Role::Responder, wide);
            let bulk = tx.open().unwrap();
            let keys = tx.open().unwrap();
            pump(&mut tx, &mut rx);
            pump(&mut rx, &mut tx);
            tx.write(bulk, &vec![7; WINDOW as usize]).unwrap();
            pump(&mut tx, &mut rx);
            tx.write(bulk, &vec![8; CHUNK]).unwrap();
            pump(&mut tx, &mut rx);
            assert_eq!(
                tx.inflight,
                if wide {
                    WIDE_WINDOW as usize
                } else {
                    MAX_SESSION_INFLIGHT - INTERACTIVE_RESERVE
                }
            );
            tx.write(keys, b"key").unwrap();
            pump(&mut tx, &mut rx);
            let mut out = [0; 3];
            assert_eq!(rx.read_into(keys, &mut out).unwrap(), 3);
            assert_eq!(&out, b"key");
        }
        assert_eq!(
            StreamMux::new(Role::Responder).receive(MuxFrame::control(
                FrameType::Open,
                1,
                WIDE_WINDOW
            )),
            Err(MuxError::Protocol)
        );
    }

    #[test]
    fn concurrent_streams_share_session_credit_fairly() {
        let mut phone = StreamMux::new(Role::Initiator);
        let mut mac = StreamMux::new(Role::Responder);
        let first = phone.open().unwrap();
        let second = phone.open().unwrap();
        assert_eq!((first, second), (1, 3));
        pump(&mut phone, &mut mac);
        pump(&mut mac, &mut phone);
        phone.write(first, &vec![1; WINDOW as usize]).unwrap();
        phone.write(second, &vec![2; WINDOW as usize]).unwrap();
        pump(&mut phone, &mut mac);
        let first_data = mac.take(first, usize::MAX).unwrap();
        let second_data = mac.take(second, usize::MAX).unwrap();
        assert_eq!(first_data, vec![1; 2 * CHUNK]);
        assert_eq!(second_data, vec![2; 2 * CHUNK - INTERACTIVE_RESERVE]);
        assert!(mac.next_frame().is_none());
        assert!(phone.next_frame().is_none());
        mac.acknowledge(first, first_data.len()).unwrap();
        mac.acknowledge(second, second_data.len()).unwrap();
        pump(&mut mac, &mut phone);
        pump(&mut phone, &mut mac);
        assert_eq!(mac.take(first, usize::MAX).unwrap(), first_data);
        assert_eq!(mac.take(second, usize::MAX).unwrap(), second_data);
        mac.acknowledge(first, first_data.len()).unwrap();
        pump(&mut mac, &mut phone);
        pump(&mut phone, &mut mac);
        assert_eq!(
            mac.take(second, usize::MAX).unwrap(),
            vec![2; 2 * INTERACTIVE_RESERVE]
        );
        phone.finish(first).unwrap();
        assert_eq!(phone.next_frame().unwrap().kind, FrameType::Fin);
        phone.ping(42).unwrap();
        pump(&mut phone, &mut mac);
        assert_eq!(
            phone.receive(mac.next_frame().unwrap()).unwrap(),
            Some(MuxEvent::Pong(42))
        );
    }
}
