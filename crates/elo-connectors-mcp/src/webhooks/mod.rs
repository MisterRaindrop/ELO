pub mod dedup;
pub mod server;
pub mod verify;

use async_trait::async_trait;
use elo_protocol::error::{CoreError, CoreResult};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::connectors::{
    Provider,
    store::{enabled, nonempty},
};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookSource {
    #[serde(default)]
    pub id: String,
    pub bot_id: String,
    pub provider: Provider,
    pub secret_ref: String,
    #[serde(default = "enabled")]
    pub enabled: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookRegistration {
    #[serde(flatten)]
    pub source: WebhookSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<WebhookMetadata>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) legacy_secret_hash: Option<String>,
}

impl From<WebhookSource> for WebhookRegistration {
    fn from(source: WebhookSource) -> Self {
        Self {
            source,
            metadata: None,
            legacy_secret_hash: None,
        }
    }
}

impl WebhookRegistration {
    pub(crate) fn public(mut self) -> Self {
        self.legacy_secret_hash = None;
        self
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookMetadata {
    pub name: String,
    pub filters: Value,
    pub secret_set_at: i64,
    pub created_at: i64,
    pub last_call_at: Option<i64>,
}

impl WebhookSource {
    pub(crate) fn valid_id(id: &str) -> bool {
        (1..=128).contains(&id.len())
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    }

    pub(crate) fn validate(&self) -> CoreResult<()> {
        if !Self::valid_id(&self.id) {
            return Err(CoreError::invalid_argument("Invalid webhook ID"));
        }
        nonempty(&self.bot_id)?;
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookEvent {
    pub source_id: String,
    pub bot_id: String,
    pub provider: Provider,
    pub delivery_id: String,
    pub kind: String,
    pub received_at: u64,
    pub payload: Value,
}

#[async_trait]
pub trait WebhookSink: Send + Sync {
    async fn dispatch(&self, event: WebhookEvent) -> CoreResult<()>;
}
