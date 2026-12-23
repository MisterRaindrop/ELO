use super::windows::{PrivateSecurity, handle, verify_private_file, wide};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::os::windows::fs::MetadataExt;
use std::os::windows::io::AsRawHandle;
use std::path::Path;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{ERROR_ALREADY_EXISTS, GENERIC_READ, GENERIC_WRITE};
use windows_sys::Win32::Security::Cryptography::{
    BCRYPT_USE_SYSTEM_PREFERRED_RNG, BCryptGenRandom,
};
use windows_sys::Win32::Storage::FileSystem::{
    CREATE_NEW, CreateDirectoryW, CreateFileW, DELETE, FILE_ATTRIBUTE_REPARSE_POINT,
    FILE_DELETE_CHILD, FILE_DISPOSITION_FLAG_DELETE, FILE_DISPOSITION_FLAG_POSIX_SEMANTICS,
    FILE_DISPOSITION_INFO, FILE_DISPOSITION_INFO_EX, FILE_FLAG_BACKUP_SEMANTICS,
    FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_EXECUTE, FILE_GENERIC_READ, FILE_GENERIC_WRITE,
    FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, FileDispositionInfo,
    FileDispositionInfoEx, OPEN_EXISTING, READ_CONTROL, SetFileInformationByHandle, WRITE_DAC,
};

const SHARE: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
const FILE_RIGHTS: u32 = FILE_GENERIC_READ | FILE_GENERIC_WRITE | DELETE;
const DIR_RIGHTS: u32 = FILE_RIGHTS | FILE_GENERIC_EXECUTE | FILE_DELETE_CHILD;

pub fn random_hex(bytes: usize) -> io::Result<String> {
    let mut data = vec![0; bytes];
    // SAFETY: the buffer holds exactly bytes bytes.
    let status = unsafe {
        BCryptGenRandom(
            null_mut(),
            data.as_mut_ptr(),
            bytes as u32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status < 0 {
        return Err(io::Error::other(format!("BCryptGenRandom: {status:#x}")));
    }
    Ok(data.iter().map(|byte| format!("{byte:02x}")).collect())
}

pub fn create_private_dir(path: &Path) -> io::Result<()> {
    let security = PrivateSecurity::new(DIR_RIGHTS, true)?;
    let name = wide(path.as_os_str())?;
    let ok = security
        .with_attributes(|attributes| unsafe { CreateDirectoryW(name.as_ptr(), attributes) })?;
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

pub fn ensure_dir(path: &Path, recursive: bool, _: u32) -> io::Result<()> {
    let result = match create_private_dir(path) {
        Err(error) if recursive && error.kind() == io::ErrorKind::NotFound => {
            let parent = path
                .parent()
                .filter(|parent| !parent.as_os_str().is_empty())
                .ok_or(error)?;
            ensure_dir(parent, true, 0)?;
            create_private_dir(path)
        }
        result => result,
    };
    match result {
        Ok(()) => return Ok(()),
        Err(error) if error.raw_os_error() == Some(ERROR_ALREADY_EXISTS as i32) => {}
        Err(error) => return Err(error),
    }

    // Electron creates the runtime directory before spawning Rust. Open the directory
    // itself, refuse reparse points, and apply the protected DACL to that same handle.
    let name = wide(path.as_os_str())?;
    let raw = unsafe {
        CreateFileW(
            name.as_ptr(),
            READ_CONTROL | WRITE_DAC,
            SHARE,
            null(),
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
            null_mut(),
        )
    };
    let dir = File::from(handle(raw)?);
    let info = dir.metadata()?;
    if !info.is_dir() || is_reparse(&info) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "expected a real private directory",
        ));
    }
    PrivateSecurity::new(DIR_RIGHTS, true)?.protect(dir.as_raw_handle())
}

pub fn ensure_moshi_dir(home: &Path) -> io::Result<()> {
    ensure_dir(&home.join(".moshi"), false, 0)
}

pub(super) fn is_reparse(info: &fs::Metadata) -> bool {
    info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

fn open_private(path: &Path, limit: usize, access: u32) -> io::Result<(File, fs::Metadata)> {
    let name = wide(path.as_os_str())?;
    let raw = unsafe {
        CreateFileW(
            name.as_ptr(),
            GENERIC_READ | READ_CONTROL | access,
            SHARE,
            null(),
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT,
            null_mut(),
        )
    };
    let file = File::from(handle(raw)?);
    let info = file.metadata()?;
    if !info.is_file() || is_reparse(&info) || info.len() > limit as u64 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "unsafe private file",
        ));
    }
    verify_private_file(file.as_raw_handle())?;
    Ok((file, info))
}

fn read_bounded(file: &File, limit: usize) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > limit {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "private file exceeds byte limit",
        ));
    }
    Ok(bytes)
}

pub fn read_private(path: &Path, limit: usize) -> io::Result<Vec<u8>> {
    read_owned(path, limit, 0).map(|(bytes, _)| bytes)
}

pub fn read_owned(path: &Path, limit: usize, _: u32) -> io::Result<(Vec<u8>, fs::Metadata)> {
    let (file, info) = open_private(path, limit, 0)?;
    Ok((read_bounded(&file, limit)?, info))
}

pub fn atomic(path: &Path, contents: &[u8]) -> io::Result<()> {
    publish(path, contents, |temp| fs::rename(temp, path))
}

pub fn exclusive(path: &Path, contents: &[u8]) -> io::Result<bool> {
    match publish(path, contents, |temp| fs::hard_link(temp, path)) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(false),
        Err(error) => Err(error),
    }
}

fn publish(
    path: &Path,
    contents: &[u8],
    finish: impl FnOnce(&Path) -> io::Result<()>,
) -> io::Result<()> {
    let temp = path.with_file_name(format!(".moshi-state-{}", random_hex(16)?));
    let name = wide(temp.as_os_str())?;
    let security = PrivateSecurity::new(FILE_RIGHTS, false)?;
    let raw = security.with_attributes(|attributes| unsafe {
        CreateFileW(
            name.as_ptr(),
            GENERIC_WRITE,
            SHARE,
            attributes,
            CREATE_NEW,
            0,
            null_mut(),
        )
    })?;
    let mut file = File::from(handle(raw)?);
    let result = (|| {
        file.write_all(contents)?;
        file.sync_all()?;
        drop(file);
        finish(&temp)
    })();
    let _ = fs::remove_file(temp);
    result
}

pub fn remove_if(path: &Path, limit: usize, owns: impl FnOnce(&[u8], &fs::Metadata) -> bool) {
    let Ok((file, info)) = open_private(path, limit, DELETE) else {
        return;
    };
    let Ok(bytes) = read_bounded(&file, limit) else {
        return;
    };
    if owns(&bytes, &info) {
        // Delete by handle so replacement of the pathname cannot delete another generation.
        let disposition = FILE_DISPOSITION_INFO_EX {
            Flags: FILE_DISPOSITION_FLAG_DELETE | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS,
        };
        // SAFETY: both requests use the validated, DELETE-capable handle and the
        // input structures match their respective information classes.
        unsafe {
            if SetFileInformationByHandle(
                file.as_raw_handle(),
                FileDispositionInfoEx,
                (&raw const disposition).cast(),
                size_of::<FILE_DISPOSITION_INFO_EX>() as u32,
            ) == 0
            {
                let ordinary = FILE_DISPOSITION_INFO { DeleteFile: true };
                if SetFileInformationByHandle(
                    file.as_raw_handle(),
                    FileDispositionInfo,
                    (&raw const ordinary).cast(),
                    size_of::<FILE_DISPOSITION_INFO>() as u32,
                ) == 0
                {
                    eprintln!(
                        "Could not remove Windows endpoint file {}: {}",
                        path.display(),
                        io::Error::last_os_error()
                    );
                }
            }
        }
    }
}
