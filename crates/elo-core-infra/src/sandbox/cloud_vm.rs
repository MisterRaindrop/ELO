//! Run explicitly selected workspace environment recipes and persist their lifecycle.

use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions, TryLockError};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::traits::CommandOutput;
use serde::{Deserialize, Serialize};
use time::OffsetDateTime;
use tokio::process::Command;

use crate::{io_error, process};

#[path = "cloud_vm/contract.rs"]
mod contract;
#[path = "cloud_vm/templates.rs"]
mod templates;
#[path = "cloud_vm/yaml.rs"]
mod yaml;

pub use contract::*;
pub use templates::builtin_environment_recipe_templates;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum VmLifecycleState {
    Unprovisioned,
    Creating,
    Running,
    Suspending,
    Suspended,
    Resuming,
    Destroying,
    Error,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ConnectionInfo {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ssh_host: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ssh_user: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ssh_port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub container_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub serve_url: Option<String>,
}

pub fn parse_connection_receipt(
    stdout: &[u8],
    connection: EnvironmentConnection,
) -> CoreResult<ConnectionInfo> {
    // Provider logs can precede the receipt. Use the last nonblank line.
    let receipt = last_nonblank_line(stdout)
        .and_then(|line| serde_json::from_slice::<ConnectionInfo>(line).ok())
        .ok_or_else(|| {
            CoreError::invalid_argument("Expected a single-line JSON connection receipt")
        })?;
    let valid_address = |address: &str| {
        !address.is_empty()
            && !address.starts_with('-')
            && !address
                .chars()
                .any(|ch| ch.is_control() || ch.is_whitespace())
    };
    let valid = match connection {
        EnvironmentConnection::DockerExec => receipt.container_id.is_some(),
        EnvironmentConnection::Ssh => receipt.ssh_host.is_some(),
        EnvironmentConnection::EloServe => receipt.serve_url.is_some(),
    } && receipt
        .container_id
        .as_deref()
        .is_none_or(|id| super::validate_id(id).is_ok())
        && receipt.ssh_host.as_deref().is_none_or(|host| {
            valid_address(host)
                && host
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b".-_:%[]".contains(&byte))
        })
        && receipt.ssh_user.as_deref().is_none_or(|user| {
            valid_address(user)
                && user
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
        })
        && receipt.ssh_port != Some(0)
        && receipt.serve_url.as_deref().is_none_or(|url| {
            let authority = url
                .strip_prefix("https://")
                .or_else(|| url.strip_prefix("http://"))
                .and_then(|rest| rest.split('/').next());
            valid_address(url)
                && !url.contains(['\\', '?', '#'])
                && authority.is_some_and(|host| valid_address(host) && !host.contains('@'))
        });
    if !valid {
        return Err(CoreError::invalid_argument(
            "Connection receipt has invalid or missing connection fields",
        ));
    }
    Ok(receipt)
}

fn last_nonblank_line(stdout: &[u8]) -> Option<&[u8]> {
    stdout
        .rsplit(|byte| *byte == b'\n')
        .find(|line| !line.iter().all(u8::is_ascii_whitespace))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceEnvironmentRecord {
    pub workspace_id: String,
    pub recipe_id: String,
    pub provider: EnvironmentProvider,
    pub state: VmLifecycleState,
    pub connection_info: ConnectionInfo,
    /// Unix milliseconds.
    pub last_activity_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    /// Unix milliseconds.
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceEnvironmentPaths {
    pub repo_root: PathBuf,
    pub worktree_path: PathBuf,
    pub branch: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredEnvironment {
    #[serde(flatten)]
    record: WorkspaceEnvironmentRecord,
    recipe: EnvironmentRecipe,
    paths: WorkspaceEnvironmentPaths,
    cleanup_required: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EnvironmentDiagnostic {
    pub check: String,
    pub passed: bool,
    pub message: String,
}

#[async_trait]
pub trait VmCommandRunner: Send + Sync {
    async fn run(
        &self,
        executable: &str,
        args: &[String],
        cwd: &Path,
        env: &BTreeMap<String, String>,
        timeout: Duration,
    ) -> CoreResult<CommandOutput>;
}

#[derive(Debug, Clone, Copy, Default)]
pub struct LocalVmCommandRunner;

#[async_trait]
impl VmCommandRunner for LocalVmCommandRunner {
    async fn run(
        &self,
        executable: &str,
        args: &[String],
        cwd: &Path,
        env: &BTreeMap<String, String>,
        timeout: Duration,
    ) -> CoreResult<CommandOutput> {
        let mut command = Command::new(executable);
        command.args(args).current_dir(cwd).env_clear().envs(env);
        process::run(&mut command, None, Some(timeout)).await
    }
}

pub struct CloudVmManager<R = LocalVmCommandRunner> {
    state_dir: PathBuf,
    runner: Arc<R>,
}

impl<R: VmCommandRunner + 'static> CloudVmManager<R> {
    pub fn new(state_dir: impl Into<PathBuf>, runner: R) -> Self {
        Self {
            state_dir: state_dir.into(),
            runner: Arc::new(runner),
        }
    }

    pub async fn doctor(&self, recipe: &EnvironmentRecipe) -> Vec<EnvironmentDiagnostic> {
        if let Err(error) = recipe.validate() {
            return vec![diagnostic("recipe", Err(error))];
        }
        let result = if let Some(command) = &recipe.lifecycle.doctor {
            self.run_shell(command, Path::new("."), BTreeMap::new())
                .await
                .and_then(|output| check_output(&output))
        } else {
            let (cli, arg) = match recipe.provider {
                EnvironmentProvider::Docker => ("docker", "--version"),
                EnvironmentProvider::Devcontainer => ("devcontainer", "--version"),
                EnvironmentProvider::Modal => ("modal", "--version"),
                EnvironmentProvider::Fly => ("flyctl", "version"),
                EnvironmentProvider::Ssh => ("ssh", "-V"),
                EnvironmentProvider::Custom => return vec![diagnostic("recipe", Ok(()))],
            };
            return vec![diagnostic(
                cli,
                self.run_checked(cli, &[arg.into()], Path::new("."), &base_env(), 10)
                    .await
                    .map(|_| ()),
            )];
        };
        vec![diagnostic("doctor", result)]
    }

    pub fn record(&self, workspace_id: &str) -> CoreResult<Option<WorkspaceEnvironmentRecord>> {
        Ok(self.load(workspace_id)?.map(|stored| stored.record))
    }

    pub fn note_activity(&self, workspace_id: &str) -> CoreResult<WorkspaceEnvironmentRecord> {
        let _lock = self.lock(workspace_id)?;
        let mut stored = self.load_required(workspace_id)?;
        stored.record.last_activity_at = now_ms();
        self.save(&mut stored)?;
        Ok(stored.record)
    }

    pub async fn create(
        &self,
        workspace_id: &str,
        repo_root: &Path,
        recipe: &EnvironmentRecipe,
    ) -> CoreResult<WorkspaceEnvironmentRecord> {
        recipe.validate()?;
        let args = [
            "symbolic-ref".into(),
            "--quiet".into(),
            "--short".into(),
            "HEAD".into(),
        ];
        let branch = self
            .run_checked("git", &args, repo_root, &base_env(), 5)
            .await
            .ok()
            .and_then(|output| String::from_utf8(output).ok())
            .map(|branch| branch.trim().to_owned())
            .unwrap_or_default();
        self.create_in_worktree(
            workspace_id,
            WorkspaceEnvironmentPaths {
                repo_root: repo_root.to_owned(),
                worktree_path: repo_root.to_owned(),
                branch,
            },
            recipe,
        )
        .await
    }

    pub async fn create_in_worktree(
        &self,
        workspace_id: &str,
        paths: WorkspaceEnvironmentPaths,
        recipe: &EnvironmentRecipe,
    ) -> CoreResult<WorkspaceEnvironmentRecord> {
        let manager = self.worker();
        let workspace_id = workspace_id.to_owned();
        let recipe = recipe.clone();
        // Keep the lock and rollback alive if the requesting client disconnects.
        tokio::spawn(async move { manager.provision(&workspace_id, paths, &recipe).await })
            .await
            .map_err(|error| CoreError::internal(format!("Environment worker failed: {error}")))?
    }

    async fn provision(
        &self,
        workspace_id: &str,
        paths: WorkspaceEnvironmentPaths,
        recipe: &EnvironmentRecipe,
    ) -> CoreResult<WorkspaceEnvironmentRecord> {
        recipe.validate()?;
        let _lock = self.lock(workspace_id)?;
        if let Some(stored) = self.load(workspace_id)?
            && stored.record.state != VmLifecycleState::Unprovisioned
            && !(stored.record.state == VmLifecycleState::Error && !stored.cleanup_required)
        {
            return Err(invalid_transition("create", stored.record.state));
        }
        // Validate all injected values before changing the record.
        path_value(&paths.repo_root)?;
        path_value(&paths.worktree_path)?;
        if paths.branch.chars().any(char::is_control) {
            return Err(CoreError::invalid_argument("Invalid workspace branch"));
        }
        let now = now_ms();
        let mut stored = StoredEnvironment {
            record: WorkspaceEnvironmentRecord {
                workspace_id: workspace_id.to_owned(),
                recipe_id: recipe.id.clone(),
                provider: recipe.provider,
                state: VmLifecycleState::Creating,
                connection_info: ConnectionInfo::default(),
                last_activity_at: now,
                last_error: None,
                updated_at: now,
            },
            recipe: recipe.clone(),
            paths,
            cleanup_required: true,
        };
        self.save(&mut stored)?;

        let result = match self.run_lifecycle(&stored, &recipe.lifecycle.create).await {
            Ok(output) => {
                let receipt = parse_connection_receipt(&output.stdout, recipe.connection);
                if let Ok(info) = &receipt {
                    stored.record.connection_info = info.clone();
                }
                check_output(&output).and(receipt)
            }
            Err(error) => Err(error),
        };
        let failure = match result {
            Ok(info) => {
                stored.record.connection_info = info;
                stored.record.state = VmLifecycleState::Running;
                stored.record.last_activity_at = now_ms();
                match self.save(&mut stored) {
                    Ok(()) => return Ok(stored.record),
                    Err(error) => error,
                }
            }
            Err(error) => error,
        };

        let cleanup = self
            .run_lifecycle(&stored, &recipe.lifecycle.destroy)
            .await
            .and_then(|output| check_output(&output));
        let note = match cleanup {
            Ok(()) => {
                stored.cleanup_required = false;
                stored.record.connection_info = ConnectionInfo::default();
                failure.message.clone()
            }
            Err(error) => format!("{}; cleanup failed: {}", failure.message, error.message),
        };
        self.fail(&mut stored, CoreError::new(failure.code, note))
    }

    pub async fn suspend(&self, workspace_id: &str) -> CoreResult<WorkspaceEnvironmentRecord> {
        self.transition(workspace_id, LifecycleAction::Suspend)
            .await
    }

    pub async fn resume(&self, workspace_id: &str) -> CoreResult<WorkspaceEnvironmentRecord> {
        self.transition(workspace_id, LifecycleAction::Resume).await
    }

    pub async fn destroy(&self, workspace_id: &str) -> CoreResult<WorkspaceEnvironmentRecord> {
        self.transition(workspace_id, LifecycleAction::Destroy)
            .await
    }

    async fn transition(
        &self,
        workspace_id: &str,
        action: LifecycleAction,
    ) -> CoreResult<WorkspaceEnvironmentRecord> {
        let manager = self.worker();
        let workspace_id = workspace_id.to_owned();
        tokio::spawn(async move { manager.run_transition(&workspace_id, action).await })
            .await
            .map_err(|error| CoreError::internal(format!("Environment worker failed: {error}")))?
    }

    fn worker(&self) -> Self {
        Self {
            state_dir: self.state_dir.clone(),
            runner: self.runner.clone(),
        }
    }

    async fn run_transition(
        &self,
        workspace_id: &str,
        action: LifecycleAction,
    ) -> CoreResult<WorkspaceEnvironmentRecord> {
        use VmLifecycleState::*;
        let _lock = self.lock(workspace_id)?;
        let mut stored = self.load_required(workspace_id)?;
        let state = stored.record.state;
        let (command, intermediate, target) = match action {
            LifecycleAction::Suspend if state == Running => (
                stored.recipe.lifecycle.suspend.as_ref(),
                Suspending,
                Suspended,
            ),
            LifecycleAction::Resume if state == Suspended => {
                (stored.recipe.lifecycle.resume.as_ref(), Resuming, Running)
            }
            LifecycleAction::Destroy if state == Unprovisioned => return Ok(stored.record),
            LifecycleAction::Destroy => (
                Some(&stored.recipe.lifecycle.destroy),
                Destroying,
                Unprovisioned,
            ),
            _ => return Err(invalid_transition(action.name(), state)),
        };
        let command = command.cloned().ok_or_else(|| {
            CoreError::new(
                ErrorCode::Unavailable,
                format!("Recipe does not support {}", action.name()),
            )
        })?;
        let run_command = action != LifecycleAction::Destroy || stored.cleanup_required;
        stored.record.state = intermediate;
        stored.record.last_error = None;
        self.save(&mut stored)?;

        if run_command {
            let result = self
                .run_lifecycle(&stored, &command)
                .await
                .and_then(|output| {
                    check_output(&output)?;
                    Ok(output.stdout)
                });
            match result {
                Err(error) => return self.fail(&mut stored, error),
                Ok(stdout)
                    if action == LifecycleAction::Resume
                        && last_nonblank_line(&stdout).and_then(|line| {
                            line.iter().find(|byte| !byte.is_ascii_whitespace())
                        }) == Some(&b'{') =>
                {
                    // A resume may return a replacement endpoint, for instance a new tunnel URL.
                    match parse_connection_receipt(&stdout, stored.recipe.connection) {
                        Ok(info) => stored.record.connection_info = info,
                        Err(error) => return self.fail(&mut stored, error),
                    }
                }
                Ok(_) => {}
            }
        }
        stored.record.state = target;
        if target == Unprovisioned {
            stored.record.connection_info = ConnectionInfo::default();
            stored.cleanup_required = false;
        } else if target == Running {
            stored.record.last_activity_at = now_ms();
        }
        self.save(&mut stored)?;
        Ok(stored.record)
    }

    async fn run_lifecycle(
        &self,
        stored: &StoredEnvironment,
        command: &LifecycleCommand,
    ) -> CoreResult<CommandOutput> {
        let record = &stored.record;
        let mut env = BTreeMap::from([
            ("ELO_WORKSPACE_ID".into(), record.workspace_id.clone()),
            ("ELO_REPO_ROOT".into(), path_value(&stored.paths.repo_root)?),
            (
                "ELO_WORKTREE_PATH".into(),
                path_value(&stored.paths.worktree_path)?,
            ),
            ("ELO_BRANCH".into(), stored.paths.branch.clone()),
        ]);
        let info = &record.connection_info;
        for (name, value) in [
            ("ELO_CONTAINER_ID", info.container_id.clone()),
            ("ELO_SSH_HOST", info.ssh_host.clone()),
            ("ELO_SSH_USER", info.ssh_user.clone()),
            ("ELO_SSH_PORT", info.ssh_port.map(|port| port.to_string())),
            ("ELO_SERVE_URL", info.serve_url.clone()),
        ] {
            env.insert(name.into(), value.unwrap_or_default());
        }
        self.run_shell(command, &stored.paths.repo_root, env).await
    }

    async fn run_shell(
        &self,
        command: &LifecycleCommand,
        cwd: &Path,
        injected: BTreeMap<String, String>,
    ) -> CoreResult<CommandOutput> {
        command.validate()?;
        let mut env = base_env();
        for name in command.env_allowlist() {
            if let Ok(value) = std::env::var(name) {
                env.insert(name.clone(), value);
            }
        }
        env.extend(injected);
        self.runner
            .run(
                "sh",
                &["-c".into(), command.script().into()],
                cwd,
                &env,
                Duration::from_secs(command.timeout_seconds()),
            )
            .await
    }

    async fn run_checked(
        &self,
        executable: &str,
        args: &[String],
        cwd: &Path,
        env: &BTreeMap<String, String>,
        timeout_seconds: u64,
    ) -> CoreResult<Vec<u8>> {
        let output = self
            .runner
            .run(
                executable,
                args,
                cwd,
                env,
                Duration::from_secs(timeout_seconds),
            )
            .await?;
        check_output(&output)?;
        Ok(output.stdout)
    }

    fn fail<T>(&self, stored: &mut StoredEnvironment, error: CoreError) -> CoreResult<T> {
        stored.record.state = VmLifecycleState::Error;
        stored.record.last_error = Some(error.message.clone());
        self.save(stored)?;
        Err(error)
    }

    fn load_required(&self, workspace_id: &str) -> CoreResult<StoredEnvironment> {
        self.load(workspace_id)?
            .ok_or_else(|| CoreError::not_found("Workspace has no provisioned environment"))
    }

    fn load(&self, workspace_id: &str) -> CoreResult<Option<StoredEnvironment>> {
        let path = self.path(workspace_id, "json")?;
        match fs::read(path) {
            Ok(data) => {
                let stored: StoredEnvironment = serde_json::from_slice(&data)
                    .map_err(|_| CoreError::internal("Invalid persisted workspace environment"))?;
                if stored.record.workspace_id != workspace_id
                    || stored.record.recipe_id != stored.recipe.id
                {
                    return Err(CoreError::internal(
                        "Persisted workspace environment identity mismatch",
                    ));
                }
                Ok(Some(stored))
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(io_error("Unable to read workspace environment", error)),
        }
    }

    fn save(&self, stored: &mut StoredEnvironment) -> CoreResult<()> {
        stored.record.updated_at = now_ms();
        let path = self.path(&stored.record.workspace_id, "json")?;
        let staging = tempfile::NamedTempFile::new_in(&self.state_dir)
            .map_err(|error| io_error("Unable to stage workspace environment", error))?;
        serde_json::to_writer(staging.as_file(), stored)
            .map_err(|_| CoreError::internal("Unable to serialize workspace environment"))?;
        staging
            .as_file()
            .sync_all()
            .map_err(|error| io_error("Unable to sync workspace environment", error))?;
        staging
            .persist(path)
            .map_err(|error| io_error("Unable to publish workspace environment", error.error))?;
        Ok(())
    }

    fn lock(&self, workspace_id: &str) -> CoreResult<File> {
        let path = self.path(workspace_id, "lock")?;
        fs::create_dir_all(&self.state_dir)
            .map_err(|error| io_error("Unable to create environment state directory", error))?;
        // Keep the lock file in place so independent managers always lock the same inode.
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(path)
            .map_err(|error| io_error("Unable to open workspace environment lock", error))?;
        match lock.try_lock() {
            Ok(()) => Ok(lock),
            Err(TryLockError::WouldBlock) => Err(CoreError::retryable(
                ErrorCode::Conflict,
                "Environment lifecycle operation in progress",
            )),
            Err(TryLockError::Error(error)) => {
                Err(io_error("Unable to lock workspace environment", error))
            }
        }
    }

    fn path(&self, workspace_id: &str, extension: &str) -> CoreResult<PathBuf> {
        if workspace_id.len() > 120 || super::validate_id(workspace_id).is_err() {
            return Err(CoreError::invalid_argument(
                "Invalid environment workspace ID",
            ));
        }
        // Use case-independent file names with distinct encodings for case-sensitive IDs.
        let name: String = workspace_id
            .bytes()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        Ok(self.state_dir.join(format!("{name}.{extension}")))
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum LifecycleAction {
    Suspend,
    Resume,
    Destroy,
}

impl LifecycleAction {
    fn name(self) -> &'static str {
        match self {
            Self::Suspend => "suspend",
            Self::Resume => "resume",
            Self::Destroy => "destroy",
        }
    }
}

fn diagnostic(check: &str, result: CoreResult<()>) -> EnvironmentDiagnostic {
    EnvironmentDiagnostic {
        check: check.into(),
        passed: result.is_ok(),
        message: result
            .err()
            .map_or_else(|| "OK".into(), |error| error.message),
    }
}

pub(super) fn check_output(output: &CommandOutput) -> CoreResult<()> {
    if output.timed_out {
        return Err(CoreError::retryable(
            ErrorCode::Timeout,
            "Environment command timed out",
        ));
    }
    match output.exit_code {
        Some(0) => Ok(()),
        Some(code) => Err(CoreError::new(
            ErrorCode::Unavailable,
            format!("Environment command exited with status {code}"),
        )),
        None => Err(CoreError::new(
            ErrorCode::Unavailable,
            "Environment command was terminated",
        )),
    }
}

fn invalid_transition(action: &str, state: VmLifecycleState) -> CoreError {
    CoreError::new(
        ErrorCode::Conflict,
        format!("Cannot {action} an environment in state {state:?}"),
    )
}

fn path_value(path: &Path) -> CoreResult<String> {
    path.to_str()
        .filter(|value| !value.is_empty() && !value.chars().any(char::is_control))
        .map(str::to_owned)
        .ok_or_else(|| CoreError::invalid_argument("Invalid environment workspace path"))
}

fn now_ms() -> i64 {
    (OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64
}

pub(super) fn base_env() -> BTreeMap<String, String> {
    ["PATH", "SystemRoot"]
        .into_iter()
        .filter_map(|name| std::env::var(name).ok().map(|value| (name.into(), value)))
        .collect()
}

#[cfg(test)]
#[path = "cloud_vm/tests.rs"]
mod tests;
