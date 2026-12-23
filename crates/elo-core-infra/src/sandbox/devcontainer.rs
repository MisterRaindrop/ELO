use std::collections::BTreeMap;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use elo_protocol::error::{CoreError, CoreResult};
use regex::{Captures, Regex};

use super::profile::{is_within, path_text};
use super::{
    NetworkAccess, ProbeCache, ResolvedSandboxProfile, SandboxBackend, SandboxLaunch, SandboxMode,
    SandboxProfile, cached_probe, canonical_sandbox_path, find_executable, probe_output,
    resolve_sandbox_profile, validate_command,
};
use crate::io_error;

#[path = "cloud_vm.rs"]
mod cloud_vm;

use cloud_vm::{
    CloudVmManager, EnvironmentConnection, EnvironmentRecipe, LocalVmCommandRunner,
    ProjectEnvironmentSettings, VmCommandRunner, base_env, check_output, parse_connection_receipt,
};

static PROBE: ProbeCache<(PathBuf, Option<String>)> = ProbeCache::const_new(None);

#[derive(Debug, Clone, Default)]
pub struct DevContainerOptions {
    pub container_id: Option<String>,
}

pub struct DevContainerSandbox;

impl DevContainerSandbox {
    /// Workspace recipe lifecycle entry point through the sandbox's existing public adapter.
    pub fn environment_manager(state_dir: impl Into<PathBuf>) -> CloudVmManager {
        CloudVmManager::new(state_dir, LocalVmCommandRunner)
    }

    pub fn parse_environment_settings(source: &str) -> CoreResult<ProjectEnvironmentSettings> {
        cloud_vm::parse_project_environment_settings(source)
    }

    pub fn builtin_environment_recipe_templates() -> Vec<EnvironmentRecipe> {
        cloud_vm::builtin_environment_recipe_templates()
    }

    pub async fn up(repo_root: &Path) -> CoreResult<String> {
        Self::up_with(&LocalVmCommandRunner, repo_root).await
    }

    pub async fn stop(container_id: &str) -> CoreResult<()> {
        Self::docker_with(&LocalVmCommandRunner, "stop", container_id).await
    }

    pub async fn remove(container_id: &str) -> CoreResult<()> {
        Self::docker_with(&LocalVmCommandRunner, "rm", container_id).await
    }

    async fn up_with(runner: &impl VmCommandRunner, repo_root: &Path) -> CoreResult<String> {
        let root = canonical_sandbox_path(path_text(repo_root)?, None)?;
        let config = find_config(&root)?.ok_or_else(|| {
            CoreError::not_found("Missing DevContainer configuration in the workspace")
        })?;
        let args = [
            "up".into(),
            "--workspace-folder".into(),
            path_text(&root)?.into(),
            "--config".into(),
            path_text(&config)?.into(),
        ];
        let output = runner
            .run(
                "devcontainer",
                &args,
                &root,
                &container_env(),
                Duration::from_secs(600),
            )
            .await?;
        check_output(&output)?;
        let connection =
            parse_connection_receipt(&output.stdout, EnvironmentConnection::DockerExec)?;
        connection
            .container_id
            .ok_or_else(|| CoreError::invalid_argument("Missing DevContainer ID"))
    }

    async fn docker_with(runner: &impl VmCommandRunner, action: &str, id: &str) -> CoreResult<()> {
        validate_id(id)?;
        let mut args = vec![action.into()];
        if action == "rm" {
            args.push("--force".into());
        }
        args.extend(["--".into(), id.into()]);
        let output = runner
            .run(
                "docker",
                &args,
                Path::new("."),
                &container_env(),
                Duration::from_secs(60),
            )
            .await?;
        check_output(&output)
    }

    pub async fn probe(options: &DevContainerOptions) -> CoreResult<Option<PathBuf>> {
        let (name, args) = match options.container_id.as_deref() {
            Some(id) => {
                validate_id(id)?;
                (
                    "docker",
                    vec![
                        "inspect",
                        "--type",
                        "container",
                        "--format",
                        "{{.State.Running}}",
                        id,
                    ],
                )
            }
            None => ("devcontainer", vec!["--version"]),
        };
        let Some(executable) = find_executable(name) else {
            return Ok(None);
        };
        let args: Vec<_> = args.into_iter().map(OsString::from).collect();
        let available = cached_probe(
            &PROBE,
            (executable.clone(), options.container_id.clone()),
            async {
                probe_output(&executable, &args).await.is_some_and(|bytes| {
                    options.container_id.is_none()
                        || String::from_utf8_lossy(&bytes).trim() == "true"
                })
            },
        )
        .await;
        Ok(available.then_some(executable))
    }

    pub fn find_config(workspace_root: &str) -> CoreResult<Option<PathBuf>> {
        find_config(&canonical_sandbox_path(workspace_root, None)?)
    }

    pub fn wrap(
        command: &str,
        args: &[String],
        profile: &SandboxProfile,
        options: &DevContainerOptions,
        executable: Option<&Path>,
    ) -> CoreResult<SandboxLaunch> {
        validate_command(command, args)?;
        validate_policy(profile)?;
        let default = Path::new(if options.container_id.is_some() {
            "docker"
        } else {
            "devcontainer"
        });
        let policy = resolve_sandbox_profile(profile)?;
        wrap(
            command,
            args,
            &policy,
            options,
            executable.unwrap_or(default),
        )?
        .with_environment(&policy, None)
    }
}

pub(super) fn validate_policy(profile: &SandboxProfile) -> CoreResult<()> {
    // Exec uses an existing container's mounts and network.
    if profile.required.unwrap_or(false)
        || profile.mode != SandboxMode::WorkspaceWrite
        || profile.network_access != Some(NetworkAccess::Full)
        || !profile.additional_read_paths.is_empty()
        || !profile.additional_write_paths.is_empty()
        || !profile.deny_read_paths.is_empty()
    {
        return Err(CoreError::invalid_argument(
            "DevContainer requires workspace-write, full network, no host path overrides, and required disabled",
        ));
    }
    Ok(())
}

pub(super) fn wrap(
    command: &str,
    args: &[String],
    profile: &ResolvedSandboxProfile,
    options: &DevContainerOptions,
    executable: &Path,
) -> CoreResult<SandboxLaunch> {
    let cwd = &profile.workspace_root;
    let mut argv = if let Some(id) = &options.container_id {
        validate_id(id)?;
        vec!["exec".into(), "-i".into(), id.into()]
    } else {
        let config = find_config(cwd)?.ok_or_else(|| {
            CoreError::not_found("Missing DevContainer configuration in the workspace")
        })?;
        vec![
            "exec".into(),
            "--workspace-folder".into(),
            cwd.into(),
            "--config".into(),
            config.into(),
            "--".into(),
        ]
    };
    argv.push(command.into());
    argv.extend(args.iter().map(OsString::from));
    Ok(SandboxLaunch::new(
        executable,
        argv,
        cwd.clone(),
        SandboxBackend::Devcontainer,
    ))
}

fn container_env() -> BTreeMap<String, String> {
    let mut env = base_env();
    for key in [
        "HOME",
        "DOCKER_HOST",
        "DOCKER_CONTEXT",
        "DOCKER_CONFIG",
        "DOCKER_TLS_VERIFY",
        "DOCKER_CERT_PATH",
    ] {
        if let Ok(value) = std::env::var(key) {
            env.insert(key.into(), value);
        }
    }
    env
}

fn validate_id(id: &str) -> CoreResult<()> {
    let mut bytes = id.bytes();
    if !bytes
        .next()
        .is_some_and(|byte| byte.is_ascii_alphanumeric())
        || !bytes.all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
    {
        return Err(CoreError::invalid_argument(
            "Invalid DevContainer ID or name",
        ));
    }
    Ok(())
}

fn find_config(root: &Path) -> CoreResult<Option<PathBuf>> {
    static COMMENTS: OnceLock<Regex> = OnceLock::new();
    static TRAILING_COMMAS: OnceLock<Regex> = OnceLock::new();
    for relative in [".devcontainer/devcontainer.json", ".devcontainer.json"] {
        let candidate = root.join(relative);
        match fs::metadata(&candidate) {
            Ok(info) if info.is_file() => {}
            Ok(_) => continue,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => {
                return Err(io_error(
                    "Unable to inspect DevContainer configuration",
                    error,
                ));
            }
        }
        let path = canonical_sandbox_path(path_text(&candidate)?, None)?;
        if !is_within(&path, root) {
            return Err(CoreError::invalid_argument(
                "DevContainer configuration must be within the workspace",
            ));
        }
        let source = fs::read_to_string(&path)
            .map_err(|error| io_error("Unable to read DevContainer configuration", error))?;
        let comments = COMMENTS.get_or_init(|| {
            Regex::new(r#""(?:[^"\\]|\\[\s\S])*"|//[^\r\n]*|/\*[\s\S]*?\*/"#)
                .expect("valid JSONC comments pattern")
        });
        let trailing_commas = TRAILING_COMMAS.get_or_init(|| {
            Regex::new(r#""(?:[^"\\]|\\[\s\S])*"|,\s*([}\]])"#)
                .expect("valid JSONC trailing comma pattern")
        });
        let uncommented = comments.replace_all(
            source.trim_start_matches('\u{feff}'),
            |caps: &Captures<'_>| {
                if caps[0].starts_with('"') {
                    caps[0].to_owned()
                } else {
                    " ".into()
                }
            },
        );
        let json = trailing_commas.replace_all(&uncommented, |caps: &Captures<'_>| {
            caps.get(1)
                .unwrap_or_else(|| caps.get(0).expect("matched JSONC token"))
                .as_str()
                .to_owned()
        });
        if !serde_json::from_str::<serde_json::Value>(&json).is_ok_and(|value| value.is_object()) {
            return Err(CoreError::invalid_argument(format!(
                "Invalid DevContainer JSONC object in {relative}"
            )));
        }
        return Ok(Some(path));
    }
    Ok(None)
}

#[cfg(test)]
mod lifecycle_tests {
    use super::*;
    use async_trait::async_trait;
    use elo_protocol::traits::CommandOutput;
    use std::sync::Mutex;

    type Calls = Mutex<Vec<(String, Vec<String>)>>;

    #[derive(Default)]
    struct Runner(Calls);

    #[async_trait]
    impl VmCommandRunner for Runner {
        async fn run(
            &self,
            executable: &str,
            args: &[String],
            _cwd: &Path,
            _env: &BTreeMap<String, String>,
            _timeout: Duration,
        ) -> CoreResult<CommandOutput> {
            self.0
                .lock()
                .unwrap()
                .push((executable.into(), args.to_owned()));
            Ok(CommandOutput {
                exit_code: Some(0),
                stdout: b"container starting\n{\"outcome\":\"success\",\"containerId\":\"container-123\"}\n".to_vec(),
                stderr: Vec::new(),
                timed_out: false,
            })
        }
    }

    #[tokio::test]
    async fn up_stop_and_remove_pass_argv_without_shell_expansion() {
        let runner = Runner::default();
        let root = tempfile::tempdir().unwrap();
        assert!(
            DevContainerSandbox::up_with(&runner, root.path())
                .await
                .is_err()
        );
        fs::write(root.path().join(".devcontainer.json"), "{}").unwrap();
        let id = DevContainerSandbox::up_with(&runner, root.path())
            .await
            .unwrap();
        assert_eq!(id, "container-123");
        assert!(
            DevContainerSandbox::docker_with(&runner, "stop", "--invalid")
                .await
                .is_err()
        );
        DevContainerSandbox::docker_with(&runner, "stop", &id)
            .await
            .unwrap();
        DevContainerSandbox::docker_with(&runner, "rm", &id)
            .await
            .unwrap();
        let calls = runner.0.lock().unwrap();
        assert_eq!(calls[0].0, "devcontainer");
        assert_eq!(calls[0].1[0..2], ["up", "--workspace-folder"]);
        assert_eq!(calls[0].1[3], "--config");
        assert!(calls[0].1[4].ends_with("/.devcontainer.json"));
        assert_eq!(calls[1].0, "docker");
        assert_eq!(calls[1].1, ["stop", "--", "container-123"]);
        assert_eq!(calls[2].1, ["rm", "--force", "--", "container-123"]);
    }
}
