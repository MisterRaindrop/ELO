use crate::endpoint::windows::handle;
use std::os::windows::io::AsRawHandle;
use windows_sys::Win32::Foundation::{ERROR_INVALID_PARAMETER, FILETIME, WAIT_OBJECT_0};
use windows_sys::Win32::System::Threading::{
    GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
    WaitForSingleObject,
};

pub fn pid_missing(pid: u32) -> bool {
    if pid <= 1 {
        return false;
    }
    // A permission error does not establish that the owner is gone.
    match handle(unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) }) {
        Ok(process) => unsafe { WaitForSingleObject(process.as_raw_handle(), 0) == WAIT_OBJECT_0 },
        Err(error) => error.raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32),
    }
}

pub fn process_start(pid: u32) -> Option<u64> {
    let process = handle(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) }).ok()?;
    let mut start = FILETIME::default();
    let mut exit = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    if unsafe {
        GetProcessTimes(
            process.as_raw_handle(),
            &mut start,
            &mut exit,
            &mut kernel,
            &mut user,
        )
    } == 0
    {
        return None;
    }
    let windows_ticks = (u64::from(start.dwHighDateTime) << 32) | u64::from(start.dwLowDateTime);
    windows_ticks
        .checked_sub(116_444_736_000_000_000)
        .map(|ticks| ticks / 10_000)
}
