pub mod log;

use crate::emulation::{AlacrittyEmulator, FeedEvents, Snapshot, TerminalEmulator, valid_size};
use log::{
    HEADER_LEN, MAX_LOG_BYTES, Record, decode_header, decode_log, encode_batch, encode_header,
};
use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

const CHECKPOINT: &str = "checkpoint.json";
const OUTPUT_LOG: &str = "output.log";
const MAX_CHECKPOINT_BYTES: usize = 200_000_000;
const MAX_META_BYTES: usize = 64 * 1024;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Checkpoint {
    #[serde(flatten)]
    pub snapshot: Snapshot,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_output_seq: Option<u64>,
    pub checkpointed_at: String,
}

impl Checkpoint {
    fn validate(&self) -> io::Result<()> {
        if !valid_size(self.snapshot.cols, self.snapshot.rows)
            || self.snapshot.scrollback_lines as u64 > MAX_SAFE_INTEGER
            || self.generation.is_some_and(|g| g > MAX_SAFE_INTEGER)
            || self
                .pending_output_seq
                .is_some_and(|s| s > MAX_SAFE_INTEGER)
        {
            return Err(io::Error::other("invalid checkpoint metadata"));
        }
        Ok(())
    }
}

#[derive(Deserialize)]
struct MetaSize {
    cols: u16,
    rows: u16,
}

#[derive(Deserialize)]
struct MetaCwd {
    cwd: Option<String>,
}

pub struct Restored {
    pub emulator: AlacrittyEmulator,
    pub partial: bool,
    pub events: Vec<FeedEvents>,
}

/// Restore a Node-compatible session directory. A matching generation extends the checkpoint.
pub fn restore(dir: &Path) -> io::Result<Restored> {
    let checkpoint_result = read_checkpoint(dir);
    let mut partial = checkpoint_result.is_err();
    let mut checkpoint = checkpoint_result.unwrap_or_default();
    let mut events = Vec::new();
    let mut emulator = if let Some(checkpoint) = &mut checkpoint {
        let mut emulator =
            AlacrittyEmulator::new(checkpoint.snapshot.cols, checkpoint.snapshot.rows)?;
        events = match emulator.replay_snapshot(&checkpoint.snapshot) {
            Ok(events) => events,
            Err(_) => {
                // The UTF-8 carry is a Rust extension. Keep the ANSI checkpoint and avoid
                // extending it with the log when the complete snapshot could not be restored.
                checkpoint.snapshot.pending_utf8_base64.clear();
                return Ok(Restored {
                    events: emulator.replay_snapshot(&checkpoint.snapshot)?,
                    emulator,
                    partial: true,
                });
            }
        };
        emulator
    } else {
        let meta: MetaSize =
            serde_json::from_slice(&read_bounded(&dir.join("meta.json"), MAX_META_BYTES)?)?;
        AlacrittyEmulator::new(meta.cols, meta.rows)?
    };

    let log_bytes = read_optional(&dir.join(OUTPUT_LOG), MAX_LOG_BYTES);
    let log = match log_bytes {
        Ok(Some(bytes)) if bytes.len() > HEADER_LEN => match decode_log(&bytes) {
            Ok(log) if !log.batches.is_empty() => Some(log),
            _ => {
                partial = true;
                None
            }
        },
        Err(_) => {
            partial = true;
            None
        }
        _ => None,
    };
    let recovered = if let Some(log) = log {
        let matches = if let Some(cp) = &checkpoint {
            cp.generation == Some(u64::from(log.generation))
        } else {
            log.generation == 0
        };
        if !matches {
            false
        } else if log.batches.iter().flat_map(|batch| &batch.records).any(
            |record| matches!(record, Record::Resize { cols, rows } if !valid_size(*cols, *rows)),
        ) {
            partial = true;
            false
        } else {
            partial |= log.truncated_tail;
            for batch in log.batches {
                for record in batch.records {
                    match record {
                        Record::Output(text) => {
                            emulator.feed_history_text(&text).record(&mut events)
                        }
                        Record::Resize { cols, rows } => emulator.resize(cols, rows)?,
                        Record::Clear => emulator.clear_scrollback(),
                    }
                }
            }
            true
        }
    } else {
        false
    };
    if !recovered && checkpoint.is_none() {
        return Err(io::Error::other(
            "no recoverable checkpoint or generation-zero log",
        ));
    }
    Ok(Restored {
        emulator,
        partial,
        events,
    })
}

pub fn read_checkpoint(dir: &Path) -> io::Result<Option<Checkpoint>> {
    let Some(bytes) = read_optional(&dir.join(CHECKPOINT), MAX_CHECKPOINT_BYTES)? else {
        return Ok(None);
    };
    let checkpoint: Checkpoint = serde_json::from_slice(&bytes)?;
    checkpoint.validate()?;
    Ok(Some(checkpoint))
}

/// One fenced owner appends records to the generation created by a checkpoint.
pub struct Journal {
    dir: PathBuf,
    file: File,
    len: usize,
    next_record_seq: u32,
    generation: u32,
}

#[cfg(unix)]
#[derive(Serialize, Deserialize)]
pub(crate) struct JournalCursor {
    dev: u64,
    ino: u64,
    len: usize,
    next_record_seq: u32,
    generation: u32,
}

#[cfg(unix)]
impl Journal {
    pub(crate) fn cursor(&self) -> io::Result<JournalCursor> {
        use std::os::unix::fs::MetadataExt;
        let metadata = self.file.metadata()?;
        Ok(JournalCursor {
            dev: metadata.dev(),
            ino: metadata.ino(),
            len: self.len,
            next_record_seq: self.next_record_seq,
            generation: self.generation,
        })
    }

    // Reopen the exact inode at the flushed cut. Never rotate the source's
    // journal while the target may still have to discard its staged sessions.
    pub(crate) fn resume(dir: &Path, cursor: JournalCursor) -> io::Result<Self> {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        let mut file = OpenOptions::new()
            .read(true)
            .append(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(dir.join(OUTPUT_LOG))?;
        let meta = file.metadata()?;
        let mut header = [0; HEADER_LEN];
        if !meta.is_file()
            || meta.nlink() != 1
            || meta.uid() != crate::endpoint::files::uid()
            || (meta.dev(), meta.ino(), meta.len()) != (cursor.dev, cursor.ino, cursor.len as u64)
        {
            return Err(io::Error::other("terminal journal changed"));
        }
        file.read_exact(&mut header)?;
        if header != encode_header(cursor.generation) {
            return Err(io::Error::other("terminal journal generation changed"));
        }
        Ok(Self {
            dir: dir.to_owned(),
            file,
            len: cursor.len,
            next_record_seq: cursor.next_record_seq,
            generation: cursor.generation,
        })
    }
}

impl Journal {
    pub fn checkpoint(dir: &Path, snapshot: Snapshot, checkpointed_at: String) -> io::Result<Self> {
        // Only when acquiring a directory (including after an interrupted
        // publication) reconcile both files. Skip the potentially huge ANSI strings.
        #[derive(Deserialize)]
        struct Header {
            generation: Option<u64>,
        }
        let previous = read_optional(&dir.join(CHECKPOINT), MAX_CHECKPOINT_BYTES)
            .ok()
            .flatten()
            .and_then(|bytes| serde_json::from_slice::<Header>(&bytes).ok())
            .and_then(|header| header.generation)
            .filter(|value| *value <= MAX_SAFE_INTEGER);
        let log_generation = read_log_generation(dir)?.map(u64::from);
        let last = previous
            .into_iter()
            .chain(log_generation)
            .max()
            .unwrap_or(0);
        Self::publish(dir, snapshot, checkpointed_at, last)
    }

    pub fn rotate(&self, snapshot: Snapshot, checkpointed_at: String) -> io::Result<Self> {
        Self::publish(&self.dir, snapshot, checkpointed_at, self.generation.into())
    }

    fn publish(
        dir: &Path,
        mut snapshot: Snapshot,
        checkpointed_at: String,
        last: u64,
    ) -> io::Result<Self> {
        create_private_dir(dir)?;
        let generation = last
            .checked_add(1)
            .and_then(|next| u32::try_from(next).ok())
            .ok_or_else(|| io::Error::other("OCKL generation exhausted"))?;
        if snapshot.cwd.is_none() {
            snapshot.cwd = read_bounded(&dir.join("meta.json"), MAX_META_BYTES)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<MetaCwd>(&bytes).ok())
                .and_then(|meta| meta.cwd);
        }
        let checkpoint = Checkpoint {
            snapshot,
            generation: Some(u64::from(generation)),
            pending_output_seq: None,
            checkpointed_at,
        };
        checkpoint.validate()?;
        let bytes = serde_json::to_vec(&checkpoint)?;
        if bytes.len() > MAX_CHECKPOINT_BYTES {
            return Err(io::Error::other(
                "checkpoint exceeds Node history byte limit",
            ));
        }
        // If publication stops after checkpoint rename, the old generation is ignored on restore.
        replace_file(dir, CHECKPOINT, &bytes)?;
        replace_file(dir, OUTPUT_LOG, &encode_header(generation))?;
        let file = OpenOptions::new().append(true).open(dir.join(OUTPUT_LOG))?;
        Ok(Self {
            dir: dir.to_owned(),
            file,
            len: HEADER_LEN,
            next_record_seq: 1,
            generation,
        })
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn append(&mut self, records: &[Record]) -> io::Result<()> {
        let next = self
            .next_record_seq
            .checked_add(1)
            .ok_or_else(|| io::Error::other("OCKL sequence exhausted"))?;
        let batch = encode_batch(self.next_record_seq, records)?;
        if self.len + batch.len() > MAX_LOG_BYTES {
            return Err(io::Error::other("OCKL log requires checkpoint"));
        }
        let actual = self.file.metadata()?.len();
        if actual != self.len as u64 {
            return Err(io::Error::other("OCKL log changed since opening"));
        }
        if let Err(error) = self.file.write_all(&batch) {
            self.file.set_len(self.len as u64)?;
            return Err(error);
        }
        self.len += batch.len();
        self.next_record_seq = next;
        Ok(())
    }
}

fn read_log_generation(dir: &Path) -> io::Result<Option<u32>> {
    let mut file = match File::open(dir.join(OUTPUT_LOG)) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let mut header = [0; HEADER_LEN];
    match file.read_exact(&mut header) {
        Ok(()) => Ok(decode_header(&header)),
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => Ok(None),
        Err(error) => Err(error),
    }
}

fn replace_file(dir: &Path, name: &str, bytes: &[u8]) -> io::Result<()> {
    let mut temp = tempfile::NamedTempFile::new_in(dir)?;
    temp.write_all(bytes)?;
    temp.as_file().sync_all()?;
    temp.persist(dir.join(name))?;
    #[cfg(unix)]
    File::open(dir)?.sync_all()?;
    Ok(())
}

fn create_private_dir(dir: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        builder.mode(0o700).create(dir)?;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(not(unix))]
    builder.create(dir)?;
    Ok(())
}

fn read_optional(path: &Path, limit: usize) -> io::Result<Option<Vec<u8>>> {
    match read_bounded(path, limit) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn read_bounded(path: &Path, limit: usize) -> io::Result<Vec<u8>> {
    let file = File::open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.len() > limit as u64 {
        return Err(io::Error::other("invalid history file size or type"));
    }
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > limit {
        return Err(io::Error::other("history file exceeds byte limit"));
    }
    Ok(bytes)
}

pub(crate) mod owner;

const VIEWPORT: &str = "viewport.json";
const MAX_VIEWPORT_BYTES: usize = 512 * 1024;

// This cache never drives the live emulator. Both files must still describe
// the exact cut before a read-only viewport can be served during cold replay.
#[derive(Serialize, Deserialize, PartialEq)]
struct DiskCut {
    generation: u32,
    checkpoint: (u64, std::time::SystemTime),
    log: (u64, std::time::SystemTime),
}

impl DiskCut {
    fn read(dir: &Path) -> Option<Self> {
        let stamp = |name| {
            let meta = fs::symlink_metadata(dir.join(name)).ok()?;
            meta.is_file()
                .then_some((meta.len(), meta.modified().ok()?))
        };
        Some(Self {
            checkpoint: stamp(CHECKPOINT)?,
            log: stamp(OUTPUT_LOG)?,
            generation: read_log_generation(dir).ok()??,
        })
    }
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Viewport {
    cut: DiskCut,
    pub snapshot: Snapshot,
    pub frame_restore: Option<String>,
}

impl Viewport {
    pub(crate) fn read(dir: &Path) -> Option<Self> {
        let path = dir.join(VIEWPORT);
        if !fs::symlink_metadata(&path).ok()?.is_file() {
            return None;
        }
        let bytes = read_bounded(&path, MAX_VIEWPORT_BYTES).ok()?;
        let viewport: Self = serde_json::from_slice(&bytes).ok()?;
        (valid_size(viewport.snapshot.cols, viewport.snapshot.rows)
            && viewport.cut == DiskCut::read(dir)?)
        .then_some(viewport)
    }
}

impl Journal {
    pub(crate) fn cache_viewport(&self, capture: Option<crate::emulation::SnapshotCapture>) {
        let Some(capture) = capture else { return };
        let Some(mut snapshot) = capture.bounded_snapshot(0, MAX_VIEWPORT_BYTES) else {
            return;
        };
        snapshot.scrollback_lines = capture.history_rows();
        snapshot.pending_utf8_base64.clear();
        let Some(cut) = DiskCut::read(&self.dir) else {
            return;
        };
        if cut.generation != self.generation || cut.log.0 != self.len as u64 {
            return;
        }
        let viewport = Viewport {
            cut,
            snapshot,
            frame_restore: capture.frame_restore().map(str::to_owned),
        };
        // An optional cache miss only delays the first preview. The authoritative
        // checkpoint and OCKL publication retain their durability guarantees.
        let Ok(bytes) = serde_json::to_vec(&viewport) else {
            return;
        };
        if bytes.len() <= MAX_VIEWPORT_BYTES
            && let Ok(mut temp) = tempfile::NamedTempFile::new_in(&self.dir)
            && temp.write_all(&bytes).is_ok()
        {
            let _ = temp.persist(self.dir.join(VIEWPORT));
        }
    }
}

#[cfg(test)]
mod viewport_tests {
    use super::*;
    use crate::emulation::FeedSource;

    #[test]
    fn stale_preview_is_rejected_across_append_rotation_and_corruption() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let mut emulator = AlacrittyEmulator::new(80, 4).unwrap();
        emulator.feed(b"start", FeedSource::Live);
        let mut journal =
            Journal::checkpoint(dir, emulator.export_snapshot(), "first".into()).unwrap();
        journal.cache_viewport(Some(emulator.snapshot_capture(0)));
        assert!(
            Viewport::read(dir)
                .unwrap()
                .snapshot
                .snapshot_ansi
                .contains("start")
        );
        journal.append(&[Record::Output(" tail".into())]).unwrap();
        assert!(Viewport::read(dir).is_none());
        emulator.feed(b" tail", FeedSource::Live);
        journal.cache_viewport(Some(emulator.snapshot_capture(0)));
        assert!(
            Viewport::read(dir)
                .unwrap()
                .snapshot
                .snapshot_ansi
                .contains("start tail")
        );
        let _rotated = journal
            .rotate(emulator.export_snapshot(), "next".into())
            .unwrap();
        assert!(Viewport::read(dir).is_none());
        fs::write(dir.join(VIEWPORT), b"corrupt").unwrap();
        assert!(Viewport::read(dir).is_none());
        assert!(
            restore(dir)
                .unwrap()
                .emulator
                .export_snapshot()
                .snapshot_ansi
                .contains("start tail")
        );
    }
}
