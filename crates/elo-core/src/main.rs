use std::error::Error;
use std::io;
use std::path::PathBuf;
use std::process::ExitCode;

use clap::{Parser, Subcommand};
use elo_core::{EloCoreConfig, assemble, capabilities};
use tracing_subscriber::EnvFilter;
use tracing_subscriber::filter::LevelFilter;

#[derive(Parser)]
#[command(version, about = "Run the ELO Core daemon for one profile")]
struct Cli {
    /// Electron userData directory for this profile.
    #[arg(long, value_name = "PATH")]
    profile_dir: Option<PathBuf>,
    /// Use this exact directory for the core endpoint and instance lock.
    #[arg(long, value_name = "PATH", conflicts_with = "profile_dir")]
    runtime_dir: Option<PathBuf>,
    /// Print protocol and domain capabilities as JSON and exit.
    #[arg(long)]
    print_capabilities: bool,
    /// Default log level when RUST_LOG is unset.
    #[arg(long, default_value = "info", value_name = "LEVEL")]
    log_level: LevelFilter,
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
    /// Serve the mobile and web gateway alongside local IPC.
    Serve(Box<elo_core::serve::ServeArgs>),
    /// Notify the running host and attempt one bounded mobile push wake.
    #[cfg(unix)]
    NotifyHook {
        #[arg(long, value_enum)]
        event: elo_core::serve::push_wake::WakeEvent,
        #[arg(long)]
        session: Option<String>,
    },
}

#[cfg(unix)]
struct ShutdownSignals {
    interrupt: tokio::signal::unix::Signal,
    terminate: tokio::signal::unix::Signal,
}

#[cfg(unix)]
impl ShutdownSignals {
    fn install() -> io::Result<Self> {
        use tokio::signal::unix::{SignalKind, signal};
        Ok(Self {
            interrupt: signal(SignalKind::interrupt())?,
            terminate: signal(SignalKind::terminate())?,
        })
    }

    async fn wait(&mut self) {
        tokio::select! {
            _ = self.interrupt.recv() => {}
            _ = self.terminate.recv() => {}
        }
    }
}

#[cfg(windows)]
struct ShutdownSignals(tokio::signal::windows::CtrlC);

#[cfg(windows)]
impl ShutdownSignals {
    fn install() -> io::Result<Self> {
        Ok(Self(tokio::signal::windows::ctrl_c()?))
    }

    async fn wait(&mut self) {
        self.0.recv().await;
    }
}

async fn run(cli: Cli) -> Result<(), Box<dyn Error>> {
    let filter = EnvFilter::builder()
        .with_default_directive(cli.log_level.into())
        .from_env_lossy();
    tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(io::stderr)
        .init();

    #[cfg(unix)]
    if let Some(Command::NotifyHook { event, session }) = cli.command {
        return Ok(elo_core::serve::push_wake::notify_hook(event, session).await?);
    }

    let mut signals = ShutdownSignals::install()?;
    if let Some(Command::Serve(mut args)) = cli.command {
        args.profile_dir = args.profile_dir.or(cli.profile_dir);
        args.runtime_dir = args.runtime_dir.or(cli.runtime_dir);
        return Ok(elo_core::serve::run(*args, async move { signals.wait().await }).await?);
    }
    let core = assemble(EloCoreConfig {
        profile_dir: cli.profile_dir,
        runtime_dir: cli.runtime_dir,
        ..EloCoreConfig::default()
    })
    .await?;
    let lifecycle = core.lifecycle();
    tracing::info!(
        instance_id = %core.runtime.record().instance_id,
        "ELO Core ready"
    );

    let serve = core.serve();
    tokio::pin!(serve);
    tokio::select! {
        result = &mut serve => result?,
        () = signals.wait() => {
            tracing::info!("Retiring ELO Core");
            lifecycle.retire();
            serve.await?;
        }
    }
    Ok(())
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    if cli.print_capabilities {
        println!("{}", capabilities());
        return ExitCode::SUCCESS;
    }

    let headless = cli.command.is_some();
    let hook = headless && !matches!(cli.command, Some(Command::Serve(_)));
    let mut builder = if hook {
        tokio::runtime::Builder::new_current_thread()
    } else {
        tokio::runtime::Builder::new_multi_thread()
    };
    let result = builder
        .enable_all()
        .build()
        .map_err(Box::<dyn Error>::from)
        .and_then(|runtime| {
            let result = runtime.block_on(run(cli));
            if hook {
                runtime.shutdown_background();
            } else if headless {
                // A blocking usage scan can outlive its HTTP request.
                runtime.shutdown_timeout(std::time::Duration::from_secs(2));
            }
            result
        });
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("elo-core: {error}");
            ExitCode::FAILURE
        }
    }
}
