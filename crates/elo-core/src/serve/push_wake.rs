//! RFC 0003 §3.5. The only payload type accepted by the producer API is
//! WakeEvent. No card, host name, session, tool or transcript is serialized.
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use elo_core_net::{DualHttpClientPool, DualProxyConfig, NetworkProxyConfig, ProxyMode};
use elo_mobile::auth::valid_fingerprint;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::{Mutex, Semaphore};
use tokio::time::{Instant, timeout_at};

const PATH: &str = "/api/v2/hosts/push-wake";
const DEADLINE: Duration = Duration::from_secs(6);
// Allow 4s at the relay plus 1s for the POST handshake and response.
// Cached sends have the entire deadline for the POST.
const POST_BUDGET: Duration = Duration::from_secs(5);
const CAPABILITY_TTL: Duration = Duration::from_secs(30);
const MAX_RESPONSE: usize = 16 * 1024;

#[derive(Clone, Copy, Debug, clap::ValueEnum)]
#[value(rename_all = "snake_case")]
pub enum WakeEvent {
    ApprovalNeeded,
    AgentCompleted,
    AgentError,
}

impl WakeEvent {
    fn name(self) -> &'static str {
        match self {
            Self::ApprovalNeeded => "approval_needed",
            Self::AgentCompleted => "agent_completed",
            Self::AgentError => "agent_error",
        }
    }

    fn body(self) -> String {
        json!({"event":self.name()}).to_string()
    }
}

/// The local stamp contains the optional routing hint. The wake POST
/// continues to contain only the allowlisted event, never a session ID.
pub async fn notify_hook(event: WakeEvent, session: Option<String>) -> CoreResult<()> {
    use elo_mobile::{handlers::OpenedEntry, relay::uplink_uds::effective_uid};
    use std::fs::{self, DirBuilder, OpenOptions};
    use std::io::{self, Write};
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};

    if session
        .as_deref()
        .is_some_and(|s| s.is_empty() || s.len() > 512 || s.chars().any(char::is_control))
    {
        return Err(CoreError::invalid_argument("invalid hook session"));
    }
    let home = std::env::home_dir()
        .ok_or_else(unavailable)?
        .canonicalize()
        .map_err(crate::io_error)?;
    let mut dir = home.clone();
    for part in [".moshi", "run"] {
        dir.push(part);
        match DirBuilder::new().mode(0o700).create(&dir) {
            Ok(()) => (),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
            Err(e) => return Err(crate::io_error(e)),
        }
        let entry = OpenedEntry::walk(&dir, Path::new(""), true)?;
        if entry.metadata.uid() != effective_uid() || entry.metadata.mode() & 0o022 != 0 {
            return Err(CoreError::forbidden("unsafe hook directory"));
        }
    }
    let mut stamp = json!({"timestamp":elo_mobile::auth::now_ms(),"event":event.name()});
    if let Some(id) = session {
        stamp["session"] = json!(id);
    }
    let staging = dir.join(format!(
        ".hook-{}",
        super::tier_t::random_id().map_err(crate::io_error)?
    ));
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&staging)
        .map_err(crate::io_error)?;
    if let Err(err) =
        writeln!(file, "{stamp}").and_then(|_| fs::rename(&staging, dir.join("hook-notify.json")))
    {
        let _ = fs::remove_file(staging);
        return Err(crate::io_error(err));
    }

    // A detached push_wake task would be cancelled on CLI exit. Await one
    // attempt within the hook budget, regardless of relay availability.
    let _ = tokio::time::timeout(Duration::from_millis(1500), async move {
        if let Ok(Ok(client)) =
            tokio::task::spawn_blocking(move || PushWake::from_home(&home)).await
        {
            let _ = client.send(event).await;
        }
    })
    .await;
    Ok(())
}

#[derive(Clone)]
pub struct PushWake(Arc<Relay>);

struct Relay {
    pool: DualHttpClientPool,
    local: Option<Box<dyn Fn() -> std::io::Result<tokio::net::UnixStream> + Send + Sync>>,
    origin: String,
    pin: Option<String>,
    secret: String,
    slots: Arc<Semaphore>,
    // A new relay, host secret or pin always starts with a fresh cache.
    capability: Mutex<Option<Arc<Capability>>>,
}

struct Capability {
    until: Instant,
    invalidated: AtomicBool,
}

fn unavailable() -> CoreError {
    CoreError::new(ErrorCode::Unavailable, "push relay unavailable")
}

fn invalid() -> CoreError {
    CoreError::invalid_argument("invalid uplink push configuration")
}

impl PushWake {
    pub fn from_home(home: &Path) -> CoreResult<Self> {
        let dir = home.join(".config/elo-uplink");
        let data = std::fs::read(dir.join("config.json")).map_err(|_| unavailable())?;
        let config: Value = serde_json::from_slice(&data).map_err(|_| invalid())?;
        let secret = std::fs::read_to_string(dir.join("host_secret")).map_err(|_| unavailable())?;
        let pin = match &config["fingerprint"] {
            Value::Null => None,
            Value::String(pin) => Some(pin.as_str()),
            _ => return Err(invalid()),
        };
        Self::new(
            config["relay_url"].as_str().ok_or_else(invalid)?,
            pin,
            secret.trim(),
        )
    }

    pub fn new(url: &str, fingerprint: Option<&str>, host_secret: &str) -> CoreResult<Self> {
        let pool = DualHttpClientPool::new(DualProxyConfig {
            app_proxy: NetworkProxyConfig {
                mode: ProxyMode::Direct,
                ..Default::default()
            },
            ..Default::default()
        })?;
        let url = url
            .replacen("wss://", "https://", 1)
            .replacen("ws://", "http://", 1);
        let request = pool.app_client().get(&url).build().map_err(|_| invalid())?;
        let url = request.url();
        let pin = fingerprint.map(|s| {
            s.trim_start_matches("SHA256:")
                .trim_start_matches("sha256:")
                .replace(':', "")
                .to_ascii_lowercase()
        });
        if !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
            || url.path() != "/"
            || url.host_str().is_none()
            || pin.as_deref().is_some_and(|s| !valid_fingerprint(s))
            || !(url.scheme() == "https"
                || (url.scheme() == "http"
                    && pin.is_none()
                    && matches!(url.host_str(), Some("127.0.0.1" | "[::1]" | "localhost"))))
            || host_secret.is_empty()
            || host_secret.len() > 4096
            || !host_secret.bytes().all(|b| b.is_ascii_graphic())
        {
            return Err(invalid());
        }
        Ok(Self(Arc::new(Relay {
            pool,
            local: None,
            origin: url.origin().ascii_serialization(),
            pin,
            secret: host_secret.to_owned(),
            slots: Arc::new(Semaphore::new(4)),
            capability: Mutex::new(None),
        })))
    }

    /// Explicit in-process local Relay connector, e.g. a socket pair in a
    /// network-isolated test. Never used for config.json or a pinned origin.
    pub fn local_socket(
        host_secret: &str,
        connect: impl Fn() -> std::io::Result<tokio::net::UnixStream> + Send + Sync + 'static,
    ) -> CoreResult<Self> {
        let mut client = Self::new("http://localhost", None, host_secret)?;
        Arc::get_mut(&mut client.0).unwrap().local = Some(Box::new(connect));
        Ok(client)
    }

    /// Drop excess wakes instead of queueing an unbounded number of tasks.
    pub fn push_wake(&self, event: WakeEvent) {
        let Ok(permit) = self.0.slots.clone().try_acquire_owned() else {
            return;
        };
        let client = self.clone();
        tokio::spawn(async move {
            let _permit = permit;
            if client.send(event).await.is_err() {
                tracing::debug!("uplink push wake unavailable");
            }
        });
    }

    pub async fn send(&self, event: WakeEvent) -> CoreResult<()> {
        let deadline = Instant::now() + DEADLINE;
        let generation = timeout_at(deadline - POST_BUDGET, self.0.check_capability())
            .await
            .map_err(|_| unavailable())??;
        let result = timeout_at(deadline, self.0.exchange(Some(event)))
            .await
            .map_err(|_| unavailable())
            .and_then(|result| result);
        if result.is_err() {
            // A failed POST (including 401/403 or an unsupported endpoint)
            // forces a fresh check. Never retry a possibly accepted wake.
            // A newer probe may already have replaced the failed generation.
            generation.invalidated.store(true, Ordering::Release);
        }
        let body = result?;
        // A legacy 204 acknowledges acceptance without delivery counters.
        if let Ok(receipt) = serde_json::from_slice::<Value>(&body) {
            tracing::debug!(
                attempted = receipt["attempted"].as_u64(),
                delivered = receipt["delivered"].as_u64(),
                pruned = receipt["pruned"].as_u64(),
                configured = receipt["apns_configured"].as_bool(),
                "relay accepted push wake"
            );
        }
        Ok(())
    }
}

impl Relay {
    async fn check_capability(&self) -> CoreResult<Arc<Capability>> {
        // Hold only the probe lock across healthz. All POSTs remain concurrent.
        let mut cache = self.capability.lock().await;
        if let Some(current) = cache.as_ref()
            && current.until > Instant::now()
            && !current.invalidated.load(Ordering::Acquire)
        {
            return Ok(current.clone());
        }
        let health = self.exchange(None).await?;
        let health: Value = serde_json::from_slice(&health).map_err(|_| unavailable())?;
        if !health["capabilities"]
            .as_array()
            .is_some_and(|items| items.iter().any(|item| item == "push_v1"))
        {
            return Err(unavailable());
        }
        let current = Arc::new(Capability {
            until: Instant::now() + CAPABILITY_TTL,
            invalidated: AtomicBool::new(false),
        });
        *cache = Some(current.clone());
        Ok(current)
    }

    async fn exchange(&self, event: Option<WakeEvent>) -> CoreResult<Vec<u8>> {
        let client = self.pool.app_client();
        let request = match event {
            Some(event) => client
                .post(format!("{}{PATH}", self.origin))
                .bearer_auth(&self.secret)
                .header("Content-Type", "application/json")
                .body(event.body()),
            None => client.get(format!("{}/healthz", self.origin)),
        }
        .build()
        .map_err(|_| invalid())?;
        // Serialize the same reqwest request on a pre-authenticated byte
        // stream. HTTP/1.0 with close avoids chunking a small health response.
        let wire = || {
            let authority = self.origin.split_once("://").unwrap().1;
            let mut buffer = format!(
                "{} {} HTTP/1.0\r\nHost: {authority}\r\nConnection: close\r\n",
                request.method(),
                request.url().path()
            )
            .into_bytes();
            for (name, value) in request.headers() {
                buffer.extend_from_slice(name.as_str().as_bytes());
                buffer.extend_from_slice(b": ");
                buffer.extend_from_slice(value.as_bytes());
                buffer.extend_from_slice(b"\r\n");
            }
            let body = request
                .body()
                .and_then(|b| b.as_bytes())
                .unwrap_or_default();
            buffer.extend_from_slice(format!("Content-Length: {}\r\n\r\n", body.len()).as_bytes());
            buffer.extend_from_slice(body);
            buffer
        };
        if let Some(connect) = &self.local {
            let (read, write) = connect().map_err(|_| unavailable())?.into_split();
            return http_exchange(write, read, &wire()).await;
        }
        if let Some(pin) = &self.pin {
            // The locked reqwest pool does not expose rustls's ServerCertVerifier.
            // Use OpenSSL DANE-EE 3 0 1 (end entity, whole leaf DER, SHA-256)
            // for pinned deployments. The same handshake verifies possession
            // before any HTTP bytes are sent. No CA or unpinned retry.
            let url = request.url();
            let host = url.host_str().ok_or_else(invalid)?;
            let addr = format!(
                "{host}:{}",
                url.port_or_known_default().ok_or_else(invalid)?
            );
            let mut tls = Command::new("openssl");
            tls.args([
                "s_client",
                "-quiet",
                "-connect",
                &addr,
                "-verify_return_error",
                "-no-CAfile",
                "-no-CApath",
                "-dane_tlsa_domain",
                host.trim_matches(['[', ']']),
                "-dane_tlsa_rrdata",
                &format!("3 0 1 {pin}"),
                "-dane_ee_no_namechecks",
            ])
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
            let mut process = tls.spawn().map_err(|_| unavailable())?;
            let input = process.stdin.take().ok_or_else(unavailable)?;
            let output = process.stdout.take().ok_or_else(unavailable)?;
            let wire = wire();
            return http_exchange(input, output, &wire).await;
        }
        let mut response = client.execute(request).await.map_err(|_| unavailable())?;
        if !response.status().is_success()
            || response.url().origin().ascii_serialization() != self.origin
        {
            return Err(unavailable());
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| unavailable())? {
            if bytes.len() + chunk.len() > MAX_RESPONSE {
                return Err(unavailable());
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(bytes)
    }
}

async fn http_exchange(
    mut writer: impl AsyncWrite + Unpin,
    reader: impl AsyncRead + Unpin,
    request: &[u8],
) -> CoreResult<Vec<u8>> {
    writer.write_all(request).await.map_err(|_| unavailable())?;
    drop(writer);
    let mut bytes = Vec::new();
    reader
        .take((MAX_RESPONSE + 1) as u64)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| unavailable())?;
    let boundary = bytes
        .windows(4)
        .position(|v| v == b"\r\n\r\n")
        .ok_or_else(unavailable)?;
    if bytes.len() > MAX_RESPONSE
        || !(bytes.starts_with(b"HTTP/1.0 2") || bytes.starts_with(b"HTTP/1.1 2"))
    {
        return Err(unavailable());
    }
    Ok(bytes.split_off(boundary + 4))
}
