//! Private endpoint discovery and authenticated NDJSON handshake.
//!
//! Frames are JSON objects with `type` and `payload`, followed by a newline.
//! The client sends `hello` (bearerToken, request, and optional shellServicesVersion).
//! The server replies with `welcome` (CoreHandshakeResponse) or `rejected` (CoreError).
//! Once connected, either peer can send `request`, `response`, or `cancel` (an id).
mod mux;

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::rpc::{CoreHandshakeRequest, CoreHandshakeResponse, WindowCapability};
use rand::{TryRng, rngs::SysRng};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::{Choice, ConstantTimeEq};

use crate::files;
use crate::lifecycle::{Lifecycle, SessionRouter};
use crate::router::{Router, io_error, timeout_error};
use crate::shell_services::{SHELL_SERVICES_VERSION, ShellServicesClient};

pub use mux::{RpcHandler, RpcPeer};

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_DELEGATED_TOKENS: usize = 256;

#[derive(Debug, Clone)]
pub struct EndpointPaths {
    runtime: PathBuf,
    socket: PathBuf,
    token: PathBuf,
}

impl EndpointPaths {
    /// Derive endpoint names from the existing runtime directory's canonical path.
    pub fn new(runtime_dir: &Path, protocol_version: u32) -> io::Result<Self> {
        let runtime = runtime_dir.canonicalize()?;
        let stem = format!("elo-core-v{protocol_version}");
        #[cfg(windows)]
        let socket = {
            let identity = windows_pipe_identity(&runtime.to_string_lossy());
            let digest = Sha256::digest(identity.as_bytes());
            PathBuf::from(format!(r"\\.\pipe\{stem}-{}", hex::encode(&digest[..16])))
        };
        #[cfg(unix)]
        let socket = {
            use std::os::unix::ffi::OsStrExt;
            let default = runtime.join(format!("{stem}.sock"));
            // Darwin's sun_path has 104 bytes including the terminating NUL.
            if default.as_os_str().as_bytes().len() < 104 {
                default
            } else {
                let digest = Sha256::digest(runtime.as_os_str().as_bytes());
                // Keep the pathname short even when Darwin's per-user TMPDIR is long.
                PathBuf::from(format!(
                    "/tmp/elo-{}-{}",
                    files::uid(),
                    hex::encode(&digest[..16])
                ))
                .join(format!("{stem}.sock"))
            }
        };
        Ok(Self {
            token: runtime.join(format!("{stem}.token")),
            runtime,
            socket,
        })
    }

    pub fn runtime_dir(&self) -> &Path {
        &self.runtime
    }
    pub fn socket_path(&self) -> &Path {
        &self.socket
    }
    pub fn token_path(&self) -> &Path {
        &self.token
    }

    /// The on-disk bearer belongs to the trusted local shell/CLI. Brokered
    /// clients receive capability-bound bearers and should never see this file.
    pub fn read_token(&self) -> io::Result<BearerToken> {
        let bytes = files::read_private(&self.token, 65)?;
        let bytes = bytes.strip_suffix(b"\n").unwrap_or(&bytes);
        BearerToken::parse(bytes)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "invalid core bearer"))
    }
}

#[cfg(any(windows, test))]
fn windows_pipe_identity(canonical: &str) -> String {
    let path = canonical.replace('/', "\\");
    // Rust canonicalizes to a verbatim path. The launcher hashes the DOS or UNC form.
    if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{unc}").to_lowercase();
    }
    path.strip_prefix(r"\\?\").unwrap_or(&path).to_lowercase()
}

#[derive(Clone)]
pub struct BearerToken([u8; 32]);

impl BearerToken {
    /// Decode a bearer received from the trusted local broker.
    pub fn from_hex(encoded: &str) -> Option<Self> {
        Self::parse(encoded.as_bytes())
    }

    fn random() -> io::Result<Self> {
        let mut bytes = [0u8; 32];
        SysRng
            .try_fill_bytes(&mut bytes)
            .map_err(io::Error::other)?;
        Ok(Self(bytes))
    }

    fn parse(bytes: &[u8]) -> Option<Self> {
        let mut token = [0u8; 32];
        hex::decode_to_slice(bytes, &mut token).ok()?;
        Some(Self(token))
    }

    pub fn to_hex(&self) -> String {
        hex::encode(self.0)
    }
}

pub(super) struct Credentials {
    owner: BearerToken,
    delegated: Mutex<Vec<(BearerToken, WindowCapability)>>,
}

impl Credentials {
    fn permits(&self, encoded: &str, role: WindowCapability) -> bool {
        let Some(candidate) = BearerToken::parse(encoded.as_bytes()) else {
            return false;
        };
        let mut valid = self.owner.0.ct_eq(&candidate.0);
        for (token, allowed) in self
            .delegated
            .lock()
            .expect("credential lock poisoned")
            .iter()
        {
            valid |= token.0.ct_eq(&candidate.0) & Choice::from(u8::from(*allowed == role));
        }
        bool::from(valid)
    }
}

#[cfg(unix)]
type ServerStream = tokio::net::UnixStream;
#[cfg(windows)]
type ServerStream = tokio::net::windows::named_pipe::NamedPipeServer;

#[cfg(unix)]
enum Listener {
    Unix {
        listener: tokio::net::UnixListener,
        _owner: UnixSocketOwner,
    },
    #[cfg(test)]
    Pair(tokio::sync::mpsc::Receiver<ServerStream>),
}

#[cfg(windows)]
type Listener = ServerStream;

pub(crate) struct Endpoint {
    listener: Listener,
    paths: EndpointPaths,
    credentials: Arc<Credentials>,
}

impl Endpoint {
    /// Caller holds the profile/protocol instance lock until endpoint cleanup.
    pub(crate) fn bind(paths: EndpointPaths) -> io::Result<Self> {
        #[cfg(unix)]
        let listener = {
            let (listener, owner) = bind_unix(&paths)?;
            Listener::Unix {
                listener,
                _owner: owner,
            }
        };
        #[cfg(windows)]
        let listener = crate::windows::bind_pipe(&paths.socket, true)?;
        Self::publish(paths, listener)
    }

    fn publish(paths: EndpointPaths, listener: Listener) -> io::Result<Self> {
        let token = BearerToken::random()?;
        files::atomic_write(&paths.token, format!("{}\n", token.to_hex()).as_bytes())?;
        Ok(Self {
            listener,
            paths,
            credentials: Arc::new(Credentials {
                owner: token,
                delegated: Mutex::default(),
            }),
        })
    }

    #[cfg(all(test, unix))]
    pub(crate) fn bind_pair(
        paths: EndpointPaths,
        rx: tokio::sync::mpsc::Receiver<ServerStream>,
    ) -> io::Result<Self> {
        Self::publish(paths, Listener::Pair(rx))
    }

    pub(crate) fn paths(&self) -> &EndpointPaths {
        &self.paths
    }
    pub(crate) fn credentials(&self) -> Arc<Credentials> {
        self.credentials.clone()
    }

    pub(crate) fn issue_token(&self, role: WindowCapability) -> io::Result<BearerToken> {
        if role == WindowCapability::MainWindow {
            return Err(files::denied(
                "MainWindow requires the trusted local bearer",
            ));
        }
        let mut delegated = self
            .credentials
            .delegated
            .lock()
            .expect("credential lock poisoned");
        if delegated.len() >= MAX_DELEGATED_TOKENS {
            return Err(io::Error::other("delegated bearer capacity reached"));
        }
        let token = BearerToken::random()?;
        delegated.push((token.clone(), role));
        Ok(token)
    }

    pub(crate) fn revoke_token(&self, candidate: &BearerToken) {
        self.credentials
            .delegated
            .lock()
            .expect("credential lock poisoned")
            .retain(|(token, _)| !bool::from(token.0.ct_eq(&candidate.0)));
    }

    pub(crate) async fn accept(&mut self) -> io::Result<ServerStream> {
        #[cfg(unix)]
        {
            let stream = match &mut self.listener {
                Listener::Unix { listener, .. } => listener.accept().await?.0,
                #[cfg(test)]
                Listener::Pair(queue) => queue.recv().await.ok_or(io::ErrorKind::NotConnected)?,
            };
            verify_peer_uid(&stream)?;
            Ok(stream)
        }
        #[cfg(windows)]
        {
            // Keep a pending instance alive before handing the connected one to its task.
            let disconnected = match self.listener.connect().await {
                Ok(()) => None,
                // ERROR_BROKEN_PIPE, ERROR_NO_DATA, ERROR_PIPE_NOT_CONNECTED.
                Err(error) if matches!(error.raw_os_error(), Some(109 | 232 | 233)) => Some(error),
                Err(error) => return Err(error),
            };
            let next = crate::windows::bind_pipe(&self.paths.socket, false)?;
            let previous = std::mem::replace(&mut self.listener, next);
            match disconnected {
                Some(error) => Err(io::Error::new(io::ErrorKind::ConnectionAborted, error)),
                None => Ok(previous),
            }
        }
    }
}

impl Drop for Endpoint {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.paths.token);
    }
}

#[cfg(unix)]
struct UnixSocketOwner {
    path: PathBuf,
    identity: (u64, u64),
}

#[cfg(unix)]
impl UnixSocketOwner {
    fn remove(&self) {
        if socket_identity(&self.path).ok() == Some(self.identity) {
            let _ = fs::remove_file(&self.path);
        }
    }
}

#[cfg(unix)]
impl Drop for UnixSocketOwner {
    fn drop(&mut self) {
        self.remove();
    }
}

#[cfg(unix)]
fn socket_identity(path: &Path) -> io::Result<(u64, u64)> {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.file_type().is_socket() || metadata.uid() != files::uid() {
        return Err(files::denied(
            "expected a Unix socket owned by the current user",
        ));
    }
    Ok((metadata.dev(), metadata.ino()))
}

#[cfg(unix)]
fn bind_unix(paths: &EndpointPaths) -> io::Result<(tokio::net::UnixListener, UnixSocketOwner)> {
    use std::os::unix::fs::PermissionsExt;
    files::private_dir(files::parent(&paths.socket))?;
    // The process owns the advisory guard, so a current-generation listener
    // cannot have created this socket. Refuse to unlink non-socket entries.
    match socket_identity(&paths.socket) {
        Ok(_) => fs::remove_file(&paths.socket)?,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let listener = tokio::net::UnixListener::bind(&paths.socket)?;
    let owner = UnixSocketOwner {
        identity: socket_identity(&paths.socket)?,
        path: paths.socket.clone(),
    };
    fs::set_permissions(&paths.socket, fs::Permissions::from_mode(0o600))?;
    Ok((listener, owner))
}

#[cfg(unix)]
pub(crate) fn verify_peer_uid(stream: &tokio::net::UnixStream) -> io::Result<()> {
    check_uid(peer_uid(stream)?, files::uid())
}

#[cfg(unix)]
fn check_uid(actual: u32, expected: u32) -> io::Result<()> {
    if actual == expected {
        Ok(())
    } else {
        Err(files::denied("core IPC peer UID did not match"))
    }
}

#[cfg(target_os = "macos")]
fn peer_uid(stream: &tokio::net::UnixStream) -> io::Result<u32> {
    use std::os::fd::AsRawFd;
    let (mut uid, mut gid) = (0, 0);
    // SAFETY: the stream has a live descriptor and the output pointers are valid.
    if unsafe { libc::getpeereid(stream.as_raw_fd(), &mut uid, &mut gid) } == 0 {
        Ok(uid)
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(target_os = "linux")]
fn peer_uid(stream: &tokio::net::UnixStream) -> io::Result<u32> {
    use std::os::fd::AsRawFd;
    let mut peer = std::mem::MaybeUninit::<libc::ucred>::uninit();
    let mut len = size_of::<libc::ucred>() as libc::socklen_t;
    // SAFETY: getsockopt fills a buffer sized for the SO_PEERCRED structure.
    let result = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            peer.as_mut_ptr().cast(),
            &mut len,
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    if len as usize != size_of::<libc::ucred>() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid SO_PEERCRED size",
        ));
    }
    // SAFETY: getsockopt succeeded and returned the full structure.
    Ok(unsafe { peer.assume_init() }.uid)
}

#[cfg(all(unix, not(any(target_os = "macos", target_os = "linux"))))]
fn peer_uid(stream: &tokio::net::UnixStream) -> io::Result<u32> {
    Ok(stream.peer_cred()?.uid())
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Hello {
    bearer_token: String,
    request: CoreHandshakeRequest,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    shell_services_version: Option<u32>,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", content = "payload", rename_all = "kebab-case")]
enum HandshakeFrame {
    Hello(Hello),
    Welcome(CoreHandshakeResponse),
    Rejected(CoreError),
}

pub struct ConnectedCore {
    pub handshake: CoreHandshakeResponse,
    pub peer: RpcPeer,
}

impl Drop for ConnectedCore {
    fn drop(&mut self) {
        self.peer.close();
    }
}

/// Connect to a trusted endpoint. Providing a reverse handler registers this
/// MainWindow connection as the sole shell-services responder.
pub async fn connect(
    paths: &EndpointPaths,
    token: &BearerToken,
    request: CoreHandshakeRequest,
    reverse: Option<Arc<dyn RpcHandler>>,
) -> CoreResult<ConnectedCore> {
    tokio::time::timeout(HANDSHAKE_TIMEOUT, async {
        #[cfg(unix)]
        let stream = {
            use std::os::unix::fs::PermissionsExt;
            socket_identity(&paths.socket).map_err(io_error)?;
            if fs::symlink_metadata(&paths.socket)
                .map_err(io_error)?
                .permissions()
                .mode()
                & 0o7777
                != 0o600
            {
                return Err(io_error(files::denied("expected a 0600 Unix socket")));
            }
            let stream = tokio::net::UnixStream::connect(&paths.socket)
                .await
                .map_err(io_error)?;
            verify_peer_uid(&stream).map_err(io_error)?;
            stream
        };
        #[cfg(windows)]
        let stream = {
            use std::os::windows::io::AsRawHandle;
            use tokio::net::windows::named_pipe::ClientOptions;
            let stream = loop {
                // SECURITY_IDENTIFICATION prevents the server from impersonating this client.
                match ClientOptions::new()
                    .security_qos_flags(0x0001_0000)
                    .open(&paths.socket)
                {
                    Ok(stream) => break stream,
                    Err(error) if error.raw_os_error() == Some(231) => {
                        tokio::time::sleep(Duration::from_millis(10)).await
                    }
                    Err(error) => return Err(io_error(error)),
                }
            };
            crate::windows::verify_owner_only(stream.as_raw_handle()).map_err(io_error)?;
            stream
        };
        connect_stream(stream, token, request, reverse).await
    })
    .await
    .map_err(|_| timeout_error())?
}

pub(crate) async fn connect_stream<S>(
    stream: S,
    token: &BearerToken,
    request: CoreHandshakeRequest,
    reverse: Option<Arc<dyn RpcHandler>>,
) -> CoreResult<ConnectedCore>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let (read, mut write) = tokio::io::split(stream);
    let mut read = mux::NdjsonReader::new(read);
    let protocol_version = request.protocol_version;
    mux::write_frame(
        &mut write,
        &HandshakeFrame::Hello(Hello {
            bearer_token: token.to_hex(),
            request,
            shell_services_version: reverse.as_ref().map(|_| SHELL_SERVICES_VERSION),
        }),
    )
    .await
    .map_err(io_error)?;
    let handshake = match read.frame().await.map_err(io_error)? {
        Some(HandshakeFrame::Welcome(response))
            if response.protocol_version == protocol_version =>
        {
            response
        }
        Some(HandshakeFrame::Rejected(error)) => return Err(error),
        _ => {
            return Err(CoreError::new(
                ErrorCode::ProtocolError,
                "invalid core handshake response",
            ));
        }
    };
    let (peer, driver) = mux::channel();
    tokio::spawn(driver.run(read, write, reverse, None));
    Ok(ConnectedCore { handshake, peer })
}

pub(crate) async fn serve_peer(
    stream: ServerStream,
    credentials: Arc<Credentials>,
    lifecycle: Lifecycle,
    router: Arc<Router>,
    shell: ShellServicesClient,
) -> CoreResult<()> {
    let (read, mut write) = tokio::io::split(stream);
    let mut read = mux::NdjsonReader::new(read);
    let (peer, driver) = mux::channel();
    let (session, registration) = tokio::time::timeout(HANDSHAKE_TIMEOUT, async {
        let verdict = async {
            let Some(HandshakeFrame::Hello(hello)) = read.frame().await.map_err(io_error)? else {
                return Err(CoreError::new(
                    ErrorCode::ProtocolError,
                    "hello frame required",
                ));
            };
            let role = hello.request.window_capability;
            if !credentials.permits(&hello.bearer_token, role) {
                return Err(CoreError::new(
                    ErrorCode::Unauthorized,
                    "invalid core bearer",
                ));
            }
            let (session, response) = lifecycle.accept_session(hello.request)?;
            let registration = match hello.shell_services_version {
                Some(_) if role != WindowCapability::MainWindow => {
                    return Err(CoreError::forbidden("shell services require MainWindow"));
                }
                Some(version) => Some(shell.register(version, peer)?),
                None => None,
            };
            Ok((session, response, registration))
        }
        .await;
        match verdict {
            Ok((session, response, registration)) => {
                mux::write_frame(&mut write, &HandshakeFrame::Welcome(response))
                    .await
                    .map_err(io_error)?;
                Ok((session, registration))
            }
            Err(error) => {
                let _ =
                    mux::write_frame(&mut write, &HandshakeFrame::Rejected(error.clone())).await;
                Err(error)
            }
        }
    })
    .await
    .map_err(|_| timeout_error())??;
    let _registration = registration;
    let handler = Arc::new(SessionRouter {
        router,
        session: session.clone(),
    });
    driver
        .run(read, write, Some(handler), Some(session))
        .await
        .map_err(io_error)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_pipe_hash_matches_launcher_for_drive_and_unc_paths() {
        for (path, expected) in [
            (
                r"\\?\C:\Users\Alice\ELO\core-runtime",
                "17fedecedaf9a0061e72e3f2690c5f5e",
            ),
            (
                r"C:\Users\Alice\ELO\core-runtime",
                "17fedecedaf9a0061e72e3f2690c5f5e",
            ),
            (
                "c:/users/alice/elo/core-runtime",
                "17fedecedaf9a0061e72e3f2690c5f5e",
            ),
            (
                r"\\?\UNC\Server\Share\ELO\core-runtime",
                "7ce9a2e6a797678bd045ef6f3ca49bcf",
            ),
            (
                r"\\Server\Share\ELO\core-runtime",
                "7ce9a2e6a797678bd045ef6f3ca49bcf",
            ),
            (
                "//server/share/elo/core-runtime",
                "7ce9a2e6a797678bd045ef6f3ca49bcf",
            ),
        ] {
            let identity = windows_pipe_identity(path);
            let digest = Sha256::digest(identity.as_bytes());
            assert_eq!(hex::encode(&digest[..16]), expected, "{path}");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn kernel_peer_credentials_are_checked_against_expected_uid() {
        let (a, b) = tokio::net::UnixStream::pair().unwrap();
        let expected = files::uid();
        assert_eq!(peer_uid(&a).unwrap(), expected);
        assert_eq!(peer_uid(&b).unwrap(), expected);
        verify_peer_uid(&a).unwrap();
        assert_eq!(
            check_uid(peer_uid(&a).unwrap(), expected ^ 1)
                .unwrap_err()
                .kind(),
            io::ErrorKind::PermissionDenied
        );
    }
}
