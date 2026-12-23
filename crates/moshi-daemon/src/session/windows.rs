use crate::endpoint::windows::{handle, wide};
use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::windows::io::AsRawHandle;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, Sender, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{
    ERROR_ACCESS_DENIED, ERROR_INSUFFICIENT_BUFFER, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0,
    WAIT_TIMEOUT,
};
use windows_sys::Win32::Globalization::{CSTR_EQUAL, CSTR_LESS_THAN, CompareStringOrdinal};
use windows_sys::Win32::System::Console::{
    COORD, ClosePseudoConsole, CreatePseudoConsole, HPCON, ResizePseudoConsole,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject,
};
use windows_sys::Win32::System::Pipes::CreatePipe;
use windows_sys::Win32::System::Threading::{
    CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, CreateEventW, CreateProcessW,
    DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT, GetExitCodeProcess,
    InitializeProcThreadAttributeList, LPPROC_THREAD_ATTRIBUTE_LIST,
    PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, PROCESS_INFORMATION, ResumeThread, STARTF_USESTDHANDLES,
    STARTUPINFOEXW, SetEvent, TerminateProcess, UpdateProcThreadAttribute, WaitForMultipleObjects,
    WaitForSingleObject,
};

const CHUNK_SIZE: usize = 16 * 1024;
const MAX_INPUT: usize = 16 * 1024 * 1024;
const OUTPUT_QUEUE_CHUNKS: usize = 128;
const CLOSE_TIMEOUT: Duration = Duration::from_secs(5);
const POLL: Duration = Duration::from_millis(25);

pub struct Pty {
    state: Arc<State>,
    direct_child: Option<Arc<ChildState>>,
    pub pid: u32,
}

pub struct Reader {
    state: Arc<State>,
    output: Receiver<Vec<u8>>,
}

// Command::get_envs does not expose whether env_clear was called.
pub struct PtyCommand {
    command: Command,
    inherit_env: bool,
}

impl PtyCommand {
    pub fn new(program: impl AsRef<OsStr>) -> Self {
        Self {
            command: Command::new(program),
            inherit_env: true,
        }
    }

    pub fn arg(&mut self, arg: impl AsRef<OsStr>) -> &mut Self {
        self.command.arg(arg);
        self
    }

    pub fn args(&mut self, args: impl IntoIterator<Item = impl AsRef<OsStr>>) -> &mut Self {
        self.command.args(args);
        self
    }

    pub fn current_dir(&mut self, dir: impl AsRef<Path>) -> &mut Self {
        self.command.current_dir(dir);
        self
    }

    pub fn env(&mut self, key: impl AsRef<OsStr>, value: impl AsRef<OsStr>) -> &mut Self {
        self.command.env(key, value);
        self
    }

    pub fn envs<K, V>(&mut self, vars: impl IntoIterator<Item = (K, V)>) -> &mut Self
    where
        K: AsRef<OsStr>,
        V: AsRef<OsStr>,
    {
        self.command.envs(vars);
        self
    }

    #[cfg(test)]
    pub fn env_remove(&mut self, key: impl AsRef<OsStr>) -> &mut Self {
        self.command.env_remove(key);
        self
    }

    pub fn env_clear(&mut self) -> &mut Self {
        self.command.env_clear();
        self.inherit_env = false;
        self
    }
}

struct State {
    console: Mutex<Option<HPCON>>,
    resize: Mutex<Option<COORD>>,
    changed: std::os::windows::io::OwnedHandle,
    input: Mutex<Option<SyncSender<Vec<u8>>>>,
    input_bytes: AtomicUsize,
    output_chunks: AtomicUsize,
    stopping: AtomicBool,
    closing: Mutex<Option<(Instant, Option<u32>)>>,
    console_closed: AtomicBool,
    output_abandoned: AtomicBool,
    finished: AtomicBool,
    ephemeral: bool,
}

impl State {
    fn wake(&self) {
        // SAFETY: State owns this auto-reset event until all workers have exited.
        unsafe { SetEvent(self.changed.as_raw_handle()) };
    }

    fn stop(&self) {
        self.stopping.store(true, Ordering::Release);
        self.wake();
        self.input.lock().unwrap().take();
    }
}

impl Pty {
    pub fn spawn(command: PtyCommand, cols: u16, rows: u16) -> io::Result<(Self, Reader)> {
        Self::spawn_with(command, cols, rows, false)
    }

    pub fn spawn_direct(command: PtyCommand, cols: u16, rows: u16) -> io::Result<(Self, Reader)> {
        Self::spawn_with(command, cols, rows, true)
    }

    fn spawn_with(
        command: PtyCommand,
        cols: u16,
        rows: u16,
        ephemeral: bool,
    ) -> io::Result<(Self, Reader)> {
        let size = dimensions(cols, rows)?;
        let (input_read, mut input_write) = pipe()?;
        let (mut output_read, output_write) = pipe()?;
        let (input, pending) = mpsc::sync_channel::<Vec<u8>>(128);
        let (output_tx, output) = mpsc::channel();
        let (eof_tx, eof) = mpsc::sync_channel(1);
        let (startup, started) = mpsc::sync_channel::<Option<Arc<ChildState>>>(1);
        let state = Arc::new(State {
            console: Mutex::new(None),
            resize: Mutex::new(None),
            // SAFETY: unnamed, initially non-signaled, non-inheritable event.
            changed: handle(unsafe { CreateEventW(null(), 0, 0, null()) })?,
            input: Mutex::new(Some(input)),
            input_bytes: AtomicUsize::new(0),
            output_chunks: AtomicUsize::new(0),
            stopping: AtomicBool::new(false),
            closing: Mutex::new(None),
            console_closed: AtomicBool::new(false),
            output_abandoned: AtomicBool::new(false),
            finished: AtomicBool::new(false),
            ephemeral,
        });
        let mut reader = Reader {
            state: Arc::clone(&state),
            output,
        };

        let read_state = Arc::clone(&state);
        std::thread::Builder::new()
            .name("conpty-output".into())
            .spawn(move || {
                let mut buf = [0; CHUNK_SIZE];
                loop {
                    match output_read.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => enqueue_output(&read_state, &output_tx, buf[..n].to_vec()),
                        Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                        Err(_) => break,
                    }
                }
                drop(output_tx);
                // Keep the read handle alive through ClosePseudoConsole, even when EOF arrives first.
                let _ = eof_tx.send(output_read);
            })?;

        let write_state = Arc::clone(&state);
        std::thread::Builder::new()
            .name("conpty-input".into())
            .spawn(move || {
                while let Ok(bytes) = pending.recv() {
                    if write_state.stopping.load(Ordering::Acquire) {
                        break;
                    }
                    let written = input_write.write_all(&bytes);
                    write_state
                        .input_bytes
                        .fetch_sub(bytes.len(), Ordering::Relaxed);
                    if written.is_err() {
                        if write_state.ephemeral {
                            write_state.stop();
                        }
                        break;
                    }
                }
            })?;

        // Reserve the supervisor before creating an HPCON. Every successful creation then
        // has a drain thread and a separate thread able to close it, including startup failures.
        let supervisor = Arc::clone(&state);
        std::thread::Builder::new()
            .name("conpty-supervisor".into())
            .spawn(move || {
                if let Ok(child) = started.recv() {
                    supervise(&supervisor, child, eof);
                }
            })?;

        let mut console = 0;
        // SAFETY: both pipes are synchronous and have their own live I/O threads.
        if let Err(error) = hresult(unsafe {
            CreatePseudoConsole(
                size,
                input_read.as_raw_handle(),
                output_write.as_raw_handle(),
                0,
                &mut console,
            )
        }) {
            state.stop();
            return Err(error);
        }
        *state.console.lock().unwrap() = Some(console);

        let child = spawn_child(&command, console, ephemeral);
        // ConPTY keeps its own copies. These copies must not keep either channel alive.
        drop(input_read);
        drop(output_write);
        match child {
            Ok(child) => {
                let pid = child.pid;
                let child = Arc::new(child);
                let direct_child = ephemeral.then(|| Arc::clone(&child));
                startup
                    .send(Some(child))
                    .ok()
                    .expect("ConPTY supervisor is running");
                Ok((
                    Self {
                        state,
                        direct_child,
                        pid,
                    },
                    reader,
                ))
            }
            Err(error) => {
                state.stop();
                startup
                    .send(None)
                    .ok()
                    .expect("ConPTY supervisor is running");
                // Keep draining output while the supervisor closes the HPCON.
                reader.drain(|| true, |_| {});
                Err(error)
            }
        }
    }

    pub fn write(&self, bytes: Vec<u8>) -> bool {
        let input = self.state.input.lock().unwrap();
        let Some(input) = &*input else { return false };
        let len = bytes.len();
        if len > MAX_INPUT.saturating_sub(self.state.input_bytes.load(Ordering::Relaxed)) {
            return false;
        }
        self.state.input_bytes.fetch_add(len, Ordering::Relaxed);
        if input.try_send(bytes).is_err() {
            self.state.input_bytes.fetch_sub(len, Ordering::Relaxed);
            return false;
        }
        true
    }

    pub fn resize(&self, cols: u16, rows: u16) -> io::Result<()> {
        let size = dimensions(cols, rows)?;
        if self.state.stopping.load(Ordering::Acquire) {
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        // Coalesce resizes so a synchronous Win32 call cannot stall the daemon's
        // session lock while the output callback is waiting for that same lock.
        *self.state.resize.lock().unwrap() = Some(size);
        self.state.wake();
        Ok(())
    }

    pub fn foreground(&self) -> Option<u32> {
        // ConPTY exposes no foreground process group. Agent process census uses the root PID.
        None
    }

    pub fn signal(&self, _: i32) {
        self.state.stop();
    }

    pub fn signal_ephemeral(&self, signal: i32) {
        self.signal(signal);
        if let Some(child) = &self.direct_child {
            // A resize may be waiting for output space in the supervisor.
            // Revoke the job immediately even if ConPTY is backpressured.
            child.terminate();
        }
    }
}

impl Drop for Pty {
    fn drop(&mut self) {
        self.state.stop();
    }
}

impl Reader {
    pub fn run(mut self, output: impl FnMut(&[u8])) -> (i32, Option<i32>) {
        (self.drain(|| true, output).unwrap_or(1) as i32, None)
    }

    pub fn run_ephemeral(
        mut self,
        can_read: impl FnMut() -> bool,
        output: impl FnMut(&[u8]),
    ) -> (Option<i64>, Option<i32>) {
        (self.drain(can_read, output).map(i64::from), None)
    }

    fn drain(
        &mut self,
        mut can_read: impl FnMut() -> bool,
        mut output: impl FnMut(&[u8]),
    ) -> Option<u32> {
        let mut eof = false;
        loop {
            if eof || !can_read() {
                std::thread::sleep(POLL);
            } else {
                // Output and EOF wake the channel immediately. The timeout
                // only guards against a stalled ConPTY shutdown.
                match self.output.recv_timeout(Duration::from_millis(500)) {
                    Ok(bytes) => {
                        self.state.output_chunks.fetch_sub(1, Ordering::Relaxed);
                        output(&bytes);
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                    Err(mpsc::RecvTimeoutError::Disconnected) => eof = true,
                }
            }
            if let Some((started, exit_code)) = *self.state.closing.lock().unwrap() {
                if eof && self.state.finished.load(Ordering::Acquire) {
                    return exit_code;
                }
                if !self.state.ephemeral && started.elapsed() >= CLOSE_TIMEOUT * 2 {
                    eprintln!(
                        "ConPTY shutdown timed out; output will continue draining in the background"
                    );
                    return exit_code;
                }
            }
        }
    }
}

impl Drop for Reader {
    fn drop(&mut self) {
        self.state.output_abandoned.store(true, Ordering::Release);
        self.state.stop();
    }
}

fn enqueue_output(state: &State, output: &Sender<Vec<u8>>, bytes: Vec<u8>) {
    while state.output_chunks.load(Ordering::Relaxed) >= OUTPUT_QUEUE_CHUNKS {
        if state.output_abandoned.load(Ordering::Acquire) {
            return;
        }
        if !state.ephemeral
            && !state.console_closed.load(Ordering::Acquire)
            && state.closing.lock().unwrap().is_some()
        {
            // Synchronous ClosePseudoConsole needs the pipe drained even when
            // the consumer is slow. Buffer overflow frames in order.
            break;
        }
        std::thread::sleep(Duration::from_millis(1));
    }
    state.output_chunks.fetch_add(1, Ordering::Relaxed);
    if output.send(bytes).is_err() {
        state.output_chunks.fetch_sub(1, Ordering::Relaxed);
    }
}

struct ChildState {
    pid: u32,
    process: std::os::windows::io::OwnedHandle,
    job: Option<std::os::windows::io::OwnedHandle>,
}

impl ChildState {
    fn wait(&self, milliseconds: u32) -> io::Result<bool> {
        // SAFETY: the original process handle cannot be affected by PID reuse.
        match unsafe { WaitForSingleObject(self.process.as_raw_handle(), milliseconds) } {
            WAIT_OBJECT_0 => Ok(true),
            WAIT_TIMEOUT => Ok(false),
            _ => Err(io::Error::last_os_error()),
        }
    }

    fn terminate(&self) {
        // SAFETY: the handles remain live until supervision completes.
        unsafe {
            if let Some(job) = &self.job
                && TerminateJobObject(job.as_raw_handle(), 1) != 0
            {
                return;
            }
            TerminateProcess(self.process.as_raw_handle(), 1);
        }
    }

    fn exit_code(&self) -> Option<u32> {
        let mut code = 0;
        if matches!(self.wait(0), Ok(true)) {
            // SAFETY: the process has exited and code is a valid out parameter.
            return (unsafe { GetExitCodeProcess(self.process.as_raw_handle(), &mut code) } != 0)
                .then_some(code);
        }
        None
    }
}

fn supervise(state: &State, child: Option<Arc<ChildState>>, eof: Receiver<File>) {
    if let Some(child) = &child {
        let handles = [child.process.as_raw_handle(), state.changed.as_raw_handle()];
        while !state.stopping.load(Ordering::Acquire) {
            // SAFETY: both handles are owned for the entire supervisor lifetime.
            // A resize or stop signals the second event. The first is child exit.
            let result = unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, u32::MAX) };
            if result != WAIT_OBJECT_0 + 1 || state.stopping.load(Ordering::Acquire) {
                break;
            }
            let resize = state.resize.lock().unwrap().take();
            if let Some(size) = resize {
                let console = state
                    .console
                    .lock()
                    .unwrap()
                    .expect("running child has a ConPTY");
                // SAFETY: only this supervisor can close the console.
                if let Err(error) = hresult(unsafe { ResizePseudoConsole(console, size) }) {
                    eprintln!("ConPTY resize failed: {error}");
                }
            }
        }
    }
    let started = Instant::now();
    state.stop();
    // Terminate the complete job even if the root already exited. Detached descendants
    // otherwise can retain the pseudoconsole and keep output from reaching EOF.
    if let Some(child) = &child {
        child.terminate();
        let _ = child.wait(CLOSE_TIMEOUT.as_millis() as u32);
    }
    *state.closing.lock().unwrap() =
        Some((started, child.as_deref().and_then(ChildState::exit_code)));
    let console = state.console.lock().unwrap().take();
    if let Some(console) = console {
        // SAFETY: only this supervisor owns closure, and the output thread
        // continues draining while this call is outstanding.
        unsafe {
            ClosePseudoConsole(console);
        }
    }
    state.console_closed.store(true, Ordering::Release);
    if eof.recv_timeout(CLOSE_TIMEOUT).is_err() {
        eprintln!("ConPTY output did not reach EOF after closing the console");
    }
    drop(child);
    state.finished.store(true, Ordering::Release);
}

fn pipe() -> io::Result<(File, File)> {
    let (mut read, mut write) = (null_mut(), null_mut());
    // SAFETY: valid out parameters, and NULL security attributes make both ends noninheritable.
    if unsafe { CreatePipe(&mut read, &mut write, null(), 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((File::from(handle(read)?), File::from(handle(write)?)))
}

fn dimensions(cols: u16, rows: u16) -> io::Result<COORD> {
    let coord = |value: u16| {
        i16::try_from(value).ok().filter(|v| *v > 0).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "ConPTY dimensions must be between 1 and 32767",
            )
        })
    };
    Ok(COORD {
        X: coord(cols)?,
        Y: coord(rows)?,
    })
}

fn hresult(result: i32) -> io::Result<()> {
    if result >= 0 {
        Ok(())
    } else {
        Err(io::Error::other(format!("ConPTY HRESULT {result:#010x}")))
    }
}

struct Attributes {
    storage: Vec<usize>,
}

impl Attributes {
    fn new(console: HPCON) -> io::Result<Self> {
        let mut size = 0;
        // SAFETY: this first call queries the storage size.
        unsafe {
            InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut size);
        }
        if io::Error::last_os_error().raw_os_error() != Some(ERROR_INSUFFICIENT_BUFFER as i32) {
            return Err(io::Error::last_os_error());
        }
        let mut storage = vec![0; size.div_ceil(size_of::<usize>())];
        let list = storage.as_mut_ptr().cast();
        // SAFETY: storage is aligned and meets the requested size.
        if unsafe { InitializeProcThreadAttributeList(list, 1, 0, &mut size) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut attributes = Self { storage };
        // PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE takes the HPCON value directly.
        if unsafe {
            UpdateProcThreadAttribute(
                attributes.as_ptr(),
                0,
                PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
                console as *const _,
                size_of::<HPCON>(),
                null_mut(),
                null_mut(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(attributes)
    }

    fn as_ptr(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.storage.as_mut_ptr().cast()
    }
}

impl Drop for Attributes {
    fn drop(&mut self) {
        // SAFETY: InitializeProcThreadAttributeList succeeded before Self was constructed.
        unsafe {
            DeleteProcThreadAttributeList(self.as_ptr());
        }
    }
}

fn spawn_child(pty_command: &PtyCommand, console: HPCON, direct: bool) -> io::Result<ChildState> {
    let job = handle(unsafe { CreateJobObjectW(null(), null()) })?;
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if unsafe {
        SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }

    let mut attributes = Attributes::new(console)?;
    let mut startup = STARTUPINFOEXW::default();
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    // Let ConPTY supply console stdio even when the daemon's stdout is a readiness pipe.
    startup.StartupInfo.dwFlags |= STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = INVALID_HANDLE_VALUE;
    startup.StartupInfo.hStdOutput = INVALID_HANDLE_VALUE;
    startup.StartupInfo.hStdError = INVALID_HANDLE_VALUE;
    startup.lpAttributeList = attributes.as_ptr();
    let mut process = PROCESS_INFORMATION::default();
    let command = &pty_command.command;
    let mut args = command_line(command, direct)?;
    let application = direct.then(|| direct_application(command)).transpose()?;
    let cwd = command
        .get_current_dir()
        .map(|path| wide(path.as_os_str()))
        .transpose()?;
    let env = environment(pty_command)?;
    // SAFETY: CreateProcessW may modify args. The other buffers and attribute list
    // stay live until the call returns. No inheritable handles are passed to the child.
    if unsafe {
        CreateProcessW(
            application.as_ref().map_or(null(), |path| path.as_ptr()),
            args.as_mut_ptr(),
            null(),
            null(),
            0,
            CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
            env.as_ref().map_or(null(), |env| env.as_ptr().cast()),
            cwd.as_ref().map_or(null(), |cwd| cwd.as_ptr()),
            &startup.StartupInfo,
            &mut process,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let child = handle(process.hProcess)?;
    let thread = handle(process.hThread)?;
    let mut state = ChildState {
        pid: process.dwProcessId,
        process: child,
        job: Some(job),
    };
    let raw = state.process.as_raw_handle();
    let job: HANDLE = state.job.as_ref().unwrap().as_raw_handle();
    // SAFETY: the initial thread is suspended until after job assignment.
    if unsafe { AssignProcessToJobObject(job, raw) } == 0 {
        let error = io::Error::last_os_error();
        let mut nested = 0;
        if direct
            || error.raw_os_error() != Some(ERROR_ACCESS_DENIED as i32)
            || unsafe { IsProcessInJob(raw, null_mut(), &mut nested) } == 0
            || nested == 0
        {
            // Assignment failed, so the empty job cannot terminate this process.
            unsafe {
                TerminateProcess(raw, 1);
            }
            return Err(error);
        }
        eprintln!(
            "ConPTY child {} already belongs to a job that rejects nesting; tracking its process handle ({error})",
            state.pid
        );
        state.job.take();
    }
    if unsafe { ResumeThread(thread.as_raw_handle()) } == u32::MAX {
        let error = io::Error::last_os_error();
        state.terminate();
        return Err(error);
    }
    Ok(state)
}

pub(crate) fn default_shell() -> OsString {
    std::env::var_os("ComSpec")
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "cmd.exe".into())
}

pub(crate) fn shell_command(shell: Option<&str>, command: Option<&str>) -> PtyCommand {
    let shell = shell.map_or_else(default_shell, OsString::from);
    let mut process = PtyCommand::new(&shell);
    let executable = Path::new(&shell)
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase();
    let command = command.filter(|command| !command.is_empty());
    match executable.as_str() {
        "cmd" => {
            process.arg("/d");
            if let Some(command) = command {
                process.args(["/s", "/c", command]);
            }
        }
        "pwsh" | "powershell" => {
            process.arg("-NoLogo");
            if let Some(command) = command {
                process.args(["-Command", command]);
            }
        }
        "wsl" => {
            if let Some(command) = command {
                process.args(["--exec", "sh", "-c", command]);
            }
        }
        _ => {
            process.arg("-l");
            if let Some(command) = command {
                process.args(["-c", command]);
            }
        }
    }
    process
}

fn direct_application(command: &Command) -> io::Result<Vec<u16>> {
    let program = Path::new(command.get_program());
    let cwd = std::path::absolute(command.get_current_dir().unwrap_or(Path::new(".")))?;
    let paths: Vec<PathBuf> = if program.components().count() != 1 || program.has_root() {
        vec![cwd.join(program)]
    } else {
        let path = command
            .get_envs()
            .find_map(|(key, value)| key.eq_ignore_ascii_case("PATH").then_some(value).flatten());
        path.into_iter()
            .flat_map(std::env::split_paths)
            .map(|dir| cwd.join(dir).join(program))
            .collect()
    };
    for path in paths {
        if path.extension().is_none() {
            let exe = path.with_extension("exe");
            if exe.is_file() {
                return wide(exe.as_os_str());
            }
        }
        if path.is_file() {
            return wide(path.as_os_str());
        }
    }
    Err(io::Error::from_raw_os_error(
        windows_sys::Win32::Foundation::ERROR_FILE_NOT_FOUND as i32,
    ))
}

fn command_line(command: &Command, direct: bool) -> io::Result<Vec<u16>> {
    let mut line = Vec::new();
    push_arg(&mut line, command.get_program())?;
    let mut args = command.get_args();
    let cmd = !direct
        && Path::new(command.get_program())
            .file_stem()
            .unwrap_or_default()
            .eq_ignore_ascii_case("cmd");
    while let Some(arg) = args.next() {
        line.push(b' ' as u16);
        push_arg(&mut line, arg)?;
        if cmd
            && arg.eq_ignore_ascii_case("/c")
            && let Some(payload) = args.next()
        {
            // cmd /s /c strips exactly the surrounding quotes and parses the payload itself.
            line.extend([b' ' as u16, b'"' as u16]);
            let mut raw = wide(payload)?;
            raw.pop();
            line.extend(raw);
            line.push(b'"' as u16);
            break;
        }
    }
    line.push(0);
    Ok(line)
}

fn push_arg(line: &mut Vec<u16>, arg: &OsStr) -> io::Result<()> {
    const SLASH: u16 = b'\\' as u16;
    const QUOTE: u16 = b'"' as u16;
    let mut units = wide(arg)?;
    units.pop();
    if !units.is_empty()
        && !units
            .iter()
            .any(|unit| matches!(*unit, 0x20 | 0x09 | QUOTE))
    {
        line.extend(units);
        return Ok(());
    }
    let mut slashes = 0;
    line.push(QUOTE);
    for unit in units {
        match unit {
            SLASH => slashes += 1,
            _ => {
                line.extend(std::iter::repeat_n(
                    SLASH,
                    if unit == QUOTE {
                        slashes * 2 + 1
                    } else {
                        slashes
                    },
                ));
                line.push(unit);
                slashes = 0;
            }
        }
    }
    line.extend(std::iter::repeat_n(SLASH, slashes * 2));
    line.push(QUOTE);
    Ok(())
}

fn environment(pty_command: &PtyCommand) -> io::Result<Option<Vec<u16>>> {
    let mut changes = pty_command.command.get_envs().peekable();
    if pty_command.inherit_env && changes.peek().is_none() {
        return Ok(None);
    }
    let mut entries = Vec::new();
    if pty_command.inherit_env {
        for (key, value) in std::env::vars_os() {
            entries.push((wide(&key)?, value));
        }
    }
    for (key, value) in changes {
        let key = wide(key)?;
        if key.len() < 2 || key[1..].contains(&(b'=' as u16)) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid environment variable name",
            ));
        }
        entries.retain(|(existing, _)| compare_env_keys(existing, &key) != CSTR_EQUAL);
        if let Some(value) = value {
            entries.push((key, value.to_owned()));
        }
    }
    entries.sort_by(|(a, _), (b, _)| match compare_env_keys(a, b) {
        CSTR_LESS_THAN => std::cmp::Ordering::Less,
        CSTR_EQUAL => std::cmp::Ordering::Equal,
        _ => std::cmp::Ordering::Greater,
    });
    let mut block = Vec::new();
    for (mut key, value) in entries {
        key.pop();
        block.extend(key);
        block.push(b'=' as u16);
        block.extend(wide(&value)?);
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    Ok(Some(block))
}

fn compare_env_keys(left: &[u16], right: &[u16]) -> i32 {
    // SAFETY: both keys were encoded by wide and have their terminating NUL.
    unsafe { CompareStringOrdinal(left.as_ptr(), -1, right.as_ptr(), -1, 1) }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn environment_strings(command: &PtyCommand) -> Vec<String> {
        environment(command)
            .unwrap()
            .unwrap()
            .split(|unit| *unit == 0)
            .filter(|entry| !entry.is_empty())
            .map(String::from_utf16_lossy)
            .collect()
    }

    #[test]
    fn environment_inherits_overrides_removes_and_clears() {
        let mut command = PtyCommand::new("cmd.exe");
        assert!(environment(&command).unwrap().is_none());

        command
            .env("pAtH", "replaced")
            .env("MOSHI_WP16_TEST", "保留");
        let entries = environment_strings(&command);
        assert!(entries.contains(&"pAtH=replaced".into()));
        assert!(entries.contains(&"MOSHI_WP16_TEST=保留".into()));
        assert_eq!(
            entries
                .iter()
                .filter(|e| e.to_ascii_lowercase().starts_with("path="))
                .count(),
            1
        );
        let system_root = std::env::var("SystemRoot").unwrap();
        assert!(entries.iter().any(|e| {
            e.split_once('=').is_some_and(|(key, value)| {
                key.eq_ignore_ascii_case("systemroot") && value == system_root
            })
        }));

        command.env_remove("PATH");
        assert!(
            !environment_strings(&command)
                .iter()
                .any(|e| e.to_ascii_lowercase().starts_with("path="))
        );
        command.env_clear();
        assert_eq!(environment(&command).unwrap().unwrap(), [0, 0]);
        command.envs([("Second", "2"), ("first", "1")]);
        assert_eq!(environment_strings(&command), ["first=1", "Second=2"]);
    }

    #[test]
    fn wsl_uses_its_own_cli_for_interactive_and_command_sessions() {
        for shell in ["wsl", r"C:\Windows\System32\WSL.EXE"] {
            assert_eq!(
                shell_command(Some(shell), None).command.get_args().count(),
                0
            );
            let command = shell_command(Some(shell), Some("printf 'shell command'"));
            assert!(command.command.get_args().eq([
                "--exec",
                "sh",
                "-c",
                "printf 'shell command'"
            ]));
        }
    }
}
