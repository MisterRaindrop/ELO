use crate::{conflict, discussion_runner::Cancellation};
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    process::Stdio,
    sync::{Mutex, MutexGuard},
    time::Duration,
};
use tokio::{
    io::AsyncWriteExt,
    process::{Child, ChildStdin, Command},
    sync::watch,
    time::Instant,
};
use url::Url;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeId {
    Livekit,
    LocalVoice,
    QwenMlx,
}

const RUNTIMES: [RuntimeId; 3] = [
    RuntimeId::Livekit,
    RuntimeId::LocalVoice,
    RuntimeId::QwenMlx,
];

#[derive(Clone)]
pub struct RuntimeSpec {
    pub executable: PathBuf,
    pub args: Vec<String>,
    pub current_dir: Option<PathBuf>,
    pub env: BTreeMap<String, String>,
    pub health_url: Option<Url>,
    pub shutdown_url: Option<Url>,
    pub shutdown_stdin: Option<Vec<u8>>,
    pub startup_timeout: Duration,
    pub stop_timeout: Duration,
}

impl RuntimeSpec {
    pub fn new(executable: impl Into<PathBuf>) -> Self {
        Self {
            executable: executable.into(),
            args: Vec::new(),
            current_dir: None,
            env: BTreeMap::new(),
            health_url: None,
            shutdown_url: None,
            shutdown_stdin: None,
            startup_timeout: Duration::from_secs(30),
            stop_timeout: Duration::from_secs(3),
        }
    }

    fn validate(&self) -> CoreResult<()> {
        if !self.executable.is_absolute()
            || self.startup_timeout.is_zero()
            || self.stop_timeout.is_zero()
            || self.startup_timeout > Duration::from_secs(600)
            || self.stop_timeout > Duration::from_secs(30)
            || self
                .shutdown_stdin
                .as_ref()
                .is_some_and(|input| input.len() > 4_096)
        {
            return Err(CoreError::invalid_argument(
                "Invalid voice sidecar process configuration",
            ));
        }
        for url in self.health_url.iter().chain(self.shutdown_url.iter()) {
            if !matches!(url.scheme(), "http" | "https")
                || !url.username().is_empty()
                || url.password().is_some()
                || url.fragment().is_some()
                || !loopback(url)
            {
                return Err(CoreError::invalid_argument(
                    "Voice sidecar probes require a loopback HTTP endpoint",
                ));
            }
        }
        Ok(())
    }
}

pub(crate) fn loopback(url: &Url) -> bool {
    match url.host() {
        Some(url::Host::Domain(name)) => name == "localhost",
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimePhase {
    Stopped,
    NeedsDownload,
    Starting,
    Running,
    Stopping,
    Crashed,
    Failed,
}

impl RuntimePhase {
    fn active(self) -> bool {
        matches!(self, Self::Starting | Self::Running | Self::Stopping)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStatus {
    pub runtime: RuntimeId,
    pub state: RuntimePhase,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<&'static str>,
}

impl RuntimeStatus {
    fn new(runtime: RuntimeId, state: RuntimePhase) -> Self {
        Self {
            runtime,
            state,
            pid: None,
            exit_code: None,
            error: None,
        }
    }
}

struct Slot {
    spec: RuntimeSpec,
    status: watch::Sender<RuntimeStatus>,
    stop: Cancellation,
}

#[derive(Default)]
struct Runtimes {
    slots: BTreeMap<RuntimeId, Slot>,
    closed: bool,
}

#[derive(Clone)]
struct HttpControl {
    client: reqwest::Client,
    #[cfg(test)]
    readiness_marker: Option<PathBuf>,
}

impl HttpControl {
    async fn healthy(&self, url: &Url) -> bool {
        #[cfg(test)]
        if let Some(path) = &self.readiness_marker {
            return tokio::fs::read_to_string(path)
                .await
                .is_ok_and(|value| value == "ready");
        }
        self.client
            .get(url.clone())
            .send()
            .await
            .is_ok_and(|response| response.status().is_success())
    }
}

pub struct SidecarSupervisor {
    control: HttpControl,
    runtimes: Mutex<Runtimes>,
}

impl SidecarSupervisor {
    pub fn new() -> CoreResult<Self> {
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_millis(800))
            .build()
            .map_err(|_| CoreError::internal("Cannot create sidecar health client"))?;
        Ok(Self {
            control: HttpControl {
                client,
                #[cfg(test)]
                readiness_marker: None,
            },
            runtimes: Mutex::new(Runtimes::default()),
        })
    }

    /// The host supplies the installed executable configuration. RPC callers select a runtime ID.
    pub fn configure(&self, runtime: RuntimeId, spec: RuntimeSpec) -> CoreResult<()> {
        spec.validate()?;
        let mut runtimes = self.runtimes();
        if runtimes.closed {
            return Err(CoreError::new(
                ErrorCode::Unavailable,
                "Voice supervisor is closed",
            ));
        }
        if runtimes
            .slots
            .get(&runtime)
            .is_some_and(|slot| slot.status.borrow().state.active())
        {
            return Err(conflict("Voice sidecar is active"));
        }
        let phase = if spec.executable.is_file() {
            RuntimePhase::Stopped
        } else {
            RuntimePhase::NeedsDownload
        };
        runtimes.slots.insert(
            runtime,
            Slot {
                spec,
                status: watch::channel(RuntimeStatus::new(runtime, phase)).0,
                stop: Cancellation::default(),
            },
        );
        Ok(())
    }

    pub fn status(&self, runtime: RuntimeId) -> RuntimeStatus {
        self.runtimes().slots.get(&runtime).map_or_else(
            || RuntimeStatus::new(runtime, RuntimePhase::NeedsDownload),
            |slot| slot.status.borrow().clone(),
        )
    }

    pub fn statuses(&self) -> Vec<RuntimeStatus> {
        RUNTIMES.into_iter().map(|id| self.status(id)).collect()
    }

    pub async fn start(&self, runtime: RuntimeId) -> CoreResult<RuntimeStatus> {
        let mut status = {
            let mut runtimes = self.runtimes();
            if runtimes.closed {
                return Err(CoreError::new(
                    ErrorCode::Unavailable,
                    "Voice supervisor is closed",
                ));
            }
            let Some(slot) = runtimes.slots.get_mut(&runtime) else {
                return Ok(RuntimeStatus::new(runtime, RuntimePhase::NeedsDownload));
            };
            if !slot.status.borrow().state.active() {
                slot.stop = Cancellation::default();
                slot.status = watch::channel(RuntimeStatus::new(runtime, RuntimePhase::Starting)).0;
                tokio::spawn(maintain(
                    runtime,
                    slot.spec.clone(),
                    self.control.clone(),
                    slot.status.clone(),
                    slot.stop.clone(),
                ));
            }
            slot.status.subscribe()
        };
        let ready = status
            .wait_for(|status| {
                !matches!(
                    status.state,
                    RuntimePhase::Starting | RuntimePhase::Stopping
                )
            })
            .await
            .map_err(|_| CoreError::internal("Voice supervisor lost runtime status"))?
            .clone();
        Ok(ready)
    }

    pub async fn stop(&self, runtime: RuntimeId) -> CoreResult<RuntimeStatus> {
        let status = {
            let runtimes = self.runtimes();
            runtimes.slots.get(&runtime).map(|slot| {
                slot.stop.cancel();
                slot.status.subscribe()
            })
        };
        match status {
            Some(status) => wait_stopped(status).await,
            None => Ok(RuntimeStatus::new(runtime, RuntimePhase::NeedsDownload)),
        }
    }

    pub async fn shutdown(&self) -> CoreResult<()> {
        let statuses = {
            let mut runtimes = self.runtimes();
            runtimes.closed = true;
            runtimes
                .slots
                .values()
                .map(|slot| {
                    slot.stop.cancel();
                    slot.status.subscribe()
                })
                .collect::<Vec<_>>()
        };
        for status in statuses {
            wait_stopped(status).await?;
        }
        Ok(())
    }

    fn runtimes(&self) -> MutexGuard<'_, Runtimes> {
        self.runtimes
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

impl Drop for SidecarSupervisor {
    fn drop(&mut self) {
        for slot in self.runtimes().slots.values() {
            slot.stop.cancel();
        }
    }
}

async fn wait_stopped(mut status: watch::Receiver<RuntimeStatus>) -> CoreResult<RuntimeStatus> {
    let final_status = status
        .wait_for(|status| !status.state.active())
        .await
        .map_err(|_| CoreError::internal("Voice supervisor lost runtime status"))?
        .clone();
    Ok(final_status)
}

async fn maintain(
    id: RuntimeId,
    spec: RuntimeSpec,
    control: HttpControl,
    status: watch::Sender<RuntimeStatus>,
    stop: Cancellation,
) {
    let mut command = Command::new(&spec.executable);
    command
        .args(&spec.args)
        .envs(&spec.env)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .stdin(if spec.shutdown_stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .kill_on_drop(true);
    if let Some(directory) = &spec.current_dir {
        command.current_dir(directory);
    }
    if stop.is_cancelled() {
        status.send_replace(RuntimeStatus::new(id, RuntimePhase::Stopped));
        return;
    }
    if !spec.executable.is_file() {
        status.send_replace(RuntimeStatus::new(id, RuntimePhase::NeedsDownload));
        return;
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            tracing::debug!(?error, ?id, "voice sidecar spawn failed");
            let mut result = RuntimeStatus::new(id, RuntimePhase::Failed);
            result.error = Some("Could not start voice sidecar");
            status.send_replace(result);
            return;
        }
    };
    let pid = child.id();
    // Child::wait closes the attached stdin before waiting. Keep the graceful
    // shutdown pipe separately while monitoring the process.
    let stdin = child.stdin.take();
    status.send_replace(RuntimeStatus {
        pid,
        ..RuntimeStatus::new(id, RuntimePhase::Starting)
    });
    let mut terminal = tokio::select! {
        biased;
        () = stop.cancelled() => RuntimeStatus::new(id, RuntimePhase::Stopped),
        result = child.wait() => exited(id, result),
        ready = await_ready(&spec, &control) => {
            if ready {
                status.send_replace(RuntimeStatus { pid, ..RuntimeStatus::new(id, RuntimePhase::Running) });
                tokio::select! {
                    biased;
                    () = stop.cancelled() => RuntimeStatus::new(id, RuntimePhase::Stopped),
                    result = child.wait() => exited(id, result),
                }
            } else {
                RuntimeStatus { error: Some("Voice sidecar readiness timed out"), ..RuntimeStatus::new(id, RuntimePhase::Failed) }
            }
        }
    };
    if child.id().is_some() {
        status.send_replace(RuntimeStatus {
            pid,
            ..RuntimeStatus::new(id, RuntimePhase::Stopping)
        });
        match terminate(&mut child, stdin, &spec, &control.client).await {
            Ok(exit) => terminal.exit_code = exit.code(),
            Err(error) => {
                tracing::debug!(?error, ?id, "voice sidecar termination failed");
                terminal = RuntimeStatus {
                    error: Some("Could not terminate voice sidecar"),
                    ..RuntimeStatus::new(id, RuntimePhase::Failed)
                };
            }
        }
    }
    status.send_replace(terminal);
}

fn exited(id: RuntimeId, result: std::io::Result<std::process::ExitStatus>) -> RuntimeStatus {
    match result {
        Ok(status) => RuntimeStatus {
            exit_code: status.code(),
            ..RuntimeStatus::new(id, RuntimePhase::Crashed)
        },
        Err(_) => RuntimeStatus {
            error: Some("Could not observe voice sidecar"),
            ..RuntimeStatus::new(id, RuntimePhase::Failed)
        },
    }
}

async fn await_ready(spec: &RuntimeSpec, control: &HttpControl) -> bool {
    let Some(url) = &spec.health_url else {
        return true;
    };
    tokio::time::timeout(spec.startup_timeout, async {
        loop {
            if control.healthy(url).await {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap_or(false)
}

async fn terminate(
    child: &mut Child,
    stdin: Option<ChildStdin>,
    spec: &RuntimeSpec,
    client: &reqwest::Client,
) -> std::io::Result<std::process::ExitStatus> {
    let deadline = Instant::now() + spec.stop_timeout;
    let _ = tokio::time::timeout_at(deadline, async {
        if let Some(mut stdin) = stdin {
            if let Some(input) = &spec.shutdown_stdin {
                let _ = stdin.write_all(input).await;
            }
            let _ = stdin.shutdown().await;
        }
        if let Some(url) = &spec.shutdown_url {
            let _ = client.post(url.clone()).send().await;
        }
        #[cfg(unix)]
        if spec.shutdown_stdin.is_none()
            && spec.shutdown_url.is_none()
            && let Some(pid) = child.id()
        {
            let _ = Command::new("/bin/kill")
                .args(["-TERM", &pid.to_string()])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .status()
                .await;
        }
    })
    .await;
    #[cfg(windows)]
    if spec.shutdown_stdin.is_none() && spec.shutdown_url.is_none() {
        child.start_kill()?;
    }
    match tokio::time::timeout_at(deadline, child.wait()).await {
        Ok(result) => result,
        Err(_) => {
            child.start_kill()?;
            child.wait().await
        }
    }
}

#[cfg(test)]
mod tests;
