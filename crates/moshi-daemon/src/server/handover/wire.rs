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
#[repr(align(16))]
struct Control([u8; 128]);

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
        let mut control = Control([0; 128]);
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
        self.socket.set_read_timeout(Some(self.remaining()?))?;
        #[cfg(target_os = "linux")]
        let flags = libc::MSG_CMSG_CLOEXEC;
        #[cfg(not(target_os = "linux"))]
        let flags = 0;
        let mut byte = 0u8;
        let mut iov = libc::iovec {
            iov_base: (&raw mut byte).cast(),
            iov_len: 1,
        };
        let mut control = Control([0; 128]);
        let mut files = Vec::new();
        let mut valid = true;
        // SAFETY: recvmsg initializes the ancillary records within the supplied
        // buffer. Walk kernel-produced headers only and take ownership of *all*
        // delivered rights, including on truncation or an unexpected fd count.
        unsafe {
            let mut msg: libc::msghdr = std::mem::zeroed();
            msg.msg_iov = &mut iov;
            msg.msg_iovlen = 1;
            msg.msg_control = control.0.as_mut_ptr().cast();
            msg.msg_controllen = control.0.len() as _;
            let n = libc::recvmsg(self.socket.as_raw_fd(), &mut msg, flags);
            if n < 0 {
                return Err(io::Error::last_os_error());
            }
            valid &=
                n == 1 && byte == 1 && msg.msg_flags & (libc::MSG_CTRUNC | libc::MSG_TRUNC) == 0;
            let mut header = libc::CMSG_FIRSTHDR(&msg);
            while !header.is_null() {
                if (*header).cmsg_level == libc::SOL_SOCKET
                    && (*header).cmsg_type == libc::SCM_RIGHTS
                {
                    let size = (*header).cmsg_len as usize - libc::CMSG_LEN(0) as usize;
                    let data = libc::CMSG_DATA(header).cast::<RawFd>();
                    for i in 0..size / size_of::<RawFd>() {
                        let fd = ptr::read_unaligned(data.add(i));
                        let file = File::from_raw_fd(fd);
                        #[cfg(not(target_os = "linux"))]
                        {
                            valid &= libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) != -1;
                        }
                        files.push(file);
                    }
                } else {
                    valid = false;
                }
                header = libc::CMSG_NXTHDR(&msg, header);
            }
        }
        if !valid || files.len() != 1 {
            return Err(io::Error::other("invalid PTY descriptor frame"));
        }
        let master = files.pop().unwrap();
        let fd = master.as_raw_fd();
        // SAFETY: the owned file is live for both calls.
        if unsafe {
            libc::isatty(fd) != 1 || libc::fcntl(fd, libc::F_SETFL, libc::O_NONBLOCK) == -1
        } {
            return Err(io::Error::other("invalid handover PTY"));
        }
        Ok(master)
    }
}
