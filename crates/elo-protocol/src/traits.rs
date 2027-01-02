use std::collections::BTreeMap;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::domain::DomainId;
use crate::error::{CoreError, CoreResult, ErrorCode};
use crate::rpc::{RpcRequest, RpcResponse};
use crate::snapshot::HostRecord;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandRequest {
    pub host_id: String,
    pub executable: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub env: BTreeMap<String, String>,
    pub stdin: Option<Vec<u8>>,
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandOutput {
    pub exit_code: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub timed_out: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteEntry {
    pub path: String,
    pub size: u64,
    pub mtime_ms: i64,
    pub inode: Option<u64>,
    pub is_dir: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteReadResult {
    pub data: String,
    pub bytes_read: u64,
    pub size: u64,
    pub mtime_ms: i64,
    pub inode: Option<u64>,
    pub eof: bool,
}

#[async_trait]
pub trait HostStoreApi: Send + Sync {
    async fn list_hosts(&self) -> CoreResult<Vec<HostRecord>>;
    async fn get_host(&self, host_id: &str) -> CoreResult<Option<HostRecord>>;
    async fn save_host(&self, host: HostRecord) -> CoreResult<HostRecord>;
    async fn remove_host(&self, host_id: &str) -> CoreResult<bool>;
}

/// Synchronous, nonblocking consumer. Chunks may split UTF-8 and records.
pub type StdoutSink<'a> = &'a mut (dyn FnMut(&[u8]) + Send);

#[async_trait]
pub trait RemoteCommandRunnerApi: Send + Sync {
    async fn exec_command(&self, req: CommandRequest) -> CoreResult<CommandOutput>;
    /// Transfers ownership of stdout bytes to the consumer. Buffered runners
    /// can use the default without replaying the command or duplicating output.
    async fn exec_command_stream(
        &self,
        req: CommandRequest,
        sink: StdoutSink<'_>,
    ) -> CoreResult<CommandOutput> {
        let mut output = self.exec_command(req).await?;
        for chunk in output.stdout.chunks(16 * 1024) {
            sink(chunk);
        }
        output.stdout = Vec::new();
        Ok(output)
    }

    async fn list_directory(
        &self,
        host_id: &str,
        path: &str,
        recursive: bool,
        since_mtime_ms: Option<i64>,
        limit: Option<usize>,
    ) -> CoreResult<(Vec<RemoteEntry>, bool)>;
    async fn read_file_chunk(
        &self,
        host_id: &str,
        path: &str,
        offset: u64,
        max_bytes: usize,
    ) -> CoreResult<RemoteReadResult>;
}

#[async_trait]
pub trait CredentialStoreApi: Send + Sync {
    async fn get_secret(&self, reference: &str) -> CoreResult<Option<String>>;
    async fn set_secret(&self, reference: &str, secret: &str) -> CoreResult<()>;
    async fn delete_secret(&self, reference: &str) -> CoreResult<()>;
}

/// Reverse RPC boundary from `elo-core` back to the thin Electron UI shell.
#[async_trait]
pub trait ShellServicesApi: Send + Sync {
    async fn show_notification(&self, title: &str, body: Option<&str>) -> CoreResult<()>;
    async fn set_badge(&self, scope: &str, count: u32) -> CoreResult<()>;
    async fn push_panel_event(
        &self,
        plugin_key: &str,
        event: &str,
        payload: serde_json::Value,
    ) -> CoreResult<()>;
    async fn request_ui_browser_action(
        &self,
        action: &str,
        params: serde_json::Value,
        timeout_ms: u32,
    ) -> CoreResult<serde_json::Value>;
    /// Runs one plugin host method in the app, under that plugin's permissions and limits.
    /// The answer is the app's own outcome: `{ok: true, value}` or `{ok: false, code, error}`.
    async fn plugin_host_call(
        &self,
        plugin_key: &str,
        method: &str,
        params: serde_json::Value,
        timeout_ms: u32,
    ) -> CoreResult<serde_json::Value> {
        let _ = (plugin_key, method, params, timeout_ms);
        Err(CoreError::retryable(ErrorCode::Unavailable, "ui_offline"))
    }
}

/// Uniform trait implemented by every domain crate mounted inside `elo-core`.
#[async_trait]
pub trait CoreModule: Send + Sync {
    fn domain_id(&self) -> DomainId;
    async fn handle_rpc(&self, req: RpcRequest) -> RpcResponse;
    async fn shutdown(&self) -> CoreResult<()> {
        Ok(())
    }
}
