use crate::history::owner::pid_missing;
use regex::Regex;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
#[cfg(unix)]
use std::io::{self, Read, Seek};
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::process::{Command, Stdio};
use std::sync::{Arc, LazyLock, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

#[cfg(any(target_os = "linux", target_os = "macos"))]
mod antigravity_tasks;

#[cfg(target_os = "macos")]
#[path = "process/macos.rs"]
mod native;
#[cfg(target_os = "linux")]
#[path = "process/linux.rs"]
mod native;
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub use native::{cwd, process_name};

#[cfg(unix)]
pub(crate) fn start_stamp(pid: u32) -> Option<u64> {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    return native::start(pid, None);
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    None
}

#[cfg(unix)]
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Probe {
    Alive,
    DeadOrReused,
    Unknown,
}

#[cfg(unix)]
pub(crate) fn probe_leader(pid: u32, expected: u64) -> Probe {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    return classify_probe(native::probe(pid), expected);
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (pid, expected);
        Probe::Unknown
    }
}

#[cfg(unix)]
fn classify_probe(result: io::Result<Option<u64>>, expected: u64) -> Probe {
    match result {
        Ok(Some(stamp)) if stamp == expected => Probe::Alive,
        Ok(_) => Probe::DeadOrReused,
        Err(e)
            if e.raw_os_error() == Some(libc::ESRCH)
                || cfg!(target_os = "linux") && e.raw_os_error() == Some(libc::ENOENT) =>
        {
            Probe::DeadOrReused
        }
        Err(_) => Probe::Unknown,
    }
}

#[cfg(all(test, unix))]
#[test]
fn transient_probe_errors_are_not_death_proofs() {
    for errno in [
        libc::EMFILE,
        libc::ENFILE,
        libc::EAGAIN,
        libc::ENOMEM,
        libc::EIO,
    ] {
        assert_eq!(
            classify_probe(Err(io::Error::from_raw_os_error(errno)), 1),
            Probe::Unknown
        );
    }
    assert_eq!(
        classify_probe(Err(io::Error::from_raw_os_error(libc::ESRCH)), 1),
        Probe::DeadOrReused
    );
    assert_eq!(classify_probe(Ok(Some(2)), 1), Probe::DeadOrReused);
    assert_eq!(classify_probe(Ok(Some(1)), 1), Probe::Alive);
}

pub const AGENTS: [&str; 3] = ["claude", "codex", "antigravity"];

pub struct Process {
    pub ppid: u32,
    pub command: String,
}

type Rows = HashMap<u32, Process>;
type Flights = HashMap<(u32, Option<u32>, Option<TerminalBrain>), Weak<OnceLock<Value>>>;

// Only coalesce Brain results for the same idle hook observation. Process rows
// themselves remain shared across terminals and contain no transcript data.
#[derive(Clone, Eq, Hash, PartialEq)]
pub struct TerminalBrain {
    home: PathBuf,
    brain_root: PathBuf,
    terminal_id: String,
    created_at: u64,
    hook_seq: Option<u64>,
}

impl TerminalBrain {
    pub fn capture(home: &Path, session: &super::Session) -> Option<Self> {
        Self::from_options(home, &session.id, session.created_at, &session.options)
    }

    fn from_options(
        home: &Path,
        id: &str,
        created_at: u64,
        options: &std::collections::BTreeMap<String, String>,
    ) -> Option<Self> {
        if !cfg!(any(target_os = "linux", target_os = "macos"))
            || options.get("@moshi_agent")? != "antigravity"
            || options.get("@moshi_state")? != "idle"
            || !crate::protocol::named_id(id, false)
        {
            return None;
        }
        // Only daemon-owned configuration selects a root. Never trust hook payloads for this.
        let env = |key| {
            std::env::var_os(key)
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
        };
        let brain_root = env("ANTIGRAVITY_HOME")
            .unwrap_or_else(|| {
                env("GEMINI_CLI_HOME")
                    .or_else(|| env("GEMINI_CONFIG_DIR"))
                    .unwrap_or_else(|| home.join(".gemini"))
                    .join("antigravity-cli")
            })
            .join("brain");
        Some(Self {
            home: home.to_owned(),
            brain_root,
            terminal_id: id.to_owned(),
            created_at,
            hook_seq: options
                .get("@moshi_seq")
                .map(|v| v.parse())
                .transpose()
                .ok()?,
        })
    }
}

// Only observational processInfo calls may share a snapshot. Hook validation
// and guarded writes must continue to use a fresh table.
#[derive(Default)]
pub struct InfoCache {
    flights: Mutex<Flights>,
    #[cfg(unix)]
    adopted: Mutex<HashMap<u32, u64>>,
    snapshot: Mutex<Option<(Instant, Arc<Rows>)>>,
}

impl InfoCache {
    // Queue entries share a flight, including on Linux where reading cmdline
    // and cwd can otherwise race the same process exiting. Never wait for I/O
    // under this lock: it is also used by the control reader.
    pub fn flight(
        &self,
        pid: u32,
        group: Option<u32>,
        brain: Option<&TerminalBrain>,
    ) -> Arc<OnceLock<Value>> {
        let mut flights = self.flights.lock().unwrap();
        flights.retain(|_, flight| flight.strong_count() != 0);
        let entry = flights.entry((pid, group, brain.cloned())).or_default();
        if let Some(pending) = entry.upgrade() {
            return pending;
        }
        let pending = Arc::new(OnceLock::new());
        *entry = Arc::downgrade(&pending);
        pending
    }

    #[cfg(unix)]
    pub(crate) fn adopted(&self, pid: u32, stamp: Option<u64>) {
        let mut snapshot = self.snapshot.lock().unwrap();
        let mut roots = self.adopted.lock().unwrap();
        if let Some(stamp) = stamp {
            roots.insert(pid, stamp);
        } else {
            roots.remove(&pid);
        }
        *snapshot = None;
    }

    pub(crate) fn rows(&self) -> Arc<Rows> {
        // Worker-only lock. Expiry starts at completion, so even a slow scan
        // is shared by the entire waiting batch.
        let mut snapshot = self.snapshot.lock().unwrap();
        if let Some((at, rows)) = &*snapshot
            && at.elapsed() < Duration::from_millis(500)
        {
            return Arc::clone(rows);
        }
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        let rows = Arc::new(native::snapshot(&self.adopted.lock().unwrap()));
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        let rows = Arc::new(table());
        *snapshot = Some((Instant::now(), Arc::clone(&rows)));
        rows
    }

    pub fn read(&self, pid: u32, group: Option<u32>, brain: Option<&TerminalBrain>) -> Value {
        let rows = self.rows();
        // tcgetpgrp returns a process group ID. Read the executable live so
        // an exec or foreground switch is visible inside the snapshot TTL.
        let (foreground, name) = foreground_process(&rows, pid, group);
        let agent = is_agent_command(&name) || agent_in_tree(&rows, pid);
        let nested = match brain {
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            Some(brain) => antigravity_tasks::terminal_agents(&rows, pid, brain),
            _ => roster_hints(nested_agents(&rows, pid)),
        };
        let mut info = json!({"foreground":name, "foregroundPid":foreground, "pid":pid,
            "cwd":cwd(foreground.unwrap_or(pid)), "agentInTree":agent});
        if !nested.is_empty() {
            info["nestedAgents"] = json!(nested);
        }
        info
    }
}

fn foreground_process(rows: &Rows, pid: u32, group: Option<u32>) -> (Option<u32>, String) {
    let name = group.map(process_name).unwrap_or_default();
    #[cfg(unix)]
    if let Some(group) = group
        && name.is_empty()
    {
        // A pipeline can outlive its leader. Check live membership before
        // using a surviving process for the name and working directory.
        for &member in rows.keys() {
            if member != group && descendant(rows, member, pid)
                // SAFETY: getpgid takes only a process id.
                && unsafe { libc::getpgid(member as i32) } == group as i32
            {
                let member_name = process_name(member);
                if !member_name.is_empty() {
                    return (Some(member), member_name);
                }
            }
        }
    }
    #[cfg(windows)]
    let _ = (rows, pid);
    (group, name)
}

// Only read argument vectors for this daemon's subtree and verified adopted roots. Keep full arguments
// there so node/bun launchers and nested agents are still distinguishable.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn subtree(
    mut children: HashMap<u32, Vec<u32>>,
    adopted: &HashMap<u32, u64>,
    mut command: impl FnMut(u32) -> String,
) -> Rows {
    let mut rows = Rows::new();
    let mut stack = vec![std::process::id()];
    for (&pid, &stamp) in adopted {
        if start_stamp(pid) == Some(stamp) {
            rows.insert(
                pid,
                Process {
                    ppid: 1,
                    command: command(pid),
                },
            );
            stack.push(pid);
        }
    }
    while let Some(ppid) = stack.pop() {
        if let Some(pids) = children.remove(&ppid) {
            for pid in pids {
                rows.insert(
                    pid,
                    Process {
                        ppid,
                        command: command(pid),
                    },
                );
                stack.push(pid);
            }
        }
    }
    rows
}

#[cfg(unix)]
pub(crate) fn ps(args: &[&str]) -> io::Result<Vec<u8>> {
    // A file lets the child produce a full process table without blocking on a pipe.
    let mut stdout = tempfile::tempfile()?;
    let spawn = |program: &str| {
        crate::cloexec_guard::spawn(
            Command::new(program)
                .args(args)
                .env("LC_ALL", "C")
                .stdin(Stdio::null())
                .stdout(stdout.try_clone()?)
                .stderr(Stdio::null()),
        )
    };
    let mut child = match spawn("ps") {
        Err(error) if error.kind() == io::ErrorKind::NotFound => spawn("/bin/ps")?,
        result => result?,
    };
    let deadline = Instant::now() + Duration::from_secs(2);
    let failure = loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => {
                stdout.rewind()?;
                let mut bytes = Vec::new();
                stdout.read_to_end(&mut bytes)?;
                return Ok(bytes);
            }
            Ok(Some(status)) => return Err(io::Error::other(format!("ps exited with {status}"))),
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(5));
            }
            Ok(None) => break io::Error::new(io::ErrorKind::TimedOut, "ps timed out"),
            Err(error) => break error,
        }
    };
    let _ = child.kill();
    // A child stuck in uninterruptible kernel sleep may take longer to reap.
    if !matches!(child.try_wait(), Ok(Some(_))) {
        std::thread::Builder::new()
            .name("ps-reaper".into())
            .spawn(move || {
                let _ = child.wait();
            })?;
    }
    Err(failure)
}

#[cfg(unix)]
pub fn table() -> HashMap<u32, Process> {
    let Ok(output) = ps(&["-A", "-ww", "-o", "pid=,ppid=,stat=,command="]) else {
        return HashMap::new();
    };
    String::from_utf8_lossy(&output)
        .lines()
        .filter_map(|mut line| {
            let mut field = || {
                line = line.trim_start();
                let (result, remaining) =
                    line.split_at(line.find(char::is_whitespace).unwrap_or(line.len()));
                line = remaining;
                result
            };
            let pid = field().parse().ok()?;
            let ppid = field().parse().ok()?;
            if field().starts_with('Z') {
                return None;
            }
            Some((
                pid,
                Process {
                    ppid,
                    command: line.trim_start().to_owned(),
                },
            ))
        })
        .collect()
}

#[cfg(windows)]
pub fn table() -> HashMap<u32, Process> {
    use crate::endpoint::windows::handle;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
        TH32CS_SNAPPROCESS,
    };

    let mut rows = HashMap::new();
    let Ok(snapshot) = handle(unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else {
        return rows;
    };
    let mut entry = PROCESSENTRY32W {
        dwSize: size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    let raw = snapshot.as_raw_handle();
    let mut available = unsafe { Process32FirstW(raw, &mut entry) };
    while available != 0 {
        let end = entry
            .szExeFile
            .iter()
            .position(|unit| *unit == 0)
            .unwrap_or(entry.szExeFile.len());
        let command = String::from_utf16_lossy(&entry.szExeFile[..end]);
        rows.insert(
            entry.th32ProcessID,
            Process {
                ppid: entry.th32ParentProcessID,
                command,
            },
        );
        available = unsafe { Process32NextW(raw, &mut entry) };
    }
    rows
}

#[cfg(windows)]
pub fn process_name(pid: u32) -> String {
    table()
        .remove(&pid)
        .map_or_else(String::new, |row| normalise(&row.command))
}

pub fn alive(pid: u32) -> bool {
    if pid_missing(pid) {
        return false;
    }
    #[cfg(target_os = "linux")]
    if let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        return !stat
            .rsplit_once(") ")
            .is_some_and(|(_, tail)| tail.starts_with("Z "));
    }
    true
}

#[cfg(all(unix, not(any(target_os = "linux", target_os = "macos"))))]
pub fn process_name(pid: u32) -> String {
    ps(&["-o", "comm=", "-p", &pid.to_string()]).map_or_else(
        |_| String::new(),
        |out| normalise(&String::from_utf8_lossy(&out)),
    )
}

pub fn normalise(command: &str) -> String {
    let name = base(command.trim());
    name.strip_prefix('-').unwrap_or(name).to_owned()
}

#[cfg(windows)]
pub fn cwd(_: u32) -> Option<String> {
    // Toolhelp exposes the executable and parent PID, but no working directory.
    None
}

#[cfg(all(unix, not(any(target_os = "linux", target_os = "macos"))))]
pub fn cwd(pid: u32) -> Option<String> {
    let output = crate::cloexec_guard::spawn(
        Command::new("/usr/sbin/lsof")
            .args(["-a", "-p", &pid.to_string(), "-d", "cwd", "-Fn"])
            .stdout(Stdio::piped()),
    )
    .ok()?
    .wait_with_output()
    .ok()?;
    if !output.status.success() {
        return None;
    }
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .find_map(|line| line.strip_prefix('n').map(str::to_owned))
}

pub fn is_shell(name: &str) -> bool {
    #[cfg(windows)]
    if matches!(name, "cmd" | "powershell" | "pwsh") {
        return true;
    }
    matches!(
        name,
        "bash" | "zsh" | "sh" | "fish" | "dash" | "ksh" | "tcsh" | "-bash" | "-zsh" | "-sh"
    )
}

fn base(word: &str) -> &str {
    #[cfg(unix)]
    return word.rsplit('/').next().unwrap_or("");
    #[cfg(windows)]
    {
        let name = word.rsplit(['/', '\\']).next().unwrap_or("");
        name.strip_suffix(".exe").unwrap_or(name)
    }
}

fn version(name: &str) -> bool {
    let core = name.split(['-', '+']).next().unwrap_or("");
    core.split('.').count() == 3
        && core
            .split('.')
            .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
}

pub fn is_agent_command(name: &str) -> bool {
    name.contains("claude")
        || name.contains("Claude")
        || name.contains("codex")
        || name.contains("Codex")
        || version(name)
}

pub fn runs_agent(command: &str, agent: &str) -> bool {
    let mut words = command.split_whitespace();
    let first = words.next().unwrap_or("");
    let script = match base(first) {
        "node" | "nodejs" | "bun" | "deno" | "npm" | "npx" | "sh" | "bash" | "zsh" | "dash"
        | "ksh" | "fish" => words.next(),
        _ => None,
    };
    std::iter::once(first).chain(script).any(|word| {
        let name = base(word);
        match agent {
            "claude" => {
                name == "claude"
                    || word.ends_with("@anthropic-ai/claude-code/cli.js")
                    || word
                        .rsplit_once('/')
                        .is_some_and(|(dir, _)| dir.ends_with("claude/versions") && version(name))
            }
            "codex" => matches!(name, "codex" | "codex.js"),
            "antigravity" => matches!(name, "agy" | "antigravity"),
            _ => false,
        }
    })
}

// Only the first subcommand can name a server. Later words may be an exec prompt.
fn shared_codex_server<'a>(mut args: impl Iterator<Item = &'a str> + Clone) -> bool {
    if args.clone().any(|word| word == "--stdio") {
        return false;
    }
    while let Some(word) = args.next() {
        match word {
            "-c" | "--config" | "-p" | "--profile" | "-C" | "--cd" | "-m" | "--model" | "-s"
            | "--sandbox" | "-a" | "--ask-for-approval" | "--enable" | "--disable" => {
                args.next();
            }
            flag if flag.starts_with('-') => continue,
            subcommand => return subcommand == "app-server",
        }
    }
    false
}

// Hook ownership also recognizes shell scripts and npm launchers. A router
// is a process-tree hint only, never the owner of a hook.
fn hook_process(command: &str) -> Option<AgentProcess> {
    if let Some(identity) = identify_process(command)
        && identity.hint.is_none()
        && AGENTS.contains(&identity.agent)
    {
        return Some(identity);
    }
    let agent = AGENTS.into_iter().find(|agent| runs_agent(command, agent));
    // A shell wrapper can pass the hook event before the server subcommand.
    // Only inspect script arguments, never a shell -c body or an exec prompt.
    let mut words = command.split_whitespace();
    let mut served = false;
    if matches!(agent, None | Some("codex"))
        && words.next().is_some_and(|word| is_shell(base(word)))
        && words.next().is_some_and(|word| !word.starts_with('-'))
    {
        if words
            .clone()
            .next()
            .is_some_and(crate::agent::hook::known_event)
        {
            words.next();
        }
        served = shared_codex_server(words);
    }
    Some(AgentProcess {
        agent: if served { "codex" } else { agent? },
        wrapper: false,
        package_runner: false,
        served,
        hint: None,
    })
}

#[derive(Default)]
pub struct Walk {
    pub inside: bool,
    pub served: bool,
    pub agent: Option<u32>,
    pub nested: bool,
}

pub fn walk(rows: &HashMap<u32, Process>, mut pid: u32, root: Option<u32>, agent: &str) -> Walk {
    let mut below = None;
    let mut nearest = None;
    let mut previous = None;
    let mut nested = false;
    for _ in 0..30 {
        if Some(pid) == root || pid <= 1 {
            break;
        }
        let Some(row) = rows.get(&pid) else {
            return Walk::default();
        };
        let identity = hook_process(&row.command);
        if let Some(found) = &identity {
            if found.served {
                return Walk {
                    served: true,
                    ..Walk::default()
                };
            }
            nested |= found.agent != agent
                || (nearest.is_some() && (previous != Some(found.agent) || !found.wrapper));
            if found.agent == agent && nearest.is_none() {
                nearest = Some(pid);
            }
        }
        let package_shell = identity.is_none()
            && is_shell(base(row.command.split_whitespace().next().unwrap_or("")))
            && rows.get(&row.ppid).is_some_and(|parent| {
                matches!(
                    base(parent.command.split_whitespace().next().unwrap_or("")),
                    "npm" | "npx"
                )
            });
        if !package_shell {
            previous = identity.map(|found| found.agent);
        }
        below = Some(pid);
        pid = row.ppid;
    }
    if Some(pid) != root {
        return Walk::default();
    }
    let root_agent = rows.get(&pid).and_then(|row| hook_process(&row.command));
    if let Some(found) = root_agent {
        if found.served {
            return Walk {
                served: true,
                ..Walk::default()
            };
        }
        nested |= found.agent != agent || (nearest.is_some() && !found.wrapper);
        if found.agent == agent && nearest.is_none() {
            nearest = Some(pid);
        }
    }
    Walk {
        inside: true,
        served: false,
        agent: nearest.or(below),
        nested,
    }
}

pub fn descendant(rows: &HashMap<u32, Process>, mut pid: u32, root: u32) -> bool {
    let mut seen = HashSet::new();
    while pid > 1 && seen.insert(pid) {
        if pid == root {
            return true;
        }
        let Some(row) = rows.get(&pid) else { break };
        pid = row.ppid;
    }
    false
}

pub fn agent_in_tree(rows: &HashMap<u32, Process>, root: u32) -> bool {
    rows.iter().any(|(&pid, row)| {
        descendant(rows, pid, root)
            && (runs_agent(&row.command, "codex")
                || runs_agent(&row.command, "claude")
                || is_agent_command(base(row.command.split_whitespace().next().unwrap_or(""))))
    })
}

struct AgentProcess {
    agent: &'static str,
    wrapper: bool,
    package_runner: bool,
    served: bool,
    hint: Option<&'static str>,
}

fn named_process(word: &str) -> Option<&'static str> {
    let name = base(word);
    match name {
        "agy" | "antigravity" => Some("antigravity"),
        "claude" => Some("claude"),
        "codex" | "codex.js" => Some("codex"),
        "gemini" => Some("gemini"),
        "opencode" => Some("opencode"),
        "goose" => Some("goose"),
        "aider" => Some("aider"),
        "pi" => Some("pi"),
        "kimi" => Some("kimi"),
        "qwen" => Some("qwen"),
        _ => [
            ("@anthropic-ai/claude-code", "claude"),
            ("@openai/codex", "codex"),
            ("antigravity-cli", "antigravity"),
            ("@google/gemini-cli", "gemini"),
            ("opencode-ai", "opencode"),
            ("@mariozechner/pi-coding-agent", "pi"),
            ("@qwen-code/qwen-code", "qwen"),
            ("kimi-cli", "kimi"),
        ]
        .into_iter()
        .find(|(package, _)| {
            word.match_indices(package).any(|(index, value)| {
                (index == 0 || word.as_bytes()[index - 1] == b'/')
                    && matches!(word.as_bytes().get(index + value.len()), None | Some(b'/'))
            })
        })
        .map(|(_, agent)| agent)
        .or_else(|| runs_agent(word, "claude").then_some("claude")),
    }
}

fn router_target(args: &[&str]) -> Option<(&'static str, &'static str)> {
    let ["run", args @ ..] = args else {
        return None;
    };
    let mut args = args.iter().copied();
    while let Some(word) = args.next() {
        match word {
            "--session" | "--cwd" | "-C" | "--config" | "--model" | "--profile" => {
                args.next()?;
            }
            flag if flag.starts_with('-') => continue,
            "codex" => return Some(("codex", "agent-router run codex")),
            "claude" => return Some(("claude", "agent-router run claude")),
            _ => return None,
        }
    }
    None
}

fn identify_process(command: &str) -> Option<AgentProcess> {
    static WORDS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#""([^"]*)"|'([^']*)'|(\S+)"#).unwrap());
    let words: Vec<_> = WORDS
        .captures_iter(command)
        .filter_map(|record| {
            record
                .get(1)
                .or_else(|| record.get(2))
                .or_else(|| record.get(3))
                .map(|word| word.as_str())
        })
        .collect();
    let program = base(*words.first()?);
    let package_runner = matches!(program, "npm" | "npx");
    let identity = |index: usize, wrapper| {
        if base(words[index]) == "agent-router" {
            let (agent, hint) = router_target(&words[index + 1..])?;
            return Some(AgentProcess {
                agent,
                wrapper: true,
                package_runner,
                served: false,
                hint: Some(hint),
            });
        }
        let agent = named_process(words[index])?;
        Some(AgentProcess {
            agent,
            wrapper,
            package_runner,
            served: agent == "codex" && shared_codex_server(words[index + 1..].iter().copied()),
            hint: None,
        })
    };
    if program == "agent-router" || named_process(words[0]).is_some() {
        return identity(0, false);
    }
    if is_shell(program) && words.get(1).and_then(|word| named_process(word)) == Some("antigravity")
    {
        return identity(1, true);
    }
    if !matches!(program, "node" | "nodejs" | "bun" | "deno" | "npm" | "npx") {
        return None;
    }
    let mut args = words.iter().enumerate().skip(1);
    while let Some((index, word)) = args.next() {
        if matches!(*word, "-e" | "--eval" | "--print") || *word == "-p" && !package_runner {
            return None;
        }
        if matches!(
            *word,
            "-r" | "--require" | "--loader" | "--import" | "--package" | "-p"
        ) {
            args.next();
            continue;
        }
        if word.starts_with('-')
            || matches!(
                (program, *word),
                ("npm", "exec") | ("bun", "x" | "run") | ("deno", "run")
            )
        {
            continue;
        }
        return identity(index, true);
    }
    None
}

#[derive(Clone, Copy)]
struct Ancestor {
    pid: u32,
    chain: u32,
    agent: &'static str,
    wrapper: bool,
    package_runner: bool,
    nested: bool,
}

pub fn nested_agents(rows: &HashMap<u32, Process>, root: u32) -> Vec<serde_json::Value> {
    scan_agents(rows, root).nested
}

// argv may contain prompts or tokens even before the parent stops and Brain
// probing is enabled. Only fixed launcher hints may leave the daemon.
fn roster_hints(mut nested: Vec<Value>) -> Vec<Value> {
    for item in &mut nested {
        if !matches!(
            item["command"].as_str(),
            Some("codex app-server --stdio" | "agent-router run codex" | "agent-router run claude")
        ) {
            item["command"] = item["agent"].clone();
        }
    }
    nested
}

struct AgentScan {
    nested: Vec<Value>,
    // Only direct children of a single top-level Antigravity launch are eligible for Brain matching.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    agy: Option<(u32, Vec<u32>)>,
}

fn antigravity_infrastructure(command: &str) -> bool {
    static MCP: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(?:\S*/)?(?:(?:node|nodejs|bun|deno|npx)\s+(?:-\S+\s+)*(?:\S*/)?)?(?:[\w.-]*mcp-stdio(?:\.js)?|daemon-entry\.js|gemini-api-docs)(?:\s|$)").unwrap()
    });
    MCP.is_match(command)
}

fn scan_agents(rows: &Rows, root: u32) -> AgentScan {
    let mut children = HashMap::<u32, Vec<u32>>::new();
    for (&pid, row) in rows {
        children.entry(row.ppid).or_default().push(pid);
    }
    let mut stack = vec![(root, None::<Ancestor>)];
    let mut seen = HashSet::new();
    let mut nested = std::collections::BTreeMap::new();
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    let mut agy = HashSet::new();
    while let Some((pid, mut ancestor)) = stack.pop() {
        if !seen.insert(pid) {
            continue;
        }
        if let Some(row) = rows.get(&pid) {
            if ancestor.is_some_and(|a| a.agent == "antigravity")
                && antigravity_infrastructure(&row.command)
            {
                continue;
            }
            if let Some(found) = identify_process(&row.command) {
                let wrapper =
                    ancestor.filter(|a| a.chain == row.ppid && a.wrapper && a.agent == found.agent);
                if let Some(wrapper) = wrapper {
                    nested.remove(&wrapper.pid);
                }
                // A shared server also disqualifies the launcher we tentatively displayed.
                if found.served {
                    continue;
                }
                let is_nested = wrapper.map_or(ancestor.is_some(), |anchor| anchor.nested);
                #[cfg(any(target_os = "linux", target_os = "macos"))]
                if found.agent == "antigravity" && !is_nested {
                    if let Some(wrapper) = wrapper {
                        agy.remove(&wrapper.pid);
                    }
                    agy.insert(pid);
                }
                if is_nested {
                    let command = found.hint.map(str::to_owned).unwrap_or_else(|| {
                        row.command
                            .split_whitespace()
                            .collect::<Vec<_>>()
                            .join(" ")
                            .chars()
                            .take(80)
                            .collect()
                    });
                    nested.insert(
                        pid,
                        serde_json::json!({"pid":pid, "agent":found.agent, "command":command}),
                    );
                }
                ancestor = Some(Ancestor {
                    pid,
                    chain: pid,
                    agent: found.agent,
                    wrapper: found.wrapper,
                    package_runner: found.package_runner,
                    nested: is_nested,
                });
            } else if let Some(anchor) = &mut ancestor
                && anchor.package_runner
                && anchor.chain == row.ppid
                && is_shell(base(row.command.split_whitespace().next().unwrap_or("")))
            {
                anchor.chain = pid;
            }
        }
        if let Some(pids) = children.get(&pid) {
            stack.extend(pids.iter().map(|pid| (*pid, ancestor)));
        }
    }
    AgentScan {
        nested: nested.into_values().collect(),
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        agy: (agy.len() == 1).then(|| {
            let pid = agy.into_iter().next().unwrap();
            (pid, children.remove(&pid).unwrap_or_default())
        }),
    }
}

pub fn valid_cwd(cwd: Option<&str>, home: &Path) -> std::path::PathBuf {
    cwd.map(Path::new)
        .filter(|path| path.is_dir())
        .or_else(|| home.is_dir().then_some(home))
        .unwrap_or_else(|| Path::new("/"))
        .to_owned()
}

#[cfg(test)]
mod agent_tests {
    use super::*;

    const ROUTER: &str = "node /opt/homebrew/bin/agent-router run codex --session 11111111-1111-4111-8111-111111111111";

    fn chain(commands: &[&str]) -> Rows {
        commands
            .iter()
            .enumerate()
            .map(|(offset, command)| {
                let pid = 100 + offset as u32;
                (
                    pid,
                    Process {
                        ppid: pid - 1,
                        command: command.to_string(),
                    },
                )
            })
            .collect()
    }

    #[test]
    fn package_runner_shell_belongs_to_one_launch() {
        for (package, command, agent) in [
            ("npx -y antigravity-cli", "agy", "antigravity"),
            ("npm exec -- codex", "codex", "codex"),
        ] {
            let rows = chain(&["zsh", package, "sh -c tool", command, "sh -c hook"]);
            let hook = walk(&rows, 104, Some(100), agent);
            assert!(hook.inside && !hook.nested);
            assert_eq!(hook.agent, Some(103));
            assert!(nested_agents(&rows, 100).is_empty());
        }
    }

    #[test]
    fn dedicated_stdio_hooks_belong_to_the_nested_codex() {
        for command in [
            "codex app-server --stdio",
            "codex -c model=x app-server --stdio",
        ] {
            let rows = chain(&["zsh", "agy", ROUTER, command, "sh -c hook"]);
            let hook = walk(&rows, 104, Some(100), "codex");
            assert!(hook.inside && !hook.served && hook.nested);
            assert_eq!(hook.agent, Some(103));
            let root = walk(&rows, 104, Some(103), "codex");
            assert!(root.inside && !root.served && !root.nested);
            assert_eq!(root.agent, Some(103));
            assert_eq!(
                nested_agents(&rows, 100),
                [json!({"pid":103, "agent":"codex", "command":command})]
            );
        }
    }

    #[test]
    fn shell_server_hooks_follow_bindings_except_for_exec_and_dedicated_stdio() {
        for command in [
            "sh /tmp/codex SessionStart app-server",
            "/bin/sh /tmp/codex UserPromptSubmit app-server",
            "bash /tmp/codex Stop app-server",
            "sh /tmp/codex -c model=x app-server --listen stdio://",
            "sh /tmp/server-wrapper.sh app-server",
            "sh /tmp/daemon-server.sh Stop app-server",
        ] {
            let rows = chain(&["zsh", command, "sh -c hook"]);
            for root in [100, 101, 999] {
                let hook = walk(&rows, 102, Some(root), "codex");
                assert!(hook.served && !hook.inside, "{command}");
            }
        }
        for command in [
            "codex exec review app-server",
            "sh /tmp/codex Stop app-server --stdio",
            "sh /tmp/codex exec app-server",
            "sh /tmp/codex -c model=x exec review app-server",
            "sh /tmp/server.sh exec review app-server",
            "sh -c echo app-server",
            "echo app-server",
        ] {
            let rows = chain(&["zsh", command, "sh -c hook"]);
            let hook = walk(&rows, 102, Some(100), "codex");
            assert!(hook.inside && !hook.served, "{command}");
        }
    }

    #[test]
    fn shared_servers_exclude_their_wrappers_and_descendants() {
        for command in [
            "codex app-server",
            "codex -c model=x app-server",
            "codex app-server --listen ws://localhost:8000",
            "node /opt/@openai/codex/bin/codex.js app-server",
            "codex app-server --stdio-extra",
        ] {
            let rows = chain(&["zsh", "agy", ROUTER, command, "claude"]);
            for root in [100, 103] {
                let hook = walk(&rows, 104, Some(root), "codex");
                assert!(!hook.inside && hook.served, "{command}");
            }
            assert!(nested_agents(&rows, 100).is_empty(), "{command}");
            assert!(nested_agents(&chain(&["agy", command, "claude"]), 100).is_empty());
        }
        assert!(identify_process("codex exec app-server").is_some_and(|p| !p.served));
        let rows = chain(&[
            "zsh",
            "node /pkg/antigravity-cli/dist/index.js",
            "codex exec app-server",
            "sh -c hook",
        ]);
        let hook = walk(&rows, 103, Some(100), "codex");
        assert!(hook.inside && hook.nested && !hook.served);
        assert_eq!(hook.agent, Some(102));
    }

    #[test]
    fn router_targets_are_recognized_without_exposing_flags_or_prompts() {
        for (router, agent) in [
            (ROUTER, "codex"),
            ("agent-router run claude --session abc", "claude"),
            ("bun /opt/agent-router run --quiet claude", "claude"),
            (
                "deno run /opt/agent-router run --session abc claude",
                "claude",
            ),
            ("npx -y agent-router run --model=x codex", "codex"),
            (
                "node --require /tools/init /bin/agent-router run -C /cwd --profile dev codex",
                "codex",
            ),
        ] {
            let found = identify_process(router).unwrap();
            assert!(found.wrapper && !found.served);
            let expected = format!("agent-router run {agent}");
            assert_eq!(found.hint, Some(expected.as_str()));
            assert_eq!(
                nested_agents(&chain(&["zsh", "agy", router]), 100),
                [json!({"pid":102, "agent":agent, "command":expected})]
            );
            assert_eq!(
                nested_agents(&chain(&["agy", router, agent]), 100),
                [json!({"pid":102, "agent":agent, "command":agent})]
            );
            assert!(nested_agents(&chain(&["zsh", router, agent]), 100).is_empty());
        }
        for unrelated in [
            "node tool.js agent-router run codex",
            "agent-router list codex",
            "agent-router run other claude",
            "agent-router run --session codex",
            "node -e 'agent-router run codex'",
        ] {
            assert!(identify_process(unrelated).is_none(), "{unrelated}");
        }
    }

    #[test]
    fn antigravity_mcp_helpers_do_not_report_nested_agents() {
        for helper in [
            "node /tools/mcp-stdio",
            "moshi-mcp-stdio",
            "node /tools/daemon-entry.js",
            "npx -y gemini-api-docs",
        ] {
            assert!(
                nested_agents(&chain(&["agy", helper, "codex"]), 100).is_empty(),
                "{helper}"
            );
        }
        assert_eq!(
            nested_agents(
                &chain(&["agy", "sh -c tool", "codex app-server --stdio"]),
                100
            )
            .len(),
            1
        );
        let long = format!("claude   {}", "字".repeat(100));
        let nested = nested_agents(&chain(&["agy", &long]), 100);
        assert_eq!(nested[0]["command"], format!("claude {}", "字".repeat(73)));
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    #[test]
    fn a_zombie_is_not_a_live_agent() {
        #[cfg(unix)]
        use std::time::{Duration, Instant};
        let mut child = std::process::Command::new("/bin/sh")
            .args(["-c", "exit 0"])
            .spawn()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        let pid = child.id();
        while super::alive(pid) {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(!super::pid_missing(pid));
        assert!(!super::table().contains_key(&pid));
        child.wait().unwrap();
    }
}

#[cfg(all(test, any(target_os = "macos", target_os = "linux")))]
mod info_tests {
    use super::*;
    use std::os::unix::process::CommandExt;

    #[test]
    fn native_snapshot_preserves_argv_and_foreground_cwd() {
        let dir = tempfile::tempdir().unwrap();
        let mut child = Command::new("/bin/bash")
            .arg0("codex")
            .args(["--noprofile", "--norc", "-c", "read -r line"])
            .current_dir(dir.path())
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        let pid = child.id();
        let info = InfoCache::default().read(pid, Some(pid), None);
        drop(child.stdin.take());
        child.wait().unwrap();
        assert_eq!(info["foregroundPid"], pid);
        assert_eq!(
            info["cwd"],
            dir.path().canonicalize().unwrap().to_str().unwrap()
        );
        assert_eq!(info["agentInTree"], true, "{info}");
        #[cfg(target_os = "macos")]
        assert_eq!(info["foreground"], "bash");
        #[cfg(target_os = "linux")]
        assert_eq!(info["foreground"], "codex");
    }

    #[test]
    fn concurrent_queries_share_one_snapshot_but_not_stale_foregrounds() {
        let cache = InfoCache::default();
        let barrier = std::sync::Barrier::new(18);
        let results = std::thread::scope(|scope| {
            let callers: Vec<_> = (0..18)
                .map(|_| {
                    scope.spawn(|| {
                        barrier.wait();
                        cache.rows()
                    })
                })
                .collect();
            callers
                .into_iter()
                .map(|t| t.join().unwrap())
                .collect::<Vec<_>>()
        });
        assert!(results.iter().all(|rows| Arc::ptr_eq(rows, &results[0])));
        cache.snapshot.lock().unwrap().as_mut().unwrap().0 -= Duration::from_secs(1);
        assert!(!Arc::ptr_eq(&results[0], &cache.rows()));
        let running = cache.flight(1, Some(2), None);
        assert!(Arc::ptr_eq(&running, &cache.flight(1, Some(2), None)));
        assert!(!Arc::ptr_eq(&running, &cache.flight(1, Some(3), None)));
        assert!(!Arc::ptr_eq(&running, &cache.flight(4, Some(2), None)));
        let mut brain = TerminalBrain {
            home: "/home/test".into(),
            brain_root: "/home/test/.gemini/antigravity-cli/brain".into(),
            terminal_id: "term".into(),
            created_at: 10,
            hook_seq: Some(1),
        };
        let idle = cache.flight(1, Some(2), Some(&brain));
        assert!(!Arc::ptr_eq(&running, &idle));
        assert!(Arc::ptr_eq(&idle, &cache.flight(1, Some(2), Some(&brain))));
        brain.hook_seq = Some(2);
        assert!(!Arc::ptr_eq(&idle, &cache.flight(1, Some(2), Some(&brain))));
        running.set(Value::Null).unwrap();
        drop(running);
        assert!(cache.flight(1, Some(2), None).get().is_none());
    }
}
