use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use uuid::Uuid;

use crate::{Error, Result};

/// Database paths from existing installations can use either platform's separators.
pub(crate) fn inside(root: &Path, relative: &str) -> Result<PathBuf> {
    let mut path = root.to_path_buf();
    for part in relative.split(['/', '\\']) {
        if part.is_empty() || part == "." || part == ".." || part.contains([':', '\0']) {
            return Err(Error::Invalid("Invalid relative knowledge path".into()));
        }
        #[cfg(windows)]
        if part.ends_with([' ', '.']) || crate::knowledge::reserved_name(part) {
            return Err(Error::Invalid("Invalid Windows knowledge path".into()));
        }
        path.push(part);
        match fs::symlink_metadata(&path) {
            Ok(meta) if is_redirect(&meta) => {
                return Err(Error::Invalid(
                    "Knowledge paths cannot traverse symlinks".into(),
                ));
            }
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(path)
}

#[cfg(unix)]
pub(crate) fn sync_dir(path: &Path) -> io::Result<()> {
    File::open(path)?.sync_all()
}

#[cfg(not(unix))]
pub(crate) fn sync_dir(_: &Path) -> io::Result<()> {
    Ok(())
}

pub(crate) fn write_atomic(path: &Path, write: impl FnOnce(&mut File) -> Result<()>) -> Result<()> {
    replace_file(path, |file| {
        write(file)?;
        Ok(true)
    })?;
    Ok(())
}

pub(crate) fn replace_file(
    path: &Path,
    write: impl FnOnce(&mut File) -> Result<bool>,
) -> Result<bool> {
    let parent = path
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    fs::create_dir_all(parent)?;
    let temp = parent.join(format!(".{}.tmp", Uuid::new_v4()));
    let result = (|| {
        let mut file = OpenOptions::new()
            .create_new(true)
            .read(true)
            .write(true)
            .open(&temp)?;
        if !write(&mut file)? {
            return Ok(false);
        }
        file.sync_all()?;
        drop(file);
        fs::rename(&temp, path)?;
        sync_dir(parent)?;
        Ok(true)
    })();
    let _ = fs::remove_file(temp);
    result
}

pub(crate) fn write_text(path: &Path, text: &str) -> Result<()> {
    write_atomic(path, |file| Ok(file.write_all(text.as_bytes())?))
}

pub(crate) fn remove(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

#[cfg(windows)]
fn is_redirect(meta: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
    meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
fn is_redirect(meta: &fs::Metadata) -> bool {
    meta.is_symlink()
}
