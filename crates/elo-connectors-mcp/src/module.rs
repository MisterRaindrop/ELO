use std::{path::Path, sync::Arc, time::Duration};

use async_trait::async_trait;
use axum::Router;
use elo_protocol::{
    domain::DomainId,
    error::{CoreError, CoreResult, ErrorCode},
    rpc::{RpcRequest, RpcResponse},
    traits::{CoreModule, CredentialStoreApi},
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    connectors::store::{ConnectorStorage, SqliteConnectorStore},
    database::Database,
    mcp::{GrantPolicy, GrantStore, McpServer, MoshiLookup, SqliteMoshiLookup},
    webhooks::{
        WebhookRegistration, WebhookSink, server::WebhookServer, verify::DiscordSignatureVerifier,
    },
};

/// Core's authenticated administrative RPC boundary. MCP clients use the
/// grant-authenticated router or local socket, which only exposes MCP methods.
pub struct ConnectorsMcpModule {
    store: Arc<dyn ConnectorStorage>,
    mcp: McpServer,
    hooks: WebhookServer,
}

impl ConnectorsMcpModule {
    pub fn new(
        store: Arc<dyn ConnectorStorage>,
        lookup: Arc<dyn MoshiLookup>,
        credentials: Arc<dyn CredentialStoreApi>,
        sink: Arc<dyn WebhookSink>,
    ) -> Self {
        let hooks = WebhookServer::new(store.clone(), credentials, sink);
        Self {
            store,
            mcp: McpServer::new(lookup, Arc::new(GrantStore::default())),
            hooks,
        }
    }

    pub fn open(
        path: impl AsRef<Path>,
        credentials: Arc<dyn CredentialStoreApi>,
    ) -> CoreResult<Self> {
        let db = Database::open(path.as_ref())?;
        let lookup = Arc::new(SqliteMoshiLookup::new(db.clone())?);
        let store = Arc::new(SqliteConnectorStore::new(db)?);
        Ok(Self::new(store.clone(), lookup, credentials, store))
    }

    pub fn with_discord_verifier(mut self, verifier: Arc<dyn DiscordSignatureVerifier>) -> Self {
        self.hooks = self.hooks.with_discord_verifier(verifier);
        self
    }

    pub fn mcp(&self) -> &McpServer {
        &self.mcp
    }

    pub fn webhook_router(&self) -> Router {
        self.hooks.router()
    }

    #[allow(clippy::too_many_lines)]
    async fn dispatch(&self, method: &str, params: Value) -> CoreResult<Value> {
        match method {
            "mcp.status" => Ok(json!({"tools": true, "transport": ["http", "local"]})),
            "mcp.grant" => {
                let request: IssueGrant = decode(params)?;
                serialize(
                    self.mcp
                        .grants()
                        .issue(request.policy, Duration::from_secs(request.ttl_seconds))?,
                )
            }
            "mcp.revoke" => {
                let request: Revoke = decode(params)?;
                Ok(json!({"revoked": self.mcp.grants().revoke(request.id)}))
            }
            "mcp.request" => {
                let request: McpRequest = decode(params)?;
                Ok(self
                    .mcp
                    .handle(&request.token, request.request)
                    .await
                    .unwrap_or(Value::Null))
            }
            "connectors.list" => serialize(
                self.store
                    .connectors(bot_filter(params)?.as_deref())
                    .await?,
            ),
            "connectors.get" => serialize(
                self.store
                    .connector(&id(params)?)
                    .await?
                    .ok_or_else(|| CoreError::not_found("Connector not found"))?,
            ),
            "connectors.save" => serialize(self.store.save_connector(decode(params)?).await?),
            "connectors.remove" => {
                Ok(json!({"removed": self.store.remove_connector(&id(params)?).await?}))
            }
            "connectors.threads.list" => {
                serialize(self.store.threads(bot_filter(params)?.as_deref()).await?)
            }
            "connectors.threads.save" => serialize(self.store.save_thread(decode(params)?).await?),
            "connectors.threads.remove" => {
                Ok(json!({"removed": self.store.remove_thread(&id(params)?).await?}))
            }
            "webhooks.list" => serialize(
                self.store
                    .webhook_registrations(bot_filter(params)?.as_deref())
                    .await?
                    .into_iter()
                    .map(WebhookRegistration::public)
                    .collect::<Vec<_>>(),
            ),
            "webhooks.get" => serialize(
                self.store
                    .webhook_registration(&id(params)?)
                    .await?
                    .map(WebhookRegistration::public)
                    .ok_or_else(|| CoreError::not_found("Webhook not found"))?,
            ),
            "webhooks.save" => serialize(self.store.save_webhook(decode(params)?).await?),
            "webhooks.remove" => {
                Ok(json!({"removed": self.store.remove_webhook(&id(params)?).await?}))
            }
            "repo_rules.list" => serialize(
                self.store
                    .repo_rules(bot_filter(params)?.as_deref())
                    .await?,
            ),
            "repo_rules.get" => serialize(
                self.store
                    .repo_rule(&id(params)?)
                    .await?
                    .ok_or_else(|| CoreError::not_found("Repo rule not found"))?,
            ),
            "repo_rules.save" => serialize(self.store.save_repo_rule(decode(params)?).await?),
            "repo_rules.remove" => {
                Ok(json!({"removed": self.store.remove_repo_rule(&id(params)?).await?}))
            }
            _ => Err(CoreError::not_found("Connectors MCP method not found")),
        }
    }
}

#[async_trait]
impl CoreModule for ConnectorsMcpModule {
    fn domain_id(&self) -> DomainId {
        DomainId::ConnectorsMcp
    }

    async fn handle_rpc(&self, req: RpcRequest) -> RpcResponse {
        let deadline = Duration::from_millis(u64::from(req.timeout_ms.unwrap_or(30_000)));
        let result =
            match tokio::time::timeout(deadline, self.dispatch(&req.method, req.params)).await {
                Ok(result) => result,
                Err(_) => Err(CoreError::retryable(
                    ErrorCode::Timeout,
                    "Connector RPC timed out",
                )),
            };
        match result {
            Ok(result) => RpcResponse {
                id: req.id,
                ok: true,
                result: Some(result),
                error: None,
            },
            Err(error) => RpcResponse {
                id: req.id,
                ok: false,
                result: None,
                error: Some(error),
            },
        }
    }

    async fn shutdown(&self) -> CoreResult<()> {
        self.mcp.grants().clear();
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IssueGrant {
    #[serde(flatten)]
    policy: GrantPolicy,
    #[serde(default = "default_ttl")]
    ttl_seconds: u64,
}

fn default_ttl() -> u64 {
    3600
}

#[derive(Deserialize)]
struct Revoke {
    id: Uuid,
}

#[derive(Deserialize)]
struct McpRequest {
    token: String,
    request: Value,
}

fn id(params: Value) -> CoreResult<String> {
    #[derive(Deserialize)]
    struct Id {
        id: String,
    }
    let value: Id = decode(params)?;
    if value.id.trim().is_empty() {
        return Err(CoreError::invalid_argument("Missing ID"));
    }
    Ok(value.id)
}

fn bot_filter(params: Value) -> CoreResult<Option<String>> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Filter {
        bot_id: Option<String>,
    }
    if params.is_null() {
        return Ok(None);
    }
    Ok(decode::<Filter>(params)?.bot_id)
}

fn decode<T: DeserializeOwned>(value: Value) -> CoreResult<T> {
    serde_json::from_value(value)
        .map_err(|_| CoreError::invalid_argument("Invalid Connector MCP RPC parameters"))
}

fn serialize(value: impl Serialize) -> CoreResult<Value> {
    serde_json::to_value(value)
        .map_err(|_| CoreError::internal("Cannot encode Connector MCP RPC result"))
}
