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

const DEADLINE: Duration = Duration::from_millis(1500);
const PAYLOAD_MAX_UNITS: usize = 4 * 1024 * 1024;

pub fn run(args: &[String]) -> u8 {
    let deadline = Instant::now() + DEADLINE;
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
    let connect = || Control::connect(Path::new(&socket), Path::new(&token), deadline, None);
    match args {
        [command, mark, ..] if command == "find-bind" && hook::bind_mark(mark) => {
            let mut control = connect()?;
            let ids =
                control.request("findByOption", json!({"key":"@moshi_bind", "value":mark}))?;
            if let Some(id) = ids[0].as_str().filter(|id| named_id(id, true))
                && let Some(pid) = terminal_pid(&mut control, id)
            {
                println!("{id} {pid}");
            }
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

            let mut control = connect()?;
            let root = terminal_pid(&mut control, &id);
            let mut origin = hook::payload_origin(agent, event, &payload);
            let mut agent_pid = None;
            if bound {
                // v16 already resolves session-<id> and can remove the binding
                // before this invocation. The passed root PID fences that target.
                if root.is_none() || root != supplied_root {
                    return Ok(0);
                }
            } else if std::env::var("MOSHI_HOOK_ANY_PROCESS").as_deref() != Ok("1") {
                let parent = parent.parse::<u32>().unwrap_or(0);
                let walk = process::walk(&process::table(), parent, root, agent);
                if !walk.inside {
                    return Ok(if walk.served && agent == "codex" && origin.is_none() {
                        3
                    } else {
                        0
                    });
                }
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
            control.request("hookEvent", report)?;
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
