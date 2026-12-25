use super::direct_exec::DirectExec;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Child, Command, Stdio};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicUsize, Ordering},
    mpsc::{self, SyncSender},
};
use std::time::{Duration, Instant};

// POLLIN/HUP wake immediately. Check waitpid as a fallback when a descendant
// inherited the slave after the session leader exited.
const CHILD_CHECK_MS: i32 = 500;
const MAX_INPUT_BYTES: usize = 16 * 1024 * 1024;

pub struct Pty {
    master: File,
    input: SyncSender<Vec<u8>>,
    input_bytes: Arc<AtomicUsize>,
    stopped: Arc<AtomicBool>,
    process: Arc<Mutex<ProcessGroup>>,
    pub pid: u32,
}

pub struct Reader {
    master: File,
    child: Child,
    stopped: Arc<AtomicBool>,
    process: Arc<Mutex<ProcessGroup>>,
    ephemeral: bool,
}

#[derive(Default)]
struct ProcessGroup {
    reaped: bool,
    foreground: Option<i32>,
}

impl Pty {
    pub fn spawn(command: Command, cols: u16, rows: u16) -> io::Result<(Self, Reader)> {
        Self::spawn_with(command, cols, rows, None)
    }

    pub fn spawn_direct(command: Command, cols: u16, rows: u16) -> io::Result<(Self, Reader)> {
        let exec = DirectExec::new(&command)?;
        Self::spawn_with(command, cols, rows, Some(exec))
    }

    fn spawn_with(
        mut command: Command,
        cols: u16,
        rows: u16,
        direct: Option<DirectExec>,
    ) -> io::Result<(Self, Reader)> {
        let ephemeral = direct.is_some();
        let size = rustix_openpty::rustix::termios::Winsize {
            ws_row: rows,
            ws_col: cols,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        let pair = rustix_openpty::openpty(None, Some(&size))?;
        let master = File::from(pair.controller);
        let slave = File::from(pair.user);
        // Use non-blocking I/O so a full input buffer can never delay shutdown.
        // SAFETY: master remains open and F_SETFL only changes status flags.
        if unsafe { libc::fcntl(master.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK) } == -1 {
            return Err(io::Error::last_os_error());
        }
        let mut write_master = master.try_clone()?;
        let read_master = master.try_clone()?;
        command
            .stdin(Stdio::from(slave.try_clone()?))
            .stdout(Stdio::from(slave.try_clone()?))
            .stderr(Stdio::from(slave));
        // SAFETY: only async-signal-safe calls in the post-fork child; stdin has
        // already been redirected to the slave by std::process.
        unsafe {
            command.pre_exec(move || {
                if libc::setsid() == -1 || libc::ioctl(0, libc::TIOCSCTTY as _, 0) == -1 {
                    return Err(io::Error::last_os_error());
                }
                for signal in [
                    libc::SIGHUP,
                    libc::SIGINT,
                    libc::SIGTERM,
                    libc::SIGPIPE,
                    libc::SIGQUIT,
                ] {
                    libc::signal(signal, libc::SIG_DFL);
                }
                direct.as_ref().map_or(Ok(()), DirectExec::exec)
            });
        }
        let stopped = Arc::new(AtomicBool::new(false));
        let process = Arc::new(Mutex::new(ProcessGroup::default()));
        let input_bytes = Arc::new(AtomicUsize::new(0));
        let (input, pending) = mpsc::sync_channel::<Vec<u8>>(128);
        let writer_stopped = Arc::clone(&stopped);
        let writer_bytes = Arc::clone(&input_bytes);
        // Reserve the writer before exec so any startup error guarantees that
        // no program ran.
        std::thread::Builder::new()
            .name("pty-write".into())
            .spawn(move || {
                while let Ok(bytes) = pending.recv() {
                    let mut remaining = &bytes[..];
                    while !remaining.is_empty() && !writer_stopped.load(Ordering::Relaxed) {
                        match write_master.write(remaining) {
                            Ok(0) => {
                                writer_stopped.store(true, Ordering::Relaxed);
                                break;
                            }
                            Ok(n) => remaining = &remaining[n..],
                            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                                let _ = poll(&write_master, libc::POLLOUT, 50);
                            }
                            Err(_) => {
                                writer_stopped.store(true, Ordering::Relaxed);
                                break;
                            }
                        }
                    }
                    writer_bytes.fetch_sub(bytes.len(), Ordering::Relaxed);
                }
            })?;
        let child = command.spawn()?;
        drop(command);
        let pid = child.id();
        Ok((
            Self {
                master,
                input,
                input_bytes,
                stopped: Arc::clone(&stopped),
                process: Arc::clone(&process),
                pid,
            },
            Reader {
                master: read_master,
                child,
                stopped,
                process,
                ephemeral,
            },
        ))
    }

    pub fn write(&self, bytes: Vec<u8>) -> bool {
        let len = bytes.len();
        if self.stopped.load(Ordering::Relaxed)
            || self.input_bytes.load(Ordering::Relaxed) + len > MAX_INPUT_BYTES
        {
            return false;
        }
        self.input_bytes.fetch_add(len, Ordering::Relaxed);
        if self.input.try_send(bytes).is_err() {
            self.input_bytes.fetch_sub(len, Ordering::Relaxed);
            return false;
        }
        true
    }

    pub fn resize(&self, cols: u16, rows: u16) -> io::Result<()> {
        let size = libc::winsize {
            ws_row: rows,
            ws_col: cols,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        // SAFETY: the master is live and size points to the kernel's winsize layout.
        if unsafe { libc::ioctl(self.master.as_raw_fd(), libc::TIOCSWINSZ, &size) } == -1 {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        }
    }

    pub fn foreground(&self) -> Option<u32> {
        // SAFETY: the master is open for the duration of tcgetpgrp.
        let group = unsafe { libc::tcgetpgrp(self.master.as_raw_fd()) };
        (group > 0).then_some(group as u32)
    }

    pub fn signal(&self, signal: i32) {
        // Serialize signals with waitpid. Once reaped, the PID can be reused.
        let process = self.process.lock().unwrap();
        if process.reaped {
            return;
        }
        let root = self.pid as i32;
        if signal == libc::SIGHUP
            && let Some(group) = self
                .foreground()
                .map(|pid| pid as i32)
                .filter(|group| *group != root && session_id(*group) == root)
        {
            signal_group(group, signal);
        }
        signal_group(root, signal);
    }

    pub fn signal_ephemeral(&self, signal: i32) {
        self.stopped.store(true, Ordering::Relaxed);
        let mut process = self.process.lock().unwrap();
        if !process.reaped {
            process.signal(&self.master, self.pid, signal);
        }
    }
}

impl ProcessGroup {
    fn signal(&mut self, master: &File, pid: u32, signal: i32) {
        let root = pid as i32;
        // SAFETY: the master descriptor remains live throughout the call.
        let foreground = unsafe { libc::tcgetpgrp(master.as_raw_fd()) };
        if let Some(group) = self
            .foreground
            .filter(|&group| group != foreground && session_id(group) == root)
        {
            signal_group(group, signal);
        }
        if foreground != root && foreground > 1 && session_id(foreground) == root {
            signal_group(foreground, signal);
            self.foreground = Some(foreground);
        }
        signal_group(root, signal);
    }
}

impl Drop for Pty {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Relaxed);
    }
}

impl Reader {
    fn try_wait(&mut self) -> io::Result<Option<std::process::ExitStatus>> {
        let mut process = self.process.lock().unwrap();
        let status = self.child.try_wait()?;
        process.reaped = status.is_some();
        Ok(status)
    }

    pub fn run(mut self, mut output: impl FnMut(&[u8])) -> (i32, Option<i32>) {
        let mut bytes = [0; 16 * 1024];
        let mut exited = None;
        let mut drain_deadline = None;
        loop {
            if exited.is_none() {
                match self.try_wait() {
                    Ok(Some(status)) => {
                        exited = Some(status);
                        drain_deadline = Some(Instant::now() + Duration::from_millis(100));
                    }
                    Err(_) => break,
                    Ok(None) => {}
                }
            }
            match self.master.read(&mut bytes) {
                Ok(n) if n > 0 => output(&bytes[..n]),
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                Err(e) if e.kind() == io::ErrorKind::WouldBlock && exited.is_none() => {
                    let _ = poll(&self.master, libc::POLLIN, CHILD_CHECK_MS);
                }
                _ if exited.is_some() => break,
                _ => std::thread::sleep(Duration::from_millis(10)),
            }
            if drain_deadline.is_some_and(|deadline| Instant::now() >= deadline) {
                break;
            }
        }
        self.stopped.store(true, Ordering::Relaxed);
        let status = exited.or_else(|| {
            // The only route here is a wait error. Stop signaling before retrying.
            self.process.lock().unwrap().reaped = true;
            self.child.wait().ok()
        });
        (
            status.and_then(|s| s.code()).unwrap_or(0),
            status.and_then(|s| s.signal()),
        )
    }

    pub fn run_ephemeral(
        mut self,
        mut can_read: impl FnMut() -> bool,
        mut output: impl FnMut(&[u8]),
    ) -> (Option<i64>, Option<i32>) {
        let mut status = None;
        let mut bytes = [0; 16 * 1024];
        loop {
            if status.is_none() {
                match self.observe_exit() {
                    Ok(false) => {}
                    Ok(true) => {
                        self.stopped.store(true, Ordering::Relaxed);
                        status = self.reap_group().ok();
                        if status.is_none() {
                            break;
                        }
                    }
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
            if !can_read() {
                // Keep backpressure while the child runs, but discard unread output on exit
                // so a client that stays paused can still receive the exit event.
                if status.is_some() {
                    break;
                }
                // On macOS, tty_close() blocks an exiting child (P_WEXIT) in ttywait()
                // until unread PTY bytes are drained from the master side. Discard them
                // only once the kernel reports the child is already exiting.
                if self.child_is_exiting() {
                    while matches!(self.master.read(&mut bytes), Ok(n) if n > 0) {}
                }
                std::thread::sleep(Duration::from_millis(10));
                continue;
            }
            match self.master.read(&mut bytes) {
                Ok(n) if n > 0 => output(&bytes[..n]),
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                _ if status.is_some() => break,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    let _ = poll(&self.master, libc::POLLIN, CHILD_CHECK_MS);
                }
                _ => std::thread::sleep(Duration::from_millis(10)),
            }
        }
        (
            status.and_then(|s| s.code()).map(i64::from),
            status.and_then(|s| s.signal()),
        )
    }

    fn observe_exit(&self) -> io::Result<bool> {
        // SAFETY: waitid writes into a valid siginfo_t. With WNOHANG, zero
        // initialization also covers implementations that leave it untouched.
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        if unsafe {
            libc::waitid(
                libc::P_PID,
                self.child.id(),
                &mut info,
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            )
        } == -1
        {
            return Err(io::Error::last_os_error());
        }
        Ok(unsafe { info.si_pid() } != 0)
    }

    #[cfg(target_os = "macos")]
    fn child_is_exiting(&self) -> bool {
        // From macOS <sys/proc_info.h>: process is working its way in exit().
        const PROC_FLAG_INEXIT: u32 = 4;
        let pid = self.child.id() as libc::c_int;
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        // SAFETY: proc_pidinfo writes into a zeroed proc_bsdinfo of exact size.
        let rc = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDTBSDINFO,
                0,
                (&mut info as *mut libc::proc_bsdinfo).cast(),
                size,
            )
        };
        if rc >= size {
            return (info.pbi_flags & PROC_FLAG_INEXIT) != 0;
        }
        // XNU's proc_find() skips processes already in P_WEXIT (e.g. blocked in tty_close),
        // causing proc_pidinfo to return 0 with ESRCH while the unreaped child PID still exists.
        rc <= 0 && io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
    }

    #[cfg(not(target_os = "macos"))]
    fn child_is_exiting(&self) -> bool {
        false
    }

    fn reap_group(&mut self) -> io::Result<std::process::ExitStatus> {
        let mut process = self.process.lock().unwrap();
        if !process.reaped {
            // The unreaped leader pins its PID while we clean up its group.
            process.signal(&self.master, self.child.id(), libc::SIGKILL);
        }
        let status = self.child.wait();
        process.reaped = true;
        status
    }
}

fn poll(file: &File, events: i16, timeout: i32) -> i32 {
    let mut fd = libc::pollfd {
        fd: file.as_raw_fd(),
        events,
        revents: 0,
    };
    // SAFETY: fd points to one pollfd with a live descriptor.
    unsafe { libc::poll(&mut fd, 1, timeout) }
}

fn session_id(pid: i32) -> i32 {
    // SAFETY: getsid is a read-only process lookup.
    unsafe { libc::getsid(pid) }
}

fn signal_group(group: i32, signal: i32) {
    if group > 1 {
        // SAFETY: a negative group addresses the PTY process group, never PID 0 or -1.
        unsafe {
            libc::kill(-group, signal);
        }
    }
}

impl Drop for Reader {
    fn drop(&mut self) {
        if self.ephemeral {
            let _ = self.reap_group();
            return;
        }
        if matches!(self.try_wait(), Ok(None)) {
            // Startup failed before the PTY was handed to its reader thread.
            let _ = self.child.kill();
            self.process.lock().unwrap().reaped = true;
            let _ = self.child.wait();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paused_ephemeral_exit_releases_a_full_pool_slot() {
        use crate::endpoint::Paths;
        use crate::protocol::{self, Identity};
        use crate::server::{Config, Server};
        use serde_json::{Value, json};
        use std::io::BufReader;
        use std::os::unix::net::UnixStream;

        let root = tempfile::tempdir().unwrap();
        let runtime = root.path().to_str().unwrap();
        let server = Server::new(Config {
            home: root.path().into(),
            runtime_argument: runtime.into(),
            shell: None,
            terminal_env: Default::default(),
            paths: Paths::new(runtime, "paused-exit").unwrap(),
            identity: Identity {
                pid: std::process::id(),
                started_at_ms: protocol::now_ms(),
                launch_nonce: "ephemeral-test".into(),
                daemon_version: "paused-exit".into(),
                protocol_version: protocol::VERSION,
                capabilities: protocol::CAPABILITIES,
                engine: "rust",
            },
            token: "test-token".into(),
            restore: false,
            relay_only: false,
            adoption: Duration::from_secs(5),
            history_flush: Duration::from_secs(1),
            agent_check: Duration::from_secs(1),
        });
        let (daemon, peer) = UnixStream::pair().unwrap();
        peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let mut frames = BufReader::new(peer);
        server.accept(daemon);
        protocol::send(
            frames.get_mut(),
            &json!({
                "type": "hello", "version": 1, "token": "test-token",
                "clientId": "owner", "role": "control"
            }),
        )
        .unwrap();
        assert_eq!(
            protocol::read_hello(&mut frames).unwrap().unwrap()["ok"],
            true
        );

        let call = |frames: &mut BufReader<UnixStream>, method: &str, payload: Value| {
            protocol::send(
                frames.get_mut(),
                &json!({"type": method, "id": method, "payload": payload}),
            )
            .unwrap();
            let response = protocol::read_frame(frames).unwrap().unwrap();
            assert_eq!(response["id"], method, "{response}");
            response
        };
        let spec = |request_id: &str, script: &str| {
            json!({
                "executable": "/bin/sh", "args": ["-c", script], "cwd": runtime,
                "cols": 80, "rows": 24, "request_id": request_id,
            })
        };
        for index in 0..63 {
            let payload = spec(&format!("occupy-{index}"), "exec /bin/sleep 30");
            assert_eq!(
                call(&mut frames, "ephemeral_create", payload)["payload"]["status"],
                "Spawned"
            );
        }
        let payload = spec(
            "paused-exit",
            "while [ ! -f child-can-exit ]; do /bin/sleep 0.01; done; printf unread; exit 23",
        );
        let created = call(&mut frames, "ephemeral_create", payload);
        assert_eq!(created["payload"]["status"], "Spawned");
        let id = &created["payload"]["id"];
        assert_eq!(
            call(&mut frames, "ephemeral_pause", json!({"id": id}))["payload"]["paused"],
            true
        );
        let replacement = spec("replacement", "exec /bin/sleep 30");
        assert_eq!(
            call(&mut frames, "ephemeral_create", replacement.clone())["code"],
            "EBUSY"
        );

        std::fs::write(root.path().join("child-can-exit"), []).unwrap();
        let exit = protocol::read_frame(&mut frames).unwrap().unwrap();
        assert_eq!(exit["event"], "ephemeral_exit", "{exit}");
        assert_eq!(exit["sessionId"], *id);
        assert_eq!(exit["code"], 23);
        assert!(exit["signal"].is_null());
        let reply = call(&mut frames, "ephemeral_create", replacement);
        assert_eq!(reply["payload"]["status"], "Spawned", "{reply}");
        server.close();
    }

    #[test]
    fn ephemeral_input_queue_rejects_when_the_child_does_not_read() {
        let mut command = Command::new("/bin/sleep");
        command.arg("30").env_clear();
        let (pty, reader) = Pty::spawn_direct(command, 80, 24).unwrap();
        // Use newlines so canonical-mode PTYs (especially macOS with IMAXBEL) commit bytes
        // into the kernel read queue and deterministically return WouldBlock instead of
        // silently discarding non-newline input past MAX_CANON.
        let chunk = vec![b'\n'; 256 * 1024];
        let accepted = (0..128).take_while(|_| pty.write(chunk.clone())).count();
        assert!(accepted > 0);
        // The writer thread may have one in-flight chunk plus the kernel PTY buffer drained
        // before blocking, so the queue must reject well before all 128 chunks are accepted.
        assert!(
            accepted <= MAX_INPUT_BYTES / chunk.len() + 4 && accepted < 128,
            "expected bounded rejection, got accepted={accepted}"
        );
        pty.signal_ephemeral(libc::SIGKILL);
        assert!(!pty.write(vec![b'x']));
        assert_eq!(
            reader.run_ephemeral(|| true, |_| {}),
            (None, Some(libc::SIGKILL))
        );
    }
}
