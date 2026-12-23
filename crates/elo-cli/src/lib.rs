//! Native ELO command-line interface shared by the elo and moshi executables.

pub mod args;
pub mod contract_yaml;
pub mod control_client;
pub mod desktop_commands;
pub mod diagnose;
pub mod doctor;
pub mod serve_service;
pub mod standalone;

mod fs_support;
mod secret;

use std::collections::BTreeMap;
use std::ffi::{OsStr, OsString};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::json;

use args::{Command, Invocation};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
pub const CRATE_NAME: &str = "elo-cli";
const SKILL: &str = include_str!("../../../resources/skills/moshi-cli/SKILL.md");

#[derive(Default)]
pub struct Environment(BTreeMap<OsString, OsString>);

impl Environment {
    pub fn from_pairs(
        pairs: impl IntoIterator<Item = (impl Into<OsString>, impl Into<OsString>)>,
    ) -> Self {
        Self(
            pairs
                .into_iter()
                .map(|(key, value)| (key.into(), value.into()))
                .collect(),
        )
    }

    pub fn current() -> Self {
        Self(std::env::vars_os().collect())
    }

    pub fn os(&self, key: &str) -> Option<&OsStr> {
        #[cfg(windows)]
        return self
            .0
            .iter()
            .find(|(name, _)| {
                name.to_str()
                    .is_some_and(|name| name.eq_ignore_ascii_case(key))
            })
            .map(|(_, value)| value.as_os_str());

        #[cfg(not(windows))]
        self.0.get(OsStr::new(key)).map(OsString::as_os_str)
    }

    pub fn text(&self, key: &str) -> Option<&str> {
        self.os(key)?.to_str()
    }

    pub(crate) fn iter_os(&self) -> impl Iterator<Item = (&OsStr, &OsStr)> {
        self.0
            .iter()
            .map(|(key, value)| (key.as_os_str(), value.as_os_str()))
    }

    pub(crate) fn home(&self) -> Option<PathBuf> {
        let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        self.os(key)
            .filter(|path| !path.is_empty())
            .map(PathBuf::from)
            .or_else(std::env::home_dir)
    }
}

pub struct Context<'a> {
    pub cwd: &'a Path,
    pub env: &'a Environment,
    pub skill_path: Option<&'a Path>,
}

#[derive(Debug)]
pub struct Output {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

impl Output {
    fn text(code: i32, stdout: String) -> Self {
        Self {
            code,
            stdout,
            stderr: String::new(),
        }
    }

    fn result(
        code: i32,
        json: bool,
        result: impl Serialize,
        human: impl FnOnce() -> String,
    ) -> Self {
        #[derive(Serialize)]
        struct Success<T> {
            ok: bool,
            result: T,
        }
        if json {
            let envelope = serde_json::to_string(&Success { ok: true, result })
                .expect("serializing a CLI result");
            Self::text(code, with_newline(envelope))
        } else {
            Self::text(code, with_newline(human()))
        }
    }

    fn error(json: bool, error: String) -> Self {
        #[derive(Serialize)]
        struct Failure {
            ok: bool,
            error: String,
        }
        if json {
            let envelope = serde_json::to_string(&Failure { ok: false, error })
                .expect("serializing a CLI error");
            Self::text(1, with_newline(envelope))
        } else {
            Self {
                code: 1,
                stdout: String::new(),
                stderr: format!("Error: {error}\n"),
            }
        }
    }
}

pub async fn run(argv: &[String], context: Context<'_>) -> Output {
    let invocation = match args::parse(argv) {
        Ok(invocation) => invocation,
        Err(error) => return Output::error(args::wants_json(argv), error),
    };
    let json = invocation.json;
    match execute(invocation, context).await {
        Ok(output) => output,
        Err(error) => Output::error(json, error),
    }
}

async fn execute(invocation: Invocation, context: Context<'_>) -> Result<Output, String> {
    let Invocation { json, command } = invocation;
    let cwd = context.cwd;
    let env = context.env;
    let output = match command {
        Command::Serve(command) => return serve_service::execute(command, json, context).await,
        Command::Help => Output::text(0, desktop_commands::help()),
        Command::Version => Output::result(0, json, json!({"version": VERSION}), || {
            format!("elo {VERSION}")
        }),
        Command::Init { force } => {
            let path = standalone::init(cwd, force)?;
            let path = path.to_string_lossy();
            Output::result(0, json, json!({"path": path}), || format!("Created {path}"))
        }
        Command::Validate(requested) => {
            let file = standalone::contract_path(cwd, requested.as_deref())?;
            let contract = standalone::validate(&file, env)?;
            let path = file.to_string_lossy();
            Output::result(
                0,
                json,
                json!({"valid": true, "path": path, "version": contract.version}),
                || format!("Valid project contract: {path}"),
            )
        }
        Command::Headless(requested) => {
            let file = standalone::contract_path(cwd, requested.as_deref())?;
            let result = standalone::run_headless(&file, env).await?;
            let code = result.exit_code;
            let result = serde_json::to_value(result).expect("serializing verification checks");
            Output::result(code, json, &result, || {
                control_client::verification_summary(&result)
            })
        }
        Command::Doctor => {
            let doctor = doctor::check(cwd, env).await;
            Output::result(i32::from(!doctor.healthy), json, &doctor, || doctor.human())
        }
        Command::Diagnose(out) => {
            let bundle = diagnose::collect(cwd, env, diagnose::Options::default()).await;
            if let Some(path) = out {
                let path = fs_support::resolve(cwd, &path);
                bundle.export(&path)?;
                let path = path.to_string_lossy();
                Output::result(0, json, json!({"path": path}), || {
                    format!("Saved ELO diagnostics to {path}")
                })
            } else {
                Output::result(0, json, &bundle, || bundle.markdown())
            }
        }
        Command::Control(request)
            if matches!(request.action, control_client::Action::Browser)
                && !desktop_commands::has_autopilot(env) =>
        {
            desktop_commands::execute(
                desktop_commands::DesktopRequest::from_autopilot(request),
                env,
                json,
            )
            .await?
        }
        Command::Control(request) => {
            let response = control_client::call(&request, env).await?;
            Output::result(0, json, &response.result, || response.human(request.action))
        }
        Command::Desktop(request) => desktop_commands::execute(request, env, json).await?,
        Command::Skill => {
            let paths = [
                context.skill_path,
                env.os("MOSHI_SKILL_PATH")
                    .filter(|path| !path.is_empty())
                    .map(Path::new),
            ];
            let content = paths
                .into_iter()
                .flatten()
                .find_map(|path| std::fs::read_to_string(cwd.join(path)).ok())
                .unwrap_or_else(|| SKILL.to_owned());
            if json {
                Output::result(
                    0,
                    true,
                    json!({"name": "moshi-cli", "content": content}),
                    String::new,
                )
            } else {
                Output::text(0, with_newline(content))
            }
        }
    };
    Ok(output)
}

pub(crate) fn with_newline(mut text: String) -> String {
    if !text.ends_with('\n') {
        text.push('\n');
    }
    text
}

pub fn main_entry() -> ! {
    let argv: Vec<_> = std::env::args_os()
        .skip(1)
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
    let setup = || {
        let cwd = std::env::current_dir()?;
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        Ok::<_, io::Error>((cwd, runtime))
    };
    let output = match setup() {
        Ok((cwd, runtime)) => runtime.block_on(run(
            &argv,
            Context {
                cwd: &cwd,
                env: &Environment::current(),
                skill_path: None,
            },
        )),
        Err(error) => Output::error(args::wants_json(&argv), error.to_string()),
    };
    let result = io::stdout()
        .lock()
        .write_all(output.stdout.as_bytes())
        .and_then(|()| io::stderr().lock().write_all(output.stderr.as_bytes()));
    std::process::exit(if result.is_err() { 1 } else { output.code });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn offline_skill_uses_explicit_then_environment_then_embedded_content() {
        let dir = tempfile::tempdir().unwrap();
        let explicit = dir.path().join("explicit.md");
        let environment = dir.path().join("environment.md");
        std::fs::write(&explicit, "# explicit").unwrap();
        std::fs::write(&environment, "# environment\n").unwrap();
        let env = Environment::from_pairs([("MOSHI_SKILL_PATH", environment.into_os_string())]);
        let args = ["skills", "get", "moshi-cli"].map(str::to_owned);
        let output = run(
            &args,
            Context {
                cwd: dir.path(),
                env: &env,
                skill_path: Some(&explicit),
            },
        )
        .await;
        assert_eq!(output.code, 0);
        assert_eq!(output.stdout, "# explicit\n");

        let missing = dir.path().join("missing.md");
        let output = run(
            &args,
            Context {
                cwd: dir.path(),
                env: &env,
                skill_path: Some(&missing),
            },
        )
        .await;
        assert_eq!(output.code, 0);
        assert_eq!(output.stdout, "# environment\n");

        let output = run(
            &args,
            Context {
                cwd: dir.path(),
                env: &Environment::default(),
                skill_path: None,
            },
        )
        .await;
        assert_eq!(output.code, 0);
        assert_eq!(output.stdout, SKILL);
    }
}
