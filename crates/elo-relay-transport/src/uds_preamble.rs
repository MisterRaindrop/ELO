//! RFC 0003 v1.1 §3.2: Connection-level binary UDS preamble and 2-byte length-framed
//! StreamMux record helpers for `FLAG_MUX_CORE (0x02)` tunnels between `elo-uplink` and `elo-core`.

use crate::ik::Key;
use crate::mux::{MAX_PAYLOAD as MUX_MAX_PAYLOAD, MuxFrame};
use crate::valid_identifier;

pub const UDS_PREAMBLE_MAGIC: [u8; 4] = *b"ELOU";
pub const UDS_PREAMBLE_VERSION: u8 = 0x01;
pub const UDS_PREAMBLE_HEADER_LEN: usize = 8; // 4B magic + 1B version + 1B flags + 2B payload_len
pub const UDS_PREAMBLE_MAX_PAYLOAD: usize = 2048;

pub const MUX_RECORD_MIN_LEN: usize = 9; // MuxFrame header
pub const MUX_RECORD_MAX_LEN: usize = 9 + MUX_MAX_PAYLOAD; // 65_518 <= u16::MAX

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UdsPreamble {
    pub flags: u8,
    pub space_id: String,
    pub host_id: String,
    pub client_pub: Key,
    pub grant_id: String,
    pub mobile_scope: String,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum PreambleError {
    #[error("invalid UDS preamble magic or version")]
    InvalidHeader,
    #[error("UDS preamble payload exceeds limit or is truncated")]
    InvalidLength,
    #[error("invalid UDS preamble field")]
    InvalidField,
}

fn write_lp(out: &mut Vec<u8>, value: &str) {
    out.extend_from_slice(&(value.len() as u32).to_be_bytes());
    out.extend_from_slice(value.as_bytes());
}

fn read_lp<'a>(buf: &mut &'a [u8]) -> Result<&'a str, PreambleError> {
    if buf.len() < 4 {
        return Err(PreambleError::InvalidLength);
    }
    let len = u32::from_be_bytes(buf[..4].try_into().unwrap()) as usize;
    *buf = &buf[4..];
    if buf.len() < len {
        return Err(PreambleError::InvalidLength);
    }
    let slice = &buf[..len];
    *buf = &buf[len..];
    std::str::from_utf8(slice).map_err(|_| PreambleError::InvalidField)
}

fn valid_scope(scope: &str) -> bool {
    !scope.is_empty()
        && scope.len() <= 64
        && scope
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b':')
}

impl UdsPreamble {
    pub fn validate(&self) -> Result<(), PreambleError> {
        if !valid_identifier(&self.space_id)
            || !valid_identifier(&self.host_id)
            || !valid_identifier(&self.grant_id)
            || !valid_scope(&self.mobile_scope)
        {
            return Err(PreambleError::InvalidField);
        }
        Ok(())
    }

    /// Encode as `ELOU || 0x01 || flags || u16be(payload_len) || payload`.
    pub fn encode(&self) -> Result<Vec<u8>, PreambleError> {
        self.validate()?;
        let mut payload = Vec::with_capacity(128);
        write_lp(&mut payload, &self.space_id);
        write_lp(&mut payload, &self.host_id);
        payload.extend_from_slice(&self.client_pub);
        write_lp(&mut payload, &self.grant_id);
        write_lp(&mut payload, &self.mobile_scope);
        if payload.len() > UDS_PREAMBLE_MAX_PAYLOAD {
            return Err(PreambleError::InvalidLength);
        }
        let mut out = Vec::with_capacity(UDS_PREAMBLE_HEADER_LEN + payload.len());
        out.extend_from_slice(&UDS_PREAMBLE_MAGIC);
        out.push(UDS_PREAMBLE_VERSION);
        out.push(self.flags);
        out.extend_from_slice(&(payload.len() as u16).to_be_bytes());
        out.extend_from_slice(&payload);
        Ok(out)
    }

    /// Parse the 8-byte header and return `(flags, payload_len)`.
    pub fn decode_header(
        header: [u8; UDS_PREAMBLE_HEADER_LEN],
    ) -> Result<(u8, usize), PreambleError> {
        if header[0..4] != UDS_PREAMBLE_MAGIC || header[4] != UDS_PREAMBLE_VERSION {
            return Err(PreambleError::InvalidHeader);
        }
        let flags = header[5];
        let payload_len = u16::from_be_bytes([header[6], header[7]]) as usize;
        if payload_len == 0 || payload_len > UDS_PREAMBLE_MAX_PAYLOAD {
            return Err(PreambleError::InvalidLength);
        }
        Ok((flags, payload_len))
    }

    /// Parse the exact `payload_len` payload bytes after `decode_header`.
    pub fn decode_payload(flags: u8, mut payload: &[u8]) -> Result<Self, PreambleError> {
        let space_id = read_lp(&mut payload)?.to_owned();
        let host_id = read_lp(&mut payload)?.to_owned();
        if payload.len() < 32 {
            return Err(PreambleError::InvalidLength);
        }
        let client_pub: Key = payload[..32].try_into().unwrap();
        payload = &payload[32..];
        let grant_id = read_lp(&mut payload)?.to_owned();
        let mobile_scope = read_lp(&mut payload)?.to_owned();
        if !payload.is_empty() {
            return Err(PreambleError::InvalidLength);
        }
        let parsed = Self {
            flags,
            space_id,
            host_id,
            client_pub,
            grant_id,
            mobile_scope,
        };
        parsed.validate()?;
        Ok(parsed)
    }

    /// Decode a complete header + payload buffer.
    pub fn decode(bytes: &[u8]) -> Result<Self, PreambleError> {
        if bytes.len() < UDS_PREAMBLE_HEADER_LEN {
            return Err(PreambleError::InvalidLength);
        }
        let header: [u8; UDS_PREAMBLE_HEADER_LEN] =
            bytes[..UDS_PREAMBLE_HEADER_LEN].try_into().unwrap();
        let (flags, payload_len) = Self::decode_header(header)?;
        if bytes.len() != UDS_PREAMBLE_HEADER_LEN + payload_len {
            return Err(PreambleError::InvalidLength);
        }
        Self::decode_payload(flags, &bytes[UDS_PREAMBLE_HEADER_LEN..])
    }
}

/// Encode a `StreamMux` frame with its 2-byte big-endian length prefix for byte-stream UDS / `0x02` transport.
pub fn encode_mux_record(frame: &MuxFrame) -> Result<Vec<u8>, PreambleError> {
    let encoded = frame.encode().map_err(|_| PreambleError::InvalidField)?;
    if !(MUX_RECORD_MIN_LEN..=MUX_RECORD_MAX_LEN).contains(&encoded.len()) {
        return Err(PreambleError::InvalidLength);
    }
    let mut out = Vec::with_capacity(2 + encoded.len());
    out.extend_from_slice(&(encoded.len() as u16).to_be_bytes());
    out.extend_from_slice(&encoded);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mux::MuxFrame;

    #[test]
    fn uds_preamble_round_trips_and_rejects_bad_magic_or_oversize() {
        let preamble = UdsPreamble {
            flags: 0,
            space_id: "spc_demo".into(),
            host_id: "host_0123456789abcdef".into(),
            client_pub: [0xAB; 32],
            grant_id: "grt_ios_1".into(),
            mobile_scope: "full-control".into(),
        };
        let encoded = preamble.encode().expect("encode");
        assert_eq!(&encoded[..4], b"ELOU");
        assert_eq!(encoded[4], 0x01);
        assert_eq!(UdsPreamble::decode(&encoded).expect("decode"), preamble);

        let mut bad_magic = encoded.clone();
        bad_magic[0] = b'X';
        assert_eq!(
            UdsPreamble::decode(&bad_magic),
            Err(PreambleError::InvalidHeader)
        );

        let mut trailing = encoded.clone();
        trailing.push(0);
        assert_eq!(
            UdsPreamble::decode(&trailing),
            Err(PreambleError::InvalidLength)
        );
    }

    #[test]
    fn mux_record_length_prefix_round_trips() {
        let frame = MuxFrame {
            kind: crate::mux::FrameType::Data,
            stream_id: 1,
            value: 0,
            payload: b"hello".to_vec(),
        };
        let record = encode_mux_record(&frame).expect("encode record");
        let len = u16::from_be_bytes([record[0], record[1]]) as usize;
        assert_eq!(len, record.len() - 2);
        assert_eq!(MuxFrame::decode(&record[2..]).expect("decode mux"), frame);
    }
}
