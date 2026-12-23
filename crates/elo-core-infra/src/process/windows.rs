use std::ffi::c_void;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use tokio::process::{Child, Command};

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateJobObjectW(attributes: *mut c_void, name: *const u16) -> *mut c_void;
    fn AssignProcessToJobObject(job: *mut c_void, process: *mut c_void) -> i32;
    fn TerminateJobObject(job: *mut c_void, exit_code: u32) -> i32;
}

pub(super) struct Job {
    handle: OwnedHandle,
    armed: bool,
}

impl Job {
    pub(super) fn attach(child: &Child) -> Option<Self> {
        let process = child.raw_handle()?;
        // SAFETY: Null attributes and name create a private, unnamed job.
        let handle = unsafe { CreateJobObjectW(std::ptr::null_mut(), std::ptr::null()) };
        if handle.is_null() {
            return None;
        }
        // SAFETY: The handle was returned by CreateJobObjectW and is uniquely owned.
        let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
        // SAFETY: Both handles remain valid for this call.
        if unsafe { AssignProcessToJobObject(handle.as_raw_handle(), process) } == 0 {
            return None;
        }
        Some(Self {
            handle,
            armed: true,
        })
    }

    pub(super) fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        if self.armed {
            // SAFETY: The owned job handle remains valid through this call.
            unsafe {
                TerminateJobObject(self.handle.as_raw_handle(), 1);
            }
        }
    }
}

pub(super) async fn kill_tree(pid: u32) {
    // A restrictive parent job can prevent assigning the child to another job.
    let Some(root) = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
    else {
        return;
    };
    let mut command = Command::new(root.join("System32").join("taskkill.exe"));
    command
        .args(["/T", "/F", "/PID", &pid.to_string()])
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let _ = tokio::time::timeout(Duration::from_secs(1), command.status()).await;
}
