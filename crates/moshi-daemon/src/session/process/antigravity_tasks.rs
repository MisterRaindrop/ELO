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
use std::io;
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
const COMMAND_LIMIT: usize = 64 * 1024;
const COMPACT: &str = "transcript.jsonl";
const FULL: &str = "transcript_full.jsonl";

struct Task {
    id: String,
    command: String,
    started_at: u64,
    wait_ms: u64,
}

// Resolve each component against its already-open parent. O_NOFOLLOW on just the
// final entry would still permit a linked session, logs directory, or state directory.
fn open_fixed(path: &Path) -> io::Result<File> {
    let mut file = File::open("/")?;
    let mut parts = path
        .strip_prefix("/")
        .map_err(|_| io::ErrorKind::InvalidInput)?
        .components()
        .peekable();
    while let Some(part) = parts.next() {
        let Component::Normal(name) = part else {
            return Err(io::ErrorKind::InvalidInput.into());
        };
        let name = CString::new(name.as_bytes())?;
        let mut flags = libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC;
        if parts.peek().is_some() {
            flags |= libc::O_DIRECTORY;
        }
        // SAFETY: the parent fd and single NUL-terminated name live through openat.
        let fd = unsafe { libc::openat(file.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: a successful openat returned a new descriptor owned only by this File.
        file = unsafe { File::from_raw_fd(fd) };
    }
    Ok(file)
}

fn unchanged(path: &Path, before: &Metadata) -> bool {
    let Ok(after) = open_fixed(path).and_then(|file| file.metadata()) else {
        return false;
    };
    after.is_file()
        && after.nlink() == 1
        && after.uid() == uid()
        && (after.dev(), after.ino(), after.len()) == (before.dev(), before.ino(), before.len())
        && (after.mtime(), after.mtime_nsec()) == (before.mtime(), before.mtime_nsec())
}

fn read_bounded(path: &Path, file: File, limit: usize, tail: bool) -> Option<(Vec<u8>, Metadata)> {
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.nlink() != 1 || meta.uid() != uid() {
        return None;
    }
    if !tail && meta.len() > limit as u64 {
        return None;
    }
    // Backfill across a large output, at most four pages from the same fd.
    let mut offset = meta.len();
    let mut pages = Vec::new();
    loop {
        let size = offset.min(limit as u64);
        offset -= size;
        let mut page = vec![0; size as usize];
        file.read_exact_at(&mut page, offset).ok()?;
        // A later unrelated planner alone says nothing about a long-running command.
        let found = page
            .iter()
            .position(|b| *b == b'\n')
            .and_then(|n| std::str::from_utf8(&page[n + 1..]).ok())
            .and_then(|text| text.split_once("PLANNER_RESPONSE"))
            .is_some_and(|(_, rest)| rest.contains("Tool is running as a background task"));
        pages.push(page);
        if offset == 0 || found || pages.len() == 4 {
            break;
        }
    }
    pages.reverse();
    let mut bytes = pages.concat();
    let mut previous = [0];
    if offset > 0 {
        file.read_exact_at(&mut previous, offset - 1).ok()?;
    }
    if !unchanged(path, &meta) {
        return None;
    }
    if offset > 0 && previous[0] != b'\n' {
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
    let (raw, identity) = read_bounded(&state, open_fixed(&state).ok()?, META_LIMIT, false)?;
    let meta: Value = serde_json::from_slice(&raw).ok()?;
    if meta["panePid"] != root || meta["agent"] != "antigravity" {
        return None;
    }
    let payload = &meta["payload"];
    let session = payload
        .get("session_id")
        .or_else(|| payload.get("conversationId"))?
        .as_str()
        .filter(|id| resume::session_id(id))?;
    let path = payload
        .get("transcript_path")
        .or_else(|| payload.get("transcriptPath"))?
        .as_str()?;
    if ["session_id", "conversationId", "rootConversationId"]
        .iter()
        .any(|key| payload.get(key).is_some_and(|s| s != session))
        || ["transcript_path", "transcriptPath"]
            .iter()
            .any(|key| payload.get(key).is_some_and(|s| s != path))
    {
        return None;
    }
    let relative = Path::new(session).join(".system_generated/logs");
    let logs = brain.join(&relative);
    if path != logs.join(COMPACT).to_str()? && path != logs.join(FULL).to_str()? {
        return None;
    }
    let root_dir = brain
        .strip_prefix(&scope.home)
        .map_or_else(|_| brain.to_owned(), |sub| home.join(sub));
    let logs = root_dir.join(relative);
    let mut transcript = logs.join(COMPACT);
    let file = match open_fixed(&transcript) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            transcript = logs.join(FULL);
            open_fixed(&transcript).ok()?
        }
        Err(_) => return None,
    };
    let (tail, _) = read_bounded(&transcript, file, TAIL_LIMIT, true)?;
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

fn valid_command(command: &str) -> bool {
    static CONTROL: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[[\p{Cc}\p{Cf}]&&[^\n\r\t]]").unwrap());
    command.len() <= COMMAND_LIMIT && !CONTROL.is_match(command)
}

fn command_line(value: &Value) -> Option<String> {
    let raw = value.as_str()?;
    // Compact logs encode strings individually. A quoted executable followed
    // by more arguments in a full log is already a raw command.
    let decoded = raw
        .starts_with('"')
        .then(|| serde_json::from_str::<String>(raw).ok())
        .flatten();
    let command = decoded.as_deref().unwrap_or(raw);
    (valid_command(command) && !command.trim().is_empty()).then(|| command.trim().to_owned())
}

fn async_wait(value: &Value) -> u64 {
    value
        .as_u64()
        .or_else(|| {
            let s = value.as_str()?;
            (s.len() <= 5 && s.bytes().all(|b| b.is_ascii_digit()))
                .then(|| s.parse().ok())
                .flatten()
        })
        .filter(|ms| *ms <= 60_000)
        .unwrap_or(0)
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
    // The ordinal counts every tool, including daemons and unrelated calls.
    let mut calls = std::collections::VecDeque::new();
    let mut first = 0;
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
        if (row["type"] == "CHECKPOINT"
            || (row["source"] == "SYSTEM" && row["type"] == "SYSTEM_MESSAGE"))
            && index >= first
            && index - first < calls.len() as u64
        {
            calls.drain(..(index - first) as usize);
            first = index + 1;
        }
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
                if tools.len() > MAX_TASKS {
                    continue;
                }
                first = index + 1;
                calls.extend(tools.iter().map(|tool| {
                    let args = &tool["args"];
                    if tool["name"] != "run_command" {
                        return None;
                    }
                    let command = command_line(&args["CommandLine"])?;
                    if args["IsDaemon"] == true || args["IsDaemon"] == "true" {
                        daemons.insert(command);
                        None
                    } else {
                        Some((command, async_wait(&args["WaitMsBeforeAsync"])))
                    }
                }));
            }
            (Some("MODEL"), Some("GENERIC")) if index >= first => {
                let offset = index - first;
                first = index + 1;
                // A gap can only be resolved if there is a single remaining call.
                if calls.len() != 1 || offset > MAX_TASKS as u64 {
                    calls.drain(..calls.len().min(offset as usize));
                }
                let Some(Some((command, wait_ms))) = calls.pop_front() else {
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
                        wait_ms,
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

fn task_commands(command: &str) -> Option<HashSet<String>> {
    static ROUTER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(?:\S*/)?(?:(?:node|nodejs|bun|deno|npx)\s+(?:-\S+\s+)*(?:\S*/)?)?agent-router(?:\s|$)").unwrap()
    });
    static SHELL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?s)^(?:\S*/)?(?:sh|bash|zsh|dash|ksh)\s+-[a-z]*c\s+(.+)$").unwrap()
    });
    static NPM: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^(?:\S*/)?node\s+\S*/npm(?:-cli\.js)?\s+").unwrap());
    if !valid_command(command) {
        return None;
    }
    let wrapped = SHELL.captures(command);
    let body = wrapped
        .as_ref()
        .map_or(command, |parts| parts.get(1).unwrap().as_str())
        .trim();
    let actual = wrapped
        .and_then(|_| {
            let quote = body.chars().next().filter(|c| matches!(c, '"' | '\''))?;
            body.strip_prefix(quote)?
                .strip_suffix(quote)
                .filter(|s| !s.contains(quote))
        })
        .unwrap_or(body)
        .trim();
    if actual.is_empty()
        || antigravity_infrastructure(actual)
        || ROUTER.is_match(actual)
        || identify_process(actual).is_some()
    {
        return None;
    }
    let mut forms = HashSet::new();
    for form in [command, body, actual] {
        let normalized = NPM.replace(form, "npm ");
        if let Some(slash) = normalized
            .split_whitespace()
            .next()
            .filter(|word| word.starts_with('/'))
            .and_then(|word| word.rfind('/'))
        {
            forms.insert(normalized[slash + 1..].to_owned());
        }
        forms.insert(normalized.into_owned());
    }
    Some(forms)
}

pub(super) fn terminal_agents(rows: &Rows, root: u32, scope: &TerminalBrain) -> Vec<Value> {
    detect(
        rows,
        root,
        || bounded_tasks(scope, root),
        |pid, parent| {
            native::child_start_ms(pid, parent)
                .filter(|ms| *ms >= scope.created_at.saturating_sub(1000))
        },
    )
}

fn detect(
    rows: &Rows,
    root: u32,
    load: impl FnOnce() -> Option<Vec<Task>>,
    child_start: impl Fn(u32, u32) -> Option<u64>,
) -> Vec<Value> {
    let scan = scan_agents(rows, root);
    if !scan.nested.is_empty() {
        return super::roster_hints(scan.nested);
    }
    let Some((parent, children)) = scan.agy else {
        return Vec::new();
    };
    if children.len() > MAX_TASKS {
        return Vec::new();
    }
    let candidates: Vec<_> = children
        .into_iter()
        .filter(|pid| *pid > 1)
        .filter_map(|pid| Some((pid, task_commands(&rows.get(&pid)?.command)?)))
        .collect();
    if candidates.is_empty() {
        return Vec::new();
    }
    let Some(tasks) = load().filter(|tasks| !tasks.is_empty()) else {
        return Vec::new();
    };
    let mut matches = BTreeMap::new();
    let mut counts = HashMap::new();
    for (pid, commands) in candidates {
        let Some(started) = child_start(pid, parent) else {
            continue;
        };
        for task in &tasks {
            if started >= task.started_at.saturating_sub(task.wait_ms + MAX_SKEW_MS)
                && started <= task.started_at + MAX_SKEW_MS
                && commands.contains(&task.command)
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
