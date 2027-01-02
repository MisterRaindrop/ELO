//! One descriptor per marker byte. SCM_RIGHTS is never interleaved with a
//! buffered reader: read exactly the preceding frame before calling recvmsg.
use crate::endpoint::{PeerStream, same_user};
use serde::{Serialize, de::DeserializeOwned};
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, RawFd};
use std::ptr;
use std::time::{Duration, Instant};

const MAX_STATE: usize = 256 * 1024 * 1024;
const FD_SIZE: u32 = size_of::<RawFd>() as u32;
// Darwin installs rights before copying out the control data. Truncating
// the copy can hide installed descriptors from userspace. Reserve more
// than the maximum rights in one Darwin or Linux message.
const CONTROL_BYTES: usize = 16 * 1024;
#[repr(align(16))]
struct Control([u8; CONTROL_BYTES]);

pub(super) struct Wire {
    socket: PeerStream,
    pub deadline: Instant,
}

impl Wire {
    pub fn new(socket: PeerStream, deadline: Instant) -> io::Result<Self> {
        if !same_user(&socket) {
            return Err(io::Error::other("handover peer credentials rejected"));
        }
        socket.set_nonblocking(false)?;
        Ok(Self { socket, deadline })
    }

    pub fn remaining(&self) -> io::Result<Duration> {
        self.deadline
            .checked_duration_since(Instant::now())
            .filter(|d| !d.is_zero())
            .ok_or_else(|| io::ErrorKind::TimedOut.into())
    }

    pub fn send(&mut self, data: &[u8]) -> io::Result<()> {
        let mut bytes = data;
        while !bytes.is_empty() {
            self.socket.set_write_timeout(Some(self.remaining()?))?;
            match self.socket.write(bytes)? {
                0 => return Err(io::ErrorKind::WriteZero.into()),
                n => bytes = &bytes[n..],
            }
        }
        Ok(())
    }

    pub fn read(&mut self, mut bytes: &mut [u8]) -> io::Result<()> {
        while !bytes.is_empty() {
            self.socket.set_read_timeout(Some(self.remaining()?))?;
            match self.socket.read(bytes)? {
                0 => return Err(io::ErrorKind::UnexpectedEof.into()),
                n => bytes = &mut bytes[n..],
            }
        }
        Ok(())
    }

    pub fn expect(&mut self, marker: u8) -> io::Result<()> {
        let mut byte = [0];
        self.read(&mut byte)?;
        if byte[0] != marker {
            return Err(io::Error::other("unexpected handover phase"));
        }
        Ok(())
    }

    pub fn send_json(&mut self, value: &impl Serialize) -> io::Result<()> {
        let bytes = serde_json::to_vec(value)?;
        if bytes.len() > MAX_STATE {
            return Err(io::Error::other("handover state exceeds limit"));
        }
        self.send(&(bytes.len() as u32).to_be_bytes())?;
        self.send(&bytes)
    }

    pub fn receive<T: DeserializeOwned>(&mut self) -> io::Result<T> {
        let mut len = [0; 4];
        self.read(&mut len)?;
        let size = u32::from_be_bytes(len) as usize;
        if size > MAX_STATE {
            return Err(io::Error::other("handover frame exceeds limit"));
        }
        let mut bytes = vec![0; size];
        self.read(&mut bytes)?;
        Ok(serde_json::from_slice(&bytes)?)
    }

    pub fn send_fd(&self, master: &File) -> io::Result<()> {
        self.socket.set_write_timeout(Some(self.remaining()?))?;
        let mut byte = 1u8;
        let mut iov = libc::iovec {
            iov_base: (&raw mut byte).cast(),
            iov_len: 1,
        };
        let mut control = Control([0; CONTROL_BYTES]);
        // SAFETY: all pointed-to storage lives through sendmsg. The aligned
        // buffer holds one complete cmsghdr and one possibly unaligned int.
        let n = unsafe {
            let mut msg: libc::msghdr = std::mem::zeroed();
            msg.msg_iov = &mut iov;
            msg.msg_iovlen = 1;
            msg.msg_control = control.0.as_mut_ptr().cast();
            let space = libc::CMSG_SPACE(FD_SIZE);
            assert!(space as usize <= control.0.len());
            msg.msg_controllen = space as _;
            let header = libc::CMSG_FIRSTHDR(&msg);
            (*header).cmsg_level = libc::SOL_SOCKET;
            (*header).cmsg_type = libc::SCM_RIGHTS;
            (*header).cmsg_len = libc::CMSG_LEN(FD_SIZE) as _;
            ptr::write_unaligned(libc::CMSG_DATA(header).cast(), master.as_raw_fd());
            libc::sendmsg(self.socket.as_raw_fd(), &msg, 0)
        };
        if n != 1 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    pub fn receive_fd(&self) -> io::Result<File> {
        #[cfg(target_os = "linux")]
        let flags = libc::MSG_CMSG_CLOEXEC;
        #[cfg(not(target_os = "linux"))]
        let flags = 0;
        let mut byte = 0u8;
        let mut iov = libc::iovec {
            iov_base: (&raw mut byte).cast(),
            iov_len: 1,
        };
        let mut control = Control([0; CONTROL_BYTES]);
        let master = loop {
            let timeout = self.remaining()?.as_millis().clamp(1, i32::MAX as u128) as i32;
            let mut poll = libc::pollfd {
                fd: self.socket.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            };
            // SAFETY: poll has exactly one initialized entry, owned by this call.
            match unsafe { libc::poll(&mut poll, 1, timeout) } {
                0 => continue,
                -1 => {
                    let error = io::Error::last_os_error();
                    if error.kind() == io::ErrorKind::Interrupted {
                        continue;
                    }
                    return Err(error);
                }
                _ => {}
            }
            #[cfg(not(target_os = "linux"))]
            let _guard = crate::cloexec_guard::receiving();
            // SAFETY: all buffers outlive recvmsg. The fork guard covers only
            // the nonblocking receive and securing every installed descriptor.
            unsafe {
                let mut msg: libc::msghdr = std::mem::zeroed();
                msg.msg_iov = &mut iov;
                msg.msg_iovlen = 1;
                msg.msg_control = control.0.as_mut_ptr().cast();
                msg.msg_controllen = control.0.len() as _;
                let n = libc::recvmsg(poll.fd, &mut msg, flags | libc::MSG_DONTWAIT);
                if n < 0 {
                    let error = io::Error::last_os_error();
                    if matches!(
                        error.kind(),
                        io::ErrorKind::Interrupted | io::ErrorKind::WouldBlock
                    ) {
                        continue;
                    }
                    return Err(error);
                }
                break take_rights(
                    &control,
                    msg.msg_controllen as usize,
                    msg.msg_flags,
                    n == 1 && byte == 1,
                )?;
            }
        };
        let fd = master.as_raw_fd();
        // SAFETY: the owned file is live for all three calls.
        if unsafe {
            let old = libc::fcntl(fd, libc::F_GETFL);
            old < 0
                || libc::isatty(fd) != 1
                || libc::fcntl(fd, libc::F_SETFL, old | libc::O_NONBLOCK) == -1
        } {
            return Err(io::Error::other("invalid handover PTY"));
        }
        Ok(master)
    }
}

// SAFETY: each complete SCM_RIGHTS integer within the returned range must
// represent a distinct descriptor whose ownership is transferred to this call.
unsafe fn take_rights(control: &Control, len: usize, flags: i32, marker: bool) -> io::Result<File> {
    let mut valid =
        marker && len <= control.0.len() && flags & (libc::MSG_CTRUNC | libc::MSG_TRUNC) == 0;
    let mut data = &control.0[..len.min(control.0.len())];
    let mut files = Vec::new();
    let base = unsafe { libc::CMSG_LEN(0) } as usize;
    while data.len() >= base.max(size_of::<libc::cmsghdr>()) {
        // On Darwin a truncated header can *still* advertise its original
        // cmsg_len. Never use CMSG_NXTHDR or offset outside the returned slice.
        let header = unsafe { ptr::read_unaligned(data.as_ptr().cast::<libc::cmsghdr>()) };
        let declared = header.cmsg_len as usize;
        let Some(size) = declared.checked_sub(base) else {
            valid = false;
            break;
        };
        let available = &data[base..declared.min(data.len())];
        valid &= declared <= data.len() && size % size_of::<RawFd>() == 0;
        if header.cmsg_level == libc::SOL_SOCKET && header.cmsg_type == libc::SCM_RIGHTS {
            for &chunk in available.as_chunks::<{ size_of::<RawFd>() }>().0 {
                let fd = RawFd::from_ne_bytes(chunk);
                // SAFETY: the caller passes newly received, owned descriptors.
                let file = unsafe { File::from_raw_fd(fd) };
                #[cfg(not(target_os = "linux"))]
                {
                    valid &= unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } != -1;
                }
                files.push(file);
            }
        } else {
            valid = false;
        }
        if declared >= data.len() {
            break;
        }
        // At this point size is bounded by the actual control buffer.
        let step = unsafe { libc::CMSG_SPACE(size as u32) } as usize;
        if step >= data.len() {
            break;
        }
        data = &data[step..];
    }
    if !valid || files.len() != 1 {
        return Err(io::Error::other("invalid PTY descriptor frame"));
    }
    Ok(files.pop().unwrap())
}

#[cfg(test)]
#[test]
fn oversized_rights_close_only_complete_delivered_descriptors() {
    use std::os::{fd::IntoRawFd, unix::net::UnixStream};
    for flags in [0, libc::MSG_TRUNC, libc::MSG_CTRUNC] {
        let mut control = Control([0; CONTROL_BYTES]);
        let (owned, mut peer) = UnixStream::pair().unwrap();
        let (sentinel, mut other) = UnixStream::pair().unwrap();
        let base = unsafe { libc::CMSG_LEN(0) } as usize;
        unsafe {
            let h = control.0.as_mut_ptr().cast::<libc::cmsghdr>();
            (*h).cmsg_len = 65535;
            (*h).cmsg_level = libc::SOL_SOCKET;
            (*h).cmsg_type = libc::SCM_RIGHTS;
            control.0[base..base + 4].copy_from_slice(&owned.into_raw_fd().to_ne_bytes());
            control.0[base + 4..base + 8].copy_from_slice(&sentinel.as_raw_fd().to_ne_bytes());
            assert!(take_rights(&control, base + 7, flags, true).is_err());
        }
        peer.set_nonblocking(true).unwrap();
        assert_eq!(peer.read(&mut [0]).unwrap(), 0);
        other.write_all(b"x").unwrap();
        drop(sentinel);
    }
}

#[cfg(test)]
#[test]
fn truncated_second_header_owns_only_the_received_rights() {
    use std::os::{fd::IntoRawFd, unix::net::UnixStream};
    let mut control = Control([0; CONTROL_BYTES]);
    let mut peers = Vec::new();
    let step = unsafe { libc::CMSG_SPACE(FD_SIZE) } as usize;
    let base = unsafe { libc::CMSG_LEN(0) } as usize;
    for offset in [0, step] {
        let (owned, peer) = UnixStream::pair().unwrap();
        peers.push(peer);
        // SAFETY: a complete header and one owned descriptor fit at each
        // offset. The second header describes bytes the kernel truncated.
        unsafe {
            let h = control.0.as_mut_ptr().add(offset).cast::<libc::cmsghdr>();
            (*h).cmsg_len = if offset == 0 {
                libc::CMSG_LEN(FD_SIZE) as _
            } else {
                65535
            };
            (*h).cmsg_level = libc::SOL_SOCKET;
            (*h).cmsg_type = libc::SCM_RIGHTS;
        }
        control.0[offset + base..offset + base + size_of::<RawFd>()]
            .copy_from_slice(&owned.into_raw_fd().to_ne_bytes());
    }
    let len = step + base + size_of::<RawFd>();
    assert!(unsafe { take_rights(&control, len, libc::MSG_CTRUNC, true) }.is_err());
    for mut peer in peers {
        peer.set_nonblocking(true).unwrap();
        assert_eq!(peer.read(&mut [0]).unwrap(), 0);
    }
}

#[cfg(test)]
#[test]
fn many_rights_leave_the_descriptor_table_unchanged() {
    use std::os::unix::net::UnixStream;
    // Isolate the FD table from concurrent tests opening files.
    const CHILD: &str = "MOSHI_TEST_FD_TABLE";
    if std::env::var_os(CHILD).is_none() {
        let mut command = std::process::Command::new(std::env::current_exe().unwrap());
        command
            .args([
                "--exact",
                concat!(
                    module_path!(),
                    "::many_rights_leave_the_descriptor_table_unchanged"
                )
                .split_once("::")
                .unwrap()
                .1,
            ])
            .env(CHILD, "1");
        assert!(
            crate::cloexec_guard::spawn(&mut command)
                .unwrap()
                .wait()
                .unwrap()
                .success()
        );
        return;
    }
    let (sender, receiver) = UnixStream::pair().unwrap();
    let wire = Wire::new(receiver, Instant::now() + Duration::from_secs(2)).unwrap();
    let open = || -> Vec<_> {
        #[cfg(target_os = "macos")]
        let path = "/dev/fd";
        #[cfg(target_os = "linux")]
        let path = "/proc/self/fd";
        let mut fds: Vec<_> = std::fs::read_dir(path)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        fds.sort();
        fds
    };
    let mut control = Control([0; CONTROL_BYTES]);
    let mut byte = 1u8;
    let mut iov = libc::iovec {
        iov_base: (&raw mut byte).cast(),
        iov_len: 1,
    };
    let count = 48;
    // SAFETY: the aligned buffer has space for all 48 descriptors. sendmsg
    // duplicates the open sender fd and does not consume it.
    unsafe {
        let mut msg: libc::msghdr = std::mem::zeroed();
        msg.msg_iov = &mut iov;
        msg.msg_iovlen = 1;
        msg.msg_control = control.0.as_mut_ptr().cast();
        msg.msg_controllen = libc::CMSG_SPACE(FD_SIZE * count) as _;
        let h = libc::CMSG_FIRSTHDR(&msg);
        (*h).cmsg_level = libc::SOL_SOCKET;
        (*h).cmsg_type = libc::SCM_RIGHTS;
        (*h).cmsg_len = libc::CMSG_LEN(FD_SIZE * count) as _;
        for i in 0..count {
            ptr::write_unaligned(
                libc::CMSG_DATA(h).cast::<RawFd>().add(i as usize),
                sender.as_raw_fd(),
            );
        }
        assert_eq!(libc::sendmsg(sender.as_raw_fd(), &msg, 0), 1);
    }
    let before = open();
    assert_eq!(
        wire.receive_fd().unwrap_err().to_string(),
        "invalid PTY descriptor frame"
    );
    assert_eq!(open(), before);
}

#[cfg(all(test, target_os = "macos"))]
#[test]
fn waiting_for_rights_does_not_block_spawn() {
    let (_sender, receiver) = std::os::unix::net::UnixStream::pair().unwrap();
    let wire = Wire::new(receiver, Instant::now() + Duration::from_secs(2)).unwrap();
    let worker = std::thread::spawn(move || wire.receive_fd());
    std::thread::sleep(Duration::from_millis(50));
    let mut child =
        crate::cloexec_guard::spawn(&mut std::process::Command::new("/usr/bin/true")).unwrap();
    assert!(child.wait().unwrap().success());
    assert!(!worker.is_finished());
    drop(_sender);
    assert!(worker.join().unwrap().is_err());
}
