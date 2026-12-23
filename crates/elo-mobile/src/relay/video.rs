use std::collections::VecDeque;
use std::io;
use std::sync::Arc;

pub const MAX_RECORD_BYTES: usize = 4_000_000;
pub const HEADER: usize = 16;
pub const CONFIG: u32 = 1;
pub const KEYFRAME: u32 = 2;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AvccRecord {
    pub flags: u32,
    pub width: u32,
    pub height: u32,
    pub payload: Vec<u8>,
}

impl AvccRecord {
    pub fn decode(wire: &[u8]) -> io::Result<Option<(Self, usize)>> {
        if wire.len() < HEADER {
            return Ok(None);
        }
        let field = |offset| u32::from_be_bytes(wire[offset..offset + 4].try_into().unwrap());
        let length = field(0) as usize;
        if length > MAX_RECORD_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "oversized AVCC record",
            ));
        }
        let end = HEADER + length;
        Ok(wire.get(HEADER..end).map(|payload| {
            (
                Self {
                    flags: field(4),
                    width: field(8),
                    height: field(12),
                    payload: payload.to_vec(),
                },
                end,
            )
        }))
    }

    pub fn encode(&self) -> io::Result<Vec<u8>> {
        if self.payload.len() > MAX_RECORD_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "oversized AVCC record",
            ));
        }
        let mut output = Vec::with_capacity(self.size());
        for word in [
            self.payload.len() as u32,
            self.flags,
            self.width,
            self.height,
        ] {
            output.extend_from_slice(&word.to_be_bytes());
        }
        output.extend_from_slice(&self.payload);
        Ok(output)
    }

    fn size(&self) -> usize {
        HEADER + self.payload.len()
    }
}

/// A bounded queue for complete AVCC records. Overflow invalidates the decode
/// chain. Recovery queues the latest configuration and a matching IDR together.
pub struct VideoQueue {
    queue: VecDeque<Arc<AvccRecord>>,
    latest: Option<Arc<AvccRecord>>,
    pending_keyframe: Option<Arc<AvccRecord>>,
    bytes: usize,
    high: usize,
    low: usize,
    limit: usize,
    waiting_for_keyframe: bool,
    waiting_for_config: bool,
    epoch: u64,
    dropped: u64,
}

impl Default for VideoQueue {
    fn default() -> Self {
        Self::new(128 * 1024, 32 * 1024, 2 * (MAX_RECORD_BYTES + HEADER)).unwrap()
    }
}

impl VideoQueue {
    pub fn new(high: usize, low: usize, limit: usize) -> io::Result<Self> {
        if low >= high || high > limit {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid AVCC queue limits",
            ));
        }
        Ok(Self {
            queue: VecDeque::new(),
            latest: None,
            pending_keyframe: None,
            bytes: 0,
            high,
            low,
            limit,
            waiting_for_keyframe: false,
            waiting_for_config: false,
            epoch: 0,
            dropped: 0,
        })
    }

    pub fn queued_bytes(&self) -> usize {
        self.bytes
    }
    pub fn config_epoch(&self) -> u64 {
        self.epoch
    }
    pub fn dropped_frames(&self) -> u64 {
        self.dropped
    }

    pub fn push(&mut self, record: AvccRecord) {
        let record = Arc::new(record);
        if record.payload.len() > MAX_RECORD_BYTES || record.size() > self.limit {
            self.invalidate();
            self.dropped += 1;
            return;
        }
        if self.bytes >= self.high || self.bytes + record.size() > self.limit {
            self.waiting_for_keyframe = true;
        }
        if record.flags & CONFIG != 0 {
            if self.latest.as_ref().is_none_or(|previous| {
                (previous.width, previous.height, &previous.payload)
                    != (record.width, record.height, &record.payload)
            }) {
                self.epoch += 1;
                self.pending_keyframe = None;
            }
            self.latest = Some(record.clone());
            self.waiting_for_config = false;
            if !self.waiting_for_keyframe {
                self.enqueue(record);
            }
            return;
        }
        if self
            .latest
            .as_ref()
            .is_some_and(|config| (config.width, config.height) != (record.width, record.height))
        {
            self.invalidate();
            self.waiting_for_config = true;
        }
        if self.waiting_for_keyframe {
            if !self.waiting_for_config
                && record.flags & KEYFRAME != 0
                && self
                    .latest
                    .as_ref()
                    .is_some_and(|config| config.size() + record.size() <= self.limit)
            {
                if self.pending_keyframe.replace(record).is_some() {
                    self.dropped += 1;
                }
                self.recover();
            } else {
                self.dropped += 1;
            }
        } else {
            self.enqueue(record);
        }
    }

    pub fn pop(&mut self) -> Option<Arc<AvccRecord>> {
        let frame = self.queue.pop_front()?;
        self.bytes -= frame.size();
        self.recover();
        Some(frame)
    }

    pub fn invalidate(&mut self) {
        self.waiting_for_keyframe = true;
        if self.pending_keyframe.take().is_some() {
            self.dropped += 1;
        }
    }

    fn recover(&mut self) {
        if !self.waiting_for_config
            && self.bytes <= self.low
            && let (Some(config), Some(keyframe)) = (&self.latest, &self.pending_keyframe)
            && self.bytes + config.size() + keyframe.size() <= self.limit
        {
            let config = config.clone();
            let keyframe = self.pending_keyframe.take().unwrap();
            self.enqueue(config);
            self.enqueue(keyframe);
            self.waiting_for_keyframe = false;
        }
    }

    fn enqueue(&mut self, record: Arc<AvccRecord>) {
        self.bytes += record.size();
        self.queue.push_back(record);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(flags: u32, id: u8) -> AvccRecord {
        AvccRecord {
            flags,
            width: 1080,
            height: 1920,
            payload: vec![id; 24],
        }
    }

    #[test]
    fn overflow_drops_deltas_and_preserves_decoder_recovery() {
        let mut queue = VideoQueue::new(100, 20, 160).unwrap();
        for (flags, id) in [
            (CONFIG, 1),
            (KEYFRAME, 2),
            (0, 3),
            (0, 4),
            (KEYFRAME, 5),
            (0, 6),
        ] {
            let next = record(flags, id);
            let wire = next.encode().unwrap();
            assert_eq!(
                AvccRecord::decode(&wire).unwrap(),
                Some((next.clone(), wire.len()))
            );
            queue.push(next);
            assert!(queue.queued_bytes() <= 160);
        }
        let output: Vec<_> = std::iter::from_fn(|| queue.pop())
            .map(|frame| frame.payload[0])
            .collect();
        assert_eq!(output, [1, 2, 3, 1, 5]);
        assert_eq!(queue.dropped_frames(), 2);
    }
}
