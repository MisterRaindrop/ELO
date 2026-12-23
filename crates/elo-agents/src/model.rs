use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

pub(crate) fn new_id() -> String {
    Uuid::new_v4().to_string()
}

pub(crate) fn now_ms() -> i64 {
    (time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64
}

pub(crate) fn conflict(message: &str) -> CoreError {
    CoreError::new(ErrorCode::Conflict, message)
}

pub(crate) fn protocol(message: impl Into<String>) -> CoreError {
    CoreError::new(ErrorCode::ProtocolError, message)
}

pub(crate) fn cancelled() -> CoreError {
    CoreError::new(ErrorCode::Cancelled, "Turn cancelled")
}

pub(crate) fn timeout(message: &str) -> CoreError {
    CoreError::retryable(ErrorCode::Timeout, message)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ThreadBackend {
    Codex,
    Acp,
    DailyChat,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Thread {
    pub id: String,
    pub backend: ThreadBackend,
    pub agent_id: String,
    pub remote_id: Option<String>,
    pub title: Option<String>,
    pub created_at_ms: i64,
    pub turn_ids: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TurnStatus {
    Running,
    Completed,
    Cancelled,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Turn {
    pub id: String,
    pub thread_id: String,
    pub status: TurnStatus,
    pub items: Vec<TurnItem>,
    pub started_at_ms: i64,
    pub finished_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MessageRole {
    User,
    Assistant,
    System,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Image {
    pub mime_type: String,
    pub data: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Prompt {
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub images: Vec<Image>,
}

impl Prompt {
    pub fn text(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            images: Vec::new(),
        }
    }

    pub(crate) fn validate(&self) -> CoreResult<()> {
        if self.text.trim().is_empty() && self.images.is_empty() {
            return Err(CoreError::invalid_argument(
                "A prompt needs text or an image",
            ));
        }
        for image in &self.images {
            let mime = image.mime_type.strip_prefix("image/").unwrap_or_default();
            if mime.is_empty()
                || !mime
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"+.-".contains(&b))
                || image.data.is_empty()
                || !image
                    .data
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(&b))
            {
                return Err(CoreError::invalid_argument(
                    "Expected an image MIME type and base64 data",
                ));
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum TurnItem {
    Message {
        id: String,
        role: MessageRole,
        text: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        images: Vec<Image>,
    },
    Reasoning {
        id: String,
        text: String,
    },
    ToolCall {
        id: String,
        name: String,
        arguments: Value,
    },
    ToolResult {
        id: String,
        call_id: String,
        output: Value,
        failed: bool,
    },
    Diff {
        id: String,
        diff: String,
    },
    Error {
        id: String,
        error: CoreError,
    },
    ApprovalRequest {
        id: String,
        request: ApprovalRequest,
    },
}

impl TurnItem {
    pub fn id(&self) -> &str {
        match self {
            Self::Message { id, .. }
            | Self::Reasoning { id, .. }
            | Self::ToolCall { id, .. }
            | Self::ToolResult { id, .. }
            | Self::Diff { id, .. }
            | Self::Error { id, .. }
            | Self::ApprovalRequest { id, .. } => id,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ApprovalDecision {
    Approve,
    ApproveForSession,
    Deny,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum ApprovalState {
    Pending,
    Resolved { decision: ApprovalDecision },
    TimedOut,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalRequest {
    pub id: String,
    pub thread_id: String,
    pub turn_id: String,
    pub method: String,
    pub details: Value,
    pub decisions: Vec<ApprovalDecision>,
    pub expires_at_ms: i64,
    #[serde(flatten)]
    pub state: ApprovalState,
}
