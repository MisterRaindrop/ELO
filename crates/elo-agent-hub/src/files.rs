use std::{
    collections::HashMap,
    fs::{self, File, Metadata, OpenOptions, Permissions},
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
    sync::{Arc, LazyLock, Mutex, Weak},
};

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use sha2::{Digest, Sha256};
use uuid::Uuid;

type FileLocks = Mutex<HashMap<PathBuf, Weak<Mutex<()>>>>;
static LOCKS: LazyLock<FileLocks> = LazyLock::new(FileLocks::default);

pub(crate) const TEXT_LIMIT: usize = 4 * 1024 * 1024;

pub(crate) fn io_error(err: io::Error) -> CoreError {
    CoreError::new(ErrorCode::IoError, err.to_string())
}

pub(crate) fn malformed(what: &str) -> CoreError {
    CoreError::invalid_argument(format!("Invalid {what}"))
}

pub(crate) fn changed(what: &str) -> CoreError {
    CoreError::retryable(
        ErrorCode::Conflict,
        format!("{what} changed during the edit"),
    )
}

pub(crate) fn sync_lock<T>(
    path: &Path,
    operation: impl FnOnce() -> CoreResult<T>,
) -> CoreResult<T> {
    let lock = {
        let mut locks = LOCKS.lock().unwrap_or_else(|e| e.into_inner());
        locks.retain(|_, lock| lock.strong_count() != 0);
        if let Some(lock) = locks.get(path).and_then(Weak::upgrade) {
            lock
        } else {
            let lock = Arc::new(Mutex::new(()));
            locks.insert(path.to_owned(), Arc::downgrade(&lock));
            lock
        }
    };
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    operation()
}

pub(crate) fn metadata(path: &Path) -> CoreResult<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(info) => Ok(Some(info)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(io_error(err)),
    }
}

/// Resolve a user's dotfile link once, including the nearest existing parent of a new file.
pub(crate) fn physical_path(path: &Path) -> CoreResult<PathBuf> {
    resolve(path, false, 0)
}

/// Instruction targets can use a dotfile link to an as-yet uncreated destination.
pub(crate) fn instruction_path(path: &Path) -> CoreResult<PathBuf> {
    resolve(path, true, 0)
}

fn resolve(path: &Path, allow_dangling: bool, links: usize) -> CoreResult<PathBuf> {
    let path = std::path::absolute(path).map_err(io_error)?;
    if links >= 40 {
        return Err(malformed("symbolic link chain"));
    }
    let name = || path.file_name().ok_or_else(|| malformed("file path"));
    let parent = || path.parent().ok_or_else(|| malformed("file parent"));
    if let Some(entry) = metadata(&path)? {
        match fs::canonicalize(&path) {
            Ok(target) => return Ok(target),
            Err(error)
                if allow_dangling
                    && entry.is_symlink()
                    && error.kind() == io::ErrorKind::NotFound =>
            {
                let link = fs::read_link(&path).map_err(io_error)?;
                let target = if link.is_absolute() {
                    link
                } else {
                    resolve(parent()?, allow_dangling, links)?.join(link)
                };
                return resolve(&target, allow_dangling, links + 1);
            }
            Err(error) => return Err(io_error(error)),
        }
    }
    Ok(resolve(parent()?, allow_dangling, links)?.join(name()?))
}

/// Walk a relative path under a trusted directory without traversing symlinks.
pub(crate) fn checked_path(
    root: &Path,
    relative: &Path,
    create_parents: bool,
) -> CoreResult<PathBuf> {
    let mut path = root.to_owned();
    let mut parts = relative.components().peekable();
    while let Some(part) = parts.next() {
        let Component::Normal(part) = part else {
            return Err(malformed("relative path"));
        };
        path.push(part);
        if parts.peek().is_some() {
            let entry = metadata(&path)?;
            if entry.is_none() && create_parents {
                private_directory(&path)?;
            } else if entry.is_some_and(|entry| !entry.is_dir()) {
                return Err(CoreError::forbidden("Path parent must be a real directory"));
            }
        }
    }
    Ok(path)
}

pub(crate) fn private_directory(path: &Path) -> CoreResult<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path).map_err(io_error)?;
    let entry = metadata(path)?.ok_or_else(|| changed("Directory"))?;
    if !entry.is_dir() {
        return Err(CoreError::forbidden("Expected a real directory"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if entry.mode() & 0o022 != 0 {
            return Err(CoreError::forbidden("Directory is writable by other users"));
        }
    }
    Ok(())
}

#[derive(PartialEq, Eq)]
pub(crate) struct Stamp {
    file_type: fs::FileType,
    size: u64,
    modified: Option<std::time::SystemTime>,
    #[cfg(unix)]
    identity: (u64, u64, u32, i64, i64),
}

impl From<&Metadata> for Stamp {
    fn from(info: &Metadata) -> Self {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        Self {
            file_type: info.file_type(),
            size: info.len(),
            modified: info.modified().ok(),
            #[cfg(unix)]
            identity: (
                info.dev(),
                info.ino(),
                info.mode(),
                info.ctime(),
                info.ctime_nsec(),
            ),
        }
    }
}

pub(crate) fn entry_stamp(path: &Path) -> CoreResult<Option<Stamp>> {
    Ok(metadata(path)?.as_ref().map(Stamp::from))
}

pub(crate) struct Snapshot {
    pub bytes: Vec<u8>,
    permissions: Permissions,
    stamp: Stamp,
}

impl Snapshot {
    pub fn text(&self) -> CoreResult<&str> {
        std::str::from_utf8(&self.bytes).map_err(|_| malformed("UTF-8 file"))
    }
}

fn open_snapshot(path: &Path) -> CoreResult<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    // Open regular-file snapshots without following a replacement symlink or blocking on a FIFO.
    #[cfg(any(
        target_os = "macos",
        all(
            target_os = "linux",
            any(
                target_arch = "x86",
                target_arch = "x86_64",
                target_arch = "arm",
                target_arch = "aarch64",
                target_arch = "powerpc",
                target_arch = "powerpc64",
                target_arch = "riscv64"
            )
        )
    ))]
    {
        use std::os::unix::fs::OpenOptionsExt;
        #[cfg(target_os = "macos")]
        let (no_follow, nonblock) = (0x0100, 0x0004);
        #[cfg(all(
            target_os = "linux",
            any(target_arch = "x86", target_arch = "x86_64", target_arch = "riscv64")
        ))]
        let (no_follow, nonblock) = (0x2_0000, 0x0800);
        #[cfg(all(
            target_os = "linux",
            any(
                target_arch = "arm",
                target_arch = "aarch64",
                target_arch = "powerpc",
                target_arch = "powerpc64"
            )
        ))]
        let (no_follow, nonblock) = (0x8000, 0x0800);
        options.custom_flags(no_follow | nonblock);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(OPEN_REPARSE_POINT);
    }
    options.open(path).map_err(io_error)
}

pub(crate) fn snapshot(path: &Path, limit: usize) -> CoreResult<Option<Snapshot>> {
    let Some(before) = metadata(path)? else {
        return Ok(None);
    };
    if !before.is_file() {
        return Err(CoreError::forbidden("Expected a regular file"));
    }
    if before.len() > limit as u64 {
        return Err(malformed("file size"));
    }
    let file = open_snapshot(path)?;
    let info = file.metadata().map_err(io_error)?;
    let stamp = Stamp::from(&info);
    if stamp != Stamp::from(&before) || !info.is_file() {
        return Err(changed("File"));
    }
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(io_error)?;
    let after = metadata(path)?.ok_or_else(|| changed("File"))?;
    if bytes.len() > limit || !after.is_file() || Stamp::from(&after) != stamp {
        return Err(changed("File"));
    }
    Ok(Some(Snapshot {
        bytes,
        permissions: info.permissions(),
        stamp,
    }))
}

pub(crate) fn optional_text(before: &Option<Snapshot>) -> CoreResult<Option<&str>> {
    before.as_ref().map(Snapshot::text).transpose()
}

pub(crate) fn sha256(bytes: impl AsRef<[u8]>) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub(crate) fn timestamp() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .expect("UTC time can be formatted as RFC 3339")
}

struct Temporary(PathBuf);

impl Temporary {
    fn new(
        path: &Path,
        bytes: &[u8],
        mode: u32,
        permissions: Option<Permissions>,
    ) -> CoreResult<Self> {
        let directory = path.parent().ok_or_else(|| malformed("file parent"))?;
        let name = directory.join(format!(".moshi-{}.tmp", Uuid::new_v4()));
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(mode);
        }
        #[cfg(not(unix))]
        let _ = mode;
        let mut file = options.open(&name).map_err(io_error)?;
        let temporary = Self(name);
        file.write_all(bytes).map_err(io_error)?;
        if let Some(permissions) = permissions {
            file.set_permissions(permissions).map_err(io_error)?;
        }
        file.sync_all().map_err(io_error)?;
        Ok(temporary)
    }
}

impl Drop for Temporary {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn same(before: Option<&Snapshot>, path: &Path, limit: usize) -> CoreResult<bool> {
    let after = snapshot(path, limit)?;
    Ok(match (before, after) {
        (None, None) => true,
        (Some(before), Some(after)) => before.stamp == after.stamp && before.bytes == after.bytes,
        _ => false,
    })
}

// Keep this conservative preimage check in sync with the desktop MCP writer.
pub(crate) fn private_mcp_config(text: &str) -> bool {
    static PRIVATE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r#"(?i)\\u|(?:^|[^a-z0-9])(?:env|environment|headers|http_headers|auth|cookie|bearer|token|secret|password|passwd|credential|api[_-]?key|access[_-]?key|private[_-]?key|sk-|gh[po]_|github_pat_|xox[bp]-|AIza)|[?&]key=|--key[=\s]|https?://[^/\s@?#"]+@"#).unwrap()
    });
    PRIVATE.is_match(text)
}

fn save_backup(path: &Path, before: &Snapshot) -> CoreResult<()> {
    let mut backup = path.as_os_str().to_os_string();
    backup.push(".moshi-backup");
    let backup = PathBuf::from(backup);
    let valid_backup = || match metadata(&backup)? {
        Some(info) if !info.is_file() => {
            Err(CoreError::forbidden("MCP backup must be a regular file"))
        }
        info => Ok(info.is_some()),
    };
    if !valid_backup()? && !private_mcp_config(&String::from_utf8_lossy(&before.bytes)) {
        let temp = Temporary::new(&backup, &before.bytes, 0o600, None)?;
        match fs::hard_link(&temp.0, &backup) {
            Ok(()) => {}
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists && valid_backup()? => {}
            Err(err) => return Err(io_error(err)),
        }
    }
    Ok(())
}

/// Publish a fully written sibling after checking the original snapshot again.
pub(crate) fn replace(
    path: &Path,
    before: Option<&Snapshot>,
    bytes: &[u8],
    mode: u32,
    preserve_permissions: bool,
    backup: bool,
    limit: usize,
) -> CoreResult<()> {
    if bytes.len() > limit {
        return Err(malformed("file size"));
    }
    let perms = before
        .filter(|_| preserve_permissions)
        .map(|s| s.permissions.clone());
    let temp = Temporary::new(path, bytes, mode, perms)?;
    if !same(before, path, limit)? {
        return Err(changed("File"));
    }
    if let Some(before) = before.filter(|_| backup) {
        save_backup(path, before)?;
        if !same(Some(before), path, limit)? {
            return Err(changed("File"));
        }
    }
    fs::rename(&temp.0, path).map_err(io_error)
}

pub(crate) fn write_private(path: &Path, bytes: &[u8], mode: u32, limit: usize) -> CoreResult<()> {
    let before = snapshot(path, limit)?;
    if before.as_ref().is_some_and(|old| old.bytes == bytes) {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if before
                .as_ref()
                .is_some_and(|old| old.permissions.mode() & 0o777 == mode)
            {
                return Ok(());
            }
        }
        #[cfg(not(unix))]
        return Ok(());
    }
    replace(path, before.as_ref(), bytes, mode, false, false, limit)
}
