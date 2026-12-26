//! Typed mobile dispatch boundary. Application adapters supply host, agent, bot,
//! simulator, and other domain services without exposing the desktop IPC registry.
pub mod approvals;
pub mod artifacts;
mod files;
pub mod folder;
pub mod notifications;
mod projects;

use async_trait::async_trait;
use axum::body::Bytes;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::auth::Device;
use crate::firewall::Command;
use crate::relay::video::AvccRecord;
use crate::terminal_stream::TerminalFrame;

pub use axum::body::{Body as UploadBody, to_bytes as upload_bytes};
pub use files::OpenedEntry;
pub use projects::ProjectRoot;

pub fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(bytes))
}

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum Domain {
    Approvals,
    Artifacts,
    Autopilot,
    Bots,
    Checkpoints,
    Discussions,
    Environment,
    Files,
    FileSearch,
    Git,
    GlobalSearch,
    Handoff,
    Knowledge,
    Plugins,
    Preview,
    Projects,
    Sessions,
    Settings,
    Trackers,
    Usage,
    Workspace,
}

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum Endpoint {
    PreviewOpen,
    PreviewConnect,
    PreviewWrite,
    PreviewPoll,
    PreviewClose,
    PreviewKeepalive,
    SimulatorList,
    SimulatorOpen,
    SimulatorKeepalive,
    SimulatorClose,
    SimulatorInput,
    NotificationsStatus,
    NotificationsRegister,
    NotificationsRemove,
    TerminalOpen,
    TerminalPoll,
    TerminalWrite,
    TerminalResize,
    TerminalClose,
    TerminalScreen,
    TerminalDiscussion,
    TerminalDiscussionCreate,
    VoiceImport,
    FileDownload,
    FileUpload,
}

impl Endpoint {
    pub(crate) fn from_route(path: &str) -> Option<Self> {
        Some(match path {
            "/v1/preview/open" => Self::PreviewOpen,
            "/v1/preview/connect" => Self::PreviewConnect,
            "/v1/preview/write" => Self::PreviewWrite,
            "/v1/preview/poll" => Self::PreviewPoll,
            "/v1/preview/close" => Self::PreviewClose,
            "/v1/preview/keepalive" => Self::PreviewKeepalive,
            "/v1/simulator/list" => Self::SimulatorList,
            "/v1/simulator/open" => Self::SimulatorOpen,
            "/v1/simulator/keepalive" => Self::SimulatorKeepalive,
            "/v1/simulator/close" => Self::SimulatorClose,
            "/v1/simulator/input" => Self::SimulatorInput,
            "/v1/notifications/status" => Self::NotificationsStatus,
            "/v1/notifications/register" => Self::NotificationsRegister,
            "/v1/notifications/remove" => Self::NotificationsRemove,
            "/v1/terminal/open" => Self::TerminalOpen,
            "/v1/terminal/poll" => Self::TerminalPoll,
            "/v1/terminal/write" => Self::TerminalWrite,
            "/v1/terminal/resize" => Self::TerminalResize,
            "/v1/terminal/close" => Self::TerminalClose,
            "/v1/terminal/screen" => Self::TerminalScreen,
            "/v1/terminal/discussion" => Self::TerminalDiscussion,
            "/v1/terminal/discussion-create" => Self::TerminalDiscussionCreate,
            "/v1/voice/import" => Self::VoiceImport,
            "/v1/files/download" => Self::FileDownload,
            "/v1/files/upload" => Self::FileUpload,
            _ => return None,
        })
    }
}

#[derive(Clone, Copy)]
pub struct RequestContext<'a> {
    pub device_id: &'a str,
    pub relay: bool,
}

pub struct TerminalSubscription {
    pub initial_cursor: u64,
    pub frames: mpsc::Receiver<TerminalFrame>,
}

pub struct Download {
    pub name: String,
    pub content_type: &'static str,
    pub size: u64,
    pub chunks: mpsc::Receiver<Bytes>,
}

#[async_trait]
pub trait MobileHandlers: Send + Sync + 'static {
    /// The mobile workspace shape with hosts, sessions, stages and tasks.
    async fn workspace(&self) -> CoreResult<Value> {
        Ok(json!({"hosts":[],"sessions":[],"stages":[],"tasks":[],"bots":[],"messages":[]}))
    }

    /// Return a version covering every source of workspace and project data.
    /// Mutable adapters without a reliable version use the uncached path.
    async fn workspace_version(&self) -> CoreResult<Option<[u8; 32]>> {
        Ok(None)
    }

    /// Project authorization only needs hosts, sessions, tasks and stages.
    async fn project_workspace(&self) -> CoreResult<std::sync::Arc<Value>> {
        self.workspace().await.map(std::sync::Arc::new)
    }

    /// Resolves opaque project IDs from trusted local state.
    async fn resolve_project(&self, _id: &str) -> CoreResult<Option<ProjectRoot>> {
        Ok(None)
    }

    fn artifacts(&self) -> Option<&artifacts::ArtifactCatalog> {
        None
    }

    fn approvals(&self) -> Option<&approvals::MobileApprovals> {
        None
    }

    fn supports(&self, _command: Command) -> bool {
        false
    }

    /// Dispatch only to a mobile domain service. The command has already
    /// passed the firewall. Desktop IPC dispatch is outside this contract.
    async fn command(
        &self,
        _context: RequestContext<'_>,
        _command: Command,
        _input: Value,
    ) -> CoreResult<Value> {
        Err(unsupported())
    }

    fn supports_endpoint(&self, _endpoint: Endpoint) -> bool {
        false
    }

    /// Lease, terminal, notification and simulator IDs must be bound to
    /// context.device_id by the service that created them.
    async fn endpoint(
        &self,
        _context: RequestContext<'_>,
        _endpoint: Endpoint,
        _input: Value,
    ) -> CoreResult<Value> {
        Err(unsupported())
    }

    fn supports_terminal_stream(&self) -> bool {
        false
    }

    async fn terminal_stream(
        &self,
        _context: RequestContext<'_>,
        _id: &str,
        _cursor: u64,
        _resync: bool,
    ) -> CoreResult<TerminalSubscription> {
        Err(unsupported())
    }

    /// The producer should publish with try_send and signal discontinuity by
    /// advancing the sequence, even when the receiver's bounded channel fills.
    async fn simulator_h264(
        &self,
        _context: RequestContext<'_>,
        _id: &str,
    ) -> CoreResult<mpsc::Receiver<(u64, AvccRecord)>> {
        Err(unsupported())
    }

    async fn simulator_mjpeg(
        &self,
        _context: RequestContext<'_>,
        _id: &str,
    ) -> CoreResult<mpsc::Receiver<Bytes>> {
        Err(unsupported())
    }

    async fn download(
        &self,
        _context: RequestContext<'_>,
        _parameters: Value,
    ) -> CoreResult<Download> {
        Err(unsupported())
    }

    async fn upload(
        &self,
        _context: RequestContext<'_>,
        _parameters: Value,
        _body: axum::body::Body,
    ) -> CoreResult<Value> {
        Err(unsupported())
    }

    async fn revoke(&self, _device_id: Option<&str>) -> CoreResult<()> {
        Ok(())
    }
}

pub(crate) async fn run_command(
    handlers: &dyn MobileHandlers,
    device: &Device,
    context: RequestContext<'_>,
    command: Command,
    mut input: Value,
) -> CoreResult<Value> {
    crate::firewall::authorize(&device.scope, command)?;
    if command.name() == "mobile:artifacts-list" {
        artifacts::validate_list(&input)?;
    }
    if let Some(projects) = device.scope.projects() {
        let workspace = handlers.project_workspace().await?;
        let scope = projects::Scope::new(handlers, &workspace, projects).await?;
        scope.command_input(command.name(), &mut input).await?;
    }
    if command.name() == "mobile:artifacts-list"
        && let Some(catalog) = handlers.artifacts()
    {
        return catalog.list(&input).await;
    }
    if let Some(approvals) = handlers.approvals() {
        match command.name() {
            "mobile:approvals" => return Ok(approvals.list()),
            "mobile:approval-resolve" => return approvals.resolve(&input),
            _ => {}
        }
    }
    if !handlers.supports(command) {
        return Err(unsupported());
    }
    handlers.command(context, command, input).await
}

pub(crate) fn supports(handlers: &dyn MobileHandlers, command: Command) -> bool {
    (handlers.artifacts().is_some() && command.name() == "mobile:artifacts-list")
        || (handlers.approvals().is_some()
            && matches!(
                command.name(),
                "mobile:approvals" | "mobile:approval-resolve"
            ))
        || handlers.supports(command)
}

pub(crate) async fn scope_workspace(
    handlers: &dyn MobileHandlers,
    device: &Device,
) -> CoreResult<Value> {
    if let Some(ids) = device.scope.projects() {
        let workspace = handlers.project_workspace().await?;
        return Ok(projects::Scope::new(handlers, &workspace, ids)
            .await?
            .workspace());
    }
    handlers.workspace().await
}

pub(crate) async fn scope_file(
    handlers: &dyn MobileHandlers,
    device: &Device,
    host: &Value,
    path: &Value,
) -> CoreResult<Option<String>> {
    let Some(ids) = device.scope.projects() else {
        return Ok(None);
    };
    let workspace = handlers.project_workspace().await?;
    let scope = projects::Scope::new(handlers, &workspace, ids).await?;
    Ok(Some(scope.file(host, path).await?))
}

pub(crate) async fn scoped_download(
    handlers: &dyn MobileHandlers,
    device: &Device,
    host: &Value,
    path: &Value,
    directory: bool,
) -> CoreResult<Option<Download>> {
    let Some(ids) = device.scope.projects() else {
        return Ok(None);
    };
    let workspace = handlers.project_workspace().await?;
    let scope = projects::Scope::new(handlers, &workspace, ids).await?;
    Ok(Some(scope.download(host, path, directory).await?))
}

pub(crate) fn unsupported() -> CoreError {
    CoreError::new(ErrorCode::NotFound, "mobile feature is unavailable")
}
