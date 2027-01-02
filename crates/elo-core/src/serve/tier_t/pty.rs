//! Unix PTY with a controlling terminal and a nonblocking master.
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::process::Stdio;

use tokio::io::{Interest, unix::AsyncFd};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, watch};

use super::terminal::{Action, Control, Output, Request, process_input};

// Only the small system libc ABI used here. The locked elo-core dependency
// graph has no direct Rust libc/PTY dependency.
mod libc {
    use std::ffi::{c_char, c_int, c_void};

    #[cfg(target_env = "musl")]
    type Ioctl = c_int;
    #[cfg(not(target_env = "musl"))]
    type Ioctl = std::ffi::c_ulong;

    #[repr(C)]
    pub struct Winsize(pub u16, pub u16, pub u16, pub u16);

    #[cfg(target_os = "linux")]
    pub const TIOCSCTTY: Ioctl = 0x540e;
    #[cfg(target_os = "linux")]
    pub const TIOCSWINSZ: Ioctl = 0x5414;
    #[cfg(target_os = "linux")]
    pub const O_NONBLOCK: c_int = 0x800;
    #[cfg(not(target_os = "linux"))]
    pub const TIOCSCTTY: Ioctl = 0x20007461;
    #[cfg(not(target_os = "linux"))]
    pub const TIOCSWINSZ: Ioctl = 0x80087467;
    #[cfg(not(target_os = "linux"))]
    pub const O_NONBLOCK: c_int = 4;
    pub const F_SETFD: c_int = 2;
    pub const F_SETFL: c_int = 4;
    pub const FD_CLOEXEC: c_int = 1;

    #[cfg_attr(
        any(
            all(target_os = "linux", not(target_env = "musl")),
            target_os = "freebsd"
        ),
        link(name = "util")
    )]
    unsafe extern "C" {
        pub fn openpty(
            master: *mut c_int,
            slave: *mut c_int,
            name: *mut c_char,
            termios: *const c_void,
            size: *const Winsize,
        ) -> c_int;
        pub fn fcntl(fd: c_int, cmd: c_int, ...) -> c_int;
        pub fn setsid() -> c_int;
        pub fn ioctl(fd: c_int, request: Ioctl, ...) -> c_int;
    }
}

pub(super) struct Pty {
    master: AsyncFd<File>,
    child: Child,
}

fn check(result: i32) -> io::Result<()> {
    if result == -1 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

/// Keep the gateway's private sidecar configuration out of shells and tmux.
pub(in crate::serve) fn terminal_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut command = Command::new(program);
    for key in [
        "ELO_CHAT_HOST_SOCKET",
        "ELO_CHAT_HOST_SCRIPT",
        "ELO_CHAT_HOST_NODE",
        "ELO_CHAT_HOST_DIR",
    ] {
        command.env_remove(key);
    }
    command
}

impl Pty {
    fn command(tmux: Option<&str>) -> Command {
        let mut command = if let Some(name) = tmux {
            let mut cmd = terminal_command("tmux");
            cmd.env_remove("TMUX")
                .args(["attach-session", "-t", &format!("={name}")]);
            cmd
        } else {
            let shell = std::env::var_os("SHELL")
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "/bin/sh".into());
            let mut cmd = terminal_command(shell);
            cmd.args(["-il"]);
            cmd
        };
        if let Some(home) = std::env::home_dir() {
            command.current_dir(home);
        }
        command
    }

    pub fn open(tmux: Option<&str>, (cols, rows): (u16, u16)) -> io::Result<Self> {
        let mut command = Self::command(tmux);
        let mut master = -1;
        let mut slave = -1;
        let size = libc::Winsize(rows, cols, 0, 0);
        // SAFETY: openpty initializes both owned descriptors on success. The
        // null optional arguments request system defaults and no pathname.
        let (master, slave) = unsafe {
            check(libc::openpty(
                &mut master,
                &mut slave,
                std::ptr::null_mut(),
                std::ptr::null(),
                &size,
            ))?;
            (File::from_raw_fd(master), File::from_raw_fd(slave))
        };
        // SAFETY: both fds remain live, these flags take integer arguments.
        unsafe {
            for fd in [&master, &slave] {
                check(libc::fcntl(fd.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC))?;
            }
            check(libc::fcntl(
                master.as_raw_fd(),
                libc::F_SETFL,
                libc::O_NONBLOCK,
            ))?;
        }
        // SAFETY: AsyncFd owns this File exclusively until deregistration.
        let master = unsafe { AsyncFd::register(master)? };
        command
            .env("TERM", "xterm-256color")
            .kill_on_drop(true)
            .stdin(Stdio::from(slave.try_clone()?))
            .stdout(Stdio::from(slave.try_clone()?))
            .stderr(Stdio::from(slave));
        // SAFETY: post-fork only async-signal-safe calls; stdin is the slave.
        unsafe {
            command.pre_exec(|| {
                check(libc::setsid())?;
                check(libc::ioctl(0, libc::TIOCSCTTY, 0))
            });
        }
        Ok(Self {
            master,
            child: command.spawn()?,
        })
    }

    pub async fn run(
        mut self,
        input: mpsc::Receiver<Request>,
        output: &watch::Sender<Output>,
    ) -> io::Result<i32> {
        let read = async {
            let mut buf = [0; 16384];
            loop {
                match self
                    .master
                    .async_io(Interest::READABLE, |mut file| file.read(&mut buf))
                    .await
                {
                    Ok(0) => break,
                    // Linux PTY masters report EIO when the last slave closes.
                    Err(e) if e.raw_os_error() == Some(5) => break,
                    Err(e) => return Err(e),
                    Ok(n) => output.send_modify(|out| out.push(&buf[..n])),
                }
            }
            Ok(self.child.wait().await?.code().unwrap_or(-1))
        };
        tokio::select! {
            result = read => result,
            result = process_input(&self.master, input, output) => result,
        }
    }
}

#[test]
fn shell_and_tmux_remove_private_chat_host_overrides() {
    for target in [None, Some("test")] {
        let command = Pty::command(target);
        for key in [
            "ELO_CHAT_HOST_SOCKET",
            "ELO_CHAT_HOST_SCRIPT",
            "ELO_CHAT_HOST_NODE",
            "ELO_CHAT_HOST_DIR",
        ] {
            assert!(
                command
                    .as_std()
                    .get_envs()
                    .any(|(name, value)| name == key && value.is_none()),
                "{target:?} must remove {key}"
            );
        }
    }
}

impl Control for &AsyncFd<File> {
    async fn apply(&mut self, action: &Action) -> io::Result<()> {
        match action {
            Action::Write(data) => {
                let mut bytes = data.as_bytes();
                while !bytes.is_empty() {
                    let n = self
                        .async_io(Interest::WRITABLE, |mut file| file.write(bytes))
                        .await?;
                    if n == 0 {
                        return Err(io::ErrorKind::WriteZero.into());
                    }
                    bytes = &bytes[n..];
                }
                Ok(())
            }
            Action::Resize((cols, rows)) => {
                let size = libc::Winsize(*rows, *cols, 0, 0);
                // SAFETY: size has the C winsize layout and the master is live.
                check(unsafe { libc::ioctl(self.as_raw_fd(), libc::TIOCSWINSZ, &size) })
            }
        }
    }
}
