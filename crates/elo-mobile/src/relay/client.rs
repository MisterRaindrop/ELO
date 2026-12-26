pub(super) mod bridge;
mod socket;

use std::collections::HashMap;
use std::io;
use std::time::Duration;

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde::{Deserialize, Serialize};
use subtle::ConstantTimeEq;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use tokio::sync::{mpsc, oneshot, watch};
use tokio_tungstenite::{
    Connector,
    tungstenite::{self, Message},
};
use url::Url;

use crate::auth::{
    AuthService, PermissionScope, RelayPairingEndpoint, valid_endpoint, valid_fingerprint,
};
use crate::protocol::{DirectEndpoint, DirectKind};
use crate::server::MobileServer;

use super::mux::{MuxError, Role};
pub use super::noise::RelayKind;
use super::noise::{self, Initiator, NoiseError};
pub use bridge::{MuxIo, RelaySession};
use socket::Socket;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const ACK_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_DATA_CONNECTIONS: usize = 32;

#[derive(Debug, thiserror::Error)]
pub enum RelayError {
    #[error("invalid relay settings or protocol message")]
    Invalid,
    #[error("relay connection ended")]
    Closed,
    #[error("relay connection timed out")]
    Timeout,
    #[error("relay WebSocket failed")]
    WebSocket,
    #[error("pinned TLS endpoint requires a certificate-verifying connector")]
    PinRequired,
    #[error("relay I/O failed")]
    Io(#[from] io::Error),
    #[error(transparent)]
    Mux(#[from] MuxError),
    #[error(transparent)]
    Noise(#[from] NoiseError),
}

impl RelayError {
    fn from_ws(error: tungstenite::Error) -> Self {
        match error {
            tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed => {
                Self::Closed
            }
            tungstenite::Error::Io(error) => Self::Io(error),
            _ => Self::WebSocket,
        }
    }
}

/// An application-provided connector for pinned deployments. Its TLS verifier
/// must enforce this fingerprint during the handshake, before credentials are sent.
#[derive(Clone)]
pub struct PinnedTls {
    fingerprint: String,
    connector: Connector,
}

impl PinnedTls {
    pub fn new(fingerprint: String, connector: Connector) -> Result<Self, RelayError> {
        if !valid_fingerprint(&fingerprint) || !matches!(connector, Connector::Rustls(_)) {
            return Err(RelayError::Invalid);
        }
        Ok(Self {
            fingerprint,
            connector,
        })
    }
}

fn tls(pin: Option<&str>, policy: Option<&PinnedTls>) -> Result<Option<Connector>, RelayError> {
    match (pin, policy) {
        (None, None) => Ok(None),
        (Some(pin), Some(policy))
            if bool::from(pin.as_bytes().ct_eq(policy.fingerprint.as_bytes())) =>
        {
            Ok(Some(policy.connector.clone()))
        }
        _ => Err(RelayError::PinRequired),
    }
}

fn relay_url(url: &Url, pin: Option<&str>) -> Result<(), RelayError> {
    if !valid_endpoint(url, "wss")
        || (pin.is_some_and(|pin| !valid_fingerprint(pin)))
        || (pin.is_none() && !matches!(url.host(), Some(url::Host::Domain(_))))
    {
        return Err(RelayError::Invalid);
    }
    Ok(())
}

async fn connect(
    url: &Url,
    headers: &[(&str, &str)],
    connector: Option<Connector>,
) -> Result<Socket, RelayError> {
    tokio::time::timeout(CONNECT_TIMEOUT, Socket::connect(url, headers, connector))
        .await
        .map_err(|_| RelayError::Timeout)?
}

pub struct RelayClientConfig {
    pub invitation: RelayPairingEndpoint,
    pub access_token: String,
    pub tls: Option<PinnedTls>,
}

impl RelayClientConfig {
    pub async fn connect(&self, kind: RelayKind) -> Result<RelaySession, RelayError> {
        let relay = &self.invitation;
        relay_url(&relay.url, relay.fingerprint.as_deref())?;
        if !super::valid_identifier(&relay.server_id)
            || !crate::auth::valid_text(&self.access_token, 200)
        {
            return Err(RelayError::Invalid);
        }
        let connector = tls(relay.fingerprint.as_deref(), self.tls.as_ref())?;
        let mut url = relay.url.clone();
        url.query_pairs_mut().extend_pairs([
            ("v", "1"),
            ("role", "client"),
            ("serverId", &relay.server_id),
            ("kind", kind.as_str()),
        ]);
        let mut socket =
            connect(&url, &[("X-Moshi-Access", &self.access_token)], connector).await?;
        let (initiator, first) = Initiator::start(
            &relay.public_key,
            &relay.server_id,
            kind,
            noise::FLAG_WIDE_MUX,
        )?;
        socket.send(Message::Binary(first.to_vec().into())).await?;
        let reply = read_handshake(&mut socket).await?;
        let noise = initiator.finish(&reply)?.transport;
        Ok(RelaySession::start(socket, noise, Role::Initiator))
    }
}

pub struct DirectCandidate {
    pub endpoint: DirectEndpoint,
    pub tls: PinnedTls,
}

pub struct DirectSocket(Socket);

impl DirectSocket {
    pub async fn receive(&mut self) -> Result<Message, RelayError> {
        self.0.recv().await
    }
    pub async fn send(&mut self, message: Message) -> Result<(), RelayError> {
        self.0.send(message).await
    }
}

pub enum MobileConnection {
    Direct(DirectKind, Box<DirectSocket>),
    Relay(RelaySession),
}

/// Prefer the paired LAN identity, then Tailscale, then an encrypted relay
/// stream. Only the two mobile streaming routes are valid direct WS targets.
pub async fn connect_preferred(
    direct: &[DirectCandidate],
    relay: Option<&RelayClientConfig>,
    path: &str,
    token: &str,
    kind: RelayKind,
) -> Result<MobileConnection, RelayError> {
    if !matches!(
        path.split_once('?').map_or(path, |(path, _)| path),
        "/v1/events" | "/v1/terminal/stream"
    ) || path.contains('#')
        || !crate::auth::valid_text(token, 193)
    {
        return Err(RelayError::Invalid);
    }
    let authorization = format!("Bearer {token}");
    for kind in [DirectKind::Lan, DirectKind::Tailscale] {
        for candidate in direct
            .iter()
            .filter(|candidate| candidate.endpoint.kind == kind)
        {
            let Ok(base) = Url::parse(&candidate.endpoint.url) else {
                continue;
            };
            if !valid_endpoint(&base, "https") {
                continue;
            }
            let Ok(mut url) = base.join(path) else {
                continue;
            };
            if url.set_scheme("wss").is_err() {
                continue;
            }
            let Ok(connector) = tls(Some(&candidate.endpoint.fingerprint), Some(&candidate.tls))
            else {
                continue;
            };
            if let Ok(socket) = connect(&url, &[("Authorization", &authorization)], connector).await
            {
                return Ok(MobileConnection::Direct(
                    kind,
                    Box::new(DirectSocket(socket)),
                ));
            }
        }
    }
    let relay = relay.ok_or(RelayError::Closed)?;
    relay.connect(kind).await.map(MobileConnection::Relay)
}

#[derive(Clone)]
pub struct RelayServerConfig {
    pub endpoint: RelayPairingEndpoint,
    pub server_secret: String,
    pub tls: Option<PinnedTls>,
}

impl RelayServerConfig {
    fn validate(&self) -> Result<(), RelayError> {
        relay_url(&self.endpoint.url, self.endpoint.fingerprint.as_deref())?;
        if !super::valid_identifier(&self.endpoint.server_id)
            || !(1..=512).contains(&self.server_secret.len())
            || !self
                .server_secret
                .bytes()
                .all(|byte| (b'!'..=b'~').contains(&byte))
        {
            return Err(RelayError::Invalid);
        }
        tls(self.endpoint.fingerprint.as_deref(), self.tls.as_ref())?;
        Ok(())
    }

    async fn dial(&self, data: Option<(&str, u64)>) -> Result<Socket, RelayError> {
        let mut url = self.endpoint.url.clone();
        url.query_pairs_mut().extend_pairs([
            ("v", "1"),
            ("role", "server"),
            ("serverId", &self.endpoint.server_id),
        ]);
        if let Some((id, generation)) = data {
            url.query_pairs_mut()
                .append_pair("connectionId", id)
                .append_pair("controlGen", &generation.to_string());
        }
        let authorization = format!("Bearer {}", self.server_secret);
        connect(
            &url,
            &[("Authorization", &authorization)],
            tls(self.endpoint.fingerprint.as_deref(), self.tls.as_ref())?,
        )
        .await
    }
}

#[derive(Clone)]
pub(crate) struct RelaySync(mpsc::Sender<ControlCommand>);

enum ControlCommand {
    Refresh(oneshot::Sender<()>),
    Invalidate(Option<String>),
}

impl RelaySync {
    pub(crate) async fn refresh(&self) -> CoreResult<()> {
        let fail = || {
            CoreError::retryable(
                ErrorCode::Unavailable,
                "relay allowlist could not be confirmed",
            )
        };
        let (send, receive) = oneshot::channel();
        if self.0.try_send(ControlCommand::Refresh(send)).is_err() {
            return Err(fail());
        }
        tokio::time::timeout(ACK_TIMEOUT + Duration::from_secs(1), receive)
            .await
            .map_err(|_| fail())?
            .map_err(|_| fail())
    }

    pub(crate) fn invalidate(&self, id: Option<String>) {
        let _ = self.0.try_send(ControlCommand::Invalidate(id));
    }
}

pub struct RelayServer {
    server: MobileServer,
    config: RelayServerConfig,
    stop: watch::Sender<bool>,
    task: tokio::task::JoinHandle<()>,
}

impl RelayServer {
    pub fn start(
        server: MobileServer,
        config: RelayServerConfig,
        private_key: [u8; 32],
    ) -> Result<Self, RelayError> {
        config.validate()?;
        use sha2::{Digest, Sha256};
        use snow::resolvers::{CryptoResolver, DefaultResolver};
        let mut key = DefaultResolver
            .resolve_dh(&snow::params::DHChoice::Curve25519)
            .ok_or(RelayError::Invalid)?;
        key.set(&private_key);
        let identity = hex::encode(Sha256::digest(config.endpoint.public_key));
        if !bool::from(key.pubkey().ct_eq(&config.endpoint.public_key))
            || server.auth().relay_identity.as_deref() != Some(identity.as_str())
        {
            return Err(RelayError::Invalid);
        }

        let (send, mut commands) = mpsc::channel(32);
        server.install_relay_sync(RelaySync(send));
        let (stop, mut stopping) = watch::channel(false);
        let runner = server.clone();
        let settings = config.clone();
        let task = tokio::spawn(async move {
            let mut backoff = Duration::from_millis(500);
            loop {
                let started = tokio::time::Instant::now();
                tokio::select! {
                    _ = stopping.changed() => break,
                    result = control(&runner, &settings, &private_key, &mut commands) => {
                        if let Err(error) = result { tracing::debug!(%error, "mobile relay disconnected"); }
                    }
                }
                if started.elapsed() > Duration::from_secs(30) {
                    backoff = Duration::from_millis(500);
                }
                tokio::select! {
                    _ = stopping.changed() => break,
                    _ = tokio::time::sleep(backoff) => {},
                }
                backoff = (backoff * 2).min(Duration::from_secs(15));
            }
        });
        Ok(Self {
            server,
            config,
            stop,
            task,
        })
    }

    pub async fn create_pairing(&self, scope: PermissionScope) -> CoreResult<String> {
        let invitation = self
            .server
            .auth()
            .create_relay_pairing(&self.config.endpoint, scope)
            .map_err(|error| crate::server::ApiError::from(error).0)?;
        self.server.sync_relay().await?;
        Ok(invitation)
    }

    pub async fn stop(mut self) {
        self.stop.send_replace(true);
        let _ = (&mut self.task).await;
    }
}

impl Drop for RelayServer {
    fn drop(&mut self) {
        self.stop.send_replace(true);
        self.task.abort();
    }
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum ControlEvent {
    HelloAck {
        control_gen: u64,
    },
    AllowlistAck {
        control_gen: u64,
        revision: u64,
    },
    Connected {
        control_gen: u64,
        connection_id: String,
        device_id: String,
        kind: RelayKind,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Allowlist {
    #[serde(rename = "type")]
    kind: &'static str,
    control_gen: u64,
    revision: u64,
    devices: Vec<AllowlistDevice>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pairing: Option<AllowlistPairing>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AllowlistDevice {
    device_id: String,
    token_hash: String,
    expires_at: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AllowlistPairing {
    hash: String,
    expires_at: String,
}

fn timestamp(ms: i64) -> Result<String, RelayError> {
    OffsetDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000)
        .map_err(|_| RelayError::Invalid)?
        .format(&Rfc3339)
        .map_err(|_| RelayError::Invalid)
}

fn allowlist(auth: &AuthService, control_gen: u64, revision: u64) -> Result<Allowlist, RelayError> {
    let devices = auth
        .active_devices()
        .unwrap_or_default()
        .iter()
        .filter(|device| {
            device.identity_scope.is_some() && device.identity_scope == auth.relay_identity
        })
        .filter_map(|device| device.relay_digest.map(|digest| (device, digest)))
        .map(|(device, digest)| {
            Ok(AllowlistDevice {
                device_id: device.id.clone(),
                token_hash: hex::encode(digest),
                expires_at: timestamp(device.expires_at_ms)?,
            })
        })
        .collect::<Result<_, RelayError>>()?;
    let pairing = auth
        .relay_pairing()
        .map(|(digest, expires_at)| {
            Ok::<_, RelayError>(AllowlistPairing {
                hash: hex::encode(digest),
                expires_at: timestamp(expires_at)?,
            })
        })
        .transpose()?;
    Ok(Allowlist {
        kind: "allowlist_set",
        control_gen,
        revision,
        devices,
        pairing,
    })
}

struct DataTask {
    owner: String,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for DataTask {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn control(
    server: &MobileServer,
    config: &RelayServerConfig,
    private_key: &[u8; 32],
    commands: &mut mpsc::Receiver<ControlCommand>,
) -> Result<(), RelayError> {
    let mut socket = config.dial(None).await?;
    let hello = tokio::time::timeout(CONNECT_TIMEOUT, socket.recv())
        .await
        .map_err(|_| RelayError::Timeout)??;
    let Message::Text(hello) = hello else {
        return Err(RelayError::Invalid);
    };
    let Ok(ControlEvent::HelloAck { control_gen }) = serde_json::from_str(&hello) else {
        return Err(RelayError::Invalid);
    };
    let mut data = HashMap::<String, DataTask>::new();
    let mut revision = 0u64;
    let mut dirty = true;
    let mut waiters = Vec::new();
    let mut confirming: Vec<oneshot::Sender<()>> = Vec::new();
    let mut ack_deadline = None;
    let mut last_pong = tokio::time::Instant::now();
    let mut heartbeat =
        tokio::time::interval_at(last_pong + Duration::from_secs(15), Duration::from_secs(15));
    loop {
        if dirty && ack_deadline.is_none() {
            dirty = false;
            revision = revision.checked_add(1).ok_or(RelayError::Invalid)?;
            confirming = std::mem::take(&mut waiters);
            let list = server
                .auth_worker(move |auth| allowlist(auth, control_gen, revision))
                .await
                .map_err(|_| RelayError::Invalid)??;
            let message = serde_json::to_string(&list).map_err(|_| RelayError::Invalid)?;
            socket.send(Message::Text(message.into())).await?;
            ack_deadline = Some(tokio::time::Instant::now() + ACK_TIMEOUT);
        }
        tokio::select! {
            _ = async {
                if let Some(deadline) = ack_deadline { tokio::time::sleep_until(deadline).await }
                else { std::future::pending::<()>().await }
            } => return Err(RelayError::Timeout),
            _ = heartbeat.tick() => {
                if last_pong.elapsed() > Duration::from_secs(35) { return Err(RelayError::Timeout); }
                socket.send(Message::Ping(tungstenite::Bytes::new())).await?;
                dirty = true;
            }
            command = commands.recv() => match command {
                Some(ControlCommand::Refresh(waiter)) => { waiters.push(waiter); dirty = true; }
                Some(ControlCommand::Invalidate(owner)) => {
                    data.retain(|_, task| owner.as_ref().is_some_and(|owner| *owner != task.owner && task.owner != "pairing"));
                    dirty = true;
                }
                None => return Ok(()),
            },
            received = socket.recv() => {
                match received? {
                    Message::Ping(bytes) => socket.send(Message::Pong(bytes)).await?,
                    Message::Pong(_) => last_pong = tokio::time::Instant::now(),
                    Message::Close(_) => return Ok(()),
                    Message::Text(text) => match serde_json::from_str(&text).map_err(|_| RelayError::Invalid)? {
                        ControlEvent::AllowlistAck { control_gen: generation, revision: acknowledged }
                            if generation == control_gen && acknowledged == revision && ack_deadline.take().is_some() => {
                            for waiter in confirming.drain(..) { let _ = waiter.send(()); }
                        }
                        ControlEvent::Connected { control_gen: generation, connection_id, device_id, kind }
                            if generation == control_gen && connection_id.len() == 32
                                && connection_id.bytes().all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
                                && super::valid_identifier(&device_id) => {
                            data.retain(|_, task| !task.task.is_finished());
                            if data.len() >= MAX_DATA_CONNECTIONS || data.contains_key(&connection_id) { continue; }
                            if device_id != "pairing" && !server.auth_worker(AuthService::active_devices)
                                .await.map_err(|_| RelayError::Invalid)?.is_ok_and(|devices| devices.iter()
                                .any(|device| device.id == device_id && device.identity_scope == server.auth().relay_identity))
                            {
                                continue;
                            }
                            let owner = device_id.clone();
                            let connection = connection_id.clone();
                            let server = server.clone();
                            let config = config.clone();
                            let private_key = *private_key;
                            let task = tokio::spawn(async move {
                                if let Err(error) = serve_data(server, config, private_key, control_gen, connection, device_id, kind).await {
                                    tracing::debug!(%error, "mobile relay data connection ended");
                                }
                            });
                            data.insert(connection_id, DataTask { owner, task });
                        }
                        _ => {}
                    },
                    _ => return Err(RelayError::Invalid),
                }
            }
        }
    }
}

async fn read_handshake(socket: &mut Socket) -> Result<tungstenite::Bytes, RelayError> {
    tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            match socket.recv().await? {
                Message::Binary(bytes) => return Ok(bytes),
                Message::Ping(bytes) => socket.send(Message::Pong(bytes)).await?,
                Message::Pong(_) => {}
                Message::Close(_) => return Err(RelayError::Closed),
                _ => return Err(RelayError::Invalid),
            }
        }
    })
    .await
    .map_err(|_| RelayError::Timeout)?
}

async fn serve_data(
    server: MobileServer,
    config: RelayServerConfig,
    private_key: [u8; 32],
    generation: u64,
    connection: String,
    owner: String,
    kind: RelayKind,
) -> Result<(), RelayError> {
    let mut socket = config.dial(Some((&connection, generation))).await?;
    let hello = read_handshake(&mut socket).await?;
    let (reply, handshake) = noise::respond(
        &private_key,
        &config.endpoint.server_id,
        kind,
        &hello,
        noise::FLAG_WIDE_MUX,
    )?;
    socket.send(Message::Binary(reply.to_vec().into())).await?;
    let mut session = RelaySession::start(socket, handshake.transport, Role::Responder);
    let listener = session.take_listener().ok_or(RelayError::Closed)?;
    tokio::select! {
        result = session.wait() => result,
        result = async { axum::serve(listener, server.relay_router(owner)).await } => result.map_err(RelayError::Io),
    }
}
