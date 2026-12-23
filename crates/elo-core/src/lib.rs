//! The profile-scoped composition root for the ELO Core daemon.

mod core_db_module;
mod devices_module;
mod ports;
pub mod serve;
mod wiring;

#[cfg(test)]
#[path = "../tests/support/mod.rs"]
mod test_support;

use std::future::Future;
use std::io;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;

use elo_autopilot::engine::AutopilotDriver;
use elo_bots::supervisor::BotAgentRuntime;
use elo_core_net::{DualHttpClientPool, DualProxyConfig};
use elo_core_runtime::lifecycle::{CoreRuntime, Lifecycle, profile_runtime_dir};
use elo_core_runtime::router::Router;
use elo_protocol::ELO_CORE_PROTOCOL_VERSION;
use elo_protocol::domain::DomainId;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::rpc::WindowCapability;
use elo_protocol::traits::CredentialStoreApi;
use elo_voice_control::action_broker::ActionPort;
use elo_voice_control::discussion_runner::DiscussionDispatcher;
use serde_json::{Value, json};

pub use ports::CoreTerminals;

pub const CRATE_NAME: &str = "elo-core";
pub const CORE_VERSION: &str = env!("CARGO_PKG_VERSION");

pub const DOMAINS: [DomainId; 14] = [
    DomainId::CoreDb,
    DomainId::Knowledge,
    DomainId::Worktrees,
    DomainId::CliUpdate,
    DomainId::Search,
    DomainId::UsageStats,
    DomainId::AgentHub,
    DomainId::TerminalDelivery,
    DomainId::Bots,
    DomainId::ConnectorsMcp,
    DomainId::Autopilot,
    DomainId::Agents,
    DomainId::Mobile,
    DomainId::VoiceControl,
];

pub fn capabilities() -> Value {
    json!({
        "protocolVersion": ELO_CORE_PROTOCOL_VERSION,
        "coreVersion": CORE_VERSION,
        "domains": DOMAINS,
    })
}

#[derive(Default)]
pub struct EloCoreConfig {
    /// Electron's userData directory. The default is the platform's ELO profile.
    pub profile_dir: Option<PathBuf>,
    /// Explicit runtime directory, mutually exclusive with `profile_dir`.
    /// A directory named `core-runtime` uses its parent as the profile.
    /// Any other directory also serves as the profile.
    pub runtime_dir: Option<PathBuf>,
    pub home_dir: Option<PathBuf>,
    /// Override the profile's stored proxy settings.
    pub proxy: Option<DualProxyConfig>,
    /// Host-provided platform credentials, for example a FileSecretStore backed by safeStorage.
    pub credentials: Option<Arc<dyn CredentialStoreApi>>,
    /// The legacy Knowledge key preserves redaction fingerprints during migration.
    pub knowledge_redaction_key: Option<String>,
    pub autopilot_driver: Option<Arc<dyn AutopilotDriver>>,
    pub bot_agent_runtime: Option<Arc<dyn BotAgentRuntime>>,
    pub voice_dispatcher: Option<Arc<dyn DiscussionDispatcher>>,
    /// Enable the headless gateway adapters while keeping the IPC daemon defaults.
    pub headless: bool,
    pub voice_actions: Option<Arc<dyn ActionPort>>,
    #[cfg(test)]
    agent_command_runner: Option<Arc<dyn elo_protocol::traits::RemoteCommandRunnerApi>>,
}

impl EloCoreConfig {
    fn directories(&self) -> CoreResult<(PathBuf, PathBuf)> {
        let runtime = match &self.runtime_dir {
            Some(_) if self.profile_dir.is_some() => {
                return Err(CoreError::invalid_argument(
                    "profile_dir and runtime_dir are mutually exclusive",
                ));
            }
            Some(path) => std::path::absolute(path),
            None => profile_runtime_dir(self.profile_dir.as_deref()),
        }
        .map_err(io_error)?;
        let profile = if runtime.ends_with("core-runtime") {
            runtime
                .parent()
                .expect("absolute runtime directory has a parent")
        } else {
            &runtime
        };
        Ok((profile.to_path_buf(), runtime))
    }
}

pub struct EloCoreApp {
    pub router: Arc<Router>,
    pub http: DualHttpClientPool,
    pub terminals: CoreTerminals,
    pub(crate) mobile: elo_mobile::MobileServer,
    pub(crate) connectors: Arc<elo_connectors_mcp::ConnectorsMcpModule>,
    pub(crate) secrets: Option<Arc<serve::SecretBroker>>,
}

pub struct AssembledCore {
    pub app: EloCoreApp,
    pub runtime: CoreRuntime,
}

impl AssembledCore {
    pub fn lifecycle(&self) -> Lifecycle {
        self.runtime.lifecycle()
    }

    /// Serves the profile endpoint and shuts down all mounted domains after retirement.
    pub async fn serve(self) -> CoreResult<()> {
        self.runtime.serve(self.app.router.clone()).await
    }
}

pub async fn assemble(config: EloCoreConfig) -> CoreResult<AssembledCore> {
    let (profile_dir, runtime_dir) = config.directories()?;
    let runtime = CoreRuntime::bind(&runtime_dir, CORE_VERSION)?;
    let app = wiring::build(
        config,
        &profile_dir,
        &runtime_dir,
        &runtime.record().instance_id,
        Arc::new(runtime.shell_services()),
        || {
            // Derive a fresh secret from the runtime's OS-backed generator.
            // Revoke this temporary token before persisting it as a redaction key.
            let token = runtime.issue_capability_token(WindowCapability::PluginGuest)?;
            runtime.revoke_capability_token(&token);
            Ok(token.to_hex())
        },
    )
    .await?
    .app;
    Ok(AssembledCore { app, runtime })
}

type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

fn io_error(error: io::Error) -> CoreError {
    CoreError::new(ErrorCode::IoError, error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_profile_and_explicit_runtime_directories() {
        let temp = tempfile::tempdir().unwrap();
        let profile = temp.path().join("profile");
        let runtime = profile.join("core-runtime");
        let config = EloCoreConfig {
            profile_dir: Some(profile.clone()),
            ..Default::default()
        };
        assert_eq!(
            config.directories().unwrap(),
            (profile.clone(), runtime.clone())
        );

        let mut config = EloCoreConfig {
            runtime_dir: Some(runtime.clone()),
            ..Default::default()
        };
        assert_eq!(config.directories().unwrap(), (profile.clone(), runtime));

        let standalone = temp.path().join("standalone");
        config.runtime_dir = Some(standalone.clone());
        assert_eq!(
            config.directories().unwrap(),
            (standalone.clone(), standalone)
        );

        config.profile_dir = Some(profile);
        assert_eq!(
            config.directories().unwrap_err().code,
            ErrorCode::InvalidArgument
        );
    }
}
