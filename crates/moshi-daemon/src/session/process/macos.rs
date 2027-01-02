use super::{Rows, normalise, subtree};
use std::collections::HashMap;
use std::ffi::CStr;
use std::ptr;

pub fn cwd(pid: u32) -> Option<String> {
    let pid = i32::try_from(pid).ok()?;
    // SAFETY: this C struct contains only integer fields and arrays. Require
    // the exact size, and bound the NUL search to the current directory field.
    let mut paths: libc::proc_vnodepathinfo = unsafe { std::mem::zeroed() };
    let size = size_of_val(&paths) as i32;
    let read = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDVNODEPATHINFO,
            0,
            ptr::from_mut(&mut paths).cast(),
            size,
        )
    };
    if read != size {
        return None;
    }
    let bytes = paths.pvi_cdir.vip_path.map(|chunk| chunk.map(|b| b as u8));
    let path = CStr::from_bytes_until_nul(bytes.as_flattened())
        .ok()?
        .to_str()
        .ok()?;
    path.starts_with('/').then(|| path.to_owned())
}

pub fn process_name(pid: u32) -> String {
    let Ok(pid) = i32::try_from(pid) else {
        return String::new();
    };
    let mut path = [0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    // SAFETY: both calls write at most the supplied buffer length.
    let len = unsafe {
        let size = path.len() as u32;
        let buf = path.as_mut_ptr().cast();
        let len = libc::proc_pidpath(pid, buf, size);
        if len > 0 {
            len
        } else {
            libc::proc_name(pid, buf, size)
        }
    };
    if len <= 0 {
        return String::new();
    }
    normalise(&String::from_utf8_lossy(&path[..len as usize]))
}

fn bsd_info(pid: i32) -> std::io::Result<Option<libc::proc_bsdinfo>> {
    // SAFETY: proc_bsdinfo is a plain C record and matches PROC_PIDTBSDINFO.
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = size_of_val(&info) as i32;
    let read = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            ptr::from_mut(&mut info).cast(),
            size,
        )
    };
    if read <= 0 {
        return Err(std::io::Error::last_os_error());
    }
    if read != size || info.pbi_pid != pid as u32 {
        return Err(std::io::Error::other("short proc_pidinfo"));
    }
    Ok((info.pbi_status != libc::SZOMB).then_some(info))
}

pub(super) fn probe(pid: u32) -> std::io::Result<Option<u64>> {
    let Some(info) = bsd_info(pid as i32)? else {
        return Ok(None);
    };
    stamp(info, None)
        .map(Some)
        .ok_or_else(|| std::io::Error::other("invalid process stamp"))
}

// Recheck after disk I/O. The shared process table can be up to 500 ms old.
pub(super) fn child_start_ms(pid: u32, parent: u32) -> Option<u64> {
    start(pid, Some(parent))
}

pub(crate) fn start(pid: u32, parent: Option<u32>) -> Option<u64> {
    stamp(bsd_info(pid.try_into().ok()?).ok()??, parent)
}

fn stamp(info: libc::proc_bsdinfo, parent: Option<u32>) -> Option<u64> {
    if parent.is_some_and(|parent| info.pbi_ppid != parent) || info.pbi_start_tvsec == 0 {
        return None;
    }
    info.pbi_start_tvsec
        .checked_mul(1000)?
        .checked_add(info.pbi_start_tvusec / 1000)
}

pub(super) fn snapshot(adopted: &HashMap<u32, u64>) -> Rows {
    let mut pids = vec![0i32; 4096];
    loop {
        // SAFETY: proc_listallpids takes a byte capacity and returns a PID count.
        let count = unsafe {
            libc::proc_listallpids(
                pids.as_mut_ptr().cast(),
                size_of_val(pids.as_slice()) as i32,
            )
        };
        if count <= 0 {
            return Rows::new();
        }
        if (count as usize) < pids.len() {
            pids.truncate(count as usize);
            break;
        }
        pids.resize(pids.len() * 2, 0);
    }
    let mut children = HashMap::<u32, Vec<u32>>::new();
    for pid in pids {
        if let Ok(Some(info)) = bsd_info(pid) {
            children
                .entry(info.pbi_ppid)
                .or_default()
                .push(info.pbi_pid);
        }
    }
    // Reuse one scratch buffer and only retain argv, never the environment.
    // SAFETY: sysconf takes a constant selector and no pointers.
    let capacity = unsafe { libc::sysconf(libc::_SC_ARG_MAX) };
    let mut buf = vec![0u8; usize::try_from(capacity).unwrap_or(256 * 1024)];
    subtree(children, adopted, |pid| {
        let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid as i32];
        let mut len = buf.len();
        // SAFETY: read-only sysctl, both array lengths correspond to live buffers.
        let rc = unsafe {
            libc::sysctl(
                mib.as_mut_ptr(),
                mib.len() as u32,
                buf.as_mut_ptr().cast(),
                &mut len,
                ptr::null_mut(),
                0,
            )
        };
        if rc == 0
            && let Some(command) = argv(&buf[..len])
        {
            return command;
        }
        process_name(pid)
    })
}

fn argv(bytes: &[u8]) -> Option<String> {
    // KERN_PROCARGS2: argc, executable path, NUL padding, argc NUL-terminated arguments.
    let (count, data) = bytes.split_first_chunk::<4>()?;
    let argc = usize::try_from(i32::from_ne_bytes(*count)).ok()?;
    let data = &data[data.iter().position(|&b| b == 0)?..];
    let data = &data[data.iter().position(|&b| b != 0)?..];
    if argc == 0 || argc > data.len() {
        return None;
    }
    let mut args = data.split_inclusive(|&b| b == 0);
    let mut command = String::new();
    for i in 0..argc {
        let arg = args.next()?.strip_suffix(&[0])?;
        if i != 0 {
            command.push(' ');
        }
        command.push_str(&String::from_utf8_lossy(arg));
    }
    Some(command)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn libproc_resolves_cwd_and_executable_and_handles_missing_pids() {
        let pid = std::process::id();
        assert_eq!(
            cwd(pid).unwrap(),
            std::env::current_dir()
                .unwrap()
                .canonicalize()
                .unwrap()
                .to_str()
                .unwrap()
        );
        assert_eq!(
            process_name(pid),
            std::env::current_exe()
                .unwrap()
                .file_name()
                .unwrap()
                .to_str()
                .unwrap()
        );
        assert_eq!(cwd(i32::MAX as u32), None);
        assert!(process_name(i32::MAX as u32).is_empty());
    }

    #[test]
    fn argv_retains_script_arguments_and_stops_before_environment() {
        let mut raw = 3i32.to_ne_bytes().to_vec();
        raw.extend_from_slice(b"/bin/node\0\0\0node\0/cli/codex.js\0exec\0KEY=value\0");
        assert_eq!(argv(&raw).unwrap(), "node /cli/codex.js exec");
        assert!(argv(&raw[..12]).is_none());
    }
}
