use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::Path;

pub fn uid() -> u32 {
    // SAFETY: getuid has no arguments and always succeeds.
    unsafe { libc::getuid() }
}

pub fn random_hex(bytes: usize) -> io::Result<String> {
    let mut data = vec![0; bytes];
    File::open("/dev/urandom")?.read_exact(&mut data)?;
    Ok(data.iter().map(|byte| format!("{byte:02x}")).collect())
}

pub fn ensure_dir(path: &Path, recursive: bool, forbidden: u32) -> io::Result<()> {
    match DirBuilder::new()
        .recursive(recursive)
        .mode(0o700)
        .create(path)
    {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e),
    }
    let entry = fs::symlink_metadata(path)?;
    if !entry.is_dir() || entry.uid() != uid() || entry.mode() & forbidden != 0 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!(
                "{} is not a private directory owned by this user",
                path.display()
            ),
        ));
    }
    Ok(())
}

pub fn ensure_moshi_dir(home: &Path) -> io::Result<()> {
    ensure_dir(&home.join(".moshi"), false, 0o002)
}

pub fn read_private(path: &Path, limit: usize) -> io::Result<Vec<u8>> {
    read_owned(path, limit, 0o077).map(|(bytes, _)| bytes)
}

pub fn read_owned(
    path: &Path,
    limit: usize,
    forbidden: u32,
) -> io::Result<(Vec<u8>, fs::Metadata)> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file()
        || meta.uid() != uid()
        || meta.mode() & forbidden != 0
        || meta.len() > limit as u64
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "unsafe private file",
        ));
    }
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > limit {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "private file exceeds byte limit",
        ));
    }
    Ok((bytes, meta))
}

pub fn atomic(path: &Path, contents: &[u8]) -> io::Result<()> {
    atomic_file(path, contents).map(|_| ())
}

pub fn atomic_file(path: &Path, contents: &[u8]) -> io::Result<fs::Metadata> {
    let dir = parent(path)?;
    let mut temp = tempfile::NamedTempFile::new_in(dir)?;
    temp.as_file()
        .set_permissions(fs::Permissions::from_mode(0o600))?;
    temp.write_all(contents)?;
    temp.as_file().sync_all()?;
    let file = temp.persist(path)?;
    File::open(dir)?.sync_all()?;
    file.metadata()
}

pub fn exclusive(path: &Path, contents: &[u8]) -> io::Result<bool> {
    let dir = parent(path)?;
    // The temporary file uses O_CREAT|O_EXCL. A hard link publishes its complete
    // contents exclusively, so neither engine can see a half-written generation.
    let mut temp = tempfile::NamedTempFile::new_in(dir)?;
    temp.as_file()
        .set_permissions(fs::Permissions::from_mode(0o600))?;
    temp.write_all(contents)?;
    temp.as_file().sync_all()?;
    match fs::hard_link(temp.path(), path) {
        Ok(()) => {
            File::open(dir)?.sync_all()?;
            Ok(true)
        }
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Ok(false),
        Err(e) => Err(e),
    }
}

fn parent(path: &Path) -> io::Result<&Path> {
    path.parent()
        .ok_or_else(|| io::Error::other("file has no parent directory"))
}

pub fn remove_if(path: &Path, limit: usize, owns: impl FnOnce(&[u8], &fs::Metadata) -> bool) {
    let Ok((before, identity)) = read_owned(path, limit, 0o077) else {
        return;
    };
    if !owns(&before, &identity) {
        return;
    }
    if let Ok(current) = fs::symlink_metadata(path)
        && (current.dev(), current.ino()) == (identity.dev(), identity.ino())
    {
        let _ = fs::remove_file(path);
    }
}
