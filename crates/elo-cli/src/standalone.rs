use std::ffi::OsString;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use elo_protocol::contract::{
    ContractSandbox, DEFAULT_VERIFICATION_TIMEOUT_SECONDS, EloProjectContract, NetworkAccess,
    SandboxMode,
};
use serde::Serialize;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::{Child, Command};

use crate::Environment;
use crate::contract_yaml::{self, FILE_NAME, ROOT_GRANT};
use crate::fs_support::{metadata_if_present, resolve};

pub fn find_contract(cwd: &Path) -> io::Result<Option<PathBuf>> {
    for directory in cwd.ancestors() {
        let file = directory.join(FILE_NAME);
        if metadata_if_present(&file)?.is_some() {
            return Ok(Some(file));
        }
        if metadata_if_present(&directory.join(".git"))?.is_some() {
            break;
        }
    }
    Ok(None)
}

pub fn init(cwd: &Path, force: bool) -> Result<PathBuf, String> {
    let mut root = cwd;
    for directory in cwd.ancestors() {
        if metadata_if_present(&directory.join(".git"))
            .map_err(|err| err.to_string())?
            .is_some()
        {
            root = directory;
            break;
        }
    }
    let path = root.join(FILE_NAME);
    let name = root
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("My project");
    let source = contract_yaml::default_contract(name);
    if force {
        replace_atomically(root, &path, source.as_bytes())
            .map_err(|err| format!("{}: {err}", path.display()))?;
    } else {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|err| {
                if err.kind() == io::ErrorKind::AlreadyExists {
                    format!(
                        "{} already exists. Use 'elo init --force' to replace it.",
                        path.display()
                    )
                } else {
                    format!("{}: {err}", path.display())
                }
            })?;
        file.write_all(source.as_bytes())
            .map_err(|err| format!("{}: {err}", path.display()))?;
    }
    Ok(path)
}

fn replace_atomically(root: &Path, target: &Path, bytes: &[u8]) -> io::Result<()> {
    static SERIAL: AtomicU64 = AtomicU64::new(0);
    let staging = loop {
        let serial = SERIAL.fetch_add(1, Ordering::Relaxed);
        let candidate = root.join(format!(".elo-init-{}-{serial}", std::process::id()));
        match fs::create_dir(&candidate) {
            Ok(()) => break candidate,
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err),
        }
    };

    let temporary = staging.join(FILE_NAME);
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temporary, target)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    let cleanup = fs::remove_dir(staging);
    result.and(cleanup)
}

pub fn contract_path(cwd: &Path, requested: Option<&Path>) -> Result<PathBuf, String> {
    if let Some(path) = requested {
        let path = resolve(cwd, path);
        match fs::metadata(&path) {
            Ok(info) if info.is_dir() => Ok(path.join(FILE_NAME)),
            Ok(_) => Ok(path),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(path),
            Err(err) => Err(format!("{}: {err}", path.display())),
        }
    } else {
        find_contract(cwd)
            .map_err(|err| err.to_string())?
            .ok_or_else(|| "No elo.yaml found. Run 'elo init' or specify a contract path.".into())
    }
}

pub fn validate(path: &Path, env: &Environment) -> Result<EloProjectContract, String> {
    let contract = contract_yaml::load(path).map_err(|err| err.to_string())?;
    let Some(sandbox) = &contract.sandbox else {
        return Ok(contract);
    };
    let base = path.parent().unwrap_or(path);
    for (name, grants) in [
        ("additionalReadPaths", &sandbox.additional_read_paths),
        ("additionalWritePaths", &sandbox.additional_write_paths),
    ] {
        for (index, grant) in grants.iter().flatten().enumerate() {
            let field = format!("{}: sandbox.{name}[{index}]", path.display());
            let canonical =
                canonical_grant(grant, base, env).map_err(|error| format!("{field}: {error}"))?;
            if canonical.has_root() && canonical.parent().is_none() {
                return Err(format!("{field}: {ROOT_GRANT}"));
            }
        }
    }
    Ok(contract)
}

fn canonical_grant(grant: &str, base: &Path, env: &Environment) -> io::Result<PathBuf> {
    if grant.bytes().any(|byte| byte < 0x20 || byte == 0x7f) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Sandbox paths must be non-empty and contain no control characters.",
        ));
    }
    let path = if let (Some(home), Some(relative)) = (
        env.home(),
        grant
            .strip_prefix("~/")
            .or_else(|| (grant == "~").then_some("")),
    ) {
        resolve(&home, Path::new(relative))
    } else {
        resolve(base, Path::new(grant))
    };
    let mut current = path.as_path();
    let mut missing: Vec<OsString> = Vec::new();
    loop {
        match fs::canonicalize(current) {
            Ok(mut path) => {
                path.extend(missing.iter().rev());
                return Ok(path);
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                let (Some(parent), Some(name)) = (current.parent(), current.file_name()) else {
                    return Err(err);
                };
                missing.push(name.to_owned());
                current = parent;
            }
            Err(err) => return Err(err),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Verification {
    pub passed: bool,
    pub exit_code: i32,
    pub checks: Vec<Check>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Check {
    pub command: String,
    pub exit_code: i32,
    pub output: String,
}

pub async fn run_headless(path: &Path, env: &Environment) -> Result<Verification, String> {
    let contract = contract_yaml::load(path).map_err(|err| err.to_string())?;
    if contract.sandbox.as_ref().is_some_and(requires_isolation) {
        return Err("Headless verification cannot enforce the sandbox policy in elo.yaml. Use an execution environment that supports the configured policy.".into());
    }
    let verify = contract.verify.unwrap_or_default();
    let commands = verify
        .commands
        .filter(|commands| !commands.is_empty())
        .ok_or("Add at least one command to verify.commands in elo.yaml.")?;
    let seconds = verify
        .timeout_seconds
        .unwrap_or(DEFAULT_VERIFICATION_TIMEOUT_SECONDS);
    let cwd = path.parent().unwrap_or(path);
    let mut interrupt = Interrupt::new().map_err(|err| err.to_string())?;
    let mut checks = Vec::with_capacity(commands.len());
    let mut exit_code = 0;
    for command in commands {
        let check = run_check(
            command,
            cwd,
            env,
            Duration::from_secs(seconds.into()),
            &mut interrupt,
        )
        .await?;
        exit_code = check.exit_code;
        checks.push(check);
        if exit_code != 0 {
            break;
        }
    }
    Ok(Verification {
        passed: exit_code == 0,
        exit_code,
        checks,
    })
}

fn requires_isolation(sandbox: &ContractSandbox) -> bool {
    !matches!(sandbox.mode, None | Some(SandboxMode::Off))
        || !matches!(sandbox.network, None | Some(NetworkAccess::Full))
        || sandbox
            .additional_read_paths
            .as_ref()
            .is_some_and(|paths| !paths.is_empty())
        || sandbox
            .additional_write_paths
            .as_ref()
            .is_some_and(|paths| !paths.is_empty())
}

async fn run_check(
    command: String,
    cwd: &Path,
    env: &Environment,
    timeout: Duration,
    interrupt: &mut Interrupt,
) -> Result<Check, String> {
    let mut shell = shell(&command, env);
    shell
        .current_dir(cwd)
        .env_clear()
        .envs(env.iter_os())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    shell.process_group(0);
    #[cfg(windows)]
    shell.creation_flags(0x0800_0000); // CREATE_NO_WINDOW

    let mut child = shell
        .spawn()
        .map_err(|err| format!("Could not launch verification shell: {err}"))?;
    let pid = child.id();
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    let mut tail = Tail::default();

    enum End {
        Completed(io::Result<std::process::ExitStatus>),
        Stopped(i32, &'static str),
    }
    let end = tokio::select! {
        status = async {
            let (status, ()) = tokio::try_join!(child.wait(), capture(stdout, stderr, &mut tail))?;
            Ok(status)
        } => End::Completed(status),
        () = tokio::time::sleep(timeout) => End::Stopped(124, "Verification timed out."),
        () = interrupt.recv() => End::Stopped(130, "Verification interrupted."),
    };
    let exit_code = match end {
        End::Completed(Ok(status)) => status.code().unwrap_or(1),
        End::Completed(Err(error)) => {
            terminate_tree(&mut child, pid, env).await;
            return Err(format!("Could not read verification result: {error}"));
        }
        End::Stopped(code, message) => {
            terminate_tree(&mut child, pid, env).await;
            tail.append(b"\n");
            tail.append(message.as_bytes());
            code
        }
    };
    let output = String::from_utf8_lossy(&tail.0).trim().to_owned();
    Ok(Check {
        command,
        exit_code,
        output,
    })
}

#[cfg(windows)]
fn shell(command: &str, env: &Environment) -> Command {
    let mut shell = Command::new(env.os("ComSpec").unwrap_or_else(|| "cmd.exe".as_ref()));
    // cmd parses the command text itself, so Rust's normal argv escaping is inappropriate here.
    shell.args(["/d", "/s", "/c"]);
    shell.raw_arg(format!("\"{command}\""));
    shell
}

#[cfg(not(windows))]
fn shell(command: &str, _env: &Environment) -> Command {
    let mut shell = Command::new("/bin/sh");
    shell.args(["-c", command]);
    shell
}

const OUTPUT_BYTES: usize = 120_000;

#[derive(Default)]
struct Tail(Vec<u8>);

impl Tail {
    fn append(&mut self, chunk: &[u8]) {
        let trim = (self.0.len() + chunk.len()).saturating_sub(OUTPUT_BYTES);
        self.0.drain(..trim);
        self.0.extend_from_slice(chunk);
    }
}

async fn capture(
    mut stdout: impl AsyncRead + Unpin,
    mut stderr: impl AsyncRead + Unpin,
    tail: &mut Tail,
) -> io::Result<()> {
    let (mut out, mut err) = ([0; 8192], [0; 8192]);
    let (mut stdout_open, mut stderr_open) = (true, true);
    while stdout_open || stderr_open {
        tokio::select! {
            size = stdout.read(&mut out), if stdout_open => {
                let size = size?;
                stdout_open = size != 0;
                tail.append(&out[..size]);
            }
            size = stderr.read(&mut err), if stderr_open => {
                let size = size?;
                stderr_open = size != 0;
                tail.append(&err[..size]);
            }
        }
    }
    Ok(())
}

async fn terminate_tree(child: &mut Child, pid: Option<u32>, _env: &Environment) {
    #[cfg(unix)]
    if let Some(pid) = pid.and_then(|pid| i32::try_from(pid).ok()) {
        unsafe extern "C" {
            fn kill(pid: std::ffi::c_int, signal: std::ffi::c_int) -> std::ffi::c_int;
        }
        // SAFETY: Negative PID targets the process group created at spawn. SIGKILL is 9.
        unsafe { kill(-pid, 9) };
    }
    #[cfg(windows)]
    if let Some(pid) = pid {
        let root = Path::new(
            _env.os("SystemRoot")
                .unwrap_or_else(|| r"C:\Windows".as_ref()),
        );
        let mut taskkill = Command::new(root.join("System32").join("taskkill.exe"));
        taskkill
            .args(["/pid", &pid.to_string(), "/t", "/f"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x0800_0000)
            .kill_on_drop(true);
        let _ = tokio::time::timeout(Duration::from_secs(2), taskkill.status()).await;
    }
    #[cfg(not(any(unix, windows)))]
    let _ = pid;
    let _ = child.kill().await;
}

#[cfg(unix)]
struct Interrupt {
    int: tokio::signal::unix::Signal,
    term: tokio::signal::unix::Signal,
}

#[cfg(unix)]
impl Interrupt {
    fn new() -> io::Result<Self> {
        use tokio::signal::unix::{SignalKind, signal};
        Ok(Self {
            int: signal(SignalKind::interrupt())?,
            term: signal(SignalKind::terminate())?,
        })
    }

    async fn recv(&mut self) {
        tokio::select! {
            _ = self.int.recv() => {},
            _ = self.term.recv() => {},
        }
    }
}

#[cfg(windows)]
struct Interrupt {
    int: tokio::signal::windows::CtrlC,
    ctrl_break: tokio::signal::windows::CtrlBreak,
}

#[cfg(windows)]
impl Interrupt {
    fn new() -> io::Result<Self> {
        use tokio::signal::windows::{ctrl_break, ctrl_c};
        Ok(Self {
            int: ctrl_c()?,
            ctrl_break: ctrl_break()?,
        })
    }

    async fn recv(&mut self) {
        tokio::select! {
            _ = self.int.recv() => {},
            _ = self.ctrl_break.recv() => {},
        }
    }
}

#[cfg(not(any(unix, windows)))]
struct Interrupt;

#[cfg(not(any(unix, windows)))]
impl Interrupt {
    fn new() -> io::Result<Self> {
        Ok(Self)
    }

    async fn recv(&mut self) {
        std::future::pending::<()>().await;
    }
}
