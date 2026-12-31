//! Supplement an idle Antigravity terminal's empty process roster with confirmed shell tasks.
use super::{
    Rows, TerminalBrain, antigravity_infrastructure, identify_process, native, scan_agents,
};
use crate::{agent::resume, endpoint::files::uid, protocol::now_ms};
use regex::Regex;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::ffi::CString;
use std::fs::{File, Metadata};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{FileExt, MetadataExt};
use std::path::{Component, Path};
use std::sync::{LazyLock, Mutex, mpsc};
use std::time::Duration;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

#[cfg(test)]
mod tests;

const MAX_TASKS: usize = 64;
const MAX_AGE_MS: u64 = 30 * 60_000;
const MAX_SKEW_MS: u64 = 3_000;
const META_LIMIT: usize = 64 * 1024;
const TAIL_LIMIT: usize = 256 * 1024;

struct Task {
    id: String,
    command: String,
    started_at: u64,
}

// Resolve each component against its already-open parent. O_NOFOLLOW on just the
// final entry would still permit a linked session, logs directory, or state directory.
fn open_fixed(path: &Path) -> Option<File> {
    let mut file = File::open("/").ok()?;
    let mut parts = path.strip_prefix("/").ok()?.components().peekable();
    while let Some(part) = parts.next() {
        let Component::Normal(name) = part else {
            return None;
        };
        let name = CString::new(name.as_bytes()).ok()?;
        let mut flags = libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC;
        if parts.peek().is_some() {
            flags |= libc::O_DIRECTORY;
        }
        // SAFETY: the parent fd and single NUL-terminated name live through openat.
        let fd = unsafe { libc::openat(file.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            return None;
        }
        // SAFETY: a successful openat returned a new descriptor owned only by this File.
        file = unsafe { File::from_raw_fd(fd) };
    }
    Some(file)
}

fn unchanged(path: &Path, before: &Metadata) -> bool {
    let Some(after) = open_fixed(path).and_then(|file| file.metadata().ok()) else {
        return false;
    };
    after.is_file()
        && after.nlink() == 1
        && after.uid() == uid()
        && (after.dev(), after.ino(), after.len()) == (before.dev(), before.ino(), before.len())
        && (after.mtime(), after.mtime_nsec()) == (before.mtime(), before.mtime_nsec())
}

fn read_bounded(path: &Path, limit: usize, tail: bool) -> Option<(Vec<u8>, Metadata)> {
    let file = open_fixed(path)?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.nlink() != 1 || meta.uid() != uid() {
        return None;
    }
    let offset = meta.len().saturating_sub(limit as u64);
    if !tail && offset > 0 {
        return None;
    }
    let mut bytes = vec![0; (meta.len() - offset) as usize];
    file.read_exact_at(&mut bytes, offset).ok()?;
    if !unchanged(path, &meta) {
        return None;
    }
    if offset > 0 {
        let newline = bytes.iter().position(|b| *b == b'\n')?;
        bytes.drain(..=newline);
    }
    Some((bytes, meta))
}

fn read_tasks(scope: &TerminalBrain, root: u32, now: u64) -> Option<Vec<Task>> {
    let brain = &scope.brain_root;
    if !scope.home.is_absolute() || !brain.is_absolute() || !brain.ends_with("brain") {
        return None;
    }
    // Resolve the trusted home alias once (e.g. /var on macOS). All subsequent
    // path components are fixed, including the hook key and validated UUID.
    let home = scope.home.canonicalize().ok()?;
    let state = resume::state_path(&home, &scope.terminal_id, "transcript")?;
    let (raw, identity) = read_bounded(&state, META_LIMIT, false)?;
    let meta: Value = serde_json::from_slice(&raw).ok()?;
    if meta["panePid"] != root || meta["agent"] != "antigravity" {
        return None;
    }
    let payload = &meta["payload"];
    let session = payload["session_id"]
        .as_str()
        .filter(|id| resume::session_id(id))?;
    let relative = Path::new(session).join(".system_generated/logs/transcript.jsonl");
    // Compare the literal string, never open a path or URI supplied by a record.
    if payload["transcript_path"].as_str()? != brain.join(&relative).to_str()? {
        return None;
    }
    let root_dir = brain
        .strip_prefix(&scope.home)
        .map_or_else(|_| brain.to_owned(), |sub| home.join(sub));
    let (tail, _) = read_bounded(&root_dir.join(relative), TAIL_LIMIT, true)?;
    if !unchanged(&state, &identity) {
        return None;
    }
    pending_tasks(
        std::str::from_utf8(&tail).ok()?,
        session,
        scope.created_at.saturating_sub(1000),
        now,
    )
}

fn command_line(value: &Value) -> Option<String> {
    static CONTROL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{Cc}\p{Cf}]").unwrap());
    let raw = value.as_str()?;
    if raw.encode_utf16().count() > 4096 {
        return None;
    }
    // Brain may individually JSON-encode the strings in tool_calls[].args.
    let decoded: String = if raw.starts_with('"') {
        serde_json::from_str(raw).ok()?
    } else {
        raw.to_owned()
    };
    (!decoded.trim().is_empty() && !CONTROL.is_match(&decoded)).then(|| decoded.trim().to_owned())
}

fn finished_task<'a>(content: &'a str, session: &str) -> Option<&'a str> {
    // Match only a system envelope with the same sender and quoted task id.
    static FINISH: LazyLock<Regex> = LazyLock::new(|| {
        let pattern = concat!(
            r"^(?:The following is a <SYSTEM_MESSAGE>[^\n]*\n\s*<SYSTEM_MESSAGE>\s*)?",
            r#"\[Message\] timestamp=\S+ sender=([a-zA-Z0-9_/-]{1,80}) priority=[a-zA-Z0-9_]+ content=Task id "([^"]{1,80})" "#,
            r"(?:finished with result:|was cancell?ed(?: with result:|\.|$))"
        );
        Regex::new(pattern).unwrap()
    });
    let parts = FINISH.captures(content)?;
    let sender = parts.get(1)?.as_str();
    if sender != parts.get(2)?.as_str() {
        return None;
    }
    sender.strip_prefix(session)?.strip_prefix('/')
}

fn pending_tasks(text: &str, session: &str, since: u64, now: u64) -> Option<Vec<Task>> {
    static CREATED: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^Created At: [\dT:.+Z-]+$").unwrap());
    let mut calls = HashMap::new();
    let mut tasks = BTreeMap::new();
    let mut daemons = HashSet::new();
    for (n, line) in text.split('\n').enumerate() {
        if n >= 2048 {
            return None;
        }
        if line.trim().is_empty() {
            continue;
        }
        // A partial final record could be the completion. Retry on the next snapshot.
        let row: Value = serde_json::from_str(line).ok()?;
        let Some(index) = row["step_index"]
            .as_u64()
            .filter(|n| *n <= 9_007_199_254_740_991)
        else {
            continue;
        };
        match (row["source"].as_str(), row["type"].as_str()) {
            (Some("SYSTEM"), Some("SYSTEM_MESSAGE")) => {
                if let Some(id) = row["content"]
                    .as_str()
                    .and_then(|s| finished_task(s, session))
                {
                    tasks.remove(id);
                }
            }
            (Some("MODEL"), Some("PLANNER_RESPONSE")) => {
                calls.clear();
                let Some(tools) = row["tool_calls"].as_array() else {
                    continue;
                };
                for (i, tool) in tools.iter().take(MAX_TASKS).enumerate() {
                    let args = &tool["args"];
                    if tool["name"] != "run_command" {
                        continue;
                    }
                    let Some(command) = command_line(&args["CommandLine"]) else {
                        continue;
                    };
                    if args["IsDaemon"] == true || args["IsDaemon"] == "true" {
                        daemons.insert(command);
                    } else {
                        calls.insert(index + i as u64 + 1, command);
                    }
                }
            }
            (Some("MODEL"), Some("GENERIC")) => {
                let Some(command) = calls.remove(&index) else {
                    continue;
                };
                if row["status"] != "RUNNING" {
                    continue;
                }
                let timestamp = row["created_at"].as_str().filter(|s| s.len() <= 40)?;
                let started_at = OffsetDateTime::parse(timestamp, &Rfc3339)
                    .ok()?
                    .unix_timestamp_nanos()
                    / 1_000_000;
                let started_at = u64::try_from(started_at).ok()?;
                if started_at < since || started_at > now || now - started_at >= MAX_AGE_MS {
                    continue;
                }
                let id = format!("task-{index}");
                let mut lines = row["content"].as_str()?.lines();
                let first = lines.next()?;
                let heading = if CREATED.is_match(first) {
                    lines.next()?
                } else {
                    first
                };
                if heading.trim_end()
                    != format!("Tool is running as a background task with task id: {session}/{id}")
                {
                    continue;
                }
                if tasks.len() >= MAX_TASKS || tasks.contains_key(&id) {
                    return None;
                }
                tasks.insert(
                    id.clone(),
                    Task {
                        id,
                        command,
                        started_at,
                    },
                );
            }
            _ => {}
        }
    }
    // A daemon launched with the same command could be the surviving child.
    Some(
        tasks
            .into_values()
            .filter(|t| !daemons.contains(&t.command))
            .collect(),
    )
}

// Nonblocking opens protect against FIFOs. Bound the worker wait too, since a
// regular file on a stalled mount may still block. Retain the slot until I/O ends.
fn bounded_tasks(scope: &TerminalBrain, root: u32) -> Option<Vec<Task>> {
    static READS: Mutex<Vec<String>> = Mutex::new(Vec::new());
    struct Slot(String);
    impl Drop for Slot {
        fn drop(&mut self) {
            READS.lock().unwrap().retain(|id| id != &self.0);
        }
    }
    let slot = {
        let mut reads = READS.lock().ok()?;
        if reads.len() >= 6 || reads.contains(&scope.terminal_id) {
            return None;
        }
        reads.push(scope.terminal_id.clone());
        Slot(scope.terminal_id.clone())
    };
    let scope = scope.clone();
    let (tx, rx) = mpsc::channel();
    std::thread::Builder::new()
        .name("agy-task-read".into())
        .spawn(move || {
            let tasks = read_tasks(&scope, root, now_ms());
            drop(slot);
            let _ = tx.send(tasks);
        })
        .ok()?;
    rx.recv_timeout(Duration::from_millis(150)).ok()?
}

fn task_command(command: &str) -> Option<String> {
    static HELPER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\b(?:mcp|agent-router|daemon-entry\.js|gemini-api-docs)\b").unwrap()
    });
    static SHELL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:\S*/)?(?:sh|bash|zsh|dash|ksh)\s+-[a-z]*c\s+(.+)$").unwrap()
    });
    static NPM: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^(?:\S*/)?node\s+\S*/npm(?:-cli\.js)?\s+").unwrap());
    if command.encode_utf16().count() > 4096 || HELPER.is_match(command) {
        return None;
    }
    let actual = match SHELL.captures(command) {
        Some(parts) => {
            let body = parts.get(1)?.as_str();
            body.strip_prefix('"')
                .and_then(|s| s.strip_suffix('"'))
                .or_else(|| body.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')))
                .unwrap_or(body)
        }
        None => command,
    }
    .trim();
    if actual.is_empty() || antigravity_infrastructure(actual) || identify_process(actual).is_some()
    {
        return None;
    }
    Some(NPM.replace(actual, "npm ").into_owned())
}

pub(super) fn terminal_agents(rows: &Rows, root: u32, scope: &TerminalBrain) -> Vec<Value> {
    detect(
        rows,
        root,
        || bounded_tasks(scope, root),
        native::child_start_ms,
    )
}

fn detect(
    rows: &Rows,
    root: u32,
    load: impl FnOnce() -> Option<Vec<Task>>,
    child_start: impl Fn(u32, u32) -> Option<u64>,
) -> Vec<Value> {
    let scan = scan_agents(rows, root);
    let Some((parent, children)) = scan.agy else {
        return scan.nested;
    };
    if !scan.nested.is_empty() || children.len() > MAX_TASKS {
        return scan.nested;
    }
    let candidates: Vec<_> = children
        .into_iter()
        .filter(|pid| *pid > 1)
        .filter_map(|pid| Some((pid, task_command(&rows.get(&pid)?.command)?)))
        .collect();
    if candidates.is_empty() {
        return Vec::new();
    }
    let Some(tasks) = load().filter(|tasks| !tasks.is_empty()) else {
        return Vec::new();
    };
    let mut matches = BTreeMap::new();
    let mut counts = HashMap::new();
    for (pid, command) in candidates {
        let short = command
            .split_whitespace()
            .next()
            .filter(|word| word.starts_with('/'))
            .and_then(|word| word.rfind('/'))
            .map_or(command.as_str(), |slash| &command[slash + 1..]);
        let Some(started) = child_start(pid, parent) else {
            continue;
        };
        for task in &tasks {
            if started.abs_diff(task.started_at) <= MAX_SKEW_MS
                && (task.command == command || task.command == short)
            {
                *counts.entry(&task.id).or_insert(0) += 1;
                matches
                    .entry(pid)
                    .and_modify(|id| *id = None)
                    .or_insert(Some(&task.id));
            }
        }
    }
    // Report only one-to-one associations, never a command, description, or log path.
    matches
        .into_iter()
        .filter_map(|(pid, id)| {
            let id = id?;
            (counts[id] == 1).then(|| json!({"pid":pid, "agent":"antigravity", "command":id}))
        })
        .collect()
}
