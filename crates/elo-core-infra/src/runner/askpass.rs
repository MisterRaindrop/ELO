use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use tokio::io::AsyncWriteExt;
use tokio::task::JoinHandle;
use tokio::time::timeout;

#[cfg(windows)]
mod windows;

const LIFETIME: Duration = Duration::from_secs(45);
const MAX_READS: usize = 4;
const IO_TIMEOUT: Duration = Duration::from_secs(2);

// A jump host and the destination can prompt separately for the same key.
// Count accepted readers even when a transfer fails, under one absolute TTL.
#[cfg(unix)]
async fn serve_unix<F>(secret: &str, lifetime: Duration, mut accept: impl FnMut() -> F)
where
    F: Future<Output = io::Result<tokio::net::UnixStream>>,
{
    let _ = timeout(lifetime, async {
        for _ in 0..MAX_READS {
            let Ok(mut stream) = accept().await else {
                break;
            };
            let _ = timeout(IO_TIMEOUT, stream.write_all(secret.as_bytes())).await;
        }
    })
    .await;
}

pub(super) struct Askpass {
    pub(super) endpoint: PathBuf,
    pub(super) helper: PathBuf,
    worker: JoinHandle<()>,
    #[cfg(unix)]
    _directory: tempfile::TempDir,
}

impl Askpass {
    #[cfg(unix)]
    pub(super) fn start(secret: String, helper: Option<&Path>) -> io::Result<Self> {
        use std::fs::{self, Permissions};
        use std::os::unix::fs::PermissionsExt;
        use tokio::net::UnixListener;

        // A short absolute path fits sockaddr_un even with a long TMPDIR.
        let directory = tempfile::Builder::new()
            .prefix("elo-askpass-")
            .permissions(Permissions::from_mode(0o700))
            .tempdir_in("/tmp")?;
        fs::set_permissions(directory.path(), Permissions::from_mode(0o700))?;
        let helper = prepare_helper(directory.path(), helper)?;
        let endpoint = directory.path().join("sock");
        let listener = UnixListener::bind(&endpoint)?;
        fs::set_permissions(&endpoint, Permissions::from_mode(0o600))?;

        let socket_path = endpoint.clone();
        let worker = tokio::spawn(async move {
            serve_unix(&secret, LIFETIME, || async {
                listener.accept().await.map(|(stream, _)| stream)
            })
            .await;
            drop(listener);
            let _ = fs::remove_file(socket_path);
        });
        Ok(Self {
            endpoint,
            helper,
            worker,
            _directory: directory,
        })
    }

    #[cfg(windows)]
    pub(super) fn start(secret: String, helper: Option<&Path>) -> io::Result<Self> {
        use tokio::io::AsyncReadExt;

        let helper = helper.ok_or(io::ErrorKind::NotFound)?.to_owned();
        let len = u32::try_from(secret.len()).map_err(|_| io::ErrorKind::InvalidInput)?;
        let (endpoint, mut pipe) = windows::private_pipe()?;
        let worker = tokio::spawn(async move {
            let _ = timeout(LIFETIME, async {
                for _ in 0..MAX_READS {
                    if pipe.connect().await.is_err() {
                        break;
                    }
                    let transfer = async {
                        pipe.write_all(&len.to_le_bytes()).await?;
                        pipe.write_all(secret.as_bytes()).await?;
                        // The acknowledgement keeps the pipe open until the client reads the bytes.
                        pipe.read_exact(&mut [0]).await?;
                        Ok::<_, io::Error>(())
                    };
                    let _ = timeout(IO_TIMEOUT, transfer).await;
                    if pipe.disconnect().is_err() {
                        break;
                    }
                }
            })
            .await;
        });
        Ok(Self {
            endpoint,
            helper,
            worker,
        })
    }
}

#[cfg(unix)]
fn prepare_helper(directory: &Path, helper: Option<&Path>) -> io::Result<PathBuf> {
    use std::io::Write;
    use std::os::unix::fs::{OpenOptionsExt, symlink};

    if let Some(helper) = helper {
        if helper
            .file_name()
            .is_some_and(|name| name == "moshi-daemon")
        {
            // OpenSSH passes the prompt as argv[1]. Select the daemon's askpass
            // entry point through argv[0], leaving the executable in the bundle.
            let entry = directory.join("moshi-ephemeral-askpass");
            symlink(std::path::absolute(helper)?, &entry)?;
            return Ok(entry);
        }
        return Ok(helper.to_owned());
    }
    // Compatibility fallback for standalone installations without moshi-daemon.
    let path = directory.join("askpass");
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o700)
        .open(&path)?
        .write_all(HELPER_SCRIPT.as_bytes())?;
    Ok(path)
}

impl Drop for Askpass {
    fn drop(&mut self) {
        self.worker.abort();
    }
}

#[cfg(unix)]
const HELPER_SCRIPT: &str = r#"#!/bin/sh
exec python3 -I -c '
import os
import shutil
import socket
import sys

try:
    with socket.socket(socket.AF_UNIX) as conn:
        conn.settimeout(2)
        conn.connect(os.environ["MOSHI_EPHEMERAL_ASKPASS_SOCK"])
        with conn.makefile("rb") as source:
            shutil.copyfileobj(source, sys.stdout.buffer)
        sys.stdout.buffer.flush()
except (KeyError, OSError):
    sys.exit(1)
'
"#;

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;
    use tokio::net::UnixStream;

    #[tokio::test]
    async fn proxy_jump_serves_four_readers_and_refuses_a_fifth() {
        let (mut readers, writers): (Vec<_>, Vec<_>) =
            (0..5).map(|_| UnixStream::pair().unwrap()).unzip();
        let mut writers = writers.into_iter();
        serve_unix("test key", LIFETIME, move || {
            std::future::ready(Ok(writers.next().unwrap()))
        })
        .await;
        for (index, reader) in readers.iter_mut().enumerate() {
            let mut bytes = Vec::new();
            reader.read_to_end(&mut bytes).await.unwrap();
            assert_eq!(bytes, if index < 4 { "test key" } else { "" }.as_bytes());
        }
    }

    #[tokio::test]
    async fn unused_listener_expires() {
        assert_eq!(LIFETIME, Duration::from_secs(45));
        timeout(
            Duration::from_secs(1),
            serve_unix("test", Duration::from_millis(10), std::future::pending),
        )
        .await
        .unwrap();
    }

    #[test]
    fn daemon_uses_argv_zero_entry_without_a_script() {
        let dir = tempfile::tempdir().unwrap();
        let daemon = Path::new("/Applications/Moshi Hub.app/Contents/Resources/bin/moshi-daemon");
        let entry = prepare_helper(dir.path(), Some(daemon)).unwrap();
        assert_eq!(entry.file_name().unwrap(), "moshi-ephemeral-askpass");
        assert_eq!(std::fs::read_link(&entry).unwrap(), daemon);
    }
}
