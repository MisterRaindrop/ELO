//! Authenticate the local endpoint before exposing any roster identity.
use std::{io, os::fd::AsRawFd};
use tokio::{io::AsyncWriteExt, net::UnixStream};

use crate::{Result, Wire};

#[cfg(target_os = "linux")]
fn peer_uid(stream: &UnixStream) -> io::Result<libc::uid_t> {
    let mut peer = libc::ucred {
        pid: 0,
        uid: 0,
        gid: 0,
    };
    let mut len = size_of::<libc::ucred>() as libc::socklen_t;
    // SAFETY: stream owns the fd and both pointers are valid for the indicated size.
    let rc = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&raw mut peer).cast(),
            &mut len,
        )
    };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }
    if len as usize != size_of::<libc::ucred>() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "short SO_PEERCRED",
        ));
    }
    Ok(peer.uid)
}

#[cfg(any(
    target_vendor = "apple",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd",
    target_os = "dragonfly",
))]
fn peer_uid(stream: &UnixStream) -> io::Result<libc::uid_t> {
    let (mut uid, mut gid) = (0, 0);
    // SAFETY: stream owns the fd and both output pointers are valid.
    if unsafe { libc::getpeereid(stream.as_raw_fd(), &mut uid, &mut gid) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(uid)
}

pub(super) async fn prepare(
    mut stream: UnixStream,
    expected_uid: libc::uid_t,
    preamble: &[u8],
) -> Result<Wire> {
    if peer_uid(&stream)? != expected_uid {
        return Err("wrong elo-core peer UID".into());
    }
    stream.write_all(preamble).await?;
    stream.flush().await?;
    Ok(Box::new(stream))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;

    #[tokio::test]
    async fn wrong_uid_closes_socket_before_disclosing_preamble() {
        let (stream, mut peer) = UnixStream::pair().unwrap();
        let uid = unsafe { libc::geteuid() };
        assert_eq!(peer_uid(&stream).unwrap(), uid);
        assert!(prepare(stream, uid.wrapping_add(1), b"ELOU").await.is_err());
        assert_eq!(peer.read(&mut [0]).await.unwrap(), 0);
    }
}
