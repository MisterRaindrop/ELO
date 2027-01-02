use super::*;
use crate::endpoint::files::exclusive;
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
        restore: true,
        relay_only: false,
        adoption: TIMEOUT,
        history_flush: Duration::from_secs(1),
        agent_check: Duration::from_secs(1),
    })
}

fn until(mut ready: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(15);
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
        Ok(ids.into_iter().map(|t| t.id).collect())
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
    let outstanding = a.input_gate.admit(false).ok().unwrap();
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
fn adopted_leader_reopening_slave_after_eof_resumes_output() {
    let root = tempfile::tempdir().unwrap();
    let a = daemon(root.path(), "one");
    let b = daemon(root.path(), "two");
    let t = create(
        &a,
        r#"trap '' HUP; path=$(tty); echo ready; read go; echo parking; exec </dev/null >/dev/null 2>&1; sleep 1; exec <"$path" >"$path" 2>&1; echo reopened; read line; echo resumed-$line; read done"#,
    );
    until(|| t.lock().emulator.capture(0, false).contains("ready"));
    drop(t);
    migrate(&a, &b).unwrap();
    let t = b.terminals().pop().unwrap();
    assert!(t.lock().write(b"go\r".to_vec()));
    until(|| t.lock().emulator.capture(0, false).contains("parking"));
    until(|| t.lock().emulator.capture(0, false).contains("reopened"));
    assert!(t.lock().write(b"after\r".to_vec()));
    until(|| {
        t.lock()
            .emulator
            .capture(0, false)
            .contains("resumed-after")
    });
    assert!(t.lock().write(b"done\r".to_vec()));
    until(|| b.terminals().is_empty());
}

#[test]
fn adopted_leader_remains_killable_after_closing_all_slave_descriptors() {
    let root = tempfile::tempdir().unwrap();
    let a = daemon(root.path(), "one");
    let b = daemon(root.path(), "two");
    let t = create(
        &a,
        "trap '' HUP; echo ready; read go; echo last-output; exec </dev/null >/dev/null 2>&1; exec sleep 20",
    );
    until(|| t.lock().emulator.capture(0, false).contains("ready"));
    let pid = t.pid;
    drop(t);
    migrate(&a, &b).unwrap();
    let t = b.terminals().pop().unwrap();
    let stamp = t.lock().pty.adopted_start.unwrap();
    assert!(t.lock().write(b"go\r".to_vec()));
    until(|| t.lock().emulator.capture(0, false).contains("last-output"));
    std::thread::sleep(Duration::from_millis(700));
    assert_eq!(
        crate::session::process::probe_leader(pid, stamp),
        crate::session::process::Probe::Alive
    );
    assert_eq!(b.terminals().len(), 1);
    // Even a reader parked on EOF must still participate in the next cut.
    t.lock().pty.gate.pause();
    t.lock()
        .pty
        .gate
        .wait(Instant::now() + Duration::from_secs(2))
        .unwrap();
    t.lock().pty.gate.release(false);
    t.lock().kill();
    until(|| {
        b.tick(false, false);
        b.terminals().is_empty()
    });
    assert!(t.lock().escalated);
    assert_eq!(
        crate::session::process::probe_leader(pid, stamp),
        crate::session::process::Probe::DeadOrReused
    );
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
        until(|| {
            fs::read_to_string(root.join("pids")).is_ok_and(|line| {
                line.strip_suffix('\n')
                    .and_then(|s| s.split_once('-'))
                    .is_some_and(|(leader, job)| {
                        [leader, job]
                            .iter()
                            .all(|pid| pid.parse::<u32>().is_ok_and(|p| p > 1))
                    })
            })
        });
        drop(t);
        source.export_terminals(&ticket, &mut wire).unwrap();
        assert!(source.terminals().is_empty());
        return;
    }
    let root = tempfile::tempdir().unwrap();
    let b = daemon(root.path(), "second");
    let ticket = Ticket::new(&b.config.paths.runtime, &random_hex(32).unwrap()).unwrap();
    let (left, right) = PeerStream::pair().unwrap();
    let mut child = crate::cloexec_guard::spawn(
        Command::new(std::env::current_exe().unwrap())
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
            .stdin(Stdio::from(OwnedFd::from(left))),
    )
    .unwrap();
    let mut wire = Wire::new(right, Instant::now() + TIMEOUT).unwrap();
    assert_eq!(
        b.import_terminals(&ticket, &mut wire).unwrap()[0].id,
        "live"
    );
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
fn failed_decision_keeps_late_hooks_and_never_resumes_an_ambiguous_reader() {
    for result in [
        Decision::ConfirmedRevoked,
        Decision::Unknown,
        Decision::ConfirmedCommitted,
    ] {
        simulate_decision(result);
    }
}

fn simulate_decision(result: Decision) {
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
        assert_eq!(Meta::read(&preview.dir).unwrap().owner_nonce, "previous");
        if result != Decision::ConfirmedRevoked {
            fs::remove_file(&ticket.pending).unwrap();
        }
        if result == Decision::ConfirmedCommitted {
            // Even losing both records is not grounds to revoke a received D.
            right.send(b"D").unwrap();
        }
        drop(right);
        let outcome = sender.join().unwrap();
        if result != Decision::ConfirmedRevoked {
            assert_eq!(outcome.is_ok(), result == Decision::ConfirmedCommitted);
            if let Err(e) = outcome {
                assert!(e.to_string().contains("ambiguous"));
            }
            assert!(a.terminals().is_empty());
            assert!(t.lock().pty.gate.detached());
            assert!(a.input_gate.admit(false).is_err());
            preview.pty.signal(libc::SIGKILL);
        } else {
            assert!(outcome.is_err())
        }
        drop(reader);
        drop(preview);
    });
    if result != Decision::ConfirmedRevoked {
        return;
    }
    assert!(a.input_gate.admit(false).is_ok());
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

#[test]
fn only_proven_revocation_allows_rollback() {
    use Decision::*;
    assert_eq!(
        decide(true, || panic!("unlink after D"), || panic!("stat after D")),
        ConfirmedCommitted
    );
    assert_eq!(decide(false, || Ok(()), || panic!()), ConfirmedRevoked);
    for kind in [io::ErrorKind::PermissionDenied, io::ErrorKind::Other] {
        assert_eq!(decide(false, || Err(kind.into()), || panic!()), Unknown);
    }
    for (exists, expected) in [
        (Ok(true), ConfirmedCommitted),
        (Ok(false), Unknown),
        (Err(io::Error::other("EIO")), Unknown),
    ] {
        assert_eq!(
            decide(false, || Err(io::ErrorKind::NotFound.into()), || exists),
            expected
        );
    }
}

#[test]
fn crash_at_commit_boundaries_recovers_each_lineage_once() {
    use std::os::fd::{AsFd, OwnedFd};
    use std::process::{Command, Stdio};
    const POINT: &str = "MOSHI_TEST_CRASH_POINT";
    const NAME: &str = "MOSHI_TEST_CRASH_SECRET";
    let command = "while read line; do echo alive-$line; done";
    if let Ok(point) = std::env::var(POINT) {
        let root = std::env::current_dir().unwrap();
        let child = daemon(&root, "crashing");
        let mut ticket =
            Ticket::new(&child.config.paths.runtime, &std::env::var(NAME).unwrap()).unwrap();
        ticket.crash_at = Some(point.clone());
        let socket = PeerStream::from(io::stdin().as_fd().try_clone_to_owned().unwrap());
        let mut wire = Wire::new(socket, Instant::now() + TIMEOUT).unwrap();
        if point == "after-first-owner" {
            child.import_terminals(&ticket, &mut wire).unwrap();
        } else {
            create(&child, command);
            child.export_terminals(&ticket, &mut wire).unwrap();
        }
        panic!("missed fault injection");
    }
    for point in ["before-C", "after-C", "after-first-owner"] {
        let root = tempfile::tempdir().unwrap();
        let parent = daemon(root.path(), "surviving");
        let runtime = &parent.config.paths.runtime;
        let ticket = Ticket::new(runtime, &random_hex(32).unwrap()).unwrap();
        let (left, right) = PeerStream::pair().unwrap();
        let mut child = crate::cloexec_guard::spawn(
            Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    concat!(
                        module_path!(),
                        "::crash_at_commit_boundaries_recovers_each_lineage_once"
                    )
                    .split_once("::")
                    .unwrap()
                    .1,
                ])
                .current_dir(root.path())
                .env(NAME, &ticket.secret)
                .env(POINT, point)
                .stdin(Stdio::from(OwnedFd::from(left))),
        )
        .unwrap();
        let mut wire = Wire::new(right, Instant::now() + TIMEOUT).unwrap();
        if point == "after-first-owner" {
            let mut originals = Vec::new();
            for id in ["first", "second"] {
                let req = json!({"id":id,"cols":80,"rows":24,"command":command});
                let mut state = parent.state.lock().unwrap();
                assert!(parent.create(&mut state, req.as_object().unwrap()).is_ok());
                originals.push(state.sessions[id].descriptor(id));
            }
            parent.export_terminals(&ticket, &mut wire).unwrap();
            assert_eq!(child.wait().unwrap().code(), Some(73));
            assert!(ticket.committed.is_file());
            assert!(parent.terminals().is_empty());
            let mut disk = Vec::new();
            for original in &originals {
                let dir = parent.config.paths.history.join(&original.id);
                disk.push(Meta::read(&dir).unwrap().owner_nonce);
                let effective = crate::history::owner::recovery_meta(&dir, runtime).unwrap();
                assert_eq!(effective.owner_nonce, "crashing");
                assert_eq!(
                    effective.terminal_identity.as_ref(),
                    Some(&original.lineage)
                );
                assert!(effective.dead(runtime));
            }
            disk.sort();
            assert_eq!(disk, ["crashing", "surviving"]);
            let recovery = daemon(root.path(), "recovery");
            let mut ids = recovery.restore();
            ids.sort();
            assert_eq!(ids, ["first", "second"]);
            assert!(recovery.restore().is_empty());
            for terminal in recovery.terminals() {
                terminal.lock().kill();
            }
            until(|| recovery.terminals().is_empty());
        } else {
            let imported = parent.import_terminals(&ticket, &mut wire);
            assert_eq!(child.wait().unwrap().code(), Some(73));
            let dir = parent.config.paths.history.join("live");
            if point == "before-C" {
                assert!(imported.is_err());
                assert!(!ticket.committed.exists());
                assert_eq!(Meta::read(&dir).unwrap().owner_nonce, "crashing");
                assert_eq!(parent.restore(), ["live"]);
            } else {
                let ids = imported.unwrap();
                assert_eq!(parent.terminals()[0].descriptor("live"), ids[0]);
                assert_eq!(Meta::read(&dir).unwrap().owner_nonce, "surviving");
                assert!(ticket.committed.exists());
            }
            let terminal = parent.terminals().pop().unwrap();
            assert!(terminal.lock().write(b"probe\r".to_vec()));
            until(|| {
                terminal
                    .lock()
                    .emulator
                    .capture(0, false)
                    .contains("alive-probe")
            });
            // The sender died after C, so only the discovery sweep can
            // retire this record after a clean exit removes the directory.
            assert!(terminal.lock().write(vec![4]));
            until(|| parent.terminals().is_empty());
            if point == "after-C" {
                assert!(!dir.exists());
                assert!(ticket.committed.is_file());
                assert!(parent.restore().is_empty());
                assert!(!ticket.committed.exists());
            }
        }
    }
}

fn viewer(server: &Server) -> PeerStream {
    let (control, other) = PeerStream::pair().unwrap();
    server.state.lock().unwrap().clients.insert(
        "viewer".into(),
        super::super::Client {
            generation: 1,
            leased: Arc::new(true.into()),
            control,
            connection_generation: None,
            authority: false,
            stream: None,
            attached: HashMap::new(),
        },
    );
    other
}

fn request(
    server: &Arc<Server>,
    method: &str,
    payload: serde_json::Value,
) -> std::result::Result<serde_json::Value, serde_json::Value> {
    server
        .route(
            "viewer",
            1,
            &protocol::Request {
                id: "rpc".into(),
                method: method.to_owned(),
                payload: Some(payload),
            },
        )
        .map_err(|e| e.reply("rpc"))
}

#[test]
fn attached_modes_after_handover_on_both_grids() {
    for alternate in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let a = daemon(root.path(), "source");
        let b = daemon(root.path(), "target");
        let _view = viewer(&b);
        let switch = if alternate { r"\033[?1049h" } else { "" };
        let terminal = create(
            &a,
            &format!(
                r"stty -echo; printf '{switch}\033[2J\033[HAB\r\033[4h\033=\033[?1004h\033[?25l'; read go; printf X; read done"
            ),
        );
        until(|| {
            terminal
                .lock()
                .emulator
                .export_snapshot()
                .snapshot_ansi
                .ends_with("\x1b[?25l")
        });
        let original = terminal.descriptor("live");
        migrate(&a, &b).unwrap();
        let cut = request(
            &b,
            "attach",
            json!({
                "id": "live", "expectedPid": original.pid,
                "expectedLineageId":original.lineage.lineage_id,
                "expectedGeneration":original.lineage.generation
            }),
        )
        .unwrap();
        let frame = &cut["snapshot"];
        assert_eq!(frame["modes"]["alternateScreen"], alternate);
        let ansi = frame["snapshotAnsi"].as_str().unwrap();
        for sequence in ["\x1b=", "\x1b[4h", "\x1b[?1004h", "\x1b[?25l"] {
            assert!(ansi.contains(sequence));
        }
        // Consumed by node-rust.integration.test.ts with --nocapture.
        println!("ATTACHED {frame}");
        let adopted = b.terminals().pop().unwrap();
        assert!(adopted.lock().write(b"go\r".to_vec()));
        until(|| adopted.lock().emulator.capture(0, false).contains("XAB"));
        assert!(adopted.lock().write(b"done\r".to_vec()));
        until(|| b.terminals().is_empty());
    }
}

#[test]
fn adopted_exit_before_attach_replays_final_cut_and_rejects_reused_id() {
    let root = tempfile::tempdir().unwrap();
    let a = daemon(root.path(), "sender");
    let b = daemon(root.path(), "target");
    let _view = viewer(&b);
    let original = create(&a, "read line; echo final-marker; exit 9").descriptor("live");
    migrate(&a, &b).unwrap();
    assert!(b.terminals()[0].lock().write(b"finish\r".to_vec()));
    until(|| b.terminals().is_empty());
    let id = b.decisions.lock().unwrap().0.front().unwrap().0.clone();
    let status = request(&b, "handoverStatus", json!({"transactionId": id})).unwrap();
    assert_eq!(
        status,
        json!({"decision": "committed", "terminals": [original]})
    );
    let mut payload = json!({"id":"live","expectedLineageId":original.lineage.lineage_id,
        "expectedGeneration":original.lineage.generation,"expectedPid":original.pid,"data":"secret\r","cols":91,"rows":28});
    let cut = request(&b, "attach", payload.clone()).unwrap();
    assert!(
        cut["snapshot"]["snapshotAnsi"]
            .as_str()
            .unwrap()
            .contains("final-marker")
    );
    assert_eq!(cut["finalExit"]["exitStatusUnknown"], true);
    assert_eq!(cut["finalExit"]["event"], "exit");
    assert_eq!(cut["finalExit"]["terminal"], json!(original));
    // Exercise the real binary stream path used by Main as well as the
    // control-only cut above. The barrier must precede the terminal exit.
    let (socket, mut peer) = PeerStream::pair().unwrap();
    peer.set_read_timeout(Some(TIMEOUT)).unwrap();
    let stream = Arc::new(crate::transport::Stream::new(socket, true, true));
    b.state
        .lock()
        .unwrap()
        .clients
        .get_mut("viewer")
        .unwrap()
        .stream = Some((2, stream.clone()));
    let mut attach = payload.clone();
    attach["attachmentId"] = json!("late");
    let final_cut = request(&b, "attach", attach).unwrap();
    assert_eq!(final_cut["snapshot"], cut["snapshot"]);
    let writer = stream.clone();
    let worker = std::thread::spawn(move || writer.write_loop());
    let marker = protocol::stream_v2::read(&mut peer).unwrap().unwrap();
    let exit = protocol::stream_v2::read(&mut peer).unwrap().unwrap();
    stream.close();
    worker.join().unwrap().unwrap();
    assert_eq!(marker.kind, protocol::stream_v2::Kind::AttachBarrier);
    assert_eq!(marker.seq, final_cut["snapshotSeq"].as_u64().unwrap());
    assert_eq!(exit.kind, protocol::stream_v2::Kind::ControlJson);
    assert_eq!(exit.seq, marker.seq + 1);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&exit.payload).unwrap(),
        cut["finalExit"]
    );
    b.state
        .lock()
        .unwrap()
        .clients
        .get_mut("viewer")
        .unwrap()
        .stream = None;
    let replacement = create(&b, "while read line; do echo new-$line; done");
    payload["data"] = json!("secret".repeat(1024) + "\r");
    payload["launch"] = json!(null);
    payload["name"] = json!("wrong");
    payload["set"] = json!({"@moshi_state":"wrong"});
    payload["expect"] = json!({"foreground":"shell"});
    payload["steps"] = json!([{"paste":"secret"},{"keys":["Enter"]}]);
    payload["text"] = json!("secret");
    payload["keys"] = json!(["Enter"]);
    // Never replay the cached exit into a replacement's stream lane.
    for method in [
        "attach",
        "write",
        "resize",
        "rename",
        "setOptions",
        "guardedWrite",
        "sendText",
        "sendKeys",
        "kill",
        "noteAgentLaunch",
        "markState",
        "capture",
        "snapshot",
        "detach",
    ] {
        assert_eq!(
            request(&b, method, payload.clone()).unwrap_err()["code"],
            "ESTALE"
        );
    }
    payload["expectedLineageId"] = json!(replacement.identity.lineage_id);
    payload["expectedGeneration"] = json!(replacement.identity.generation);
    payload["expectedPid"] = json!(replacement.pid);
    for (key, bad) in [
        (
            "expectedGeneration",
            json!(replacement.identity.generation + 1),
        ),
        ("expectedLineageId", json!(original.lineage.lineage_id)),
        ("expectedPid", json!(original.pid)),
        ("expectedGeneration", serde_json::Value::Null),
    ] {
        let mut stale = payload.clone();
        stale[key] = bad;
        for method in ["attach", "resize", "write"] {
            assert_eq!(
                request(&b, method, stale.clone()).unwrap_err()["code"],
                "ESTALE"
            );
        }
    }
    assert_eq!(replacement.lock().meta.cols, 80);
    assert!(
        !replacement
            .lock()
            .emulator
            .capture(0, false)
            .contains("secret")
    );
    replacement.lock().kill();
    until(|| b.terminals().is_empty());
}

#[test]
fn concurrent_input_freeze_rollback_and_commit() {
    let root = tempfile::tempdir().unwrap();
    let a = daemon(root.path(), "frozen");
    let b = daemon(root.path(), "next");
    let _view = viewer(&a);
    let t = create(&a, "stty -echo; while read line; do :; done");
    let op = json!({"id":"live","data":"key\r","cols":80,"rows":5});
    let admission = a.input_gate.admit(false).ok().unwrap();
    std::thread::scope(|scope| {
        let freezing = scope.spawn(|| a.input_gate.freeze(Instant::now() + TIMEOUT).unwrap());
        until(|| a.input_gate.admit(false).is_err());
        let hammer = || {
            for method in ["write", "resize"].into_iter().cycle().take(100) {
                assert_eq!(
                    request(&a, method, op.clone()).unwrap_err()["code"],
                    "EHANDOVER"
                );
            }
        };
        let worker = scope.spawn(hammer);
        for method in ["write", "resize"] {
            let job = protocol::Request {
                id: "notify_1".into(),
                method: method.into(),
                payload: Some(op.clone()),
            };
            // A previously admitted FIFO can drain while all new jobs are
            // rejected. A rejected notification must leave control usable.
            assert!(a.route_pinned("viewer", 1, &job, Some(&t.identity)).is_ok());
            let (writer, peer) = PeerStream::pair().unwrap();
            super::super::writes::finish(
                true,
                &std::sync::Mutex::new(writer),
                &job,
                a.route("viewer", 1, &job),
            )
            .unwrap();
            let event = protocol::read_frame(&mut io::BufReader::new(peer))
                .unwrap()
                .unwrap();
            assert_eq!(event["event"], "inputInterrupted");
            assert_eq!(event["sessionId"], "live");
        }
        drop(admission);
        let guard = freezing.join().unwrap();
        worker.join().unwrap();
        let waiting = scope.spawn(|| a.input_gate.admit(true).is_ok());
        drop(guard);
        assert!(waiting.join().unwrap());
        for method in ["write", "resize"] {
            assert!(request(&a, method, op.clone()).is_ok());
        }
        drop(t);
        migrate(&a, &b).unwrap();
        hammer();
    });
    b.terminals()[0].lock().kill();
    until(|| b.terminals().is_empty());
}

#[test]
fn handover_shortens_long_runtime_sockets_but_keeps_records_in_runtime() {
    let root = tempfile::tempdir().unwrap();
    let runtime = root.path().join("x".repeat(120));
    let ticket = Ticket::new(&runtime, &random_hex(32).unwrap()).unwrap();
    assert!(ticket.socket.as_os_str().len() <= if cfg!(target_os = "macos") { 103 } else { 107 });
    assert!(!ticket.socket.starts_with(&runtime));
    assert_eq!(ticket.pending.parent(), Some(runtime.as_path()));
    assert_eq!(ticket.committed.parent(), Some(runtime.as_path()));
    assert_eq!(
        fs::symlink_metadata(ticket.socket.parent().unwrap())
            .unwrap()
            .mode()
            & 0o077,
        0
    );
}

#[test]
fn restores_after_commit_even_if_a_live_source_still_holds_the_cold_claim() {
    use crate::history::owner::{RestoreClaim, recovery_meta};
    let root = tempfile::tempdir().unwrap();
    let a = daemon(root.path(), "first");
    let b = daemon(root.path(), "last");
    let runtime = &a.config.paths.runtime;
    let dir = a.config.paths.history.join("restored");
    ensure_dir(&dir, false, 0o077).unwrap();
    let claim = RestoreClaim::acquire(&dir, &a.claimant, runtime)
        .unwrap()
        .unwrap();
    let mut child =
        crate::cloexec_guard::spawn(&mut std::process::Command::new("/usr/bin/true")).unwrap();
    assert!(child.wait().unwrap().success());
    let dead = Claimant {
        pid: child.id(),
        nonce: "midway".into(),
        started_at_ms: protocol::now_ms(),
    };
    let lineage = protocol::Lineage {
        lineage_id: "original".into(),
        generation: claim.generation,
    };
    let mut meta = Meta {
        cwd: root.path().to_string_lossy().into_owned(),
        cols: 80,
        rows: 24,
        started_at: protocol::timestamp(),
        ended_at: None,
        exit_code: None,
        name: "restored".into(),
        command: Some("read line".into()),
        owner_pid: a.claimant.pid,
        owner_nonce: a.claimant.nonce.clone(),
        owner_started_at_ms: Some(a.claimant.started_at_ms),
        terminal_identity: Some(lineage.clone()),
    };
    meta.write(&dir).unwrap();
    let ticket = Ticket::new(runtime, &random_hex(32).unwrap()).unwrap();
    let tx = Transaction {
        source: a.claimant.clone(),
        target: dead,
        terminals: vec![TerminalIdentity {
            id: "restored".into(),
            pid: child.id(),
            lineage: lineage.clone(),
        }],
    };
    tx.stage(&ticket.pending).unwrap();
    assert_eq!(recovery_meta(&dir, runtime).unwrap().owner_nonce, "first");
    fs::rename(&ticket.pending, &ticket.committed).unwrap();
    assert_eq!(recovery_meta(&dir, runtime).unwrap().owner_nonce, "midway");
    // A malformed record for another terminal must not hide this one.
    let broken = runtime.join(".h123456789abcdef0.committed");
    assert!(exclusive(&broken, br#"{"terminals":[{"id":"restored","#).unwrap());
    assert!(recovery_meta(&dir, runtime).is_err());
    let stamp = meta.owner_started_at_ms.take();
    meta.write(&dir).unwrap();
    assert!(
        recovery_meta(&dir, runtime).is_err(),
        "legacy metadata must also be quarantined"
    );
    meta.owner_started_at_ms = stamp;
    fs::write(&broken, br#"{"terminals":[{"id":"other","#).unwrap();
    meta.terminal_identity.as_mut().unwrap().lineage_id = "reuse".into();
    meta.write(&dir).unwrap();
    assert_eq!(recovery_meta(&dir, runtime).unwrap().owner_nonce, "first");
    meta.terminal_identity = Some(lineage);
    // An older adopter already wrote its new name without moving the claim.
    meta.name = "renamed".into();
    meta.owner_pid = tx.target.pid;
    meta.owner_nonce = tx.target.nonce.clone();
    meta.owner_started_at_ms = Some(tx.target.started_at_ms);
    meta.write(&dir).unwrap();
    assert!(claim.holds());
    assert_eq!(b.restore(), ["restored"]);
    assert!(b.restore().is_empty());
    let terminal = b.terminals().pop().unwrap();
    assert_eq!(terminal.identity.generation, claim.generation + 1);
    assert!(!claim.holds());
    terminal.lock().kill();
    until(|| b.terminals().is_empty());
}

#[test]
fn numbered_pty_output_is_contiguous_across_reader_change() {
    let root = tempfile::tempdir().unwrap();
    let a = daemon(root.path(), "first");
    let b = daemon(root.path(), "second");
    let t = create(
        &a,
        r#"i=0; while [ "$i" -lt 120 ]; do i=$((i+1)); echo "SEQ-$i-END"; if [ $((i % 4)) -eq 0 ]; then sleep 0.01; fi; done; read done"#,
    );
    until(|| t.lock().emulator.capture(128, false).contains("SEQ-2-END"));
    migrate(&a, &b).unwrap();
    let target = b.terminals().pop().unwrap();
    until(|| {
        target
            .lock()
            .emulator
            .capture(128, false)
            .contains("SEQ-120-END")
    });
    let output = target.lock().emulator.capture(128, false);
    let numbers = output
        .lines()
        .filter_map(|line| {
            line.trim()
                .strip_prefix("SEQ-")?
                .strip_suffix("-END")?
                .parse::<u32>()
                .ok()
        })
        .collect::<Vec<_>>();
    assert_eq!(numbers, (1..=120).collect::<Vec<_>>());
    target.lock().kill();
    until(|| b.terminals().is_empty());
}

#[test]
fn manifest_budget_rejects_oversized_cut_before_start() {
    let target = Claimant {
        pid: 2,
        nonce: "target".into(),
        started_at_ms: 5,
    };
    let terminals: Vec<_> = (0..MAX_TERMINALS)
        .map(|i| TerminalIdentity {
            id: format!("{i:064}"),
            pid: 23,
            lineage: protocol::Lineage {
                lineage_id: "a".repeat(36),
                generation: 1,
            },
        })
        .collect();
    let frame = manifest_frame("ticket", &terminals[..100], &target).unwrap();
    assert!(
        protocol::encoded_len(&frame).unwrap()
            < protocol::stream_v2::Kind::ControlJson.max_payload()
    );
    assert!(manifest_frame("ticket", &terminals, &target).is_err());
}

#[test]
fn freeze_timeout_before_start_publishes_revocation() {
    let root = tempfile::tempdir().unwrap();
    let a = daemon(root.path(), "source");
    let b = daemon(root.path(), "destination");
    let _view = viewer(&a);
    let guard = a
        .input_gate
        .admit(false)
        .map_err(|e| e.reply("test"))
        .unwrap();
    let ticket = Ticket::new(&a.config.paths.runtime, &random_hex(32).unwrap()).unwrap();
    a.decisions
        .lock()
        .unwrap()
        .record(&ticket.id, "pending", &[]);
    let (mut left, mut right) = pair();
    std::thread::scope(|scope| {
        let sender = scope.spawn(|| a.export_terminals(&ticket, &mut left));
        ticket.authenticate(&mut right, false).unwrap();
        right.send_json(&b.claimant).unwrap();
        assert_eq!(
            sender.join().unwrap().unwrap_err().kind(),
            io::ErrorKind::TimedOut
        );
        a.cancel_pending(&ticket);
    });
    drop(guard);
    assert!(a.input_gate.admit(false).is_ok());
    assert!(!a.state.lock().unwrap().retired);
    let status = request(&a, "handoverStatus", json!({"transactionId":ticket.id})).unwrap();
    assert_eq!(status["decision"], "cancel");
}

#[test]
fn modern_control_drops_buffered_notifications_for_a_reused_terminal_id() {
    use std::io::Write;
    let root = tempfile::tempdir().unwrap();
    let server = daemon(root.path(), "current");
    let mut client = crate::server::history_tests::test_control(&server, "same-socket", true);
    let old = create(&server, "read line");
    let original = old.descriptor("live");
    // Serialize the old view's frames now and drain them only after the
    // daemon has recycled the id. No lifecycle events reach this client.
    let mut buffered = Vec::new();
    for (id, method) in [("notify_1", "write"), ("notify_2", "resize")] {
        protocol::send(&mut buffered, &json!({"id":id, "type":method, "payload":{
            "id":"live", "data":"secret".repeat(1024) + "\r", "cols":99, "rows":31, "receipt":true,
            "expectedLineageId":old.identity.lineage_id, "expectedGeneration":old.identity.generation, "expectedPid":old.pid
        }})).unwrap();
    }
    old.lock().kill();
    until(|| server.terminals().is_empty());
    let new = create(&server, "while read line; do echo executed-$line; done");
    client.get_mut().write_all(&buffered).unwrap();
    for notification in ["notify_1", "notify_2"] {
        let event = protocol::read_frame(&mut client).unwrap().unwrap();
        assert_eq!(event["event"], "inputInterrupted");
        assert_eq!(event["notificationId"], notification);
        assert_eq!(event["terminal"], json!(original));
    }
    // An old interruption does not poison the newly verified terminal.
    protocol::send(
        client.get_mut(),
        &json!({"id":"new","type":"write","payload":{
            "id":"live","data":"safe\r","expectedLineageId":new.identity.lineage_id,
            "expectedGeneration":new.identity.generation,"expectedPid":new.pid
        }}),
    )
    .unwrap();
    assert_eq!(
        protocol::read_frame(&mut client).unwrap().unwrap()["payload"]["written"],
        true
    );
    until(|| {
        new.lock()
            .emulator
            .capture(0, false)
            .contains("executed-safe")
    });
    assert_eq!(new.lock().meta.cols, 80);
    assert!(!new.lock().emulator.capture(100, false).contains("secret"));
    new.lock().kill();
    until(|| server.terminals().is_empty());
}

#[test]
fn legacy_control_disconnects_on_a_rejected_prefix_before_paste_can_continue() {
    let root = tempfile::tempdir().unwrap();
    let a = daemon(root.path(), "legacy");
    let t = create(&a, "while read line; do echo executed-$line; done");
    let mut control = crate::server::history_tests::test_control(&a, "legacy", false);
    let freeze = a.input_gate.freeze(Instant::now() + TIMEOUT).unwrap();
    protocol::send(
        control.get_mut(),
        &json!({"id":"notify_1","type":"write","payload":{"id":"live","data":"prefix"}}),
    )
    .unwrap();
    // An event would be ignored by 0.28.5. Only EOF cancels its independent
    // paste writer. Observe that signal before the input gate reopens.
    let closed = match protocol::read_frame(&mut control) {
        Ok(frame) => frame.is_none(),
        Err(e) if e.kind() == io::ErrorKind::ConnectionReset => true,
        Err(e) => panic!("waiting for legacy control disconnect: {e}"),
    };
    drop(freeze);
    if !closed {
        let mut paste = crate::server::history_tests::test_control(&a, "paste", false);
        protocol::send(paste.get_mut(), &json!({"id":"paste","type":"write","payload":{"id":"live","data":"x".repeat(4096) + "\r"}})).unwrap();
        let _ = protocol::read_frame(&mut paste);
    }
    assert!(closed);
    assert!(t.lock().write(b"probe\r".to_vec()));
    until(|| {
        t.lock()
            .emulator
            .capture(0, false)
            .contains("executed-probe")
    });
    assert!(!t.lock().emulator.capture(0, false).contains("xxx"));
    t.lock().kill();
    until(|| a.terminals().is_empty());
}

#[test]
fn rejected_prefix_seals_only_its_control_lane_through_rollback() {
    use std::io::{BufReader, Write};
    let root = tempfile::tempdir().unwrap();
    let a = daemon(root.path(), "freeze");
    let _view = viewer(&a);
    let t = create(&a, "while read line; do echo executed-$line; done");
    let (client, server) = PeerStream::pair().unwrap();
    client.set_read_timeout(Some(TIMEOUT)).unwrap();
    let mut replies = BufReader::new(client.try_clone().unwrap());
    let mut send = |id: &str, method: &str, data: &str| {
        let value = json!({"id":id,"type":method,"payload":{"id":"live","data":data,"receipt":true,"notificationId":data,"screenViewport":true,
            "expectedLineageId":t.identity.lineage_id,"expectedGeneration":t.identity.generation,"expectedPid":t.pid}});
        (&client)
            .write_all(&protocol::encode(&value).unwrap())
            .unwrap();
        protocol::read_frame(&mut replies).unwrap().unwrap()
    };
    std::thread::scope(|scope| {
        let worker = scope.spawn(|| {
            let mut reader = BufReader::new(server.try_clone().unwrap());
            a.control_loop(
                "viewer",
                1,
                &Arc::new(std::sync::Mutex::new(server)),
                &mut reader,
                true,
            )
            .unwrap();
        });
        assert_eq!(send("notify_0", "write", "safe\r")["ok"], true);
        let freeze = a.input_gate.freeze(Instant::now() + TIMEOUT).unwrap();
        let rejected = send("notify_1", "write", "prefix");
        assert_eq!(rejected["notificationId"], "notify_1");
        assert_eq!(rejected["event"], "inputInterrupted");
        assert_eq!(rejected["terminal"], json!(t.descriptor("live")));
        assert_eq!(send("viewport", "attach", "")["ok"], true);
        drop(freeze);
        assert_eq!(send("resync", "attach", "")["ok"], true);
        assert_eq!(
            send("wrong", "clearInputInterrupted", "notify_0")["code"],
            "ESTALE"
        );
        assert_eq!(
            send("notify_2", "write", "suffix\r")["event"],
            "inputInterrupted"
        );
        assert_eq!(send("ok", "ping", "")["ok"], true);
        assert_eq!(send("check", "write", "")["code"], "EHANDOVER");
        assert_eq!(
            send("reset", "clearInputInterrupted", "notify_1")["ok"],
            true
        );
        assert_eq!(send("notify_3", "write", "retry\r")["ok"], true);
        until(|| {
            t.lock()
                .emulator
                .capture(0, false)
                .contains("executed-retry")
        });
        client.shutdown(std::net::Shutdown::Write).unwrap();
        worker.join().unwrap();
    });
    assert!(!t.lock().emulator.capture(0, false).contains("suffix"));
    t.lock().kill();
    until(|| a.terminals().is_empty());
}

fn orphan(server: &Arc<Server>, id: &str) {
    let mut child =
        crate::cloexec_guard::spawn(&mut std::process::Command::new("/usr/bin/true")).unwrap();
    assert!(child.wait().unwrap().success());
    let dir = server.config.paths.history.join(id);
    ensure_dir(&dir, false, 0o077).unwrap();
    Meta {
        cwd: server.config.home.to_string_lossy().into_owned(),
        cols: 80,
        rows: 24,
        started_at: protocol::timestamp(),
        ended_at: None,
        exit_code: None,
        name: id.into(),
        command: Some("echo ready; read line".into()),
        owner_pid: child.id(),
        owner_nonce: "gone".into(),
        owner_started_at_ms: Some(1),
        terminal_identity: Some(protocol::Lineage {
            lineage_id: "original".into(),
            generation: 0,
        }),
    }
    .write(&dir)
    .unwrap();
}

#[test]
fn sweep_requires_valid_publication_or_replacement_evidence() {
    use crate::history::owner::handover::Index;
    let root = tempfile::tempdir().unwrap();
    let a = daemon(root.path(), "target");
    orphan(&a, "work");
    let paths = &a.config.paths;
    let dir = paths.history.join("work");
    let record = paths.runtime.join(".h0000000000000001.committed");
    let mut meta = Meta::read(&dir).unwrap();
    let identity = meta.terminal_identity.take().unwrap();
    let tx = Transaction {
        source: Claimant {
            pid: meta.owner_pid,
            nonce: meta.owner_nonce.clone(),
            started_at_ms: 1,
        },
        target: Claimant {
            pid: std::process::id(),
            nonce: "target".into(),
            started_at_ms: 2,
        },
        terminals: vec![TerminalIdentity {
            id: "work".into(),
            pid: 123,
            lineage: identity.clone(),
        }],
    };
    tx.stage(&record).unwrap();
    let retained = |meta: &Meta| {
        meta.write(&dir).unwrap();
        Index::load(&paths.runtime, Some(&paths.history)).unwrap();
        record.exists()
    };
    meta.owner_pid = tx.target.pid;
    meta.owner_nonce = tx.target.nonce.clone();
    meta.owner_started_at_ms = Some(2);
    assert!(retained(&meta));
    meta.terminal_identity = Some(identity.clone());
    meta.owner_nonce = "!".into();
    assert!(retained(&meta));
    meta.terminal_identity.as_mut().unwrap().lineage_id = "new".into();
    assert!(retained(&meta));
    meta.owner_nonce = tx.target.nonce.clone();
    meta.owner_started_at_ms = Some(1 << 53);
    assert!(retained(&meta));
    meta.owner_started_at_ms = Some((1 << 53) - 1);
    assert!(!retained(&meta));
    tx.stage(&record).unwrap();
    meta.terminal_identity = Some(identity);
    assert!(!retained(&meta));
}

#[test]
fn startup_claim_and_export_are_mutually_exclusive() {
    let root = tempfile::tempdir().unwrap();
    let a = daemon(root.path(), "startup");
    let b = daemon(root.path(), "replacement");
    orphan(&a, "early");
    let discovery = a.recovery.lock().unwrap();
    std::thread::scope(|scope| {
        let worker = scope.spawn(|| a.restore_startup().unwrap());
        until(|| a.handover.try_write().is_err());
        assert!(migrate(&a, &b).is_err());
        assert!(a.input_gate.admit(false).is_ok());
        drop(discovery);
        worker.join().unwrap();
    });
    until(|| a.terminals().len() == 1);
    migrate(&a, &b).unwrap();
    orphan(&a, "late");
    a.restore_startup().unwrap();
    assert!(!a.state.lock().unwrap().can_finish_restore());
    assert!(a.terminals().is_empty());
    assert!(!a.config.paths.history.join("late/restore-1.claim").exists());
    assert!(b.terminals()[0].lock().write(b"ok\r".to_vec()));
    until(|| b.terminals().is_empty());
}

#[test]
fn committed_crash_recovers_with_live_source() {
    use std::os::fd::{AsFd, OwnedFd};
    use std::process::{Command, Stdio};
    const CHILD: &str = "MOSHI_TEST_COMMITTED_CHILD";
    const NODE: &str = "MOSHI_TEST_NODE_COLD_ROOT";
    if let Ok(secret) = std::env::var(CHILD) {
        let root = std::env::current_dir().unwrap();
        let target = daemon(&root, "target");
        let _viewer = viewer(&target);
        let mut ticket = Ticket::new(&target.config.paths.runtime, &secret).unwrap();
        let rename = std::env::var_os("MOSHI_TEST_RENAME").is_some();
        if rename {
            crate::history::owner::handover::FAIL_CLAIM.with(|v| v.set(true));
        } else {
            ticket.crash_at = Some("after-commit".into());
        }
        let socket = PeerStream::from(io::stdin().as_fd().try_clone_to_owned().unwrap());
        target
            .import_terminals(
                &ticket,
                &mut Wire::new(socket, Instant::now() + TIMEOUT).unwrap(),
            )
            .unwrap();
        let dir = target.config.paths.history.join("work");
        assert_eq!(Meta::read(&dir).unwrap().owner_nonce, "source");
        assert!(ticket.committed.exists());
        request(&target, "rename", json!({"id":"work","name":"renamed"})).unwrap();
        assert_eq!(Meta::read(&dir).unwrap().name, "renamed");
        let claim: Claimant =
            serde_json::from_slice(&fs::read(dir.join("restore-1.claim")).unwrap()).unwrap();
        assert!(claim.same(&target.claimant));
        std::process::exit(73);
    }
    let node_root = std::env::var_os(NODE).map(PathBuf::from);
    for rename in [false, true] {
        let scratch = tempfile::tempdir().unwrap();
        let root = node_root.as_deref().unwrap_or(scratch.path());
        let source = daemon(root, "source");
        orphan(&source, "work");
        assert_eq!(source.restore(), ["work"]);
        until(|| {
            source.terminals()[0]
                .lock()
                .emulator
                .capture(0, false)
                .contains("ready")
        });
        let ticket = Ticket::new(&source.config.paths.runtime, &random_hex(32).unwrap()).unwrap();
        let (left, right) = PeerStream::pair().unwrap();
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .current_dir(root)
            .env(CHILD, &ticket.secret)
            .args([
                "--exact",
                concat!(
                    module_path!(),
                    "::committed_crash_recovers_with_live_source"
                )
                .split_once("::")
                .unwrap()
                .1,
            ])
            .stdin(Stdio::from(OwnedFd::from(left)));
        if rename {
            command.env("MOSHI_TEST_RENAME", "1");
        }
        let mut child = crate::cloexec_guard::spawn(&mut command).unwrap();
        source
            .export_terminals(
                &ticket,
                &mut Wire::new(right, Instant::now() + TIMEOUT).unwrap(),
            )
            .unwrap();
        assert_eq!(child.wait().unwrap().code(), Some(73));
        assert!(ticket.committed.exists() && source.terminals().is_empty());
        if node_root.is_some() {
            // The real Node daemon must claim while the source is still live.
            fs::write(root.join("committed-ready"), "ready").unwrap();
            let timeout = Instant::now() + Duration::from_secs(30);
            while !root.join("node-restored").exists() {
                assert!(Instant::now() < timeout);
                std::thread::sleep(Duration::from_millis(20));
            }
            return;
        }
        let recovery = daemon(root, "recovery");
        assert_eq!(recovery.restore(), ["work"]);
        assert!(recovery.restore().is_empty());
        let t = recovery.terminals().pop().unwrap();
        assert_eq!(t.identity.generation, 2);
        if rename {
            assert_eq!(t.lock().meta.name, "renamed");
        }
        t.lock().kill();
        until(|| recovery.terminals().is_empty());
    }
}
