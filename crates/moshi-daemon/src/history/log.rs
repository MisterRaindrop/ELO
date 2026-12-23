// OCKL v1, matching src/daemon/history/terminal-history-log.ts.
use std::io;

pub const HEADER_LEN: usize = 9;
pub const MAX_LOG_BYTES: usize = 5 * 1024 * 1024;
const PREFIX: &[u8; 5] = b"OCKL\x01";

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Record {
    Output(String),
    Resize { cols: u16, rows: u16 },
    Clear,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Batch {
    pub seq: u32,
    pub records: Vec<Record>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Log {
    pub generation: u32,
    pub batches: Vec<Batch>,
    pub truncated_tail: bool,
}

pub fn encode_header(generation: u32) -> [u8; HEADER_LEN] {
    let mut header = [0; HEADER_LEN];
    header[..5].copy_from_slice(PREFIX);
    header[5..].copy_from_slice(&generation.to_le_bytes());
    header
}

pub fn decode_header(bytes: &[u8]) -> Option<u32> {
    let rest = bytes.strip_prefix(PREFIX)?;
    Some(u32::from_le_bytes(rest.get(..4)?.try_into().ok()?))
}

pub fn encode_batch(seq: u32, records: &[Record]) -> io::Result<Vec<u8>> {
    let mut result = Vec::new();
    push_frame(&mut result, 1, &seq.to_le_bytes())?;
    for record in records {
        match record {
            Record::Output(text) => push_frame(&mut result, 2, text.as_bytes())?,
            Record::Resize { cols, rows } => {
                let [col_low, col_high] = cols.to_le_bytes();
                let [row_low, row_high] = rows.to_le_bytes();
                push_frame(&mut result, 3, &[col_low, col_high, row_low, row_high])?;
            }
            Record::Clear => push_frame(&mut result, 4, &[])?,
        }
    }
    Ok(result)
}

fn push_frame(result: &mut Vec<u8>, kind: u8, payload: &[u8]) -> io::Result<()> {
    if result.len().saturating_add(5).saturating_add(payload.len()) > MAX_LOG_BYTES - HEADER_LEN {
        return Err(io::Error::other("OCKL batch requires checkpoint"));
    }
    result.push(kind);
    result.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    result.extend_from_slice(payload);
    Ok(())
}

pub fn decode_log(bytes: &[u8]) -> io::Result<Log> {
    let generation = decode_header(bytes).ok_or_else(|| invalid("invalid OCKL header"))?;
    let mut log = Log {
        generation,
        batches: Vec::new(),
        truncated_tail: false,
    };
    let mut rest = &bytes[HEADER_LEN..];
    while !rest.is_empty() {
        let Some((frame, payloads)) = rest.split_first_chunk::<5>() else {
            log.truncated_tail = true;
            break;
        };
        let [kind, a, b, c, d] = *frame;
        let payload_len = u32::from_le_bytes([a, b, c, d]) as usize;
        let Some((payload, remaining)) = payloads.split_at_checked(payload_len) else {
            log.truncated_tail = true;
            break;
        };

        if kind == 1 {
            let seq = u32::from_le_bytes(
                payload
                    .try_into()
                    .map_err(|_| invalid("invalid OCKL batch frame"))?,
            );
            if log
                .batches
                .last()
                .is_some_and(|last| last.seq.checked_add(1) != Some(seq))
            {
                return Err(invalid("OCKL sequence gap"));
            }
            log.batches.push(Batch {
                seq,
                records: Vec::new(),
            });
        } else {
            let batch = log
                .batches
                .last_mut()
                .ok_or_else(|| invalid("OCKL record precedes its batch"))?;
            let record = match (kind, payload) {
                (2, bytes) => Record::Output(String::from_utf8_lossy(bytes).into_owned()),
                (3, &[a, b, c, d]) => Record::Resize {
                    cols: u16::from_le_bytes([a, b]),
                    rows: u16::from_le_bytes([c, d]),
                },
                (4, []) => Record::Clear,
                _ => return Err(invalid("invalid OCKL record frame")),
            };
            batch.records.push(record);
        }
        rest = remaining;
    }
    Ok(log)
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}
