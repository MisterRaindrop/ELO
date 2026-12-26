use async_trait::async_trait;
use elo_protocol::domain::DomainId;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::rpc::{RpcRequest, RpcResponse};
use elo_protocol::traits::CoreModule;
use serde_json::{Value, json};

use crate::protocol::{CommandRequest, MOBILE_PROTOCOL};
use crate::server::{ApiError, MobileServer};

pub struct MobileModule {
    server: MobileServer,
}

impl MobileModule {
    pub fn new(server: MobileServer) -> Self {
        Self { server }
    }

    pub fn server(&self) -> &MobileServer {
        &self.server
    }

    async fn dispatch(&self, method: &str, mut params: Value) -> CoreResult<Value> {
        let method = method.strip_prefix("mobile.").unwrap_or(method);
        if method == "health" {
            return Ok(json!({"protocol":MOBILE_PROTOCOL}));
        }
        // Explicitly dispatch control methods. A colon-form command is still
        // subject to the same transport-independent firewall as /v1/command.
        let command = match method {
            "snapshot" | "command" => None,
            name => Some(crate::firewall::lookup(name)?),
        };
        let object = params
            .as_object_mut()
            .ok_or_else(|| CoreError::invalid_argument("expected RPC parameters"))?;
        let token = object
            .remove("token")
            .and_then(|value| value.as_str().map(str::to_owned))
            .ok_or_else(|| CoreError::new(ErrorCode::Unauthorized, "missing device token"))?;
        let device = self
            .server
            .authenticate_device(token, None)
            .await
            .map_err(|error| ApiError::from(error).0)?;
        if method == "snapshot" {
            return self.server.snapshot_value(&device, true).await;
        }
        if let Some(command) = command {
            object.insert("command".to_owned(), command.name().into());
        }
        let request: CommandRequest = serde_json::from_value(params)
            .map_err(|_| CoreError::invalid_argument("invalid mobile command"))?;
        serde_json::to_value(self.server.run_command(device, false, request).await?)
            .map_err(|_| CoreError::internal("failed to encode mobile RPC result"))
    }
}

#[async_trait]
impl CoreModule for MobileModule {
    fn domain_id(&self) -> DomainId {
        DomainId::Mobile
    }

    async fn handle_rpc(&self, req: RpcRequest) -> RpcResponse {
        let result = match req.timeout_ms {
            Some(ms) => tokio::time::timeout(
                std::time::Duration::from_millis(ms.into()),
                self.dispatch(&req.method, req.params),
            )
            .await
            .unwrap_or_else(|_| {
                Err(CoreError::retryable(
                    ErrorCode::Timeout,
                    "mobile RPC timed out",
                ))
            }),
            None => self.dispatch(&req.method, req.params).await,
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
}
