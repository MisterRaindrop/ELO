mod daemon;
mod desktop;
mod host;
mod ipc;
mod outbound;
mod relay;
mod roster;
mod service;
mod store;
mod tls;
mod tunnel;
mod up;

use clap::{Parser, Subcommand};
use serde_json::{Value, json};
use service::RemoteServiceManager;
use std::{
    io::{self, Read},
    path::PathBuf,
    process::ExitCode,
    sync::Arc,
};
use store::Store;
use tokio::io::{AsyncRead, AsyncWrite};

type Error = Box<dyn std::error::Error + Send + Sync>;
type Result<T> = std::result::Result<T, Error>;
trait Stream: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Stream for T {}
type Wire = Box<dyn Stream>;

#[derive(Parser)]
#[command(version, about = "ELO remote host uplink")]
struct Args {
    /// PEM file containing additional root certificates.
    #[arg(long, global = true)]
    ca_cert: Option<PathBuf>,
    #[command(subcommand)]
    command: Command,
}

#[derive(clap::Args, Default)]
struct UpArgs {
    /// Read one raw JSON or unpadded base64url up_ticket from stdin.
    #[arg(long)]
    stdin: bool,
    /// Override the detected or previously configured loopback SSH port.
    #[arg(long, value_parser = clap::value_parser!(u16).range(1..))]
    ssh_port: Option<u16>,
    /// Enable roster-authorized tunnels to the local elo-core socket.
    #[arg(long)]
    with_core: bool,
    /// Override the elo-core Unix socket path.
    #[arg(long, requires = "with_core", value_name = "PATH")]
    core_uds: Option<PathBuf>,
    /// Replace a different Space or relay and its local grants.
    #[arg(long, requires = "stdin")]
    force_reset: bool,
}

#[derive(Subcommand)]
enum Command {
    Inspect,
    /// Join with a v1 ticket on stdin, or restart an initialized uplink.
    Up(UpArgs),
    /// Stop the uplink without deleting its identity.
    Down {
        /// Remove only this Space's managed authorized_keys entries.
        #[arg(long)]
        remove_ssh_keys: bool,
    },
    /// Pin the Space owner's Ed25519 key over an already trusted connection.
    AnchorOwner {
        #[arg(long, required = true)]
        stdin: bool,
        /// Explicitly replace a pinned owner or lower the root epoch.
        #[arg(long)]
        force: bool,
    },
    /// Read one initialization JSON object from stdin.
    Init,
    Authorize {
        client_pub: String,
    },
    Revoke {
        client_pub: String,
    },
    ResetIdentity,
    Service {
        #[command(subcommand)]
        action: Service,
    },
    Serve {
        #[arg(long, hide = true)]
        launchd: bool,
    },
    Daemon {
        #[arg(long)]
        socket: PathBuf,
        #[arg(long)]
        config_dir: PathBuf,
        #[arg(long)]
        profile: String,
    },
    Proxy {
        #[arg(long)]
        socket: PathBuf,
        #[arg(long)]
        host: String,
        #[arg(long, default_value_t = 30000)]
        deadline_ms: u64,
    },
}

#[derive(Subcommand)]
enum Service {
    Install,
    Status,
    Restart,
}

fn read_stdin() -> Result<Vec<u8>> {
    let mut input = Vec::new();
    io::stdin().take(65537).read_to_end(&mut input)?;
    if input.len() > 65536 {
        return Err("stdin input too large".into());
    }
    Ok(input)
}

async fn execute(args: Args, parent: libc::pid_t) -> Result<Option<Value>> {
    let ca = args.ca_cert;
    let answer = match args.command {
        Command::Proxy {
            socket,
            host,
            deadline_ms,
        } => {
            ipc::proxy(&socket, &host, deadline_ms).await?;
            return Ok(None);
        }
        Command::Daemon {
            socket,
            config_dir,
            profile,
        } => {
            let listener = ipc::LocalIPCTransport::bind(&socket, &config_dir, &profile)?;
            let d = daemon::Daemon::new(
                config_dir,
                socket,
                profile,
                listener.epoch,
                ca,
                Arc::new(desktop::ProfileKeychain),
            );
            Arc::new(d).run(listener, parent).await?;
            return Ok(None);
        }
        Command::Inspect => RemoteServiceManager::new(Store::remote()?)?.inspect(ca.as_deref())?,
        Command::Up(options) => {
            let ticket = options
                .stdin
                .then(|| up::Ticket::parse(&read_stdin()?))
                .transpose()?;
            up::run(Store::remote()?, ticket, options, ca).await?
        }
        Command::Down { remove_ssh_keys } => up::down(Store::remote()?, remove_ssh_keys).await?,
        Command::AnchorOwner { force, .. } => {
            let anchor: roster::Anchor = serde_json::from_slice(&read_stdin()?)?;
            anchor.install(&Store::remote()?, force).await?
        }
        Command::Init => {
            Store::remote()?
                .init(serde_json::from_slice(&read_stdin()?)?, ca)
                .await?
        }
        Command::Authorize { client_pub } => {
            Store::remote()?.authorize(&client_pub, true).await?;
            json!({"authorized":true})
        }
        Command::Revoke { client_pub } => {
            Store::remote()?.authorize(&client_pub, false).await?;
            json!({"authorized":false})
        }
        Command::ResetIdentity => {
            Store::remote()?.reset().await?;
            json!({"reset":true})
        }
        Command::Service { action } => {
            let manager = RemoteServiceManager::new(Store::remote()?)?;
            match action {
                Service::Install => manager.start(true).await?,
                Service::Restart => manager.start(false).await?,
                Service::Status => manager.status(),
            }
        }
        Command::Serve { .. } => {
            host::Host::load(Store::remote()?, ca)
                .await?
                .serve()
                .await?;
            return Ok(None);
        }
    };
    Ok(Some(answer))
}

fn main() -> ExitCode {
    let parent = unsafe { libc::getppid() };
    let args = Args::parse();
    let launchd = matches!(args.command, Command::Serve { launchd: true });
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("Tokio runtime");
    let result = rt.block_on(execute(args, parent));
    // A proxy may be disconnected while its blocking stdin read is still
    // pending. Do not wait for a keystroke on process exit.
    rt.shutdown_background();
    match result {
        Ok(value) => {
            if let Some(value) = value {
                println!("{value}");
            }
            ExitCode::SUCCESS
        }
        Err(err) => {
            eprintln!("elo-uplink: {err}");
            // launchd retries every nonzero exit. systemd exempts status 78.
            if !err.is::<relay::Stop>() {
                ExitCode::FAILURE
            } else if launchd {
                ExitCode::SUCCESS
            } else {
                ExitCode::from(78)
            }
        }
    }
}

#[cfg(test)]
mod tests;
