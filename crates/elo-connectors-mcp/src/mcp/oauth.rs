use std::{
    collections::{BTreeSet, HashMap},
    sync::{Mutex, MutexGuard},
    time::{Duration, Instant},
};

use axum::{
    Form, Json, Router,
    extract::{DefaultBodyLimit, FromRequest, Query, Request, State},
    http::{HeaderMap, StatusCode, header},
    response::{Html, IntoResponse, Response},
    routing::{get, post},
};
use elo_protocol::error::{CoreError, CoreResult};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use url::{Host, Url};
use uuid::Uuid;

use super::{
    access::{GrantPolicy, ResourceScope},
    server::{McpServer, host_is_local, validate_origin},
    tools::{TOOLS, Tool},
};

const PROTECTED_RESOURCE: &str = "/.well-known/oauth-protected-resource/mcp";
const ACCESS_TTL: Duration = Duration::from_secs(30 * 24 * 60 * 60);
const PENDING_TTL: Duration = Duration::from_secs(10 * 60);
const CODE_TTL: Duration = Duration::from_secs(60);
const REGISTRATION_TTL: Duration = Duration::from_secs(60 * 60);
const CAPACITY: usize = 1024;
const SCOPES: [&str; 3] = ["read-only", "supervised", "full-access"];

/// The default issuer is the request's validated HTTP loopback origin. An
/// externally exposed deployment must configure its canonical HTTPS origin.
#[derive(Clone, Default)]
pub struct OAuthConfig {
    issuer: Option<Url>,
    trusted_redirects: BTreeSet<String>,
}

impl OAuthConfig {
    pub fn new(issuer: Url, trusted_redirects: impl IntoIterator<Item = Url>) -> CoreResult<Self> {
        if !clean_url(&issuer)
            || issuer.path() != "/"
            || issuer.query().is_some()
            || !(issuer.scheme() == "https" || is_loopback(&issuer))
        {
            return Err(CoreError::invalid_argument(
                "OAuth issuer must be an HTTPS or loopback HTTP origin",
            ));
        }
        let mut redirects = BTreeSet::new();
        for redirect in trusted_redirects {
            if !valid_redirect(&redirect) || redirect.scheme() != "https" {
                return Err(CoreError::invalid_argument(
                    "Trusted OAuth redirect must use HTTPS",
                ));
            }
            redirects.insert(redirect.to_string());
        }
        Ok(Self {
            issuer: Some(issuer),
            trusted_redirects: redirects,
        })
    }

    pub(super) fn endpoint(&self, headers: &HeaderMap) -> Result<Endpoint, StatusCode> {
        let mut hosts = headers.get_all(header::HOST).iter();
        let host = hosts
            .next()
            .and_then(|value| value.to_str().ok())
            .filter(|value| {
                !value.contains('@') && value.parse::<axum::http::uri::Authority>().is_ok()
            });
        if hosts.next().is_some() || (headers.contains_key(header::HOST) && host.is_none()) {
            return Err(StatusCode::FORBIDDEN);
        }
        let local = host
            .filter(|host| host_is_local(host))
            .and_then(|host| Url::parse(&format!("http://{host}")).ok());
        let expected = if let Some(issuer) = &self.issuer {
            let public = host
                .and_then(|host| Url::parse(&format!("{}://{host}", issuer.scheme())).ok())
                .is_some_and(|url| url.origin() == issuer.origin());
            if public {
                issuer.clone()
            } else {
                local.ok_or(StatusCode::FORBIDDEN)?
            }
        } else if let Some(local) = local {
            local
        } else if !headers.contains_key(header::HOST) {
            // Preserve the loopback default for in-process requests without a host.
            Url::parse("http://localhost").expect("valid loopback URL")
        } else {
            return Err(StatusCode::FORBIDDEN);
        };
        validate_origin(headers, &expected)?;
        let issuer = self
            .issuer
            .as_ref()
            .unwrap_or(&expected)
            .origin()
            .ascii_serialization();
        Ok(Endpoint { issuer })
    }

    fn trusts(&self, redirect: &str) -> bool {
        Url::parse(redirect).is_ok_and(|url| {
            valid_redirect(&url)
                && (is_loopback(&url) || self.trusted_redirects.contains(url.as_str()))
        })
    }
}

fn clean_url(url: &Url) -> bool {
    url.has_host()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
}

fn is_loopback(url: &Url) -> bool {
    url.scheme() == "http"
        && match url.host() {
            Some(Host::Domain("localhost")) => true,
            Some(Host::Ipv4(ip)) => ip.is_loopback(),
            Some(Host::Ipv6(ip)) => ip.is_loopback(),
            _ => false,
        }
}

fn valid_redirect(url: &Url) -> bool {
    clean_url(url)
        && !url.query_pairs().any(|(key, _)| {
            matches!(
                key.as_ref(),
                "code" | "state" | "iss" | "error" | "error_description"
            )
        })
}

fn redirect_matches(registered: &str, requested: &str) -> bool {
    if registered == requested {
        return true;
    }
    // Native clients may choose an ephemeral port on their loopback listener.
    let (Ok(mut registered), Ok(requested)) = (Url::parse(registered), Url::parse(requested))
    else {
        return false;
    };
    is_loopback(&registered)
        && is_loopback(&requested)
        && valid_redirect(&requested)
        && registered.set_port(requested.port()).is_ok()
        && registered == requested
}

pub(super) struct Endpoint {
    issuer: String,
}

impl Endpoint {
    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.issuer)
    }

    pub(super) fn resource(&self) -> String {
        self.url("/mcp")
    }

    pub(super) fn challenge(&self) -> String {
        format!(
            "Bearer resource_metadata=\"{}\"",
            self.url(PROTECTED_RESOURCE)
        )
    }

    fn checks_resource(&self, resource: Option<&str>) -> bool {
        resource.is_none_or(|resource| resource == self.resource())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum OAuthScope {
    ReadOnly,
    Supervised,
    FullAccess,
}

impl OAuthScope {
    fn name(self) -> &'static str {
        match self {
            Self::ReadOnly => SCOPES[0],
            Self::Supervised => SCOPES[1],
            Self::FullAccess => SCOPES[2],
        }
    }

    fn accepts(self, requested: Self) -> bool {
        self == Self::FullAccess || self == requested || requested == Self::ReadOnly
    }

    fn policy(self, resources: ResourceScope) -> GrantPolicy {
        GrantPolicy {
            scopes: TOOLS
                .iter()
                .map(|entry| entry.0)
                .filter(|tool| {
                    tool.read_only()
                        || self == Self::FullAccess
                        || self == Self::Supervised
                            && matches!(
                                tool,
                                Tool::ItemAdd | Tool::ItemSet | Tool::ItemComment | Tool::ItemLink
                            )
                })
                .map(|tool| tool.name().to_owned())
                .collect(),
            resources,
            read_only: self == Self::ReadOnly,
        }
    }

    fn validate_resources(self, resources: &ResourceScope) -> CoreResult<()> {
        if (!resources.all_resources && !resources.has_boundary())
            || (resources.all_resources && (resources.has_boundary() || self == Self::Supervised))
            || [
                &resources.project_id,
                &resources.conversation_id,
                &resources.bot_id,
            ]
            .into_iter()
            .flatten()
            .any(|id| id.trim().is_empty() || id.len() > 255)
        {
            return Err(CoreError::invalid_argument(
                "Invalid OAuth resource boundary",
            ));
        }
        Ok(())
    }
}

#[derive(Clone, Serialize)]
pub struct OAuthClient {
    pub client_id: String,
    pub client_name: String,
    pub redirect_uris: Vec<String>,
    pub client_id_issued_at: u64,
    pub token_endpoint_auth_method: &'static str,
    pub grant_types: [&'static str; 1],
    pub response_types: [&'static str; 1],
}

struct Registration {
    client: OAuthClient,
    issuer: String,
    expires: Instant,
}

#[derive(Deserialize)]
struct RegisterRequest {
    client_name: Option<String>,
    redirect_uris: Vec<String>,
    token_endpoint_auth_method: Option<String>,
    grant_types: Option<Vec<String>>,
    response_types: Option<Vec<String>>,
    application_type: Option<String>,
}

#[derive(Deserialize)]
struct AuthorizeRequest {
    client_id: String,
    redirect_uri: String,
    response_type: String,
    code_challenge: String,
    code_challenge_method: String,
    state: Option<String>,
    scope: Option<OAuthScope>,
    resource: Option<String>,
}

#[derive(Deserialize)]
struct ApproveRequest {
    request_id: String,
    pairing_code: String,
}

#[derive(Deserialize)]
struct TokenRequest {
    grant_type: String,
    client_id: String,
    code: String,
    redirect_uri: String,
    code_verifier: String,
    resource: Option<String>,
}

struct Pending {
    authorization: AuthorizeRequest,
    scope: OAuthScope,
    issuer: String,
    expires: Instant,
}

struct Approval {
    scope: OAuthScope,
    resources: ResourceScope,
    expires: Instant,
}

struct Code {
    pending: Pending,
    policy: GrantPolicy,
    expires: Instant,
}

struct Token {
    client_id: String,
    issuer: String,
    policy: GrantPolicy,
    expires: Instant,
}

#[derive(Default)]
pub(super) struct OAuthState {
    pub config: OAuthConfig,
    state: Mutex<OAuthRecords>,
}

#[derive(Default)]
struct OAuthRecords {
    clients: HashMap<String, Registration>,
    pending: HashMap<String, Pending>,
    pairing: HashMap<[u8; 32], Approval>,
    codes: HashMap<[u8; 32], Code>,
    tokens: HashMap<[u8; 32], Token>,
}

impl OAuthRecords {
    fn prune(&mut self) {
        let now = Instant::now();
        self.clients.retain(|_, record| record.expires > now);
        self.pending.retain(|_, record| record.expires > now);
        self.pairing.retain(|_, record| record.expires > now);
        self.codes.retain(|_, record| record.expires > now);
        self.tokens.retain(|_, record| record.expires > now);
    }

    fn approve(
        &mut self,
        request_id: &str,
        max_scope: OAuthScope,
        resources: ResourceScope,
    ) -> Result<Url, OAuthError> {
        let pending = self
            .pending
            .get(request_id)
            .filter(|pending| self.clients.contains_key(&pending.authorization.client_id))
            .ok_or(OAuthError::INVALID_GRANT)?;
        if !max_scope.accepts(pending.scope)
            || pending.scope.validate_resources(&resources).is_err()
        {
            return Err(OAuthError::ACCESS_DENIED);
        }
        if self.codes.len() >= CAPACITY {
            return Err(OAuthError::UNAVAILABLE);
        }
        let pending = self
            .pending
            .remove(request_id)
            .expect("pending authorization exists");
        let code = Uuid::new_v4().simple().to_string();
        let mut redirect =
            Url::parse(&pending.authorization.redirect_uri).expect("validated redirect");
        {
            let mut query = redirect.query_pairs_mut();
            query
                .append_pair("code", &code)
                .append_pair("iss", &pending.issuer);
            if let Some(state) = &pending.authorization.state {
                query.append_pair("state", state);
            }
        }
        let policy = pending.scope.policy(resources);
        self.codes.insert(
            Sha256::digest(code).into(),
            Code {
                pending,
                policy,
                expires: Instant::now() + CODE_TTL,
            },
        );
        Ok(redirect)
    }
}

impl OAuthState {
    pub fn new(config: OAuthConfig) -> Self {
        Self {
            config,
            ..Self::default()
        }
    }

    fn lock(&self) -> Result<MutexGuard<'_, OAuthRecords>, OAuthError> {
        let mut records = self.state.lock().map_err(|_| OAuthError::UNAVAILABLE)?;
        records.prune();
        Ok(records)
    }

    pub fn list_clients(&self) -> CoreResult<Vec<OAuthClient>> {
        let mut clients: Vec<_> = self
            .lock()?
            .clients
            .values()
            .map(|record| record.client.clone())
            .collect();
        clients.sort_unstable_by(|left, right| left.client_id.cmp(&right.client_id));
        Ok(clients)
    }

    pub fn revoke_client(&self, client_id: &str) -> CoreResult<bool> {
        let mut state = self.lock()?;
        state
            .pending
            .retain(|_, record| record.authorization.client_id != client_id);
        state
            .codes
            .retain(|_, record| record.pending.authorization.client_id != client_id);
        state
            .tokens
            .retain(|_, record| record.client_id != client_id);
        Ok(state.clients.remove(client_id).is_some())
    }

    pub fn create_pairing_code(
        &self,
        scope: OAuthScope,
        resources: ResourceScope,
    ) -> CoreResult<String> {
        scope.validate_resources(&resources)?;
        let mut state = self.lock()?;
        if state.pairing.len() >= CAPACITY {
            return Err(OAuthError::UNAVAILABLE.into());
        }
        let code = Uuid::new_v4().simple().to_string();
        state.pairing.insert(
            Sha256::digest(&code).into(),
            Approval {
                scope,
                resources,
                expires: Instant::now() + PENDING_TTL,
            },
        );
        Ok(code)
    }

    pub fn approve_local(
        &self,
        request_id: &str,
        scope: OAuthScope,
        resources: ResourceScope,
    ) -> CoreResult<Url> {
        scope.validate_resources(&resources)?;
        Ok(self.lock()?.approve(request_id, scope, resources)?)
    }

    pub fn authorize(&self, token: &str, endpoint: Option<&Endpoint>) -> Option<GrantPolicy> {
        if !token.starts_with("oauth_") || token.len() != 70 {
            return None;
        }
        let digest: [u8; 32] = Sha256::digest(token).into();
        let state = self.state.lock().ok()?;
        let (stored, record) = state.tokens.get_key_value(&digest)?;
        (bool::from(stored.ct_eq(&digest))
            && record.expires > Instant::now()
            && endpoint.is_none_or(|endpoint| endpoint.issuer == record.issuer))
        .then(|| record.policy.clone())
    }
}

struct OAuthError(StatusCode, &'static str);

impl OAuthError {
    const INVALID_REQUEST: Self = Self(StatusCode::BAD_REQUEST, "invalid_request");
    const INVALID_GRANT: Self = Self(StatusCode::BAD_REQUEST, "invalid_grant");
    const ACCESS_DENIED: Self = Self(StatusCode::FORBIDDEN, "access_denied");
    const UNAVAILABLE: Self = Self(StatusCode::SERVICE_UNAVAILABLE, "temporarily_unavailable");
}

impl IntoResponse for OAuthError {
    fn into_response(self) -> Response {
        (
            self.0,
            [(header::CACHE_CONTROL, "no-store")],
            Json(json!({"error": self.1})),
        )
            .into_response()
    }
}

impl From<OAuthError> for CoreError {
    fn from(error: OAuthError) -> Self {
        match error.0 {
            StatusCode::FORBIDDEN => CoreError::forbidden(error.1),
            StatusCode::SERVICE_UNAVAILABLE => {
                CoreError::retryable(elo_protocol::error::ErrorCode::Unavailable, error.1)
            }
            _ => CoreError::invalid_argument(error.1),
        }
    }
}

impl From<StatusCode> for OAuthError {
    fn from(status: StatusCode) -> Self {
        Self(status, "invalid_request")
    }
}

pub(super) fn routes() -> Router<McpServer> {
    Router::new()
        .route(
            "/.well-known/oauth-protected-resource",
            get(resource_metadata),
        )
        .route(PROTECTED_RESOURCE, get(resource_metadata))
        .route(
            "/.well-known/oauth-authorization-server",
            get(server_metadata),
        )
        .route("/oauth/register", post(register))
        .route("/oauth/authorize", get(authorize))
        .route("/oauth/approve", post(approve))
        .route("/oauth/token", post(token))
        .layer(DefaultBodyLimit::max(16 * 1024))
}

async fn resource_metadata(
    State(server): State<McpServer>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, OAuthError> {
    let endpoint = server.oauth.config.endpoint(&headers)?;
    Ok(Json(json!({
        "resource": endpoint.resource(), "authorization_servers": [endpoint.issuer],
        "bearer_methods_supported": ["header"], "scopes_supported": SCOPES,
    })))
}

async fn server_metadata(
    State(server): State<McpServer>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, OAuthError> {
    let endpoint = server.oauth.config.endpoint(&headers)?;
    Ok(Json(json!({
        "issuer": endpoint.issuer,
        "authorization_endpoint": endpoint.url("/oauth/authorize"),
        "token_endpoint": endpoint.url("/oauth/token"),
        "registration_endpoint": endpoint.url("/oauth/register"),
        "response_types_supported": ["code"], "grant_types_supported": ["authorization_code"],
        "token_endpoint_auth_methods_supported": ["none"], "scopes_supported": SCOPES,
        "code_challenge_methods_supported": ["S256"],
        "authorization_response_iss_parameter_supported": true,
    })))
}

async fn register(
    State(server): State<McpServer>,
    headers: HeaderMap,
    request: Result<Json<RegisterRequest>, axum::extract::rejection::JsonRejection>,
) -> Result<Response, OAuthError> {
    let endpoint = server.oauth.config.endpoint(&headers)?;
    let Json(request) = request.map_err(|_| OAuthError::INVALID_REQUEST)?;
    if request.redirect_uris.is_empty()
        || request.redirect_uris.len() > 10
        || request
            .redirect_uris
            .iter()
            .any(|uri| uri.len() > 2048 || !server.oauth.config.trusts(uri))
    {
        return Err(OAuthError(StatusCode::BAD_REQUEST, "invalid_redirect_uri"));
    }
    if request
        .token_endpoint_auth_method
        .is_some_and(|method| method != "none")
        || request
            .grant_types
            .is_some_and(|types| types != ["authorization_code"])
        || request
            .response_types
            .is_some_and(|types| types != ["code"])
        || request
            .application_type
            .is_some_and(|kind| !matches!(kind.as_str(), "native" | "web"))
    {
        return Err(OAuthError(
            StatusCode::BAD_REQUEST,
            "invalid_client_metadata",
        ));
    }
    let client_name = request
        .client_name
        .unwrap_or_else(|| "MCP client".to_owned());
    if client_name.trim().is_empty()
        || client_name.len() > 128
        || client_name.chars().any(char::is_control)
    {
        return Err(OAuthError(
            StatusCode::BAD_REQUEST,
            "invalid_client_metadata",
        ));
    }
    let mut state = server.oauth.lock()?;
    if state.clients.len() >= CAPACITY {
        return Err(OAuthError::UNAVAILABLE);
    }
    let client = OAuthClient {
        client_id: Uuid::new_v4().to_string(),
        client_name,
        redirect_uris: request.redirect_uris,
        client_id_issued_at: crate::unix_seconds(),
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
        response_types: ["code"],
    };
    state.clients.insert(
        client.client_id.clone(),
        Registration {
            client: client.clone(),
            issuer: endpoint.issuer,
            expires: Instant::now() + REGISTRATION_TTL,
        },
    );
    Ok((
        StatusCode::CREATED,
        [(header::CACHE_CONTROL, "no-store")],
        Json(client),
    )
        .into_response())
}

async fn authorize(
    State(server): State<McpServer>,
    headers: HeaderMap,
    request: Result<Query<AuthorizeRequest>, axum::extract::rejection::QueryRejection>,
) -> Result<Response, OAuthError> {
    let endpoint = server.oauth.config.endpoint(&headers)?;
    let Query(request) = request.map_err(|_| OAuthError::INVALID_REQUEST)?;
    if request.response_type != "code"
        || request.code_challenge_method != "S256"
        || !valid_challenge(&request.code_challenge)
        || !endpoint.checks_resource(request.resource.as_deref())
        || request
            .state
            .as_ref()
            .is_some_and(|state| state.len() > 2048)
        || request.redirect_uri.len() > 2048
    {
        return Err(OAuthError::INVALID_REQUEST);
    }
    let mut state = server.oauth.lock()?;
    let registration = state
        .clients
        .get(&request.client_id)
        .filter(|registration| {
            registration.issuer == endpoint.issuer
                && registration
                    .client
                    .redirect_uris
                    .iter()
                    .any(|registered| redirect_matches(registered, &request.redirect_uri))
        })
        .ok_or(OAuthError::INVALID_REQUEST)?;
    let client = escape_html(&registration.client.client_name);
    let redirect = escape_html(&request.redirect_uri);
    if state.pending.len() >= CAPACITY {
        return Err(OAuthError::UNAVAILABLE);
    }
    let request_id = Uuid::new_v4().simple().to_string();
    let scope = request.scope.unwrap_or(OAuthScope::ReadOnly);
    state.pending.insert(
        request_id.clone(),
        Pending {
            authorization: request,
            scope,
            issuer: endpoint.issuer,
            expires: Instant::now() + PENDING_TTL,
        },
    );
    let scope = scope.name();
    Ok(([
        (header::CACHE_CONTROL, "no-store"),
        (header::CONTENT_SECURITY_POLICY, "default-src 'none'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'"),
        (header::REFERRER_POLICY, "no-referrer"),
    ], Html(format!(
        r#"<!doctype html><html lang="en"><meta charset="utf-8"><title>Authorize MCP client</title>
<h1>Authorize MCP client</h1><p>{client} is requesting {scope} access.</p><p>Redirect URI: {redirect}</p>
<form action="/oauth/approve" method="post">
<input type="hidden" name="request_id" value="{request_id}">
<label>One-time pairing code <input name="pairing_code" type="password" autocomplete="off" required></label>
<button type="submit">Approve</button></form></html>"#,
    ))).into_response())
}

fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

async fn approve(
    State(server): State<McpServer>,
    request: Request,
) -> Result<Response, OAuthError> {
    let endpoint = server.oauth.config.endpoint(request.headers())?;
    let approval = if request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.split(';').next() == Some("application/json"))
    {
        Json::<ApproveRequest>::from_request(request, &())
            .await
            .map_err(|_| OAuthError::INVALID_REQUEST)?
            .0
    } else {
        Form::<ApproveRequest>::from_request(request, &())
            .await
            .map_err(|_| OAuthError::INVALID_REQUEST)?
            .0
    };
    let mut state = server.oauth.lock()?;
    if !state
        .pending
        .get(&approval.request_id)
        .is_some_and(|pending| pending.issuer == endpoint.issuer)
    {
        return Err(OAuthError::INVALID_GRANT);
    }
    let digest: [u8; 32] = Sha256::digest(approval.pairing_code.trim()).into();
    let (stored, pairing) = state
        .pairing
        .get_key_value(&digest)
        .filter(|(stored, _)| bool::from(stored.ct_eq(&digest)))
        .ok_or(OAuthError::ACCESS_DENIED)?;
    let (stored, scope, resources) = (*stored, pairing.scope, pairing.resources.clone());
    let redirect = state.approve(&approval.request_id, scope, resources)?;
    state.pairing.remove(&stored);
    Ok((
        StatusCode::SEE_OTHER,
        [
            (header::LOCATION, redirect.as_str()),
            (header::CACHE_CONTROL, "no-store"),
        ],
    )
        .into_response())
}

async fn token(
    State(server): State<McpServer>,
    headers: HeaderMap,
    request: Result<Form<TokenRequest>, axum::extract::rejection::FormRejection>,
) -> Result<Response, OAuthError> {
    let endpoint = server.oauth.config.endpoint(&headers)?;
    let Form(request) = request.map_err(|_| OAuthError::INVALID_REQUEST)?;
    if request.grant_type != "authorization_code" {
        return Err(OAuthError(
            StatusCode::BAD_REQUEST,
            "unsupported_grant_type",
        ));
    }
    if !valid_verifier(&request.code_verifier)
        || !endpoint.checks_resource(request.resource.as_deref())
    {
        return Err(OAuthError::INVALID_GRANT);
    }
    let mut state = server.oauth.lock()?;
    let digest: [u8; 32] = Sha256::digest(&request.code).into();
    let code = state.codes.get(&digest).ok_or(OAuthError::INVALID_GRANT)?;
    let authorization = &code.pending.authorization;
    if code.pending.issuer != endpoint.issuer
        || authorization.client_id != request.client_id
        || authorization.redirect_uri != request.redirect_uri
        || !state.clients.contains_key(&request.client_id)
        || !bool::from(
            pkce_challenge(&request.code_verifier)
                .as_bytes()
                .ct_eq(authorization.code_challenge.as_bytes()),
        )
    {
        return Err(OAuthError::INVALID_GRANT);
    }
    if state.tokens.len() >= CAPACITY {
        return Err(OAuthError::UNAVAILABLE);
    }
    let code = state
        .codes
        .remove(&digest)
        .expect("validated authorization code exists");
    let access = format!(
        "oauth_{}{}",
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    let expires = Instant::now() + ACCESS_TTL;
    state
        .clients
        .get_mut(&request.client_id)
        .expect("registered client exists")
        .expires = expires + REGISTRATION_TTL;
    state.tokens.insert(
        Sha256::digest(&access).into(),
        Token {
            client_id: request.client_id,
            issuer: endpoint.issuer,
            policy: code.policy,
            expires,
        },
    );
    Ok((
        [
            (header::CACHE_CONTROL, "no-store"),
            (header::PRAGMA, "no-cache"),
        ],
        Json(json!({
            "access_token": access, "token_type": "Bearer", "expires_in": ACCESS_TTL.as_secs(),
            "scope": code.pending.scope.name(),
        })),
    )
        .into_response())
}

fn valid_verifier(verifier: &str) -> bool {
    (43..=128).contains(&verifier.len())
        && verifier
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~'))
}

const BASE64URL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

fn valid_challenge(challenge: &str) -> bool {
    challenge.len() == 43
        && challenge.bytes().all(|byte| BASE64URL.contains(&byte))
        && BASE64URL
            .iter()
            .step_by(4)
            .any(|byte| Some(byte) == challenge.as_bytes().last())
}

// Encode the fixed-size SHA-256 digest as unpadded RFC 4648 base64url.
// The connector manifest has no direct base64 dependency.
fn pkce_challenge(verifier: &str) -> String {
    let digest = Sha256::digest(verifier);
    let mut challenge = String::with_capacity(43);
    for chunk in digest.chunks(3) {
        let a = chunk[0];
        let b = chunk[1];
        challenge.push(BASE64URL[(a >> 2) as usize] as char);
        challenge.push(BASE64URL[((a & 3) << 4 | b >> 4) as usize] as char);
        let c = chunk.get(2).copied().unwrap_or_default();
        challenge.push(BASE64URL[((b & 15) << 2 | c >> 6) as usize] as char);
        if chunk.len() == 3 {
            challenge.push(BASE64URL[(c & 63) as usize] as char);
        }
    }
    challenge
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp::{GrantStore, SqliteMoshiLookup};
    use reqwest::Client;
    use std::sync::Arc;
    use tokio::net::TcpListener;

    const VERIFIER: &str = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const CHALLENGE: &str = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
    const CALLBACK: &str = "http://127.0.0.1:43123/callback?existing=1";

    #[test]
    fn pkce_matches_rfc_7636_vector_and_rejects_noncanonical_encoding() {
        assert!(valid_verifier(VERIFIER));
        assert_eq!(pkce_challenge(VERIFIER), CHALLENGE);
        assert!(valid_challenge(CHALLENGE));
        assert!(!valid_challenge(&format!("{CHALLENGE}=")));
        assert!(!valid_challenge(&format!("{}N", &CHALLENGE[..42])));
        assert!(!valid_verifier("short"));
        assert!(!valid_verifier(&"é".repeat(43)));
    }

    #[tokio::test]
    async fn oauth_routes_issue_bound_scoped_revocable_tokens() {
        let server = McpServer::new(
            Arc::new(SqliteMoshiLookup::in_memory().unwrap()),
            Arc::new(GrantStore::default()),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base = format!("http://{addr}");
        let resource = format!("{base}/mcp");
        let router = server.router();
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let http = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();

        for path in ["/.well-known/oauth-protected-resource", PROTECTED_RESOURCE] {
            let metadata: serde_json::Value = http
                .get(format!("{base}{path}"))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            assert_eq!(metadata["resource"], resource);
            assert_eq!(metadata["authorization_servers"], json!([base]));
        }
        let metadata: serde_json::Value = http
            .get(format!("{base}/.well-known/oauth-authorization-server"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(
            metadata["code_challenge_methods_supported"],
            json!(["S256"])
        );
        assert_eq!(metadata["issuer"], base);
        let missing = http.get(&resource).send().await.unwrap();
        assert_eq!(missing.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(
            missing.headers()[header::WWW_AUTHENTICATE],
            format!("Bearer resource_metadata=\"{base}{PROTECTED_RESOURCE}\"")
        );
        assert_eq!(
            http.get(&resource)
                .header(header::ORIGIN, "https://untrusted.example")
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN
        );

        let register = |redirect: &str| {
            http.post(format!("{base}/oauth/register")).json(&json!({
                "client_name":"<Inspector>", "redirect_uris":[redirect], "application_type":"native",
                "token_endpoint_auth_method":"none", "grant_types":["authorization_code"], "response_types":["code"]
            }))
        };
        for redirect in [
            "https://untrusted.example/callback",
            "http://localhost.evil.example/callback",
            "http://127.0.0.1/callback?code=override",
            "http://127.0.0.1/callback#fragment",
        ] {
            assert_eq!(
                register(redirect).send().await.unwrap().status(),
                StatusCode::BAD_REQUEST
            );
        }
        let response = register(CALLBACK).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        let client: serde_json::Value = response.json().await.unwrap();
        let client_id = client["client_id"].as_str().unwrap();
        assert_eq!(server.list_oauth_clients().unwrap()[0].client_id, client_id);

        let get_auth = |method: &str, redirect: &str, scope: &str| {
            http.get(format!("{base}/oauth/authorize")).query(&[
                ("response_type", "code"),
                ("client_id", client_id),
                ("redirect_uri", redirect),
                ("state", "a + b"),
                ("scope", scope),
                ("code_challenge_method", method),
                ("code_challenge", CHALLENGE),
                ("resource", &resource),
            ])
        };
        assert_eq!(
            get_auth("plain", CALLBACK, "read-only")
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            get_auth("S256", "http://127.0.0.1:43123/wrong", "read-only")
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST
        );
        let callback = "http://127.0.0.1:45444/callback?existing=1";
        let authorize = get_auth("S256", callback, "read-only")
            .send()
            .await
            .unwrap();
        assert_eq!(authorize.status(), StatusCode::OK);
        let page = authorize.text().await.unwrap();
        assert!(page.contains("&lt;Inspector&gt;"));
        let request_id = page
            .split_once("name=\"request_id\" value=\"")
            .unwrap()
            .1
            .split('"')
            .next()
            .unwrap();
        let resources = ResourceScope {
            project_id: Some("p1".into()),
            ..Default::default()
        };
        let pairing = server
            .create_oauth_pairing_code(OAuthScope::ReadOnly, resources.clone())
            .unwrap();
        let approve_url = format!("{base}/oauth/approve");
        let approval = http
            .post(&approve_url)
            .form(&[("request_id", request_id), ("pairing_code", "wrong")])
            .send()
            .await
            .unwrap();
        assert_eq!(approval.status(), StatusCode::FORBIDDEN);
        let approval = http
            .post(&approve_url)
            .form(&[("request_id", request_id), ("pairing_code", &pairing)])
            .send()
            .await
            .unwrap();
        assert_eq!(approval.status(), StatusCode::SEE_OTHER);
        let uri: Url = approval.headers()[header::LOCATION]
            .to_str()
            .unwrap()
            .parse()
            .unwrap();
        assert_eq!(uri.port(), Some(45444));
        let query: HashMap<_, _> = uri.query_pairs().collect();
        assert_eq!(query["existing"], "1");
        assert_eq!(query["state"], "a + b");
        assert_eq!(query["iss"], base);
        let auth_code = &query["code"];
        let second = get_auth("S256", CALLBACK, "full-access")
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        let second_id = second
            .split_once("name=\"request_id\" value=\"")
            .unwrap()
            .1
            .split('"')
            .next()
            .unwrap();
        assert_eq!(
            http.post(&approve_url)
                .json(&json!({"request_id":second_id,"pairing_code":pairing}))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN
        );
        assert!(
            server
                .approve_oauth_request(second_id, OAuthScope::ReadOnly, resources.clone())
                .is_err()
        );
        assert!(
            server
                .approve_oauth_request(second_id, OAuthScope::FullAccess, resources)
                .is_ok()
        );

        let exchange = |verifier: &str, audience: &str, redirect: &str| {
            http.post(format!("{base}/oauth/token")).form(&[
                ("grant_type", "authorization_code"),
                ("code", auth_code.as_ref()),
                ("client_id", client_id),
                ("redirect_uri", redirect),
                ("resource", audience),
                ("code_verifier", verifier),
            ])
        };
        let wrong = exchange(&"a".repeat(43), &resource, callback)
            .send()
            .await
            .unwrap();
        assert_eq!(wrong.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            wrong.json::<serde_json::Value>().await.unwrap()["error"],
            "invalid_grant"
        );
        assert_eq!(
            exchange(VERIFIER, "https://wrong.example/mcp", callback)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            exchange(VERIFIER, &resource, CALLBACK)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST
        );
        let token = exchange(VERIFIER, &resource, callback)
            .send()
            .await
            .unwrap();
        assert_eq!(token.status(), StatusCode::OK);
        assert_eq!(token.headers()[header::CACHE_CONTROL], "no-store");
        let token: serde_json::Value = token.json().await.unwrap();
        assert_eq!(token["expires_in"], 2_592_000);
        assert_eq!(token["scope"], "read-only");
        let access = token["access_token"].as_str().unwrap();
        assert_eq!(
            exchange(VERIFIER, &resource, callback)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST
        );
        let rpc = || {
            http.post(&resource)
                .bearer_auth(access)
                .json(&json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}))
        };
        let tools: serde_json::Value = rpc().send().await.unwrap().json().await.unwrap();
        let tools = tools["result"]["tools"].as_array().unwrap();
        assert!(tools.iter().any(|tool| tool["name"] == "list_tasks"));
        assert!(tools.iter().all(|tool| {
            Tool::from_name(tool["name"].as_str().unwrap())
                .unwrap()
                .read_only()
        }));
        assert_eq!(
            rpc()
                .header(header::HOST, format!("localhost:{}", addr.port()))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::UNAUTHORIZED
        );
        assert!(server.revoke_oauth_client(client_id).unwrap());
        assert!(server.list_oauth_clients().unwrap().is_empty());
        assert_eq!(
            rpc().send().await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
        task.abort();
    }

    #[test]
    fn production_issuer_accepts_exact_trusted_redirects_and_controls_origins() {
        let trusted = "https://chatgpt.com/connector_platform_oauth_redirect";
        let config = OAuthConfig::new(
            "https://mcp.example.test".parse().unwrap(),
            [trusted.parse().unwrap()],
        )
        .unwrap();
        assert!(config.trusts(trusted));
        assert!(!config.trusts("https://chatgpt.com/connector_platform_oauth_redirect/"));
        assert!(!config.trusts("https://chatgpt.com.evil.test/connector_platform_oauth_redirect"));
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, "mcp.example.test".parse().unwrap());
        headers.insert(header::ORIGIN, "https://mcp.example.test".parse().unwrap());
        assert_eq!(
            config.endpoint(&headers).unwrap().resource(),
            "https://mcp.example.test/mcp"
        );
        headers.insert(header::HOST, "localhost".parse().unwrap());
        assert!(config.endpoint(&headers).is_err());
    }

    #[test]
    fn supervised_writes_are_limited_to_scoped_items() {
        let limits = ResourceScope {
            bot_id: Some("b1".into()),
            conversation_id: Some("c1".into()),
            ..Default::default()
        };
        assert!(OAuthScope::Supervised.validate_resources(&limits).is_ok());
        assert!(
            OAuthScope::Supervised
                .validate_resources(&ResourceScope {
                    all_resources: true,
                    ..Default::default()
                })
                .is_err()
        );
        let policy = OAuthScope::Supervised.policy(limits.clone());
        assert!(Tool::ItemAdd.allowed(&policy));
        assert!(!Tool::ScheduleSave.allowed(&policy));
        assert!(Tool::ScheduleSave.allowed(&OAuthScope::FullAccess.policy(limits)));
    }
}
