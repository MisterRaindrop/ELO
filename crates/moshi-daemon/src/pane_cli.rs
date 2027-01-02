use crate::agent::{hook, resume};
use crate::endpoint::{control::Control, files::atomic};
use crate::protocol::{named_id, now_ms};
use crate::session::process;
use regex::Regex;
use serde_json::{Value, json};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::{Duration, Instant};

const PAYLOAD_MAX_UNITS: usize = 4 * 1024 * 1024;

/// An event that runs out of time is lost: the Agent looks busy after it stopped, or cannot be
/// resumed. On a busy machine 1.5 s was too short. Claude Code and Antigravity end a hook after 5 s,
/// so stay below that, together with the lookup that comes before a `--bound` event.
/// Keep in step with `timeLimitMs` in src/daemon/moshi-pane.ts.
fn time_limit(args: &[String]) -> Duration {
    Duration::from_millis(match args.first().map(String::as_str) {
        Some("hook") if args.iter().any(|arg| arg == "--bound") => 3000,
        Some("hook") => 4000,
        // The hook script asks one daemon after another. One that hangs must leave time for the rest.
        _ => 1500,
    })
}

pub fn run(args: &[String]) -> u8 {
    let deadline = Instant::now() + time_limit(args);
    // stdin may never close, and a peer may keep a socket read alive one byte at
    // a time. Apply one wall-clock bound to the entire invocation.
    std::thread::spawn(move || {
        std::thread::sleep(deadline.saturating_duration_since(Instant::now()));
        std::process::exit(0);
    });
    let code = match run_inner(args, deadline) {
        Ok(code) => code,
        #[cfg(windows)]
        Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
            eprintln!("moshi-daemon pane: {error}");
            1
        }
        Err(_) => 0,
    };
    let _ = io::stdout().flush();
    code
}

fn run_inner(args: &[String], deadline: Instant) -> io::Result<u8> {
    let socket = std::env::var_os("MOSHI_DAEMON");
    let token = std::env::var_os("MOSHI_DAEMON_TOKEN_FILE");
    let Some((socket, token)) = socket.zip(token) else {
        return Ok(0);
    };
    let endpoint = PaneEndpoint {
        socket: Path::new(&socket),
        token: Path::new(&token),
        deadline,
    };
    match args {
        [command, mark, ..] if command == "find-bind" && hook::bind_mark(mark) => {
            // The caller records the queried registry name alongside this
            // result. Only direct hooks may rediscover another endpoint.
            let mut control = Control::connect(endpoint.socket, endpoint.token, deadline, None)?;
            let ids = control.request("findByOption", json!({"key":"@moshi_bind","value":mark}))?;
            let Some(id) = ids[0].as_str().filter(|id| named_id(id, true)) else {
                return Ok(0);
            };
            let Some(pid) = terminal_pid(&mut control, id) else {
                return Ok(0);
            };
            println!("{id} {pid}");
        }
        [command, agent, event, parent, rest @ ..]
            if command == "hook"
                && process::AGENTS.contains(&agent.as_str())
                && hook::known_event(event) =>
        {
            let mut bytes = Vec::new();
            io::stdin()
                .lock()
                .take(32 * 1024 * 1024 + 1)
                .read_to_end(&mut bytes)?;
            if bytes.len() > 32 * 1024 * 1024 {
                return Ok(0);
            }
            let raw = String::from_utf8_lossy(&bytes);
            let payload: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
            let bound = matches!(rest, [flag, ..] if flag == "--bound");
            let (id, supplied_root) = if bound {
                let [_, id, root] = rest else { return Ok(0) };
                let Ok(root) = root.parse::<u32>() else {
                    return Ok(0);
                };
                (id.clone(), Some(root))
            } else {
                let Some(id) = std::env::var("MOSHI_PANE").ok() else {
                    return Ok(0);
                };
                (id, None)
            };
            if !named_id(&id, true) {
                return Ok(0);
            }

            let mut origin = hook::payload_origin(agent, event, &payload);
            let mut agent_pid = None;
            let parent = parent.parse::<u32>().unwrap_or(0);
            let check_tree =
                !bound && std::env::var("MOSHI_HOOK_ANY_PROCESS").as_deref() != Ok("1");
            let rows = std::cell::LazyCell::new(process::table);
            let mut served = false;
            let found = endpoint.locate(|control| {
                let pid = terminal_pid(control, &id)?;
                if supplied_root.is_some_and(|expected| expected != pid) {
                    return None;
                }
                let walk = if check_tree {
                    let walk = process::walk(&rows, parent, Some(pid), agent);
                    served |= walk.served;
                    if !walk.inside {
                        return None;
                    }
                    Some(walk)
                } else {
                    None
                };
                Some((pid, walk))
            });
            if found.is_err()
                && agent == "codex"
                && origin.is_none()
                && check_tree
                && (served
                    || std::env::var_os("HOME")
                        .is_some_and(|home| endpoint.default_namespace(Path::new(&home)))
                        && process::walk(&rows, parent, None, agent).served)
            {
                return Ok(3);
            }
            let (mut control, (pid, walk)) = found?;
            let root = Some(pid);
            if let Some(walk) = walk {
                agent_pid = walk.agent;
                if walk.nested {
                    let pid = agent_pid.unwrap_or(parent);
                    origin
                        .get_or_insert_with(|| hook::Origin::nested(agent, pid))
                        .pid = Some(pid);
                }
            }
            let small = raw.encode_utf16().count() <= PAYLOAD_MAX_UNITS;
            let mut report = json!({
                "id": id, "agent": agent, "event": event, "detail": detail(event, &raw), "nowSec": now_ms() as f64 / 1000.0,
            });
            if let Some(pid) = agent_pid {
                report["agentPid"] = json!(pid);
            }
            if let Some(root) = root {
                report["_rootPid"] = json!(root);
            }
            if small && payload.is_object() {
                report["session"] = resume::facts_from_payload(&payload);
            }
            if let Some(origin) = origin {
                report["subagent"] = serde_json::to_value(origin)?;
            } else {
                let home = std::env::var_os("HOME")
                    .map(PathBuf::from)
                    .or_else(|| {
                        if cfg!(windows) {
                            std::env::home_dir()
                        } else {
                            None
                        }
                    })
                    .unwrap_or_else(|| PathBuf::from("/"));
                if resume::state_dir(&home).is_ok() {
                    if matches!(
                        event.as_str(),
                        "SessionStart" | "UserPromptSubmit" | "PreInvocation" | "Stop"
                    ) && let Some((pid, path)) =
                        root.zip(resume::state_path(&home, &id, "transcript"))
                    {
                        let body = format!(
                            "{{\"panePid\":{pid},\"agent\":\"{agent}\",\"payload\":{raw}}}\n"
                        );
                        let _ = atomic(&path, body.as_bytes());
                    }
                    let kind = match event.as_str() {
                        "SessionStart" => Some("start"),
                        "Stop" => Some("stop"),
                        "PermissionRequest" => Some("permission"),
                        _ => None,
                    };
                    if let Some(path) = kind.and_then(|kind| resume::state_path(&home, &id, kind)) {
                        let _ = atomic(&path, raw.as_bytes());
                    }
                }
                if let Some(id) = std::env::var("MOSHI_LAUNCH_ID")
                    .ok()
                    .filter(|id| resume::launch_id(id))
                {
                    report["launchId"] = json!(id);
                }
                if small && matches!(event.as_str(), "Stop" | "PermissionRequest") {
                    report["payload"] = json!(raw);
                }
            }
            // Only retry a confirmed missing terminal. A lost reply could mean
            // that the event has already advanced the hook sequence.
            match control.request("hookEvent", report.clone()) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    let (mut next, ()) = endpoint
                        .locate(|control| (terminal_pid(control, &id) == root).then_some(()))?;
                    next.request("hookEvent", report)?;
                }
                result => {
                    result?;
                }
            }
        }
        _ => {}
    }
    Ok(0)
}

fn terminal_pid(control: &mut Control, id: &str) -> Option<u32> {
    u32::try_from(control.request("info", json!({"id":id})).ok()?["pid"].as_u64()?).ok()
}

fn detail(event: &str, raw: &str) -> String {
    if !matches!(
        event,
        "PermissionRequest" | "PreToolUse" | "PostToolUse" | "PostToolUseFailure"
    ) {
        return String::new();
    }
    static COMMAND: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#".*"command"[ \t\r\x0B\x0C]*:[ \t\r\x0B\x0C]*"([^"]*)""#).unwrap()
    });
    static TOOL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#".*"tool_name"[ \t\r\x0B\x0C]*:[ \t\r\x0B\x0C]*"([^"]*)""#).unwrap()
    });
    static CALL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#""toolCall"[ \t\r\x0B\x0C]*:[ \t\r\x0B\x0C]*\{[^{}]*"name"[ \t\r\x0B\x0C]*:[ \t\r\x0B\x0C]*"([^"]*)""#).unwrap()
    });
    let flat = raw.replace('\n', " ");
    [(&*COMMAND, 300), (&*TOOL, 120), (&*CALL, 120)]
        .iter()
        .find_map(|(pattern, max)| {
            pattern
                .captures(&flat)?
                .get(1)
                .map(|capture| capture.as_str())
                .filter(|s| !s.is_empty())
                .map(|detail| detail.chars().take(*max).collect())
        })
        .unwrap_or_default()
}

struct PaneEndpoint<'a> {
    socket: &'a Path,
    token: &'a Path,
    deadline: Instant,
}

impl PaneEndpoint<'_> {
    // Without a verified terminal in this runtime the global shared-Codex
    // registry is only appropriate for the default home namespace.
    fn default_namespace(&self, home: &Path) -> bool {
        let Some(runtime) = self.token.parent() else {
            return false;
        };
        if !home.is_absolute()
            || !(runtime == home.join(".moshi") || runtime == home.join(".moshi/daemon"))
        {
            return false;
        }
        let Some(name) = self.token.file_stem().and_then(|s| s.to_str()) else {
            return false;
        };
        self.token.extension().is_some_and(|s| s == "token")
            && name.starts_with("moshi-v1-")
            && crate::endpoint::Paths::socket_for_name(&runtime.to_string_lossy(), name)
                .as_deref()
                .ok()
                == Some(self.socket)
    }

    fn locate<T>(
        &self,
        mut lookup: impl FnMut(&mut Control) -> Option<T>,
    ) -> io::Result<(Control, T)> {
        let error = match Control::connect(self.socket, self.token, self.deadline, None) {
            Ok(mut control) => {
                if let Some(found) = lookup(&mut control) {
                    return Ok((control, found));
                }
                io::Error::from(io::ErrorKind::NotFound)
            }
            Err(error) => error,
        };
        #[cfg(unix)]
        if matches!(
            error.kind(),
            io::ErrorKind::NotFound
                | io::ErrorKind::ConnectionRefused
                | io::ErrorKind::ConnectionReset
                | io::ErrorKind::UnexpectedEof
        ) {
            for (socket, token) in self.candidates() {
                if Instant::now() >= self.deadline {
                    break;
                }
                let probe = self
                    .deadline
                    .min(Instant::now() + Duration::from_millis(200));
                if let Ok(mut control) = Control::connect(&socket, &token, probe, None)
                    && let Some(found) = lookup(&mut control)
                {
                    control.set_deadline(self.deadline);
                    return Ok((control, found));
                }
            }
        }
        Err(error)
    }

    #[cfg(unix)]
    fn candidates(&self) -> Vec<(PathBuf, PathBuf)> {
        use crate::endpoint::{Paths, files::uid};
        use std::{
            fs,
            os::unix::fs::{FileTypeExt, MetadataExt},
        };
        // Long socket paths may have been shortened. Only accept the original
        // token directory when it reconstructs the exact original socket.
        let Some(runtime) = self.token.parent() else {
            return vec![];
        };
        let Some(dir) = runtime.to_str() else {
            return vec![];
        };
        let Some(original) = self.token.file_stem().and_then(|s| s.to_str()) else {
            return vec![];
        };
        let private = |path: &Path| {
            fs::symlink_metadata(path)
                .is_ok_and(|m| m.is_dir() && m.uid() == uid() && m.mode() & 0o077 == 0)
        };
        if !runtime.is_absolute()
            || runtime
                .components()
                .any(|c| c == std::path::Component::ParentDir)
            || !private(runtime)
            || !original.starts_with("moshi-v1-")
            || Paths::socket_for_name(dir, original).as_deref().ok() != Some(self.socket)
        {
            return vec![];
        }
        let Ok(entries) = fs::read_dir(runtime) else {
            return vec![];
        };
        let mut versions = entries
            .flatten()
            .filter_map(|entry| {
                let file = entry.file_name();
                let version = file
                    .to_str()?
                    .strip_prefix("moshi-v1-")?
                    .strip_suffix(".token")?;
                if entry.path() == self.token
                    || version.is_empty()
                    || !version
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b".+_-".contains(&b))
                {
                    return None;
                }
                let paths = Paths::new(dir, version).ok()?;
                let token = fs::symlink_metadata(&paths.token).ok()?;
                let socket = fs::symlink_metadata(&paths.socket).ok()?;
                (private(paths.socket.parent()?)
                    && token.is_file()
                    && token.nlink() == 1
                    && token.uid() == uid()
                    && token.mode() & 0o777 == 0o600
                    && socket.file_type().is_socket()
                    && socket.uid() == uid()
                    && socket.mode() & 0o777 == 0o600)
                    .then(|| (version.to_owned(), (paths.socket, paths.token)))
            })
            .collect::<Vec<_>>();
        versions.sort_by(|(a, _), (b, _)| version_order(b, a));
        versions.into_iter().map(|(_, pair)| pair).collect()
    }
}

#[cfg(unix)]
fn version_order(a: &str, b: &str) -> std::cmp::Ordering {
    let parts = ['.', '+', '-', '_'];
    for (left, right) in a.split(parts).zip(b.split(parts)) {
        let order = match (left.parse::<u64>(), right.parse::<u64>()) {
            (Ok(x), Ok(y)) => x.cmp(&y),
            (Ok(_), Err(_)) => std::cmp::Ordering::Less,
            (Err(_), Ok(_)) => std::cmp::Ordering::Greater,
            (Err(_), Err(_)) => left.cmp(right),
        };
        if !order.is_eq() {
            return order;
        }
    }
    a.len().cmp(&b.len())
}

#[test]
fn events_get_more_time_than_lookups_but_less_than_the_agents_allow() {
    let limit = |line: &str| time_limit(&line.split(' ').map(str::to_owned).collect::<Vec<_>>());
    let lookup = limit("find-bind abcdef012345");
    let bound = limit("hook codex Stop 1 --bound id 2");
    assert!(lookup + bound < Duration::from_secs(5));
    assert_eq!(limit("hook claude Stop 1"), Duration::from_secs(4));
    assert_eq!(time_limit(&[]), lookup);
}

#[test]
fn isolated_runtimes_cannot_use_shared_home_on_missing_endpoint() {
    let home = tempfile::tempdir().unwrap();
    for (dir, default) in [
        ("isolated-a", false),
        ("isolated-b", false),
        (".moshi/daemon", true),
    ] {
        let runtime = home.path().join(dir);
        let name = "moshi-v1-one";
        let socket =
            crate::endpoint::Paths::socket_for_name(&runtime.to_string_lossy(), name).unwrap();
        let endpoint = PaneEndpoint {
            socket: &socket,
            token: &runtime.join(format!("{name}.token")),
            deadline: Instant::now() + Duration::from_secs(1),
        };
        assert_eq!(endpoint.default_namespace(home.path()), default);
    }
}
