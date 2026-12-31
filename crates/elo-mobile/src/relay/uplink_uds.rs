//! RFC 0003 §3.2. Only the same-user uplink process supplies the Noise identity.
//! HTTP requests and WebSocket upgrades cannot select or replace that identity.
use std::fs::{self, DirBuilder, Permissions};
use std::io;
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt};
use std::path::Path;
use std::time::Duration;

use elo_relay_transport::mux::Role;
use elo_relay_transport::uds_preamble::{
    MUX_RECORD_MAX_LEN, MUX_RECORD_MIN_LEN, UDS_PREAMBLE_HEADER_LEN, UdsPreamble,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::watch;
use tokio::task::JoinSet;
use tokio::time::timeout;

use super::client::bridge::MuxBridge;
use crate::MobileServer;
use crate::auth::{Device, PermissionScope, token_hash};

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UplinkPrincipal {
    pub space_id: String,
    pub host_id: String,
    pub client_pub: [u8; 32],
    pub grant_id: String,
    pub mobile_scope: String,
}

impl UplinkPrincipal {
    fn scope(&self) -> io::Result<PermissionScope> {
        match self.mobile_scope.as_str() {
            "read-only" => Ok(PermissionScope::ReadOnly),
            "terminal-only" | "full-control" => Ok(PermissionScope::FullControl),
            _ => Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "unknown mobile scope",
            )),
        }
    }

    pub(crate) fn device(&self) -> io::Result<Device> {
        // Lengths are unambiguous: identifiers and scope cannot contain ':'.
        // Include every grant field in both terminal ownership and write receipts.
        let digest = token_hash(&format!(
            "{}:{}:{}:{}:{}",
            self.space_id,
            self.host_id,
            hex::encode(self.client_pub),
            self.grant_id,
            self.mobile_scope
        ));
        Ok(Device {
            id: format!("uplink:{}", hex::encode(digest)),
            name: "Uplink".into(),
            expires_at_ms: i64::MAX,
            scope: self.scope()?,
            digest,
            relay_digest: None,
            identity_scope: None,
        })
    }
}

impl TryFrom<UdsPreamble> for UplinkPrincipal {
    type Error = io::Error;

    fn try_from(value: UdsPreamble) -> io::Result<Self> {
        value.validate().map_err(invalid)?;
        let principal = Self {
            space_id: value.space_id,
            host_id: value.host_id,
            client_pub: value.client_pub,
            grant_id: value.grant_id,
            mobile_scope: value.mobile_scope,
        };
        principal.scope()?;
        Ok(principal)
    }
}

fn invalid(error: impl Into<Box<dyn std::error::Error + Send + Sync>>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, error)
}

// The locked mobile crate has Tokio but no direct dependency on the libc crate.
unsafe extern "C" {
    fn geteuid() -> u32;
    #[cfg(any(target_os = "macos", target_os = "freebsd"))]
    fn getpeereid(fd: i32, euid: *mut u32, egid: *mut u32) -> i32;
}

pub fn effective_uid() -> u32 {
    // SAFETY: geteuid takes no arguments and cannot fail.
    unsafe { geteuid() }
}

pub fn verify_peer_uid(stream: &UnixStream) -> io::Result<()> {
    #[cfg(any(target_os = "macos", target_os = "freebsd"))]
    let uid = {
        use std::os::fd::AsRawFd;
        let (mut uid, mut gid) = (0, 0);
        // SAFETY: the socket is live and both uid_t and gid_t are u32.
        if unsafe { getpeereid(stream.as_raw_fd(), &mut uid, &mut gid) } != 0 {
            return Err(io::Error::last_os_error());
        }
        uid
    };
    // On Linux Tokio calls libc::getsockopt(SOL_SOCKET, SO_PEERCRED), verifies
    // the returned size against sizeof(ucred), then exposes ucred.uid.
    #[cfg(not(any(target_os = "macos", target_os = "freebsd")))]
    let uid = stream.peer_cred()?.uid();
    if uid != effective_uid() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "uplink peer UID mismatch",
        ));
    }
    Ok(())
}

pub async fn read_uds_preamble(stream: &mut UnixStream) -> io::Result<UplinkPrincipal> {
    timeout(Duration::from_secs(5), async {
        let mut header = [0; UDS_PREAMBLE_HEADER_LEN];
        stream.read_exact(&mut header).await?;
        let (flags, len) = UdsPreamble::decode_header(header).map_err(invalid)?;
        let mut payload = vec![0; len];
        stream.read_exact(&mut payload).await?;
        UdsPreamble::decode_payload(flags, &payload)
            .map_err(invalid)?
            .try_into()
    })
    .await?
}

// Linux statfs starts with f_type. Only that field is needed to reject NFS
// before probing or removing a stale entry in the runtime directory.
#[cfg(target_os = "linux")]
fn local_directory(dir: &Path) -> io::Result<fs::File> {
    use std::os::fd::AsRawFd;
    const NFS_SUPER_MAGIC: u64 = 0x6969;
    unsafe extern "C" {
        fn fstatfs(fd: i32, stat: *mut std::ffi::c_void) -> i32;
    }
    let directory = fs::File::open(dir)?;
    let mut stat = [0_u64; 32];
    // SAFETY: the buffer is aligned and larger than Linux struct statfs
    // (120 bytes on both x86_64 and aarch64), and the directory fd is live.
    if unsafe { fstatfs(directory.as_raw_fd(), stat.as_mut_ptr().cast()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    if stat[0] == NFS_SUPER_MAGIC {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "uplink socket cannot reside on NFS",
        ));
    }
    // Serialize concurrent elo-core startups across the probe/unlink/bind.
    directory.try_lock()?;
    Ok(directory)
}

pub fn bind_uplink_uds(path: &Path) -> io::Result<UnixListener> {
    if path.as_os_str().is_empty()
        || path.as_os_str().as_encoded_bytes().contains(&0)
        || path.file_name().is_none()
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid uplink socket path",
        ));
    }
    std::os::unix::net::SocketAddr::from_pathname(path)?;
    let dir = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
    let parent = dir.symlink_metadata()?;
    if !parent.is_dir() || parent.uid() != effective_uid() || parent.mode() & 0o777 != 0o700 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "uplink socket needs a private, user-owned 0700 directory",
        ));
    }
    #[cfg(target_os = "linux")]
    let _directory = local_directory(dir)?;
    match path.symlink_metadata() {
        Ok(meta) => {
            if !meta.file_type().is_socket() || meta.uid() != effective_uid() {
                return Err(io::ErrorKind::AlreadyExists.into());
            }
            // Only ECONNREFUSED proves staleness. Do not follow symlinks or
            // remove a replacement published while the probe was in flight.
            match std::os::unix::net::UnixStream::connect(path) {
                Ok(_) => return Err(io::ErrorKind::AddrInUse.into()),
                Err(e) if e.kind() == io::ErrorKind::ConnectionRefused => {}
                Err(e) => return Err(e),
            }
            let current = path.symlink_metadata()?;
            if (current.dev(), current.ino()) != (meta.dev(), meta.ino()) {
                return Err(io::ErrorKind::AddrInUse.into());
            }
            fs::remove_file(path)?;
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    let listener = UnixListener::bind(path)?;
    fs::set_permissions(path, Permissions::from_mode(0o600))?;
    Ok(listener)
}

pub struct UdsMuxSession {
    stream: UnixStream,
    principal: UplinkPrincipal,
}

impl UdsMuxSession {
    pub async fn accept(mut stream: UnixStream) -> io::Result<Self> {
        verify_peer_uid(&stream)?;
        let principal = read_uds_preamble(&mut stream).await?;
        Ok(Self { stream, principal })
    }

    pub async fn serve(mut self, server: MobileServer) -> io::Result<()> {
        let (bridge, listener) = MuxBridge::new(Role::Responder);
        let (_lifetime, revoked) = watch::channel(false);
        let router = server.uplink_router_until(self.principal, revoked);
        let (mut rx, mut tx) = self.stream.split();
        // Never cancel a partially read record just because a writer woke up.
        // EOF also wins over a blocked write. Dropping the bridge resets all
        // MuxIo wakers and dropping the sender cancels detached subscriptions.
        let read = async {
            let mut record = Vec::new();
            loop {
                let len = rx.read_u16().await? as usize;
                if !(MUX_RECORD_MIN_LEN..=MUX_RECORD_MAX_LEN).contains(&len) {
                    return Err(invalid("invalid mux record length"));
                }
                record.resize(len, 0);
                rx.read_exact(&mut record).await?;
                bridge.receive(&record).map_err(invalid)?;
            }
        };
        let write = async {
            let mut wire = Vec::new();
            loop {
                if bridge.encode_next(&mut wire, 2).map_err(invalid)? {
                    let size = u16::try_from(wire.len() - 2).map_err(invalid)?;
                    wire[..2].copy_from_slice(&size.to_be_bytes());
                    tx.write_all(&wire).await?;
                } else {
                    bridge.notified().await;
                }
            }
        };
        tokio::select! {
            result = read => result,
            result = write => result,
            result = axum::serve(listener, router) => result,
        }
    }
}

pub async fn serve_uplink_uds(
    listener: UnixListener,
    server: MobileServer,
    mut shutdown: watch::Receiver<bool>,
) -> io::Result<()> {
    let mut sessions = JoinSet::new();
    loop {
        tokio::select! {
            _ = shutdown.wait_for(|stop| *stop) => break,
            Some(_) = sessions.join_next() => {},
            accepted = listener.accept(), if sessions.len() < 64 => {
                let (socket, _) = accepted?;
                let server = server.clone();
                sessions.spawn(async move {
                    let session = UdsMuxSession::accept(socket).await?;
                    session.serve(server).await
                });
            }
        }
    }
    sessions.shutdown().await;
    Ok(())
}
