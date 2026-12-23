use std::io::{self, Read, Write};

use flate2::Compression;
use flate2::bufread::DeflateDecoder;
use flate2::read::MultiGzDecoder;
use flate2::write::{DeflateEncoder, GzEncoder};

pub const HEADER_BYTES: usize = 14;
pub const FLAG_TRUNCATED: u8 = 0x01;
pub const FLAG_DEFLATE: u8 = 0x02;
pub const MAX_PAYLOAD: usize = 2_000_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum FrameKind {
    Data = 1,
    Reset = 2,
    Exit = 3,
    Heartbeat = 4,
    GapError = 5,
}

impl TryFrom<u8> for FrameKind {
    type Error = io::Error;

    fn try_from(value: u8) -> io::Result<Self> {
        match value {
            1 => Ok(Self::Data),
            2 => Ok(Self::Reset),
            3 => Ok(Self::Exit),
            4 => Ok(Self::Heartbeat),
            5 => Ok(Self::GapError),
            _ => Err(invalid("unknown terminal frame type")),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalFrame {
    pub kind: FrameKind,
    pub cursor: u64,
    pub truncated: bool,
    pub payload: Vec<u8>,
}

impl TerminalFrame {
    pub fn heartbeat(cursor: u64) -> Self {
        Self {
            kind: FrameKind::Heartbeat,
            cursor,
            truncated: false,
            payload: Vec::new(),
        }
    }

    pub fn exit(cursor: u64, code: i32) -> Self {
        Self {
            kind: FrameKind::Exit,
            cursor,
            truncated: false,
            payload: code.to_be_bytes().to_vec(),
        }
    }

    fn validate(&self) -> io::Result<()> {
        let valid = self.payload.len() <= MAX_PAYLOAD
            && (!self.truncated || self.kind == FrameKind::Reset)
            && match self.kind {
                FrameKind::Exit => self.payload.len() == 4,
                FrameKind::Heartbeat | FrameKind::GapError => self.payload.is_empty(),
                FrameKind::Data | FrameKind::Reset => true,
            };
        if !valid {
            return Err(invalid("invalid terminal frame payload or flags"));
        }
        Ok(())
    }

    pub fn encode(&self) -> io::Result<Vec<u8>> {
        self.validate()?;
        let mut flags = if self.truncated { FLAG_TRUNCATED } else { 0 };
        let mut payload = self.payload.as_slice();
        let compressed;
        if payload.len() >= 512 {
            let mut encoder = DeflateEncoder::new(Vec::new(), Compression::fast());
            encoder.write_all(payload)?;
            compressed = encoder.finish()?;
            if compressed.len() < payload.len() {
                flags |= FLAG_DEFLATE;
                payload = &compressed;
            }
        }
        let mut output = Vec::with_capacity(HEADER_BYTES + payload.len());
        output.extend_from_slice(&[self.kind as u8, flags]);
        output.extend_from_slice(&self.cursor.to_be_bytes());
        output.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        output.extend_from_slice(payload);
        Ok(output)
    }

    /// Decodes the first frame and returns its consumed wire length. A partial
    /// header or payload returns `None` so HTTP chunks can be fed incrementally.
    pub fn decode(wire: &[u8]) -> io::Result<Option<(Self, usize)>> {
        if wire.len() < HEADER_BYTES {
            return Ok(None);
        }
        let kind = FrameKind::try_from(wire[0])?;
        let flags = wire[1];
        let cursor = u64::from_be_bytes(wire[2..10].try_into().unwrap());
        let length = u32::from_be_bytes(wire[10..14].try_into().unwrap()) as usize;
        if flags & !(FLAG_TRUNCATED | FLAG_DEFLATE) != 0 || length > MAX_PAYLOAD {
            return Err(invalid("invalid terminal frame header"));
        }
        let end = HEADER_BYTES + length;
        let Some(payload) = wire.get(HEADER_BYTES..end) else {
            return Ok(None);
        };
        let payload = if flags & FLAG_DEFLATE != 0 {
            let mut decoder = DeflateDecoder::new(payload);
            let data = read_bounded(&mut decoder, MAX_PAYLOAD)?;
            if !decoder.get_ref().is_empty() {
                return Err(invalid("trailing terminal deflate payload"));
            }
            data
        } else {
            payload.to_vec()
        };
        let frame = Self {
            kind,
            cursor,
            truncated: flags & FLAG_TRUNCATED != 0,
            payload,
        };
        frame.validate()?;
        Ok(Some((frame, end)))
    }
}

pub fn gzip(data: &[u8]) -> io::Result<Vec<u8>> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::new(3));
    encoder.write_all(data)?;
    encoder.finish()
}

pub fn gunzip(data: &[u8], limit: usize) -> io::Result<Vec<u8>> {
    read_bounded(MultiGzDecoder::new(data), limit)
}

fn read_bounded(reader: impl Read, limit: usize) -> io::Result<Vec<u8>> {
    let mut decoded = Vec::new();
    reader
        .take((limit as u64).saturating_add(1))
        .read_to_end(&mut decoded)?;
    if decoded.len() > limit {
        return Err(invalid("decompressed payload exceeds the limit"));
    }
    Ok(decoded)
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wire_header_and_fragmentation() {
        let frame = TerminalFrame {
            kind: FrameKind::Data,
            cursor: 258,
            truncated: false,
            payload: b"Hi".to_vec(),
        };
        let wire = frame.encode().unwrap();
        assert_eq!(wire, [1, 0, 0, 0, 0, 0, 0, 0, 1, 2, 0, 0, 0, 2, 72, 105]);
        for size in 0..wire.len() {
            assert!(TerminalFrame::decode(&wire[..size]).unwrap().is_none());
        }
        assert_eq!(TerminalFrame::decode(&wire).unwrap(), Some((frame, 16)));
    }

    #[test]
    fn deflate_and_gzip_round_trip() {
        let payload = "你好\r\n".repeat(5_000).into_bytes();
        let frame = TerminalFrame {
            kind: FrameKind::Reset,
            cursor: 42,
            truncated: true,
            payload: payload.clone(),
        };
        let wire = frame.encode().unwrap();
        assert_eq!(wire[1], FLAG_TRUNCATED | FLAG_DEFLATE);
        assert_eq!(
            TerminalFrame::decode(&wire).unwrap(),
            Some((frame, wire.len()))
        );
        let zipped = gzip(&payload).unwrap();
        assert_eq!(gunzip(&zipped, payload.len()).unwrap(), payload);
        assert!(gunzip(&zipped, 100).is_err());
    }
}
