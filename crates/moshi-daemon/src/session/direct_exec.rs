use std::ffi::{CString, OsStr};
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::process::Command;

pub(super) struct DirectExec {
    paths: Vec<CString>,
    argv: CStrings,
    env: CStrings,
}

// The pointers reference immutable allocations owned by this list. Moving the
// list does not move any of those allocations.
struct CStrings {
    _strings: Vec<CString>,
    pointers: Vec<*const libc::c_char>,
}

// SAFETY: the allocations outlive the pointer list and both are read-only after construction.
unsafe impl Send for CStrings {}
unsafe impl Sync for CStrings {}

impl CStrings {
    fn new(strings: Vec<CString>) -> Self {
        let pointers = strings
            .iter()
            .map(|string| string.as_ptr())
            .chain([std::ptr::null()])
            .collect();
        Self {
            _strings: strings,
            pointers,
        }
    }
}

impl DirectExec {
    // The ephemeral caller supplies the complete environment with env_clear.
    pub(super) fn new(command: &Command) -> io::Result<Self> {
        let program = command.get_program();
        let argv = std::iter::once(program)
            .chain(command.get_args())
            .map(c_string)
            .collect::<io::Result<Vec<_>>>()?;
        let path = command
            .get_envs()
            .find_map(|(key, value)| (key == "PATH").then_some(value).flatten())
            .unwrap_or_else(|| OsStr::new("/usr/bin:/bin"));
        let paths = if program.as_bytes().contains(&b'/') {
            vec![PathBuf::from(program)]
        } else {
            std::env::split_paths(path)
                .map(|dir| dir.join(program))
                .collect()
        };
        let paths = paths
            .iter()
            .map(|path: &PathBuf| c_string(Path::as_os_str(path)))
            .collect::<io::Result<Vec<_>>>()?;
        let env = command
            .get_envs()
            .filter_map(|(key, value)| value.map(|value| (key, value)))
            .map(|(key, value)| {
                let mut entry = key.as_bytes().to_vec();
                entry.push(b'=');
                entry.extend_from_slice(value.as_bytes());
                CString::new(entry).map_err(invalid_nul)
            })
            .collect::<io::Result<Vec<_>>>()?;
        Ok(Self {
            paths,
            argv: CStrings::new(argv),
            env: CStrings::new(env),
        })
    }

    // Called after chdir and PTY setup in the forked child. execve never
    // interprets plain files as scripts, even when searching PATH.
    pub(super) fn exec(&self) -> io::Result<()> {
        let mut denied = false;
        for path in &self.paths {
            // SAFETY: all C strings and null-terminated pointer lists are live.
            unsafe {
                libc::execve(
                    path.as_ptr(),
                    self.argv.pointers.as_ptr(),
                    self.env.pointers.as_ptr(),
                );
            }
            let error = io::Error::last_os_error();
            match error.raw_os_error() {
                Some(libc::ENOENT | libc::ENOTDIR) => {}
                Some(libc::EACCES) => denied = true,
                _ => return Err(error),
            }
        }
        Err(io::Error::from_raw_os_error(if denied {
            libc::EACCES
        } else {
            libc::ENOENT
        }))
    }
}

fn c_string(word: &OsStr) -> io::Result<CString> {
    CString::new(word.as_bytes()).map_err(invalid_nul)
}

fn invalid_nul(_: std::ffi::NulError) -> io::Error {
    io::Error::from(io::ErrorKind::InvalidInput)
}
