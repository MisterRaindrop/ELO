use super::input::MAX_INPUT_BYTES;
use super::{direct_exec::DirectExec, input::Input};
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Child, Command, Stdio};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};

// POLLIN/HUP wake immediately. Check waitpid as a fallback when a descendant
// inherited the slave after the session leader exited.
const CHILD_CHECK_MS: i32 = 500;

pub struct Pty {
    master: File,
    input: Arc<Input>,
    stopped: Arc<AtomicBool>,
    process: Arc<Mutex<ProcessGroup>>,
    pub pid: u32,
    pub(crate) adopted_start: Option<u64>,
    pub(crate) gate: Arc<ReadGate>,
}

pub struct Reader {
    master: File,
    child: Leader,
    gate: Arc<ReadGate>,
    stopped: Arc<AtomicBool>,
    process: Arc<Mutex<ProcessGroup>>,
    ephemeral: bool,
    input: Arc<Input>,
}

enum Leader {
    Owned(Child),
    Detached,
    Adopted {
        pid: u32,
        started_at_ms: Option<u64>,
    },
}

impl Leader {
    fn id(&self) -> u32 {
        match self {
            Self::Owned(child) => child.id(),
            Self::Detached => unreachable!(),
            Self::Adopted { pid, .. } => *pid,
        }
    }

    fn owned(&mut self) -> &mut Child {
        match self {
            Self::Owned(child) => child,
            Self::Detached | Self::Adopted { .. } => {
                unreachable!("adopted leaders cannot be reaped")
            }
        }
    }
}

#[derive(Default, PartialEq, Eq)]
enum ReadState {
    #[default]
    Running,
    Requested,
    Paused,
    Detached,
    Exited,
}

// Acknowledgement is made only between reads, after the entire output callback.
// Keep the thread parked so even resource exhaustion cannot prevent rollback.
#[derive(Default)]
pub(crate) struct ReadGate {
    state: Mutex<ReadState>,
    changed: std::sync::Condvar,
}

impl ReadGate {
    pub fn pause(&self) {
        let mut state = self.state.lock().unwrap();
        if *state == ReadState::Running {
            *state = ReadState::Requested;
        }
    }

    pub fn wait(&self, deadline: Instant) -> io::Result<()> {
        let (state, _) = self
            .changed
            .wait_timeout_while(
                self.state.lock().unwrap(),
                deadline.saturating_duration_since(Instant::now()),
                |state| *state == ReadState::Requested,
            )
            .unwrap();
        if *state != ReadState::Paused {
            return Err(io::Error::other("PTY did not pause"));
        }
        Ok(())
    }

    pub fn release(&self, detach: bool) {
        let mut state = self.state.lock().unwrap();
        if matches!(*state, ReadState::Requested | ReadState::Paused) {
            *state = if detach {
                ReadState::Detached
            } else {
                ReadState::Running
            };
            self.changed.notify_all();
        }
    }

    pub fn detached(&self) -> bool {
        *self.state.lock().unwrap() == ReadState::Detached
    }

    fn proceed(&self) -> bool {
        let mut state = self.state.lock().unwrap();
        if *state == ReadState::Requested {
            *state = ReadState::Paused;
            self.changed.notify_all();
        }
        while *state == ReadState::Paused {
            state = self.changed.wait(state).unwrap();
        }
        *state == ReadState::Running
    }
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
        Self::open(master, ephemeral, None, || {
            crate::cloexec_guard::spawn(&mut command).map(Leader::Owned)
        })
    }

    pub(crate) fn adopt(master: File, pid: u32, stamp: u64) -> io::Result<(Self, Reader)> {
        if pid <= 1 || pid > i32::MAX as u32 || super::process::start_stamp(pid) != Some(stamp) {
            return Err(io::Error::other("PTY leader changed during handover"));
        }
        Self::open(master, false, Some(stamp), || {
            Ok(Leader::Adopted {
                pid,
                started_at_ms: Some(stamp),
            })
        })
    }

    fn open(
        master: File,
        ephemeral: bool,
        adopted_start: Option<u64>,
        launch: impl FnOnce() -> io::Result<Leader>,
    ) -> io::Result<(Self, Reader)> {
        let mut write_master = master.try_clone()?;
        let read_master = master.try_clone()?;
        let gate = Arc::new(ReadGate::default());
        if adopted_start.is_some() {
            gate.pause();
        }
        let stopped = Arc::new(AtomicBool::new(false));
        let process = Arc::new(Mutex::new(ProcessGroup::default()));
        let input = Arc::new(Input::default());
        let writer_stopped = Arc::clone(&stopped);
        let pending = Arc::clone(&input);
        // Reserve the writer before exec so any startup error guarantees that
        // no program ran.
        std::thread::Builder::new()
            .name("pty-write".into())
            .spawn(move || {
                pending.run(|mut remaining| {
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
                    remaining.is_empty()
                });
            })?;
        let child = launch().inspect_err(|_| input.close())?;
        let pid = child.id();
        Ok((
            Self {
                master,
                input: Arc::clone(&input),
                stopped: Arc::clone(&stopped),
                process: Arc::clone(&process),
                pid,
                gate: gate.clone(),
                adopted_start,
            },
            Reader {
                master: read_master,
                child,
                gate,
                stopped,
                process,
                ephemeral,
                input,
            },
        ))
    }

    pub(crate) fn export(&self) -> io::Result<(File, u64)> {
        if self.process.lock().unwrap().reaped {
            return Err(io::Error::other("PTY already reaped"));
        }
        if self.adopted_start.is_none() {
            // Reserve the wait-only worker before the irreversible commit.
            detached_reaper()?;
        }
        let stamp = super::process::start_stamp(self.pid)
            .filter(|stamp| self.adopted_start.is_none_or(|expected| *stamp == expected))
            .ok_or_else(|| io::Error::other("PTY leader unavailable"))?;
        Ok((self.master.try_clone()?, stamp))
    }

    pub(crate) fn drain(&self, deadline: Instant) -> io::Result<()> {
        if !self.input.wait_for_credit(MAX_INPUT_BYTES, deadline) {
            return Err(io::Error::other("PTY input not drained"));
        }
        Ok(())
    }

    fn matches_leader(&self) -> bool {
        self.adopted_start.is_none_or(|stamp| {
            super::process::probe_leader(self.pid, stamp) == super::process::Probe::Alive
        })
    }

    pub(crate) fn input(&self) -> &Arc<Input> {
        &self.input
    }

    pub fn write(&self, bytes: Vec<u8>) -> bool {
        self.input.try_write(bytes).is_ok()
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

    pub fn signal(&self, signal: i32) -> bool {
        // Serialize signals with waitpid. Once reaped, the PID can be reused.
        let process = self.process.lock().unwrap();
        if process.reaped {
            return true;
        }
        let root = self.pid as i32;
        if (signal == libc::SIGHUP || self.adopted_start.is_some())
            && let Some(group) = self
                .foreground()
                .map(|pid| pid as i32)
                .filter(|group| *group != root && session_id(*group) == root)
        {
            if !self.matches_leader() {
                return false;
            }
            signal_group(group, signal);
        }
        self.matches_leader() && signal_group(root, signal)
    }

    pub fn signal_ephemeral(&self, signal: i32) {
        self.stopped.store(true, Ordering::Relaxed);
        self.input.close();
        let mut process = self.process.lock().unwrap();
        if !process.reaped && self.adopted_start.is_none() {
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
        self.input.close();
    }
}

impl Reader {
    fn try_wait(&mut self) -> io::Result<Option<std::process::ExitStatus>> {
        let mut process = self.process.lock().unwrap();
        let status = self.child.owned().try_wait()?;
        process.reaped = status.is_some();
        Ok(status)
    }

    pub fn run(self, output: impl FnMut(&[u8])) -> (i32, Option<i32>) {
        self.run_with_probe(output, super::process::probe_leader)
    }

    fn run_with_probe(
        mut self,
        mut output: impl FnMut(&[u8]),
        mut probe: impl FnMut(u32, u64) -> super::process::Probe,
    ) -> (i32, Option<i32>) {
        let mut bytes = [0; 16 * 1024];
        let mut exited = None;
        let mut drain_deadline = None;
        let mut check = Instant::now();
        let adopted = matches!(self.child, Leader::Adopted { .. });
        let mut eof = false;
        let mut hung_up = false;
        loop {
            if !self.gate.proceed() {
                return (0, None);
            }
            // A live leader can reopen the slave after EOF. Retry the
            // nonblocking master once per leader probe without spinning on HUP.
            if eof && Instant::now() < check {
                std::thread::sleep(check.saturating_duration_since(Instant::now()));
                continue;
            }
            if let Leader::Adopted { pid, started_at_ms } = self.child {
                if Instant::now() >= check && drain_deadline.is_none() {
                    if started_at_ms.is_some_and(|stamp| {
                        probe(pid, stamp) == super::process::Probe::DeadOrReused
                    }) {
                        drain_deadline = Some(Instant::now() + Duration::from_millis(100));
                    }
                    check = Instant::now() + Duration::from_millis(CHILD_CHECK_MS as u64);
                }
            } else if exited.is_none() {
                match self.try_wait() {
                    Ok(Some(status)) => {
                        exited = Some(status);
                        drain_deadline = Some(Instant::now() + Duration::from_millis(100));
                    }
                    Err(_) => break,
                    Ok(None) => {}
                }
            }
            let read = match self.master.read(&mut bytes) {
                // Linux reports a closed slave as EIO, macOS can return zero.
                Err(e) if e.raw_os_error() == Some(libc::EIO) => Ok(0),
                result => result,
            };
            match read {
                Ok(n) if n > 0 => {
                    eof = false;
                    hung_up = false;
                    output(&bytes[..n]);
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                Err(e) if e.kind() == io::ErrorKind::WouldBlock && drain_deadline.is_none() => {
                    if eof || hung_up {
                        eof = true;
                    } else {
                        let events = poll(&self.master, libc::POLLIN, CHILD_CHECK_MS);
                        // Even HUP without POLLIN can race the final output.
                        // Try reading again before parking the master.
                        hung_up = adopted && events & (libc::POLLHUP | libc::POLLERR) != 0;
                    }
                }
                _ if drain_deadline.is_some() => break,
                Ok(0) if adopted => eof = true,
                _ => std::thread::sleep(Duration::from_millis(10)),
            }
            if drain_deadline.is_some_and(|deadline| Instant::now() >= deadline) {
                break;
            }
        }
        self.stopped.store(true, Ordering::Relaxed);
        self.input.close();
        if adopted {
            self.process.lock().unwrap().reaped = true;
            return (0, None);
        }
        let status = exited.or_else(|| {
            // The only route here is a wait error. Stop signaling before retrying.
            self.process.lock().unwrap().reaped = true;
            self.child.owned().wait().ok()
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
                        self.input.close();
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
        let status = self.child.owned().wait();
        process.reaped = true;
        status
    }
}

fn poll(file: &File, events: i16, timeout: i32) -> i16 {
    let mut fd = libc::pollfd {
        fd: file.as_raw_fd(),
        events,
        revents: 0,
    };
    // SAFETY: fd points to one pollfd with a live descriptor.
    unsafe {
        libc::poll(&mut fd, 1, timeout);
    }
    fd.revents
}

fn session_id(pid: i32) -> i32 {
    // SAFETY: getsid is a read-only process lookup.
    unsafe { libc::getsid(pid) }
}

fn signal_group(group: i32, signal: i32) -> bool {
    if group > 1 {
        // SAFETY: a negative group addresses the PTY process group, never PID 0 or -1.
        unsafe { libc::kill(-group, signal) == 0 }
    } else {
        false
    }
}

// Only the original parent can wait. The reaper holds no master descriptor
// and never signals the process, even if the daemon continues serving relays.
fn detached_reaper() -> io::Result<std::sync::mpsc::Sender<Child>> {
    use std::sync::mpsc;
    static REAPER: Mutex<Option<mpsc::Sender<Child>>> = Mutex::new(None);
    let mut sender = REAPER.lock().unwrap();
    if let Some(tx) = sender.as_ref() {
        return Ok(tx.clone());
    }
    let (tx, rx) = mpsc::channel::<Child>();
    std::thread::Builder::new()
        .name("pty-reap".into())
        .spawn(move || {
            let mut pending = Vec::new();
            loop {
                if pending.is_empty() {
                    let Ok(child) = rx.recv() else { break };
                    pending.push(child);
                }
                pending.extend(rx.try_iter());
                pending.retain_mut(|child| match child.try_wait() {
                    Ok(status) => status.is_none(),
                    Err(e) => e.raw_os_error() != Some(libc::ECHILD),
                });
                std::thread::sleep(Duration::from_millis(100));
            }
        })?;
    *sender = Some(tx.clone());
    Ok(tx)
}

impl Drop for Reader {
    fn drop(&mut self) {
        if self.gate.detached() {
            if let Leader::Owned(child) = std::mem::replace(&mut self.child, Leader::Detached) {
                let _ = detached_reaper().map(|sender| sender.send(child));
            }
            return;
        }
        *self.gate.state.lock().unwrap() = ReadState::Exited;
        self.gate.changed.notify_all();
        if matches!(self.child, Leader::Adopted { .. }) {
            return;
        }
        if self.ephemeral {
            let _ = self.reap_group();
            return;
        }
        if matches!(self.try_wait(), Ok(None)) {
            // Startup failed before the PTY was handed to its reader thread.
            let _ = self.child.owned().kill();
            self.process.lock().unwrap().reaped = true;
            let _ = self.child.owned().wait();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn adopted_probe_unknown_retries_and_preserves_delayed_output() {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "read line; echo survived-$line; exit 7"]);
        let (pty, reader) = Pty::spawn(command, 80, 24).unwrap();
        let (master, stamp) = pty.export().unwrap();
        let (adopted, copy) = Pty::adopt(master, pty.pid, stamp).unwrap();
        adopted.gate.release(false);
        let mut count = 0;
        let mut out = Vec::new();
        copy.run_with_probe(
            |chunk| out.extend_from_slice(chunk),
            |pid, stamp| {
                count += 1;
                if count == 5 {
                    assert!(adopted.write(b"probe\r".to_vec()));
                }
                assert!(count < 15, "adopted reader failed to observe death");
                if count < 8 {
                    super::super::process::Probe::Unknown
                } else {
                    super::super::process::probe_leader(pid, stamp)
                }
            },
        );
        assert!(count >= 8 && String::from_utf8_lossy(&out).contains("survived-probe"));
        assert_eq!(reader.run(|_| {}).0, 7);
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn detached_parent_reaps_only_its_child() {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "read line; exit 7"]);
        let (pty, reader) = Pty::spawn(command, 80, 24).unwrap();
        let (master, stamp) = pty.export().unwrap();
        let (adopted, copy) = Pty::adopt(master, pty.pid, stamp).unwrap();
        pty.gate.pause();
        pty.gate.release(true);
        drop(reader);
        drop(pty);
        adopted.gate.release(false);
        assert!(adopted.write(b"quit\r".to_vec()));
        copy.run(|_| {});
        let timeout = Instant::now() + Duration::from_secs(3);
        while !crate::history::owner::pid_missing(adopted.pid) {
            assert!(Instant::now() < timeout, "child stayed a zombie");
            std::thread::sleep(Duration::from_millis(10));
        }
        // SAFETY: only query the test's own child, never wait for another pid.
        assert_eq!(
            unsafe { libc::waitpid(adopted.pid as i32, std::ptr::null_mut(), libc::WNOHANG) },
            -1
        );
        assert_eq!(
            io::Error::last_os_error().raw_os_error(),
            Some(libc::ECHILD)
        );
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn reused_adopted_pid_cannot_be_signalled_or_exported() {
        let mut command = Command::new("/bin/sleep");
        command.arg("10");
        let (pty, mut reader) = Pty::spawn(command, 80, 24).unwrap();
        let (master, stamp) = pty.export().unwrap();
        let (mut adopted, copy) = Pty::adopt(master, pty.pid, stamp).unwrap();
        adopted.adopted_start = Some(stamp.wrapping_add(1));
        adopted.signal(libc::SIGHUP);
        adopted.signal(libc::SIGKILL);
        assert!(adopted.export().is_err());
        drop(copy);
        drop(adopted);
        std::thread::sleep(Duration::from_millis(50));
        assert!(reader.try_wait().unwrap().is_none());
        pty.signal(libc::SIGKILL);
        assert_eq!(reader.run(|_| {}).1, Some(libc::SIGKILL));
    }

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
