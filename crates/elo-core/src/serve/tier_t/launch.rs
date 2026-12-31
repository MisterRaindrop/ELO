//! Launch recipes are argv, never remote command strings.
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde_json::{Value, json};
use tokio::time::timeout;

use super::{HostHandlers, daemon, io_error, random_id, terminal_command};
use crate::serve::tier_a::session_id;

fn invalid() -> CoreError {
    CoreError::invalid_argument("invalid session launch parameters")
}

fn field<'a>(input: &'a Value, key: &str) -> CoreResult<&'a str> {
    match &input[key] {
        Value::Null => Ok(""),
        Value::String(s) if s.len() <= 4096 && !s.chars().any(char::is_control) => Ok(s.trim()),
        _ => Err(invalid()),
    }
}

fn prompt<'a>(input: &'a Value, key: &str) -> CoreResult<&'a str> {
    match &input[key] {
        Value::Null => Ok(""),
        Value::String(s)
            if s.len() <= 32768
                && !s
                    .chars()
                    .any(|c| c.is_control() && !matches!(c, '\n' | '\t')) =>
        {
            Ok(if s.trim().is_empty() { "" } else { s })
        }
        _ => Err(invalid()),
    }
}

fn session_name(input: &Value) -> CoreResult<String> {
    let name = field(input, "name")?;
    if name.is_empty() {
        return Ok(format!("elo-{}", &random_id().map_err(io_error)?[..12]));
    }
    if name.len() > 128
        || name.starts_with('-')
        || !name
            .chars()
            .all(|c| c.is_alphanumeric() || "-_ ".contains(c))
    {
        return Err(invalid());
    }
    Ok(name.to_owned())
}

fn branch_name(input: &Value) -> CoreResult<String> {
    let explicit = field(input, "worktreeBranch")?;
    let raw = if explicit.is_empty() {
        field(input, "worktreeTask")?
    } else {
        explicit
    };
    if raw.starts_with(['-', '/']) || raw.contains("..") || raw.contains("//") {
        return Err(invalid());
    }
    let mut branch = String::new();
    for c in raw.chars() {
        if c.is_alphanumeric() || "-_/".contains(c) {
            branch.push(c);
        } else if !branch.is_empty() && !branch.ends_with(['-', '/']) {
            branch.push('-');
        }
        if branch.len() > 160 {
            if !explicit.is_empty() {
                return Err(invalid());
            }
            break;
        }
    }
    let branch = branch.trim_end_matches(['-', '/']);
    if branch.is_empty() {
        return Ok(format!("elo-{}", &random_id().map_err(io_error)?[..12]));
    }
    if branch.starts_with(['-', '/']) || branch.contains("//") {
        return Err(invalid());
    }
    Ok(branch.to_owned())
}

fn flags(argv: &mut Vec<String>, args: &[&str]) {
    argv.extend(args.iter().map(|arg| arg.to_string()));
}

fn agent_argv(input: &Value) -> CoreResult<Vec<String>> {
    let agent = match field(input, "agent")? {
        "" | "shell" => return Ok(Vec::new()),
        agent @ ("claude" | "codex") => agent,
        "antigravity" | "agy" => "agy",
        _ => return Err(invalid()),
    };
    let mut argv = vec![agent.to_owned()];
    let model = field(input, "model")?;
    if !model.is_empty() {
        if model.starts_with('-')
            || model.len() > 256
            || !model
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "-_/.:+[]".contains(c))
        {
            return Err(invalid());
        }
        flags(&mut argv, &["--model", model]);
    }
    let effort = field(input, "effort")?;
    if !effort.is_empty() && effort != "default" {
        if !matches!(
            effort,
            "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
        ) {
            return Err(invalid());
        }
        match agent {
            "agy" if effort == "minimal" => flags(&mut argv, &["--effort", "none"]),
            "claude" | "agy" => flags(&mut argv, &["--effort", effort]),
            _ => flags(
                &mut argv,
                &["-c", &format!("model_reasoning_effort={effort}")],
            ),
        }
    }
    let permission = field(input, "permission")?;
    let args: &[&str] = match (agent, permission) {
        (_, "" | "default") => &[],
        ("claude", "read-only" | "plan") => &["--permission-mode", "plan"],
        ("claude", "auto" | "acceptEdits") => &["--permission-mode", permission],
        ("claude", "full") => &["--dangerously-skip-permissions"],
        ("agy", "read-only" | "plan") => &["--mode", "plan"],
        ("agy", "auto") => &["--mode", "auto"],
        ("agy", "acceptEdits") => &["--mode", "accept-edits"],
        ("agy", "full") => &["--dangerously-skip-permissions"],
        ("codex", "read-only") => &["--sandbox", "read-only", "--ask-for-approval", "on-request"],
        ("codex", "auto" | "workspace-write") => &[
            "--sandbox",
            "workspace-write",
            "--ask-for-approval",
            "on-request",
        ],
        ("codex", "full") => &[
            "--sandbox",
            "danger-full-access",
            "--ask-for-approval",
            "never",
        ],
        _ => return Err(invalid()),
    };
    flags(&mut argv, args);
    Ok(argv)
}

fn resume_argv(agent: &str, native: &str) -> CoreResult<Vec<String>> {
    if native.is_empty()
        || native.starts_with('-')
        || native.len() > 200
        || !native
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
    {
        return Err(invalid());
    }
    let (program, command) = match agent {
        "claude" => ("claude", "--resume"),
        "codex" => ("codex", "resume"),
        "antigravity" | "agy" => ("agy", "--resume"),
        _ => return Err(invalid()),
    };
    Ok(vec![program.into(), command.into(), native.into()])
}

async fn tmux(name: &str, cwd: &Path, argv: &[String]) -> CoreResult<String> {
    // tmux expands formats in -c. Double '#' and quote its special trailing
    // semicolon in argv. With multiple command arguments tmux uses execvp.
    let cwd = cwd.to_str().ok_or_else(invalid)?.replace('#', "##");
    let literal = |s: &str| match s.strip_suffix(';') {
        Some(s) => format!("{s}\\;"),
        None => s.to_owned(),
    };
    let mut cmd = terminal_command("tmux");
    cmd.kill_on_drop(true)
        .stdin(Stdio::null())
        .env_remove("TMUX")
        .args(["new-session", "-d", "-s", name, "-c"])
        .arg(literal(&cwd));
    if !argv.is_empty() {
        cmd.args(["--", "/usr/bin/env"])
            .args(argv.iter().map(|s| literal(s)));
    }
    let result = timeout(Duration::from_secs(5), cmd.output())
        .await
        .map_err(|_| CoreError::new(ErrorCode::Timeout, "tmux launch timed out"))?
        .map_err(io_error)?;
    if !result.status.success() {
        return Err(CoreError::new(
            ErrorCode::Unavailable,
            "tmux could not start the session",
        ));
    }
    Ok(format!("tmux:{name}"))
}

impl HostHandlers {
    async fn launch(
        &self,
        name: &str,
        dir: &Path,
        mut argv: Vec<String>,
        text: &str,
    ) -> CoreResult<Value> {
        let launch = if argv.is_empty() {
            // A shell gets no initial command, even if an agent prompt was left in the form.
            "none"
        } else if text.is_empty() {
            "started"
        } else {
            let flag = if argv[0] == "agy" {
                "--prompt-interactive"
            } else {
                "--"
            };
            flags(&mut argv, &[flag, text]);
            "sent"
        };
        let id = match daemon::create(&self.home, name, dir, &argv)
            .await
            .map_err(io_error)?
        {
            Some(id) => id,
            None => tmux(name, dir, &argv).await?,
        };
        *self.discovery.lock().await = None;
        Ok(json!({"sessionId":id,"hostId":self.host_id,"directory":dir,
                  "launch":launch,"launchError":null}))
    }

    pub(super) async fn start(&self, input: &Value) -> CoreResult<Value> {
        if !input.is_object() || !input["cloud"].is_null() {
            return Err(invalid());
        }
        let name = session_name(input)?;
        let argv = agent_argv(input)?;
        let text = prompt(input, "prompt")?;
        let path = self.files.directory(field(input, "directory")?)?;
        let (dir, worktree) = match field(input, "checkout")? {
            "" | "current" => (path, Value::Null),
            "worktree" => {
                let branch = branch_name(input)?;
                let base = field(input, "worktreeBase")?;
                let base = if base.is_empty() { "HEAD" } else { base };
                if base.starts_with('-')
                    || base.contains("..")
                    || !base
                        .chars()
                        .all(|c| c.is_alphanumeric() || "-_/.".contains(c))
                {
                    return Err(invalid());
                }
                self.files.worktree(&path, &branch, base).await?
            }
            _ => return Err(invalid()),
        };
        let mut result = self.launch(&name, &dir, argv, text).await?;
        result["worktree"] = worktree;
        Ok(result)
    }

    pub(super) async fn resume(&self, input: &Value) -> CoreResult<Value> {
        let (agent, native, cwd) = self.agents.resume(session_id(input)?).await?;
        let argv = resume_argv(agent, &native)?;
        let dir = self.files.directory(&cwd)?;
        let mut text = prompt(input, "prompt")?;
        if text.is_empty() {
            text = prompt(input, "message")?;
        }
        let mut result = self.launch(&session_name(input)?, &dir, argv, text).await?;
        result["resumed"] = json!(true);
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agy_start_and_resume_are_literal_argv() {
        for agent in ["agy", "antigravity"] {
            assert_eq!(agent_argv(&json!({"agent":agent})).unwrap(), ["agy"]);
            assert_eq!(agent_argv(&json!({"agent":agent,"model":"gemini","effort":"high","permission":"read-only"})).unwrap(),
                ["agy","--model","gemini","--effort","high","--mode","plan"]);
            assert_eq!(
                resume_argv(agent, "a-123").unwrap(),
                ["agy", "--resume", "a-123"]
            );
            for bad in ["", "-p", "a b", "x;echo", "../other"] {
                assert!(resume_argv(agent, bad).is_err());
            }
        }
        assert_eq!(
            resume_argv("claude", "s").unwrap(),
            ["claude", "--resume", "s"]
        );
        assert_eq!(resume_argv("codex", "s").unwrap(), ["codex", "resume", "s"]);
    }
}
