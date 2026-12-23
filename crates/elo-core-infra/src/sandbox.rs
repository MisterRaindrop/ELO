//! Resolve sandbox policy and launch a supported OS or container backend.

mod bubblewrap;
mod devcontainer;
mod profile;
mod seatbelt;

pub use bubblewrap::BubblewrapSandbox;
pub use devcontainer::{DevContainerOptions, DevContainerSandbox};
pub use elo_protocol::contract::{NetworkAccess, SandboxBackend, SandboxMode, SandboxProfile};
pub use profile::{
    DEFAULT_DENIED_PATHS, ResolvedSandboxProfile, canonical_sandbox_path, escape_sbpl_string,
    filter_sandbox_env, resolve_sandbox_profile,
};
pub use seatbelt::SeatbeltSandbox;

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::fmt;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::traits::CommandOutput;
use tokio::process::Command;
use tokio::sync::Mutex;

use crate::process;

pub struct SandboxLaunch {
    pub executable: PathBuf,
    pub args: Vec<OsString>,
    pub cwd: PathBuf,
    pub env: BTreeMap<String, String>,
    pub backend: SandboxBackend,
    pub fallback_reason: Option<String>,
    pub temp_directory: Option<PathBuf>,
    // Keep private temporary directories and seccomp files alive through command exit.
    resources: Option<tempfile::TempDir>,
}

impl fmt::Debug for SandboxLaunch {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SandboxLaunch")
            .field("executable", &self.executable)
            .field("argument_count", &self.args.len())
            .field("cwd", &self.cwd)
            .field("backend", &self.backend)
            .field("fallback_reason", &self.fallback_reason)
            .finish_non_exhaustive()
    }
}

impl SandboxLaunch {
    fn new(
        executable: impl Into<PathBuf>,
        args: Vec<OsString>,
        cwd: PathBuf,
        backend: SandboxBackend,
    ) -> Self {
        Self {
            executable: executable.into(),
            args,
            cwd,
            backend,
            env: BTreeMap::new(),
            fallback_reason: None,
            temp_directory: None,
            resources: None,
        }
    }

    fn with_environment(
        mut self,
        policy: &ResolvedSandboxProfile,
        env: Option<&BTreeMap<String, String>>,
    ) -> CoreResult<Self> {
        let inherited;
        let env = match env {
            Some(env) => env,
            None => {
                inherited = std::env::vars_os()
                    .filter_map(|(key, value)| {
                        Some((key.into_string().ok()?, value.into_string().ok()?))
                    })
                    .collect();
                &inherited
            }
        };
        let allowlist = policy.env_allowlist.as_deref();
        self.env = filter_sandbox_env(env, allowlist);
        if allowlist.is_none_or(|keys| keys.iter().any(|key| key == "TMPDIR")) {
            if let Some(temp_directory) = &self.temp_directory {
                self.env
                    .insert("TMPDIR".into(), profile::path_text(temp_directory)?.into());
            } else if self.backend == SandboxBackend::Bubblewrap {
                self.env.insert("TMPDIR".into(), "/tmp".into());
            }
        }
        Ok(self)
    }

    /// Prepare the command with an exact environment. Keep this launch alive
    /// through child exit to retain any resources referenced by its arguments.
    pub fn command(&self) -> Command {
        let mut command = Command::new(&self.executable);
        command
            .args(&self.args)
            .current_dir(&self.cwd)
            .env_clear()
            .envs(&self.env);
        command
    }

    pub async fn run(&self, stdin: Option<&[u8]>, timeout: Duration) -> CoreResult<CommandOutput> {
        process::run(&mut self.command(), stdin, Some(timeout)).await
    }
}

#[derive(Debug, Clone, Default)]
pub struct SandboxOptions {
    pub devcontainer: DevContainerOptions,
    /// Environment supplied to the wrapped host process. Defaults to the launcher environment.
    pub env: Option<BTreeMap<String, String>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SandboxCapabilities {
    pub platform: &'static str,
    pub seatbelt: bool,
    pub bubblewrap: bool,
    pub devcontainer: bool,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct SandboxManager;

impl SandboxManager {
    pub fn new() -> Self {
        Self
    }

    pub async fn detect_capabilities(
        &self,
        devcontainer: &DevContainerOptions,
    ) -> CoreResult<SandboxCapabilities> {
        let (seatbelt, bubblewrap, devcontainer) = tokio::join!(
            SeatbeltSandbox::probe(),
            BubblewrapSandbox::probe(NetworkAccess::None),
            DevContainerSandbox::probe(devcontainer),
        );
        Ok(SandboxCapabilities {
            platform: std::env::consts::OS,
            seatbelt,
            bubblewrap: bubblewrap.is_some(),
            devcontainer: devcontainer?.is_some(),
        })
    }

    pub async fn wrap_command(
        &self,
        executable: &str,
        args: &[String],
        profile: &SandboxProfile,
        options: &SandboxOptions,
    ) -> CoreResult<SandboxLaunch> {
        validate_command(executable, args)?;
        let policy = resolve_sandbox_profile(profile)?;
        let requested = if policy.mode == SandboxMode::Off {
            SandboxBackend::None
        } else {
            policy.backend
        };
        if requested == SandboxBackend::None && policy.required {
            return Err(CoreError::invalid_argument(
                "Sandbox is required but disabled by policy",
            ));
        }
        if requested == SandboxBackend::Devcontainer {
            devcontainer::validate_policy(profile)?;
        }

        let launch = match requested {
            SandboxBackend::None => unwrapped(executable, args, &policy),
            SandboxBackend::Devcontainer => {
                let backend = DevContainerSandbox::probe(&options.devcontainer)
                    .await?
                    .ok_or_else(|| unavailable(requested))?;
                devcontainer::wrap(executable, args, &policy, &options.devcontainer, &backend)?
            }
            SandboxBackend::Auto | SandboxBackend::Seatbelt if SeatbeltSandbox::probe().await => {
                seatbelt::wrap(executable, args, &policy)?
            }
            SandboxBackend::Auto | SandboxBackend::Bubblewrap => {
                if let Some(backend) = BubblewrapSandbox::probe(policy.network_access).await {
                    bubblewrap::wrap(executable, args, &policy, &backend)?
                } else if requested == SandboxBackend::Auto && !policy.required {
                    let mut launch = unwrapped(executable, args, &policy);
                    let reason = unavailable(requested).message;
                    tracing::debug!(%reason, "Launching without an OS sandbox");
                    launch.fallback_reason = Some(reason);
                    launch
                } else {
                    return Err(unavailable(requested));
                }
            }
            SandboxBackend::Seatbelt => return Err(unavailable(requested)),
        };
        launch.with_environment(&policy, options.env.as_ref())
    }
}

fn unwrapped(executable: &str, args: &[String], policy: &ResolvedSandboxProfile) -> SandboxLaunch {
    SandboxLaunch::new(
        executable,
        args.iter().map(Into::into).collect(),
        policy.workspace_root.clone(),
        SandboxBackend::None,
    )
}

fn unavailable(backend: SandboxBackend) -> CoreError {
    let backend = match backend {
        SandboxBackend::Auto => "auto",
        SandboxBackend::Seatbelt => "seatbelt",
        SandboxBackend::Bubblewrap => "bubblewrap",
        SandboxBackend::Devcontainer => "devcontainer",
        SandboxBackend::None => "none",
    };
    CoreError::new(
        ErrorCode::Unavailable,
        format!("No compatible OS sandbox backend is available for {backend}"),
    )
}

fn validate_command(command: &str, args: &[String]) -> CoreResult<()> {
    if command.is_empty()
        || command.starts_with('-')
        || command.contains('\0')
        || args.iter().any(|arg| arg.contains('\0'))
    {
        return Err(CoreError::invalid_argument(
            "Invalid sandbox command or argument",
        ));
    }
    Ok(())
}

async fn probe_output(executable: &Path, args: &[OsString]) -> Option<Vec<u8>> {
    let mut command = Command::new(executable);
    command.args(args);
    let output = process::run(&mut command, None, Some(Duration::from_secs(2)))
        .await
        .ok()?;
    (output.exit_code == Some(0) && !output.timed_out).then_some(output.stdout)
}

struct RecentProbe<K> {
    key: K,
    until: Instant,
    supported: bool,
}

type ProbeCache<K> = Mutex<Option<RecentProbe<K>>>;

/// Reuse a recent probe and let concurrent callers share the in-flight result.
async fn cached_probe<K: PartialEq>(
    cache: &ProbeCache<K>,
    key: K,
    probe: impl Future<Output = bool>,
) -> bool {
    let mut cached = cache.lock().await;
    let now = Instant::now();
    if let Some(entry) = &*cached {
        if entry.key == key && now < entry.until {
            return entry.supported;
        }
    }
    let supported = probe.await;
    *cached = Some(RecentProbe {
        key,
        until: now + Duration::from_secs(5),
        supported,
    });
    supported
}

fn find_executable(name: &str) -> Option<PathBuf> {
    #[cfg(windows)]
    let extensions = &[".exe", ".cmd", ".bat"];
    #[cfg(not(windows))]
    let extensions = &[""];
    std::env::split_paths(&std::env::var_os("PATH")?)
        .filter(|directory| directory.is_absolute())
        .flat_map(|directory| {
            extensions
                .iter()
                .map(move |extension| directory.join(format!("{name}{extension}")))
        })
        .find(|path| {
            let Ok(info) = path.metadata() else {
                return false;
            };
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if info.permissions().mode() & 0o111 == 0 {
                    return false;
                }
            }
            info.is_file()
        })
}

fn private_temp_directory(prefix: &str, root: &Path) -> std::io::Result<tempfile::TempDir> {
    let mut builder = tempfile::Builder::new();
    builder.prefix(prefix);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    builder.tempdir_in(root)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn probes_cache_failures_and_invalidate_on_key_changes() {
        let cache = ProbeCache::new(None);
        assert!(!cached_probe(&cache, "first", async { false }).await);
        assert!(!cached_probe(&cache, "first", async { panic!("probe must be cached") }).await);
        assert!(cached_probe(&cache, "second", async { true }).await);
    }
}
