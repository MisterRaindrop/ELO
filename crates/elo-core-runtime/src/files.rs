use std::fs::{self, File, TryLockError};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};

pub(crate) fn denied(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, message)
}

#[cfg(unix)]
pub(crate) fn uid() -> u32 {
    // SAFETY: geteuid takes no arguments.
    unsafe { libc::geteuid() }
}

pub(crate) fn private_dir(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        let result = fs::DirBuilder::new().mode(0o700).create(path);
        if let Err(error) = result
            && error.kind() != io::ErrorKind::AlreadyExists
        {
            return Err(error);
        }
        let entry = fs::symlink_metadata(path)?;
        if !entry.is_dir() || entry.uid() != uid() || entry.mode() & 0o7777 != 0o700 {
            return Err(denied(
                "expected a 0700 directory owned by the current user",
            ));
        }
        Ok(())
    }
    #[cfg(windows)]
    {
        crate::windows::private_dir(path)
    }
}

#[cfg(unix)]
fn private_open(path: &Path, write: bool, exclusive: bool) -> io::Result<File> {
    let file = fs::OpenOptions::new()
        .read(true)
        .write(write)
        .create_new(exclusive)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let entry = file.metadata()?;
    if !entry.is_file()
        || entry.uid() != uid()
        || entry.mode() & 0o7777 != 0o600
        || entry.nlink() != 1
    {
        return Err(denied(
            "expected a 0600 regular file owned by the current user",
        ));
    }
    Ok(file)
}

#[cfg(windows)]
use crate::windows::private_open;

pub(crate) fn create_private(path: &Path) -> io::Result<File> {
    private_open(path, true, true)
}

pub(crate) fn read_private(path: &Path, limit: usize) -> io::Result<Vec<u8>> {
    let mut contents = Vec::new();
    private_open(path, false, false)?
        .take(limit as u64 + 1)
        .read_to_end(&mut contents)?;
    if contents.len() > limit {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "private file exceeds size limit",
        ));
    }
    Ok(contents)
}

fn lock_file(path: &Path) -> io::Result<File> {
    match create_private(path) {
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            private_open(path, true, false)
        }
        result => result,
    }
}

pub(crate) struct ExclusiveLock(File);

impl Drop for ExclusiveLock {
    fn drop(&mut self) {
        // On Unix a concurrent fork can temporarily share the open file
        // description. Unlock explicitly so the lease ends when its owner drops.
        let _ = self.0.unlock();
    }
}

pub(crate) fn try_exclusive(path: &Path) -> io::Result<ExclusiveLock> {
    let file = lock_file(path)?;
    file.try_lock().map_err(|error| match error {
        TryLockError::WouldBlock => io::Error::new(io::ErrorKind::WouldBlock, "file is locked"),
        TryLockError::Error(error) => error,
    })?;
    Ok(ExclusiveLock(file))
}

pub(crate) fn exclusive(path: &Path) -> io::Result<ExclusiveLock> {
    let file = lock_file(path)?;
    file.lock()?;
    Ok(ExclusiveLock(file))
}

pub(crate) fn parent(path: &Path) -> &Path {
    path.parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or(Path::new("."))
}

pub(crate) fn sidecar(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(suffix);
    PathBuf::from(name)
}

/// Publish a fully flushed regular file by replacing the destination in one rename.
/// The caller can sync the containing directory when durability is required.
pub(crate) fn atomic_write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let temp = parent(path).join(format!(".elo-{}", uuid::Uuid::new_v4()));
    let mut file = create_private(&temp)?;
    let result = (|| {
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        replace(&temp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

#[cfg(unix)]
pub(crate) fn replace(source: &Path, destination: &Path) -> io::Result<()> {
    fs::rename(source, destination)
}

#[cfg(windows)]
pub(crate) use crate::windows::replace;

pub(crate) fn sync_dir(dir: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        File::open(dir)?.sync_all()
    }
    #[cfg(windows)]
    {
        // replace() requests write-through when publishing the directory entry.
        let _ = dir;
        Ok(())
    }
}
