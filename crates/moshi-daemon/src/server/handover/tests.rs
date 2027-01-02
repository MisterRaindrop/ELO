use super::*;
use crate::{
    emulation::TerminalEmulator,
    endpoint::{Paths, PeerStream},
    history::owner::Meta,
    protocol::Identity,
    server::{Config, init_history},
};
use serde_json::json;

fn daemon(root: &Path, version: &str) -> Arc<Server> {
    let runtime = root.join("runtime");
    ensure_dir(&runtime, false, 0o077).unwrap();
    let runtime = runtime.to_str().unwrap();
    let paths = Paths::new(runtime, version).unwrap();
    init_history(&paths).unwrap();
    Server::new(Config {
        home: root.to_owned(),
        runtime_argument: runtime.into(),
        shell: Some("/bin/sh".into()),
        terminal_env: Default::default(),
        paths,
        identity: Identity {
            pid: std::process::id(),
            started_at_ms: protocol::now_ms(),
            launch_nonce: version.into(),
            daemon_version: version.into(),
            protocol_version: protocol::VERSION,
            capabilities: protocol::CAPABILITIES,
            engine: "rust",
        },
        token: "test".into(),
        restore: false,
        relay_only: false,
        adoption: TIMEOUT,
        history_flush: Duration::from_secs(1),
        agent_check: Duration::from_secs(1),
    })
}

fn until(mut ready: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !ready() {
        assert!(Instant::now() < deadline, "timed out waiting for PTY");
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn pair() -> (Wire, Wire) {
    let (a, b) = PeerStream::pair().unwrap();
    let deadline = Instant::now() + TIMEOUT;
    (
        Wire::new(a, deadline).unwrap(),
        Wire::new(b, deadline).unwrap(),
    )
}

fn migrate(source: &Server, target: &Arc<Server>) -> io::Result<Vec<String>> {
    let ticket = Ticket::new(&source.config.paths.runtime, &random_hex(32)?)?;
    let (mut a, mut b) = pair();
    std::thread::scope(|scope| {
        let sender = scope.spawn(|| {
            let result = source.export_terminals(&ticket, &mut a);
            drop(a);
            result
        });
        let result = target.import_terminals(&ticket, &mut b);
        drop(b);
        let sent = sender.join().unwrap();
        let ids = result?;
        sent?;
        Ok(ids)
    })
}

fn create(server: &Arc<Server>, command: &str) -> Arc<Terminal> {
    let req = json!({"id":"live", "command":command, "cols":80, "rows":5});
    let mut state = server.state.lock().unwrap();
    assert!(server.create(&mut state, req.as_object().unwrap()).is_ok());
    state.sessions["live"].clone()
}

#[test]
fn real_shell_and_journal_survive_chain_and_rejected_transfer() {
    let root = tempfile::tempdir().unwrap();
    let a = daemon(root.path(), "one");
    let b = daemon(root.path(), "two");
    let c = daemon(root.path(), "three");
    let paths = &a.config.paths;
    let tool = endpoint::HookTool::prepare(paths).unwrap();
    let registry =
        endpoint::Registry::publish(root.path(), &a.config.runtime_argument, paths, &tool).unwrap();
    let binding = fs::read_dir(root.path().join(".moshi/daemons"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let terminal = create(
        &a,
        r#"trap 'exit 77' HUP; secret=kept; i=0; while [ "$i" -lt 20 ]; do echo "row-$i"; i=$((i+1)); done; while read cmd; do echo "$secret-$cmd-$$"; done"#,
    );
    until(|| {
        terminal
            .lock()
            .emulator
            .export_snapshot()
            .snapshot_ansi
            .contains("row-19")
    });
    let pid = terminal.lock().pty.pid;
    let dir = terminal.lock().dir.clone();
    // A deferred paste owns its original control FIFO until the physical
    // write has completed. Don't let its suffix cross a handover.
    let outstanding = a.input_drains.clone();
    assert!(migrate(&a, &b).is_err());
    assert!(a.state.lock().unwrap().accepting());
    drop(outstanding);
    {
        let mut s = terminal.lock();
        s.options.insert("@moshi_state".into(), "working".into());
        s.hook_payloads.insert("stop".into(), "kept".into());
        s.subagents.insert("a".into(), json!({"id":"a"}));
        s.record = Some(
            serde_json::from_value(json!({"version":2,"pid":pid,"agent":"codex","running":true}))
                .unwrap(),
        );
        s.record
            .as_ref()
            .unwrap()
            .write(root.path(), "live")
            .unwrap();
    }
    // A collision is detected *after* the sender has parked and sent a real descriptor.
    b.state
        .lock()
        .unwrap()
        .sessions
        .insert("live".into(), terminal.clone());
    assert!(migrate(&a, &b).is_err());
    b.state.lock().unwrap().sessions.clear();
    assert!(
        fs::read_to_string(&binding)
            .unwrap()
            .contains("moshi-v1-one.sock")
    );
    assert!(a.state.lock().unwrap().accepting());
    assert!(terminal.lock().write(b"rollback\r".to_vec()));
    until(|| {
        terminal
            .lock()
            .emulator
            .export_snapshot()
            .snapshot_ansi
            .contains("kept-rollback")
    });
    let lineage = terminal.identity.clone();
    drop(terminal);
    for (source, target) in [(&a, &b), (&b, &c)] {
        assert_eq!(migrate(source, target).unwrap(), ["live"]);
        source.close();
        assert_eq!(
            fs::read_to_string(&binding).unwrap().lines().nth(2),
            target.config.paths.socket.to_str()
        );
        assert!(source.terminals().is_empty());
        let t = target.terminals().pop().unwrap();
        let meta = Meta::read(&dir).unwrap();
        assert_eq!(meta.owner_nonce, target.claimant.nonce);
        assert_eq!(meta.terminal_identity.as_ref(), Some(&lineage));
        assert!(!dir.join("tombstone").exists());
        let mut s = t.lock();
        assert_eq!(s.pty.pid, pid);
        assert!(!s.restored);
        let snapshot = s.emulator.export_snapshot();
        assert!(snapshot.scrollback_lines >= 15 && snapshot.snapshot_ansi.contains("row-0"));
        assert_eq!(s.options["@moshi_state"], "working");
        assert_eq!(s.hook_payloads["stop"], "kept");
        assert_eq!(s.subagents["a"]["id"], "a");
        assert_eq!(s.record.as_ref().unwrap().pid, pid);
        assert!(s.write(format!("{}\r", meta.owner_nonce).into_bytes()));
        drop(s);
        until(|| {
            t.lock()
                .emulator
                .export_snapshot()
                .snapshot_ansi
                .contains(&format!("kept-{}-{pid}", meta.owner_nonce))
        });
        target.flush_all();
    }
    drop(registry);
    assert!(binding.exists());
    let t = c.terminals().pop().unwrap();
    assert!(t.lock().write(vec![4]));
    until(|| c.terminals().is_empty());
    assert!(t.lock().meta.ended_at.is_some());
    c.close();
    assert!(!binding.exists());
}

#[test]
fn adopted_terminal_ignoring_hup_escalates() {
    let root = tempfile::tempdir().unwrap();
    let a = daemon(root.path(), "one");
    let b = daemon(root.path(), "two");
    let t = create(&a, "trap '' HUP; echo alive; exec sleep 30");
    until(|| {
        t.lock()
            .emulator
            .export_snapshot()
            .snapshot_ansi
            .contains("alive")
    });
    drop(t);
    migrate(&a, &b).unwrap();
    let t = b.terminals().pop().unwrap();
    t.lock().kill();
    t.lock().killing = Some(Instant::now());
    b.tick(false, false);
    until(|| b.terminals().is_empty());
    assert!(t.lock().escalated);
}

#[test]
fn rejects_non_tty_wrong_secret_and_unsafe_rendezvous() {
    let root = tempfile::tempdir().unwrap();
    let runtime = root.path().join("runtime");
    assert!(Ticket::new(&runtime, "../escape").is_err());
    let ticket = Ticket::new(&runtime, &random_hex(32).unwrap()).unwrap();
    std::os::unix::fs::symlink("/dev/null", &ticket.socket).unwrap();
    assert!(ticket.check_socket().is_err());
    let (mut a, mut b) = pair();
    a.send_fd(&std::fs::File::open("/dev/null").unwrap())
        .unwrap();
    assert!(b.receive_fd().is_err());
    a.send(&[0; 32]).unwrap();
    assert!(ticket.authenticate(&mut b, true).is_err());
}

// Exercise a real parent exit even where the test runner cannot bind a
// filesystem socket. Only the listener is replaced by an inherited socketpair.
#[test]
fn live_shell_survives_exporting_process_exit() {
    use std::os::fd::{AsFd, OwnedFd};
    use std::process::{Command, Stdio};
    const TICKET: &str = "MOSHI_TEST_HANDOVER_TICKET";
    if let Ok(secret) = std::env::var(TICKET) {
        let root = std::env::current_dir().unwrap();
        let source = daemon(&root, "parent");
        let ticket = Ticket::new(&source.config.paths.runtime, &secret).unwrap();
        let socket = PeerStream::from(io::stdin().as_fd().try_clone_to_owned().unwrap());
        let mut wire = Wire::new(socket, Instant::now() + TIMEOUT).unwrap();
        let t = create(
            &source,
            r#"trap 'echo hup > hup; exit 1' HUP
            export FLAG=inherited; sleep 60 & job=$!
            echo "$$-$job" > pids
            while read action; do
                case "$action" in
                    quit) kill "$job"; exit;;
                    *) kill -0 "$job" && echo "$FLAG-$action-$$-$job";;
                esac
            done"#,
        );
        until(|| root.join("pids").is_file());
        drop(t);
        source.export_terminals(&ticket, &mut wire).unwrap();
        assert!(source.terminals().is_empty());
        return;
    }
    let root = tempfile::tempdir().unwrap();
    let b = daemon(root.path(), "second");
    let ticket = Ticket::new(&b.config.paths.runtime, &random_hex(32).unwrap()).unwrap();
    let (left, right) = PeerStream::pair().unwrap();
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            concat!(
                module_path!(),
                "::live_shell_survives_exporting_process_exit"
            )
            .split_once("::")
            .unwrap()
            .1,
        ])
        .current_dir(root.path())
        .env(TICKET, &ticket.secret)
        .stdin(Stdio::from(OwnedFd::from(left)))
        .spawn()
        .unwrap();
    let mut wire = Wire::new(right, Instant::now() + TIMEOUT).unwrap();
    assert_eq!(b.import_terminals(&ticket, &mut wire).unwrap(), ["live"]);
    assert!(child.wait().unwrap().success());
    let pids = fs::read_to_string(root.path().join("pids")).unwrap();
    let c = daemon(root.path(), "third");
    for (server, action) in [(&b, "first"), (&c, "second")] {
        if action == "second" {
            migrate(&b, &c).unwrap();
        }
        let t = server.terminals().pop().unwrap();
        assert!(t.lock().write(format!("{action}\r").into_bytes()));
        until(|| {
            t.lock()
                .emulator
                .export_snapshot()
                .snapshot_ansi
                .contains(&format!("inherited-{action}-{}", pids.trim()))
        });
        assert!(!root.path().join("hup").exists());
        let (pid, job) = pids.trim().split_once('-').unwrap();
        assert_eq!(t.lock().pty.pid.to_string(), pid);
        let rows = server.process_cache.rows();
        assert!(crate::session::process::descendant(
            &rows,
            job.parse().unwrap(),
            pid.parse().unwrap()
        ));
    }
    assert!(c.terminals()[0].lock().write(b"quit\r".to_vec()));
    until(|| c.terminals().is_empty());
}

#[test]
fn disconnect_after_staging_does_not_consume_output_or_close_the_pty() {
    let root = tempfile::tempdir().unwrap();
    let a = daemon(root.path(), "sender");
    let b = daemon(root.path(), "receiver");
    let t = create(&a, "while read text; do echo alive-$text; done");
    let ticket = Ticket::new(&a.config.paths.runtime, &random_hex(32).unwrap()).unwrap();
    let (mut left, mut right) = pair();
    std::thread::scope(|scope| {
        let receiver = scope.spawn(|| b.import_terminals(&ticket, &mut right));
        ticket.authenticate(&mut left, true).unwrap();
        let _: Claimant = left.receive().unwrap();
        let gate = t.lock().pty.gate.clone();
        gate.pause();
        gate.wait(left.deadline).unwrap();
        a.flush_all();
        let cursor = t
            .lock()
            .journal
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .cursor()
            .unwrap();
        let (master, state) = t.lock().transfer(cursor).unwrap();
        left.send_json(&(&a.claimant, 1, "sender")).unwrap();
        left.send_fd(&master).unwrap();
        left.send_json(&(state, t.lock().screen.shell_state()))
            .unwrap();
        left.expect(b'S').unwrap();
        left.send_json(&t.lock().hook_state()).unwrap();
        let mut reply = [0; 3];
        left.read(&mut reply).unwrap();
        assert_eq!(&reply, b"ACK");
        drop(left);
        assert!(receiver.join().unwrap().is_err());
        assert!(b.terminals().is_empty());
        gate.release(false);
    });
    assert!(t.lock().write(b"rollback\r".to_vec()));
    until(|| {
        t.lock()
            .emulator
            .export_snapshot()
            .snapshot_ansi
            .contains("alive-rollback")
    });
    assert_eq!(Meta::read(&t.lock().dir).unwrap().owner_nonce, "sender");
    t.lock().kill();
    until(|| a.terminals().is_empty());
}

#[test]
fn rollback_after_metadata_publication_restores_claim_and_keeps_late_hook() {
    use std::os::fd::AsRawFd;
    let root = tempfile::tempdir().unwrap();
    let a = daemon(root.path(), "previous");
    let b = daemon(root.path(), "next");
    let t = create(&a, "while read text; do echo preserved-$text; done");
    let ticket = Ticket::new(&a.config.paths.runtime, &random_hex(32).unwrap()).unwrap();
    let (mut left, mut right) = pair();
    std::thread::scope(|scope| {
        let sender = scope.spawn(|| a.export_terminals(&ticket, &mut left));
        ticket.authenticate(&mut right, false).unwrap();
        right.send_json(&b.claimant).unwrap();
        let (_, count, _): (Claimant, usize, String) = right.receive().unwrap();
        assert_eq!(count, 1);
        let master = right.receive_fd().unwrap();
        // SAFETY: the received descriptor is open throughout the two flag queries.
        unsafe {
            assert_ne!(
                libc::fcntl(master.as_raw_fd(), libc::F_GETFD) & libc::FD_CLOEXEC,
                0
            );
            assert_ne!(
                libc::fcntl(master.as_raw_fd(), libc::F_GETFL) & libc::O_NONBLOCK,
                0
            );
        }
        let (transfer, _): (Transfer, ShellState) = right.receive().unwrap();
        let (mut preview, reader) = transfer
            .adopt(master, &b.config.paths.history, &a.claimant, &b.claimant)
            .unwrap();
        {
            let _hook = a
                .hook_cut
                .try_read()
                .expect("hooks must stay live until the final cut");
            let payload = json!({"id":"live","agent":"claude","event":"Stop","detail":"","payload":"late hook"});
            assert!(
                crate::agent::hook::apply(&mut t.lock(), &payload, root.path(), &HashMap::new())
                    .is_ok()
            );
        }
        right.send(b"S").unwrap();
        preview.apply_hook_state(right.receive().unwrap());
        assert_eq!(preview.hook_payloads["stop"], "late hook");
        assert!(exclusive(&ticket.pending, b"ready").unwrap());
        right.send(b"ACK").unwrap();
        right.expect(b'C').unwrap();
        assert_eq!(Meta::read(&preview.dir).unwrap().owner_nonce, "next");
        drop(right);
        drop(reader);
        drop(preview);
        assert!(sender.join().unwrap().is_err());
    });
    assert_eq!(Meta::read(&t.lock().dir).unwrap().owner_nonce, "previous");
    assert_eq!(t.lock().hook_payloads["stop"], "late hook");
    assert!(t.lock().write(b"ok\r".to_vec()));
    until(|| {
        t.lock()
            .emulator
            .export_snapshot()
            .snapshot_ansi
            .contains("preserved-ok")
    });
    t.lock().kill();
    until(|| a.terminals().is_empty());
}

#[test]
fn multi_terminal_cut_keeps_partial_utf8_and_osc() {
    let root = tempfile::tempdir().unwrap();
    let a = daemon(root.path(), "a");
    let b = daemon(root.path(), "b");
    for (id, command) in [
        (
            "utf8",
            r"stty -echo; printf 'lead\342\202'; read line; printf '\254tail'; read line",
        ),
        (
            "osc",
            r"stty -echo; printf 'lead\033]2;preser'; read line; printf 'ved\007tail'; read line",
        ),
        (
            "status",
            r"stty -echo; printf 'lead\033]7501;state=work'; read line; printf 'ing\007tail'; read line",
        ),
        (
            "marks",
            r"stty -echo; printf 'lead\033]133;C\007\033]133;'; read line; printf 'D;0\007tail'; read line",
        ),
    ] {
        let req = json!({"id":id, "command":command, "cols":80, "rows":5});
        assert!(
            a.create(&mut a.state.lock().unwrap(), req.as_object().unwrap())
                .is_ok()
        );
    }
    until(|| {
        a.terminals().iter().all(|t| {
            t.lock()
                .emulator
                .export_snapshot()
                .snapshot_ansi
                .contains("lead")
        })
    });
    let mut ids = migrate(&a, &b).unwrap();
    ids.sort();
    assert_eq!(ids, ["marks", "osc", "status", "utf8"]);
    for t in b.terminals() {
        assert!(t.lock().write(b"go\r".to_vec()));
        until(|| {
            t.lock()
                .emulator
                .export_snapshot()
                .snapshot_ansi
                .contains("tail")
        });
        let mut session = t.lock();
        let snapshot = session.emulator.export_snapshot();
        match session.id.as_str() {
            "osc" => assert_eq!(snapshot.last_title.as_deref(), Some("preserved")),
            "utf8" => assert!(snapshot.snapshot_ansi.contains("lead€tail")),
            "status" => assert_eq!(
                session.program.snapshot.as_ref().unwrap()["state"],
                "working"
            ),
            "marks" => {
                let cut = session.screen_cut();
                let marks = session.screen_metadata(cut, 1, "test", 0, false);
                assert_eq!(marks["snapshotCommandMarks"][0]["mark"], "C");
                assert_eq!(marks["snapshotCommandMarks"][1]["mark"], "D");
            }
            _ => unreachable!(),
        }
        assert!(session.write(b"exit\r".to_vec()));
    }
    until(|| b.terminals().is_empty());
}
