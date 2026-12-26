use std::collections::{BTreeMap, VecDeque};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::snapshot::{HostKind, HostRecord};
use elo_protocol::traits::{
    CommandOutput, CommandRequest, CredentialStoreApi, HostStoreApi, RemoteCommandRunnerApi,
    RemoteEntry, RemoteReadResult, StdoutSink,
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use tokio::process::Command;

use crate::host_store::{HostStore, LOCAL_HOST_ID, local_host, validate_host};
use crate::io_error;
use crate::process;

mod askpass;
mod files;
mod uplink;
#[cfg(unix)]
pub use uplink::UplinkRouteClient;
pub use uplink::{UplinkLease, UplinkRouteResolver};

const DEFAULT_TIMEOUT_MS: u64 = 20_000;
const ASKPASS_SECRET_ENV: &str = "MOSHI_HUB_ASKPASS_SECRET";
const ASKPASS_ENDPOINT_ENV: &str = "MOSHI_EPHEMERAL_ASKPASS_SOCK";

enum HostLookup {
    Plain(Arc<dyn HostStoreApi>),
    WithCredentials(Arc<HostStore>, Arc<dyn CredentialStoreApi>),
}

/// Dispatches host operations to the local machine or the system OpenSSH client.
pub struct RemoteCommandRunner {
    hosts: HostLookup,
    ssh: PathBuf,
    askpass_helper: Option<PathBuf>,
    route_resolver: Option<Arc<dyn UplinkRouteResolver>>,
    dials: uplink::DialLimiter,
    #[cfg(unix)]
    control: Mutex<Option<tempfile::TempDir>>,
}

impl RemoteCommandRunner {
    pub fn new(hosts: Arc<dyn HostStoreApi>) -> Self {
        Self::from_lookup(HostLookup::Plain(hosts))
    }

    /// Use this constructor when existing ELO records may reference a saved password
    /// or key passphrase. Secrets are resolved at command time.
    pub fn with_credentials(
        hosts: Arc<HostStore>,
        credentials: Arc<dyn CredentialStoreApi>,
    ) -> Self {
        Self::from_lookup(HostLookup::WithCredentials(hosts, credentials))
    }

    fn from_lookup(hosts: HostLookup) -> Self {
        Self {
            hosts,
            ssh: PathBuf::from(if cfg!(windows) {
                "ssh.exe"
            } else {
                "/usr/bin/ssh"
            }),
            askpass_helper: None,
            route_resolver: None,
            dials: Default::default(),
            #[cfg(unix)]
            control: Mutex::new(None),
        }
    }

    pub fn with_ssh_executable(mut self, executable: impl Into<PathBuf>) -> Self {
        self.ssh = executable.into();
        self
    }

    /// Set the bundled moshi-daemon or a dedicated MOSHI_EPHEMERAL_ASKPASS_SOCK
    /// reader. Windows requires a native helper that
    /// reads a little-endian u32 length and the secret bytes, then acknowledges with one byte.
    pub fn with_askpass_helper(mut self, executable: impl Into<PathBuf>) -> Self {
        self.askpass_helper = Some(executable.into());
        self
    }

    pub fn with_uplink_route_resolver(mut self, resolver: Arc<dyn UplinkRouteResolver>) -> Self {
        self.route_resolver = Some(resolver);
        self
    }

    async fn route(&self, host: &HostRecord) -> CoreResult<Option<UplinkLease>> {
        let Some(resolver) = &self.route_resolver else {
            return Ok(None);
        };
        let lease = resolver.resolve_uplink_lease(host).await?;
        if let Some(lease) = &lease {
            lease.validate(host)?;
        }
        Ok(lease)
    }

    async fn resolve(&self, id: &str) -> CoreResult<(HostRecord, Option<String>)> {
        let connection = if id == LOCAL_HOST_ID {
            Some((local_host(), None))
        } else {
            match &self.hosts {
                HostLookup::Plain(hosts) => hosts.get_host(id).await?.map(|host| (host, None)),
                HostLookup::WithCredentials(hosts, _) => hosts.connection(id).await?,
            }
        };
        let (host, reference) =
            connection.ok_or_else(|| CoreError::not_found(format!("Unknown host: {id}")))?;
        validate_host(&host)?;
        Ok((host, reference))
    }

    async fn run_ssh(
        &self,
        host: &HostRecord,
        reference: Option<&str>,
        req: CommandRequest,
        sink: Option<StdoutSink<'_>>,
    ) -> CoreResult<CommandOutput> {
        let remote_command = serialize_remote_command(&req)?;
        let lease = self.route(host).await?;
        let secret = if let (Some(reference), HostLookup::WithCredentials(_, credentials)) =
            (reference, &self.hosts)
        {
            let secret = credentials
                .get_secret(reference)
                .await?
                .filter(|secret| !secret.is_empty() && !secret.contains('\0'))
                .ok_or_else(|| {
                    CoreError::new(
                        ErrorCode::Unauthorized,
                        "Saved SSH credential is missing or invalid",
                    )
                })?;
            Some(secret)
        } else {
            None
        };

        #[cfg(windows)]
        if secret.is_some() && self.askpass_helper.is_none() {
            return Err(CoreError::new(
                ErrorCode::Unavailable,
                "An SSH askpass executable is required on this platform",
            ));
        }
        let deadline = lease.as_ref().map(|lease| {
            tokio::time::Instant::now() + Duration::from_millis(lease.connect_deadline_ms)
        });
        let askpass = secret
            .map(|secret| askpass::Askpass::start(secret, self.askpass_helper.as_deref()))
            .transpose()
            .map_err(|error| io_error("Unable to prepare private SSH askpass", error))?;
        #[cfg(unix)]
        let control = Some(self.control_path(host, reference)?);
        #[cfg(not(unix))]
        let control: Option<PathBuf> = None;
        let ssh = |remote| {
            let mut command = Command::new(&self.ssh);
            for (name, _) in std::env::vars_os() {
                if name.eq_ignore_ascii_case(ASKPASS_SECRET_ENV)
                    || name.eq_ignore_ascii_case(ASKPASS_ENDPOINT_ENV)
                {
                    command.env_remove(name);
                }
            }
            if let Some(askpass) = &askpass {
                command
                    .env("DISPLAY", "moshi-hub:0")
                    .env("SSH_ASKPASS", &askpass.helper)
                    .env("SSH_ASKPASS_REQUIRE", "force")
                    .env(ASKPASS_ENDPOINT_ENV, &askpass.endpoint);
            }
            configure_ssh(
                &mut command,
                host,
                askpass.is_some(),
                control.as_deref(),
                lease.as_ref(),
                remote,
            );
            command
        };

        let mut command_timeout = duration(req.timeout_ms);
        let mut _independent_dial = None;
        if let (Some(lease), Some(deadline)) = (&lease, deadline) {
            let remaining = || {
                deadline
                    .checked_duration_since(tokio::time::Instant::now())
                    .ok_or_else(|| CoreError::new(ErrorCode::Timeout, "Uplink setup timed out"))
            };
            if lease.control_path == "none" {
                // A non-multiplexed connection has no separate setup process.
                _independent_dial = Some(self.dials.acquire(&host.id, false, deadline).await?);
                let budget = remaining()?;
                command_timeout = command_timeout.map(|timeout| timeout.saturating_add(budget));
            } else if !lease.master_exists() {
                let _dial = self.dials.acquire(&host.id, true, deadline).await?;
                // Another waiter may already have started the persistent master.
                // -fN authenticates without submitting a remote command. Only
                // after setup does a short probe (e.g. --version) start its timer.
                if !lease.master_exists() {
                    let output = process::run(&mut ssh(None), None, Some(remaining()?)).await?;
                    if output.timed_out || output.exit_code != Some(0) {
                        return Ok(output);
                    }
                }
            }
        }
        let mut command = ssh(Some(remote_command));
        process::run_with_child_guard(
            &mut command,
            req.stdin.as_deref(),
            command_timeout,
            askpass,
            sink,
        )
        .await
    }

    /// Explicit teardown only after the direct master itself failed or drained.
    /// Never resolve a new route or send -O exit to a replacement host.
    #[cfg(unix)]
    pub async fn close_direct_master(&self, host: &HostRecord) -> CoreResult<()> {
        let (current, reference) = self.resolve(&host.id).await?;
        if current.kind != HostKind::Ssh
            || current.hostname != host.hostname
            || current.username != host.username
            || current.port != host.port
            || current.identity_file != host.identity_file
            || current.ssh_config_alias != host.ssh_config_alias
        {
            return Err(CoreError::new(ErrorCode::Conflict, "SSH target changed"));
        }
        let mut command = self.direct_master_exit(host, reference.as_deref())?;
        let result = process::run(&mut command, None, Some(Duration::from_secs(5))).await?;
        if result.timed_out {
            return Err(CoreError::new(
                ErrorCode::Timeout,
                "SSH master exit timed out",
            ));
        }
        if result.exit_code != Some(0) {
            return Err(CoreError::new(ErrorCode::IoError, "SSH master exit failed"));
        }
        Ok(())
    }

    #[cfg(unix)]
    fn direct_master_exit(
        &self,
        host: &HostRecord,
        reference: Option<&str>,
    ) -> CoreResult<Command> {
        let mut command = Command::new(&self.ssh);
        command
            .arg("-S")
            .arg(self.control_path(host, reference)?)
            .args(["-O", "exit"])
            .args(ssh_target(host));
        Ok(command)
    }

    #[cfg(unix)]
    fn control_path(&self, host: &HostRecord, reference: Option<&str>) -> CoreResult<PathBuf> {
        use std::hash::{DefaultHasher, Hash, Hasher};
        use std::os::unix::fs::PermissionsExt;

        let mut control = self
            .control
            .lock()
            .map_err(|_| CoreError::internal("SSH control directory lock is poisoned"))?;
        if control.is_none() {
            // A short path fits the Unix socket path limit, including OpenSSH's temporary suffix.
            let directory = tempfile::Builder::new()
                .prefix("elo-ssh-")
                .permissions(std::fs::Permissions::from_mode(0o700))
                .tempdir_in("/tmp")
                .map_err(|error| io_error("Unable to create SSH control directory", error))?;
            *control = Some(directory);
        }
        let mut identity = DefaultHasher::new();
        (
            &host.hostname,
            &host.identity_file,
            &host.ssh_config_alias,
            reference,
        )
            .hash(&mut identity);
        Ok(control
            .as_ref()
            .expect("SSH control directory initialized")
            .path()
            .join(format!("{:016x}-%C", identity.finish())))
    }

    async fn remote_file_call(
        &self,
        host: &HostRecord,
        reference: Option<&str>,
        args: Vec<String>,
        timeout_ms: u64,
    ) -> CoreResult<Vec<u8>> {
        let req = CommandRequest {
            host_id: host.id.clone(),
            executable: "python3".into(),
            args: std::iter::once("-c".into())
                .chain(std::iter::once(
                    include_str!("runner/remote_files.py").into(),
                ))
                .chain(args)
                .collect(),
            cwd: None,
            env: BTreeMap::new(),
            stdin: None,
            timeout_ms: Some(timeout_ms),
        };
        let output = self.run_ssh(host, reference, req, None).await?;
        if output.timed_out {
            return Err(CoreError::retryable(
                ErrorCode::Timeout,
                "Remote file operation timed out",
            ));
        }
        if output.exit_code != Some(0) {
            return Err(CoreError::new(
                ErrorCode::IoError,
                "Remote file operation failed (the SSH host needs Python 3)",
            ));
        }
        Ok(output.stdout)
    }
}

fn duration(timeout_ms: Option<u64>) -> Option<Duration> {
    let timeout_ms = timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS);
    // As in the TypeScript runner, an explicit zero disables the deadline.
    (timeout_ms != 0).then(|| Duration::from_millis(timeout_ms))
}

impl RemoteCommandRunner {
    async fn execute(
        &self,
        req: CommandRequest,
        sink: Option<StdoutSink<'_>>,
    ) -> CoreResult<CommandOutput> {
        validate_request(&req)?;
        let (host, reference) = self.resolve(&req.host_id).await?;
        if host.kind == HostKind::Ssh {
            return self.run_ssh(&host, reference.as_deref(), req, sink).await;
        }
        let mut command = Command::new(req.executable);
        command.args(req.args).envs(req.env);
        if let Some(cwd) = req.cwd {
            command.current_dir(cwd);
        }
        process::run_with_child_guard(
            &mut command,
            req.stdin.as_deref(),
            duration(req.timeout_ms),
            (),
            sink,
        )
        .await
    }
}
#[async_trait]
impl RemoteCommandRunnerApi for RemoteCommandRunner {
    async fn exec_command(&self, req: CommandRequest) -> CoreResult<CommandOutput> {
        self.execute(req, None).await
    }

    async fn exec_command_stream(
        &self,
        req: CommandRequest,
        sink: StdoutSink<'_>,
    ) -> CoreResult<CommandOutput> {
        self.execute(req, Some(sink)).await
    }

    async fn list_directory(
        &self,
        host_id: &str,
        path: &str,
        recursive: bool,
        since_mtime_ms: Option<i64>,
        limit: Option<usize>,
    ) -> CoreResult<(Vec<RemoteEntry>, bool)> {
        files::validate_path(path)?;
        let limit = limit.unwrap_or(5_000);
        let (host, reference) = self.resolve(host_id).await?;
        if host.kind == HostKind::Local {
            return files::list_local(path, recursive, since_mtime_ms, limit).await;
        }
        let args = vec![
            "list".into(),
            path.into(),
            u8::from(recursive).to_string(),
            since_mtime_ms
                .map(|value| value.to_string())
                .unwrap_or_default(),
            limit.to_string(),
        ];
        let bytes = self
            .remote_file_call(&host, reference.as_deref(), args, 60_000)
            .await?;
        #[derive(Deserialize)]
        struct Listing {
            entries: Vec<RemoteEntry>,
            truncated: bool,
        }
        let listing: Listing = decode_json(&bytes)?;
        Ok((listing.entries, listing.truncated))
    }

    async fn read_file_chunk(
        &self,
        host_id: &str,
        path: &str,
        offset: u64,
        max_bytes: usize,
    ) -> CoreResult<RemoteReadResult> {
        files::validate_path(path)?;
        // At least one whole scalar can fit, matching the TypeScript chunk reader.
        let max_bytes = max_bytes.clamp(4, 8 * 1024 * 1024);
        let (host, reference) = self.resolve(host_id).await?;
        if host.kind == HostKind::Local {
            return files::read_local(path, offset, max_bytes).await;
        }
        let args = vec![
            "read".into(),
            path.into(),
            offset.to_string(),
            max_bytes.to_string(),
        ];
        let bytes = self
            .remote_file_call(&host, reference.as_deref(), args, 120_000)
            .await?;
        let header_end = bytes
            .iter()
            .position(|byte| *byte == b'\n')
            .ok_or_else(|| {
                CoreError::new(ErrorCode::ProtocolError, "Missing remote file metadata")
            })?;
        let (header, data) = (&bytes[..header_end], &bytes[header_end + 1..]);
        let metadata: files::FileMetadata = decode_json(header)?;
        if data.len() > max_bytes || data.len() as u64 > metadata.size.saturating_sub(offset) {
            return Err(CoreError::new(
                ErrorCode::ProtocolError,
                "Invalid remote file chunk length",
            ));
        }
        Ok(files::decode_chunk(data, metadata, offset))
    }
}

fn decode_json<T: DeserializeOwned>(bytes: &[u8]) -> CoreResult<T> {
    serde_json::from_slice(bytes).map_err(|error| {
        CoreError::new(
            ErrorCode::ProtocolError,
            format!("Invalid remote file response: {error}"),
        )
    })
}

fn validate_request(req: &CommandRequest) -> CoreResult<()> {
    if req.executable.is_empty()
        || req.executable.starts_with('-')
        || req.executable.contains('\0')
        || req.args.iter().any(|arg| arg.contains('\0'))
        || req
            .cwd
            .as_ref()
            .is_some_and(|path| path.is_empty() || path.contains('\0'))
    {
        return Err(CoreError::invalid_argument(
            "Invalid command, arguments, or working directory",
        ));
    }
    if req
        .env
        .iter()
        .any(|(key, value)| key.is_empty() || key.contains(['=', '\0']) || value.contains('\0'))
    {
        return Err(CoreError::invalid_argument("Invalid command environment"));
    }
    Ok(())
}

/// Encode each argv element as a POSIX shell word. OpenSSH sends a shell
/// command string, so even empty arguments and apostrophes must be preserved.
pub fn serialize_remote_argv(argv: &[String]) -> String {
    argv.iter()
        .map(|arg| quote_posix(arg))
        .collect::<Vec<_>>()
        .join(" ")
}

fn quote_posix(word: &str) -> String {
    format!("'{}'", word.replace('\'', "'\"'\"'"))
}

fn serialize_remote_command(req: &CommandRequest) -> CoreResult<String> {
    let mut remote = String::new();
    if let Some(cwd) = &req.cwd {
        let path = if cwd.starts_with('/') {
            cwd.clone()
        } else {
            format!("./{cwd}")
        };
        remote.push_str(&format!("cd {} && ", quote_posix(&path)));
    }
    if !req.env.is_empty() {
        remote.push_str("export");
        for (key, value) in &req.env {
            let mut bytes = key.bytes();
            if !bytes
                .next()
                .is_some_and(|byte| byte.is_ascii_alphabetic() || byte == b'_')
                || !bytes.all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
            {
                return Err(CoreError::invalid_argument(
                    "Invalid remote environment name",
                ));
            }
            remote.push_str(&format!(" {key}={}", quote_posix(value)));
        }
        remote.push_str(" && ");
    }
    let mut argv = Vec::with_capacity(1 + req.args.len());
    argv.push(req.executable.clone());
    argv.extend_from_slice(&req.args);
    remote.push_str(&serialize_remote_argv(&argv));
    Ok(remote)
}

fn configure_ssh(
    command: &mut Command,
    host: &HostRecord,
    askpass: bool,
    mut control: Option<&Path>,
    lease: Option<&UplinkLease>,
    remote: Option<String>,
) {
    if let Some(lease) = lease {
        // OpenSSH uses the first occurrence of each option.
        command
            .args(&lease.ssh_prefix_args)
            .envs(&lease.ssh_env_overrides);
        if lease.control_path == "none" {
            control = None;
        }
    }
    command.args(ssh_arguments(host, askpass, control, remote));
}

fn ssh_arguments(
    host: &HostRecord,
    askpass: bool,
    control: Option<&Path>,
    remote: Option<String>,
) -> Vec<OsString> {
    let mut args: Vec<OsString> = [
        "-T",
        "-o",
        if askpass {
            "BatchMode=no"
        } else {
            "BatchMode=yes"
        },
        "-o",
        "ConnectTimeout=10",
        "-o",
        "ConnectionAttempts=1",
        "-o",
        "StrictHostKeyChecking=accept-new",
        "-o",
        "NumberOfPasswordPrompts=1",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=4",
    ]
    .into_iter()
    .map(Into::into)
    .collect();
    if let Some(control) = control {
        args.extend(
            ["-o", "ControlMaster=auto", "-o", "ControlPersist=300", "-o"].map(OsString::from),
        );
        let mut option = OsString::from("ControlPath=");
        option.push(control);
        args.push(option);
    }
    if remote.is_none() {
        args.push("-fN".into());
    }
    args.extend(ssh_target(host));
    args.extend(remote.map(OsString::from));
    args
}

fn ssh_target(host: &HostRecord) -> Vec<OsString> {
    let mut args = Vec::new();
    if let Some(port) = host.port {
        args.extend([OsString::from("-p"), port.to_string().into()]);
    }
    if let Some(identity) = &host.identity_file {
        args.extend([OsString::from("-i"), identity.into()]);
    }
    let address = host
        .ssh_config_alias
        .as_ref()
        .or(host.hostname.as_ref())
        .expect("validated SSH host");
    let destination = host
        .username
        .as_ref()
        .map_or_else(|| address.clone(), |user| format!("{user}@{address}"));
    args.extend([OsString::from("--"), destination.into()]);
    args
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandInvocation {
    pub host_id: String,
    pub executable: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "method",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum RunnerCall {
    Exec(CommandInvocation),
    ListDirectory {
        host_id: String,
        path: String,
        recursive: bool,
        since_mtime_ms: Option<i64>,
        limit: Option<usize>,
    },
    ReadFileChunk {
        host_id: String,
        path: String,
        offset: u64,
        max_bytes: usize,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "camelCase")]
pub enum RunnerResponse {
    Command(CommandOutput),
    Directory(Vec<RemoteEntry>, bool),
    Chunk(RemoteReadResult),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReplayStep {
    pub call: RunnerCall,
    pub result: CoreResult<RunnerResponse>,
}

#[derive(Default)]
struct Recording {
    calls: Vec<RunnerCall>,
    replay: Option<VecDeque<ReplayStep>>,
}

/// Side-effect-free recorder with optional strict, ordered replay fixtures.
/// A mismatch is recorded for comparison and leaves the expected step available.
#[derive(Default)]
pub struct RecordingCommandRunner {
    state: Mutex<Recording>,
}

impl RecordingCommandRunner {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn replay(steps: impl IntoIterator<Item = ReplayStep>) -> Self {
        Self {
            state: Mutex::new(Recording {
                calls: Vec::new(),
                replay: Some(steps.into_iter().collect()),
            }),
        }
    }

    pub fn calls(&self) -> Vec<RunnerCall> {
        self.state
            .lock()
            .expect("runner recording initialized")
            .calls
            .clone()
    }

    pub fn invocations(&self) -> Vec<CommandInvocation> {
        self.calls()
            .into_iter()
            .filter_map(|call| match call {
                RunnerCall::Exec(invocation) => Some(invocation),
                _ => None,
            })
            .collect()
    }

    pub fn remaining(&self) -> usize {
        self.state
            .lock()
            .expect("runner recording initialized")
            .replay
            .as_ref()
            .map_or(0, VecDeque::len)
    }

    fn record(&self, call: RunnerCall, default: RunnerResponse) -> CoreResult<RunnerResponse> {
        let mut state = self.state.lock().expect("runner recording initialized");
        state.calls.push(call.clone());
        let Some(steps) = &mut state.replay else {
            return Ok(default);
        };
        if steps.front().is_none_or(|step| step.call != call) {
            return Err(CoreError::new(
                ErrorCode::Conflict,
                "Runner call does not match the next replay step",
            ));
        }
        steps.pop_front().expect("matched replay step").result
    }
}

fn replay_kind_error() -> CoreError {
    CoreError::new(
        ErrorCode::ProtocolError,
        "Unexpected response type in runner replay fixture",
    )
}

#[async_trait]
impl RemoteCommandRunnerApi for RecordingCommandRunner {
    async fn exec_command(&self, req: CommandRequest) -> CoreResult<CommandOutput> {
        let invocation = CommandInvocation {
            host_id: req.host_id,
            executable: req.executable,
            args: req.args,
            cwd: req.cwd,
        };
        let default = CommandOutput {
            exit_code: Some(0),
            stdout: Vec::new(),
            stderr: Vec::new(),
            timed_out: false,
        };
        match self.record(
            RunnerCall::Exec(invocation),
            RunnerResponse::Command(default),
        )? {
            RunnerResponse::Command(output) => Ok(output),
            _ => Err(replay_kind_error()),
        }
    }

    async fn list_directory(
        &self,
        host_id: &str,
        path: &str,
        recursive: bool,
        since_mtime_ms: Option<i64>,
        limit: Option<usize>,
    ) -> CoreResult<(Vec<RemoteEntry>, bool)> {
        let call = RunnerCall::ListDirectory {
            host_id: host_id.into(),
            path: path.into(),
            recursive,
            since_mtime_ms,
            limit,
        };
        match self.record(call, RunnerResponse::Directory(Vec::new(), false))? {
            RunnerResponse::Directory(entries, truncated) => Ok((entries, truncated)),
            _ => Err(replay_kind_error()),
        }
    }

    async fn read_file_chunk(
        &self,
        host_id: &str,
        path: &str,
        offset: u64,
        max_bytes: usize,
    ) -> CoreResult<RemoteReadResult> {
        let call = RunnerCall::ReadFileChunk {
            host_id: host_id.into(),
            path: path.into(),
            offset,
            max_bytes,
        };
        let default = RemoteReadResult {
            data: String::new(),
            bytes_read: 0,
            size: 0,
            mtime_ms: 0,
            inode: None,
            eof: true,
        };
        match self.record(call, RunnerResponse::Chunk(default))? {
            RunnerResponse::Chunk(result) => Ok(result),
            _ => Err(replay_kind_error()),
        }
    }
}
