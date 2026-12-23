use std::fs::{self, File, Metadata, OpenOptions};
use std::io;
use std::path::{Component, Path, PathBuf};

pub(crate) fn metadata_if_present(path: &Path) -> io::Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(info) => Ok(Some(info)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// Normalize components without resolving symlinks, like Node's path.resolve().
pub(crate) fn resolve(base: &Path, path: &Path) -> PathBuf {
    let joined = base.join(path);
    let mut result = PathBuf::new();
    for component in joined.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir if result.has_root() => {
                if matches!(result.components().next_back(), Some(Component::Normal(_))) {
                    result.pop();
                }
            }
            Component::ParentDir
                if matches!(result.components().next_back(), Some(Component::Normal(_))) =>
            {
                result.pop();
            }
            component => result.push(component.as_os_str()),
        }
    }
    // On Windows a drive-relative input like D:elo.yaml needs that drive's current directory.
    if result.is_absolute() {
        result
    } else {
        std::path::absolute(&result).unwrap_or(result)
    }
}

/// Open without blocking on non-regular inputs or reading a log through a symbolic link.
pub(crate) fn open_regular(path: &Path, follow_symlinks: bool) -> io::Result<File> {
    let invalid = || io::Error::new(io::ErrorKind::InvalidData, "Expected a regular file.");
    let info = if follow_symlinks {
        fs::metadata(path)?
    } else {
        fs::symlink_metadata(path)?
    };
    if !is_regular(&info, follow_symlinks) {
        return Err(invalid());
    }

    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // The numeric values differ by kernel. Non-blocking open avoids hanging on a FIFO
        // swapped in after the metadata check.
        #[cfg(target_os = "linux")]
        let (nonblock, nofollow) = (0x800, 0x20000);
        #[cfg(any(
            target_os = "macos",
            target_os = "freebsd",
            target_os = "openbsd",
            target_os = "netbsd",
            target_os = "dragonfly"
        ))]
        let (nonblock, nofollow) = (0x4, 0x100);
        #[cfg(not(any(
            target_os = "linux",
            target_os = "macos",
            target_os = "freebsd",
            target_os = "openbsd",
            target_os = "netbsd",
            target_os = "dragonfly"
        )))]
        let (nonblock, nofollow) = (0, 0);
        options.custom_flags(nonblock | if follow_symlinks { 0 } else { nofollow });
    }
    #[cfg(windows)]
    if !follow_symlinks {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let file = options.open(path)?;
    if !is_regular(&file.metadata()?, follow_symlinks) {
        return Err(invalid());
    }
    Ok(file)
}

fn is_regular(info: &Metadata, _follow_symlinks: bool) -> bool {
    #[cfg(windows)]
    if !_follow_symlinks {
        use std::os::windows::fs::MetadataExt;
        if info.file_attributes() & 0x400 != 0 {
            // FILE_ATTRIBUTE_REPARSE_POINT
            return false;
        }
    }

    info.is_file()
}
