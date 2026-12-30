//! Headless process forwarding and per-user service management.
use std::fmt::Write as _;
use std::fs;
use std::io;
use std::net::{IpAddr, Ipv4Addr};
use std::path::{Path, PathBuf};
use std::process::{Command, Output as ProcessOutput};
use std::time::{Duration, Instant};

use clap::{Args, Parser, Subcommand, error::ErrorKind};
use serde_json::json;

use crate::{Context, Output, args, fs_support};

const LABEL: &str = "com.misterraindrop.elo.serve";
const UNIT: &str = "elo-serve.service";

#[derive(Debug)]
pub enum ServeCommand {
    Forward { args: Vec<String>, supervise: bool },
    Service(ServiceAction),
    Help(String),
}

#[derive(Parser)]
#[command(name = "elo serve service", disable_help_subcommand = true)]
struct ServiceArgs {
    #[arg(long, global = true)]
    json: bool,
    #[command(subcommand)]
    action: ServiceAction,
}

#[derive(Debug, Subcommand)]
pub enum ServiceAction {
    /// Install and start the per-user service.
    Install(InstallOptions),
    /// Inspect the service manager's current state.
    Status,
    /// Stop the service and remove its unit.
    Uninstall,
}

#[derive(Debug, Args)]
pub struct InstallOptions {
    /// Serve only the private uplink socket, without the HTTP gateway.
    #[arg(long, value_name = "PATH")]
    uplink_uds: Option<PathBuf>,
    /// Workspace root for uplink files and Git. Repeat for additional roots.
    #[arg(long = "root", value_name = "PATH", requires = "uplink_uds")]
    roots: Vec<PathBuf>,
    /// Node identity from the uplink host registration.
    #[arg(long, value_name = "ID", requires = "uplink_uds")]
    host_id: Option<String>,
    /// Advertise a persistent host (defaults to true in UDS mode).
    #[arg(long, num_args = 0..=1, default_missing_value = "true", requires = "uplink_uds")]
    always_on: Option<bool>,
    #[arg(long, default_value_t = 7420)]
    port: u16,
    #[arg(long, default_value_t = IpAddr::V4(Ipv4Addr::LOCALHOST))]
    bind: IpAddr,
    #[arg(long, value_name = "SIZE")]
    memory_max: Option<String>,
    #[arg(long, value_name = "PATH")]
    static_dir: Option<PathBuf>,
    #[arg(long, value_name = "PATH")]
    profile_dir: Option<PathBuf>,
    #[arg(long)]
    dry_run: bool,
}

pub(crate) fn parse(tokens: &[String], mut json: bool) -> Result<args::Invocation, String> {
    let mut rest = tokens;
    while rest.first().is_some_and(|arg| arg == "--json") {
        json = true;
        rest = &rest[1..];
    }
    let command = if let Some((first, tail)) = rest.split_first()
        && first == "service"
    {
        match ServiceArgs::try_parse_from(
            std::iter::once("elo serve service").chain(tail.iter().map(String::as_str)),
        ) {
            Ok(service) => {
                json |= service.json;
                ServeCommand::Service(service.action)
            }
            Err(error)
                if matches!(
                    error.kind(),
                    ErrorKind::DisplayHelp | ErrorKind::DisplayHelpOnMissingArgumentOrSubcommand
                ) =>
            {
                ServeCommand::Help(error.to_string())
            }
            Err(error) => return Err(error.to_string()),
        }
    } else if matches!(rest, [arg] if arg == "--help" || arg == "-h") {
        ServeCommand::Help(
            "Usage: elo serve [--supervise] [elo-core serve options]\n       elo serve service <install|status|uninstall>\n\nRun 'elo-core serve --help' for gateway options.\n".into(),
        )
    } else {
        let mut supervise = false;
        let mut args = Vec::new();
        let mut values_only = false;
        for arg in rest {
            if !values_only && arg == "--supervise" {
                supervise = true;
            } else {
                values_only |= arg == "--";
                args.push(arg.clone());
            }
        }
        ServeCommand::Forward { args, supervise }
    };
    Ok(args::Invocation {
        json,
        command: args::Command::Serve(command),
    })
}

pub(crate) fn value_flag(flag: &str) -> bool {
    matches!(
        flag,
        "--port"
            | "--bind"
            | "--memory-max"
            | "--static-dir"
            | "--profile-dir"
            | "--uplink-uds"
            | "--root"
            | "--host-id"
    )
}

fn core_binary() -> Result<PathBuf, String> {
    let path = std::env::current_exe().map_err(|error| format!("Locate elo: {error}"))?;
    Ok(path.with_file_name(format!("elo-core{}", std::env::consts::EXE_SUFFIX)))
}

pub(crate) async fn execute(
    command: ServeCommand,
    json: bool,
    context: Context<'_>,
) -> Result<Output, String> {
    match command {
        ServeCommand::Help(help) => Ok(Output::text(0, help)),
        ServeCommand::Forward { args, supervise } => {
            let code = forward(&core_binary()?, &args, supervise).await?;
            Ok(Output::text(code, String::new()))
        }
        ServeCommand::Service(action) => {
            let manager = Manager::native()?;
            manage(&Native, manager, core_binary()?, &context, action, json)
        }
    }
}

async fn forward(binary: &Path, args: &[String], supervise: bool) -> Result<i32, String> {
    let mut interrupted = std::pin::pin!(signals()?);
    let mut delay = Duration::from_secs(1);
    loop {
        let started = Instant::now();
        let mut child = tokio::process::Command::new(binary)
            .arg("serve")
            .args(args)
            .kill_on_drop(true)
            .spawn()
            .map_err(|error| format!("Start {}: {error}", binary.display()))?;
        let mut stopped = false;
        let status = tokio::select! {
            result = child.wait() => result,
            () = &mut interrupted => {
                stopped = true;
                #[cfg(unix)]
                if let Some(pid) = child.id() {
                    // Also handles a TERM addressed to the wrapper alone.
                    let _ = tokio::process::Command::new("/bin/kill").args(["-s", "TERM", &pid.to_string()]).status().await;
                }
                match tokio::time::timeout(Duration::from_secs(10), child.wait()).await {
                    Ok(status) => status,
                    Err(_) => {
                        child.kill().await.map_err(|error| format!("Stop elo-core: {error}"))?;
                        return Ok(1);
                    }
                }
            }
        }.map_err(|error| format!("Wait for elo-core: {error}"))?;
        // A signal-triggered shutdown must never start a replacement.
        if stopped || status.success() || !supervise {
            return Ok(status.code().unwrap_or(1));
        }
        if started.elapsed() >= Duration::from_secs(60) {
            delay = Duration::from_secs(1);
        }
        eprintln!(
            "elo-core exited with {status}. Restarting in {}s",
            delay.as_secs()
        );
        tokio::select! {
            () = tokio::time::sleep(delay) => {}
            () = &mut interrupted => return Ok(0),
        }
        delay = (delay * 2).min(Duration::from_secs(30));
    }
}

#[cfg(unix)]
fn signals() -> Result<impl std::future::Future<Output = ()>, String> {
    use tokio::signal::unix::{SignalKind, signal};
    let mut interrupt = signal(SignalKind::interrupt()).map_err(|error| error.to_string())?;
    let mut terminate = signal(SignalKind::terminate()).map_err(|error| error.to_string())?;
    Ok(async move {
        tokio::select! {
            _ = interrupt.recv() => {}
            _ = terminate.recv() => {}
        }
    })
}

#[cfg(windows)]
fn signals() -> Result<impl std::future::Future<Output = ()>, String> {
    let mut interrupt = tokio::signal::windows::ctrl_c().map_err(|error| error.to_string())?;
    Ok(async move {
        interrupt.recv().await;
    })
}

#[derive(Clone, Copy)]
enum Manager {
    Launchd,
    Systemd,
}

impl Manager {
    fn native() -> Result<Self, String> {
        match std::env::consts::OS {
            "macos" => Ok(Self::Launchd),
            "linux" => Ok(Self::Systemd),
            os => Err(format!(
                "Per-user service management is unavailable on {os}"
            )),
        }
    }

    fn unit_path(self, home: &Path, context: &Context<'_>) -> PathBuf {
        match self {
            Self::Launchd => home.join(format!("Library/LaunchAgents/{LABEL}.plist")),
            Self::Systemd => context
                .env
                .os("XDG_CONFIG_HOME")
                .map(PathBuf::from)
                .filter(|path| path.is_absolute())
                .unwrap_or_else(|| home.join(".config"))
                .join("systemd/user")
                .join(UNIT),
        }
    }

    fn profile(self, home: &Path, context: &Context<'_>) -> PathBuf {
        match self {
            Self::Launchd => home.join("Library/Application Support/ELO"),
            Self::Systemd => context
                .env
                .os("XDG_DATA_HOME")
                .map(PathBuf::from)
                .filter(|path| path.is_absolute())
                .unwrap_or_else(|| home.join(".local/share"))
                .join("ELO"),
        }
    }
}

trait ServiceIo {
    fn exists(&self, path: &Path) -> bool;
    fn is_dir(&self, path: &Path) -> bool {
        path.is_dir()
    }
    fn symlink_metadata(&self, path: &Path) -> io::Result<fs::Metadata> {
        path.symlink_metadata()
    }
    fn wait(&self, duration: Duration) {
        std::thread::sleep(duration);
    }
    fn read(&self, path: &Path) -> io::Result<Vec<u8>>;
    fn write(&self, path: &Path, contents: &[u8]) -> io::Result<()>;
    fn mkdir(&self, path: &Path) -> io::Result<()>;
    fn remove(&self, path: &Path) -> io::Result<()>;
    fn command(&self, program: &str, args: &[&str]) -> io::Result<ProcessOutput>;
}

struct Native;

impl ServiceIo for Native {
    fn exists(&self, path: &Path) -> bool {
        path.exists()
    }

    fn read(&self, path: &Path) -> io::Result<Vec<u8>> {
        fs::read(path)
    }

    fn write(&self, path: &Path, contents: &[u8]) -> io::Result<()> {
        use std::io::Write;
        let mut stage = path.as_os_str().to_owned();
        stage.push(format!(".{}.tmp", std::process::id()));
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&stage)?;
        let result = file
            .write_all(contents)
            .and_then(|()| file.sync_all())
            .and_then(|()| {
                drop(file);
                fs::rename(&stage, path)
            });
        if result.is_err() {
            let _ = fs::remove_file(stage);
        }
        result
    }

    fn mkdir(&self, path: &Path) -> io::Result<()> {
        fs::create_dir_all(path)
    }

    fn remove(&self, path: &Path) -> io::Result<()> {
        fs::remove_file(path)
    }

    fn command(&self, program: &str, args: &[&str]) -> io::Result<ProcessOutput> {
        Command::new(program).args(args).output()
    }
}

fn run(io: &impl ServiceIo, program: &str, args: &[&str]) -> Result<ProcessOutput, String> {
    io.command(program, args)
        .map_err(|error| format!("{program}: {error}"))
}

fn checked(io: &impl ServiceIo, program: &str, args: &[&str]) -> Result<String, String> {
    let output = run(io, program, args)?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    } else {
        Err(format!(
            "{program} {} failed ({}): {}",
            args.join(" "),
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    }
}

struct UserService<'a, T> {
    io: &'a T,
    manager: Manager,
    path: &'a Path,
    domain: String,
}

fn running(details: &str) -> bool {
    details
        .lines()
        .any(|line| matches!(line.trim(), "ActiveState=active" | "state = running"))
}

impl<T: ServiceIo> UserService<'_, T> {
    fn target(&self) -> String {
        format!("{}/{LABEL}", self.domain)
    }

    fn status(&self) -> Result<(bool, String), String> {
        match self.manager {
            Manager::Launchd => {
                let output = run(self.io, "launchctl", &["print", &self.target()])?;
                if !output.status.success() && output.status.code() != Some(113) {
                    return Err(format!(
                        "launchctl print: {}",
                        String::from_utf8_lossy(&output.stderr).trim()
                    ));
                }
                Ok((
                    output.status.success(),
                    String::from_utf8_lossy(&output.stdout).into_owned(),
                ))
            }
            Manager::Systemd => {
                let details = checked(
                    self.io,
                    "systemctl",
                    &[
                        "--user",
                        "show",
                        UNIT,
                        "--property=LoadState,ActiveState,SubState,MainPID,UnitFileState",
                    ],
                )?;
                let loaded = !details.lines().any(|line| line == "LoadState=not-found");
                Ok((loaded, details))
            }
        }
    }

    fn load(&self, update: bool) -> Result<(), String> {
        match self.manager {
            Manager::Launchd => {
                let args = ["bootstrap", &self.domain, path_text(self.path)?];
                if let Err(error) = checked(self.io, "launchctl", &args) {
                    if self.status()?.0 {
                        return Err(error);
                    }
                    self.io.wait(Duration::from_millis(200));
                    checked(self.io, "launchctl", &args)?;
                }
                self.verify_launchd_start()?;
            }
            Manager::Systemd => {
                checked(self.io, "systemctl", &["--user", "daemon-reload"])?;
                checked(self.io, "systemctl", &["--user", "enable", "--now", UNIT])?;
                if update {
                    checked(self.io, "systemctl", &["--user", "restart", UNIT])?;
                }
            }
        }
        Ok(())
    }

    fn verify_launchd_start(&self) -> Result<(), String> {
        // A job may briefly report running before exec or socket binding fails.
        for _ in 0..10 {
            let (loaded, details) = self.status()?;
            if !loaded {
                break;
            }
            self.io.wait(Duration::from_millis(100));
            if running(&details) {
                let (loaded, details) = self.status()?;
                if loaded && running(&details) {
                    return Ok(());
                }
                break;
            }
        }
        Err(format!(
            "launchd agent {LABEL} did not stay running after bootstrap"
        ))
    }

    fn unload(&self) -> Result<(), String> {
        match self.manager {
            Manager::Launchd => {
                if let Err(error) = checked(self.io, "launchctl", &["bootout", &self.target()]) {
                    return if self.status()?.0 { Err(error) } else { Ok(()) };
                }
                for attempt in 0..=50 {
                    if !self.status()?.0 {
                        return Ok(());
                    }
                    if attempt < 50 {
                        self.io.wait(Duration::from_millis(100));
                    }
                }
                return Err(format!("launchd agent {LABEL} did not unload in time"));
            }
            Manager::Systemd => {
                checked(self.io, "systemctl", &["--user", "disable", "--now", UNIT])?;
            }
        }
        Ok(())
    }

    fn unload_failed_launchd_job(&self) -> Result<(), String> {
        if matches!(self.manager, Manager::Launchd) && self.status()?.0 {
            self.unload()?;
        }
        Ok(())
    }
}

fn validate_uplink_socket(io: &impl ServiceIo, socket: &Path, dry_run: bool) -> Result<(), String> {
    if socket.file_name().is_none() || socket.as_os_str().as_encoded_bytes().contains(&0) {
        return Err("Invalid --uplink-uds socket path".into());
    }
    #[cfg(unix)]
    std::os::unix::net::SocketAddr::from_pathname(socket)
        .map_err(|error| format!("Invalid --uplink-uds socket path: {error}"))?;
    if dry_run {
        return Ok(());
    }
    let parent = socket
        .parent()
        .ok_or("Missing --uplink-uds parent directory")?;
    let meta = match io.symlink_metadata(parent) {
        Ok(meta) => meta,
        // elo-core creates a missing parent with private permissions.
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => {
            return Err(format!(
                "Inspect --uplink-uds parent {}: {error}",
                parent.display()
            ));
        }
    };
    if !meta.is_dir() {
        return Err(format!(
            "--uplink-uds parent must be a real directory: {}",
            parent.display()
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o077 != 0 {
            return Err(format!(
                "--uplink-uds needs a private directory (0700): {}",
                parent.display()
            ));
        }
    }
    Ok(())
}

fn manage(
    io: &impl ServiceIo,
    manager: Manager,
    binary: PathBuf,
    context: &Context<'_>,
    action: ServiceAction,
    json: bool,
) -> Result<Output, String> {
    let home = context.env.home().ok_or("Home directory unavailable")?;
    let path = manager.unit_path(&home, context);
    let domain = match (&action, manager) {
        (ServiceAction::Install(options), _) if options.dry_run => String::new(),
        (_, Manager::Launchd) => format!("gui/{}", checked(io, "id", &["-u"])?.trim()),
        _ => String::new(),
    };
    let service = UserService {
        io,
        manager,
        path: &path,
        domain,
    };
    let installed = io.exists(&path);
    match action {
        ServiceAction::Install(options) => {
            let mut args = vec![path_text(&binary)?.to_owned(), "serve".into()];
            let profile = if let Some(socket) = options.uplink_uds {
                let socket = fs_support::resolve(context.cwd, &socket);
                validate_uplink_socket(io, &socket, options.dry_run)?;
                args.extend(["--uplink-uds".into(), path_text(&socket)?.to_owned()]);
                for root in options.roots {
                    let root = fs_support::resolve(context.cwd, &root);
                    if !options.dry_run && !io.is_dir(&root) {
                        return Err(format!(
                            "--root must be an existing directory: {}",
                            root.display()
                        ));
                    }
                    args.extend(["--root".into(), path_text(&root)?.to_owned()]);
                }
                if let Some(id) = options.host_id {
                    if id.is_empty()
                        || id.len() > 128
                        || !id
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
                    {
                        return Err("Invalid --host-id: expected 1 to 128 ASCII letters, digits, '_' or '-'".into());
                    }
                    args.extend(["--host-id".into(), id]);
                }
                if let Some(always_on) = options.always_on {
                    args.extend(["--always-on".into(), always_on.to_string()]);
                }
                manager.profile(&home, context)
            } else {
                let profile = options
                    .profile_dir
                    .as_ref()
                    .map(|dir| fs_support::resolve(context.cwd, dir))
                    .unwrap_or_else(|| manager.profile(&home, context));
                args.extend([
                    "--profile-dir".into(),
                    path_text(&profile)?.to_owned(),
                    "--bind".into(),
                    options.bind.to_string(),
                    "--port".into(),
                    options.port.to_string(),
                ]);
                if let Some(dir) = options.static_dir {
                    let dir = fs_support::resolve(context.cwd, &dir);
                    args.extend(["--static-dir".into(), path_text(&dir)?.to_owned()]);
                }
                profile
            };
            let logs = profile.join("logs");
            let memory = options
                .memory_max
                .as_deref()
                .or_else(|| context.env.text("ELO_TERMINAL_MEMORY_MAX"));
            let unit = match manager {
                Manager::Launchd => launch_agent(&args, &logs)?,
                Manager::Systemd => {
                    systemd_unit(&args, memory.filter(|value| !value.trim().is_empty()))?
                }
            };
            if options.dry_run {
                return Ok(Output::result(
                    0,
                    json,
                    json!({"path": path, "unit": unit, "dryRun": true}),
                    || unit,
                ));
            }
            if !io.exists(&binary) {
                return Err(format!(
                    "Sibling binary is unavailable: {}",
                    binary.display()
                ));
            }
            let previous = installed
                .then(|| io.read(&path))
                .transpose()
                .map_err(|error| error.to_string())?;
            io.mkdir(path.parent().expect("unit parent"))
                .map_err(|error| error.to_string())?;
            let was_loaded = if matches!(manager, Manager::Launchd) {
                io.mkdir(&logs).map_err(|error| error.to_string())?;
                service.status()?.0
            } else {
                false
            };
            if was_loaded {
                service.unload()?;
            }
            let update = || {
                io.write(&path, unit.as_bytes())
                    .map_err(|error| error.to_string())?;
                service.load(installed)
            };
            if let Err(error) = update() {
                // KeepAlive may retain a failed job. Restore the file even if
                // cleanup fails, but never bootstrap over a still-loaded label.
                let cleanup = service.unload_failed_launchd_job();
                let recovery = if let Some(previous) = previous {
                    io.write(&path, &previous)
                        .map_err(|error| error.to_string())
                        .and(cleanup)
                        .and_then(|()| {
                            if was_loaded || matches!(manager, Manager::Systemd) {
                                service.load(installed)
                            } else {
                                Ok(())
                            }
                        })
                } else if io.exists(&path) {
                    if matches!(manager, Manager::Systemd) {
                        let _ = service.unload();
                    }
                    io.remove(&path)
                        .map_err(|error| error.to_string())
                        .and(cleanup)
                        .and_then(|()| reload_after_removal(io, manager))
                } else {
                    cleanup
                };
                return Err(match recovery {
                    Ok(()) => error,
                    Err(recovery) => {
                        format!("{error}\nCould not restore the previous service state: {recovery}")
                    }
                });
            }
            let hint = linger_hint(io, manager);
            Ok(Output::result(
                0,
                json,
                json!({"installed": true, "path": path, "hint": hint}),
                || {
                    format!("Installed {}", path.display())
                        + hint
                            .map_or(String::new(), |hint| format!("\n{hint}"))
                            .as_str()
                },
            ))
        }
        ServiceAction::Status => {
            let (loaded, details) = service.status()?;
            let running = running(&details);
            let hint = linger_hint(io, manager);
            let result = json!({"installed": installed, "loaded": loaded, "running": running,
                "path": path, "details": details, "hint": hint});
            Ok(Output::result(0, json, result, || {
                let state = if running {
                    "running"
                } else if installed || loaded {
                    "stopped"
                } else {
                    "not installed"
                };
                let mut text = format!("ELO serve is {state}\n{}", path.display());
                if !details.is_empty() {
                    text.push_str(&format!("\n{details}"));
                }
                if let Some(hint) = hint {
                    text.push_str(&format!("\n{hint}"));
                }
                text
            }))
        }
        ServiceAction::Uninstall => {
            if installed || matches!(manager, Manager::Launchd) && service.status()?.0 {
                if !matches!(manager, Manager::Launchd) || service.status()?.0 {
                    service.unload()?;
                }
                if installed {
                    io.remove(&path).map_err(|error| error.to_string())?;
                    reload_after_removal(io, manager)?;
                }
            }
            Ok(Output::result(
                0,
                json,
                json!({"installed": false, "path": path}),
                || format!("ELO serve is uninstalled ({})", path.display()),
            ))
        }
    }
}

fn reload_after_removal(io: &impl ServiceIo, manager: Manager) -> Result<(), String> {
    if matches!(manager, Manager::Systemd) {
        checked(io, "systemctl", &["--user", "daemon-reload"])?;
    }
    Ok(())
}

fn linger_hint(io: &impl ServiceIo, manager: Manager) -> Option<&'static str> {
    if matches!(manager, Manager::Systemd)
        && let Ok(user) = checked(io, "id", &["-u"])
        && let Ok(state) = checked(
            io,
            "loginctl",
            &["show-user", user.trim(), "--property=Linger", "--value"],
        )
        && state.trim() == "no"
    {
        return Some(
            "To start at boot and keep running after logout, run loginctl enable-linger for your user.",
        );
    }
    None
}

fn path_text(path: &Path) -> Result<&str, String> {
    path.to_str()
        .ok_or_else(|| format!("Service paths must be UTF-8: {}", path.display()))
}

fn xml(value: &str) -> Result<String, String> {
    if value.chars().any(char::is_control) {
        return Err("Control characters are invalid in service arguments".into());
    }
    Ok(value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;"))
}

fn launch_agent(args: &[String], logs: &Path) -> Result<String, String> {
    let mut plist = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>{LABEL}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>ProgramArguments</key>
  <array>
"#
    );
    for arg in args {
        writeln!(plist, "    <string>{}</string>", xml(arg)?).unwrap();
    }
    writeln!(plist, "  </array>\n  <key>StandardOutPath</key><string>{}</string>\n  <key>StandardErrorPath</key><string>{}</string>\n</dict>\n</plist>",
        xml(path_text(&logs.join("elo-serve.stdout.log"))?)?, xml(path_text(&logs.join("elo-serve.stderr.log"))?)?).unwrap();
    Ok(plist)
}

fn systemd_unit(args: &[String], memory: Option<&str>) -> Result<String, String> {
    let args = args
        .iter()
        .map(|arg| {
            if arg.chars().any(char::is_control) {
                return Err("Control characters are invalid in service arguments".to_owned());
            }
            Ok(format!(
                "\"{}\"",
                arg.replace('\\', "\\\\")
                    .replace('"', "\\\"")
                    .replace('%', "%%")
                    .replace('$', "$$")
            ))
        })
        .collect::<Result<Vec<_>, _>>()?
        .join(" ");
    let mut unit = format!(
        "[Unit]\nDescription=ELO headless gateway\n\n[Service]\nExecStart={args}\nRestart=on-failure\nRestartSec=2s\n"
    );
    if let Some(memory) = memory {
        let memory = memory.trim();
        let (number, suffix) =
            memory.split_at(memory.bytes().take_while(u8::is_ascii_digit).count());
        if !number.parse::<u64>().is_ok_and(|number| number > 0)
            || !matches!(suffix, "" | "K" | "M" | "G" | "T")
        {
            return Err(
                "Memory limit must be a positive byte count or a size such as 512M or 2G".into(),
            );
        }
        writeln!(unit, "MemoryMax={memory}\nMemorySwapMax=0").unwrap();
    }
    unit.push_str("\n[Install]\nWantedBy=default.target\n");
    Ok(unit)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn launch_agent_escapes_paths_and_keeps_the_service_running() {
        let plist = launch_agent(
            &["/Applications/ELO & Tools/elo-core".into(), "serve".into()],
            Path::new("/Users/test/Logs <ELO>"),
        )
        .unwrap();
        assert!(plist.contains(&format!("<key>Label</key><string>{LABEL}</string>")));
        assert!(plist.contains("<string>/Applications/ELO &amp; Tools/elo-core</string>"));
        assert!(plist.contains("<key>KeepAlive</key><true/>"));
        assert!(plist.contains("<key>RunAtLoad</key><true/>"));
        assert!(plist.contains("<key>EnvironmentVariables</key>"));
        assert!(plist.contains("<key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>"));
        assert!(plist.contains("/Users/test/Logs &lt;ELO&gt;/elo-serve.stdout.log"));
        assert!(plist.contains("/Users/test/Logs &lt;ELO&gt;/elo-serve.stderr.log"));
        assert!(launch_agent(&["bad\narg".into()], Path::new("/logs")).is_err());
    }

    #[test]
    fn systemd_unit_quotes_args_and_configures_cgroup_v2_memory() {
        let args = [
            "/opt/ELO/tools/elo-core".into(),
            "serve".into(),
            "--static-dir".into(),
            "/test/site \"100%\" $HOME".into(),
        ];
        let unit = systemd_unit(&args, Some("2G")).unwrap();
        assert!(unit.contains("ExecStart=\"/opt/ELO/tools/elo-core\" \"serve\" \"--static-dir\" \"/test/site \\\"100%%\\\" $$HOME\"\n"));
        assert!(unit.contains("\nRestart=on-failure\n"));
        assert!(unit.contains("\nMemoryMax=2G\nMemorySwapMax=0\n"));
        assert!(unit.contains("\nWantedBy=default.target\n"));
        assert!(!systemd_unit(&args, None).unwrap().contains("MemoryMax="));
        assert!(systemd_unit(&args, Some("2G\nExecStart=/other")).is_err());
        assert!(systemd_unit(&args, Some("0")).is_err());
    }

    #[test]
    fn parses_service_subcommands_without_interfering_with_desktop_options() {
        let parse = |tokens: &[&str]| {
            args::parse(&tokens.iter().map(|s| s.to_string()).collect::<Vec<_>>())
        };
        let forwarded = parse(&["serve", "--port", "0", "--supervise", "--enable-mcp"]).unwrap();
        let args::Command::Serve(ServeCommand::Forward {
            args,
            supervise: true,
        }) = forwarded.command
        else {
            panic!("{forwarded:?}");
        };
        assert_eq!(args, ["--port", "0", "--enable-mcp"]);
        let install = parse(&[
            "serve",
            "service",
            "install",
            "--json",
            "--port=7500",
            "--bind",
            "::1",
            "--dry-run",
            "--memory-max",
            "1G",
        ])
        .unwrap();
        assert!(install.json);
        let args::Command::Serve(ServeCommand::Service(ServiceAction::Install(install))) =
            install.command
        else {
            panic!("{install:?}");
        };
        assert!(install.dry_run);
        assert_eq!(install.port, 7500);
        assert_eq!(install.bind.to_string(), "::1");
        assert_eq!(install.memory_max.as_deref(), Some("1G"));
        let status = parse(&["--json", "serve", "service", "status"]).unwrap();
        assert!(status.json);
        assert!(matches!(
            status.command,
            args::Command::Serve(ServeCommand::Service(ServiceAction::Status))
        ));
        assert!(matches!(
            parse(&["serve", "service", "uninstall"]).unwrap().command,
            args::Command::Serve(ServeCommand::Service(ServiceAction::Uninstall))
        ));
        assert!(matches!(
            parse(&["status"]).unwrap().command,
            args::Command::Control(_)
        ));
        assert!(parse(&["serve", "service", "install", "--bind", "invalid"]).is_err());
    }

    #[cfg(unix)]
    fn dry_run(manager: Manager, options: &[&str]) -> serde_json::Value {
        let io = NoWrites;
        struct NoWrites;
        impl ServiceIo for NoWrites {
            fn exists(&self, _: &Path) -> bool {
                false
            }
            fn read(&self, _: &Path) -> io::Result<Vec<u8>> {
                panic!("unexpected read")
            }
            fn write(&self, _: &Path, _: &[u8]) -> io::Result<()> {
                panic!("unexpected write")
            }
            fn mkdir(&self, _: &Path) -> io::Result<()> {
                panic!("unexpected mkdir")
            }
            fn remove(&self, _: &Path) -> io::Result<()> {
                panic!("unexpected remove")
            }
            fn command(&self, _: &str, _: &[&str]) -> io::Result<ProcessOutput> {
                panic!("unexpected command")
            }
        }
        let env = crate::Environment::from_pairs([
            ("HOME", "/test/home"),
            ("XDG_CONFIG_HOME", "/test/config"),
            ("ELO_TERMINAL_MEMORY_MAX", "512M"),
        ]);
        let context = Context {
            cwd: Path::new("/test"),
            env: &env,
            skill_path: None,
        };
        let tokens = ["serve", "service", "install", "--dry-run", "--json"]
            .into_iter()
            .chain(options.iter().copied())
            .map(str::to_owned)
            .collect::<Vec<_>>();
        let invocation = args::parse(&tokens).unwrap();
        let args::Command::Serve(ServeCommand::Service(action)) = invocation.command else {
            panic!("{invocation:?}");
        };
        let output = manage(
            &io,
            manager,
            "/bin/elo-core".into(),
            &context,
            action,
            invocation.json,
        )
        .unwrap();
        let output: serde_json::Value = serde_json::from_str(&output.stdout).unwrap();
        assert_eq!(output["result"]["dryRun"], true);
        output
    }

    #[cfg(unix)]
    #[test]
    fn dry_run_has_no_side_effects_and_reads_the_environment_limit() {
        let output = dry_run(Manager::Systemd, &["--static-dir", "dist"]);
        assert_eq!(
            output["result"]["path"],
            "/test/config/systemd/user/elo-serve.service"
        );
        let unit = output["result"]["unit"].as_str().unwrap();
        assert!(unit.contains("MemoryMax=512M"));
        assert!(unit.contains("\"--static-dir\" \"/test/dist\""));
        assert!(unit.contains("\"--profile-dir\" \"/test/home/.local/share/ELO\""));
    }

    #[cfg(unix)]
    #[test]
    fn dry_run_installs_only_uplink_arguments_on_launchd_and_systemd() {
        let options = [
            "--uplink-uds",
            "run/./mobile.sock",
            "--root",
            "repos/a & b",
            "--root",
            "/other/repo",
            "--host-id",
            "host_42",
            "--bind",
            "::1",
            "--port",
            "8888",
            "--profile-dir",
            "unused",
            "--static-dir",
            "dist",
            "--always-on",
        ];
        let output = dry_run(Manager::Launchd, &options);
        let plist = output["result"]["unit"].as_str().unwrap();
        let args = plist
            .split_once("<array>")
            .unwrap()
            .1
            .split_once("</array>")
            .unwrap()
            .0;
        assert_eq!(
            args.lines()
                .filter_map(|line| line
                    .trim()
                    .strip_prefix("<string>")?
                    .strip_suffix("</string>"))
                .collect::<Vec<_>>(),
            [
                "/bin/elo-core",
                "serve",
                "--uplink-uds",
                "/test/run/mobile.sock",
                "--root",
                "/test/repos/a &amp; b",
                "--root",
                "/other/repo",
                "--host-id",
                "host_42",
                "--always-on",
                "true"
            ]
        );
        let mut options = options.to_vec();
        options.push("false");
        let output = dry_run(Manager::Systemd, &options);
        let unit = output["result"]["unit"].as_str().unwrap();
        assert_eq!(
            unit.lines()
                .find(|line| line.starts_with("ExecStart="))
                .unwrap(),
            r#"ExecStart="/bin/elo-core" "serve" "--uplink-uds" "/test/run/mobile.sock" "--root" "/test/repos/a & b" "--root" "/other/repo" "--host-id" "host_42" "--always-on" "false""#
        );
        assert!(unit.contains("MemoryMax=512M"));
        let minimal = dry_run(Manager::Systemd, &["--uplink-uds", "/run/mobile.sock"]);
        assert!(minimal["result"]["unit"].as_str().unwrap().contains(
            "ExecStart=\"/bin/elo-core\" \"serve\" \"--uplink-uds\" \"/run/mobile.sock\"\n"
        ));
    }

    #[test]
    fn uplink_service_options_require_the_socket() {
        for flag in ["--root", "--host-id", "--always-on"] {
            let error = ServiceArgs::try_parse_from(["elo serve service", "install", flag, "true"])
                .err()
                .unwrap();
            assert_eq!(error.kind(), ErrorKind::MissingRequiredArgument);
            assert!(error.to_string().contains("--uplink-uds"));
        }
    }

    #[cfg(unix)]
    mod launchd {
        use super::*;
        use std::cell::RefCell;
        use std::collections::VecDeque;
        use std::os::unix::fs::{PermissionsExt, symlink};
        use std::os::unix::process::ExitStatusExt;
        use std::process::ExitStatus;

        type Step = (&'static str, i32, &'static str);
        const RUNNING: Step = ("print", 0, "state = running");
        const EXITED: Step = ("print", 0, "state = waiting\nlast exit code = 1");
        const UNLOADED: Step = ("print", 113, "");
        const BOOTOUT: Step = ("bootout", 0, "");
        const BOOTSTRAP: Step = ("bootstrap", 0, "");
        const FAILED: Step = ("bootstrap", 5, "");

        #[derive(Default)]
        struct Agent {
            steps: RefCell<VecDeque<Step>>,
            writes: RefCell<Vec<Vec<u8>>>,
            waits: RefCell<Vec<Duration>>,
        }

        impl ServiceIo for Agent {
            fn exists(&self, _: &Path) -> bool {
                true
            }
            fn read(&self, _: &Path) -> io::Result<Vec<u8>> {
                Ok(b"previous plist".to_vec())
            }
            fn write(&self, _: &Path, contents: &[u8]) -> io::Result<()> {
                self.writes.borrow_mut().push(contents.to_vec());
                Ok(())
            }
            fn mkdir(&self, _: &Path) -> io::Result<()> {
                Ok(())
            }
            fn remove(&self, _: &Path) -> io::Result<()> {
                panic!("unexpected removal of previous plist")
            }
            fn wait(&self, duration: Duration) {
                self.waits.borrow_mut().push(duration);
            }
            fn command(&self, program: &str, args: &[&str]) -> io::Result<ProcessOutput> {
                let (code, stdout) = if program == "id" {
                    (0, "501")
                } else {
                    assert_eq!(program, "launchctl");
                    let (command, code, stdout) = self
                        .steps
                        .borrow_mut()
                        .pop_front()
                        .unwrap_or_else(|| panic!("unexpected launchctl {args:?}"));
                    assert_eq!(args[0], command);
                    (code, stdout)
                };
                Ok(ProcessOutput {
                    status: ExitStatus::from_raw(code << 8),
                    stdout: stdout.as_bytes().to_vec(),
                    stderr: Vec::new(),
                })
            }
        }

        impl Agent {
            fn install(&self, cwd: &Path, options: &[&str]) -> Result<Output, String> {
                let env = crate::Environment::from_pairs([("HOME", "/test/home")]);
                let context = Context {
                    cwd,
                    env: &env,
                    skill_path: None,
                };
                let args = ServiceArgs::try_parse_from(
                    ["elo serve service", "install"]
                        .into_iter()
                        .chain(options.iter().copied()),
                )
                .unwrap();
                let result = manage(
                    self,
                    Manager::Launchd,
                    "/bin/elo-core".into(),
                    &context,
                    args.action,
                    false,
                );
                assert!(self.steps.borrow().is_empty(), "{:?}", self.steps.borrow());
                result
            }
        }

        #[test]
        fn invalid_uplink_options_leave_the_loaded_agent_untouched() {
            let tmp = tempfile::tempdir().unwrap();
            let cwd = tmp.path();
            fs::write(cwd.join("file"), "keep").unwrap();
            fs::create_dir(cwd.join("public")).unwrap();
            fs::set_permissions(cwd.join("public"), fs::Permissions::from_mode(0o755)).unwrap();
            fs::create_dir(cwd.join("private")).unwrap();
            fs::set_permissions(cwd.join("private"), fs::Permissions::from_mode(0o700)).unwrap();
            symlink(cwd.join("private"), cwd.join("link")).unwrap();
            let agent = Agent::default();
            let reject = |options: &[&str], flag: &str| {
                let error = agent
                    .install(cwd, options)
                    .expect_err("expected invalid options");
                assert!(error.contains(flag), "{error}");
                assert!(agent.writes.borrow().is_empty());
            };
            for socket in ["public/sock", "file/sock", "link/sock"] {
                reject(&["--uplink-uds", socket], "--uplink-uds");
            }
            for dir in ["file", "missing"] {
                reject(
                    &["--uplink-uds", "private/sock", "--root", ".", "--root", dir],
                    "--root",
                );
            }
            for id in ["", "bad.id", "é", &"z".repeat(129)] {
                reject(
                    &["--uplink-uds", "new/sock", "--host-id", id, "--dry-run"],
                    "--host-id",
                );
            }
            for socket in ["run/so\0ck", &"x".repeat(100)] {
                reject(&["--uplink-uds", socket, "--dry-run"], "--uplink-uds");
            }
            agent
                .install(
                    cwd,
                    &[
                        "--uplink-uds",
                        "new/sock",
                        "--host-id",
                        &"a".repeat(128),
                        "--dry-run",
                    ],
                )
                .unwrap();
        }

        #[test]
        fn install_waits_for_bootout_and_retries_only_an_unloaded_job() {
            let agent = Agent::default();
            agent.steps.borrow_mut().extend([
                RUNNING,
                BOOTOUT,
                RUNNING,
                UNLOADED,
                FAILED,
                UNLOADED,
                BOOTSTRAP,
                ("print", 0, "state = starting"),
                RUNNING,
                RUNNING,
            ]);
            let tmp = tempfile::tempdir().unwrap();
            agent
                .install(tmp.path(), &["--uplink-uds", "new/sock", "--root", "."])
                .unwrap();
            assert_eq!(agent.writes.borrow().len(), 1);
            assert_eq!(
                *agent.waits.borrow(),
                [100, 200, 100, 100].map(Duration::from_millis)
            );
        }

        #[test]
        fn crashed_or_partially_loaded_agent_is_unloaded_before_rollback() {
            for failure in [[BOOTSTRAP, RUNNING, EXITED].as_slice(), &[FAILED, EXITED]] {
                let agent = Agent::default();
                agent
                    .steps
                    .borrow_mut()
                    .extend([RUNNING, BOOTOUT, UNLOADED]);
                agent.steps.borrow_mut().extend(failure);
                agent
                    .steps
                    .borrow_mut()
                    .extend([EXITED, BOOTOUT, UNLOADED, BOOTSTRAP, RUNNING, RUNNING]);
                let error = agent.install(Path::new("/test"), &[]).unwrap_err();
                assert!(error.contains("bootstrap"), "{error}");
                assert!(!error.contains("Could not restore"), "{error}");
                let writes = agent.writes.borrow();
                assert_eq!(writes.len(), 2);
                assert!(writes[0].starts_with(b"<?xml"));
                assert_eq!(writes[1], b"previous plist");
            }
        }

        #[test]
        fn bootout_timeout_does_not_replace_the_plist() {
            let agent = Agent::default();
            agent.steps.borrow_mut().extend([RUNNING, BOOTOUT]);
            agent.steps.borrow_mut().extend([RUNNING; 51]);
            let error = agent.install(Path::new("/test"), &[]).unwrap_err();
            assert!(error.contains("did not unload in time"), "{error}");
            assert!(agent.writes.borrow().is_empty());
            assert_eq!(
                agent.waits.borrow().iter().sum::<Duration>(),
                Duration::from_secs(5)
            );
        }
    }
}
