use std::ffi::c_void;
use std::io;
use std::path::PathBuf;
use std::ptr::null_mut;

use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};

#[repr(C)]
struct SecurityAttributes {
    length: u32,
    descriptor: *mut c_void,
    inherit: i32,
}

#[repr(C)]
struct TokenUser {
    sid: *mut c_void,
    attributes: u32,
}

#[link(name = "advapi32")]
unsafe extern "system" {
    fn GetTokenInformation(
        token: *mut c_void,
        class: i32,
        information: *mut c_void,
        length: u32,
        needed: *mut u32,
    ) -> i32;
    fn ConvertSidToStringSidW(sid: *mut c_void, text: *mut *mut u16) -> i32;
    fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
        text: *const u16,
        revision: u32,
        descriptor: *mut *mut c_void,
        size: *mut u32,
    ) -> i32;
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn LocalFree(memory: *mut c_void) -> *mut c_void;
    fn lstrlenW(text: *const u16) -> i32;
}

#[link(name = "bcrypt")]
unsafe extern "system" {
    fn BCryptGenRandom(provider: *mut c_void, buffer: *mut u8, len: u32, flags: u32) -> i32;
}

struct LocalAllocation(*mut c_void);

impl Drop for LocalAllocation {
    fn drop(&mut self) {
        // SAFETY: The allocation came from a Win32 API that uses LocalAlloc.
        unsafe { LocalFree(self.0) };
    }
}

pub(super) fn private_pipe() -> io::Result<(PathBuf, NamedPipeServer)> {
    let mut nonce = 0u128;
    // SAFETY: Null selects the system-preferred RNG with flag 2, and nonce has 16 writable bytes.
    if unsafe { BCryptGenRandom(null_mut(), (&mut nonce as *mut u128).cast(), 16, 2) } != 0 {
        return Err(io::Error::other("Unable to generate SSH askpass pipe name"));
    }
    let endpoint = PathBuf::from(format!(r"\\.\pipe\elo-askpass-{nonce:032x}"));
    // A protected DACL with only the process user's SID excludes other local users.
    let sddl: Vec<u16> = format!("D:P(A;;GA;;;{})\0", current_user_sid()?)
        .encode_utf16()
        .collect();
    let mut descriptor = null_mut();
    // SAFETY: sddl is NUL-terminated and descriptor is a valid out pointer.
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            1,
            &mut descriptor,
            null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let descriptor = LocalAllocation(descriptor);
    let mut attributes = SecurityAttributes {
        length: size_of::<SecurityAttributes>() as u32,
        descriptor: descriptor.0,
        inherit: 0,
    };
    // SAFETY: attributes and its descriptor remain valid for the CreateNamedPipeW call.
    let pipe = unsafe {
        ServerOptions::new()
            .first_pipe_instance(true)
            .max_instances(1)
            .reject_remote_clients(true)
            .create_with_security_attributes_raw(
                &endpoint,
                (&mut attributes as *mut SecurityAttributes).cast(),
            )
    }?;
    Ok((endpoint, pipe))
}

fn current_user_sid() -> io::Result<String> {
    const TOKEN_USER: i32 = 1;
    // GetCurrentProcessToken returns this pseudo-handle, which does not need closing.
    let token = -4_isize as *mut c_void;
    // TOKEN_USER with its inline SID (at most 68 bytes) fits in this aligned buffer.
    let mut data = [0usize; 32];
    let mut needed = 0;
    // SAFETY: data is aligned and writable for the supplied byte length.
    if unsafe {
        GetTokenInformation(
            token,
            TOKEN_USER,
            data.as_mut_ptr().cast(),
            size_of_val(&data) as u32,
            &mut needed,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: GetTokenInformation initialized the structure and its SID stays in data.
    let user = unsafe { &*data.as_ptr().cast::<TokenUser>() };
    let mut sid = null_mut();
    // SAFETY: user.sid points to a valid SID and sid is a valid out pointer.
    if unsafe { ConvertSidToStringSidW(user.sid, &mut sid) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let _allocation = LocalAllocation(sid.cast());
    // SAFETY: ConvertSidToStringSidW allocated a NUL-terminated UTF-16 string.
    let text = unsafe { std::slice::from_raw_parts(sid, lstrlenW(sid) as usize) };
    String::from_utf16(text).map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
}
