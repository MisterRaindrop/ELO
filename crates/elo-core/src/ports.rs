//! In-process adapters between the daemon's domain modules.

mod agent;
#[cfg(not(target_os = "macos"))]
mod credentials;
mod mobile;
mod terminal;
mod voice;

use std::path::Path;
use std::sync::Arc;

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::rpc::RpcRequest;
use elo_protocol::traits::{CoreModule, CredentialStoreApi};
use serde_json::Value;

pub(crate) use agent::{CoreAgentRunner, CoreAutopilotDriver, CoreBotAgentRuntime};
pub(crate) use mobile::{BoardStages, CoreMobileWorkspace, TaskCreation};
pub(crate) use terminal::CoreTerminalModule;
pub use terminal::CoreTerminals;
pub(crate) use voice::{CoreActionPort, CoreDiscussionDispatcher};

pub(crate) fn platform_credentials(_profile: &Path) -> Arc<dyn CredentialStoreApi> {
    #[cfg(target_os = "macos")]
    return Arc::new(elo_core_net::MacosSecurityCliStore::new());
    #[cfg(not(target_os = "macos"))]
    Arc::new(elo_core_net::FileSecretStore::for_profile(
        _profile,
        Arc::new(credentials::ProfileEncryption::new(_profile)),
    ))
}

async fn call(module: &dyn CoreModule, method: &str, params: Value) -> CoreResult<Value> {
    let reply = module
        .handle_rpc(RpcRequest {
            id: method.to_owned(),
            method: method.to_owned(),
            params,
            timeout_ms: None,
        })
        .await;
    match (reply.ok, reply.result, reply.error) {
        (true, Some(value), None) => Ok(value),
        (false, None, Some(error)) => Err(error),
        _ => Err(CoreError::internal("Invalid in-process RPC response")),
    }
}

fn required_str<'a>(input: &'a Value, key: &str) -> CoreResult<&'a str> {
    input[key]
        .as_str()
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| CoreError::invalid_argument(format!("Missing or invalid {key}")))
}

fn conflict(message: &str) -> CoreError {
    CoreError::new(ErrorCode::Conflict, message)
}
