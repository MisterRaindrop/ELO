//! Streaming JSONL gzip members. SQLite owns the committed byte boundary.

use std::{
    fs::{File, OpenOptions, create_dir_all},
    io::{self, BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Take, Write},
    path::Path,
};

use flate2::{Compression, read::MultiGzDecoder, write::GzEncoder};
use serde::{Deserialize, Deserializer, Serialize};

use crate::{Error, Result, files};

pub const MAX_RECORD_BYTES: usize = 64 * 1024 * 1024;
const MAX_INFLATED_BYTES: u64 = 64 * 1024 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RecordSource {
    pub path: String,
    pub line: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RawRecord {
    #[serde(deserialize_with = "whole_ms")]
    pub ts: i64,
    pub role: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subagent: Option<String>,
    pub source: RecordSource,
}

/// The Node engine gave a record without a time its file's time, fraction of a millisecond included.
pub(crate) fn whole_ms<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<i64, D::Error> {
    Ok(maybe_whole_ms(deserializer)?.unwrap_or(0))
}

pub(crate) fn maybe_whole_ms<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<i64>, D::Error> {
    let value = Option::<serde_json::Number>::deserialize(deserializer)?;
    Ok(value.map(|ms| {
        ms.as_i64()
            .unwrap_or_else(|| ms.as_f64().unwrap_or(0.0) as i64)
    }))
}

impl RawRecord {
    pub fn search_text(&self) -> String {
        [
            self.tool.as_deref(),
            self.command.as_deref(),
            self.path.as_deref(),
            Some(&self.text),
        ]
        .into_iter()
        .flatten()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
    }
}

type Decoder = BufReader<MultiGzDecoder<Take<File>>>;

pub struct Records {
    reader: Option<Decoder>,
    max_line: usize,
    inflated: u64,
    line: Vec<u8>,
}

pub fn iter_records(path: &Path, committed_bytes: Option<u64>) -> Result<Records> {
    iter_records_with_limit(path, committed_bytes, MAX_RECORD_BYTES)
}

pub fn iter_records_with_limit(
    path: &Path,
    committed_bytes: Option<u64>,
    max_line: usize,
) -> Result<Records> {
    let mut records = Records {
        reader: None,
        max_line,
        inflated: 0,
        line: Vec::new(),
    };
    if committed_bytes != Some(0) {
        match File::open(path) {
            Ok(file) => {
                let size = file.metadata()?.len();
                let bytes = size.min(committed_bytes.unwrap_or(size));
                if bytes > 0 {
                    records.reader = Some(BufReader::new(MultiGzDecoder::new(file.take(bytes))));
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(records)
}

impl Records {
    fn read_record(&mut self) -> Result<Option<RawRecord>> {
        self.line.clear();
        let reader = self.reader.as_mut().expect("reader is open");
        let mut oversized = false;
        loop {
            let buffer = reader.fill_buf()?;
            if buffer.is_empty() {
                return Ok(if oversized || self.line.is_empty() {
                    None
                } else {
                    serde_json::from_slice(&self.line).ok()
                });
            }
            let newline = buffer.iter().position(|&byte| byte == b'\n');
            let end = newline.unwrap_or(buffer.len());
            let consumed = end + usize::from(newline.is_some());
            self.inflated += consumed as u64;
            if self.inflated > MAX_INFLATED_BYTES {
                return Err(Error::Invalid(
                    "Decompressed session exceeds the size limit".into(),
                ));
            }
            oversized |= self.line.len().saturating_add(end) > self.max_line;
            let record = if oversized {
                None
            } else if self.line.is_empty() && newline.is_some() {
                serde_json::from_slice(&buffer[..end]).ok()
            } else {
                self.line.extend_from_slice(&buffer[..end]);
                newline.and_then(|_| serde_json::from_slice(&self.line).ok())
            };
            reader.consume(consumed);
            if record.is_some() {
                return Ok(record);
            }
            if newline.is_some() {
                self.line.clear();
                oversized = false;
            }
        }
    }
}

impl Iterator for Records {
    type Item = Result<RawRecord>;

    fn next(&mut self) -> Option<Self::Item> {
        self.reader.as_ref()?;
        match self.read_record() {
            Ok(Some(record)) => Some(Ok(record)),
            end => {
                self.reader = None;
                end.transpose()
            }
        }
    }
}

/// Prepare one gzip member without touching the raw file. Compression and JSON encoding are
/// intentionally independent of SQLite so a writer transaction never holds the CPU-heavy work.
pub fn prepare_records<'a>(records: impl IntoIterator<Item = &'a RawRecord>) -> Result<Vec<u8>> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    {
        // serde writes individual JSON tokens. Feed the compressor whole buffers.
        let mut json = BufWriter::new(&mut encoder);
        for record in records {
            serde_json::to_writer(&mut json, record)?;
            json.write_all(b"\n")?;
        }
        json.into_inner().map_err(|error| error.into_error())?;
    }
    Ok(encoder.finish()?)
}

/// Append a previously prepared gzip member at the committed raw-file boundary. The caller keeps
/// the collector's single-writer lock while this runs and commits SQLite only after it returns.
pub fn append_prepared(path: &Path, committed_bytes: u64, member: &[u8]) -> Result<u64> {
    if member.is_empty() {
        return Ok(committed_bytes);
    }
    let parent = path
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    create_dir_all(parent)?;
    let mut file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)?;
    let current = file.metadata()?.len();
    if current > committed_bytes {
        file.set_len(committed_bytes)?;
    }
    let base = current.min(committed_bytes);
    file.seek(SeekFrom::Start(base))?;
    file.write_all(member)?;
    file.sync_all()?;
    if base == 0 {
        files::sync_dir(parent)?;
    }
    Ok(file.metadata()?.len())
}

pub fn append_records<'a>(
    path: &Path,
    committed_bytes: u64,
    records: impl IntoIterator<Item = &'a RawRecord>,
) -> Result<u64> {
    let records: Vec<_> = records.into_iter().collect();
    if records.is_empty() {
        if committed_bytes == 0 && !path.exists() {
            return Ok(0);
        }
        return Ok(committed_bytes);
    }
    let member = prepare_records(records.iter().copied())?;
    append_prepared(path, committed_bytes, &member)
}

/// Rewrite only the committed stream and replace the original only when it shrinks.
/// A crash before updating SQLite leaves a larger byte bound, which readers clamp to EOF.
pub fn compact(path: &Path, committed_bytes: u64) -> Result<u64> {
    if committed_bytes == 0 {
        return Ok(0);
    }
    let source = File::open(path)?;
    let bytes = source.metadata()?.len().min(committed_bytes);
    if bytes == 0 {
        return Err(Error::Invalid("Missing committed gzip data".into()));
    }
    let mut size = bytes;
    files::replace_file(path, |file| {
        let mut encoder = GzEncoder::new(file, Compression::default());
        let mut decoder = MultiGzDecoder::new(source.take(bytes)).take(MAX_INFLATED_BYTES + 1);
        if io::copy(&mut decoder, &mut encoder)? > MAX_INFLATED_BYTES {
            return Err(Error::Invalid(
                "Decompressed session exceeds the size limit".into(),
            ));
        }
        size = encoder.finish()?.metadata()?.len();
        Ok(size < bytes)
    })
    .map(|replaced| if replaced { size } else { bytes })
}
