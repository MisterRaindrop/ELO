use super::{
    EndpointListener, Paths, PeerStream, PidFile, PublishError,
    files::{atomic, ensure_dir, exclusive, random_hex, read_private, remove_if},
    trust_socket_path,
};
use crate::history::owner::pid_missing;
use crate::protocol::Identity;
use std::fs;
use std::io;
use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
use std::path::Path;

pub struct Endpoint {
    pub listener: EndpointListener,
    paths: Paths,
    record: PidFile,
    pub token: String,
    inode: (u64, u64),
}

pub(crate) fn socket_inode(path: &Path) -> io::Result<(u64, u64)> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.file_type().is_socket() {
        return Err(io::Error::other("endpoint entry is not a socket"));
    }
    Ok((meta.dev(), meta.ino()))
}

// Bound the wait so shutdown can join the listener even with no clients.
pub(crate) fn wait_for_client(listener: &EndpointListener) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    let mut fd = libc::pollfd {
        fd: listener.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    // SAFETY: the borrowed listener stays open throughout poll.
    if unsafe { libc::poll(&mut fd, 1, 250) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn probe_dead(path: &Path) -> Result<(), PublishError> {
    match connect(
        path,
        std::time::Instant::now() + std::time::Duration::from_millis(500),
    ) {
        Ok(_) => Err(PublishError::Unavailable("occupied")),
        Err(e)
            if matches!(
                e.kind(),
                io::ErrorKind::ConnectionRefused | io::ErrorKind::NotFound
            ) =>
        {
            Ok(())
        }
        Err(_) => Err(PublishError::Unavailable("inconclusive")),
    }
}

fn lock_publication(runtime: &Path) -> Result<fs::File, PublishError> {
    use std::os::fd::AsRawFd;
    use std::time::{Duration, Instant};
    let dir = fs::File::open(runtime)?;
    let deadline = Instant::now() + Duration::from_millis(500);
    loop {
        // SAFETY: flock holds an advisory lock on this open directory until
        // the publisher closes it. Node also contends on the canonical names.
        if unsafe { libc::flock(dir.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
            return Ok(dir);
        }
        let error = io::Error::last_os_error();
        match error.kind() {
            io::ErrorKind::Interrupted => continue,
            io::ErrorKind::WouldBlock if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10));
            }
            io::ErrorKind::WouldBlock => return Err(PublishError::Unavailable("inconclusive")),
            _ => return Err(error.into()),
        }
    }
}

impl Endpoint {
    pub fn publish(paths: Paths, identity: &Identity) -> Result<Self, PublishError> {
        ensure_dir(&paths.runtime, true, 0o022)?;
        trust_socket_path(&paths.socket)?;
        let _publication = lock_publication(&paths.runtime)?;
        let token = random_hex(32)?;
        let bind = paths.socket.with_file_name(format!(".p{}", random_hex(5)?));
        let listener = EndpointListener::bind(&bind)?;
        let result = (|| {
            fs::set_permissions(&bind, fs::Permissions::from_mode(0o600))?;
            let inode = socket_inode(&bind)?;
            match fs::hard_link(&bind, &paths.socket) {
                Ok(()) => {}
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                    let before = socket_inode(&paths.socket)
                        .map_err(|_| PublishError::Unavailable("inconclusive"))?;
                    probe_dead(&paths.socket)?;
                    if socket_inode(&paths.socket).ok() != Some(before) {
                        return Err(PublishError::Unavailable("lost"));
                    }
                    probe_dead(&paths.socket)?;
                    fs::rename(&bind, &paths.socket)?;
                }
                Err(e) => return Err(e.into()),
            }
            if socket_inode(&paths.socket).ok() != Some(inode) {
                return Err(PublishError::Unavailable("lost"));
            }
            let record = PidFile::from(identity);
            let bytes = serde_json::to_vec(&record)?;
            if !exclusive(&paths.pid, &bytes)? {
                let old = read_private(&paths.pid, 4096)
                    .map_err(|_| PublishError::Unavailable("inconclusive"))?;
                let old_record: PidFile = serde_json::from_slice(&old)
                    .map_err(|_| PublishError::Unavailable("inconclusive"))?;
                if !pid_missing(old_record.pid) {
                    return Err(PublishError::Unavailable("inconclusive"));
                }
                remove_if(&paths.pid, 4096, |contents, _| contents == old);
                if !exclusive(&paths.pid, &bytes)? {
                    return Err(PublishError::Unavailable("lost"));
                }
            }
            let endpoint = Self {
                listener,
                paths,
                record,
                token,
                inode,
            };
            if !endpoint.owned() {
                return Err(PublishError::Unavailable("lost"));
            }
            atomic(
                &endpoint.paths.token,
                format!("{}\n", endpoint.token).as_bytes(),
            )?;
            endpoint.listener.set_nonblocking(true)?;
            Ok(endpoint)
        })();
        let _ = fs::remove_file(bind);
        result
    }

    pub fn owned(&self) -> bool {
        socket_inode(&self.paths.socket).ok() == Some(self.inode)
            && read_private(&self.paths.pid, 4096)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<PidFile>(&bytes).ok())
                .as_ref()
                == Some(&self.record)
    }

    pub fn lost(&self) -> bool {
        match socket_inode(&self.paths.socket) {
            Ok(inode) if inode != self.inode => return true,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return true,
            _ => {}
        }
        match read_private(&self.paths.pid, 4096) {
            Ok(bytes) => {
                serde_json::from_slice::<PidFile>(&bytes).is_ok_and(|record| record != self.record)
            }
            Err(e) => e.kind() == io::ErrorKind::NotFound,
        }
    }
}

impl Drop for Endpoint {
    fn drop(&mut self) {
        remove_if(&self.paths.token, 4096, |bytes, _| {
            bytes.strip_suffix(b"\n").unwrap_or(bytes) == self.token.as_bytes()
        });
        remove_if(&self.paths.pid, 4096, |bytes, _| {
            serde_json::from_slice::<PidFile>(bytes).is_ok_and(|r| r == self.record)
        });
        // Keep the canonical socket entry. The next publisher proves it dead.
    }
}

// A Unix listener can have a full accept queue. A blocking probe of such a
// listener can hold startup or a complete orphan census indefinitely.
pub fn connect(path: &Path, deadline: std::time::Instant) -> io::Result<PeerStream> {
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStrExt;

    // SAFETY: sockaddr_un is a C struct whose zeroed representation is valid.
    let mut address: libc::sockaddr_un = unsafe { std::mem::zeroed() };
    let bytes = path.as_os_str().as_bytes();
    if bytes.is_empty() || bytes.len() >= address.sun_path.len() || bytes.contains(&0) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid Unix socket path",
        ));
    }
    address.sun_family = libc::AF_UNIX as _;
    for (value, byte) in address.sun_path.iter_mut().zip(bytes) {
        *value = *byte as _;
    }
    let length =
        (std::mem::offset_of!(libc::sockaddr_un, sun_path) + bytes.len() + 1) as libc::socklen_t;
    #[cfg(target_os = "macos")]
    {
        address.sun_len = length as u8;
    }
    #[cfg(target_os = "linux")]
    let kind = libc::SOCK_STREAM | libc::SOCK_CLOEXEC | libc::SOCK_NONBLOCK;
    #[cfg(not(target_os = "linux"))]
    let kind = libc::SOCK_STREAM;

    // SAFETY: socket returns an owned descriptor or -1.
    let fd = unsafe { libc::socket(libc::AF_UNIX, kind, 0) };
    if fd == -1 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: fd is newly opened and unshared.
    let fd = unsafe { OwnedFd::from_raw_fd(fd) };
    #[cfg(not(target_os = "linux"))]
    {
        // SAFETY: fd is valid; these operations only configure its flags.
        if unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) } == -1 {
            return Err(io::Error::last_os_error());
        }
    }
    let stream = PeerStream::from(fd);
    stream.set_nonblocking(true)?;
    // SAFETY: the address is initialized with the length of its Unix pathname.
    let status = unsafe { libc::connect(stream.as_raw_fd(), (&raw const address).cast(), length) };
    if status == -1 {
        let error = io::Error::last_os_error();
        if error.raw_os_error() != Some(libc::EINPROGRESS) {
            return Err(error);
        }
        let mut fd = libc::pollfd {
            fd: stream.as_raw_fd(),
            events: libc::POLLOUT,
            revents: 0,
        };
        loop {
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            let timeout = remaining.as_millis().min(i32::MAX as u128) as i32;
            // SAFETY: one pollfd points to the live stream.
            match unsafe { libc::poll(&mut fd, 1, timeout) } {
                1 => break,
                0 => {
                    return Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "Unix socket connection timed out",
                    ));
                }
                _ if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted => continue,
                _ => return Err(io::Error::last_os_error()),
            }
        }
        if let Some(error) = stream.take_error()? {
            return Err(error);
        }
    }
    stream.set_nonblocking(false)?;
    Ok(stream)
}

pub(crate) fn same_user(socket: &PeerStream) -> bool {
    use std::os::fd::AsRawFd;
    #[cfg(target_os = "linux")]
    {
        let mut cred = libc::ucred {
            pid: 0,
            uid: 0,
            gid: 0,
        };
        let mut len = std::mem::size_of_val(&cred) as libc::socklen_t;
        // SAFETY: the descriptor is live and the output buffer matches SO_PEERCRED.
        unsafe {
            libc::getsockopt(
                socket.as_raw_fd(),
                libc::SOL_SOCKET,
                libc::SO_PEERCRED,
                (&raw mut cred).cast(),
                &mut len,
            ) == 0
                && len as usize == std::mem::size_of_val(&cred)
                && cred.uid == libc::geteuid()
        }
    }
    #[cfg(any(
        target_os = "macos",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd",
        target_os = "dragonfly"
    ))]
    {
        let (mut uid, mut gid) = (0, 0);
        // SAFETY: the descriptor is live and both output pointers are valid.
        unsafe {
            libc::getpeereid(socket.as_raw_fd(), &mut uid, &mut gid) == 0 && uid == libc::geteuid()
        }
    }
    #[cfg(not(any(
        target_os = "linux",
        target_os = "macos",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd",
        target_os = "dragonfly"
    )))]
    {
        let _ = socket;
        false
    }
}
