use std::collections::BTreeMap;
use std::net::{Ipv4Addr, SocketAddr};
use std::time::Duration;

use axum::Json;
use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::State;
use axum::http::{Method, Request, StatusCode, header};
use axum::response::{IntoResponse, Response};
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use rusqlite::{OptionalExtension, params};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::browser::BrowserAction;
use crate::config::Location;
use crate::db::{db_error, io_error};
use crate::engine::{AskDecision, AutopilotEngine, SpawnWorker, optional_bool, optional_str};
use crate::process::Cancellation;
use crate::store::{AutopilotStore, Entity, nonempty};

const MAX_BODY_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, Default)]
pub struct GrantOptions {
    pub depth: u32,
    pub read_only: bool,
    pub worker_id: Option<String>,
    /// Set only when a trusted client grants decision authority to a human.
    pub can_approve: bool,
    pub expires_in: Option<Duration>,
}

pub struct ControlGrant {
    pub url: String,
    pub token: String,
    pub run_id: String,
    pub depth: u32,
    pub read_only: bool,
    pub worker_id: Option<String>,
    id: String,
    access: ControlAccess,
}

impl ControlGrant {
    pub fn revoke(&self) -> CoreResult<()> {
        self.access.store.delete(Entity::Token, &self.id)?;
        Ok(())
    }

    pub fn environment(
        &self,
        cli: &str,
        remote_port: Option<u16>,
    ) -> CoreResult<BTreeMap<String, String>> {
        let url = match remote_port {
            Some(0) => {
                return Err(CoreError::invalid_argument(
                    "Remote forwarding port must be nonzero",
                ));
            }
            Some(port) => format!("http://127.0.0.1:{port}"),
            None => self.url.clone(),
        };
        Ok(BTreeMap::from([
            ("MOSHI_API_URL".into(), url),
            ("MOSHI_RUN_TOKEN".into(), self.token.clone()),
            ("MOSHI_RUN_ID".into(), self.run_id.clone()),
            ("MOSHI_CLI_COMMAND".into(), cli.into()),
        ]))
    }
    pub(crate) fn launch_config(&self, location: &Location) -> CoreResult<ControlLaunch> {
        if location.is_local() {
            return Ok(ControlLaunch {
                env: self.environment("elo", None)?,
                ssh_args: Vec::new(),
            });
        }
        let local = self
            .url
            .rsplit_once(':')
            .and_then(|(_, port)| port.parse::<u16>().ok())
            .ok_or_else(|| CoreError::internal("ControlServer has no local port"))?;
        let random = Uuid::new_v4();
        let remote =
            30_000 + u16::from_be_bytes([random.as_bytes()[0], random.as_bytes()[1]]) % 30_000;
        Ok(ControlLaunch {
            env: self.environment("elo", Some(remote))?,
            ssh_args: reverse_tunnel_args(local, remote)?,
        })
    }
}

#[derive(Clone, Default)]
pub(crate) struct ControlLaunch {
    pub env: BTreeMap<String, String>,
    pub ssh_args: Vec<String>,
}

#[derive(Clone)]
pub(crate) struct ControlAccess {
    url: String,
    audience: String,
    store: AutopilotStore,
    shutdown: Cancellation,
}

impl ControlAccess {
    pub(crate) fn is_running(&self) -> bool {
        !self.shutdown.is_cancelled()
    }

    pub(crate) fn issue(&self, run_id: &str, options: GrantOptions) -> CoreResult<ControlGrant> {
        let run_id = run_id.trim();
        let token = format!(
            "{}{}{}",
            Uuid::new_v4().simple(),
            Uuid::new_v4().simple(),
            Uuid::new_v4().simple()
        );
        let expires_at = options
            .expires_in
            .map(|duration| {
                let duration = time::Duration::try_from(duration)
                    .map_err(|e| CoreError::invalid_argument(e.to_string()))?;
                OffsetDateTime::now_utc()
                    .checked_add(duration)
                    .ok_or_else(|| CoreError::invalid_argument("Token expiry is out of range"))?
                    .format(&Rfc3339)
                    .map_err(|e| CoreError::invalid_argument(e.to_string()))
            })
            .transpose()?;
        let id = Uuid::new_v4().to_string();
        let read_only = self.store.transaction(|r| {
            if !self.is_running() {
                return Err(CoreError::new(
                    ErrorCode::Unavailable,
                    "ControlServer is stopped",
                ));
            }
            let run = r.require(Entity::Run, run_id)?;
            let mut read_only = options.read_only || run["readOnly"] == true;
            if let Some(worker) = options.worker_id.as_deref() {
                let worker = r.require(Entity::Worker, worker)?;
                if worker["parentRunId"] != run_id {
                    return Err(CoreError::forbidden("Worker belongs to a different run"));
                }
                if options.can_approve {
                    return Err(CoreError::forbidden(
                        "Workers cannot receive approval authority",
                    ));
                }
                read_only |= worker["readOnly"] == true;
            }
            r.create(
                Entity::Token,
                json!({
                    "id":id,"runId":run_id,"digest":digest(&token),"audience":self.audience,
                    "depth":options.depth,"readOnly":read_only,"workerId":options.worker_id,
                    "canApprove":options.can_approve,"expiresAt":expires_at,
                }),
            )?;
            Ok(read_only)
        })?;
        Ok(ControlGrant {
            url: self.url.clone(),
            token,
            run_id: run_id.into(),
            id,
            access: self.clone(),
            depth: options.depth,
            read_only,
            worker_id: options.worker_id,
        })
    }

    pub(crate) fn revoke_run(&self, run_id: &str) -> CoreResult<()> {
        self.store.transaction(|r| {
            r.0.execute(
                "DELETE FROM autopilot_control_tokens WHERE audience=?1 AND run_id=?2",
                params![self.audience, run_id],
            )
            .map_err(db_error)?;
            Ok(())
        })
    }

    fn revoke_all(&self) -> CoreResult<()> {
        self.store.transaction(|r| {
            r.0.execute(
                "DELETE FROM autopilot_control_tokens WHERE audience=?1",
                [&self.audience],
            )
            .map_err(db_error)?;
            Ok(())
        })
    }

    fn authenticate(&self, request: &Request<Body>) -> CoreResult<Authenticated> {
        let invalid = || {
            CoreError::new(
                ErrorCode::Unauthorized,
                "Unauthorized: invalid or revoked run token.",
            )
        };
        let token = request
            .headers()
            .get(header::AUTHORIZATION)
            .and_then(|h| h.to_str().ok())
            .and_then(|h| h.strip_prefix("Bearer "))
            .map(str::trim)
            .filter(|token| token.len() == 96 && token.bytes().all(|byte| byte.is_ascii_hexdigit()))
            .ok_or_else(invalid)?;
        let (grant, expires_at) = self.store.read(|r| {
            r.0.query_row(
                "SELECT run_id, depth, read_only, can_approve, expires_at
                 FROM autopilot_control_tokens WHERE audience=?1 AND digest=?2",
                params![self.audience, digest(token)],
                |row| {
                    Ok((
                        Authenticated {
                            run_id: row.get(0)?,
                            depth: row.get(1)?,
                            read_only: row.get(2)?,
                            can_approve: row.get(3)?,
                        },
                        row.get::<_, Option<String>>(4)?,
                    ))
                },
            )
            .optional()
            .map_err(db_error)?
            .ok_or_else(invalid)
        })?;
        if expires_at.as_deref().is_some_and(|at| {
            OffsetDateTime::parse(at, &Rfc3339).map_or(true, |at| at <= OffsetDateTime::now_utc())
        }) {
            return Err(invalid());
        }
        Ok(grant)
    }
}

struct Authenticated {
    run_id: String,
    depth: u32,
    read_only: bool,
    can_approve: bool,
}

#[derive(Clone)]
struct ServerState {
    engine: AutopilotEngine,
    access: ControlAccess,
}

pub struct ControlServer {
    address: SocketAddr,
    access: ControlAccess,
    task: Option<JoinHandle<std::io::Result<()>>>,
}

impl ControlServer {
    pub async fn start(engine: AutopilotEngine) -> CoreResult<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .map_err(io_error)?;
        let address = listener.local_addr().map_err(io_error)?;
        let access = ControlAccess {
            url: format!("http://{address}"),
            audience: Uuid::new_v4().to_string(),
            store: engine.store().clone(),
            shutdown: Cancellation::default(),
        };
        engine.set_control(access.clone())?;
        let router = Router::new().fallback(dispatch).with_state(ServerState {
            engine,
            access: access.clone(),
        });
        let shutdown = access.shutdown.clone();
        let task = tokio::spawn(async move {
            axum::serve(listener, router)
                .with_graceful_shutdown(async move { shutdown.cancelled().await })
                .await
        });
        Ok(Self {
            address,
            access,
            task: Some(task),
        })
    }

    pub fn address(&self) -> SocketAddr {
        self.address
    }
    pub fn url(&self) -> &str {
        &self.access.url
    }

    pub fn issue_grant(&self, id: &str, options: GrantOptions) -> CoreResult<ControlGrant> {
        self.access.issue(id, options)
    }

    pub fn revoke_run(&self, id: &str) -> CoreResult<()> {
        self.access.revoke_run(id)
    }

    pub async fn shutdown(mut self) -> CoreResult<()> {
        self.access.shutdown.cancel();
        self.access.revoke_all()?;
        if let Some(mut task) = self.task.take() {
            match tokio::time::timeout(Duration::from_secs(2), &mut task).await {
                Ok(result) => result
                    .map_err(|e| CoreError::internal(e.to_string()))?
                    .map_err(io_error)?,
                Err(_) => task.abort(),
            }
        }
        Ok(())
    }
}

impl Drop for ControlServer {
    fn drop(&mut self) {
        self.access.shutdown.cancel();
        if let Some(task) = self.task.take() {
            task.abort();
            if let Err(error) = self.access.revoke_all() {
                tracing::warn!(%error, "Could not revoke Autopilot control grants during shutdown");
            }
        }
    }
}

pub fn reverse_tunnel_args(local: u16, remote: u16) -> CoreResult<Vec<String>> {
    if local == 0 || remote == 0 {
        return Err(CoreError::invalid_argument(
            "SSH tunnel ports must be nonzero",
        ));
    }
    Ok(vec![
        "-R".into(),
        format!("127.0.0.1:{remote}:127.0.0.1:{local}"),
        "-o".into(),
        "ExitOnForwardFailure=yes".into(),
    ])
}

async fn dispatch(State(state): State<ServerState>, request: Request<Body>) -> Response {
    let result = tokio::select! {
        biased;
        () = state.access.shutdown.cancelled() => Err(CoreError::new(ErrorCode::Unavailable, "ControlServer is stopping").into()),
        result = route(&state, request) => result,
    };
    match result {
        Ok(result) => respond(StatusCode::OK, json!({"ok":true,"result":result})),
        Err(HttpError(status, message)) => respond(status, json!({"ok":false,"error":message})),
    }
}

async fn route(state: &ServerState, request: Request<Body>) -> Result<Value, HttpError> {
    let host = request
        .headers()
        .get(header::HOST)
        .and_then(|h| h.to_str().ok())
        .unwrap_or_default();
    if request.headers().contains_key(header::ORIGIN) || !loopback_host(host) {
        return Err(HttpError(
            StatusCode::FORBIDDEN,
            "Forbidden host or origin.".into(),
        ));
    }
    let grant = state.access.authenticate(&request)?;
    let method = request.method().clone();
    let path = request.uri().path().to_owned();
    let requested = path.strip_prefix("/v1/").unwrap_or_default();
    let route = if let Some(rest) = requested.strip_prefix("runs/") {
        let (run_id, route) = rest.split_once('/').unwrap_or((rest, "status"));
        if run_id != grant.run_id {
            return Err(CoreError::forbidden("Token does not grant access to this run").into());
        }
        route
    } else {
        requested
    };
    let id = grant.run_id.as_str();
    let engine = &state.engine;

    match route {
        "status" => {
            require_method(&method, Method::GET)?;
            Ok(engine.status(id)?)
        }
        "logs" | "events" => {
            require_method(&method, Method::GET)?;
            Ok(json!(engine.store().list(Entity::Event, Some(id))?))
        }
        "artifacts" => {
            require_method(&method, Method::GET)?;
            Ok(json!(engine.store().list(Entity::Artifact, Some(id))?))
        }
        route if route.starts_with("artifacts/") => {
            require_method(&method, Method::GET)?;
            let artifact = engine
                .store()
                .require(Entity::Artifact, &route["artifacts/".len()..])?;
            if artifact["runId"] != id {
                return Err(CoreError::forbidden("Artifact belongs to a different run").into());
            }
            Ok(artifact)
        }
        "cancel" => {
            require_method(&method, Method::POST)?;
            Ok(engine.cancel(id).await?)
        }
        "approve" => {
            require_method(&method, Method::POST)?;
            if !grant.can_approve {
                return Err(CoreError::forbidden("Token does not grant approval authority").into());
            }
            let body = read_body(request, true).await?;
            let approval = optional_str(&body, "approvalId")?;
            let approved = optional_bool(&body, "approved")?.unwrap_or(true);
            Ok(engine.decide_approval(id, approval, approved, "desktop")?)
        }
        "worker/spawn" => {
            require_method(&method, Method::POST)?;
            let body = read_body(request, false).await?;
            for field in ["readOnly", "worktree"] {
                optional_bool(&body, field)?;
            }
            optional_str(&body, "backend")?;
            let req = decode::<SpawnWorker>(body)?;
            Ok(engine
                .spawn_worker(id, grant.depth, grant.read_only, req)
                .await?)
        }
        "worker/wait" => {
            require_method(&method, Method::POST)?;
            let body = read_body(request, false).await?;
            let worker_id = nonempty(&body["workerId"], "workerId")?;
            let timeout = body
                .get("timeoutMs")
                .map(|value| {
                    value
                        .as_f64()
                        .filter(|ms| *ms > 0.0)
                        .and_then(|ms| Duration::try_from_secs_f64(ms / 1000.0).ok())
                        .ok_or_else(|| {
                            CoreError::invalid_argument(
                                "Field \"timeoutMs\" must be a positive number.",
                            )
                        })
                })
                .transpose()?;
            Ok(engine.wait_worker(id, worker_id, timeout).await?)
        }
        "ask" => {
            require_method(&method, Method::POST)?;
            let body = read_body(request, false).await?;
            optional_bool(&body, "allowCustom")?;
            if body.get("options").is_some_and(|v| !v.is_array()) {
                return Err(CoreError::invalid_argument(
                    "Field \"options\" must be an array of strings.",
                )
                .into());
            }
            Ok(engine.ask(id, decode::<AskDecision>(body)?).await?)
        }
        "verify" => {
            require_method(&method, Method::POST)?;
            let body = read_body(request, true).await?;
            let commands = body
                .get("commands")
                .map(|commands| {
                    commands
                        .as_array()
                        .ok_or_else(|| {
                            CoreError::invalid_argument(
                                "Field \"commands\" must be an array of non-empty strings.",
                            )
                        })?
                        .iter()
                        .map(|command| nonempty(command, "commands").map(str::to_owned))
                        .collect::<CoreResult<Vec<_>>>()
                })
                .transpose()?;
            Ok(engine.verify(id, commands, grant.read_only).await?)
        }
        "finding/add" => {
            require_method(&method, Method::POST)?;
            Ok(engine.add_finding(id, read_body(request, false).await?)?)
        }
        "browser" => {
            require_method(&method, Method::POST)?;
            let body = read_body(request, false).await?;
            let action = decode::<BrowserAction>(body["action"].clone())?;
            Ok(engine
                .browser_action(id, action, optional_str(&body, "url")?)
                .await?)
        }
        _ => Err(HttpError(
            StatusCode::NOT_FOUND,
            format!("Unknown endpoint: {path}"),
        )),
    }
}

fn digest(token: &str) -> String {
    hex::encode(Sha256::digest(token))
}

fn loopback_host(host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    ["localhost", "127.0.0.1", "[::1]"].iter().any(|name| {
        host == *name
            || host
                .strip_prefix(name)
                .and_then(|suffix| suffix.strip_prefix(':'))
                .is_some_and(|port| {
                    (1..=5).contains(&port.len()) && port.bytes().all(|b| b.is_ascii_digit())
                })
    })
}

fn require_method(actual: &Method, expected: Method) -> Result<(), HttpError> {
    if actual == expected {
        Ok(())
    } else {
        Err(HttpError(
            StatusCode::METHOD_NOT_ALLOWED,
            format!("Method not allowed; expected {expected}."),
        ))
    }
}

fn respond(status: StatusCode, body: Value) -> Response {
    (status, [(header::CACHE_CONTROL, "no-store")], Json(body)).into_response()
}

fn decode<T: DeserializeOwned>(value: Value) -> CoreResult<T> {
    serde_json::from_value(value).map_err(|e| CoreError::invalid_argument(e.to_string()))
}

async fn read_body(request: Request<Body>, allow_empty: bool) -> Result<Value, HttpError> {
    let bytes = to_bytes(request.into_body(), MAX_BODY_BYTES)
        .await
        .map_err(|error| {
            if std::error::Error::source(&error)
                .is_some_and(|e| e.to_string().contains("length limit"))
            {
                HttpError(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "Request body exceeds 2 MiB limit.".into(),
                )
            } else {
                HttpError(
                    StatusCode::BAD_REQUEST,
                    "Could not read request body.".into(),
                )
            }
        })?;
    if allow_empty && bytes.iter().all(u8::is_ascii_whitespace) {
        return Ok(json!({}));
    }
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| {
        HttpError(
            StatusCode::BAD_REQUEST,
            "Invalid JSON in request body.".into(),
        )
    })?;
    if !value.is_object() {
        return Err(HttpError(
            StatusCode::BAD_REQUEST,
            "Request body must be a JSON object.".into(),
        ));
    }
    Ok(value)
}

struct HttpError(StatusCode, String);

impl From<CoreError> for HttpError {
    fn from(error: CoreError) -> Self {
        let status = match error.code {
            ErrorCode::InvalidArgument => StatusCode::BAD_REQUEST,
            ErrorCode::Unauthorized => StatusCode::UNAUTHORIZED,
            ErrorCode::Forbidden => StatusCode::FORBIDDEN,
            ErrorCode::NotFound => StatusCode::NOT_FOUND,
            ErrorCode::Conflict | ErrorCode::Cancelled => StatusCode::CONFLICT,
            ErrorCode::Timeout => StatusCode::GATEWAY_TIMEOUT,
            ErrorCode::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        };
        Self(status, error.message)
    }
}

#[cfg(test)]
mod tests;
