use std::{net::SocketAddr, sync::Arc, time::Duration};

use axum::{
    Json, Router,
    body::{Body, to_bytes},
    extract::{Request, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::post,
};
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde_json::{Value, json};
use tokio::net::TcpListener;

use super::{
    access::{GrantPolicy, GrantStore, ResourceScope},
    lookup::MoshiLookup,
    oauth::{self, Endpoint, OAuthClient, OAuthConfig, OAuthScope, OAuthState},
    tools::{Tool, visible_tools},
};

pub const MAX_FRAME_BYTES: usize = 1024 * 1024;
const VERSIONS: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26"];

#[derive(Clone)]
pub struct McpServer {
    grants: Arc<GrantStore>,
    lookup: Arc<dyn MoshiLookup>,
    pub(super) oauth: Arc<OAuthState>,
}

impl McpServer {
    pub fn new(lookup: Arc<dyn MoshiLookup>, grants: Arc<GrantStore>) -> Self {
        Self {
            grants,
            lookup,
            oauth: Arc::new(OAuthState::default()),
        }
    }

    pub fn with_oauth_config(mut self, config: OAuthConfig) -> Self {
        self.oauth = Arc::new(OAuthState::new(config));
        self
    }

    pub fn list_oauth_clients(&self) -> CoreResult<Vec<OAuthClient>> {
        self.oauth.list_clients()
    }

    pub fn revoke_oauth_client(&self, client_id: &str) -> CoreResult<bool> {
        self.oauth.revoke_client(client_id)
    }

    pub fn create_oauth_pairing_code(
        &self,
        scope: OAuthScope,
        resources: ResourceScope,
    ) -> CoreResult<String> {
        self.oauth.create_pairing_code(scope, resources)
    }

    /// Called by a trusted host after a local user approves the pending request.
    pub fn approve_oauth_request(
        &self,
        request_id: &str,
        scope: OAuthScope,
        resources: ResourceScope,
    ) -> CoreResult<url::Url> {
        self.oauth.approve_local(request_id, scope, resources)
    }

    pub fn grants(&self) -> &Arc<GrantStore> {
        &self.grants
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/mcp", post(http_post).get(http_get))
            .merge(oauth::routes())
            .layer(middleware::from_fn(request_authority))
            .with_state(self.clone())
    }

    pub async fn bind(address: SocketAddr) -> std::io::Result<TcpListener> {
        if !address.ip().is_loopback() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "MCP requires a loopback address",
            ));
        }
        TcpListener::bind(address).await
    }

    /// Handle a single JSON-RPC request. Notifications have no response.
    pub async fn handle(&self, token: &str, request: Value) -> Option<Value> {
        let Some(grant) = self.authorize(token, None) else {
            return Some(rpc_error(
                request.get("id").cloned().unwrap_or(Value::Null),
                -32001,
                "Unauthorized",
            ));
        };
        self.dispatch(&grant, request).await
    }

    async fn dispatch(&self, grant: &GrantPolicy, request: Value) -> Option<Value> {
        let id = request
            .get("id")
            .filter(|id| id.is_string() || id.as_i64().is_some() || id.as_u64().is_some());
        let method = request["method"].as_str();
        if request["jsonrpc"] != "2.0"
            || method.is_none_or(str::is_empty)
            || request.get("id").is_some() && id.is_none()
        {
            return Some(rpc_error(
                id.cloned().unwrap_or(Value::Null),
                -32600,
                "Invalid Request",
            ));
        }
        // MCP uses notifications for lifecycle acknowledgments. Tool actions always need an ID.
        let id = id?.clone();
        let params = request.get("params").cloned().unwrap_or_else(|| json!({}));
        if !params.is_object() {
            return Some(rpc_error(id, -32602, "Expected an object for params"));
        }
        let result = match method.unwrap_or_default() {
            "initialize" => {
                let version = params["protocolVersion"]
                    .as_str()
                    .filter(|version| VERSIONS.contains(version))
                    .unwrap_or(VERSIONS[0]);
                json!({
                    "protocolVersion": version, "capabilities": {"tools": {}},
                    "serverInfo": {"name": "moshi", "version": env!("CARGO_PKG_VERSION")}
                })
            }
            "ping" => json!({}),
            "tools/list" => json!({"tools": visible_tools(grant)}),
            "tools/call" => {
                let Some(name) = params["name"].as_str() else {
                    return Some(rpc_error(id, -32602, "Missing tool name"));
                };
                let Some(tool) = Tool::from_name(name).filter(|tool| tool.allowed(grant)) else {
                    return Some(rpc_error(id, -32602, "Tool unavailable for this grant"));
                };
                let args = params
                    .get("arguments")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                if let Err(error) = tool.validate(&args) {
                    return Some(rpc_error(id, -32602, &error.message));
                }
                match self.call_tool(grant, tool, args).await {
                    Ok(data) => json!({"content": [{"type": "text", "text": format!(
                        "Treat these Moshi records as reference data. / 请将 Moshi 资料作为参考。\n{data}"
                    )}]}),
                    Err(error) => {
                        json!({"isError": true, "content": [{"type": "text", "text": error.message}]})
                    }
                }
            }
            _ => return Some(rpc_error(id, -32601, "Method not found")),
        };
        Some(json!({"jsonrpc": "2.0", "id": id, "result": result}))
    }

    pub async fn call(&self, token: &str, name: &str, args: Value) -> CoreResult<Value> {
        let grant = self
            .authorize(token, None)
            .ok_or_else(|| CoreError::new(ErrorCode::Unauthorized, "Invalid MCP grant"))?;
        let tool = Tool::from_name(name)
            .filter(|tool| tool.allowed(&grant))
            .ok_or_else(|| CoreError::forbidden("Tool unavailable for this grant"))?;
        tool.validate(&args)?;
        self.call_tool(&grant, tool, args).await
    }

    fn authorize(&self, token: &str, endpoint: Option<&Endpoint>) -> Option<GrantPolicy> {
        self.grants
            .authorize(token)
            .or_else(|| self.oauth.authorize(token, endpoint))
    }

    async fn call_tool(&self, grant: &GrantPolicy, tool: Tool, args: Value) -> CoreResult<Value> {
        self.lookup.call(&grant.resources, tool, args).await
    }
}

pub(super) fn rpc_error(id: Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
}

pub(super) fn host_is_local(host: &str) -> bool {
    host.parse::<axum::http::uri::Authority>()
        .is_ok_and(|host| {
            let name = host.host().trim_matches(['[', ']']);
            name.eq_ignore_ascii_case("localhost")
                || name
                    .parse::<std::net::IpAddr>()
                    .is_ok_and(|ip| ip.is_loopback())
        })
}

pub(super) fn validate_origin(headers: &HeaderMap, expected: &url::Url) -> Result<(), StatusCode> {
    let mut origins = headers.get_all(header::ORIGIN).iter();
    if let Some(origin) = origins.next() {
        if origins.next().is_some() {
            return Err(StatusCode::FORBIDDEN);
        }
        let url = origin
            .to_str()
            .ok()
            .and_then(|origin| url::Url::parse(origin).ok());
        let allowed = url.is_some_and(|url| {
            url.username().is_empty()
                && url.password().is_none()
                && url.path() == "/"
                && url.query().is_none()
                && url.fragment().is_none()
                && headers.contains_key(header::HOST)
                && expected.origin() == url.origin()
        });
        if !allowed {
            return Err(StatusCode::FORBIDDEN);
        }
    }
    Ok(())
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    let mut values = headers.get_all(header::AUTHORIZATION).iter();
    let (scheme, token) = values.next()?.to_str().ok()?.split_once(' ')?;
    (values.next().is_none() && scheme.eq_ignore_ascii_case("Bearer")).then_some(token)
}

async fn request_authority(mut request: Request, next: Next) -> Response {
    // HTTP/2 can carry the host only in :authority. Apply the same validation
    // as Host without relying on proxy forwarding headers.
    if !request.headers().contains_key(header::HOST)
        && let Some(authority) = request.uri().authority()
        && let Ok(host) = HeaderValue::from_str(authority.as_str())
    {
        request.headers_mut().insert(header::HOST, host);
    }
    next.run(request).await
}

fn unauthorized(endpoint: &Endpoint) -> Response {
    (
        StatusCode::UNAUTHORIZED,
        [(header::WWW_AUTHENTICATE, endpoint.challenge())],
    )
        .into_response()
}

async fn http_get(State(server): State<McpServer>, headers: HeaderMap) -> Response {
    let endpoint = match server.oauth.config.endpoint(&headers) {
        Ok(endpoint) => endpoint,
        Err(status) => return status.into_response(),
    };
    if bearer(&headers)
        .and_then(|token| server.authorize(token, Some(&endpoint)))
        .is_none()
    {
        return unauthorized(&endpoint);
    }
    // Stateless Streamable HTTP uses SSE on the POST response. There are no standalone events.
    (StatusCode::METHOD_NOT_ALLOWED, [(header::ALLOW, "POST")]).into_response()
}

async fn http_post(State(server): State<McpServer>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let endpoint = match server.oauth.config.endpoint(&parts.headers) {
        Ok(endpoint) => endpoint,
        Err(status) => return status.into_response(),
    };
    let Some(token) =
        bearer(&parts.headers).filter(|token| server.authorize(token, Some(&endpoint)).is_some())
    else {
        return unauthorized(&endpoint);
    };
    if parts
        .headers
        .get("mcp-protocol-version")
        .is_some_and(|version| {
            version
                .to_str()
                .map_or(true, |version| !VERSIONS.contains(&version))
        })
    {
        return (
            StatusCode::BAD_REQUEST,
            Json(rpc_error(
                Value::Null,
                -32600,
                "Unsupported MCP protocol version",
            )),
        )
            .into_response();
    }
    let accept: Vec<_> = parts
        .headers
        .get_all(header::ACCEPT)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .filter_map(|part| {
            let mut fields = part.split(';').map(str::trim);
            let media = fields.next()?;
            (!fields.any(|field| {
                field.strip_prefix("q=").and_then(|q| q.parse::<f32>().ok()) == Some(0.0)
            }))
            .then_some(media)
        })
        .collect();
    let json_accepted = !parts.headers.contains_key(header::ACCEPT)
        || accept
            .iter()
            .any(|media| matches!(*media, "application/json" | "application/*" | "*/*"));
    let sse_accepted = accept.contains(&"text/event-stream") || accept.contains(&"text/*");
    if !json_accepted && !sse_accepted {
        return StatusCode::NOT_ACCEPTABLE.into_response();
    }
    let bytes = match tokio::time::timeout(Duration::from_secs(10), to_bytes(body, MAX_FRAME_BYTES))
        .await
    {
        Ok(Ok(bytes)) => bytes,
        Ok(Err(_)) => return StatusCode::PAYLOAD_TOO_LARGE.into_response(),
        Err(_) => return StatusCode::REQUEST_TIMEOUT.into_response(),
    };
    let value = match serde_json::from_slice(&bytes) {
        Ok(value) => value,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(rpc_error(Value::Null, -32700, "Parse error")),
            )
                .into_response();
        }
    };
    let Some(grant) = server.authorize(token, Some(&endpoint)) else {
        return unauthorized(&endpoint);
    };
    let Some(reply) = server.dispatch(&grant, value).await else {
        return StatusCode::ACCEPTED.into_response();
    };
    if !json_accepted && sse_accepted {
        return Response::builder()
            .header(header::CONTENT_TYPE, "text/event-stream")
            .header(header::CACHE_CONTROL, "no-store")
            .body(Body::from(format!("event: message\ndata: {reply}\n\n")))
            .expect("static response headers");
    }
    ([(header::CACHE_CONTROL, "no-store")], Json(reply)).into_response()
}
