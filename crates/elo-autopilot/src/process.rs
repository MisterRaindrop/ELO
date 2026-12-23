use std::collections::BTreeMap;
use std::process::Stdio;
use std::time::Duration;

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::traits::{CommandOutput, CommandRequest};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::watch;
use tokio::time::{Instant, timeout_at};

use crate::config::Location;
use crate::db::io_error;

const STREAM_LIMIT: usize = 120_000;

/// A cloneable cancellation signal which also wakes subscribers added after cancellation.
#[derive(Debug, Clone)]
pub struct Cancellation(watch::Sender<bool>);

impl Default for Cancellation {
    fn default() -> Self {
        Self(watch::channel(false).0)
    }
}

impl Cancellation {
    pub fn cancel(&self) {
        self.0.send_replace(true);
    }

    pub fn is_cancelled(&self) -> bool {
        *self.0.borrow()
    }

    pub async fn cancelled(&self) {
        let _ = self.0.subscribe().wait_for(|cancelled| *cancelled).await;
    }

    pub fn check(&self) -> CoreResult<()> {
        if self.is_cancelled() {
            Err(cancelled_error())
        } else {
            Ok(())
        }
    }
}

pub(crate) fn cancelled_error() -> CoreError {
    CoreError::new(ErrorCode::Cancelled, "Autopilot operation cancelled")
}

pub(crate) fn milliseconds(duration: Duration) -> u64 {
    duration.as_millis().min(u64::MAX as u128) as u64
}

pub(crate) fn request(
    location: &Location,
    cwd: &str,
    executable: &str,
    args: Vec<String>,
    timeout: Duration,
) -> CommandRequest {
    CommandRequest {
        host_id: location.host_id().into(),
        executable: executable.into(),
        args,
        cwd: Some(cwd.into()),
        env: BTreeMap::new(),
        stdin: None,
        timeout_ms: Some(milliseconds(timeout).max(1)),
    }
}

pub(crate) fn ensure_success(output: &CommandOutput, operation: &str) -> CoreResult<()> {
    if output.timed_out {
        return Err(CoreError::new(
            ErrorCode::Timeout,
            format!("{operation} timed out"),
        ));
    }
    if output.exit_code != Some(0) {
        let detail = String::from_utf8_lossy(&output.stderr);
        return Err(CoreError::new(
            ErrorCode::IoError,
            format!(
                "{operation} failed ({:?}) {}",
                output.exit_code,
                detail.trim()
            ),
        ));
    }
    Ok(())
}

pub(crate) async fn run_local(
    mut command: Command,
    start_input: Option<&[u8]>,
    timeout: Duration,
    cancellation: &Cancellation,
) -> CoreResult<CommandOutput> {
    cancellation.check()?;
    command
        .kill_on_drop(true)
        .stdin(if start_input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    command.process_group(0);

    let deadline = Instant::now() + timeout;
    let mut child = command.spawn().map_err(io_error)?;
    let mut tree = platform::ProcessTree::attach(&child)?;
    let mut stdin = child.stdin.take();
    let mut stdout = child.stdout.take().expect("piped stdout");
    let mut stderr = child.stderr.take().expect("piped stderr");
    let mut out = Vec::new();
    let mut err = Vec::new();
    let mut out_open = true;
    let mut err_open = true;
    let execution = async {
        if let (Some(input), Some(mut pipe)) = (start_input, stdin.take()) {
            pipe.write_all(input).await?;
        }
        loop {
            tokio::select! {
                status = child.wait() => break status,
                result = read_output(&mut stdout, &mut out), if out_open => out_open = result?,
                result = read_output(&mut stderr, &mut err), if err_open => err_open = result?,
            }
        }
    };
    let status = tokio::select! {
        biased;
        () = cancellation.cancelled() => Err(cancelled_error()),
        result = timeout_at(deadline, execution) => match result {
            Ok(result) => result.map(Some).map_err(io_error),
            Err(_) => Ok(None),
        },
    };

    // Terminate the tree even when the shell exits successfully: a background
    // child could otherwise retain the output pipes or outlive this check.
    tree.terminate();
    if !matches!(status, Ok(Some(_))) {
        let _ = child.start_kill();
        let _ = tokio::time::timeout(Duration::from_secs(1), child.wait()).await;
    }
    let status = status?;
    let drain = async {
        let _ = tokio::try_join!(
            drain_output(&mut stdout, &mut out, out_open),
            drain_output(&mut stderr, &mut err, err_open)
        );
    };
    let _ = tokio::time::timeout(Duration::from_millis(250), drain).await;
    Ok(CommandOutput {
        exit_code: status.and_then(|status| status.code()),
        stdout: out,
        stderr: err,
        timed_out: status.is_none(),
    })
}

async fn read_output(
    reader: &mut (impl AsyncRead + Unpin),
    buffer: &mut Vec<u8>,
) -> std::io::Result<bool> {
    let mut chunk = [0; 8192];
    let bytes = reader.read(&mut chunk).await?;
    let remaining = STREAM_LIMIT.saturating_sub(buffer.len());
    buffer.extend_from_slice(&chunk[..bytes.min(remaining)]);
    Ok(bytes != 0)
}

async fn drain_output(
    reader: &mut (impl AsyncRead + Unpin),
    buffer: &mut Vec<u8>,
    mut open: bool,
) -> std::io::Result<()> {
    while open {
        open = read_output(reader, buffer).await?;
    }
    Ok(())
}

#[cfg(unix)]
mod platform {
    use super::*;

    unsafe extern "C" {
        fn killpg(pgrp: i32, signal: i32) -> i32;
    }

    pub struct ProcessTree(Option<i32>);

    impl ProcessTree {
        pub fn attach(child: &tokio::process::Child) -> CoreResult<Self> {
            Ok(Self(Some(
                child
                    .id()
                    .ok_or_else(|| CoreError::internal("Missing child PID"))?
                    as i32,
            )))
        }

        pub fn terminate(&mut self) {
            if let Some(group) = self.0.take() {
                // The dedicated process group was created before exec.
                unsafe {
                    killpg(group, 9);
                }
            }
        }
    }

    impl Drop for ProcessTree {
        fn drop(&mut self) {
            self.terminate();
        }
    }
}

#[cfg(windows)]
mod platform {
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;

    use super::*;

    type Handle = *mut c_void;
    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION: i32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x2000;

    #[repr(C)]
    #[derive(Default)]
    struct BasicLimits {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct ExtendedLimits {
        basic: BasicLimits,
        io_counters: [u64; 6],
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateJobObjectW(attributes: *const c_void, name: *const u16) -> Handle;
        fn SetInformationJobObject(
            job: Handle,
            class: i32,
            info: *const c_void,
            length: u32,
        ) -> i32;
        fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
    }

    pub struct ProcessTree(Option<std::os::windows::io::OwnedHandle>);

    impl ProcessTree {
        pub fn attach(child: &tokio::process::Child) -> CoreResult<Self> {
            use std::os::windows::io::FromRawHandle;
            let raw = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
            if raw.is_null() {
                return Err(io_error(std::io::Error::last_os_error()));
            }
            let job = unsafe { std::os::windows::io::OwnedHandle::from_raw_handle(raw) };
            let limits = ExtendedLimits {
                basic: BasicLimits {
                    limit_flags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                    ..BasicLimits::default()
                },
                ..ExtendedLimits::default()
            };
            let process = child
                .raw_handle()
                .ok_or_else(|| CoreError::internal("Missing verification process handle"))?;
            if unsafe {
                SetInformationJobObject(
                    job.as_raw_handle(),
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
                    (&raw const limits).cast(),
                    size_of::<ExtendedLimits>() as u32,
                ) == 0
                    || AssignProcessToJobObject(job.as_raw_handle(), process) == 0
            } {
                return Err(io_error(std::io::Error::last_os_error()));
            }
            Ok(Self(Some(job)))
        }

        pub fn terminate(&mut self) {
            // Closing the only handle terminates the job and all descendants.
            drop(self.0.take());
        }
    }
}
