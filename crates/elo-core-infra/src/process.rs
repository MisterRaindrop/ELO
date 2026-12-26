//! Shared timeout, pipe, and child lifecycle handling for local processes.

use std::io;
use std::process::Stdio;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use elo_protocol::error::CoreResult;
use elo_protocol::traits::{CommandOutput, StdoutSink};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

use crate::io_error;

#[cfg(windows)]
mod windows;

const MAX_OUTPUT_BYTES: usize = 16 * 1024 * 1024;

pub(crate) async fn run(
    command: &mut Command,
    input: Option<&[u8]>,
    timeout: Option<Duration>,
) -> CoreResult<CommandOutput> {
    run_with_child_guard(command, input, timeout, (), None).await
}

pub(crate) async fn run_with_child_guard(
    command: &mut Command,
    input: Option<&[u8]>,
    timeout: Option<Duration>,
    guard: impl Send,
    sink: Option<StdoutSink<'_>>,
) -> CoreResult<CommandOutput> {
    command
        .kill_on_drop(true)
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    command.process_group(0);

    let mut child = command
        .spawn()
        .map_err(|error| io_error("Unable to start command", error))?;
    #[cfg(unix)]
    let mut group = ProcessGroup(child.id().and_then(|pid| i32::try_from(pid).ok()));

    #[cfg(windows)]
    let pid = child.id();
    #[cfg(windows)]
    let mut job = windows::Job::attach(&child);

    let mut stdout = child.stdout.take().expect("stdout was piped");
    let mut stderr = child.stderr.take().expect("stderr was piped");
    let stdin = child.stdin.take();
    let mut output = CommandOutput {
        exit_code: None,
        stdout: Vec::new(),
        stderr: Vec::new(),
        timed_out: false,
    };
    let write_input = async move {
        if let (Some(mut stdin), Some(input)) = (stdin, input) {
            if let Err(error) = stdin.write_all(input).await {
                if error.kind() != io::ErrorKind::BrokenPipe {
                    return Err(error);
                }
            }
        }
        Ok(())
    };

    let remaining = AtomicUsize::new(MAX_OUTPUT_BYTES);
    let exchange = async {
        let child = &mut child;
        let wait = async move {
            let status = child.wait().await;
            // Release child-specific resources even if descendants still hold output pipes.
            drop(guard);
            status
        };
        tokio::try_join!(
            wait,
            read_output(&mut stdout, &mut output.stdout, &remaining, sink),
            read_output(&mut stderr, &mut output.stderr, &remaining, None),
            write_input,
        )
        .map(|(status, (), (), ())| status)
    };
    let result = match timeout {
        Some(timeout) => tokio::time::timeout(timeout, exchange).await,
        None => Ok(exchange.await),
    };
    match result {
        Ok(Ok(status)) => {
            #[cfg(unix)]
            {
                group.0 = None;
            }
            #[cfg(windows)]
            if let Some(job) = &mut job {
                job.disarm();
            }
            output.exit_code = status.code();
        }
        Ok(Err(error)) => return Err(io_error("Unable to complete command", error)),
        Err(_) => {
            #[cfg(unix)]
            drop(group);
            #[cfg(windows)]
            if job.is_some() {
                drop(job);
            } else if let Some(pid) = pid {
                windows::kill_tree(pid).await;
            }
            // Also terminate by the child handle if process group or tree cleanup failed.
            let _ = child.start_kill();
            let _ = tokio::time::timeout(Duration::from_secs(1), child.wait()).await;
            output.timed_out = true;
        }
    }
    Ok(output)
}

async fn read_output(
    reader: &mut (impl AsyncRead + Unpin),
    bytes: &mut Vec<u8>,
    remaining: &AtomicUsize,
    mut sink: Option<StdoutSink<'_>>,
) -> io::Result<()> {
    let mut chunk = vec![0; 16 * 1024];
    loop {
        let n = reader.read(&mut chunk).await?;
        if n == 0 {
            return Ok(());
        }
        remaining
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |left| {
                left.checked_sub(n)
            })
            .map_err(|_| io::Error::other("Command output exceeded 16 MiB"))?;
        if let Some(consume) = sink.as_mut() {
            consume(&chunk[..n]);
        } else {
            bytes.extend_from_slice(&chunk[..n]);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn a_live_child_can_wait_for_its_stdout_consumer() {
        let dir = tempfile::tempdir().unwrap();
        let gate = dir.path().join("ack");
        let mut command = Command::new("/bin/sh");
        command.current_dir(dir.path()).arg("-c").arg(
            "printf first; while [ ! -f ack ]; do sleep 0.01; done; printf last; printf diagnostic >&2"
        );
        let mut seen = Vec::new();
        let mut consume = |chunk: &[u8]| {
            seen.extend_from_slice(chunk);
            if seen == b"first" {
                std::fs::write(&gate, b"ok").unwrap();
            }
        };
        let output = run_with_child_guard(
            &mut command,
            None,
            Some(Duration::from_secs(3)),
            (),
            Some(&mut consume),
        )
        .await
        .unwrap();
        assert!(!output.timed_out);
        assert_eq!(seen, b"firstlast");
        assert!(output.stdout.is_empty());
        assert_eq!(output.stderr, b"diagnostic");
    }

    #[tokio::test]
    async fn streaming_output_is_not_buffered_and_pipes_share_the_budget() {
        let remaining = AtomicUsize::new(6);
        let mut stdout = Vec::new();
        let mut seen = Vec::new();
        read_output(
            &mut &b"abc"[..],
            &mut stdout,
            &remaining,
            Some(&mut |chunk| seen.extend_from_slice(chunk)),
        )
        .await
        .unwrap();
        assert_eq!(seen, b"abc");
        assert!(stdout.is_empty());
        let mut stderr = Vec::new();
        read_output(&mut &b"def"[..], &mut stderr, &remaining, None)
            .await
            .unwrap();
        assert!(
            read_output(&mut &b"g"[..], &mut stderr, &remaining, None)
                .await
                .is_err()
        );
        assert_eq!(stderr, b"def");
    }
}

#[cfg(unix)]
struct ProcessGroup(Option<i32>);

#[cfg(unix)]
impl Drop for ProcessGroup {
    fn drop(&mut self) {
        if let Some(pid) = self.0 {
            unsafe extern "C" {
                fn kill(pid: i32, signal: i32) -> i32;
            }
            // SAFETY: The child was started as its own process group. Negative
            // PID targets that group. SIGKILL is 9 on the supported Unix hosts.
            unsafe {
                kill(-pid, 9);
            }
        }
    }
}
