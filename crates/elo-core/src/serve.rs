//! Headless HTTP listeners and the local secret request bridge.
use std::collections::BTreeMap;
use std::future::Future;
use std::io::{self, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use clap::Args;
use elo_connectors_mcp::mcp::McpServer;
use elo_mobile::MobileModule;
use elo_mobile::server::{gateway_timestamp, serve_http};
use elo_protocol::domain::DomainId;
use elo_protocol::error::{CoreError, CoreResult};
use elo_protocol::rpc::{RpcRequest, RpcResponse};
use elo_protocol::traits::CoreModule;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::watch;
use tokio::task::JoinSet;

use crate::{BoxFuture, EloCoreConfig, assemble, io_error};

#[cfg(unix)]
pub mod push_wake;
mod secrets;
#[cfg(unix)]
mod tier_a;
#[cfg(unix)]
mod tier_f;
#[cfg(unix)]
mod tier_t;
pub(crate) use secrets::SecretBroker;
#[cfg(unix)]
pub use tier_t::{UplinkHost, uplink_server};

pub(crate) struct HeadlessMobile {
    pub(crate) started: Instant,
    pub(crate) secrets: Arc<SecretBroker>,
    pub(crate) inbox: Mutex<BTreeMap<String, (String, bool, bool)>>,
}

impl HeadlessMobile {
    pub(crate) fn new(secrets: Arc<SecretBroker>) -> Self {
        Self {
            started: Instant::now(),
            secrets,
            inbox: Mutex::default(),
        }
    }
}

#[derive(Args, Debug)]
pub struct ServeArgs {
    /// Serve only the private mobile socket, without IPC, HTTP, MCP or webhooks.
    #[arg(long, value_name = "PATH")]
    pub uplink_uds: Option<PathBuf>,
    /// Workspace root for uplink files and Git. Repeat for additional roots.
    #[arg(long = "root", value_name = "PATH", requires = "uplink_uds")]
    pub roots: Vec<PathBuf>,
    /// Node identity from the uplink host registration.
    #[arg(long, value_name = "ID", requires = "uplink_uds")]
    pub host_id: Option<String>,
    /// Friendly name shown on paired devices (defaults to the OS hostname).
    #[arg(long, value_name = "NAME", requires = "uplink_uds")]
    pub display_name: Option<String>,
    /// Advertise a persistent host (defaults to true in UDS mode).
    #[arg(long, num_args = 0..=1, default_missing_value = "true", requires = "uplink_uds")]
    pub always_on: Option<bool>,
    /// Profile directory for the gateway and local IPC.
    #[arg(long, value_name = "PATH")]
    pub profile_dir: Option<PathBuf>,
    /// Override the profile runtime directory.
    #[arg(long, value_name = "PATH", conflicts_with = "profile_dir")]
    pub runtime_dir: Option<PathBuf>,
    #[arg(long, default_value = "127.0.0.1")]
    pub bind: IpAddr,
    #[arg(long, default_value_t = 7420)]
    pub port: u16,
    /// Serve a Web Remote build from this directory.
    #[arg(long, value_name = "PATH")]
    pub static_dir: Option<PathBuf>,
    /// Permit public and wildcard HTTP listeners.
    #[arg(long)]
    pub allow_public: bool,
    #[arg(long)]
    pub enable_mcp: bool,
    #[arg(long, default_value_t = 7421)]
    pub mcp_port: u16,
    #[arg(long)]
    pub enable_webhooks: bool,
    #[arg(long, default_value_t = 7422)]
    pub webhook_port: u16,
    /// Advertised HTTP(S) origin or host:port for the invitation.
    #[arg(long)]
    pub pairing_address: Option<String>,
    /// SHA-256 fingerprint of the certificate at the advertised HTTPS origin for iOS pairing.
    #[arg(long, requires_all = ["pairing_address", "print_pairing"])]
    pub pairing_fingerprint: Option<String>,
    /// Print one-time pairing information as JSON on stdout.
    #[arg(long)]
    pub print_pairing: bool,
}

fn private_bind(addr: IpAddr) -> bool {
    match addr {
        IpAddr::V4(ip) => {
            let [first, second, ..] = ip.octets();
            ip.is_loopback()
                || ip.is_private()
                || ip.is_link_local()
                || first == 100 && (64..=127).contains(&second)
        }
        IpAddr::V6(ip) => ip.to_ipv4_mapped().map_or_else(
            || ip.is_loopback() || ip.is_unique_local() || ip.is_unicast_link_local(),
            |ip| private_bind(ip.into()),
        ),
    }
}

pub async fn run(args: ServeArgs, shutdown: impl Future<Output = ()>) -> CoreResult<()> {
    run_with_pairing(args, EloCoreConfig::default(), shutdown, |pairing| {
        let mut stdout = io::stdout().lock();
        writeln!(stdout, "{pairing}")?;
        stdout.flush()
    })
    .await
}

async fn run_with_pairing(
    args: ServeArgs,
    config: EloCoreConfig,
    shutdown: impl Future<Output = ()>,
    publish_pairing: impl FnOnce(Value) -> io::Result<()>,
) -> CoreResult<()> {
    if let Some(path) = args.uplink_uds {
        #[cfg(unix)]
        return tier_t::serve(
            path,
            args.host_id,
            args.display_name,
            args.always_on.unwrap_or(true),
            args.roots,
            shutdown,
        )
        .await;
        #[cfg(not(unix))]
        {
            let _ = path;
            return Err(CoreError::invalid_argument("--uplink-uds requires Unix"));
        }
    }
    if !args.allow_public && !private_bind(args.bind) {
        return Err(CoreError::forbidden(
            "Public and wildcard binds require --allow-public",
        ));
    }
    if args.bind.is_unspecified() && args.print_pairing && args.pairing_address.is_none() {
        return Err(CoreError::invalid_argument(
            "Wildcard pairing requires --pairing-address",
        ));
    }
    let config = EloCoreConfig {
        profile_dir: args.profile_dir,
        runtime_dir: args.runtime_dir,
        headless: true,
        ..config
    };
    let (profile, runtime) = config.directories()?;
    let static_dir = args
        .static_dir
        .map(|path| {
            let path = path.canonicalize().map_err(io_error)?;
            if !path.is_dir() {
                return Err(CoreError::invalid_argument(
                    "--static-dir must be a directory",
                ));
            }
            // Never serve profile or runtime files alongside a web build.
            for dir in [&profile, &runtime] {
                let dir = dir.canonicalize().unwrap_or_else(|_| dir.clone());
                if dir.starts_with(&path) || path.starts_with(&dir) {
                    return Err(CoreError::invalid_argument(
                        "Static directory overlaps core data",
                    ));
                }
            }
            Ok(path)
        })
        .transpose()?;
    let gateway = TcpListener::bind((args.bind, args.port))
        .await
        .map_err(io_error)?;
    let address = gateway.local_addr().map_err(io_error)?;
    let url = format!("http://{address}");
    let mcp = if args.enable_mcp {
        Some(
            McpServer::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, args.mcp_port)))
                .await
                .map_err(io_error)?,
        )
    } else {
        None
    };
    let webhooks = if args.enable_webhooks {
        Some(
            TcpListener::bind((Ipv4Addr::LOCALHOST, args.webhook_port))
                .await
                .map_err(io_error)?,
        )
    } else {
        None
    };

    let core = assemble(config).await?;
    let lifecycle = core.lifecycle();
    let mobile = core.app.mobile.clone();
    let secrets = core.app.secrets.clone().expect("headless broker");
    let mut record = json!({
        "pid": std::process::id(), "bind": address.ip(), "port": address.port(), "url": url,
        "startedAt": gateway_timestamp(core.runtime.record().started_at_ms),
    });
    let pairing = args
        .print_pairing
        .then(|| {
            mobile.gateway_pairing(
                args.pairing_address.as_deref().unwrap_or(&url),
                args.pairing_fingerprint.as_deref(),
            )
        })
        .transpose()?;
    if let Some(path) = &static_dir {
        record["staticDir"] = json!(path);
    }
    if let Some(listener) = &mcp {
        record["mcpUrl"] = json!(format!(
            "http://{}/mcp",
            listener.local_addr().map_err(io_error)?
        ));
    }
    if let Some(listener) = &webhooks {
        record["webhookUrl"] = json!(format!(
            "http://{}",
            listener.local_addr().map_err(io_error)?
        ));
    }
    let discovery = Discovery::write(&runtime, &core.runtime.record().instance_id, &record)?;
    if let Some(pairing) = pairing {
        publish_pairing(pairing).map_err(io_error)?;
    }
    let mut listeners = JoinSet::new();
    let (stop, _) = watch::channel(false);
    let stopping = || {
        let mut rx = stop.subscribe();
        async move {
            let _ = rx.wait_for(|stop| *stop).await;
        }
    };
    listeners.spawn(serve_http(
        gateway,
        mobile.gateway_router(static_dir),
        stopping(),
    ));
    if let Some(listener) = mcp {
        listeners.spawn(serve_http(
            listener,
            core.app.connectors.mcp().router(),
            stopping(),
        ));
    }
    if let Some(listener) = webhooks {
        listeners.spawn(serve_http(
            listener,
            core.app.connectors.webhook_router(),
            stopping(),
        ));
    }
    tracing::info!(%url, "ELO headless gateway ready");

    let ipc = core.serve();
    tokio::pin!(ipc);
    let mut retirement = tokio::time::interval(Duration::from_millis(100));
    let retiring = async {
        loop {
            retirement.tick().await;
            if lifecycle.is_retiring() {
                break;
            }
        }
    };
    let mut ipc_done = false;
    let result = tokio::select! {
        result = &mut ipc => { ipc_done = true; result },
        () = shutdown => Ok(()),
        () = retiring => Ok(()),
        result = listeners.join_next() => {
            result.expect("gateway listener exists")
                .map_err(|_| CoreError::internal("HTTP listener task failed"))
                .and_then(|result| result.map_err(io_error))
        }
    };
    drop(discovery);
    mobile.stop_gateway();
    stop.send_replace(true);
    secrets.close();
    // Drain finite HTTP requests before retiring their shared domains.
    if tokio::time::timeout(Duration::from_secs(5), async {
        while listeners.join_next().await.is_some() {}
    })
    .await
    .is_err()
    {
        listeners.shutdown().await;
    }
    lifecycle.retire();
    if ipc_done {
        result
    } else {
        result.and(ipc.await)
    }
}

struct Discovery {
    path: PathBuf,
    bytes: Vec<u8>,
}

impl Discovery {
    fn write(dir: &Path, instance: &str, record: &Value) -> CoreResult<Self> {
        let path = dir.join("elo-serve.json");
        let staging = dir.join(format!(".elo-serve-{instance}.json"));
        let bytes = serde_json::to_vec(record)
            .map_err(|_| CoreError::internal("Invalid discovery record"))?;
        let publish = || -> io::Result<()> {
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut file = options.open(&staging)?;
            file.write_all(&bytes)?;
            file.sync_all()?;
            std::fs::rename(&staging, &path)
        };
        if let Err(error) = publish() {
            let _ = std::fs::remove_file(staging);
            return Err(io_error(error));
        }
        Ok(Self { path, bytes })
    }
}

impl Drop for Discovery {
    fn drop(&mut self) {
        if std::fs::read(&self.path).is_ok_and(|contents| contents == self.bytes) {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

pub(crate) struct HeadlessMobileModule(pub MobileModule, pub Arc<SecretBroker>);

impl CoreModule for HeadlessMobileModule {
    fn domain_id(&self) -> DomainId {
        DomainId::Mobile
    }

    fn handle_rpc<'a, 'f>(&'a self, request: RpcRequest) -> BoxFuture<'f, RpcResponse>
    where
        'a: 'f,
        Self: 'f,
    {
        Box::pin(async move {
            if request.method != "mobile.secret-request" {
                return self.0.handle_rpc(request).await;
            }
            let result = self.1.request(&request.params).await;
            let (result, error) = match result {
                Ok(value) => (Some(value), None),
                Err(error) => (None, Some(error)),
            };
            RpcResponse {
                id: request.id,
                ok: error.is_none(),
                result,
                error,
            }
        })
    }
}

#[cfg(test)]
mod tests;
