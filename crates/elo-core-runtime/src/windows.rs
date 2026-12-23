//! Owner-only DACLs for runtime directories, token files, and local pipes.

use std::ffi::c_void;
use std::fs::File;
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::MetadataExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::path::Path;
use std::ptr::{null, null_mut};
use std::slice;

use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};

use crate::files::denied;

type Ptr = *mut c_void;
const READ_CONTROL: u32 = 0x0002_0000;
const GENERIC_READ: u32 = 0x8000_0000;
const GENERIC_WRITE: u32 = 0x4000_0000;
const SHARE_ALL: u32 = 7;
const REPARSE_POINT: u32 = 0x400;
const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
const BACKUP_SEMANTICS: u32 = 0x0200_0000;
const OPEN_EXISTING: u32 = 3;
const CREATE_NEW: u32 = 1;

#[repr(C)]
struct SecurityAttributes {
    length: u32,
    descriptor: Ptr,
    inherit_handle: i32,
}

#[repr(C)]
struct Acl {
    revision: u8,
    reserved: u8,
    size: u16,
    ace_count: u16,
    reserved2: u16,
}

#[repr(C)]
struct AllowAce {
    kind: u8,
    flags: u8,
    size: u16,
    mask: u32,
    sid_start: u32,
}

#[repr(C)]
#[derive(Default)]
struct FileInformation {
    attributes: u32,
    created: [u32; 2],
    accessed: [u32; 2],
    written: [u32; 2],
    volume: u32,
    size: [u32; 2],
    links: u32,
    index: [u32; 2],
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetCurrentProcess() -> RawHandle;
    fn LocalFree(value: Ptr) -> Ptr;
    fn CreateDirectoryW(name: *const u16, attributes: *const SecurityAttributes) -> i32;
    fn CreateFileW(
        name: *const u16,
        access: u32,
        share: u32,
        attributes: *const SecurityAttributes,
        disposition: u32,
        flags: u32,
        template: RawHandle,
    ) -> RawHandle;
    fn MoveFileExW(source: *const u16, destination: *const u16, flags: u32) -> i32;
    fn GetFileInformationByHandle(handle: RawHandle, information: *mut FileInformation) -> i32;
}

#[link(name = "advapi32")]
unsafe extern "system" {
    fn OpenProcessToken(process: RawHandle, access: u32, token: *mut RawHandle) -> i32;
    fn GetTokenInformation(
        token: RawHandle,
        class: u32,
        data: Ptr,
        length: u32,
        needed: *mut u32,
    ) -> i32;
    fn ConvertSidToStringSidW(sid: Ptr, text: *mut *mut u16) -> i32;
    fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
        text: *const u16,
        revision: u32,
        descriptor: *mut Ptr,
        length: *mut u32,
    ) -> i32;
    fn GetSecurityInfo(
        handle: RawHandle,
        kind: u32,
        info: u32,
        owner: *mut Ptr,
        group: *mut Ptr,
        dacl: *mut *mut Acl,
        sacl: *mut *mut Acl,
        descriptor: *mut Ptr,
    ) -> u32;
    fn GetAce(acl: *mut Acl, index: u32, ace: *mut Ptr) -> i32;
    fn EqualSid(first: Ptr, second: Ptr) -> i32;
}

struct Local(Ptr);

impl Drop for Local {
    fn drop(&mut self) {
        // SAFETY: this wraps a LocalAlloc result or NULL.
        unsafe { LocalFree(self.0) };
    }
}

struct UserSid(Vec<usize>);

impl UserSid {
    fn current() -> io::Result<Self> {
        let mut raw = null_mut();
        let mut needed = 0;
        // SAFETY: token and size are output parameters. The second call uses an aligned buffer.
        unsafe {
            ok(OpenProcessToken(GetCurrentProcess(), 8, &mut raw))?;
            let token = OwnedHandle::from_raw_handle(raw);
            GetTokenInformation(token.as_raw_handle(), 1, null_mut(), 0, &mut needed);
            if needed == 0 {
                return Err(io::Error::last_os_error());
            }
            let mut buffer = vec![0usize; (needed as usize).div_ceil(size_of::<usize>())];
            ok(GetTokenInformation(
                token.as_raw_handle(),
                1,
                buffer.as_mut_ptr().cast(),
                needed,
                &mut needed,
            ))?;
            Ok(Self(buffer))
        }
    }

    fn pointer(&self) -> Ptr {
        // SAFETY: TOKEN_USER begins with SID_AND_ATTRIBUTES, whose first field is a PSID.
        unsafe { *self.0.as_ptr().cast::<Ptr>() }
    }

    fn security(&self, permissions: &str, inheritance: &str) -> io::Result<Local> {
        let mut text = null_mut();
        // SAFETY: the token buffer contains a valid SID and both returned pointers use LocalAlloc.
        unsafe {
            ok(ConvertSidToStringSidW(self.pointer(), &mut text))?;
            let _text_guard = Local(text.cast());
            let mut length = 0;
            while *text.add(length) != 0 {
                length += 1;
            }
            let sid = String::from_utf16_lossy(slice::from_raw_parts(text, length));
            let sddl: Vec<_> = format!("O:{sid}D:P(A;{inheritance};{permissions};;;{sid})")
                .encode_utf16()
                .chain([0])
                .collect();
            let mut descriptor = Local(null_mut());
            ok(ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                1,
                &mut descriptor.0,
                null_mut(),
            ))?;
            Ok(descriptor)
        }
    }
}

fn ok(value: i32) -> io::Result<()> {
    if value == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn wide(path: &Path) -> io::Result<Vec<u16>> {
    let mut name: Vec<_> = path.as_os_str().encode_wide().collect();
    if name.contains(&0) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "NUL in Windows path",
        ));
    }
    name.push(0);
    Ok(name)
}

fn attributes(descriptor: &Local) -> SecurityAttributes {
    SecurityAttributes {
        length: size_of::<SecurityAttributes>() as u32,
        descriptor: descriptor.0,
        inherit_handle: 0,
    }
}

fn open(
    path: &Path,
    access: u32,
    flags: u32,
    attrs: Option<&SecurityAttributes>,
) -> io::Result<File> {
    let name = wide(path)?;
    // SAFETY: the path and optional security attributes live through the call.
    let raw = unsafe {
        CreateFileW(
            name.as_ptr(),
            access,
            SHARE_ALL,
            attrs.map_or(null(), std::ptr::from_ref),
            if attrs.is_some() {
                CREATE_NEW
            } else {
                OPEN_EXISTING
            },
            flags,
            null_mut(),
        )
    };
    if raw as isize == -1 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: CreateFileW returned a new owned file handle.
    Ok(File::from(unsafe { OwnedHandle::from_raw_handle(raw) }))
}

pub(crate) fn verify_owner_only(handle: RawHandle) -> io::Result<()> {
    let user = UserSid::current()?;
    let mut owner = null_mut();
    let mut dacl = null_mut();
    let mut descriptor = Local(null_mut());
    let mut ace = null_mut();
    // SAFETY: pointers returned by GetSecurityInfo borrow descriptor until it is freed.
    unsafe {
        // SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION.
        let status = GetSecurityInfo(
            handle,
            1,
            5,
            &mut owner,
            null_mut(),
            &mut dacl,
            null_mut(),
            &mut descriptor.0,
        );
        if status != 0 {
            return Err(io::Error::from_raw_os_error(status as i32));
        }
        if owner.is_null()
            || EqualSid(owner, user.pointer()) == 0
            || dacl.is_null()
            || (*dacl).ace_count != 1
            || GetAce(dacl, 0, &mut ace) == 0
        {
            return Err(denied("expected an owner-only DACL"));
        }
        // Only ACCESS_ALLOWED_ACE has the layout inspected here.
        let entry = ace.cast::<AllowAce>();
        if *ace.cast::<u8>() != 0
            || EqualSid((&raw mut (*entry).sid_start).cast(), user.pointer()) == 0
        {
            return Err(denied("expected an owner-only DACL"));
        }
    }
    Ok(())
}

pub(crate) fn private_dir(path: &Path) -> io::Result<()> {
    let name = wide(path)?;
    let security = UserSid::current()?.security("FA", "OICI")?;
    // SAFETY: the name and security descriptor are valid until the call returns.
    let result = unsafe { ok(CreateDirectoryW(name.as_ptr(), &attributes(&security))) };
    if let Err(error) = result
        && error.kind() != io::ErrorKind::AlreadyExists
    {
        return Err(error);
    }
    let dir = open(
        path,
        READ_CONTROL,
        OPEN_REPARSE_POINT | BACKUP_SEMANTICS,
        None,
    )?;
    let entry = dir.metadata()?;
    if !entry.is_dir() || is_reparse(&entry) {
        return Err(denied("expected a real private directory"));
    }
    verify_owner_only(dir.as_raw_handle())
}

pub(crate) fn private_open(path: &Path, write: bool, exclusive: bool) -> io::Result<File> {
    let security = if exclusive {
        Some(UserSid::current()?.security("FA", "")?)
    } else {
        None
    };
    let access = GENERIC_READ | if write { GENERIC_WRITE } else { 0 };
    let file = open(
        path,
        access,
        OPEN_REPARSE_POINT,
        security.as_ref().map(attributes).as_ref(),
    )?;
    let entry = file.metadata()?;
    if !entry.is_file() || is_reparse(&entry) || has_multiple_links(&file)? {
        return Err(denied("expected a real private file"));
    }
    verify_owner_only(file.as_raw_handle())?;
    Ok(file)
}

pub(crate) fn is_reparse(entry: &std::fs::Metadata) -> bool {
    entry.file_attributes() & REPARSE_POINT != 0
}

pub(crate) fn has_multiple_links(file: &File) -> io::Result<bool> {
    let mut info = FileInformation::default();
    // SAFETY: file owns the live handle and info is a writable BY_HANDLE_FILE_INFORMATION.
    unsafe { ok(GetFileInformationByHandle(file.as_raw_handle(), &mut info))? };
    Ok(info.links > 1)
}

pub(crate) fn bind_pipe(path: &Path, first: bool) -> io::Result<NamedPipeServer> {
    let security = UserSid::current()?.security("GA", "")?;
    let mut attrs = attributes(&security);
    // SAFETY: Tokio passes the attributes to CreateNamedPipeW while the descriptor is live.
    unsafe {
        ServerOptions::new()
            .first_pipe_instance(first)
            .reject_remote_clients(true)
            .create_with_security_attributes_raw(path, (&raw mut attrs).cast())
    }
}

pub(crate) fn replace(source: &Path, destination: &Path) -> io::Result<()> {
    let source = wide(source)?;
    let destination = wide(destination)?;
    // SAFETY: both paths are NUL-terminated. Flags request replacement and write-through.
    unsafe { ok(MoveFileExW(source.as_ptr(), destination.as_ptr(), 1 | 8)) }
}
