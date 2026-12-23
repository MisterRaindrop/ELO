use std::collections::{BTreeMap, VecDeque};
use std::ops::Bound::{Excluded, Unbounded};

pub const WINDOW: u32 = 128 * 1024;
pub const MAX_SESSION_INFLIGHT: usize = WINDOW as usize;
pub const MAX_STREAMS: usize = 16;
pub const MAX_PAYLOAD: usize = 65_509;
pub const MAX_SESSION_BUFFER: usize = 2 * 1024 * 1024;
pub const CHUNK: usize = 32 * 1024;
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

    fn validate(&self) -> Result<(), MuxError> {
        use FrameType::*;
        let valid = match self.kind {
            Ping | Pong => self.stream_id == 0 && self.payload.is_empty(),
            Data => {
                self.stream_id != 0
                    && self.value == 0
                    && (1..=MAX_PAYLOAD).contains(&self.payload.len())
            }
            Open | OpenAck | Window => {
                self.stream_id != 0 && (1..=WINDOW).contains(&self.value) && self.payload.is_empty()
            }
            Fin => self.stream_id != 0 && self.value == 0 && self.payload.is_empty(),
            Reset => self.stream_id != 0 && self.payload.is_empty(),
        };
        valid.then_some(()).ok_or(MuxError::Protocol)
    }

    pub fn encode(&self) -> Result<Vec<u8>, MuxError> {
        self.validate()?;
        let mut wire = Vec::with_capacity(HEADER + self.payload.len());
        wire.push(self.kind as u8);
        wire.extend_from_slice(&self.stream_id.to_be_bytes());
        wire.extend_from_slice(&self.value.to_be_bytes());
        wire.extend_from_slice(&self.payload);
        Ok(wire)
    }

    pub fn decode(wire: &[u8]) -> Result<Self, MuxError> {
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
            payload: wire[9..].to_vec(),
        };
        frame.validate()?;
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
}

impl StreamMux {
    pub fn new(role: Role) -> Self {
        Self {
            role,
            streams: BTreeMap::new(),
            control: VecDeque::new(),
            last_id: 0,
            last_sent: 0,
            inflight: 0,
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
        self.queue(MuxFrame::control(FrameType::Open, id, WINDOW))?;
        self.last_id = id;
        self.streams.insert(id, Stream::default());
        Ok(id)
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
        if let Some(frame) = self.control.pop_front() {
            if matches!(
                frame.kind,
                FrameType::Open | FrameType::OpenAck | FrameType::Window
            ) && let Some(stream) = self.streams.get_mut(&frame.stream_id)
            {
                stream.receive_credit += frame.value;
            }
            return Some(frame);
        }
        if let Some((&id, stream)) = self.streams.iter_mut().find(|(_, stream)| {
            stream.send_window != 0
                && stream.local_fin
                && !stream.fin_sent
                && stream.pending.is_empty()
        }) {
            stream.fin_sent = true;
            self.retire_finished(id);
            return Some(MuxFrame::control(FrameType::Fin, id, 0));
        }
        let available = MAX_SESSION_INFLIGHT - self.inflight;
        if available == 0 {
            return None;
        }
        let runnable = |stream: &Stream| stream.send_credit > 0 && !stream.pending.is_empty();
        let id = *self
            .streams
            .range((Excluded(self.last_sent), Unbounded))
            .chain(self.streams.range(..=self.last_sent))
            .find(|(_, stream)| runnable(stream))?
            .0;
        let stream = self.streams.get_mut(&id).unwrap();
        let length = CHUNK
            .min(available)
            .min(stream.send_credit as usize)
            .min(stream.pending.len());
        let payload = stream.pending.drain(..length).collect();
        self.last_sent = id;
        stream.send_credit -= length as u32;
        self.inflight += length;
        Some(MuxFrame {
            kind: FrameType::Data,
            stream_id: id,
            value: 0,
            payload,
        })
    }

    pub fn receive(&mut self, frame: MuxFrame) -> Result<Option<MuxEvent>, MuxError> {
        frame.validate()?;
        let id = frame.stream_id;
        let count = frame.payload.len();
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
                self.queue(MuxFrame::control(FrameType::OpenAck, id, WINDOW))?;
                self.streams.insert(
                    id,
                    Stream {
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
                stream.received.extend(frame.payload);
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

        let data = vec![1; 128 * 1024];
        assert_eq!(sender.write(a, &data).unwrap(), data.len());
        sender.finish(a).unwrap();
        pump(&mut sender, &mut receiver);
        assert!(receiver.streams[&a].remote_fin);
        assert_eq!(sender.inflight, MAX_SESSION_INFLIGHT);
        sender.write(b, b"next").unwrap();
        assert!(sender.next_frame().is_none());

        assert_eq!(receiver.take(a, usize::MAX).unwrap(), data);
        receiver.acknowledge(a, CHUNK).unwrap();
        receiver.acknowledge(a, data.len() - CHUNK).unwrap();
        assert_eq!(receiver.acknowledge(a, 1), Err(MuxError::Protocol));
        pump(&mut receiver, &mut sender);
        assert_eq!(sender.inflight, 0);
        pump(&mut sender, &mut receiver);
        assert_eq!(receiver.take(b, usize::MAX).unwrap(), b"next");

        // Closing A must leave B's outstanding bytes charged to the session.
        receiver.finish(a).unwrap();
        pump(&mut receiver, &mut sender);
        assert_eq!(sender.pending_bytes(a), None);
        assert_eq!(sender.inflight, 4);
        receiver.acknowledge(b, 4).unwrap();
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
        assert_eq!(second_data, vec![2; 2 * CHUNK]);
        assert!(mac.next_frame().is_none());
        assert!(phone.next_frame().is_none());
        mac.acknowledge(first, first_data.len()).unwrap();
        mac.acknowledge(second, second_data.len()).unwrap();
        pump(&mut mac, &mut phone);
        pump(&mut phone, &mut mac);
        assert_eq!(mac.take(first, usize::MAX).unwrap(), first_data);
        assert_eq!(mac.take(second, usize::MAX).unwrap(), second_data);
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
