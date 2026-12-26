pub use crate::protocol::stream_v2;

use crate::endpoint::{Endpoint, EndpointListener, Paths, PublishError};
#[cfg(unix)]
use crate::endpoint::{HookTool, Registry};
use crate::history::owner::valid_nonce;
use crate::protocol::{CAPABILITIES, Identity, RELAY_CAPABILITIES, VERSION, now_ms};
use crate::server::{Config, Server, init_history};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};
use std::io::{self, Write};
#[cfg(unix)]
use std::os::fd::FromRawFd;
#[cfg(unix)]
use std::path::PathBuf;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};

static STOP: AtomicBool = AtomicBool::new(false);

#[cfg(unix)]
extern "C" fn stop_signal(_: libc::c_int) {
    STOP.store(true, Ordering::Relaxed);
}

#[cfg(windows)]
unsafe extern "system" fn stop_console(event: u32) -> i32 {
    use windows_sys::Win32::System::Console::{CTRL_BREAK_EVENT, CTRL_C_EVENT};
    if matches!(event, CTRL_C_EVENT | CTRL_BREAK_EVENT) {
        STOP.store(true, Ordering::Relaxed);
        1
    } else {
        0
    }
}

pub fn run(command: &str, args: &[String]) -> io::Result<u8> {
    match command {
        "daemon" => serve(args),
        "pane" => Ok(crate::pane_cli::run(args)),
        #[cfg(unix)]
        "mcp-stdio" => {
            crate::mcp_stdio_cli::run(args)?;
            Ok(0)
        }
        #[cfg(not(unix))]
        "mcp-stdio" => Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "mcp-stdio requires Unix sockets",
        )),
        "bridge" => {
            let [socket] = args else {
                return Err(io::Error::other("usage: moshi-daemon bridge <socketPath>"));
            };
            crate::bridge_cli::run(socket.as_ref())?;
            Ok(0)
        }
        _ => unreachable!(),
    }
}

fn serve(args: &[String]) -> io::Result<u8> {
    let started_at_ms = now_ms();
    let mut values = BTreeMap::new();
    let mut flags = HashSet::new();
    let mut args = args.iter().peekable();
    while let Some(arg) = args.next() {
        let Some(arg) = arg.strip_prefix("--") else {
            continue;
        };
        if let Some((name, value)) = arg.split_once('=') {
            values.insert(name, value);
        } else if args.peek().is_some_and(|arg| !arg.starts_with("--")) {
            values.insert(arg, args.next().unwrap().as_str());
        } else {
            flags.insert(arg);
        }
    }
    let (Some(&runtime), Some(&version)) =
        (values.get("runtime-dir"), values.get("daemon-version"))
    else {
        return Err(io::Error::other(
            "usage: moshi-daemon daemon --runtime-dir <dir> --daemon-version <version> [--ready stdout|none] [--relay-only]",
        ));
    };
    if runtime.is_empty() || version.is_empty() {
        return Err(io::Error::other(
            "--runtime-dir and --daemon-version must be nonempty",
        ));
    }
    let ready = values.get("ready").copied().unwrap_or("stdout");
    if !matches!(ready, "stdout" | "none" | "ipc") {
        return Err(io::Error::other(format!("Unknown --ready {ready}")));
    }
    let mut announcement = Announcement::new(ready)?;
    let pid = std::process::id();
    let launch_nonce = values
        .get("launch-nonce")
        .map(|v| (*v).to_owned())
        .unwrap_or_else(|| format!("{pid}-{started_at_ms}"));
    if !valid_nonce(&launch_nonce) {
        return Err(io::Error::other("Invalid launch nonce"));
    }
    let relay_only = flags.contains("relay-only");
    let identity = Identity {
        pid,
        started_at_ms,
        launch_nonce,
        daemon_version: version.to_owned(),
        protocol_version: VERSION,
        capabilities: if relay_only {
            RELAY_CAPABILITIES
        } else {
            CAPABILITIES
        },
        engine: "rust",
    };
    let paths = Paths::new(runtime, version)?;
    // SAFETY: the handler only stores to a lock-free atomic and is installed
    // before starting worker threads. The daemon deliberately ignores hangup.
    #[cfg(unix)]
    unsafe {
        libc::signal(libc::SIGINT, stop_signal as *const () as libc::sighandler_t);
        libc::signal(
            libc::SIGTERM,
            stop_signal as *const () as libc::sighandler_t,
        );
        libc::signal(libc::SIGHUP, libc::SIG_IGN);
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Console::SetConsoleCtrlHandler;
        // Detached Electron launches may have no console. RPC shutdown still works.
        unsafe { SetConsoleCtrlHandler(Some(stop_console), 1) };
    }
    let endpoint = match Endpoint::publish(paths.clone(), &identity) {
        Ok(endpoint) => endpoint,
        Err(PublishError::Unavailable(reason)) => {
            announcement.send(
                "MOSHI_DAEMON_UNAVAILABLE",
                json!({"type":"endpoint-unavailable", "reason":reason}),
            )?;
            return Ok(if reason == "occupied" { 20 } else { 1 });
        }
        Err(PublishError::Io(error)) => return Err(error),
    };
    if !relay_only {
        init_history(&paths)?;
    }
    #[cfg(unix)]
    let home = std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(std::env::home_dir)
        .unwrap_or_else(|| PathBuf::from("/"));
    #[cfg(windows)]
    let home = match std::env::home_dir() {
        Some(home) => home,
        None => std::env::current_dir()?,
    };
    #[cfg(unix)]
    let socket = std::path::absolute(&paths.socket)?;
    #[cfg(windows)]
    let socket = &paths.socket;
    let terminal_env = BTreeMap::from([
        ("MOSHI_DAEMON".into(), socket.to_string_lossy().into_owned()),
        (
            "MOSHI_DAEMON_TOKEN_FILE".into(),
            std::path::absolute(&paths.token)?
                .to_string_lossy()
                .into_owned(),
        ),
    ]);
    #[cfg(unix)]
    let (terminal_env, _registry) = {
        let mut terminal_env = terminal_env;
        let registry = match (!relay_only).then(|| HookTool::prepare(&paths)) {
            Some(Ok(tool)) => {
                terminal_env.insert(
                    "MOSHI_NODE".into(),
                    tool.executable.to_string_lossy().into_owned(),
                );
                terminal_env.insert(
                    "MOSHI_PANE_TOOL".into(),
                    tool.shim.to_string_lossy().into_owned(),
                );
                Registry::publish(&home, runtime, &paths, &tool)
                    .map_err(|error| eprintln!("hook registry: {error}"))
                    .ok()
            }
            Some(Err(error)) => {
                eprintln!("hook shim: {error}");
                None
            }
            None => None,
        };
        (terminal_env, registry)
    };
    let interval = |key, default: u64| {
        let ms = values
            .get(key)
            .and_then(|value| value.parse::<f64>().ok())
            .filter(|value| value.is_finite() && *value >= 0.0)
            .map_or(default, |value| (value as u64).max(1));
        Duration::from_millis(ms)
    };
    let config = Config {
        home,
        terminal_env,
        runtime_argument: runtime.to_owned(),
        shell: values.get("shell").map(|v| (*v).to_owned()),
        paths: paths.clone(),
        identity: identity.clone(),
        token: endpoint.token.clone(),
        restore: !relay_only && !flags.contains("no-restore"),
        relay_only,
        history_flush: interval("history-flush-ms", 5000),
        adoption: interval("adoption-timeout-ms", 120_000),
        agent_check: interval("agent-check-ms", 5000),
    };
    let history_flush = config.history_flush;
    let agent_check = config.agent_check;
    let server = Server::new(config);
    let accepting = Arc::new(AtomicBool::new(true));
    let accept_thread = {
        let listener: EndpointListener = endpoint.listener.try_clone()?;
        let accepting = Arc::clone(&accepting);
        let server = Arc::clone(&server);
        std::thread::Builder::new()
            .name("daemon-listen".into())
            .spawn(move || {
                while accepting.load(Ordering::Relaxed) {
                    match listener.accept() {
                        Ok((socket, _)) => server.accept(socket),
                        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                            #[cfg(unix)]
                            use crate::endpoint::wait_for_client;
                            #[cfg(windows)]
                            use crate::endpoint::windows::wait_for_client;
                            if let Err(error) = wait_for_client(&listener)
                                && error.kind() != io::ErrorKind::Interrupted
                            {
                                eprintln!("daemon listen wait: {error}");
                                STOP.store(true, Ordering::Relaxed);
                                break;
                            }
                        }
                        Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                        Err(error) => {
                            eprintln!("daemon listen: {error}");
                            STOP.store(true, Ordering::Relaxed);
                            break;
                        }
                    }
                }
            })?
    };
    if !relay_only {
        server.restore_startup()?;
    }
    let readiness = if endpoint.owned() {
        let mut message = serde_json::to_value(&identity)?;
        message["type"] = json!("ready");
        message["socketPath"] = json!(paths.socket);
        message["tokenPath"] = json!(paths.token);
        #[cfg(unix)]
        if !relay_only {
            message["relaySocketPath"] = json!(paths.relay_socket);
            message["relayTokenPath"] = json!(paths.relay_token);
        }
        announcement.send("MOSHI_DAEMON_READY", message).map(|()| 0)
    } else {
        announcement
            .send(
                "MOSHI_DAEMON_UNAVAILABLE",
                json!({"type":"endpoint-unavailable", "reason":"lost"}),
            )
            .map(|()| 1)
    };
    if !matches!(readiness, Ok(0)) {
        server.stop(false);
    }

    let mut last_flush = Instant::now();
    let mut last_agent_check = Instant::now();
    let mut last_ownership_check = Instant::now();
    loop {
        if STOP.load(Ordering::Relaxed) {
            server.stop(false);
        }
        if last_ownership_check.elapsed() >= Duration::from_millis(250) {
            if endpoint.lost() {
                server.displace();
            }
            last_ownership_check = Instant::now();
        }
        let flush = last_flush.elapsed() >= history_flush;
        let check = last_agent_check.elapsed() >= agent_check;
        if server.tick(flush, check) {
            break;
        }
        if flush {
            last_flush = Instant::now();
        }
        if check {
            last_agent_check = Instant::now();
        }
        // RPC shutdown wakes us immediately. Signals and publication loss are
        // checked at least every 250 ms, even when no terminals produce output.
        let delay = Duration::from_millis(250)
            .saturating_sub(last_ownership_check.elapsed())
            .min(history_flush.saturating_sub(last_flush.elapsed()))
            .min(agent_check.saturating_sub(last_agent_check.elapsed()));
        std::thread::park_timeout(delay);
    }
    accepting.store(false, Ordering::Relaxed);
    let _ = accept_thread.join();
    server.close();
    if server.shutdown_failed() {
        return Err(io::Error::other("terminal shutdown cleanup failed"));
    }
    readiness
}

enum Announcement {
    Stdout,
    #[cfg(unix)]
    Ipc(std::fs::File),
    None,
}

impl Announcement {
    fn new(mode: &str) -> io::Result<Self> {
        if mode == "stdout" {
            return Ok(Self::Stdout);
        }
        #[cfg(unix)]
        if mode == "ipc"
            && let Some(channel) = std::env::var("NODE_CHANNEL_FD")
                .ok()
                .and_then(|fd| fd.parse::<i32>().ok())
                .filter(|fd| *fd >= 3)
        {
            // SAFETY: the launcher handed ownership of its inherited IPC
            // descriptor to this process. Keep it out of terminal children.
            if unsafe { libc::fcntl(channel, libc::F_SETFD, libc::FD_CLOEXEC) } == -1 {
                return Err(io::Error::last_os_error());
            }
            return Ok(Self::Ipc(unsafe { std::fs::File::from_raw_fd(channel) }));
        }
        Ok(Self::None)
    }

    fn send(&mut self, prefix: &str, mut message: Value) -> io::Result<()> {
        match std::mem::replace(self, Self::None) {
            Self::Stdout => {
                if prefix == "MOSHI_DAEMON_UNAVAILABLE" {
                    message.as_object_mut().unwrap().remove("type");
                }
                let mut stdout = io::stdout().lock();
                writeln!(stdout, "{prefix} {message}")?;
                stdout.flush()
            }
            #[cfg(unix)]
            Self::Ipc(mut channel) => crate::protocol::send(&mut channel, &message),
            Self::None => Ok(()),
        }
    }
}
