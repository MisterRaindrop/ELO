//! On systems without MSG_CMSG_CLOEXEC no child may inherit a received
//! descriptor between recvmsg and the final F_SETFD (including error paths).
use std::{
    io,
    process::{Child, Command},
};

#[cfg(not(target_os = "linux"))]
static FORK: std::sync::RwLock<()> = std::sync::RwLock::new(());

#[cfg(not(target_os = "linux"))]
pub(crate) fn receiving() -> std::sync::RwLockWriteGuard<'static, ()> {
    FORK.write().unwrap_or_else(|p| p.into_inner())
}

pub(crate) fn spawn(command: &mut Command) -> io::Result<Child> {
    #[cfg(not(target_os = "linux"))]
    let _guard = FORK.read().unwrap_or_else(|p| p.into_inner());
    command.spawn()
}

#[cfg(all(test, target_os = "macos"))]
#[test]
fn receiving_excludes_fork_until_cloexec() {
    use std::sync::mpsc;
    let guard = receiving();
    let (tx, rx) = mpsc::channel();
    let worker = std::thread::spawn(move || {
        tx.send(()).unwrap();
        let mut child = spawn(&mut Command::new("/usr/bin/true")).unwrap();
        tx.send(()).unwrap();
        assert!(child.wait().unwrap().success());
    });
    rx.recv().unwrap();
    assert!(
        rx.recv_timeout(std::time::Duration::from_millis(30))
            .is_err()
    );
    drop(guard);
    worker.join().unwrap();
}
