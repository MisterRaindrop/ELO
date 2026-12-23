use crate::protocol::{ASKPASS_ENDPOINT_ENV, ephemeral::MAX_SECRET_BYTES};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};

pub const HELPER_NAME: &str = "moshi-ephemeral-askpass";
const LIFETIME: Duration = Duration::from_secs(45);
const MAX_READS: usize = 4;
const IO_TIMEOUT: Duration = Duration::from_secs(2);

pub(crate) struct Askpass {
    pub endpoint: PathBuf,
    #[cfg(unix)]
    pub helper: PathBuf,
    cancelled: Arc<AtomicBool>,
}

impl Askpass {
    #[cfg(unix)]
    pub(crate) fn start(secret: String) -> io::Result<Self> {
        use std::os::unix::{
            fs::{PermissionsExt, symlink},
            net::UnixListener,
        };

        // A short absolute path fits sockaddr_un even with a long TMPDIR.
        let dir = tempfile::Builder::new()
            .prefix("moshi-askpass-")
            .permissions(std::fs::Permissions::from_mode(0o700))
            .tempdir_in("/tmp")?;
        let endpoint = dir.path().join("sock");
        let helper = dir.path().join(HELPER_NAME);
        symlink(std::env::current_exe()?, &helper)?;
        let listener = UnixListener::bind(&endpoint)?;
        std::fs::set_permissions(&endpoint, std::fs::Permissions::from_mode(0o600))?;
        listener.set_nonblocking(true)?;
        let cancelled = serve(
            secret,
            move || {
                let _keep_dir = &dir;
                listener.accept().map(|(stream, _)| stream)
            },
            |stream, secret| {
                stream.set_write_timeout(Some(IO_TIMEOUT))?;
                (&stream).write_all(secret.as_bytes())
            },
        )?;
        Ok(Self {
            endpoint,
            helper,
            cancelled,
        })
    }

    #[cfg(windows)]
    pub(crate) fn start(secret: String) -> io::Result<Self> {
        use crate::endpoint::{files::random_hex, windows::PendingAccept};
        let endpoint = PathBuf::from(format!(r"\\.\pipe\moshi-askpass-{}", random_hex(16)?));
        let path = endpoint.clone();
        let mut listener = Some(PendingAccept::bind_once(&path)?);
        let cancelled = serve(
            secret,
            move || {
                if listener.is_none() {
                    listener = Some(PendingAccept::bind_once(&path)?);
                }
                let pipe = listener.as_mut().unwrap().accept_once()?;
                listener = None;
                Ok(pipe)
            },
            |mut pipe, secret| {
                pipe.set_read_timeout(Some(IO_TIMEOUT))?;
                pipe.set_write_timeout(Some(IO_TIMEOUT))?;
                pipe.write_all(&(secret.len() as u32).to_le_bytes())?;
                pipe.write_all(secret.as_bytes())?;
                // Keep the server handle open until the reader consumes the bytes.
                pipe.read_exact(&mut [0])?;
                Ok(())
            },
        )?;
        Ok(Self {
            endpoint,
            cancelled,
        })
    }
}

impl Drop for Askpass {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::Release);
    }
}

fn serve<S>(
    secret: String,
    mut accept: impl FnMut() -> io::Result<S> + Send + 'static,
    mut deliver: impl FnMut(S, &str) -> io::Result<()> + Send + 'static,
) -> io::Result<Arc<AtomicBool>> {
    let cancelled = Arc::new(AtomicBool::new(false));
    let stop = Arc::clone(&cancelled);
    let deadline = Instant::now() + LIFETIME;
    std::thread::Builder::new()
        .name("ephemeral-askpass".into())
        .spawn(move || {
            let mut remaining = MAX_READS;
            while !stop.load(Ordering::Acquire) && Instant::now() < deadline {
                match accept() {
                    Ok(stream) => {
                        if stop.load(Ordering::Acquire) || Instant::now() >= deadline {
                            return;
                        }
                        remaining -= 1;
                        if remaining == 0 {
                            // Revoke the endpoint before the final reader sees EOF.
                            drop(accept);
                            let _ = deliver(stream, &secret);
                            return;
                        }
                        let _ = deliver(stream, &secret);
                    }
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => return,
                }
            }
        })?;
    Ok(cancelled)
}

pub fn print_secret() -> io::Result<()> {
    let path = std::env::var_os(ASKPASS_ENDPOINT_ENV).ok_or(io::ErrorKind::NotFound)?;
    let bytes = read_secret(Path::new(&path))?;
    let mut stdout = io::stdout().lock();
    stdout.write_all(&bytes)?;
    stdout.write_all(b"\n")?;
    stdout.flush()
}

#[cfg(unix)]
fn read_secret(path: &Path) -> io::Result<Vec<u8>> {
    let socket = std::os::unix::net::UnixStream::connect(path)?;
    socket.set_read_timeout(Some(IO_TIMEOUT))?;
    let mut bytes = Vec::new();
    socket
        .take(MAX_SECRET_BYTES as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > MAX_SECRET_BYTES {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(bytes)
}

#[cfg(windows)]
fn read_secret(path: &Path) -> io::Result<Vec<u8>> {
    let mut pipe = crate::endpoint::connect(path, Instant::now() + IO_TIMEOUT)?;
    pipe.set_read_timeout(Some(IO_TIMEOUT))?;
    pipe.set_write_timeout(Some(IO_TIMEOUT))?;
    let mut length = [0; 4];
    pipe.read_exact(&mut length)?;
    let length = u32::from_le_bytes(length) as usize;
    if length > MAX_SECRET_BYTES {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut bytes = vec![0; length];
    pipe.read_exact(&mut bytes)?;
    pipe.write_all(&[0])?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn broker_serves_four_readers_and_releases_the_listener() {
        use std::sync::mpsc;

        let (connect, accept) = mpsc::channel();
        let _cancel = serve(
            "test secret".into(),
            move || {
                accept
                    .try_recv()
                    .map_err(|_| io::ErrorKind::WouldBlock.into())
            },
            |response: mpsc::Sender<String>, secret| {
                response.send(secret.to_owned()).map_err(io::Error::other)
            },
        )
        .unwrap();
        for _ in 0..4 {
            let (delivered, secret) = mpsc::channel();
            connect.send(delivered).unwrap();
            assert_eq!(
                secret.recv_timeout(Duration::from_secs(1)).unwrap(),
                "test secret"
            );
        }
        assert!(connect.send(mpsc::channel().0).is_err());
    }

    #[test]
    fn private_endpoint_delivers_exact_bytes_four_times() {
        let secret = "spaces, quotes: '\" and Unicode ☃\n";
        let askpass = Askpass::start(secret.into()).unwrap();
        for _ in 0..4 {
            assert_eq!(read_secret(&askpass.endpoint).unwrap(), secret.as_bytes());
        }
        assert!(read_secret(&askpass.endpoint).is_err());
    }

    #[test]
    fn unused_endpoint_is_revoked() {
        let askpass = Askpass::start("unused".into()).unwrap();
        let endpoint = askpass.endpoint.clone();
        drop(askpass);
        // Allow the broker to observe cancellation before trying to connect.
        std::thread::sleep(Duration::from_millis(40));
        assert!(read_secret(&endpoint).is_err());
    }
}
