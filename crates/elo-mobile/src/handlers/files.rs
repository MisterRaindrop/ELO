use std::ffi::OsStr;
use std::fs::{self, File, Metadata};
use std::io;
use std::path::{Component, Path, PathBuf};

use elo_protocol::error::{CoreError, CoreResult};

pub struct OpenedEntry {
    pub file: File,
    pub metadata: Metadata,
    path: PathBuf,
    #[cfg(windows)]
    ancestors: Vec<File>,
}

fn denied() -> CoreError {
    CoreError::forbidden("file path contains a symlink or changed during open")
}

fn open_error(error: io::Error) -> CoreError {
    if error.kind() == io::ErrorKind::NotFound {
        CoreError::not_found("file or directory not found")
    } else {
        denied()
    }
}

impl OpenedEntry {
    pub async fn open(root: PathBuf, relative: PathBuf, directory: bool) -> CoreResult<Self> {
        tokio::task::spawn_blocking(move || Self::walk(&root, &relative, directory))
            .await
            .map_err(|_| CoreError::internal("file open task failed"))?
    }

    /// Blocking descriptor walk from a canonical root, rejecting symlink swaps.
    pub fn walk(root: &Path, relative: &Path, directory: bool) -> CoreResult<Self> {
        if !relative
            .components()
            .all(|part| matches!(part, Component::Normal(_)))
        {
            return Err(denied());
        }
        let base = root
            .ancestors()
            .last()
            .filter(|path| path.is_absolute())
            .ok_or_else(denied)?;
        let mut entry = Self::base(base)?;
        // Start at the filesystem root so replacement of an ancestor of the
        // canonical root cannot redirect an open through a symlink either.
        for part in root.strip_prefix(base).map_err(|_| denied())?.components() {
            let Component::Normal(name) = part else {
                return Err(denied());
            };
            entry = entry.child(name, Some(true))?;
        }
        let mut parts = relative.components().peekable();
        while let Some(part) = parts.next() {
            entry = entry.child(part.as_os_str(), Some(parts.peek().is_some() || directory))?;
        }
        if entry.metadata.is_dir() != directory {
            return Err(CoreError::not_found("unexpected file type"));
        }
        Ok(entry)
    }

    fn base(path: &Path) -> CoreResult<Self> {
        let file = platform::open_base(path).map_err(open_error)?;
        let metadata = file.metadata().map_err(open_error)?;
        if !metadata.is_dir() || !platform::ordinary(&metadata) {
            return Err(denied());
        }
        Ok(Self {
            file,
            metadata,
            path: path.to_owned(),
            #[cfg(windows)]
            ancestors: Vec::new(),
        })
    }

    pub fn child(&self, name: &OsStr, directory: Option<bool>) -> CoreResult<Self> {
        let mut parts = Path::new(name).components();
        if parts.next() != Some(Component::Normal(name)) || parts.next().is_some() {
            return Err(denied());
        }
        #[cfg(windows)]
        super::artifacts::validate_relative_path(name.to_str().ok_or_else(denied)?)?;
        let path = self.path.join(name);
        let before = fs::symlink_metadata(&path).map_err(open_error)?;
        if !platform::ordinary(&before) || !self.still_at_path()? {
            return Err(denied());
        }
        if !(before.is_file() || before.is_dir())
            || directory.is_some_and(|dir| before.is_dir() != dir)
        {
            return Err(CoreError::not_found("unexpected file type"));
        }
        let file = platform::open_child(&self.file, &path, name).map_err(open_error)?;
        let metadata = file.metadata().map_err(open_error)?;
        if !platform::ordinary(&metadata)
            || metadata.is_file() != before.is_file()
            || metadata.is_dir() != before.is_dir()
            || !platform::same(&metadata, &before)
            || !self.still_at_path()?
        {
            return Err(denied());
        }
        let entry = Self {
            file,
            metadata,
            path,
            #[cfg(windows)]
            ancestors: self
                .ancestors
                .iter()
                .chain([&self.file])
                .map(File::try_clone)
                .collect::<io::Result<_>>()
                .map_err(open_error)?,
        };
        if !entry.still_at_path()? {
            return Err(denied());
        }
        Ok(entry)
    }

    fn still_at_path(&self) -> CoreResult<bool> {
        let current = fs::symlink_metadata(&self.path).map_err(open_error)?;
        Ok(platform::ordinary(&current) && platform::same(&self.metadata, &current))
    }

    pub fn children(&self) -> CoreResult<fs::ReadDir> {
        if !self.metadata.is_dir() || !self.still_at_path()? {
            return Err(denied());
        }
        // Enumeration supplies names only. Each child is opened and verified
        // against this directory handle before its data enters the archive.
        let names = fs::read_dir(&self.path).map_err(open_error)?;
        if !self.still_at_path()? {
            return Err(denied());
        }
        Ok(names)
    }
}

#[cfg(any(target_vendor = "apple", target_os = "linux", target_os = "freebsd"))]
mod platform {
    use super::*;
    use std::ffi::{CString, c_char, c_int};
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::{
        ffi::OsStrExt,
        fs::{MetadataExt, OpenOptionsExt},
    };

    // Values from Darwin/FreeBSD sys/fcntl.h and the Linux architecture UAPI.
    #[cfg(target_vendor = "apple")]
    const FLAGS: c_int = 0x0100 | 0x0004 | 0x0100_0000; // NOFOLLOW | NONBLOCK | CLOEXEC
    #[cfg(target_os = "freebsd")]
    const FLAGS: c_int = 0x0100 | 0x0004 | 0x0010_0000;
    #[cfg(all(
        target_os = "linux",
        any(
            target_arch = "aarch64",
            target_arch = "arm",
            target_arch = "powerpc",
            target_arch = "powerpc64"
        )
    ))]
    const FLAGS: c_int = 0x8000 | 0x0800 | 0x0008_0000;
    #[cfg(all(
        target_os = "linux",
        any(
            target_arch = "mips",
            target_arch = "mips32r6",
            target_arch = "mips64",
            target_arch = "mips64r6"
        )
    ))]
    const FLAGS: c_int = 0x0002_0000 | 0x0080 | 0x0008_0000;
    #[cfg(all(
        target_os = "linux",
        any(target_arch = "sparc", target_arch = "sparc64")
    ))]
    const FLAGS: c_int = 0x0002_0000 | 0x4000 | 0x0040_0000;
    #[cfg(all(
        target_os = "linux",
        not(any(
            target_arch = "aarch64",
            target_arch = "arm",
            target_arch = "powerpc",
            target_arch = "powerpc64",
            target_arch = "mips",
            target_arch = "mips32r6",
            target_arch = "mips64",
            target_arch = "mips64r6",
            target_arch = "sparc",
            target_arch = "sparc64"
        ))
    ))]
    const FLAGS: c_int = 0x0002_0000 | 0x0800 | 0x0008_0000;

    unsafe extern "C" {
        fn openat(dirfd: c_int, path: *const c_char, flags: c_int, ...) -> c_int;
    }

    pub fn open_base(path: &Path) -> io::Result<File> {
        fs::OpenOptions::new()
            .read(true)
            .custom_flags(FLAGS)
            .open(path)
    }

    pub fn open_child(parent: &File, _: &Path, name: &OsStr) -> io::Result<File> {
        let name = CString::new(name.as_bytes())?;
        // SAFETY: parent is held open, name is a single NUL-terminated component,
        // and these read-only flags do not require a variadic mode argument.
        let fd = unsafe { openat(parent.as_raw_fd(), name.as_ptr(), FLAGS) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: openat returned a new descriptor owned by this call.
        Ok(unsafe { File::from_raw_fd(fd) })
    }

    pub fn ordinary(metadata: &Metadata) -> bool {
        !metadata.file_type().is_symlink()
    }

    pub fn same(left: &Metadata, right: &Metadata) -> bool {
        left.dev() == right.dev() && left.ino() == right.ino()
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};

    pub fn open_base(path: &Path) -> io::Result<File> {
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
        fs::OpenOptions::new()
            .read(true)
            // FILE_SHARE_READ | FILE_SHARE_WRITE pins each opened name against rename/deletion.
            .share_mode(3)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
            .open(path)
    }

    pub fn open_child(_: &File, path: &Path, _: &OsStr) -> io::Result<File> {
        open_base(path)
    }

    pub fn ordinary(metadata: &Metadata) -> bool {
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0
    }

    pub fn same(_: &Metadata, _: &Metadata) -> bool {
        // All ancestors and the target stay pinned by handles without FILE_SHARE_DELETE.
        true
    }
}

#[cfg(not(any(
    target_vendor = "apple",
    target_os = "linux",
    target_os = "freebsd",
    windows
)))]
mod platform {
    use super::*;

    pub fn open_base(_: &Path) -> io::Result<File> {
        Err(io::ErrorKind::Unsupported.into())
    }

    pub fn open_child(_: &File, _: &Path, _: &OsStr) -> io::Result<File> {
        Err(io::ErrorKind::Unsupported.into())
    }

    pub fn ordinary(_: &Metadata) -> bool {
        false
    }
    pub fn same(_: &Metadata, _: &Metadata) -> bool {
        false
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::io::Read;

    #[tokio::test]
    async fn opened_file_survives_path_replacement() {
        let root = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(root.path()).unwrap();
        let path = root.join("artifact.txt");
        fs::write(&path, b"original").unwrap();
        let mut opened = OpenedEntry::open(root.clone(), "artifact.txt".into(), false)
            .await
            .unwrap();
        fs::rename(&path, root.join("previous.txt")).unwrap();
        fs::write(&path, b"replacement").unwrap();
        let mut bytes = Vec::new();
        opened.file.read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, b"original");
    }
}
