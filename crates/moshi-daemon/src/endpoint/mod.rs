pub(crate) mod control;

#[cfg(windows)]
#[path = "files_windows.rs"]
pub(crate) mod files;
#[cfg(unix)]
pub(crate) mod files;
#[cfg(unix)]
mod unix;
#[cfg(windows)]
pub(crate) mod windows;

#[cfg(unix)]
pub use std::os::unix::net::{UnixListener as EndpointListener, UnixStream as PeerStream};
#[cfg(unix)]
pub use unix::{Endpoint, connect};
#[cfg(unix)]
pub(crate) use unix::{same_user, socket_inode, wait_for_client};
#[cfg(windows)]
pub use windows::{Endpoint, EndpointListener, PeerStream, connect, trust_socket_path};

use crate::protocol::Identity;
#[cfg(unix)]
use files::{atomic, atomic_file, ensure_dir, ensure_moshi_dir, remove_if, uid};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io;
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
use std::path::{Component, Path, PathBuf};

#[derive(Clone)]
pub struct Paths {
    pub runtime: PathBuf,
    #[cfg(unix)]
    pub name: String,
    pub socket: PathBuf,
    pub pid: PathBuf,
    pub token: PathBuf,
    pub history: PathBuf,
    #[cfg(unix)]
    pub relay_dir: PathBuf,
    #[cfg(unix)]
    pub relay_socket: PathBuf,
    #[cfg(unix)]
    pub relay_token: PathBuf,
    #[cfg(unix)]
    pub relay_spools: PathBuf,
}

#[derive(Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PidFile {
    pub pid: u32,
    pub started_at_ms: u64,
    pub launch_nonce: String,
}

impl From<&Identity> for PidFile {
    fn from(identity: &Identity) -> Self {
        Self {
            pid: identity.pid,
            started_at_ms: identity.started_at_ms,
            launch_nonce: identity.launch_nonce.clone(),
        }
    }
}

pub(crate) fn hash(text: &str, len: usize) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))[..len].to_owned()
}

#[cfg(unix)]
pub fn tmpdir() -> PathBuf {
    ["TMPDIR", "TMP", "TEMP"]
        .into_iter()
        .find_map(|key| {
            std::env::var_os(key)
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
        })
        .unwrap_or_else(|| PathBuf::from("/tmp"))
}

fn normalize(path: &Path) -> PathBuf {
    let mut result = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(result.components().next_back(), Some(Component::Normal(_))) {
                    result.pop();
                } else if !result.has_root() {
                    result.push("..");
                }
            }
            _ => result.push(component),
        }
    }
    if result.as_os_str().is_empty() {
        PathBuf::from(".")
    } else {
        result
    }
}

#[cfg(unix)]
fn short_prefix(tmp: &Path, uid: u32) -> PathBuf {
    normalize(&tmp.join(format!("moshi-d-{uid}")))
}

#[cfg(unix)]
fn socket_path(
    runtime: &str,
    name: &str,
    tmp: &Path,
    uid: u32,
    limit: usize,
) -> io::Result<PathBuf> {
    let preferred = normalize(&Path::new(runtime).join(name));
    if preferred.as_os_str().len() <= limit {
        return Ok(preferred);
    }
    let dir = short_prefix(tmp, uid).join(hash(runtime, 12));
    let relocated = dir.join(name);
    if relocated.as_os_str().len() <= limit {
        return Ok(relocated);
    }
    let shortened = dir.join(format!("s-{}.sock", hash(name, 16)));
    if shortened.as_os_str().len() <= limit {
        return Ok(shortened);
    }
    Err(io::Error::other(
        "Moshi daemon socket path is too long. Use a shorter TMPDIR.",
    ))
}

impl Paths {
    pub fn new(runtime: &str, version: &str) -> io::Result<Self> {
        let name = format!(
            "moshi-v1-{}",
            version.replace(
                |ch: char| !(ch.is_ascii_alphanumeric() || ".+_-".contains(ch)),
                "_"
            )
        );
        let socket = Self::socket_for_name(runtime, &name)?;
        #[cfg(unix)]
        let dir = normalize(Path::new(runtime));
        #[cfg(windows)]
        let dir = PathBuf::from(runtime);
        #[cfg(unix)]
        let relay_dir = dir.join("agent-relay");
        #[cfg(unix)]
        let relay_socket =
            Self::socket_for_name(&relay_dir.to_string_lossy(), &format!("{name}-relay"))?;
        #[cfg(unix)]
        let relay_token = relay_dir.join(format!("{name}.token"));
        #[cfg(unix)]
        let relay_spools = relay_dir.join("spools");
        Ok(Self {
            socket,
            pid: dir.join(format!("{name}.pid")),
            token: dir.join(format!("{name}.token")),
            history: dir.join("history"),
            runtime: dir,
            #[cfg(unix)]
            name,
            #[cfg(unix)]
            relay_dir,
            #[cfg(unix)]
            relay_socket,
            #[cfg(unix)]
            relay_token,
            #[cfg(unix)]
            relay_spools,
        })
    }

    pub fn socket_for_name(runtime: &str, name: &str) -> io::Result<PathBuf> {
        #[cfg(windows)]
        return windows::socket_path(runtime, &format!("{name}.sock"));
        #[cfg(unix)]
        socket_path(
            runtime,
            &format!("{name}.sock"),
            &tmpdir(),
            uid(),
            if cfg!(target_os = "macos") { 103 } else { 107 },
        )
    }
}

#[cfg(unix)]
pub fn trust_socket_path(path: &Path) -> io::Result<()> {
    let prefix = short_prefix(&tmpdir(), uid());
    if path.starts_with(&prefix)
        && let Some(dir) = path.parent()
    {
        ensure_dir(&prefix, false, 0o077)?;
        ensure_dir(dir, false, 0o077)?;
    }
    Ok(())
}

#[cfg(unix)]
pub struct HookTool {
    pub executable: PathBuf,
    pub shim: PathBuf,
}

#[cfg(unix)]
impl HookTool {
    pub fn prepare(paths: &Paths) -> io::Result<Self> {
        // Already-running shells retain MOSHI_NODE across upgrades. Publish a
        // stable entry independently of any versioned app bundle / host copy.
        let executable = paths.runtime.join("moshi-pane-bin").absolutize()?;
        let temporary = paths
            .runtime
            .join(format!(".pane-{}", files::random_hex(8)?));
        std::os::unix::fs::symlink(std::env::current_exe()?, &temporary)?;
        std::fs::rename(&temporary, &executable).inspect_err(|_| {
            let _ = std::fs::remove_file(&temporary);
        })?;
        let shim = paths.runtime.join("moshi-pane.shim").absolutize()?;
        atomic(&shim, b"moshi-daemon pane\n")?;
        Ok(Self { executable, shim })
    }
}

#[cfg(unix)]
pub struct Registry {
    entry: PathBuf,
    contents: String,
    inode: (u64, u64),
}

#[cfg(unix)]
impl Registry {
    fn contents(paths: &Paths, tool: &HookTool) -> io::Result<String> {
        let socket = paths.socket.absolutize()?;
        let token = paths.token.absolutize()?;
        let mut contents = String::new();
        for value in [&tool.executable, &tool.shim, &socket, &token] {
            let text = value
                .to_str()
                .ok_or_else(|| io::Error::other("hook registry requires UTF-8 paths"))?;
            if text.is_empty() || text.trim() != text || text.contains(['\r', '\n']) {
                return Err(io::Error::other("invalid hook registry path"));
            }
            contents.push_str(text);
            contents.push('\n');
        }
        Ok(contents)
    }

    pub fn publish(
        home: &Path,
        runtime_argument: &str,
        paths: &Paths,
        tool: &HookTool,
    ) -> io::Result<Self> {
        ensure_moshi_dir(home)?;
        let dir = home.join(".moshi/daemons");
        ensure_dir(&dir, false, 0o022)?;
        let entry = dir.join(format!("{}-{}", paths.name, hash(runtime_argument, 8)));
        Self::publish_entry(entry, Self::contents(paths, tool)?)
    }

    fn publish_entry(entry: PathBuf, contents: String) -> io::Result<Self> {
        let published = atomic_file(&entry, contents.as_bytes())?;
        Ok(Self {
            entry,
            contents,
            inode: (published.dev(), published.ino()),
        })
    }

    // Shared Codex bindings store the registry *name*. A hook from tmux
    // cannot even invoke pane if that file disappears. Redirect every name
    // still pointing to the previous owner (including earlier hops). The old
    // daemon's inode-checked Drop leaves the replacements alone.
    pub(crate) fn redirect(
        home: &Path,
        runtime: &str,
        version: &str,
        target: &Paths,
        tool: &HookTool,
    ) -> io::Result<Vec<Self>> {
        let dir = home.join(".moshi/daemons");
        if !dir.try_exists()? {
            return Ok(Vec::new());
        }
        ensure_moshi_dir(home)?;
        ensure_dir(&dir, false, 0o022)?;
        let old = Self::contents(&Paths::new(runtime, version)?, tool)?;
        let next = Self::contents(target, tool)?;
        let suffix = format!("-{}", hash(runtime, 8));
        let mut aliases = Vec::new();
        for entry in std::fs::read_dir(dir)?.flatten() {
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            if !name.starts_with("moshi-v1-") || !name.ends_with(&suffix) {
                continue;
            }
            if files::read_private(&entry.path(), 64 * 1024)
                .is_ok_and(|bytes| bytes == old.as_bytes())
            {
                match Self::publish_entry(entry.path(), next.clone()) {
                    Ok(alias) => aliases.push(alias),
                    Err(error) => eprintln!("hook binding redirect: {error}"),
                }
            }
        }
        Ok(aliases)
    }
}

#[cfg(unix)]
trait Absolute {
    fn absolutize(&self) -> io::Result<PathBuf>;
}

#[cfg(unix)]
impl Absolute for Path {
    fn absolutize(&self) -> io::Result<PathBuf> {
        std::path::absolute(self)
    }
}

#[cfg(unix)]
impl Drop for Registry {
    fn drop(&mut self) {
        remove_if(&self.entry, 64 * 1024, |bytes, info| {
            bytes == self.contents.as_bytes() && self.inode == (info.dev(), info.ino())
        });
    }
}

pub enum PublishError {
    Unavailable(&'static str),
    Io(io::Error),
}

impl From<io::Error> for PublishError {
    fn from(e: io::Error) -> Self {
        Self::Io(e)
    }
}
impl From<serde_json::Error> for PublishError {
    fn from(e: serde_json::Error) -> Self {
        Self::Io(e.into())
    }
}
