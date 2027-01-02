use super::{Rows, normalise, subtree};
use std::{collections::HashMap, fs};

pub fn cwd(pid: u32) -> Option<String> {
    fs::read_link(format!("/proc/{pid}/cwd"))
        .ok()?
        .into_os_string()
        .into_string()
        .ok()
}

fn comm(pid: u32) -> String {
    fs::read_to_string(format!("/proc/{pid}/comm")).unwrap_or_default()
}

pub fn process_name(pid: u32) -> String {
    if let Ok(command) = fs::read(format!("/proc/{pid}/cmdline"))
        && let Some(argv0) = command.split(|b| *b == 0).next().filter(|s| !s.is_empty())
    {
        return normalise(&String::from_utf8_lossy(argv0));
    }
    normalise(&comm(pid))
}

fn live_fields(stat: &[u8]) -> Option<impl Iterator<Item = &[u8]>> {
    // The parenthesized comm field can itself contain spaces or ')'.
    let tail = stat.rsplit(|&b| b == b')').next()?;
    let mut fields = tail
        .split(|b| b.is_ascii_whitespace())
        .filter(|s| !s.is_empty());
    (!matches!(fields.next()?, b"Z" | b"X" | b"x")).then_some(fields)
}

pub(super) fn child_start_ms(pid: u32, parent: u32) -> Option<u64> {
    start(pid, Some(parent))
}

pub(crate) fn start(pid: u32, parent: Option<u32>) -> Option<u64> {
    let stat = fs::read(format!("/proc/{pid}/stat")).ok()?;
    parse_stamp(&stat, parent)
}

pub(super) fn probe(pid: u32) -> std::io::Result<Option<u64>> {
    let stat = fs::read(format!("/proc/{pid}/stat"))?;
    let state = stat
        .iter()
        .rposition(|&b| b == b')')
        .and_then(|at| stat[at + 1..].iter().find(|c| !c.is_ascii_whitespace()));
    if matches!(state, Some(b'Z' | b'X' | b'x')) {
        return Ok(None);
    }
    parse_stamp(&stat, None)
        .map(Some)
        .ok_or_else(|| std::io::Error::other("invalid process stat"))
}

fn parse_stamp(stat: &[u8], parent: Option<u32>) -> Option<u64> {
    let mut fields = live_fields(stat)?;
    let ppid = std::str::from_utf8(fields.next()?)
        .ok()?
        .parse::<u32>()
        .ok()?;
    if parent.is_some_and(|parent| ppid != parent) {
        return None;
    }
    // After ppid (field 4), skip fields 5..=21. starttime is in ticks since boot.
    let ticks = std::str::from_utf8(fields.nth(17)?)
        .ok()?
        .parse::<u64>()
        .ok()?;
    let mut uptime = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: sysconf takes a constant selector and clock_gettime writes one timespec.
    let hz = u64::try_from(unsafe { libc::sysconf(libc::_SC_CLK_TCK) }).ok()?;
    // A boot-relative birth stamp stays exact across daemon upgrades and clock changes.
    if parent.is_none() {
        return ticks.checked_mul(1000)?.checked_div(hz);
    }
    if unsafe { libc::clock_gettime(libc::CLOCK_BOOTTIME, &mut uptime) } != 0 {
        return None;
    }
    let elapsed = uptime.tv_sec as u64 * 1000 + uptime.tv_nsec as u64 / 1_000_000;
    crate::protocol::now_ms()
        .checked_sub(elapsed)?
        .checked_add(ticks.checked_mul(1000)?.checked_div(hz)?)
}

pub(super) fn snapshot(adopted: &HashMap<u32, u64>) -> Rows {
    let Ok(entries) = fs::read_dir("/proc") else {
        return Rows::new();
    };
    let mut children = HashMap::<u32, Vec<u32>>::new();
    for entry in entries.flatten() {
        let Ok(pid) = entry.file_name().to_string_lossy().parse::<u32>() else {
            continue;
        };
        let Ok(stat) = fs::read(entry.path().join("stat")) else {
            continue;
        };
        if let Some(ppid) = live_fields(&stat)
            .and_then(|mut fields| fields.next())
            .and_then(|s| std::str::from_utf8(s).ok()?.parse().ok())
        {
            children.entry(ppid).or_default().push(pid);
        }
    }
    subtree(children, adopted, |pid| {
        match fs::read(format!("/proc/{pid}/cmdline")) {
            Ok(bytes) if !bytes.is_empty() => String::from_utf8_lossy(&bytes)
                .trim_end_matches('\0')
                .replace('\0', " "),
            _ => comm(pid),
        }
    })
}
