//! File access is rooted independently of terminal access. Canonicalize before
//! authorizing, then reopen without following symlinks, including ancestors.
mod git;

use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

use elo_mobile::handlers::{Download, OpenedEntry, UploadBody, folder, sha256_hex, upload_bytes};
use elo_mobile::server::gateway_timestamp;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde_json::{Value, json};

use super::tier_t::random_id;
use crate::io_error;

const TEXT_MAX: usize = 2 * 1024 * 1024;

#[derive(Clone)]
pub(super) struct Files {
    roots: Arc<[PathBuf]>,
    uplink_config: PathBuf,
    writes: Arc<Mutex<()>>,
    git_writes: Arc<tokio::sync::Mutex<()>>,
}

fn denied() -> CoreError {
    CoreError::forbidden("outside workspace roots or unsafe path")
}

fn invalid() -> CoreError {
    CoreError::invalid_argument("invalid file or Git parameters")
}

fn path_error(error: io::Error) -> CoreError {
    match error.kind() {
        io::ErrorKind::NotFound => CoreError::not_found("file or directory not found"),
        _ => denied(),
    }
}

fn string<'a>(input: &'a Value, key: &str) -> CoreResult<&'a str> {
    input[key]
        .as_str()
        .filter(|s| !s.is_empty() && !s.contains('\0'))
        .ok_or_else(invalid)
}

fn modified(meta: &fs::Metadata) -> String {
    let ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |t| t.as_millis().min(253_402_300_799_999) as i64);
    gateway_timestamp(ms)
}

async fn blocking<T: Send + 'static>(
    job: impl FnOnce() -> CoreResult<T> + Send + 'static,
) -> CoreResult<T> {
    tokio::task::spawn_blocking(job)
        .await
        .map_err(|_| CoreError::internal("file worker failed"))?
}

impl Files {
    pub fn new(mut roots: Vec<PathBuf>, home: &Path) -> CoreResult<Self> {
        if roots.is_empty() {
            roots.push(home.to_owned());
        }
        for root in &mut roots {
            *root = root.canonicalize().map_err(path_error)?;
            if !root.is_dir() || root.to_str().is_none() {
                return Err(CoreError::invalid_argument("--root requires a directory"));
            }
        }
        let config = home.join(".config/elo-uplink");
        Ok(Self {
            uplink_config: config.canonicalize().unwrap_or(config),
            roots: roots.into(),
            writes: Arc::default(),
            git_writes: Arc::default(),
        })
    }

    fn root(&self, path: &Path) -> CoreResult<&Path> {
        // HOME is the default workspace. A read-only grant must not expose
        // the host identity or the credential used to authenticate push wakes.
        if path.starts_with(&self.uplink_config) {
            return Err(denied());
        }
        self.roots
            .iter()
            .find(|root| path.starts_with(root))
            .map(PathBuf::as_path)
            .ok_or_else(denied)
    }

    fn resolve(&self, raw: &str, create: bool) -> CoreResult<PathBuf> {
        if raw.len() > 4096 || raw.contains('\0') {
            return Err(invalid());
        }
        let raw = raw.strip_prefix("~/").unwrap_or(raw);
        let path = self.roots[0].join(if raw == "~" { "" } else { raw });
        if path.components().any(|part| part == Component::ParentDir) {
            return Err(denied());
        }
        let path = match path.symlink_metadata() {
            Err(e) if create && e.kind() == io::ErrorKind::NotFound => {
                let parent = path
                    .parent()
                    .ok_or_else(invalid)?
                    .canonicalize()
                    .map_err(path_error)?;
                parent.join(path.file_name().ok_or_else(invalid)?)
            }
            Err(e) => return Err(path_error(e)),
            Ok(meta) => path.canonicalize().map_err(|e| {
                if meta.is_symlink() {
                    denied()
                } else {
                    path_error(e)
                }
            })?,
        };
        self.root(&path)?;
        if path.to_str().is_none() {
            return Err(invalid());
        }
        Ok(path)
    }

    pub fn directory(&self, requested: &str) -> CoreResult<PathBuf> {
        let path = self.resolve(requested, false)?;
        self.open(&path, true)?;
        Ok(path)
    }

    fn open(&self, path: &Path, directory: bool) -> CoreResult<OpenedEntry> {
        let root = self.root(path)?;
        OpenedEntry::walk(
            root,
            path.strip_prefix(root).map_err(|_| denied())?,
            directory,
        )
    }

    fn list(&self, path: &Path) -> CoreResult<Value> {
        let dir = self.open(path, true)?;
        let mut entries = Vec::new();
        let mut truncated = false;
        for entry in dir.children()? {
            if entries.len() == 2000 {
                truncated = true;
                break;
            }
            let entry = entry.map_err(path_error)?;
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            let Ok(meta) = entry.metadata() else { continue };
            let kind = if meta.is_dir() {
                "directory"
            } else if meta.is_symlink() {
                "symlink"
            } else if meta.is_file() {
                "file"
            } else {
                continue;
            };
            entries.push(json!({"name":name, "path":entry.path(), "kind":kind,
                "size":meta.len(), "modifiedAt":modified(&meta)}));
        }
        let key = |v: &Value| v["kind"] != "directory";
        entries.sort_by(|a, b| {
            key(a)
                .cmp(&key(b))
                .then_with(|| a["name"].as_str().cmp(&b["name"].as_str()))
        });
        let parent = path.parent().filter(|p| self.root(p).is_ok());
        Ok(json!({"path":path,"parentPath":parent,"entries":entries,"truncated":truncated}))
    }

    fn read(&self, path: &Path) -> CoreResult<Value> {
        let entry = self.open(path, false)?;
        let size = entry.metadata.len();
        let mut bytes = Vec::new();
        entry
            .file
            .take(TEXT_MAX as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(io_error)?;
        let truncated = bytes.len() > TEXT_MAX || size > TEXT_MAX as u64;
        bytes.truncate(TEXT_MAX);
        // A valid multibyte character can straddle the preview boundary.
        if truncated
            && let Err(e) = std::str::from_utf8(&bytes)
            && e.error_len().is_none()
        {
            bytes.truncate(e.valid_up_to());
        }
        let binary = bytes.contains(&0) || std::str::from_utf8(&bytes).is_err();
        let kind = if binary {
            "binary"
        } else if truncated {
            "too-large"
        } else {
            "text"
        };
        let mut result =
            json!({"path":path, "size":size, "kind":kind, "binary":binary, "truncated":truncated});
        if !binary {
            if !truncated {
                result["sha256"] = json!(sha256_hex(&bytes));
            }
            result["content"] = String::from_utf8(bytes).map_err(|_| invalid())?.into();
        }
        Ok(result)
    }

    fn write(&self, path: &Path, bytes: &[u8], expected: Option<&str>) -> CoreResult<Value> {
        self.root(path)?;
        let _lock = self.writes.lock().unwrap();
        let parent = path.parent().ok_or_else(denied)?;
        let directory = self.open(parent, true)?;
        let dir = pinned_directory(&directory, parent);
        let dest = dir.join(path.file_name().ok_or_else(invalid)?);
        let permissions = match dest.symlink_metadata() {
            Ok(m) if m.is_file() => Some(m.permissions()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            _ => return Err(denied()),
        };
        if let Some(hash) = expected
            && (permissions.is_none() || self.read(path)?["sha256"] != hash)
        {
            return Err(CoreError::new(ErrorCode::Conflict, "file_conflict"));
        }
        let tmp = dir.join(format!(".elo-{}.tmp", random_id().map_err(io_error)?));
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)
            .map_err(io_error)?;
        let publish = || -> io::Result<()> {
            file.write_all(bytes)?;
            if let Some(mode) = permissions {
                file.set_permissions(mode)?;
            }
            file.sync_all()?;
            fs::rename(&tmp, dest)
        };
        if let Err(e) = publish() {
            let _ = fs::remove_file(tmp);
            return Err(io_error(e));
        }
        Ok(json!({"ok":true,"path":path,"bytes":bytes.len(),"sha256":sha256_hex(bytes)}))
    }

    fn search(&self, path: &Path, input: &Value) -> CoreResult<Value> {
        let query = input["query"].as_str().ok_or_else(invalid)?.to_lowercase();
        if query.len() > 1024 {
            return Err(invalid());
        }
        let limit = input["limit"].as_u64().unwrap_or(40).clamp(1, 200) as usize;
        let depth = input["maxDepth"].as_u64().unwrap_or(12).min(16);
        let mut pending = vec![(path.to_owned(), 0)];
        let mut files = Vec::new();
        let mut visited = 0;
        let mut truncated = false;
        'walk: while let Some((next, level)) = pending.pop() {
            let entries = match self.open(&next, true).and_then(|entry| entry.children()) {
                Ok(entries) => entries,
                Err(_) if level > 0 => continue,
                Err(e) => return Err(e),
            };
            for entry in entries.flatten() {
                visited += 1;
                if visited > 20_000 || files.len() == limit {
                    truncated = true;
                    break 'walk;
                }
                let Ok(name) = entry.file_name().into_string() else {
                    continue;
                };
                if matches!(name.as_str(), ".git" | "node_modules" | "target") {
                    continue;
                }
                let Ok(kind) = entry.file_type() else {
                    continue;
                };
                let full = entry.path();
                if kind.is_dir() && level < depth {
                    pending.push((full, level + 1));
                } else if kind.is_file() {
                    let relative = full.strip_prefix(path).map_err(|_| denied())?;
                    if relative.to_string_lossy().to_lowercase().contains(&query) {
                        files.push(json!({"path":full,"name":name,"relativePath":relative}));
                    }
                }
            }
        }
        Ok(json!({"files":files,"truncated":truncated}))
    }

    pub async fn command(&self, name: &'static str, input: Value) -> CoreResult<Value> {
        if name.starts_with("remote-git") {
            return self.git(name, input).await;
        }
        let files = self.clone();
        blocking(move || match name {
            "remote-directory:list" => {
                files.list(&files.resolve(input["path"].as_str().unwrap_or(""), false)?)
            }
            "remote-file:read" => files.read(&files.resolve(string(&input, "path")?, false)?),
            "remote-file:write" => {
                let path = files.resolve(string(&input, "path")?, true)?;
                let text = input["content"]
                    .as_str()
                    .filter(|v| v.len() <= TEXT_MAX && !v.contains('\0'))
                    .ok_or_else(invalid)?;
                let expected = input
                    .get("expectedSha256")
                    .map(|_| string(&input, "expectedSha256"))
                    .transpose()?;
                files.write(&path, text.as_bytes(), expected)
            }
            "remote-files:search" => files.search(
                &files.resolve(
                    input["directory"]
                        .as_str()
                        .or(input["path"].as_str())
                        .unwrap_or(""),
                    false,
                )?,
                &input,
            ),
            _ => Err(invalid()),
        })
        .await
    }

    pub async fn download(&self, input: Value) -> CoreResult<Download> {
        let files = self.clone();
        let (name, entry) = blocking(move || {
            let path = files.resolve(string(&input, "path")?, false)?;
            if input["kind"] == "directory"
                && files.uplink_config.starts_with(&path)
                && files.uplink_config.exists()
            {
                return Err(denied());
            }
            let name = path
                .file_name()
                .ok_or_else(invalid)?
                .to_string_lossy()
                .into_owned();
            Ok((name, files.open(&path, input["kind"] == "directory")?))
        })
        .await?;
        Download::from_entry(name, entry).await
    }

    pub async fn upload(&self, input: Value, body: UploadBody) -> CoreResult<Value> {
        let folder = input["kind"] == "directory";
        let limit = if folder {
            folder::MAX_WIRE_BYTES
        } else {
            folder::MAX_CONTENT_BYTES
        };
        let data = upload_bytes(body, limit).await.map_err(|_| invalid())?;
        let files = self.clone();
        let (path, directory) = blocking(move || {
            let path = files.resolve(string(&input, "directory")?, false)?;
            let name = string(&input, "name")?;
            if Path::new(name).file_name() != Some(name.as_ref()) {
                return Err(invalid());
            }
            let directory = files.open(&path, true)?;
            let dest = path.join(name);
            files.root(&dest)?;
            Ok((dest, directory))
        })
        .await?;
        if folder {
            let dest = pinned_directory(&directory, path.parent().unwrap())
                .join(path.file_name().unwrap());
            folder::FolderBundle::decode(&data)?
                .unpack_new(&dest)
                .await?;
            Ok(json!({"ok":true, "path":path}))
        } else {
            let files = self.clone();
            blocking(move || files.write(&path, &data, None)).await
        }
    }
}

// Linux resolves both the temporary file and rename relative to the same
// checked directory descriptor even if the original path is replaced.
fn pinned_directory(_entry: &OpenedEntry, _path: &Path) -> PathBuf {
    #[cfg(target_os = "linux")]
    {
        use std::os::fd::AsRawFd;
        PathBuf::from(format!("/proc/self/fd/{}", _entry.file.as_raw_fd()))
    }
    #[cfg(not(target_os = "linux"))]
    _path.to_owned()
}
