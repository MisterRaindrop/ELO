use super::{Paths, PidFile, PublishError, files, hash, normalize};
use crate::protocol::Identity;
use std::cell::UnsafeCell;
use std::ffi::OsStr;
use std::io::{self, Read, Write};
use std::net::Shutdown;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::ptr::{NonNull, null, null_mut};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{
    ERROR_ACCESS_DENIED, ERROR_BROKEN_PIPE, ERROR_INSUFFICIENT_BUFFER, ERROR_IO_INCOMPLETE,
    ERROR_IO_PENDING, ERROR_NO_DATA, ERROR_OPERATION_ABORTED, ERROR_PIPE_BUSY,
    ERROR_PIPE_CONNECTED, ERROR_PIPE_NOT_CONNECTED, GENERIC_READ, GENERIC_WRITE, GetLastError,
    HANDLE, INVALID_HANDLE_VALUE, LocalFree, WAIT_TIMEOUT,
};
use windows_sys::Win32::Security::Authorization::{
    GetSecurityInfo, SE_FILE_OBJECT, SetSecurityInfo,
};
use windows_sys::Win32::Security::{
    ACCESS_ALLOWED_ACE, ACL, ACL_REVISION, AddAccessAllowedAceEx, CONTAINER_INHERIT_ACE,
    DACL_SECURITY_INFORMATION, EqualSid, GetAce, GetLengthSid, GetTokenInformation, InitializeAcl,
    InitializeSecurityDescriptor, OBJECT_INHERIT_ACE, OWNER_SECURITY_INFORMATION,
    PROTECTED_DACL_SECURITY_INFORMATION, PSID, SE_DACL_PROTECTED, SECURITY_ATTRIBUTES,
    SECURITY_DESCRIPTOR, SetSecurityDescriptorControl, SetSecurityDescriptorDacl,
    SetSecurityDescriptorOwner, TOKEN_QUERY, TOKEN_USER, TokenUser,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, OPEN_EXISTING,
    PIPE_ACCESS_DUPLEX, READ_CONTROL, ReadFile, SECURITY_IDENTIFICATION, SECURITY_SQOS_PRESENT,
    WriteFile,
};
use windows_sys::Win32::System::IO::{
    CancelIoEx, GetOverlappedResult, GetOverlappedResultEx, OVERLAPPED,
};
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, PIPE_REJECT_REMOTE_CLIENTS, PIPE_UNLIMITED_INSTANCES,
    WaitNamedPipeW,
};
use windows_sys::Win32::System::Threading::{
    CreateEventW, GetCurrentProcess, INFINITE, OpenProcessToken,
};

const PIPE_PREFIX: &str = r"\\.\pipe\";
const PIPE_BUFFER: u32 = 64 * 1024;

pub(crate) fn wide(text: &OsStr) -> io::Result<Vec<u16>> {
    let mut result: Vec<_> = text.encode_wide().collect();
    if result.contains(&0) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "embedded NUL"));
    }
    result.push(0);
    Ok(result)
}

pub(crate) fn handle(raw: HANDLE) -> io::Result<OwnedHandle> {
    if raw.is_null() || raw == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: callers pass newly acquired owning Win32 handles.
    Ok(unsafe { OwnedHandle::from_raw_handle(raw) })
}

pub(super) fn socket_path(runtime: &str, socket_name: &str) -> io::Result<PathBuf> {
    let runtime = Path::new(runtime);
    let absolute = if runtime.is_absolute() {
        runtime.to_owned()
    } else {
        std::path::absolute(runtime)?
    };
    // Match path.win32.resolve(...).toLowerCase() before hashing the UTF-8 bytes.
    let identity = normalize(&absolute.join(socket_name))
        .to_string_lossy()
        .replace('/', "\\")
        .to_lowercase();
    Ok(PathBuf::from(format!(
        "{PIPE_PREFIX}moshi-hub-{}",
        hash(&identity, 24)
    )))
}

pub fn trust_socket_path(path: &Path) -> io::Result<()> {
    let path = path.as_os_str().to_string_lossy().to_ascii_lowercase();
    if path.strip_prefix(PIPE_PREFIX).is_some_and(|name| {
        !name.is_empty() && !name.contains(['\\', '/', '\0']) && !name.contains("..")
    }) {
        Ok(())
    } else {
        Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected a local named pipe",
        ))
    }
}

struct UserSid(Vec<usize>);

impl UserSid {
    fn current() -> io::Result<Self> {
        let mut raw = null_mut();
        // SAFETY: raw and needed are out parameters, and the aligned buffer stays live.
        unsafe {
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw) == 0 {
                return Err(io::Error::last_os_error());
            }
            let token = handle(raw)?;
            let mut needed = 0;
            if GetTokenInformation(token.as_raw_handle(), TokenUser, null_mut(), 0, &mut needed)
                != 0
                || io::Error::last_os_error().raw_os_error()
                    != Some(ERROR_INSUFFICIENT_BUFFER as i32)
            {
                return Err(io::Error::last_os_error());
            }
            let mut data = vec![0usize; (needed as usize).div_ceil(size_of::<usize>())];
            if GetTokenInformation(
                token.as_raw_handle(),
                TokenUser,
                data.as_mut_ptr().cast(),
                needed,
                &mut needed,
            ) == 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(Self(data))
        }
    }

    fn as_ptr(&self) -> PSID {
        // SAFETY: GetTokenInformation initialized TOKEN_USER and its embedded SID in this allocation.
        unsafe { (*self.0.as_ptr().cast::<TOKEN_USER>()).User.Sid }
    }
}

pub(super) struct PrivateSecurity {
    user: UserSid,
    acl: Vec<u32>,
}

impl PrivateSecurity {
    pub(super) fn new(mask: u32, inherit: bool) -> io::Result<Self> {
        let user = UserSid::current()?;
        // SAFETY: the pointer is owned by user throughout this call.
        let sid_len = unsafe { GetLengthSid(user.as_ptr()) } as usize;
        let len = size_of::<ACL>() + size_of::<ACCESS_ALLOWED_ACE>() - size_of::<u32>() + sid_len;
        let mut acl = vec![0u32; len.div_ceil(size_of::<u32>())];
        let acl_ptr = acl.as_mut_ptr().cast();
        let flags = if inherit {
            OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE
        } else {
            0
        };
        // A non-null DACL with one allow ACE denies every other SID.
        // SAFETY: acl has room for the header, ACE and full SID, and is DWORD-aligned.
        if unsafe { InitializeAcl(acl_ptr, len as u32, ACL_REVISION) } == 0
            || unsafe {
                AddAccessAllowedAceEx(acl_ptr, ACL_REVISION, u32::from(flags), mask, user.as_ptr())
            } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(Self { user, acl })
    }

    fn acl(&self) -> *const ACL {
        self.acl.as_ptr().cast()
    }

    pub(super) fn with_attributes<T>(
        &self,
        make: impl FnOnce(&SECURITY_ATTRIBUTES) -> T,
    ) -> io::Result<T> {
        let mut descriptor = SECURITY_DESCRIPTOR::default();
        let ptr = (&raw mut descriptor).cast();
        // SAFETY: descriptor and all referenced data remain live within the callback.
        unsafe {
            if InitializeSecurityDescriptor(ptr, 1) == 0
                || SetSecurityDescriptorOwner(ptr, self.user.as_ptr(), 0) == 0
                || SetSecurityDescriptorDacl(ptr, 1, self.acl().cast_mut(), 0) == 0
                || SetSecurityDescriptorControl(ptr, SE_DACL_PROTECTED, SE_DACL_PROTECTED) == 0
            {
                return Err(io::Error::last_os_error());
            }
        }
        Ok(make(&SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: ptr,
            bInheritHandle: 0,
        }))
    }

    pub(super) fn protect(&self, raw: HANDLE) -> io::Result<()> {
        self.check_owner(raw)?;
        // SAFETY: raw refers to the already verified file/directory, opened with WRITE_DAC.
        let result = unsafe {
            SetSecurityInfo(
                raw,
                SE_FILE_OBJECT,
                PROTECTED_DACL_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                null_mut(),
                null_mut(),
                self.acl(),
                null(),
            )
        };
        win32_status(result)
    }

    fn check_owner(&self, raw: HANDLE) -> io::Result<()> {
        inspect_security(raw, self.user.as_ptr(), false)
    }
}

struct LocalDescriptor(*mut std::ffi::c_void);

impl Drop for LocalDescriptor {
    fn drop(&mut self) {
        // SAFETY: GetSecurityInfo allocates with LocalAlloc.
        unsafe {
            LocalFree(self.0);
        }
    }
}

pub(super) fn verify_private_file(raw: HANDLE) -> io::Result<()> {
    inspect_security(raw, UserSid::current()?.as_ptr(), true)
}

fn inspect_security(raw: HANDLE, expected: PSID, check_dacl: bool) -> io::Result<()> {
    let mut owner = null_mut();
    let mut acl: *mut ACL = null_mut();
    let mut descriptor = LocalDescriptor(null_mut());
    let flags = OWNER_SECURITY_INFORMATION
        | if check_dacl {
            DACL_SECURITY_INFORMATION
        } else {
            0
        };
    // SAFETY: pointers are valid out parameters. Owner and DACL borrow descriptor.
    win32_status(unsafe {
        GetSecurityInfo(
            raw,
            SE_FILE_OBJECT,
            flags,
            &mut owner,
            null_mut(),
            if check_dacl { &mut acl } else { null_mut() },
            null_mut(),
            &mut descriptor.0,
        )
    })?;
    let denied = || {
        io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Windows endpoint owner or DACL does not match the current user",
        )
    };
    // SAFETY: the SIDs and ACL were validated by the kernel.
    unsafe {
        if owner.is_null() || EqualSid(owner, expected) == 0 {
            return Err(denied());
        }
        if check_dacl {
            // Accept inheritance from a protected parent only when it grants access exclusively to this SID.
            if acl.is_null() || (*acl).AceCount != 1 {
                return Err(denied());
            }
            let mut entry = null_mut();
            if GetAce(acl, 0, &mut entry) == 0 {
                return Err(io::Error::last_os_error());
            }
            let header = entry.cast::<windows_sys::Win32::Security::ACE_HEADER>();
            if (*header).AceType != 0 {
                // ACCESS_ALLOWED_ACE_TYPE
                return Err(denied());
            }
            let ace = entry.cast::<ACCESS_ALLOWED_ACE>();
            if EqualSid((&raw mut (*ace).SidStart).cast(), expected) == 0 {
                return Err(denied());
            }
        }
    }
    Ok(())
}

fn win32_status(code: u32) -> io::Result<()> {
    if code == 0 {
        Ok(())
    } else {
        Err(io::Error::from_raw_os_error(code as i32))
    }
}

struct Pipe {
    handle: OwnedHandle,
    options: Mutex<PipeOptions>,
}

#[derive(Default)]
struct PipeOptions {
    read: PipeSide,
    write: PipeSide,
}

impl PipeOptions {
    fn side(&mut self, writing: bool) -> &mut PipeSide {
        if writing {
            &mut self.write
        } else {
            &mut self.read
        }
    }
}

#[derive(Default)]
struct PipeSide {
    timeout: Option<Duration>,
    closed: bool,
    pending: Vec<PendingIo>,
}

struct PendingIo(NonNull<OVERLAPPED>);

// SAFETY: only the originating thread and the kernel access the OVERLAPPED.
// The options lock keeps a registered pointer live for targeted cancellation.
unsafe impl Send for PendingIo {}

impl PipeSide {
    fn cancel(&self, pipe: HANDLE) {
        for operation in &self.pending {
            // SAFETY: the I/O caller holds its operation live until it unregisters
            // under the same mutex. Cancellation races with normal completion.
            unsafe { CancelIoEx(pipe, operation.0.as_ptr()) };
        }
    }
}

pub struct PeerStream(Arc<Pipe>);

impl PeerStream {
    fn new(handle: OwnedHandle) -> Self {
        Self(Arc::new(Pipe {
            handle,
            options: Mutex::default(),
        }))
    }

    #[cfg(test)]
    pub(crate) fn pair() -> io::Result<(Self, Self)> {
        let (path, listener) = tests::test_pipe();
        let deadline = Instant::now() + Duration::from_secs(3);
        let peer = connect(&path, deadline)?;
        Ok((tests::accept_peer(&listener, deadline), peer))
    }

    pub fn try_clone(&self) -> io::Result<Self> {
        Ok(Self(Arc::clone(&self.0)))
    }

    pub fn set_nonblocking(&self, nonblocking: bool) -> io::Result<()> {
        if nonblocking {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "nonblocking pipe stream",
            ));
        }
        Ok(())
    }

    pub fn set_read_timeout(&self, timeout: Option<Duration>) -> io::Result<()> {
        self.0.options.lock().unwrap().read.timeout = timeout;
        Ok(())
    }

    pub fn set_write_timeout(&self, timeout: Option<Duration>) -> io::Result<()> {
        self.0.options.lock().unwrap().write.timeout = timeout;
        Ok(())
    }

    pub fn shutdown(&self, how: Shutdown) -> io::Result<()> {
        let mut options = self.0.options.lock().unwrap();
        let pipe = self.0.handle.as_raw_handle();
        if matches!(how, Shutdown::Read | Shutdown::Both) {
            options.read.closed = true;
            options.read.cancel(pipe);
        }
        // A Windows byte pipe has no peer-visible half-close. Let in-flight writes
        // finish on write-only shutdown, and reject any new writes from all clones.
        if matches!(how, Shutdown::Write | Shutdown::Both) {
            options.write.closed = true;
        }
        if how == Shutdown::Both {
            options.write.cancel(pipe);
        }
        Ok(())
    }

    fn io(
        &self,
        writing: bool,
        start: impl FnOnce(HANDLE, *mut OVERLAPPED) -> i32,
    ) -> io::Result<usize> {
        // Each operation has its own event, allowing a blocking reader and writer concurrently.
        let event = handle(unsafe { CreateEventW(null(), 1, 0, null()) })?;
        let operation = UnsafeCell::new(OVERLAPPED {
            hEvent: event.as_raw_handle(),
            ..Default::default()
        });
        let operation = NonNull::new(operation.get()).unwrap();
        let pipe = self.0.handle.as_raw_handle();
        let mut options = self.0.options.lock().unwrap();
        let side = options.side(writing);
        if side.closed {
            return if writing {
                Err(io::ErrorKind::BrokenPipe.into())
            } else {
                Ok(0)
            };
        }
        let timeout = side.timeout;
        let completed = start(pipe, operation.as_ptr()) != 0;
        let result = if completed {
            drop(options);
            // SAFETY: the caller's buffer, event and operation remain live until completion.
            unsafe { wait_for_io(pipe, operation, timeout) }
        } else {
            let error = io::Error::last_os_error();
            if error.raw_os_error() == Some(ERROR_IO_PENDING as i32) {
                side.pending.push(PendingIo(operation));
                drop(options);
                // SAFETY: the caller's buffer, event and operation remain live until completion.
                let result = unsafe { wait_for_io(pipe, operation, timeout) };
                let mut options = self.0.options.lock().unwrap();
                options
                    .side(writing)
                    .pending
                    .retain(|pending| pending.0 != operation);
                result
            } else {
                Err(error)
            }
        };
        result.or_else(|error| {
            if !writing
                && matches!(
                    error.raw_os_error().map(|code| code as u32),
                    Some(
                        ERROR_BROKEN_PIPE
                            | ERROR_NO_DATA
                            | ERROR_PIPE_NOT_CONNECTED
                            | ERROR_OPERATION_ABORTED
                    )
                )
            {
                Ok(0)
            } else {
                Err(error)
            }
        })
    }
}

unsafe fn wait_for_io(
    pipe: HANDLE,
    operation: NonNull<OVERLAPPED>,
    timeout: Option<Duration>,
) -> io::Result<usize> {
    let mut count = 0;
    let millis = timeout.map_or(INFINITE, |d| {
        d.as_millis().clamp(1, u128::from(INFINITE - 1)) as u32
    });
    // SAFETY: io keeps the pipe, event, operation and buffer live until completion.
    if unsafe { GetOverlappedResultEx(pipe, operation.as_ptr(), &mut count, millis, 0) } != 0 {
        return Ok(count as usize);
    }
    let error = io::Error::last_os_error();
    if error.raw_os_error() != Some(WAIT_TIMEOUT as i32) {
        return Err(error);
    }
    // Cancellation requests completion. Wait until the kernel releases the buffer.
    unsafe {
        CancelIoEx(pipe, operation.as_ptr());
        if GetOverlappedResult(pipe, operation.as_ptr(), &mut count, 1) != 0 {
            return Ok(count as usize);
        }
    }
    Err(io::Error::new(
        io::ErrorKind::TimedOut,
        "named pipe I/O timed out",
    ))
}

impl Read for &PeerStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        // SAFETY: io waits for kernel completion while buf is exclusively borrowed.
        self.io(false, |pipe, operation| unsafe {
            ReadFile(
                pipe,
                buf.as_mut_ptr(),
                buf.len().min(u32::MAX as usize) as u32,
                null_mut(),
                operation,
            )
        })
    }
}

impl Read for PeerStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        (&*self).read(buf)
    }
}

impl Write for &PeerStream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        // SAFETY: io waits for kernel completion while buf is borrowed.
        self.io(true, |pipe, operation| unsafe {
            WriteFile(
                pipe,
                buf.as_ptr(),
                buf.len().min(u32::MAX as usize) as u32,
                null_mut(),
                operation,
            )
        })
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl Write for PeerStream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        (&*self).write(buf)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub fn connect(path: &Path, deadline: Instant) -> io::Result<PeerStream> {
    trust_socket_path(path)?;
    let name = wide(path.as_os_str())?;
    let user = UserSid::current()?;
    loop {
        // SAFETY: name is terminated. Identification prevents a planted listener from
        // impersonating us even if it can see the initial connection.
        let raw = unsafe {
            CreateFileW(
                name.as_ptr(),
                GENERIC_READ | GENERIC_WRITE | READ_CONTROL,
                0,
                null(),
                OPEN_EXISTING,
                FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
                null_mut(),
            )
        };
        match handle(raw) {
            Ok(pipe) => {
                inspect_security(pipe.as_raw_handle(), user.as_ptr(), false)?;
                return Ok(PeerStream::new(pipe));
            }
            Err(error) if error.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) => {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return Err(io::ErrorKind::TimedOut.into());
                }
                let millis = remaining.as_millis().clamp(1, u128::from(INFINITE - 1)) as u32;
                // SAFETY: name is valid and this waits at most the caller's remaining budget.
                if unsafe { WaitNamedPipeW(name.as_ptr(), millis) } == 0 {
                    return Err(io::Error::last_os_error());
                }
            }
            Err(error) => return Err(error),
        }
    }
}

#[derive(Clone)]
pub struct EndpointListener(Arc<Listener>);

struct Listener {
    name: Vec<u16>,
    pending: Mutex<PendingAccept>,
}

pub(crate) struct PendingAccept {
    pipe: Option<OwnedHandle>,
    operation: Box<UnsafeCell<OVERLAPPED>>,
    _event: OwnedHandle,
    state: AcceptState,
}

enum AcceptState {
    New,
    Pending,
    Finished(u32),
}

// SAFETY: the OVERLAPPED is pinned in its Box and tied to the owned pipe and event.
// The listener mutex serializes callers, and Drop cancels and reaps pending I/O.
unsafe impl Send for PendingAccept {}

impl PendingAccept {
    pub(crate) fn bind_once(path: &Path) -> io::Result<Self> {
        trust_socket_path(path)?;
        Self::new(&wide(path.as_os_str())?, true)
    }

    pub(crate) fn accept_once(&mut self) -> io::Result<PeerStream> {
        self.poll()?;
        Ok(PeerStream::new(self.pipe.take().unwrap()))
    }

    fn new(name: &[u16], first: bool) -> io::Result<Self> {
        let security = PrivateSecurity::new(GENERIC_READ | GENERIC_WRITE, false)?;
        let open_mode = PIPE_ACCESS_DUPLEX
            | FILE_FLAG_OVERLAPPED
            | if first {
                FILE_FLAG_FIRST_PIPE_INSTANCE
            } else {
                0
            };
        let pipe = security.with_attributes(|attributes| {
            // SAFETY: attributes and the terminated pipe name stay live during this call.
            unsafe {
                CreateNamedPipeW(
                    name.as_ptr(),
                    open_mode,
                    PIPE_REJECT_REMOTE_CLIENTS,
                    PIPE_UNLIMITED_INSTANCES,
                    PIPE_BUFFER,
                    PIPE_BUFFER,
                    0,
                    attributes,
                )
            }
        })?;
        let pipe = handle(pipe)?;
        let event = handle(unsafe { CreateEventW(null(), 1, 0, null()) })?;
        let operation = Box::new(UnsafeCell::new(OVERLAPPED {
            hEvent: event.as_raw_handle(),
            ..Default::default()
        }));
        Ok(Self {
            pipe: Some(pipe),
            operation,
            _event: event,
            state: AcceptState::New,
        })
    }

    fn poll(&mut self) -> io::Result<()> {
        let pipe = self.pipe.as_ref().unwrap().as_raw_handle();
        // SAFETY: each instance owns a pinned OVERLAPPED and its event.
        let status = unsafe {
            // Keep the finished state if allocating the next instance failed.
            let success = match self.state {
                AcceptState::New => ConnectNamedPipe(pipe, self.operation.get()),
                AcceptState::Pending => GetOverlappedResult(pipe, self.operation.get(), &mut 0, 0),
                AcceptState::Finished(status) => return win32_status(status),
            };
            if success != 0 { 0 } else { GetLastError() }
        };
        if matches!(status, ERROR_IO_PENDING | ERROR_IO_INCOMPLETE) {
            self.state = AcceptState::Pending;
            return Err(io::ErrorKind::WouldBlock.into());
        }
        let status = if status == ERROR_PIPE_CONNECTED {
            0
        } else {
            status
        };
        self.state = AcceptState::Finished(status);
        win32_status(status)
    }
}

impl Drop for PendingAccept {
    fn drop(&mut self) {
        if matches!(self.state, AcceptState::Pending) {
            let pipe = self.pipe.as_ref().unwrap().as_raw_handle();
            // SAFETY: pending kernel I/O must finish before freeing its OVERLAPPED or event.
            unsafe {
                CancelIoEx(pipe, self.operation.get());
                GetOverlappedResult(pipe, self.operation.get(), &mut 0, 1);
            }
        }
    }
}

pub(crate) fn wait_for_client(listener: &EndpointListener) -> io::Result<()> {
    use windows_sys::Win32::System::Threading::WaitForSingleObject;
    let pending = listener.0.pending.lock().unwrap();
    // A broken client can leave a fresh instance which still needs ConnectNamedPipe.
    if matches!(pending.state, AcceptState::Pending) {
        // SAFETY: the pending accept owns the event until we release the lock.
        if unsafe { WaitForSingleObject(pending._event.as_raw_handle(), 250) }
            == windows_sys::Win32::Foundation::WAIT_FAILED
        {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

impl EndpointListener {
    fn bind(path: &Path) -> Result<Self, PublishError> {
        trust_socket_path(path)?;
        let name = wide(path.as_os_str())?;
        let pending = match PendingAccept::new(&name, true) {
            Ok(pipe) => pipe,
            Err(error) if error.raw_os_error() == Some(ERROR_ACCESS_DENIED as i32) => {
                // An existing name is adoptable only if a verified peer answers.
                let reason = if connect(path, Instant::now() + Duration::from_millis(500)).is_ok() {
                    "occupied"
                } else {
                    "inconclusive"
                };
                return Err(PublishError::Unavailable(reason));
            }
            Err(error) => return Err(error.into()),
        };
        Ok(Self(Arc::new(Listener {
            name,
            pending: Mutex::new(pending),
        })))
    }

    pub fn try_clone(&self) -> io::Result<Self> {
        Ok(self.clone())
    }

    pub fn accept(&self) -> io::Result<(PeerStream, ())> {
        let mut pending = self.0.pending.lock().unwrap();
        let result = pending.poll();
        if result
            .as_ref()
            .is_err_and(|error| error.kind() == io::ErrorKind::WouldBlock)
        {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        // Create the replacement before releasing the old handle to keep the name reserved.
        // A client can connect as soon as CreateNamedPipeW returns. poll handles a client
        // that disconnects before ConnectNamedPipe runs on the new instance.
        let next = PendingAccept::new(&self.0.name, false)?;
        let mut accepted = std::mem::replace(&mut *pending, next);
        match result {
            Ok(()) => Ok((PeerStream::new(accepted.pipe.take().unwrap()), ())),
            Err(error)
                if matches!(
                    error.raw_os_error().map(|code| code as u32),
                    Some(ERROR_NO_DATA | ERROR_BROKEN_PIPE | ERROR_PIPE_NOT_CONNECTED)
                ) =>
            {
                Err(io::ErrorKind::WouldBlock.into())
            }
            Err(error) => Err(error),
        }
    }
}

pub struct Endpoint {
    pub listener: EndpointListener,
    pub token: String,
    paths: Paths,
    record: PidFile,
}

impl Endpoint {
    pub fn publish(paths: Paths, identity: &Identity) -> Result<Self, PublishError> {
        files::ensure_dir(&paths.runtime, true, 0)?;
        let listener = EndpointListener::bind(&paths.socket)?;
        let token = files::random_hex(32)?;
        let record = PidFile::from(identity);
        let endpoint = Self {
            listener,
            token,
            paths,
            record,
        };
        // Exclusive ownership of the pipe is the publication lock. An old PID or token
        // file can remain after a crash and is replaced only while holding the name.
        files::atomic(&endpoint.paths.pid, &serde_json::to_vec(&endpoint.record)?)?;
        files::atomic(
            &endpoint.paths.token,
            format!("{}\n", endpoint.token).as_bytes(),
        )?;
        Ok(endpoint)
    }

    pub fn owned(&self) -> bool {
        files::read_private(&self.paths.pid, 4096)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<PidFile>(&bytes).ok())
            .as_ref()
            == Some(&self.record)
    }

    pub fn lost(&self) -> bool {
        match files::read_private(&self.paths.pid, 4096) {
            Ok(bytes) => serde_json::from_slice::<PidFile>(&bytes).is_ok_and(|record| {
                record.pid != self.record.pid || record.launch_nonce != self.record.launch_nonce
            }),
            Err(error) => error.kind() == io::ErrorKind::NotFound,
        }
    }
}

impl Drop for Endpoint {
    fn drop(&mut self) {
        files::remove_if(&self.paths.token, 4096, |bytes, _| {
            bytes.strip_suffix(b"\n").unwrap_or(bytes) == self.token.as_bytes()
        });
        files::remove_if(&self.paths.pid, 4096, |bytes, _| {
            serde_json::from_slice::<PidFile>(bytes).is_ok_and(|record| record == self.record)
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::Security::{CreateWellKnownSid, WinWorldSid};

    pub(super) fn test_pipe() -> (PathBuf, EndpointListener) {
        let path = PathBuf::from(format!(
            "{PIPE_PREFIX}moshi-test-{}",
            files::random_hex(12).unwrap()
        ));
        let listener = EndpointListener::bind(&path)
            .ok()
            .expect("publish test pipe");
        (path, listener)
    }

    pub(super) fn accept_peer(listener: &EndpointListener, deadline: Instant) -> PeerStream {
        loop {
            match listener.accept() {
                Ok((peer, ())) => return peer,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    assert!(Instant::now() < deadline, "accept timed out");
                    std::thread::sleep(Duration::from_millis(1));
                }
                Err(error) => panic!("accept failed: {error}"),
            }
        }
    }

    #[test]
    fn pipe_name_matches_node_win32_resolve() {
        let path = socket_path(
            r"C:/Users/ALİCE/終端/../ΡΟΦΙΛ\daemon",
            "moshi-v1-0.9.5+rust.sock",
        )
        .unwrap();
        assert_eq!(path, Path::new(r"\\.\pipe\moshi-hub-193d1f66be9f62ed6212084f"));
    }

    #[test]
    fn paths_must_name_a_single_local_pipe() {
        assert!(trust_socket_path(Path::new(r"\\.\PiPe\moshi-test")).is_ok());
        for path in [
            PIPE_PREFIX,
            r"\\.\pipe\name\next",
            r"\\.\pipe\name/next",
            r"\\.\pipe\name..other",
            r"\\server\pipe\name",
        ] {
            assert_eq!(
                trust_socket_path(Path::new(path)).unwrap_err().kind(),
                io::ErrorKind::InvalidInput
            );
        }
    }

    #[test]
    fn accept_replaces_disconnected_instances() {
        let (path, listener) = test_pipe();
        let deadline = Instant::now() + Duration::from_secs(3);
        // The first client closes before the listener calls ConnectNamedPipe.
        drop(connect(&path, deadline).unwrap());
        assert!(matches!(listener.accept(), Err(e) if e.kind() == io::ErrorKind::WouldBlock));

        // Exercise the same replacement path when an overlapped accept reports a broken pipe.
        listener.0.pending.lock().unwrap().state = AcceptState::Finished(ERROR_BROKEN_PIPE);
        assert!(matches!(listener.accept(), Err(e) if e.kind() == io::ErrorKind::WouldBlock));
        let _client = connect(&path, deadline).unwrap();
        let _server = accept_peer(&listener, deadline);
    }

    #[test]
    fn shutting_down_writes_preserves_pending_reads_across_clones() {
        let (path, listener) = test_pipe();
        let timeout = Duration::from_secs(3);
        let deadline = Instant::now() + timeout;
        let mut client = connect(&path, deadline).unwrap();
        client.set_write_timeout(Some(timeout)).unwrap();
        let server = accept_peer(&listener, deadline);
        server.set_read_timeout(Some(timeout)).unwrap();

        std::thread::scope(|scope| {
            let read_byte = || {
                let mut byte = [0];
                let count = (&server).read(&mut byte)?;
                Ok::<_, io::Error>((count, byte[0]))
            };
            let wait_for_read = || {
                let deadline = Instant::now() + timeout;
                while server.0.options.lock().unwrap().read.pending.is_empty() {
                    assert!(Instant::now() < deadline, "read did not become pending");
                    std::thread::sleep(Duration::from_millis(1));
                }
            };
            let reading = scope.spawn(read_byte);
            wait_for_read();
            let clone = server.try_clone().unwrap();
            clone.shutdown(Shutdown::Write).unwrap();
            assert_eq!(
                (&server).write(b"x").unwrap_err().kind(),
                io::ErrorKind::BrokenPipe
            );
            client.write_all(b"a").unwrap();
            assert_eq!(reading.join().unwrap().unwrap(), (1, b'a'));

            let reading = scope.spawn(read_byte);
            wait_for_read();
            clone.shutdown(Shutdown::Read).unwrap();
            assert_eq!(reading.join().unwrap().unwrap(), (0, 0));
        });
    }

    #[test]
    fn owner_check_refuses_a_different_sid_on_the_connected_handle() {
        let (path, listener) = test_pipe();
        let peer = connect(&path, Instant::now() + Duration::from_secs(3)).unwrap();
        let mut sid = [0usize; 16];
        let mut size = size_of_val(&sid) as u32;
        // SAFETY: sid is aligned and has space for any well-known SID.
        let ptr = sid.as_mut_ptr().cast();
        assert_ne!(
            unsafe { CreateWellKnownSid(WinWorldSid, null_mut(), ptr, &mut size) },
            0
        );
        let error = inspect_security(peer.0.handle.as_raw_handle(), ptr, false).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
        drop(listener);
    }
}
