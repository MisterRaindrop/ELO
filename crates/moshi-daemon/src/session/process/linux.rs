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

pub(super) fn snapshot() -> Rows {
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
        // The parenthesized comm field can itself contain spaces or ')'.
        let Some(tail) = stat.rsplit(|&b| b == b')').next() else {
            continue;
        };
        let mut fields = tail
            .split(|b| b.is_ascii_whitespace())
            .filter(|s| !s.is_empty());
        if fields.next() == Some(b"Z") {
            continue;
        }
        if let Some(ppid) = fields
            .next()
            .and_then(|s| std::str::from_utf8(s).ok()?.parse().ok())
        {
            children.entry(ppid).or_default().push(pid);
        }
    }
    subtree(children, |pid| {
        match fs::read(format!("/proc/{pid}/cmdline")) {
            Ok(bytes) if !bytes.is_empty() => String::from_utf8_lossy(&bytes)
                .trim_end_matches('\0')
                .replace('\0', " "),
            _ => comm(pid),
        }
    })
}
