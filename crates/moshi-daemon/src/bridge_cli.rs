use std::fs::File;
use std::io::{self, Read, Write};
use std::net::Shutdown;
#[cfg(unix)]
use std::os::fd::AsFd;
#[cfg(unix)]
use std::os::unix::net::UnixStream;
#[cfg(windows)]
use std::os::windows::io::AsHandle;
use std::path::Path;

const BRIDGE_BUFFER_BYTES: usize = 32 * 1024;

// Explicit read/write avoids Linux std::io::copy's splice specialization hanging on SSH stdio pipes.
fn copy_stream(reader: &mut impl Read, writer: &mut impl Write) -> io::Result<()> {
    let mut buffer = [0u8; BRIDGE_BUFFER_BYTES];
    loop {
        match reader.read(&mut buffer) {
            Ok(0) => return Ok(()),
            Ok(count) => writer.write_all(&buffer[..count])?,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    }
}

pub fn run(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    let mut remote = UnixStream::connect(path)?;
    #[cfg(windows)]
    let mut remote = crate::endpoint::connect(
        path,
        std::time::Instant::now() + std::time::Duration::from_secs(4),
    )?;
    let mut upstream = remote.try_clone()?;
    #[cfg(unix)]
    let mut stdin = File::from(io::stdin().as_fd().try_clone_to_owned()?);
    #[cfg(unix)]
    let mut stdout = File::from(io::stdout().as_fd().try_clone_to_owned()?);
    #[cfg(windows)]
    let mut stdin = File::from(io::stdin().as_handle().try_clone_to_owned()?);
    #[cfg(windows)]
    let mut stdout = File::from(io::stdout().as_handle().try_clone_to_owned()?);
    stdout.write_all(b"MOSHI_BRIDGE_READY\n")?;

    // This direction may still be blocked on stdin when the peer closes. The
    // main thread owns the exit condition and deliberately does not join it.
    std::thread::Builder::new()
        .name("bridge-input".into())
        .spawn(move || match copy_stream(&mut stdin, &mut upstream) {
            Ok(()) => {
                let _ = upstream.shutdown(Shutdown::Write);
            }
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::BrokenPipe | io::ErrorKind::ConnectionReset
                ) => {}
            Err(error) => {
                let _ = writeln!(io::stderr(), "bridge input: {error}");
                let _ = upstream.shutdown(Shutdown::Write);
            }
        })?;
    copy_stream(&mut remote, &mut stdout)?;
    Ok(())
}
