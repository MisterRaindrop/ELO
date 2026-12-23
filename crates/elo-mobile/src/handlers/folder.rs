//! Validation and extraction for the iOS MOSHIF01 directory transfer format.
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::Path;

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;

use super::artifacts::validate_relative_path;
use super::files::OpenedEntry;

pub const MAX_CONTENT_BYTES: usize = 64 * 1024 * 1024;
const MAX_MANIFEST_BYTES: usize = 256 * 1024;
const HEADER_BYTES: usize = 12;
pub const MAX_WIRE_BYTES: usize = HEADER_BYTES + MAX_MANIFEST_BYTES + MAX_CONTENT_BYTES;
pub const CONTENT_TYPE: &str = "application/vnd.moshi.folder";
const MAGIC: &[u8; 8] = b"MOSHIF01";

#[derive(Deserialize, Serialize)]
struct Manifest {
    version: u32,
    entries: Vec<Entry>,
}

#[derive(Deserialize, Serialize)]
struct Entry {
    path: String,
    kind: Kind,
    size: usize,
}

#[derive(Clone, Copy, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Directory,
    File,
}

pub struct FolderBundle<'a> {
    entries: Vec<Entry>,
    content: &'a [u8],
}

impl<'a> FolderBundle<'a> {
    pub fn decode(wire: &'a [u8]) -> CoreResult<Self> {
        if !(HEADER_BYTES..=MAX_WIRE_BYTES).contains(&wire.len()) || &wire[..8] != MAGIC {
            return Err(invalid());
        }
        let length = u32::from_be_bytes(wire[8..12].try_into().unwrap()) as usize;
        if !(1..=MAX_MANIFEST_BYTES).contains(&length) || HEADER_BYTES + length > wire.len() {
            return Err(invalid());
        }
        let boundary = HEADER_BYTES + length;
        let manifest: Manifest =
            serde_json::from_slice(&wire[HEADER_BYTES..boundary]).map_err(|_| invalid())?;
        if manifest.version != 1 || manifest.entries.len() > 1_000 {
            return Err(invalid());
        }
        let mut paths = HashMap::new();
        let mut folded = HashSet::new();
        let mut bytes = 0usize;
        for entry in &manifest.entries {
            validate_relative_path(&entry.path)?;
            let parts = entry.path.split('/');
            if entry.path.len() > 1024
                || parts.clone().count() > 32
                || parts.into_iter().any(|part| part.len() > 240)
                || !folded.insert(entry.path.to_lowercase())
                || (entry.kind == Kind::Directory && entry.size != 0)
                || entry
                    .path
                    .rsplit_once('/')
                    .is_some_and(|(parent, _)| paths.get(parent) != Some(&Kind::Directory))
            {
                return Err(invalid());
            }
            bytes = bytes
                .checked_add(entry.size)
                .filter(|size| *size <= MAX_CONTENT_BYTES)
                .ok_or_else(invalid)?;
            paths.insert(entry.path.as_str(), entry.kind);
        }
        let content = &wire[boundary..];
        if content.len() != bytes {
            return Err(invalid());
        }
        Ok(Self {
            entries: manifest.entries,
            content,
        })
    }

    /// Extract into a new child of an app-owned staging directory. File create
    /// uses exclusive creation, including on case-insensitive filesystems.
    pub async fn unpack_new(&self, directory: &Path) -> CoreResult<()> {
        create_dir(directory).await.map_err(|_| io_error())?;
        let mut content = self.content;
        for entry in &self.entries {
            let path = directory.join(&entry.path);
            match entry.kind {
                Kind::Directory => create_dir(&path).await.map_err(|_| io_error())?,
                Kind::File => {
                    let mut options = tokio::fs::OpenOptions::new();
                    options.create_new(true).write(true);
                    #[cfg(unix)]
                    options.mode(0o600);
                    let mut file = options.open(path).await.map_err(|_| io_error())?;
                    let (bytes, rest) = content.split_at(entry.size);
                    file.write_all(bytes).await.map_err(|_| io_error())?;
                    file.flush().await.map_err(|_| io_error())?;
                    content = rest;
                }
            }
        }
        Ok(())
    }
}

pub(super) fn pack_scoped(root: OpenedEntry) -> CoreResult<Vec<u8>> {
    fn collect(
        directory: &OpenedEntry,
        parent: &str,
        entries: &mut Vec<Entry>,
        content: &mut Vec<u8>,
    ) -> CoreResult<()> {
        for child in directory.children()? {
            if entries.len() >= 1_000 {
                return Err(invalid());
            }
            let name = child.map_err(|_| io_error())?.file_name();
            let name_str = name.to_str().ok_or_else(invalid)?;
            let path = if parent.is_empty() {
                name_str.to_owned()
            } else {
                format!("{parent}/{name_str}")
            };
            if name_str.len() > 240 || path.len() > 1024 || path.split('/').count() > 32 {
                return Err(invalid());
            }
            validate_relative_path(&path)?;
            let child = directory.child(&name, None)?;
            if child.metadata.is_dir() {
                entries.push(Entry {
                    path: path.clone(),
                    kind: Kind::Directory,
                    size: 0,
                });
                collect(&child, &path, entries, content)?;
            } else {
                let remaining = MAX_CONTENT_BYTES - content.len();
                if child.metadata.len() > remaining as u64 {
                    return Err(invalid());
                }
                let size = child
                    .file
                    .take(remaining as u64 + 1)
                    .read_to_end(content)
                    .map_err(|_| io_error())?;
                if size > remaining {
                    return Err(invalid());
                }
                entries.push(Entry {
                    path,
                    kind: Kind::File,
                    size,
                });
            }
        }
        Ok(())
    }

    let mut entries = Vec::new();
    let mut content = Vec::new();
    collect(&root, "", &mut entries, &mut content)?;
    let manifest = serde_json::to_vec(&Manifest {
        version: 1,
        entries,
    })
    .map_err(|_| invalid())?;
    if manifest.len() > MAX_MANIFEST_BYTES {
        return Err(invalid());
    }
    let mut wire = Vec::with_capacity(HEADER_BYTES + manifest.len() + content.len());
    wire.extend_from_slice(MAGIC);
    wire.extend_from_slice(&(manifest.len() as u32).to_be_bytes());
    wire.extend_from_slice(&manifest);
    wire.extend(content);
    FolderBundle::decode(&wire)?;
    Ok(wire)
}

async fn create_dir(path: &Path) -> std::io::Result<()> {
    let options = tokio::fs::DirBuilder::new();
    #[cfg(unix)]
    let options = {
        let mut options = options;
        options.mode(0o700);
        options
    };
    options.create(path).await
}

fn invalid() -> CoreError {
    CoreError::invalid_argument("invalid mobile folder transfer")
}
fn io_error() -> CoreError {
    CoreError::new(ErrorCode::IoError, "folder extraction failed")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn wire(entries: Value, data: &[u8]) -> Vec<u8> {
        let manifest = serde_json::to_vec(&json!({"version":1,"entries":entries})).unwrap();
        let mut bytes = MAGIC.to_vec();
        bytes.extend_from_slice(&(manifest.len() as u32).to_be_bytes());
        bytes.extend(manifest);
        bytes.extend(data);
        bytes
    }

    #[tokio::test]
    async fn valid_bundle_and_traversal_or_size_rejected() {
        let file = |path: &str| json!({"path":path,"kind":"file","size":3});
        let entries = json!([{"path":"src","kind":"directory","size":0},file("src/main.rs")]);
        let bytes = wire(entries.clone(), b"abc");
        let bundle = FolderBundle::decode(&bytes).unwrap();
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("new");
        bundle.unpack_new(&directory).await.unwrap();
        assert_eq!(
            std::fs::read(directory.join("src/main.rs")).unwrap(),
            b"abc"
        );
        assert!(bundle.unpack_new(&directory).await.is_err());
        assert!(FolderBundle::decode(&wire(entries, b"abcd")).is_err());
        for path in [
            "../secret",
            "a/../secret",
            "/root",
            "D:\\file",
            "src/main.rs",
            "CON.txt",
        ] {
            assert!(FolderBundle::decode(&wire(json!([file(path)]), b"abc")).is_err());
        }
        assert!(FolderBundle::decode(&wire(json!([file("one"), file("ONE")]), b"abcdef")).is_err());
    }
}
