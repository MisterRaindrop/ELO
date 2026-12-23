//! Local MCP uses newline-delimited JSON-RPC. Each request carries a top-level
//! `token` field, so revocation and expiry also apply to open connections.
use std::{io, time::Duration};

use serde_json::Value;
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    task::JoinSet,
};

use super::server::{MAX_FRAME_BYTES, McpServer, rpc_error};

const CONNECTION_LIMIT: usize = 64;

async fn connection<S: AsyncRead + AsyncWrite + Unpin>(
    stream: S,
    server: McpServer,
) -> io::Result<()> {
    let mut stream = BufReader::new(stream);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        let count = tokio::time::timeout(
            Duration::from_secs(60),
            (&mut stream)
                .take(MAX_FRAME_BYTES as u64 + 1)
                .read_until(b'\n', &mut buf),
        )
        .await??;
        if count == 0 {
            return Ok(());
        }
        if count > MAX_FRAME_BYTES || !buf.ends_with(b"\n") {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Invalid MCP frame length",
            ));
        }
        let reply = match serde_json::from_slice::<Value>(&buf) {
            Ok(mut value) => {
                let token = value.as_object_mut().and_then(|obj| obj.remove("token"));
                server
                    .handle(
                        token.as_ref().and_then(Value::as_str).unwrap_or_default(),
                        value,
                    )
                    .await
            }
            Err(_) => Some(rpc_error(Value::Null, -32700, "Parse error")),
        };
        if let Some(reply) = reply {
            let mut frame = reply.to_string().into_bytes();
            frame.push(b'\n');
            tokio::time::timeout(Duration::from_secs(10), stream.write_all(&frame)).await??;
        }
    }
}

#[cfg(unix)]
pub struct LocalSocket {
    listener: tokio::net::UnixListener,
    path: std::path::PathBuf,
    identity: (u64, u64),
    uid: u32,
}

#[cfg(unix)]
impl LocalSocket {
    /// The caller supplies a private runtime directory. An existing endpoint is
    /// left in place, including when another instance is already listening.
    pub fn bind(path: impl AsRef<std::path::Path>) -> io::Result<Self> {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let path = path.as_ref();
        let parent = path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "A private socket directory is required",
                )
            })?;
        let metadata = std::fs::symlink_metadata(parent)?;
        if !metadata.is_dir() || metadata.mode() & 0o077 != 0 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "Socket directory must be private",
            ));
        }
        let listener = tokio::net::UnixListener::bind(path)?;
        let bound = std::fs::symlink_metadata(path)?;
        let socket = Self {
            listener,
            path: path.to_owned(),
            identity: (bound.dev(), bound.ino()),
            uid: bound.uid(),
        };
        if metadata.uid() != socket.uid {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "Socket directory must have the same owner",
            ));
        }
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
        Ok(socket)
    }

    pub async fn serve(
        self,
        server: McpServer,
        shutdown: impl Future<Output = ()>,
    ) -> io::Result<()> {
        let mut clients = JoinSet::new();
        tokio::pin!(shutdown);
        loop {
            tokio::select! {
                _ = &mut shutdown => return Ok(()),
                _ = clients.join_next(), if !clients.is_empty() => {}
                incoming = self.listener.accept(), if clients.len() < CONNECTION_LIMIT => {
                    let (stream, _) = incoming?;
                    if stream.peer_cred().is_ok_and(|creds| creds.uid() == self.uid) {
                        let server = server.clone();
                        clients.spawn(async move { let _ = connection(stream, server).await; });
                    }
                }
            }
        }
    }
}

#[cfg(unix)]
impl Drop for LocalSocket {
    fn drop(&mut self) {
        use std::os::unix::fs::{FileTypeExt, MetadataExt};

        if std::fs::symlink_metadata(&self.path).is_ok_and(|meta| {
            meta.file_type().is_socket() && (meta.dev(), meta.ino()) == self.identity
        }) {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// On Windows the local fallback is an authenticated IPv4 loopback stream.
#[cfg(windows)]
pub struct LocalSocket {
    listener: tokio::net::TcpListener,
}

#[cfg(windows)]
impl LocalSocket {
    pub async fn bind(port: u16) -> io::Result<Self> {
        Ok(Self {
            listener: tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).await?,
        })
    }

    pub fn local_addr(&self) -> io::Result<std::net::SocketAddr> {
        self.listener.local_addr()
    }

    pub async fn serve(
        self,
        server: McpServer,
        shutdown: impl Future<Output = ()>,
    ) -> io::Result<()> {
        let mut clients = JoinSet::new();
        tokio::pin!(shutdown);
        loop {
            tokio::select! {
                _ = &mut shutdown => return Ok(()),
                _ = clients.join_next(), if !clients.is_empty() => {}
                incoming = self.listener.accept(), if clients.len() < CONNECTION_LIMIT => {
                    let (stream, _) = incoming?;
                    let server = server.clone();
                    clients.spawn(async move { let _ = connection(stream, server).await; });
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use serde_json::json;

    use super::*;
    use crate::mcp::{GrantPolicy, GrantStore, SqliteMoshiLookup};

    #[tokio::test]
    async fn connection_framing_and_revocation_work_without_a_filesystem_socket() {
        let grants = Arc::new(GrantStore::default());
        let grant = grants
            .issue(GrantPolicy::default(), Duration::from_secs(60))
            .unwrap();
        let mcp = McpServer::new(
            Arc::new(SqliteMoshiLookup::in_memory().unwrap()),
            grants.clone(),
        );
        let (client, server) = tokio::io::duplex(4096);
        let handling = tokio::spawn(connection(server, mcp));
        let mut stream = BufReader::new(client);
        for revoke in [false, true] {
            if revoke {
                assert!(grants.revoke(grant.id));
            }
            let request = json!({"jsonrpc":"2.0","id":1,"method":"ping","token":grant.token});
            stream
                .write_all(format!("{request}\n").as_bytes())
                .await
                .unwrap();
            let mut reply = String::new();
            tokio::time::timeout(Duration::from_secs(3), stream.read_line(&mut reply))
                .await
                .unwrap()
                .unwrap();
            let reply: Value = serde_json::from_str(&reply).unwrap();
            if revoke {
                assert_eq!(reply["error"]["code"], -32001);
            } else {
                assert_eq!(reply["result"], json!({}));
            }
        }
        drop(stream);
        handling.await.unwrap().unwrap();
    }
}
