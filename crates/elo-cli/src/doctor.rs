use std::env;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::Serialize;
use tokio::process::Command;

use crate::standalone;
use crate::{Environment, VERSION};

const AGENTS: [&str; 4] = ["codex", "claude", "gemini", "opencode"];

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Doctor {
    pub healthy: bool,
    pub runtime: Runtime,
    pub git: bool,
    pub agents: Agents,
    pub sandbox: Sandbox,
    pub project_contract: ContractStatus,
}

#[derive(Serialize)]
pub struct Runtime {
    pub kind: &'static str,
    pub version: &'static str,
    pub supported: bool,
}

impl Runtime {
    pub(crate) fn native() -> Self {
        Self {
            kind: "native",
            version: VERSION,
            supported: true,
        }
    }
}

#[derive(Serialize)]
pub struct Agents {
    pub codex: bool,
    pub claude: bool,
    pub gemini: bool,
    pub opencode: bool,
}

#[derive(Serialize)]
pub struct Sandbox {
    pub tool: Option<&'static str>,
    pub status: &'static str,
}

impl Sandbox {
    pub(crate) fn label(&self) -> String {
        self.tool.map_or_else(
            || self.status.to_owned(),
            |tool| format!("{} ({tool})", self.status),
        )
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ContractStatus {
    Missing,
    Valid,
    Invalid,
}

impl ContractStatus {
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Missing => "missing",
            Self::Valid => "valid",
            Self::Invalid => "invalid",
        }
    }
}

pub async fn check(cwd: &Path, env: &Environment) -> Doctor {
    let runtime = Runtime::native();
    let git = find_executable("git", cwd, env).is_some();
    let [codex, claude, gemini, opencode] =
        AGENTS.map(|name| find_executable(name, cwd, env).is_some());
    let project_contract = inspect_contract(cwd, env).0;
    let sandbox = probe_sandbox(cwd, env).await;
    Doctor {
        healthy: runtime.supported && git && project_contract != ContractStatus::Invalid,
        runtime,
        git,
        agents: Agents {
            codex,
            claude,
            gemini,
            opencode,
        },
        sandbox,
        project_contract,
    }
}

impl Doctor {
    pub fn human(&self) -> String {
        let available = |present| if present { "available" } else { "missing" };
        let mut lines = vec![
            format!("ELO native runtime {} (supported)", self.runtime.version),
            format!("Git {}", available(self.git)),
        ];
        for (name, present) in AGENTS.into_iter().zip([
            self.agents.codex,
            self.agents.claude,
            self.agents.gemini,
            self.agents.opencode,
        ]) {
            lines.push(format!("{name} {}", available(present)));
        }
        lines.push(format!("Sandbox {}", self.sandbox.label()));
        let hint = if self.project_contract == ContractStatus::Invalid {
            ". Run 'elo validate' for details."
        } else {
            ""
        };
        lines.push(format!("elo.yaml {}{hint}", self.project_contract.label()));
        lines.push(String::new());
        lines.join("\n")
    }
}

pub(crate) fn inspect_contract(
    cwd: &Path,
    env: &Environment,
) -> (
    ContractStatus,
    Option<elo_protocol::contract::EloProjectContract>,
) {
    match standalone::find_contract(cwd) {
        Ok(None) => (ContractStatus::Missing, None),
        Ok(Some(path)) => match standalone::validate(&path, env) {
            Ok(contract) => (ContractStatus::Valid, Some(contract)),
            Err(_) => (ContractStatus::Invalid, None),
        },
        Err(_) => (ContractStatus::Invalid, None),
    }
}

fn find_executable(name: &str, cwd: &Path, env: &Environment) -> Option<PathBuf> {
    let path = env.os("PATH")?;
    #[cfg(windows)]
    let extensions: Vec<&str> = env
        .text("PATHEXT")
        .filter(|value| !value.is_empty())
        .unwrap_or(".COM;.EXE;.BAT;.CMD")
        .split(';')
        .filter(|ext| {
            ext.strip_prefix('.').is_some_and(|suffix| {
                !suffix.is_empty() && suffix.bytes().all(|byte| byte.is_ascii_alphanumeric())
            })
        })
        .collect();
    #[cfg(not(windows))]
    let extensions = [""];

    for directory in env::split_paths(path).filter(|directory| !directory.as_os_str().is_empty()) {
        for extension in &extensions {
            let file = cwd.join(&directory).join(format!("{name}{extension}"));
            if let Ok(metadata) = file.metadata() {
                if !metadata.is_file() {
                    continue;
                }
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    if metadata.permissions().mode() & 0o111 == 0 {
                        continue;
                    }
                }
                return Some(file);
            }
        }
    }
    None
}

pub(crate) async fn probe_sandbox(cwd: &Path, env: &Environment) -> Sandbox {
    let (name, args): (&str, &[&str]) = match env::consts::OS {
        "macos" => (
            "sandbox-exec",
            &["-p", "(version 1) (allow default)", "/usr/bin/true"],
        ),
        "linux" => (
            "bwrap",
            &["--unshare-user", "--ro-bind", "/", "/", "--", "/bin/true"],
        ),
        _ => {
            return Sandbox {
                tool: None,
                status: "unsupported",
            };
        }
    };
    let tool = Some(name);
    let Some(path) = find_executable(name, cwd, env) else {
        return Sandbox {
            tool,
            status: "missing",
        };
    };
    let mut command = Command::new(path);
    command
        .args(args)
        .current_dir(cwd)
        .env_clear()
        .envs(env.iter_os())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let outcome = tokio::time::timeout(Duration::from_secs(2), command.status()).await;
    let status = if matches!(outcome, Ok(Ok(exit)) if exit.success()) {
        "available"
    } else {
        "unusable"
    };
    Sandbox { tool, status }
}

#[cfg(all(test, any(target_os = "macos", target_os = "linux")))]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    #[tokio::test]
    async fn checks_that_the_detected_sandbox_can_run() {
        let cwd = tempfile::tempdir().unwrap();
        let env = Environment::from_pairs([("PATH", cwd.path().as_os_str())]);
        let tool = if cfg!(target_os = "macos") {
            "sandbox-exec"
        } else {
            "bwrap"
        };
        let path = cwd.path().join(tool);
        for (script, expected) in [
            ("#!/bin/sh\nexit 0\n", "available"),
            ("#!/bin/sh\nexit 2\n", "unusable"),
        ] {
            fs::write(&path, script).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
            let sandbox = probe_sandbox(cwd.path(), &env).await;
            assert_eq!(sandbox.status, expected);
            assert_eq!(sandbox.tool, Some(tool));
        }
    }
}
