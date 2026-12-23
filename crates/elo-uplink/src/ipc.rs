use crate::{
    Result, Stream, Wire,
    store::{atomic, exclusive, private_dir},
};
use elo_relay_transport::valid_identifier;
use serde_json::{Value, json};
use std::{
    fs,
    os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{
    io::{self, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{UnixListener, UnixStream},
    time::{Instant, timeout_at},
};

pub struct LocalIPCTransport {
    listener: UnixListener,
    path: PathBuf,
    _socket_lock: fs::File,
    _profile_lock: fs::File,
    pub epoch: u64,
}

impl Drop for LocalIPCTransport {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

fn owner() -> u32 {
    unsafe { libc::geteuid() }
}

impl LocalIPCTransport {
    pub fn bind(socket: &Path, config_dir: &Path, profile: &str) -> Result<Self> {
        if !valid_identifier(profile) || !socket.is_absolute() {
            return Err("invalid profile or socket".into());
        }
        let dir = config_dir.join(".elo-uplink").join(profile);
        private_dir(&dir)?;
        let profile_lock = exclusive(&dir.join(".lock"))?;
        let parent = socket.parent().ok_or("invalid socket path")?;
        if !parent.try_exists()? {
            private_dir(parent)?;
        }
        let meta = parent.symlink_metadata()?;
        if !meta.is_dir() || meta.uid() != owner() || meta.mode() & 0o022 != 0 {
            return Err(
                "socket must be in a user-owned directory without shared write access".into(),
            );
        }
        let mut lock_path = socket.as_os_str().to_owned();
        lock_path.push(".lock");
        let socket_lock = exclusive(Path::new(&lock_path))?;
        if let Ok(meta) = socket.symlink_metadata() {
            if !meta.file_type().is_socket()
                || meta.uid() != owner()
                || std::os::unix::net::UnixStream::connect(socket).is_ok()
            {
                return Err("socket path occupied".into());
            }
            fs::remove_file(socket)?;
        }
        let path = dir.join("helperEpoch");
        let epoch = if path.try_exists()? {
            fs::read_to_string(&path)?
                .parse::<u64>()?
                .checked_add(1)
                .ok_or("epoch exhausted")?
        } else {
            1
        };
        let listener = UnixListener::bind(socket)?;
        fs::set_permissions(socket, fs::Permissions::from_mode(0o700))?;
        atomic(&path, epoch.to_string().as_bytes())?;
        Ok(Self {
            listener,
            path: socket.into(),
            epoch,
            _socket_lock: socket_lock,
            _profile_lock: profile_lock,
        })
    }

    pub async fn accept(&self) -> Result<Wire> {
        let (socket, _) = self.listener.accept().await?;
        if socket.peer_cred()?.uid() != owner() {
            return Err("wrong IPC peer".into());
        }
        Ok(Box::new(socket))
    }
}

// One bounded JSON line per request. Keep BufReader alive when switching to
// the raw stream: the reply and a server's first banner can arrive together.
pub async fn line<T: Stream>(io: &mut BufReader<T>) -> Result<Value> {
    let mut bytes = Vec::new();
    (&mut *io).take(65536).read_until(b'\n', &mut bytes).await?;
    if bytes.last() != Some(&b'\n') {
        return Err("missing or oversized IPC line".into());
    }
    Ok(serde_json::from_slice(&bytes)?)
}

pub async fn send(io: &mut impl Stream, value: Value) -> Result<()> {
    let mut bytes = serde_json::to_vec(&value)?;
    bytes.push(b'\n');
    io.write_all(&bytes).await?;
    io.flush().await?;
    Ok(())
}

pub async fn proxy_open(
    socket: impl Stream,
    host: &str,
    end: Instant,
) -> Result<BufReader<impl Stream>> {
    let mut conn = BufReader::new(socket);
    timeout_at(end, async {
        let ms = end.saturating_duration_since(Instant::now()).as_millis() as u64;
        send(
            &mut conn,
            json!({"method":"open_tunnel","params":{"host":host,"deadline_ms":ms}}),
        )
        .await?;
        let reply = line(&mut conn).await?;
        if reply["ok"] != true {
            return Err(reply["error"]
                .as_str()
                .unwrap_or("uplink rejected")
                .to_owned()
                .into());
        }
        Ok::<_, crate::Error>(conn)
    })
    .await?
}

pub async fn proxy(socket: &Path, host: &str, ms: u64) -> Result<()> {
    if !valid_identifier(host) || ms == 0 {
        return Err("invalid proxy arguments".into());
    }
    let end = Instant::now() + Duration::from_millis(ms.min(45000));
    let io = timeout_at(end, UnixStream::connect(socket)).await??;
    if io.peer_cred()?.uid() != owner() {
        return Err("wrong helper owner".into());
    }
    let conn = proxy_open(io, host, end).await?;
    pump(conn, io::stdin(), io::stdout()).await
}

pub async fn pump(
    conn: impl Stream,
    mut input: impl io::AsyncRead + Unpin,
    mut output: impl io::AsyncWrite + Unpin,
) -> Result<()> {
    let (mut rx, mut tx) = io::split(conn);
    let upload = async {
        io::copy(&mut input, &mut tx).await?;
        tx.shutdown().await
    };
    let download = async {
        io::copy(&mut rx, &mut output).await?;
        output.shutdown().await
    };
    tokio::pin!(upload, download);
    tokio::select! {
        result=&mut upload => { result?; download.await?; }
        result=&mut download => {
            result?;
            // Bound drain if the remote disappears with stdin still open.
            if let Ok(result)=tokio::time::timeout(Duration::from_secs(5),upload).await {result?;}
        }
    }
    Ok(())
}
