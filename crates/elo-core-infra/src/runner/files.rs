use std::collections::VecDeque;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
#[cfg(unix)]
use std::os::unix::fs::MetadataExt as _;
use std::path::PathBuf;
use std::time::SystemTime;

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::traits::{RemoteEntry, RemoteReadResult};
use serde::Deserialize;
#[cfg(unix)]
use walkdir::os::unix::MetadataExt as _;

use crate::io_error;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct FileMetadata {
    pub size: u64,
    mtime_ms: i64,
    inode: Option<u64>,
}

fn mtime_ms(modified: std::io::Result<SystemTime>) -> i64 {
    modified.map_or(0, |time| {
        let time = time::OffsetDateTime::from(time);
        (time.unix_timestamp_nanos() / 1_000_000) as i64
    })
}

pub(super) fn validate_path(path: &str) -> CoreResult<()> {
    if path.is_empty() || path.contains('\0') {
        return Err(CoreError::invalid_argument("Invalid file path"));
    }
    Ok(())
}

fn local_path(path: &str) -> CoreResult<PathBuf> {
    if path == "~" || path.starts_with("~/") || (cfg!(windows) && path.starts_with("~\\")) {
        let home = dirs::home_dir().ok_or_else(|| {
            CoreError::new(ErrorCode::Unavailable, "Home directory is unavailable")
        })?;
        // Remove the separator as well so an absolute path cannot replace home.
        let relative = path[1..].trim_start_matches(|character| {
            character == '/' || (cfg!(windows) && character == '\\')
        });
        Ok(home.join(relative))
    } else {
        Ok(PathBuf::from(path))
    }
}

pub(super) async fn list_local(
    path: &str,
    recursive: bool,
    since: Option<i64>,
    limit: usize,
) -> CoreResult<(Vec<RemoteEntry>, bool)> {
    let path = local_path(path)?;
    tokio::task::spawn_blocking(move || {
        let mut pending = VecDeque::from([path]);
        let mut entries = Vec::new();
        while let Some(directory) = pending.pop_front() {
            let children = walkdir::WalkDir::new(directory)
                .min_depth(1)
                .max_depth(1)
                .follow_links(false)
                .sort_by_file_name();
            for child in children.into_iter().filter_map(Result::ok) {
                let Ok(info) = child.metadata() else { continue };
                let is_dir = info.is_dir();
                if !is_dir && !info.is_file() {
                    continue;
                }
                let path = child.into_path();
                let Some(name) = path.to_str() else { continue };
                let mtime_ms = mtime_ms(info.modified());
                if !is_dir && since.is_some_and(|since| mtime_ms <= since) {
                    continue;
                }
                if entries.len() == limit {
                    return (entries, true);
                }
                entries.push(RemoteEntry {
                    path: name.into(),
                    size: info.len(),
                    mtime_ms,
                    #[cfg(unix)]
                    inode: Some(info.ino()),
                    #[cfg(not(unix))]
                    inode: None,
                    is_dir,
                });
                if is_dir && recursive {
                    pending.push_back(path);
                }
            }
        }
        (entries, false)
    })
    .await
    .map_err(|error| CoreError::internal(format!("Directory reader failed: {error}")))
}

pub(super) async fn read_local(
    path: &str,
    offset: u64,
    max_bytes: usize,
) -> CoreResult<RemoteReadResult> {
    let path = local_path(path)?;
    tokio::task::spawn_blocking(move || {
        let io = |error| io_error("Unable to read local file", error);
        if !fs::metadata(&path).map_err(io)?.is_file() {
            return Err(CoreError::invalid_argument("Path must be a regular file"));
        }
        let mut file = File::open(path).map_err(io)?;
        let info = file.metadata().map_err(io)?;
        if !info.is_file() {
            return Err(CoreError::invalid_argument("Path must be a regular file"));
        }
        let metadata = FileMetadata {
            size: info.len(),
            mtime_ms: mtime_ms(info.modified()),
            #[cfg(unix)]
            inode: Some(info.ino()),
            #[cfg(not(unix))]
            inode: None,
        };
        let length = (max_bytes as u64).min(metadata.size.saturating_sub(offset));
        let mut bytes = Vec::with_capacity(length as usize);
        if length > 0 {
            file.seek(SeekFrom::Start(offset)).map_err(io)?;
            file.take(length).read_to_end(&mut bytes).map_err(io)?;
        }
        Ok(decode_chunk(&bytes, metadata, offset))
    })
    .await
    .map_err(|error| CoreError::internal(format!("File reader failed: {error}")))?
}

pub(super) fn decode_chunk(bytes: &[u8], metadata: FileMetadata, offset: u64) -> RemoteReadResult {
    let mut consumed = bytes.len();
    if offset.saturating_add(consumed as u64) < metadata.size {
        for (index, byte) in bytes.iter().enumerate().rev().take(3) {
            let width = match byte {
                0x80..=0xbf => continue,
                0xc2..=0xdf => 2,
                0xe0..=0xef => 3,
                0xf0..=0xf4 => 4,
                _ => 1,
            };
            // Short reads and invalid data still make progress.
            if index > 0 && bytes.len() - index < width {
                consumed = index;
            }
            break;
        }
    }
    RemoteReadResult {
        data: String::from_utf8_lossy(&bytes[..consumed]).into_owned(),
        bytes_read: consumed as u64,
        size: metadata.size,
        mtime_ms: metadata.mtime_ms,
        inode: metadata.inode,
        eof: offset.saturating_add(consumed as u64) >= metadata.size,
    }
}
