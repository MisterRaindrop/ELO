use std::sync::Arc;
use std::time::Duration;

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::traits::RemoteCommandRunnerApi;
use serde::{Deserialize, Serialize};
use tokio::process::Command;
use tokio::time::Instant;

use crate::config::Location;
pub use crate::process::Cancellation;
use crate::process::{cancelled_error, milliseconds, request, run_local};

pub const MAX_VERIFICATION_OUTPUT_CHARS: usize = 120_000;
pub const DEFAULT_VERIFICATION_TIMEOUT_MS: u64 = 600_000;
const REMOTE_FINISHED: &[u8] = b"\n__ELO_AUTOPILOT_VERIFICATION_STATUS__:0\n";
const REMOTE_TIMED_OUT: &[u8] = b"\n__ELO_AUTOPILOT_VERIFICATION_STATUS__:1\n";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shell {
    Posix,
    Bash,
    PowerShell,
}

impl Shell {
    pub fn local() -> Self {
        if cfg!(windows) {
            Self::PowerShell
        } else if std::path::Path::new("/bin/bash").is_file() {
            Self::Bash
        } else {
            Self::Posix
        }
    }

    pub fn invocation(self, script: &str) -> (String, Vec<String>) {
        match self {
            Self::Posix => ("sh".into(), vec!["-ec".into(), script.into()]),
            Self::Bash => (
                "/bin/bash".into(),
                vec![
                    "-e".into(),
                    "-o".into(),
                    "pipefail".into(),
                    "-c".into(),
                    script.into(),
                ],
            ),
            Self::PowerShell => (
                "powershell.exe".into(),
                vec![
                    "-NoLogo".into(),
                    "-NoProfile".into(),
                    "-NonInteractive".into(),
                    "-Command".into(),
                    format!(
                        "$ErrorActionPreference = 'Stop'; $global:LASTEXITCODE = 0; & {{ {script}\n }}; if (-not $?) {{ exit 1 }}; exit $LASTEXITCODE"
                    ),
                ],
            ),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerificationCheck {
    pub command: String,
    pub exit_code: i32,
    pub output: String,
    pub duration_ms: u64,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub timed_out: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerificationResult {
    pub passed: bool,
    pub checks: Vec<VerificationCheck>,
}

#[derive(Clone)]
pub struct VerificationRunner {
    remote: Arc<dyn RemoteCommandRunnerApi>,
}

impl VerificationRunner {
    pub fn new(remote: Arc<dyn RemoteCommandRunnerApi>) -> Self {
        Self { remote }
    }

    pub async fn run(
        &self,
        location: &Location,
        cwd: &str,
        commands: &[String],
        step_timeout: Duration,
        cancellation: &Cancellation,
    ) -> CoreResult<VerificationResult> {
        let mut checks = Vec::new();
        for command in commands.iter().map(|s| s.trim()).filter(|s| !s.is_empty()) {
            let check = self
                .run_step(location, cwd, command, step_timeout, cancellation)
                .await?;
            let passed = check.exit_code == 0 && !check.timed_out;
            checks.push(check);
            if !passed {
                return Ok(VerificationResult {
                    passed: false,
                    checks,
                });
            }
        }
        cancellation.check()?;
        Ok(VerificationResult {
            passed: true,
            checks,
        })
    }

    pub async fn run_step(
        &self,
        location: &Location,
        cwd: &str,
        script: &str,
        timeout: Duration,
        cancellation: &Cancellation,
    ) -> CoreResult<VerificationCheck> {
        cancellation.check()?;
        if timeout.is_zero() {
            return Err(CoreError::invalid_argument(
                "Verification timeout must be positive",
            ));
        }
        let started = Instant::now();
        let result = if location.is_local() {
            let shell = Shell::local();
            let (program, args) = shell.invocation(script);
            let mut command = Command::new(program);
            command.current_dir(cwd).env("GIT_OPTIONAL_LOCKS", "0");
            if shell == Shell::PowerShell {
                // Read the script only after the process joins its Job Object.
                // Stdin also avoids Windows command-line and environment size limits.
                command.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
                    "$inputStream = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.Encoding]::UTF8); if ($inputStream.ReadLine() -ne 'start') { exit 1 }; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $ErrorActionPreference = 'Stop'; $global:LASTEXITCODE = 0; & ([ScriptBlock]::Create($inputStream.ReadToEnd())); if (-not $?) { exit 1 }; exit $LASTEXITCODE"]);
                let input = format!("start\n{script}");
                run_local(command, Some(input.as_bytes()), timeout, cancellation).await
            } else {
                command.args(args).env_remove("BASH_ENV").env_remove("ENV");
                run_local(command, None, timeout, cancellation).await
            }
        } else {
            // The SSH transport deadline is a backup. The supervisor also
            // enforces the deadline on the remote host and reaps its process
            // group independently of the lifetime of the local SSH client.
            let budget = timeout.saturating_add(Duration::from_secs(5));
            let mut command = request(
                location,
                cwd,
                "python3",
                vec![
                    "-I".into(),
                    "-B".into(),
                    "-c".into(),
                    include_str!("verification_remote.py").into(),
                    milliseconds(timeout).max(1).to_string(),
                ],
                budget,
            );
            command.env.insert("GIT_OPTIONAL_LOCKS".into(), "0".into());
            command.stdin = Some(script.as_bytes().to_vec());
            tokio::select! {
                biased;
                () = cancellation.cancelled() => return Err(cancelled_error()),
                result = tokio::time::timeout(budget, self.remote.exec_command(command)) =>
                    result.unwrap_or_else(|_| Err(CoreError::new(ErrorCode::Timeout, "Remote verification timed out"))),
            }.map(|mut output| {
                if output.stderr.ends_with(REMOTE_TIMED_OUT) {
                    output.stderr.truncate(output.stderr.len() - REMOTE_TIMED_OUT.len());
                    output.timed_out = true;
                } else if output.stderr.ends_with(REMOTE_FINISHED) {
                    output.stderr.truncate(output.stderr.len() - REMOTE_FINISHED.len());
                }
                output
            })
        };
        let duration_ms = milliseconds(started.elapsed());
        match result {
            Ok(output) => {
                let stdout = String::from_utf8_lossy(&output.stdout);
                let stderr = String::from_utf8_lossy(&output.stderr);
                let mut combined = stdout.into_owned();
                if !stderr.is_empty() {
                    if !combined.is_empty() && !combined.ends_with('\n') {
                        combined.push('\n');
                    }
                    combined.push_str(&stderr);
                }
                if output.timed_out {
                    combined.push_str("\nVerification timed out.");
                }
                Ok(VerificationCheck {
                    command: script.into(),
                    exit_code: if output.timed_out {
                        124
                    } else {
                        output.exit_code.unwrap_or(1)
                    },
                    output: bounded(&combined),
                    duration_ms,
                    timed_out: output.timed_out,
                })
            }
            Err(error) if error.code == ErrorCode::Timeout => Ok(VerificationCheck {
                command: script.into(),
                exit_code: 124,
                output: error.message,
                duration_ms,
                timed_out: true,
            }),
            Err(error) => Err(error),
        }
    }
}

fn bounded(text: &str) -> String {
    if let Some((index, _)) = text.char_indices().nth(MAX_VERIFICATION_OUTPUT_CHARS) {
        format!("{}\n… output truncated", &text[..index])
    } else {
        text.into()
    }
}
