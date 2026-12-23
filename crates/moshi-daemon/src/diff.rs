use crate::emulation::{AlacrittyEmulator, FeedSource, Snapshot, TerminalEmulator, Utf8Stream};
use crate::history::{self, Journal, log::Record};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde::Deserialize;
use serde_json::{Value, json};
use std::io::{self, BufRead, Write};
use std::path::PathBuf;

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Op {
    Feed { bytes_base64: String },
    Resize { cols: u16, rows: u16 },
    Attach { client_id: String },
    Checkpoint { dir: Option<PathBuf> },
    RestoreFromDisk { dir: PathBuf },
    ExportSnapshot,
    RestoreSnapshot { snapshot: Snapshot },
    Clear,
}

struct Session {
    emulator: AlacrittyEmulator,
    journal: Option<Journal>,
    disk_decode: Utf8Stream,
}

impl Session {
    fn new() -> io::Result<Self> {
        Ok(Self {
            emulator: AlacrittyEmulator::new(80, 24)?,
            journal: None,
            disk_decode: Utf8Stream::default(),
        })
    }

    fn step(&mut self, op: Op) -> io::Result<Value> {
        let response = match op {
            Op::Feed { bytes_base64 } => {
                let bytes = STANDARD.decode(bytes_base64).map_err(io::Error::other)?;
                let events = self.emulator.feed(&bytes, FeedSource::Live);
                if let Some(journal) = &mut self.journal {
                    let text = self.disk_decode.push(&bytes);
                    if !text.is_empty() {
                        journal.append(&[Record::Output(text)])?;
                    }
                }
                json!({ "events": events })
            }
            Op::Resize { cols, rows } => {
                self.emulator.resize(cols, rows)?;
                self.append(Record::Resize { cols, rows })?;
                json!({})
            }
            Op::Clear => {
                self.emulator.clear_scrollback();
                self.append(Record::Clear)?;
                json!({})
            }
            Op::Attach { client_id } => {
                json!({ "clientId": client_id, "state": self.emulator.state() })
            }
            Op::ExportSnapshot => self.snapshot_response(),
            Op::Checkpoint { dir } => {
                let snapshot = self.emulator.export_snapshot();
                if let Some(dir) = dir.or_else(|| {
                    self.journal
                        .as_ref()
                        .map(|journal| journal.dir().to_owned())
                }) {
                    let at = time::OffsetDateTime::now_utc()
                        .format(&time::format_description::well_known::Rfc3339)
                        .map_err(io::Error::other)?;
                    self.journal = Some(match self.journal.take().filter(|j| j.dir() == dir) {
                        Some(journal) => journal.rotate(snapshot.clone(), at)?,
                        None => Journal::checkpoint(&dir, snapshot.clone(), at)?,
                    });
                    // The log stores decoded Unicode scalars. A carried prefix is represented
                    // by the snapshot extension and must not be replayed before that scalar again.
                    self.disk_decode
                        .restore_pending(&snapshot.pending_utf8_base64)?;
                }
                json!({ "snapshot": snapshot, "state": self.emulator.state() })
            }
            Op::RestoreSnapshot { snapshot } => {
                self.emulator.restore_snapshot(&snapshot)?;
                self.journal = None;
                json!({ "state": self.emulator.state() })
            }
            Op::RestoreFromDisk { dir } => {
                let restored = history::restore(&dir)?;
                self.emulator = restored.emulator;
                self.journal = None;
                json!({
                    "partial": restored.partial,
                    "state": self.emulator.state(),
                    "events": restored.events,
                })
            }
        };
        Ok(response)
    }

    fn append(&mut self, record: Record) -> io::Result<()> {
        if let Some(journal) = &mut self.journal {
            journal.append(&[record])?;
        }
        Ok(())
    }

    fn snapshot_response(&self) -> Value {
        json!({ "snapshot": self.emulator.export_snapshot(), "state": self.emulator.state() })
    }
}

pub fn run(input: impl BufRead, mut output: impl Write) -> io::Result<()> {
    let mut session = Session::new()?;
    for (index, line) in input.lines().enumerate() {
        let line = line?;
        let op: Op = serde_json::from_str(&line).map_err(|error| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("line {}: {error}", index + 1),
            )
        })?;
        let result = session
            .step(op)
            .map_err(|error| io::Error::other(format!("line {}: {error}", index + 1)))?;
        serde_json::to_writer(&mut output, &result)?;
        output.write_all(b"\n")?;
        output.flush()?;
    }
    Ok(())
}
