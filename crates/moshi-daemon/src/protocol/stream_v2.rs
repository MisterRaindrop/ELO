use std::io::{self, Read};
use std::str;

pub const CAPABILITY: &str = "stream.binary.v2";
const HEADER_BYTES: usize = 11;
const MAX_SID_BYTES: usize = 128;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Kind {
    Data = 1,
    ControlJson = 2,
    AttachBarrier = 3,
    ViewportSnapshot = 4,
    ScrollbackPage = 5,
    CreditAck = 6,
}

impl Kind {
    fn from_byte(byte: u8) -> io::Result<Self> {
        match byte {
            1 => Ok(Self::Data),
            2 => Ok(Self::ControlJson),
            3 => Ok(Self::AttachBarrier),
            4 => Ok(Self::ViewportSnapshot),
            5 => Ok(Self::ScrollbackPage),
            6 => Ok(Self::CreditAck),
            _ => Err(invalid("Unknown binary stream frame kind")),
        }
    }

    pub fn max_payload(self) -> usize {
        match self {
            Self::Data => 1024 * 1024,
            Self::ControlJson => 256 * 1024,
            Self::AttachBarrier | Self::CreditAck => 64 * 1024,
            Self::ViewportSnapshot | Self::ScrollbackPage => 4 * 1024 * 1024,
        }
    }

    pub fn max_frame_bytes(self) -> usize {
        HEADER_BYTES + MAX_SID_BYTES + self.max_payload()
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct Frame {
    pub kind: Kind,
    pub sid: String,
    pub seq: u64,
    pub payload: Vec<u8>,
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

pub fn encode(
    kind: Kind,
    sid: &str,
    seq: u64,
    payload: &[u8],
    out: &mut Vec<u8>,
) -> io::Result<()> {
    encode_header(kind, sid, seq, payload.len(), out)?;
    out.extend_from_slice(payload);
    Ok(())
}

pub(crate) fn encode_header(
    kind: Kind,
    sid: &str,
    seq: u64,
    payload_len: usize,
    out: &mut Vec<u8>,
) -> io::Result<()> {
    if sid.len() > MAX_SID_BYTES || payload_len > kind.max_payload() {
        return Err(invalid("Binary stream frame exceeds its limit"));
    }
    let len = (HEADER_BYTES + sid.len() + payload_len) as u32;
    out.reserve(len as usize + 4);
    out.extend_from_slice(&len.to_be_bytes());
    out.push(kind as u8);
    out.extend_from_slice(&(sid.len() as u16).to_be_bytes());
    out.extend_from_slice(&seq.to_be_bytes());
    out.extend_from_slice(sid.as_bytes());
    Ok(())
}

/// Read one frame from the same buffered reader that consumed the hello line.
pub fn read(reader: &mut impl Read) -> io::Result<Option<Frame>> {
    let mut len = [0; 4];
    loop {
        match reader.read(&mut len[..1]) {
            Ok(0) => return Ok(None),
            Ok(_) => break,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    }
    reader.read_exact(&mut len[1..])?;
    let len = u32::from_be_bytes(len) as usize;
    if len < HEADER_BYTES {
        return Err(invalid("Binary stream frame header is truncated"));
    }
    let mut kind = [0];
    reader.read_exact(&mut kind)?;
    let kind = Kind::from_byte(kind[0])?;
    if len > kind.max_frame_bytes() {
        return Err(invalid("Binary stream frame exceeds its limit"));
    }
    let mut sid_len = [0; 2];
    reader.read_exact(&mut sid_len)?;
    let sid_len = u16::from_be_bytes(sid_len) as usize;
    if sid_len > MAX_SID_BYTES || HEADER_BYTES + sid_len > len {
        return Err(invalid("Invalid binary stream session ID length"));
    }
    let payload_len = len - HEADER_BYTES - sid_len;
    if payload_len > kind.max_payload() {
        return Err(invalid("Binary stream payload exceeds its limit"));
    }
    let mut seq = [0; 8];
    reader.read_exact(&mut seq)?;
    let mut sid = [0; MAX_SID_BYTES];
    reader.read_exact(&mut sid[..sid_len])?;
    let sid = str::from_utf8(&sid[..sid_len])
        .map_err(|_| invalid("Invalid UTF-8 in binary stream session ID"))?
        .to_owned();
    let mut payload = vec![0; payload_len];
    reader.read_exact(&mut payload)?;
    Ok(Some(Frame {
        kind,
        sid,
        seq: u64::from_be_bytes(seq),
        payload,
    }))
}
