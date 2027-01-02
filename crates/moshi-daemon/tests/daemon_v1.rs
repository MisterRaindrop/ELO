#![cfg(unix)]

use serde_json::{Value, json};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::Shutdown;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use tempfile::TempDir;

const BIN: &str = env!("CARGO_BIN_EXE_moshi-daemon");
const TIMEOUT: Duration = Duration::from_secs(6);

fn sandbox() -> TempDir {
    tempfile::Builder::new()
        .prefix("moshi-wp12-")
        .tempdir_in("/tmp")
        .unwrap()
}

struct Process(Child);

impl Process {
    fn exited(&mut self) -> std::process::ExitStatus {
        let deadline = Instant::now() + TIMEOUT;
        loop {
            if let Some(status) = self.0.try_wait().unwrap() {
                return status;
            }
            assert!(
                Instant::now() < deadline,
                "process {} did not exit",
                self.0.id()
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        if self.0.try_wait().unwrap().is_none() {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
}

struct Daemon {
    child: Process,
    ready: Value,
    runtime: PathBuf,
    home: PathBuf,
}

impl Daemon {
    fn start(root: &Path, version: &str, restore: bool) -> Self {
        Self::start_with(root, version, restore, |_| {})
    }

    fn start_with(
        root: &Path,
        version: &str,
        restore: bool,
        configure: impl FnOnce(&mut Command),
    ) -> Self {
        let runtime = root.join("runtime");
        let home = root.join("home");
        fs::create_dir_all(&home).unwrap();
        let mut command = Command::new(BIN);
        command
            .args(["daemon", "--runtime-dir"])
            .arg(&runtime)
            .args([
                "--daemon-version",
                version,
                "--shell",
                "/bin/bash",
                "--history-flush-ms",
                "20",
            ])
            .env("HOME", &home)
            .env("TMPDIR", "/tmp")
            .stdin(Stdio::null())
            .stdout(Stdio::piped());
        if !restore {
            command.arg("--no-restore");
        }
        configure(&mut command);
        let mut child = Process(command.spawn().unwrap());
        let mut stdout = BufReader::new(child.0.stdout.take().unwrap());
        let mut line = String::new();
        stdout.read_line(&mut line).unwrap();
        let ready: Value = serde_json::from_str(
            line.strip_prefix("MOSHI_DAEMON_READY ")
                .unwrap_or_else(|| panic!("{line:?}")),
        )
        .unwrap();
        assert_eq!(ready["pid"], child.0.id());
        assert_eq!(ready["protocolVersion"], 1);
        assert_eq!(ready["engine"], "rust");
        let token = Path::new(ready["tokenPath"].as_str().unwrap());
        assert_eq!(
            fs::metadata(token).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let pid: Value = serde_json::from_slice(
            &fs::read(runtime.join(format!("moshi-v1-{version}.pid"))).unwrap(),
        )
        .unwrap();
        for field in ["pid", "startedAtMs", "launchNonce"] {
            assert_eq!(pid[field], ready[field]);
        }
        Self {
            child,
            ready,
            runtime,
            home,
        }
    }

    fn connect(&self, role: &str, id: &str) -> (Rpc, Value) {
        self.hello(role, id, 1, self.token().trim())
    }

    fn hello(&self, role: &str, id: &str, version: u32, token: &str) -> (Rpc, Value) {
        let socket = UnixStream::connect(self.ready["socketPath"].as_str().unwrap()).unwrap();
        socket.set_read_timeout(Some(TIMEOUT)).unwrap();
        let mut rpc = Rpc {
            socket: BufReader::new(socket),
            seq: 0,
        };
        let mut frame =
            json!({"type":"hello", "version":version, "role":role, "clientId":id, "token":token});
        if role == "mcp" {
            frame["capabilities"] = json!(["mcp.reverse.v1"]);
            frame["connectionGeneration"] = json!("mac-client-generation");
        }
        rpc.send(frame);
        let hello = rpc.read();
        if hello["ok"] == true {
            for field in ["pid", "startedAtMs", "launchNonce"] {
                assert_eq!(hello["daemon"][field], self.ready[field]);
            }
        }
        (rpc, hello)
    }

    fn token(&self) -> String {
        fs::read_to_string(self.ready["tokenPath"].as_str().unwrap()).unwrap()
    }

    fn control(&self, id: &str) -> Rpc {
        let (rpc, hello) = self.connect("control", id);
        assert_eq!(hello["ok"], true, "{hello}");
        rpc
    }
}

fn private_mode(path: &Path) -> u32 {
    fs::metadata(path).unwrap().permissions().mode() & 0o777
}

fn wait_for<T>(timeout: Duration, mut read: impl FnMut() -> Option<T>) -> T {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(value) = read() {
            return value;
        }
        assert!(Instant::now() < deadline, "condition timed out");
        std::thread::sleep(Duration::from_millis(10));
    }
}

struct Rpc {
    socket: BufReader<UnixStream>,
    seq: u64,
}

impl Rpc {
    fn send(&mut self, value: Value) {
        writeln!(self.socket.get_mut(), "{value}").unwrap();
    }

    fn read(&mut self) -> Value {
        let mut line = String::new();
        self.socket.read_line(&mut line).unwrap();
        serde_json::from_str(&line).unwrap_or_else(|error| panic!("{error}: {line:?}"))
    }

    fn request(&mut self, method: &str, payload: Value) -> Value {
        self.seq += 1;
        let id = self.seq.to_string();
        let mut frame = json!({"id":id, "type":method});
        if !payload.is_null() {
            frame["payload"] = payload;
        }
        self.send(frame);
        let reply = self.read();
        assert_eq!(reply["id"], id);
        reply
    }

    fn ok(&mut self, method: &str, payload: Value) -> Value {
        let reply = self.request(method, payload);
        assert_eq!(reply["ok"], true, "{method}: {reply}");
        reply["payload"].clone()
    }

    fn event(&mut self, kind: &str, id: &str) -> Value {
        loop {
            let event = self.read();
            if event["event"] == kind && event["sessionId"] == id {
                return event;
            }
        }
    }

    fn data(&mut self, id: &str, text: &str) -> String {
        let mut result = String::new();
        let limit = Instant::now() + TIMEOUT;
        while !result.contains(text) {
            assert!(Instant::now() < limit, "{text:?} missing from {result:?}");
            result.push_str(self.event("data", id)["data"].as_str().unwrap());
        }
        result
    }
}

#[test]
fn v1_rpc_pair_control_only_and_retire() {
    let root = sandbox();
    let mut daemon = Daemon::start(root.path(), "v1", true);
    assert_eq!(
        daemon.hello("control", "unauthorized", 1, "incorrect").1["error"],
        "Invalid token"
    );
    assert_eq!(
        daemon
            .hello("control", "wrong-version", 2, &daemon.token())
            .1["error"],
        "Protocol version mismatch"
    );
    assert_eq!(
        daemon.connect("stream", "none").1["error"],
        "Stream before control"
    );
    let mut hook = daemon.control("hook");
    assert_eq!(hook.ok("ping", Value::Null)["acceptingTerminals"], true);
    assert_eq!(hook.ok("list", Value::Null), json!([]));
    let mut ctl = daemon.control("view");
    let (mut stream, hello) = daemon.connect("stream", "view");
    assert_eq!(hello["ok"], true);
    assert_eq!(
        ctl.request("create", json!({"id":"../test","cols":80,"rows":24}))["ok"],
        false
    );
    let created = ctl.ok(
        "create",
        json!({"id":"term","name":"First","cols":80,"rows":24}),
    );
    assert!(created["pid"].as_u64().unwrap() > 1);
    assert_eq!(stream.event("created", "term")["info"]["name"], "First");
    assert_eq!(
        ctl.request("create", json!({"id":"term","cols":80,"rows":24}))["code"],
        "EEXIST"
    );
    assert_eq!(
        ctl.request("info", json!({"id":"missing"}))["code"],
        "ENOTERMINAL"
    );
    assert_eq!(
        ctl.ok("rename", json!({"id":"term","name":"Second"}))["name"],
        "Second"
    );
    assert_eq!(ctl.ok("list", Value::Null)[0]["id"], "term");
    let attach = ctl.ok(
        "attach",
        json!({"id":"term","attachmentId":"view-1","scrollbackRows":0}),
    );
    assert_eq!(attach["info"]["attachedClients"], 1);
    assert_eq!(attach["attachmentId"], "view-1");
    assert_eq!(stream.event("attached", "term")["attachmentId"], "view-1");
    assert_eq!(
        ctl.ok("attach", json!({"id":"term"}))["info"]["attachedClients"],
        1
    );

    ctl.send(json!({"id":"notify_forbidden","type":"kill","payload":{"id":"term"}}));
    ctl.send(
        json!({"id":"notify_size","type":"resize","payload":{"id":"term","cols":92,"rows":31}}),
    );
    assert_eq!(ctl.ok("snapshot", json!({"id":"term"}))["cols"], 92);
    assert_eq!(
        ctl.ok("resize", json!({"id":"term","cols":92,"rows":31})),
        json!({"resized":true})
    );
    assert_eq!(
        ctl.ok("resize", json!({"id":"term","cols":0,"rows":31})),
        json!({"resized":false})
    );
    ctl.send(json!({"id":"notify_input","type":"write","payload":{"id":"term","data":"printf '%s_%s\\n' MOSHI ECHO\r"}}));
    stream.data("term", "MOSHI_ECHO");
    assert!(
        ctl.ok("capture", json!({"id":"term"}))["text"]
            .as_str()
            .unwrap()
            .contains("MOSHI_ECHO")
    );
    let process = hook.ok("processInfo", json!({"id":"term"}));
    assert_eq!(process["pid"], created["pid"]);
    assert_eq!(process["foreground"], "bash", "{process}");

    assert_eq!(hook.ok("getOptions", json!({"id":"term"})), json!({}));
    let mark = "a1b2c3d4e5f6";
    assert_eq!(
        hook.ok(
            "setOptions",
            json!({"id":"term","set":{"@moshi_bind":mark},"expect":{"@moshi_bind":null}})
        )["ok"],
        true
    );
    assert_eq!(
        hook.ok("findByOption", json!({"key":"@moshi_bind","value":mark})),
        json!(["term"])
    );
    assert_eq!(
        hook.ok(
            "setOptions",
            json!({"id":"term","set":{"@moshi_bind":null},"expect":{"@moshi_bind":"stale"}})
        )["ok"],
        false
    );
    assert_eq!(
        hook.ok(
            "sendText",
            json!({"id":"term","text":"ignored","expect":{"@moshi_bind":null}})
        )["result"],
        "stale"
    );
    assert_eq!(
        ctl.ok(
            "sendText",
            json!({"id":"term","text":"printf '%s_%s\\n' SEND TEXT","paste":true})
        )["result"],
        "sent"
    );
    assert_eq!(
        ctl.ok("sendKeys", json!({"id":"term","keys":["Enter"]}))["result"],
        "sent"
    );
    stream.data("term", "SEND_TEXT");
    assert_eq!(
        ctl.ok(
            "guardedWrite",
            json!({"id":"term","expect":{"foreground":"agent"},"steps":[]})
        )["result"],
        "shell"
    );
    assert_eq!(ctl.ok("guardedWrite", json!({"id":"term","expect":{"seq":0,"foreground":"shell","command":{"name":"sh","path":"/bin"}},"steps":[{"literal":"printf '%s_%s\\n' GUARD OK"},{"delayMs":5},{"keys":["Enter"]}]}))["result"], "sent");
    stream.data("term", "GUARD_OK");
    assert_eq!(hook.ok("noteAgentLaunch", json!({"id":"term","launch":{"agent":"codex","args":[],"env":{}},"launchId":"a1234567890abcde"}))["noted"], true);
    assert_eq!(
        hook.ok("noteAgentLaunch", json!({"id":"term","launch":null}))["noted"],
        true
    );
    assert_eq!(hook.ok("hookEvent", json!({"id":"term","agent":"codex","event":"PermissionRequest","detail":"ls","payload":"{\"x\":1}"}))["seq"], 1);
    assert_eq!(
        hook.ok(
            "hookEvent",
            json!({"id":"term","agent":"codex","event":"PostToolUse","detail":"other"})
        )["seq"],
        2
    );
    assert_eq!(
        hook.ok("getOptions", json!({"id":"term"}))["@moshi_state"],
        "waiting_permission"
    );
    assert_eq!(
        hook.ok("readPayload", json!({"id":"term","kind":"permission"}))["payload"],
        "{\"x\":1}"
    );
    assert_eq!(
        hook.ok(
            "markState",
            json!({"id":"term","state":"idle","event":"test","expectSeq":1})
        )["marked"],
        false
    );
    assert_eq!(
        hook.ok(
            "markState",
            json!({"id":"term","state":"idle","event":"test","expectSeq":2})
        )["marked"],
        true
    );
    assert_eq!(
        hook.ok("restoreOrphans", Value::Null)["restored"],
        json!([])
    );
    assert_eq!(ctl.ok("detach", json!({"id":"term"}))["detached"], true);
    assert_eq!(ctl.ok("detach", json!({"id":"term"}))["detached"], false);
    assert_eq!(
        ctl.ok("attach", json!({"id":"term","attachmentId":"final"}))["info"]["attachedClients"],
        1
    );
    assert_eq!(ctl.ok("retire", Value::Null)["retiring"], true);
    assert_eq!(ctl.ok("ping", Value::Null)["acceptingTerminals"], false);
    assert_eq!(
        ctl.request("create", json!({"id":"new","cols":80,"rows":24}))["code"],
        "ERETIRING"
    );
    assert_eq!(ctl.ok("kill", json!({"id":"unknown"}))["killed"], false);
    assert_eq!(ctl.ok("kill", json!({"id":"term"}))["killed"], true);
    stream.event("exit", "term");
    stream.event("closed", "term");
    assert!(daemon.child.exited().success());
}

#[test]
fn hello_limit_does_not_reduce_the_authenticated_frame_limit() {
    let root = sandbox();
    let mut daemon = Daemon::start(root.path(), "hello-limit", false);
    let mut socket = UnixStream::connect(daemon.ready["socketPath"].as_str().unwrap()).unwrap();
    socket.set_read_timeout(Some(TIMEOUT)).unwrap();
    let mut hello = json!({"type":"hello","version":1,"role":"control","clientId":"limited",
        "token":daemon.token().trim(),"padding":""});
    let limit = 64 * 1024;
    let overhead = hello.to_string().len();
    hello["padding"] = json!("x".repeat(limit + 1 - overhead));
    writeln!(socket, "{hello}").unwrap();
    assert_eq!(socket.read(&mut [0]).unwrap(), 0);

    hello["padding"] = json!("x".repeat(limit - overhead));
    let mut rpc = Rpc {
        socket: BufReader::new(
            UnixStream::connect(daemon.ready["socketPath"].as_str().unwrap()).unwrap(),
        ),
        seq: 0,
    };
    rpc.socket
        .get_ref()
        .set_read_timeout(Some(TIMEOUT))
        .unwrap();
    rpc.send(hello);
    assert_eq!(rpc.read()["ok"], true);
    assert_eq!(
        rpc.ok("ping", json!({"padding":"x".repeat(limit)}))["pid"],
        daemon.ready["pid"]
    );
    rpc.ok("shutdown", Value::Null);
    assert!(daemon.child.exited().success());
}

#[test]
fn shell_exit_and_root_group_escalation_leave_nohup_running() {
    struct Cleanup(i32);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            // This is the sleep launched by the test shell.
            unsafe {
                libc::kill(self.0, libc::SIGKILL);
            }
        }
    }

    let root = sandbox();
    let mut daemon = Daemon::start(root.path(), "nohup", false);
    let mut ctl = daemon.control("nohup");
    for (id, end) in [("exit", "exit"), ("kill", "wait \"$!\"")] {
        let pid_file = root.path().join(format!("{id}.pid"));
        // Job control gives the background job its own group. The second shell
        // ignores hangup so the daemon has to escalate against the root group.
        ctl.ok(
            "create",
            json!({"id":id,"cols":80,"rows":24,"command":format!(
                "set -m; trap '' HUP; nohup sleep 30 >/dev/null 2>&1 & printf '%s\\n' \"$!\" > '{}'; {end}",
                pid_file.display()
            )}),
        );
        let sleep = Cleanup(wait_for(TIMEOUT, || {
            fs::read_to_string(&pid_file).ok()?.trim().parse().ok()
        }));
        let start = Instant::now();
        if id == "kill" {
            assert_eq!(ctl.ok("kill", json!({"id":id}))["killed"], true);
        }
        wait_for(TIMEOUT, || {
            ctl.ok("list", Value::Null)
                .as_array()
                .unwrap()
                .is_empty()
                .then_some(())
        });
        if id == "kill" {
            assert!(start.elapsed() >= Duration::from_secs(3));
        }
        let output = Command::new("/bin/ps")
            .args(["-o", "stat=,comm=", "-p", &sleep.0.to_string()])
            .output()
            .unwrap();
        let state = String::from_utf8(output.stdout).unwrap();
        assert!(
            output.status.success()
                && !state.trim_start().starts_with('Z')
                && state.trim_end().ends_with("sleep"),
            "{id}: {state:?}"
        );
    }
    ctl.ok("shutdown", json!({"killTerminals":true}));
    assert!(daemon.child.exited().success());
}

#[test]
#[cfg(target_os = "macos")]
fn process_info_follows_live_foreground_groups_across_cached_scans() {
    // A copy of this test executable stands in for each foreground program.
    // The parent interrupts it through the PTY as soon as it sees the group.
    if std::env::var_os("MOSHI_TEST_FOREGROUND_CHILD").is_some() {
        std::thread::sleep(TIMEOUT);
        return;
    }
    let root = sandbox();
    let mut daemon = Daemon::start(root.path(), "foreground", false);
    let mut ctl = daemon.control("view");
    let shell = ctl.ok(
        "create",
        json!({"id":"term","cols":80,"rows":24,"cwd":root.path()}),
    );
    let foreground = |ctl: &mut Rpc, name: &str| {
        wait_for(TIMEOUT, || {
            let info = ctl.ok("processInfo", json!({"id":"term"}));
            (info["foreground"] == name).then_some(info)
        })
    };
    assert_eq!(foreground(&mut ctl, "bash")["foregroundPid"], shell["pid"]);
    for name in ["codex", "claude", "vim"] {
        fs::copy(std::env::current_exe().unwrap(), root.path().join(name)).unwrap();
        let command = format!(
            "MOSHI_TEST_FOREGROUND_CHILD=1 ./{name} --exact process_info_follows_live_foreground_groups_across_cached_scans\r"
        );
        ctl.ok("write", json!({"id":"term","data":command}));
        let info = foreground(&mut ctl, name);
        assert_ne!(info["foregroundPid"], shell["pid"]);
        assert_eq!(info["pid"], shell["pid"]);
        if name != "vim" {
            assert_eq!(info["agentInTree"], true);
        }
        assert_eq!(
            info["cwd"],
            root.path().canonicalize().unwrap().to_str().unwrap()
        );
        ctl.ok("write", json!({"id":"term","data":"\u{3}"}));
        assert_eq!(foreground(&mut ctl, "bash")["foregroundPid"], shell["pid"]);
    }
    ctl.ok("shutdown", json!({"killTerminals":true}));
    assert!(daemon.child.exited().success());
}

#[test]
fn slow_path_ps_does_not_block_other_clients_and_is_reaped() {
    let root = sandbox();
    let ps = root.path().join("ps");
    let marker = root.path().join("ps.pid");
    fs::write(&ps, format!("#!/bin/sh\nif [ \"$1\" = -A ]; then echo $$ > '{}'; exec /bin/sleep 30; fi\nexec /bin/ps \"$@\"\n", marker.display())).unwrap();
    fs::set_permissions(&ps, fs::Permissions::from_mode(0o700)).unwrap();
    let path = std::env::join_paths(std::iter::once(root.path().to_owned()).chain(
        std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()),
    ))
    .unwrap();
    let mut daemon = Daemon::start_with(root.path(), "slow-ps", false, |command| {
        command.env("PATH", path);
    });
    let mut ctl = daemon.control("fast");
    let info = ctl.ok("create", json!({"id":"term","cols":80,"rows":24}));
    let mut hook = daemon.control("slow");
    let request = std::thread::spawn(move || {
        hook.ok("hookEvent", json!({
        "id":"term","agent":"codex","event":"SessionStart","detail":"","agentPid":info["pid"]
    }))
    });
    let pid: i32 = wait_for(TIMEOUT, || {
        fs::read_to_string(&marker).ok()?.trim().parse().ok()
    });
    let start = Instant::now();
    assert_eq!(ctl.ok("ping", Value::Null)["pid"], daemon.ready["pid"]);
    assert!(start.elapsed() < Duration::from_secs(1));
    assert_eq!(request.join().unwrap()["applied"], false);
    wait_for(TIMEOUT, || {
        // Signal 0 also finds a zombie, so ESRCH verifies the wait completed.
        (unsafe { libc::kill(pid, 0) } == -1
            && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH))
        .then_some(())
    });
    ctl.ok("shutdown", json!({"killTerminals":true}));
    assert!(daemon.child.exited().success());
}

#[test]
fn binary_write_and_shutdown_leave_recoverable_history() {
    let root = sandbox();
    let mut daemon = Daemon::start(root.path(), "binary", true);
    let mut ctl = daemon.control("view");
    let (mut stream, _) = daemon.connect("stream", "view");
    let info = ctl.ok("create", json!({"id":"bytes","cols":80,"rows":24,
        "command":"stty raw -echo; printf 'BINARY_READY\\n'; dd bs=1 count=7 2>/dev/null | od -An -tx1 | tr -d ' \\n'; echo HALT_MARK; sleep 30"}));
    ctl.ok("attach", json!({"id":"bytes","attachmentId":"bytes"}));
    stream.event("attached", "bytes");
    let deadline = Instant::now() + TIMEOUT;
    loop {
        let snapshot = ctl.ok("snapshot", json!({"id":"bytes"}));
        if snapshot["snapshotAnsi"]
            .as_str()
            .unwrap()
            .contains("BINARY_READY")
        {
            break;
        }
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(
        ctl.ok(
            "write",
            json!({"id":"bytes","binary":true,"data":"\u{0}\u{4}\u{80}\u{ff}😀A"})
        )["written"],
        true
    );
    assert!(stream.data("bytes", "HALT_MARK").contains("000480ff3d0041"));
    assert_eq!(
        ctl.ok("shutdown", json!({"killTerminals":false}))["shuttingDown"],
        true
    );
    assert!(daemon.child.exited().success());
    assert!(daemon.runtime.join("history/bytes/meta.json").is_file());
    let mut next = Daemon::start(root.path(), "binary", true);
    let mut ctl = next.control("check");
    let restored = ctl.ok("info", json!({"id":"bytes"}));
    assert_eq!(restored["coldRestored"], true);
    assert_eq!(restored["daemon"]["lineageId"], info["daemon"]["lineageId"]);
    assert_eq!(restored["daemon"]["generation"], 1);
    assert!(next.runtime.join("history/bytes/restore-1.claim").is_file());
    assert!(
        ctl.ok("snapshot", json!({"id":"bytes"}))["snapshotAnsi"]
            .as_str()
            .unwrap()
            .contains("HALT_MARK")
    );
    ctl.ok("shutdown", json!({"killTerminals":true}));
    assert!(next.child.exited().success());
    assert!(!next.runtime.join("history/bytes").exists());
}

#[test]
fn bridge_preserves_bytes_and_both_half_close_orders() {
    let root = sandbox();
    let path = root.path().join("bridge.sock");
    let listener = UnixListener::bind(&path).unwrap();
    let launch = || {
        Process(
            Command::new(BIN)
                .arg("bridge")
                .arg(&path)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .unwrap(),
        )
    };
    let mut bridge = launch();
    let (mut remote, _) = listener.accept().unwrap();
    remote.set_read_timeout(Some(TIMEOUT)).unwrap();
    let mut stdout = bridge.0.stdout.take().unwrap();
    let mut ready = [0; 19];
    stdout.read_exact(&mut ready).unwrap();
    assert_eq!(&ready, b"MOSHI_BRIDGE_READY\n");
    let input = [0, 255, 128, 27, 10];
    bridge.0.stdin.take().unwrap().write_all(&input).unwrap();
    let mut received = Vec::new();
    remote.read_to_end(&mut received).unwrap();
    assert_eq!(received, input);
    remote.write_all(&[0, 1, 200, 255]).unwrap();
    let mut fd = libc::pollfd {
        fd: stdout.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    assert_eq!(
        unsafe { libc::poll(&mut fd, 1, 1000) },
        1,
        "binary output was buffered"
    );
    let mut forwarded = [0; 4];
    stdout.read_exact(&mut forwarded).unwrap();
    assert_eq!(forwarded, [0, 1, 200, 255]);
    remote.shutdown(Shutdown::Write).unwrap();
    assert!(bridge.exited().success());
    received.clear();
    stdout.read_to_end(&mut received).unwrap();
    assert!(received.is_empty());

    let mut bridge = launch();
    let (mut remote, _) = listener.accept().unwrap();
    remote.write_all(b"remote closed first").unwrap();
    remote.shutdown(Shutdown::Write).unwrap();
    assert!(bridge.0.stdin.is_some());
    assert!(bridge.exited().success());
    let mut output = Vec::new();
    bridge
        .0
        .stdout
        .take()
        .unwrap()
        .read_to_end(&mut output)
        .unwrap();
    assert_eq!(output, b"MOSHI_BRIDGE_READY\nremote closed first");
    let failed = Command::new(BIN)
        .arg("bridge")
        .arg(root.path().join("missing"))
        .output()
        .unwrap();
    assert!(!failed.status.success());
    assert!(failed.stdout.is_empty());
    assert!(!failed.stderr.is_empty());
}

#[test]
fn native_pane_runs_from_the_v16_registry_and_checks_root_pid() {
    let root = sandbox();
    let mut daemon = Daemon::start(root.path(), "pane", true);
    let mut ctl = daemon.control("control-only");
    let info = ctl.ok("create", json!({"id":"pane","cols":80,"rows":24}));
    let root_pid = info["pid"].as_u64().unwrap().to_string();
    ctl.ok(
        "setOptions",
        json!({"id":"pane","set":{"@moshi_bind":"1234567890ab"}}),
    );
    let entry = fs::read_dir(daemon.home.join(".moshi/daemons"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap();
    let content = fs::read_to_string(entry.path()).unwrap();
    let lines: Vec<_> = content.lines().collect();
    assert_eq!(lines.len(), 4);
    assert_eq!(Path::new(lines[0]), daemon.runtime.join("moshi-pane-bin"));
    assert_eq!(
        fs::canonicalize(lines[0]).unwrap(),
        fs::canonicalize(BIN).unwrap()
    );
    assert!(lines[1].ends_with("moshi-pane.shim") && Path::new(lines[1]).is_file());
    assert_eq!(lines[2], daemon.ready["socketPath"]);
    assert_eq!(lines[3], daemon.ready["tokenPath"]);

    let pane = |args: &[&str], raw: &str, any: bool| {
        let mut child = Command::new(lines[0])
            .arg(lines[1])
            .args(args)
            .env("HOME", &daemon.home)
            .env("MOSHI_PANE", "pane")
            .env("MOSHI_DAEMON", lines[2])
            .env("MOSHI_DAEMON_TOKEN_FILE", lines[3])
            .env("MOSHI_HOOK_ANY_PROCESS", if any { "1" } else { "0" })
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(raw.as_bytes())
            .unwrap();
        child.wait_with_output().unwrap()
    };
    assert_eq!(
        String::from_utf8(pane(&["find-bind", "1234567890ab"], "", false).stdout).unwrap(),
        format!("pane {root_pid}\n")
    );
    let raw = r#"{"message":"from stdin"}"#;
    assert!(
        pane(&["hook", "claude", "Stop", "0"], raw, true)
            .status
            .success()
    );
    assert_eq!(
        ctl.ok("readPayload", json!({"id":"pane","kind":"stop"}))["payload"],
        raw
    );
    assert!(
        pane(
            &[
                "hook",
                "codex",
                "UserPromptSubmit",
                "0",
                "--bound",
                "pane",
                "1"
            ],
            "{}",
            false
        )
        .status
        .success()
    );
    assert_eq!(
        ctl.ok("getOptions", json!({"id":"pane"}))["@moshi_seq"],
        "1"
    );
    assert!(
        pane(
            &[
                "hook",
                "codex",
                "UserPromptSubmit",
                "0",
                "--bound",
                "pane",
                &root_pid
            ],
            "{}",
            false
        )
        .status
        .success()
    );
    assert_eq!(
        ctl.ok("getOptions", json!({"id":"pane"}))["@moshi_seq"],
        "2"
    );

    let mut shared = Process(
        Command::new("/bin/bash")
            .args([
                "-c",
                "exec -a 'codex app-server' /bin/bash -c 'echo ready; while :; do sleep 0.05; done'",
            ])
            .stdout(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let mut ready = String::new();
    let bytes = BufReader::new(shared.0.stdout.take().unwrap())
        .read_line(&mut ready)
        .unwrap();
    assert!(
        bytes > 0 && ready.trim() == "ready",
        "shared app-server fixture did not finish exec: {ready:?}"
    );
    let pid = shared.0.id().to_string();
    // These isolated runtimes share the real fixture registry in HOME, but
    // neither owns the terminal. A dead endpoint must not hand it exit 3.
    for name in ["isolated-one", "isolated-two"] {
        let runtime = root.path().join(name);
        fs::create_dir(&runtime).unwrap();
        fs::set_permissions(&runtime, fs::Permissions::from_mode(0o700)).unwrap();
        let status = Command::new(BIN)
            .args(["pane", "hook", "codex", "Stop", &pid])
            .env("HOME", &daemon.home)
            .env("MOSHI_PANE", "pane")
            .env("MOSHI_DAEMON", runtime.join("moshi-v1-old.sock"))
            .env(
                "MOSHI_DAEMON_TOKEN_FILE",
                runtime.join("moshi-v1-old.token"),
            )
            .env("MOSHI_HOOK_ANY_PROCESS", "0")
            .stdin(Stdio::null())
            .status()
            .unwrap();
        assert_eq!(status.code(), Some(0));
    }
    assert_eq!(
        pane(&["hook", "codex", "Stop", &pid], raw, false)
            .status
            .code(),
        Some(3)
    );
    assert_eq!(
        ctl.ok("getOptions", json!({"id":"pane"}))["@moshi_seq"],
        "2"
    );
    shared.0.kill().unwrap();
    shared.0.wait().unwrap();
    ctl.ok("shutdown", json!({"killTerminals":true}));
    assert!(daemon.child.exited().success());
    assert!(!entry.path().exists());
}

#[test]
fn terminal_hook_tool_is_exported_when_registry_publication_fails() {
    let root = sandbox();
    let parent = root.path().join("home/.moshi");
    fs::create_dir_all(&parent).unwrap();
    fs::set_permissions(&parent, fs::Permissions::from_mode(0o777)).unwrap();
    let mut daemon = Daemon::start(root.path(), "no-registry", false);
    assert!(!parent.join("daemons").exists());
    let mut ctl = daemon.control("view");
    let marker = root.path().join("local-hook");
    ctl.ok("create", json!({"id":"hook","cols":80,"rows":24,"command":format!(
        r#"printf '{{"message":"local hook"}}' | MOSHI_HOOK_ANY_PROCESS=1 "$MOSHI_NODE" "$MOSHI_PANE_TOOL" hook claude Stop 0 && : > '{}'; exec /bin/sleep 30"#,
        marker.display()
    )}));
    wait_for(TIMEOUT, || marker.exists().then_some(()));
    assert_eq!(
        ctl.ok("readPayload", json!({"id":"hook","kind":"stop"}))["payload"],
        r#"{"message":"local hook"}"#
    );
    ctl.ok("shutdown", json!({"killTerminals":true}));
    assert!(daemon.child.exited().success());
}

#[test]
fn hook_events_survive_a_daemon_that_stalls_for_two_seconds() {
    let root = sandbox();
    let daemon = Daemon::start(root.path(), "stalled", true);
    let mut ctl = daemon.control("view");
    ctl.ok(
        "create",
        json!({"id":"busy","cols":80,"rows":24,"command":"exec /bin/sleep 60"}),
    );
    // A Mac under load does the same to the daemon: it does not get to answer for a while.
    let signal = |signal| {
        // SAFETY: the child is ours and has not been waited for.
        assert_eq!(unsafe { libc::kill(daemon.child.0.id() as i32, signal) }, 0);
    };
    signal(libc::SIGSTOP);
    let mut hook = Command::new(BIN)
        .args(["pane", "hook", "claude", "Stop", "0"])
        .env("HOME", &daemon.home)
        .env("MOSHI_PANE", "busy")
        .env("MOSHI_HOOK_ANY_PROCESS", "1")
        .env("MOSHI_DAEMON", daemon.ready["socketPath"].as_str().unwrap())
        .env(
            "MOSHI_DAEMON_TOKEN_FILE",
            daemon.ready["tokenPath"].as_str().unwrap(),
        )
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    hook.stdin
        .take()
        .unwrap()
        .write_all(br#"{"message":"finished"}"#)
        .unwrap();
    std::thread::sleep(Duration::from_secs(2));
    signal(libc::SIGCONT);
    assert!(hook.wait().unwrap().success());
    assert_eq!(
        ctl.ok("readPayload", json!({"id":"busy","kind":"stop"}))["payload"],
        r#"{"message":"finished"}"#
    );
}

#[test]
fn antigravity_crash_restores_only_the_running_root_conversation() {
    // Each launch runs six hook processes serially, which can exceed six seconds on busy CI hosts.
    const RECOVERY_TIMEOUT: Duration = Duration::from_secs(20);

    let root = sandbox();
    let mut first = Daemon::start_with(root.path(), "agy-old", true, |cmd| {
        cmd.args(["--agent-check-ms", "100"]);
    });
    let mut ctl = first.control("launch");
    let home = &first.home;
    let fixture = home.join("agy");
    fs::write(
        &fixture,
        include_str!("../../../tests/fixtures/agy-resume.sh"),
    )
    .unwrap();
    fs::set_permissions(&fixture, fs::Permissions::from_mode(0o700)).unwrap();
    let session = "d576e891-51ed-44ea-a600-59309fcd4303";
    let launch_id = "0123456789abcdef";
    let recipe = json!({"agent":"antigravity","args":["--model","test"],"env":{}});
    let state = |id: &str, kind: &str| -> Value {
        let path = home.join(format!(".moshi/state/moshi-{id}.{kind}.json"));
        serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
    };
    let launches =
        |id: &str| fs::read_to_string(home.join(format!("{id}.launches"))).unwrap_or_default();
    let shell = r#"export HOME="$PWD" PATH="$PWD:/usr/bin:/bin" PS1='\[\e]133;A\a\]agy-ready> '; unset MOSHI_HOOK_ANY_PROCESS; exec /bin/bash --noprofile --norc -i"#;
    for id in ["agy-live", "agy-exited"] {
        ctl.ok(
            "create",
            json!({"id":id,"cwd":home,"command":shell,"cols":100,"rows":24}),
        );
        wait_for(RECOVERY_TIMEOUT, || {
            ctl.ok("capture", json!({"id":id}))["text"]
                .as_str()?
                .contains("agy-ready>")
                .then_some(())
        });
        let noted = ctl.ok(
            "noteAgentLaunch",
            json!({"id":id,"launch":recipe,"launchId":launch_id}),
        );
        assert_eq!(noted["noted"], true);
        ctl.ok("write", json!({"id":id,"data":format!("env MOSHI_LAUNCH_ID={launch_id} agy --model test --prompt-interactive first\r")}));
        wait_for(RECOVERY_TIMEOUT, || {
            launches(id).ends_with('\n').then_some(())
        });
        let record = state(id, "resume");
        assert_eq!(record["running"], true);
        assert_eq!(record["session"]["id"], session);
        assert_eq!(record["launch"], recipe);
        assert_eq!(state(id, "start")["conversationId"], session);
        assert_eq!(
            state(id, "transcript")["payload"]["conversationId"],
            session
        );
        assert_eq!(state(id, "stop")["conversationId"], session);
        assert_eq!(ctl.ok("getOptions", json!({"id":id}))["@moshi_seq"], "3");
    }
    ctl.ok("write", json!({"id":"agy-exited","data":"exit\r"}));
    wait_for(RECOVERY_TIMEOUT, || {
        (state("agy-exited", "resume")["running"] == false).then_some(())
    });
    first.child.0.kill().unwrap();
    first.child.exited();

    let mut second = Daemon::start(root.path(), "agy-new", true);
    let mut ctl = second.control("recovery");
    let info = wait_for(RECOVERY_TIMEOUT, || {
        let info = ctl.ok("info", json!({"id":"agy-live"}));
        (info["daemon"]["resume"]["state"] == "resumed"
            && launches("agy-live").matches('\n').count() == 2)
            .then_some(info)
    });
    assert_eq!(info["coldRestored"], true);
    assert_eq!(
        info["daemon"]["agentSession"],
        json!({"agent":"antigravity","sessionId":session})
    );
    assert_eq!(info["daemon"]["resume"]["sessionId"], session);
    assert_eq!(state("agy-live", "resume")["launch"], recipe);
    let log = launches("agy-live");
    let (next_id, args) = log.lines().nth(1).unwrap().split_once(' ').unwrap();
    assert_ne!(next_id, launch_id);
    assert_eq!(args, format!("--model test --resume {session}"));
    let exited = wait_for(RECOVERY_TIMEOUT, || {
        let info = ctl.ok("info", json!({"id":"agy-exited"}));
        (info["daemon"]["resume"]["state"] == "failed").then_some(info)
    });
    assert_eq!(exited["coldRestored"], true);
    assert_eq!(
        exited["daemon"]["resume"]["reason"],
        "The agent has already exited."
    );
    assert_eq!(launches("agy-exited").lines().count(), 1);
    ctl.ok("shutdown", json!({"killTerminals":true}));
    assert!(second.child.exited().success());
}

#[test]
fn resume_revalidates_both_claims_and_needs_a_live_shell_prompt() {
    let root = sandbox();
    let moshi = root.path().join("home/.moshi");
    fs::create_dir_all(&moshi).unwrap();
    fs::set_permissions(&moshi, fs::Permissions::from_mode(0o775)).unwrap();
    let mut original = Daemon::start(root.path(), "resume-old", true);
    let mut ctl = original.control("seed");
    let state = original.home.join(".moshi/state");
    let daemons = original.home.join(".moshi/daemons");
    assert_eq!(private_mode(&daemons), 0o700);
    let entry = fs::read_dir(&daemons)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    assert_eq!(private_mode(&entry), 0o600);
    let registry = fs::read_to_string(entry).unwrap();
    let lines: Vec<_> = registry.lines().collect();
    assert_eq!(lines.len(), 4);
    assert_eq!(Path::new(lines[0]), original.runtime.join("moshi-pane-bin"));
    assert_eq!(
        fs::canonicalize(lines[0]).unwrap(),
        fs::canonicalize(BIN).unwrap()
    );
    assert_eq!(private_mode(Path::new(lines[1])), 0o600);
    let env_file = root.path().join("hook-env");
    ctl.ok(
        "create",
        json!({"id":"env","cols":80,"rows":24,"command":format!(
            "printf '%s\\n' \"$MOSHI_NODE\" \"$MOSHI_PANE_TOOL\" > '{}'", env_file.display()
        )}),
    );
    wait_for(TIMEOUT, || {
        (fs::read_to_string(&env_file).ok()? == format!("{}\n{}\n", lines[0], lines[1]))
            .then_some(())
    });
    wait_for(TIMEOUT, || state.is_dir().then_some(()));
    let fixture = root.path().join("resume-agent");
    let resumed = root.path().join("resumed-argv");
    fs::write(
        &fixture,
        format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" \"$WP12_KEEP\" \"${{WP12_UNSET-unset}}\" >> '{}'\n",
            resumed.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&fixture, fs::Permissions::from_mode(0o700)).unwrap();
    let stale_marker = root.path().join("stale-prompt");
    let one_prompt = format!(
        "if [ ! -f '{}' ]; then : > '{}'; printf '\\033]133;A\\007'; fi; exec /bin/bash --noprofile --norc -i",
        stale_marker.display(),
        stale_marker.display()
    );
    let live_prompt = "printf '\\033]133;A\\007'; exec /bin/bash --noprofile --norc -i";
    for (id, command) in [
        ("safe", live_prompt),
        ("other-claim", live_prompt),
        ("historical", &one_prompt),
        ("lost-claim", "exec /bin/bash --noprofile --norc -i"),
    ] {
        ctl.ok(
            "create",
            json!({"id":id,"command":command,"cols":80,"rows":24,"cwd":root.path()}),
        );
    }
    let deadline = Instant::now() + TIMEOUT;
    while !stale_marker.exists() {
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(10));
    }
    ctl.ok("shutdown", Value::Null);
    assert!(original.child.exited().success());

    let session_id = "c5e6276a-6d40-421d-aca4-601d5d25b89b";
    assert_eq!(private_mode(&moshi), 0o775);
    assert_eq!(private_mode(&state), 0o700);
    for id in ["safe", "other-claim", "historical", "lost-claim"] {
        let mut record = json!({
            "version":2,"agent":"codex","pid":0,"running":true,"updatedAt":1,
            "session":{"id":session_id,"transcriptPath":root.path().join("rollout.jsonl")},
            "launch":{"agent":"codex","args":["--sandbox","workspace-write","--yolo","--model","test-model"],
                "command":[fixture],"env":{"WP12_KEEP":"private value","WP12_UNSET":"should be masked"},"unset":["WP12_UNSET"]},
        });
        if id == "other-claim" {
            record["claim"] = json!({"pid":std::process::id(),"nonce":"other-claim","startedAtMs":original.ready["startedAtMs"]});
        }
        let path = state.join(format!("moshi-{id}.resume.json"));
        fs::write(&path, record.to_string()).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
    }
    let mut next = Daemon::start(root.path(), "resume-new", true);
    let mut control = next.control("check");
    let deadline = Instant::now() + TIMEOUT;
    loop {
        if resumed.exists() {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "resume did not type: {}",
            control.ok("list", Value::Null)
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    let expected = format!("--model\ntest-model\nresume\n{session_id}\nprivate value\nunset\n");
    std::thread::sleep(Duration::from_millis(600));
    assert_eq!(fs::read_to_string(&resumed).unwrap(), expected);
    let info = control.ok("info", json!({"id":"other-claim"}));
    assert_eq!(info["daemon"]["resume"]["state"], "failed");
    let historical = control.ok("info", json!({"id":"historical"}));
    assert_eq!(historical["daemon"]["resume"]["state"], "pending");
    fs::remove_file(state.join("moshi-lost-claim.resume.json")).unwrap();
    let manual_id = "13fa0606-a649-44be-b040-6e968abff2dc";
    for (id, timeout, reason) in [
        (
            "lost-claim",
            TIMEOUT,
            "The agent recovery claim is no longer valid.",
        ),
        (
            "historical",
            Duration::from_secs(22),
            "Timed out waiting for the shell prompt.",
        ),
    ] {
        let info = wait_for(timeout, || {
            let info = control.ok("info", json!({"id":id}));
            (info["daemon"]["resume"]["state"] == "failed").then_some(info)
        });
        assert_eq!(info["daemon"]["resume"]["reason"], reason);
        let path = state.join(format!("moshi-{id}.resume.json"));
        if let Ok(bytes) = fs::read(&path) {
            let record: Value = serde_json::from_slice(&bytes).unwrap();
            assert!(record.get("claim").is_none());
        }
        control.ok(
            "write",
            json!({"id":id,"data":"exec -a codex /bin/sleep 30\r"}),
        );
        wait_for(TIMEOUT, || {
            let reply = control.ok("hookEvent", json!({
                "id":id,"agent":"codex","agentPid":info["pid"],"event":"SessionStart","detail":"",
                "session":{"sessionId":manual_id, "transcriptPath":root.path().join("manual.jsonl")}
            }));
            (reply["applied"] == true).then_some(())
        });
        assert_eq!(
            control.ok("info", json!({"id":id}))["daemon"]["agentSession"]["sessionId"],
            manual_id
        );
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["session"]["id"], manual_id);
        assert_eq!(private_mode(&path), 0o600);
    }
    let saved: Value =
        serde_json::from_slice(&fs::read(state.join("moshi-safe.resume.json")).unwrap()).unwrap();
    assert!(saved["launchedAt"].is_number());
    assert!(saved.get("claim").is_none());
    assert!(
        !control.ok("capture", json!({"id":"safe","historyLines":100}))["text"]
            .as_str()
            .unwrap()
            .contains("private value")
    );
    control.ok("shutdown", json!({"killTerminals":true}));
    assert!(next.child.exited().success());
}

#[test]
fn restore_census_uses_the_full_endpoint_name_from_other_protocols() {
    let root = sandbox();
    let mut old = Daemon::start(root.path(), "old", true);
    let mut ctl = old.control("seed");
    ctl.ok(
        "create",
        json!({"id":"claimed","cols":80,"rows":24,"command":"exec /bin/sleep 30"}),
    );
    ctl.ok("shutdown", Value::Null);
    assert!(old.child.exited().success());

    let name = "moshi-v2-next";
    let socket = old.runtime.join(format!("{name}.sock"));
    let listener = UnixListener::bind(&socket).unwrap();
    listener.set_nonblocking(true).unwrap();
    let pid_path = old.runtime.join(format!("{name}.pid"));
    let record = json!({"pid":std::process::id(),"startedAtMs":old.ready["startedAtMs"],"launchNonce":"some-other-daemon"});
    for (path, contents) in [
        (pid_path.clone(), record.to_string()),
        (
            old.runtime.join(format!("{name}.token")),
            "census-token".to_owned(),
        ),
    ] {
        fs::write(&path, contents).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
    }
    let peer = std::thread::spawn(move || {
        let (socket, _) = wait_for(TIMEOUT, || listener.accept().ok());
        socket.set_nonblocking(false).unwrap();
        socket.set_read_timeout(Some(TIMEOUT)).unwrap();
        let mut rpc = Rpc {
            socket: BufReader::new(socket),
            seq: 0,
        };
        let hello = rpc.read();
        assert_eq!(hello["token"], "census-token");
        let mut identity = record;
        identity["protocolVersion"] = json!(1);
        rpc.send(json!({"type":"hello","ok":true,"daemon":identity}));
        let list = rpc.read();
        assert_eq!(list["type"], "list");
        rpc.send(json!({"id":list["id"],"ok":true,"payload":[{"id":"claimed"}]}));
    });
    let mut next = Daemon::start(root.path(), "new", true);
    let mut ctl = next.control("check");
    assert_eq!(ctl.ok("list", Value::Null), json!([]));
    peer.join().unwrap();
    fs::remove_file(pid_path).unwrap();
    assert_eq!(
        ctl.ok("restoreOrphans", Value::Null),
        json!({"restored":["claimed"]})
    );
    ctl.ok("shutdown", json!({"killTerminals":true}));
    assert!(next.child.exited().success());
}

#[test]
fn subagent_pushes_and_polls_share_the_last_real_change() {
    let root = sandbox();
    let mut daemon = Daemon::start(root.path(), "roster", false);
    let mut ctl = daemon.control("view");
    let (mut stream, _) = daemon.connect("stream", "view");
    let created = ctl.ok(
        "create",
        json!({"id":"term","cols":80,"rows":24,
            "command":"printf '\\033]7501;state=working\\007\\033]7501;id=child:state=working\\007'; sleep 30"}),
    );
    let mut last = wait_for(TIMEOUT, || {
        let info = ctl.ok("info", json!({"id":"term"}));
        (info["programStatus"]["children"][0]["id"] == "child")
            .then(|| info["observedAtMs"].as_u64().unwrap())
    });
    assert!(last > created["observedAtMs"].as_u64().unwrap());
    for (event, at, state) in [
        ("SubagentStart", 1, "working"),
        ("SubagentStart", 2, "working"),
        ("PermissionRequest", 3, "waiting"),
        ("SubagentStop", 4, "done"),
    ] {
        ctl.ok(
            "hookEvent",
            json!({
                "id":"term","agent":"codex","event":event,"detail":"review","nowSec":at,
                "subagent":{"kind":"subagent","id":"worker"}
            }),
        );
        let push = stream.event("subagents", "term");
        let observed = push["observedAtMs"].as_u64().unwrap();
        if at == 2 {
            assert_eq!(observed, last);
        } else {
            assert!(observed > last);
        }
        last = observed;
        std::thread::sleep(Duration::from_millis(5));
        let info = ctl.ok("info", json!({"id":"term"}));
        assert_eq!(info["observedAtMs"], observed);
        assert_eq!(ctl.ok("list", Value::Null)[0]["observedAtMs"], observed);
        if state == "done" {
            assert_eq!(push["subagents"], json!([]));
            assert!(info.get("subagents").is_none());
        } else {
            assert_eq!(info["subagents"], push["subagents"]);
            let entry = &info["subagents"][0];
            assert_eq!(entry["state"], state);
            assert_eq!(entry["startedAtMs"], 1000);
            assert_eq!(entry["updatedAtMs"], if at == 3 { 3000 } else { 1000 });
        }
    }
    ctl.ok("shutdown", json!({"killTerminals":true}));
    assert!(daemon.child.exited().success());
}

#[test]
fn osc_7501_live_query_and_ordered_prompt_projection() {
    let root = sandbox();
    let mut daemon = Daemon::start(root.path(), "osc", true);
    let mut ctl = daemon.control("osc");
    let (mut stream, _) = daemon.connect("stream", "osc");
    let reply =
        b"\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\";
    let received = root.path().join("query-reply");
    let command = format!(
        "stty raw -echo; printf '\\033]7501;?\\007'; dd bs=1 count={} of='{}' 2>/dev/null; \
        printf '\\033]7501;app=claude-code:state=working\\007\\033]133;A\\007\\033]7501;state=blocked:kind=auth\\007'; sleep 30",
        reply.len(),
        received.display()
    );
    ctl.ok(
        "create",
        json!({"id":"osc","command":command,"cols":80,"rows":24}),
    );
    let status = loop {
        let status = stream.event("programStatus", "osc")["programStatus"].clone();
        if status["state"] == "blocked" {
            break status;
        }
    };
    assert_eq!(status["state"], "blocked");
    assert_eq!(status["kind"], "auth");
    assert_eq!(status["seq"], 2);
    assert_eq!(fs::read(received).unwrap(), reply);
    ctl.ok("shutdown", json!({"killTerminals":true}));
    assert!(daemon.child.exited().success());
}

#[test]
fn endpoint_refuses_a_live_owner_and_replaces_a_proven_dead_owner() {
    let root = sandbox();
    let mut first = Daemon::start(root.path(), "endpoint", true);
    let ready_token = first.token();
    let result = Command::new(BIN)
        .args(["daemon", "--runtime-dir"])
        .arg(&first.runtime)
        .args(["--daemon-version", "endpoint"])
        .env("HOME", &first.home)
        .env("TMPDIR", "/tmp")
        .output()
        .unwrap();
    assert_eq!(result.status.code(), Some(20));
    assert_eq!(
        result.stdout,
        b"MOSHI_DAEMON_UNAVAILABLE {\"reason\":\"occupied\"}\n"
    );
    assert!(first.token() == ready_token);
    assert_eq!(
        first.control("old").ok("ping", Value::Null)["pid"],
        first.ready["pid"]
    );
    first.child.0.kill().unwrap();
    first.child.exited();
    let mut second = Daemon::start(root.path(), "endpoint", true);
    assert_ne!(second.ready["pid"], first.ready["pid"]);
    assert_ne!(second.ready["launchNonce"], first.ready["launchNonce"]);
    assert!(second.token() != ready_token);
    second.control("new").ok("shutdown", Value::Null);
    assert!(second.child.exited().success());
}

fn register_mcp(upstream: &mut Rpc, label: &str, tools: Value) -> Value {
    upstream.send(
        json!({"type":"mcp.register", "macLabel":label, "profile":"dev", "toolsCache":tools}),
    );
    let reply = upstream.read();
    assert_eq!(reply["type"], "mcp.registered");
    assert_eq!(reply["active"], true);
    reply
}

fn subscribe_mcp(path: &Path, label: &str) -> Rpc {
    let socket = UnixStream::connect(path).unwrap();
    socket.set_read_timeout(Some(TIMEOUT)).unwrap();
    let mut proxy = Rpc {
        socket: BufReader::new(socket),
        seq: 0,
    };
    proxy.send(json!({"v":1, "kind":"subscribe", "profile":"dev"}));
    let ready = proxy.read();
    assert_eq!(ready["kind"], "ready");
    assert_eq!(ready["profile"], "dev");
    assert_eq!(ready["macLabel"], label);
    proxy
}

fn read_json(path: &Path) -> Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

#[test]
fn relay_only_negotiates_mcp_alongside_old_roles_and_retires_with_mac_connected() {
    let root = sandbox();
    let mut daemon = Daemon::start_with(root.path(), "mcp", true, |command| {
        command.args(["--relay-only", "--adoption-timeout-ms", "200"]);
    });
    let (mut mac, mcp) = daemon.connect("mcp", "shared-id");
    assert_eq!(mcp["ok"], true);
    assert_eq!(mcp["capabilities"], json!(["mcp.reverse.v1"]));
    assert!(
        mcp["daemon"]["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!("mcp.reverse.v1"))
    );
    let registered = register_mcp(&mut mac, "Mac", json!([]));
    std::thread::sleep(Duration::from_millis(600));
    assert!(daemon.child.0.try_wait().unwrap().is_none());
    assert_eq!(
        daemon.hello("mcp", "bad", 1, "bad token").1["error"],
        "Invalid token"
    );
    assert_eq!(
        daemon.connect("stream", "shared-id").1["error"],
        "Stream before control"
    );

    let mut control = daemon.control("shared-id");
    let (_stream, stream) = daemon.connect("stream", "shared-id");
    assert_eq!(stream["ok"], true);
    assert_eq!(stream["capabilities"], json!([]));
    for method in [
        "create",
        "write",
        "resize",
        "kill",
        "attach",
        "restoreOrphans",
        "guardedWrite",
    ] {
        let error = control.request(method, Value::Null);
        assert_eq!(error["code"], "ERELAYONLY", "{error}");
        assert_eq!(error["error"], "Relay-only daemon does not host terminals");
    }
    assert_eq!(control.ok("list", Value::Null), json!([]));
    assert_eq!(control.ok("ping", Value::Null)["acceptingTerminals"], false);
    assert!(!daemon.runtime.join("history").exists());
    assert!(!daemon.runtime.join("moshi-pane.shim").exists());
    assert!(!daemon.home.join(".moshi/daemons").exists());

    let socket = Path::new(registered["proxySocketPath"].as_str().unwrap());
    let descriptor = Path::new(registered["descriptorPath"].as_str().unwrap());
    let mut proxy = subscribe_mcp(socket, "Mac");
    proxy.send(json!({"v":1, "kind":"rpc", "id":"write", "payload":{}}));
    assert_eq!(mac.read()["type"], "mcp.request");
    assert_eq!(control.ok("retire", Value::Null)["retiring"], true);
    assert_eq!(proxy.read()["code"], "upstream_offline");
    assert!(daemon.child.exited().success());
    assert!(!socket.exists());
    assert!(!descriptor.exists());
}

#[test]
fn reverse_mcp_routes_to_newest_and_pins_cancellation_and_failures_to_original_mac() {
    let root = sandbox();
    let long_root = root.path().join("长".repeat(42));
    let mut daemon = Daemon::start(&long_root, "mcp", false);
    let (mut old, _) = daemon.connect("mcp", "same-client-id");
    let first_tools = json!([{"name":"old"}]);
    let registered = register_mcp(&mut old, "First Mac", first_tools.clone());
    let socket = Path::new(registered["proxySocketPath"].as_str().unwrap());
    let descriptor = Path::new(registered["descriptorPath"].as_str().unwrap());
    assert!(socket.as_os_str().len() <= if cfg!(target_os = "macos") { 103 } else { 107 });
    assert!(!socket.starts_with(&daemon.runtime));
    assert_eq!(private_mode(socket.parent().unwrap()), 0o700);
    assert_eq!(private_mode(socket), 0o600);
    assert_eq!(private_mode(descriptor.parent().unwrap()), 0o700);
    assert_eq!(private_mode(descriptor), 0o600);
    let original = read_json(descriptor);
    assert_eq!(original["engine"], "rust");
    assert_eq!(original["version"], 1);
    assert_eq!(original["pid"], daemon.ready["pid"]);
    assert_eq!(original["launchNonce"], daemon.ready["launchNonce"]);
    assert_eq!(original["socketPath"], registered["proxySocketPath"]);

    let mut proxy = subscribe_mcp(socket, "First Mac");
    proxy.send(json!({"v":1, "kind":"rpc", "id":"cancel-me", "payload":null}));
    let first = old.read();
    assert_eq!(first["type"], "mcp.request");
    assert_eq!(first["payload"], Value::Null);

    let (mut latest, _) = daemon.connect("mcp", "same-client-id");
    let second_tools = json!([{"name":"new"}]);
    let replacement = register_mcp(&mut latest, "Second Mac", second_tools.clone());
    assert_eq!(
        replacement["proxySocketPath"],
        registered["proxySocketPath"]
    );
    assert_eq!(replacement["descriptorPath"], registered["descriptorPath"]);
    assert_eq!(
        proxy.read(),
        json!({"v":1, "kind":"tools_changed", "tools":second_tools})
    );
    let newest = read_json(descriptor);
    assert_eq!(newest["macLabel"], "Second Mac");
    assert!(newest["registeredAtMs"].as_u64() >= original["registeredAtMs"].as_u64());

    proxy.send(json!({"v":1, "kind":"cancel", "id":"cancel-me"}));
    assert_eq!(
        old.read(),
        json!({"type":"mcp.cancel", "requestId":first["requestId"]})
    );
    proxy.send(json!({"v":1, "kind":"rpc", "id":"write", "payload":{"do":"mutation"}}));
    let second = latest.read();
    assert_eq!(second["payload"], json!({"do":"mutation"}));
    old.send(
        json!({"type":"mcp.response", "requestId":second["requestId"], "payload":"wrong Mac"}),
    );
    drop(latest);
    assert_eq!(
        proxy.read(),
        json!({
            "v":1, "kind":"rpc_error", "id":"write", "code":"upstream_offline",
            "message":"The local ELO connection was lost. Try again. Write operations are not retried automatically."
        })
    );
    assert_eq!(proxy.read()["tools"], first_tools);
    assert_eq!(read_json(descriptor)["macLabel"], "First Mac");

    proxy.send(json!({"v":1, "kind":"rpc", "id":"fresh", "payload":{"next":true}}));
    let next = old.read();
    assert_eq!(next["payload"], json!({"next":true}));
    assert_ne!(next["requestId"], second["requestId"]);
    old.send(json!({"type":"mcp.response", "requestId":next["requestId"], "payload":{"ok":true}}));
    assert_eq!(
        proxy.read(),
        json!({"v":1, "kind":"rpc_result", "id":"fresh", "payload":{"ok":true}})
    );

    let tools = json!([{"name":"updated"}]);
    old.send(json!({"type":"mcp.update_tools", "toolsCache":tools}));
    assert_eq!(proxy.read()["tools"], tools);
    let cache = daemon.runtime.join("mcp-tools-cache.json");
    assert_eq!(private_mode(&cache), 0o600);
    assert_eq!(
        read_json(&cache),
        json!({"profile":"dev", "mode":"remote", "tools":tools})
    );

    proxy.send(json!({"v":1, "kind":"rpc", "id":"shutdown", "payload":{}}));
    assert_eq!(old.read()["type"], "mcp.request");
    old.send(json!({"type":"mcp.unregister"}));
    assert_eq!(proxy.read()["code"], "upstream_offline");
    assert_eq!(proxy.socket.read_line(&mut String::new()).unwrap(), 0);
    assert!(!socket.exists());
    assert!(!descriptor.exists());
    assert!(cache.exists());
    let mut control = daemon.control("control");
    control.ok("shutdown", Value::Null);
    assert!(daemon.child.exited().success());
}

#[test]
fn mcp_proxy_rejects_upstream_frames_and_oversized_frames() {
    let root = sandbox();
    let mut daemon = Daemon::start(root.path(), "mcp-limits", false);
    let (mut mac, _) = daemon.connect("mcp", "mac");
    let registered = register_mcp(&mut mac, "Mac", json!([]));
    let path = Path::new(registered["proxySocketPath"].as_str().unwrap());

    let socket = UnixStream::connect(path).unwrap();
    socket.set_read_timeout(Some(TIMEOUT)).unwrap();
    let mut rogue = Rpc {
        socket: BufReader::new(socket),
        seq: 0,
    };
    rogue.send(json!({"type":"mcp.register", "macLabel":"Unauthorized", "profile":"dev"}));
    assert_eq!(rogue.socket.read_line(&mut String::new()).unwrap(), 0);

    let mut proxy = subscribe_mcp(path, "Mac");
    let oversized = vec![b'x'; 2 * 1024 * 1024 + 2];
    proxy.socket.get_mut().write_all(&oversized).unwrap();
    assert_eq!(proxy.socket.read_line(&mut String::new()).unwrap(), 0);

    let (mut oversized_mac, _) = daemon.connect("mcp", "oversized");
    oversized_mac
        .socket
        .get_mut()
        .write_all(&oversized)
        .unwrap();
    assert_eq!(
        oversized_mac.socket.read_line(&mut String::new()).unwrap(),
        0
    );
    subscribe_mcp(path, "Mac");

    let mut control = daemon.control("control");
    control.ok("shutdown", Value::Null);
    assert!(daemon.child.exited().success());
}

#[test]
fn native_mcp_stdio_recovers_scans_persists_tools_and_stays_alive_offline() {
    let root = sandbox();
    let mut daemon = Daemon::start_with(root.path(), "mcp-stdio", false, |command| {
        command.arg("--relay-only");
    });
    let proxy_dir = daemon.runtime.join("mcp-proxies");
    fs::DirBuilder::new()
        .mode(0o700)
        .create(&proxy_dir)
        .unwrap();
    let stale = proxy_dir.join("stale.json");
    fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&stale)
        .unwrap()
        .write_all(
            json!({
                "version":1, "pid":1, "launchNonce":"stale", "registeredAtMs":u64::MAX,
                "socketPath":root.path().join("missing.sock"), "macLabel":"Stale", "profile":"dev",
                "engine":"node"
            })
            .to_string()
            .as_bytes(),
        )
        .unwrap();
    let cache = root.path().join("agent-cache.json");
    let mut cli = Process(
        Command::new(BIN)
            .args(["mcp-stdio", "--proxy-dir"])
            .arg(&proxy_dir)
            .arg("--cache")
            .arg(&cache)
            .args(["--profile", "dev", "--mode", "remote"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let mut stdin = cli.0.stdin.take().unwrap();
    let stdout = cli.0.stdout.take().unwrap();
    let (output, replies) = std::sync::mpsc::channel();
    let read_stdout = std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            output
                .send(serde_json::from_str::<Value>(&line.unwrap()).unwrap())
                .unwrap();
        }
    });
    let send =
        |stdin: &mut std::process::ChildStdin, value: Value| writeln!(stdin, "{value}").unwrap();
    let read = || replies.recv_timeout(TIMEOUT).unwrap();
    send(
        &mut stdin,
        json!({"jsonrpc":"2.0", "id":1, "method":"initialize",
        "params":{"protocolVersion":"2025-03-26"}}),
    );
    let initialize = read();
    assert_eq!(initialize["result"]["protocolVersion"], "2025-03-26");
    assert_eq!(
        initialize["result"]["capabilities"],
        json!({"tools":{"listChanged":true}})
    );
    send(
        &mut stdin,
        json!({"jsonrpc":"2.0", "method":"notifications/initialized"}),
    );
    send(
        &mut stdin,
        json!({"jsonrpc":"2.0", "id":2, "method":"ping"}),
    );
    assert_eq!(read(), json!({"jsonrpc":"2.0", "id":2, "result":{}}));
    send(
        &mut stdin,
        json!({"jsonrpc":"2.0", "id":3, "method":"tools/list"}),
    );
    assert_eq!(read()["result"], json!({"tools":[]}));
    send(
        &mut stdin,
        json!({"jsonrpc":"2.0", "id":4, "method":"tools/call"}),
    );
    let offline = read();
    assert_eq!(
        offline["result"],
        json!({"isError":true, "content":[{"type":"text",
        "text":"The ELO knowledge base is disconnected. Make sure ELO is open on your Mac and connected to this host, then try again. You can keep your current agent running."}]})
    );

    let (mut mac, _) = daemon.connect("mcp", "stdio-mac");
    let registered = register_mcp(&mut mac, "Live Mac", json!([{"name":"snapshot"}]));
    let notification = json!({"jsonrpc":"2.0", "method":"notifications/tools/list_changed"});
    assert_eq!(read(), notification);
    assert_eq!(private_mode(&cache), 0o600);

    send(
        &mut stdin,
        json!({"jsonrpc":"2.0", "id":"list", "method":"tools/list"}),
    );
    let list = mac.read();
    assert_eq!(list["payload"]["method"], "tools/list");
    let list_result = json!({"jsonrpc":"2.0", "id":"list", "result":{"tools":[{"name":"lookup"}]}});
    mac.send(json!({"type":"mcp.response", "requestId":list["requestId"], "payload":list_result}));
    assert_eq!(read(), list_result);
    assert_eq!(read_json(&cache)["tools"], list_result["result"]["tools"]);

    let call = json!({"jsonrpc":"2.0", "id":"call", "method":"tools/call",
        "params":{"name":"lookup", "arguments":{"query":"needle"}}});
    send(&mut stdin, call.clone());
    let request = mac.read();
    assert_eq!(request["payload"], call);
    let call_result = json!({"jsonrpc":"2.0", "id":"call",
        "result":{"content":[{"type":"text", "text":"found"}]}});
    mac.send(
        json!({"type":"mcp.response", "requestId":request["requestId"], "payload":call_result}),
    );
    assert_eq!(read(), call_result);

    send(&mut stdin, call);
    let cancel = mac.read();
    send(
        &mut stdin,
        json!({"jsonrpc":"2.0", "method":"notifications/cancelled",
        "params":{"requestId":"call"}}),
    );
    assert_eq!(
        mac.read(),
        json!({"type":"mcp.cancel", "requestId":cancel["requestId"]})
    );

    let live_tools = json!([{"name":"refresh"}]);
    mac.send(json!({"type":"mcp.update_tools", "toolsCache":live_tools}));
    assert_eq!(read(), notification);
    mac.send(json!({"type":"mcp.unregister"}));
    let path = Path::new(registered["descriptorPath"].as_str().unwrap());
    wait_for(TIMEOUT, || (!path.exists()).then_some(()));
    // Regardless of whether EOF or the list races first, the cached result survives.
    send(
        &mut stdin,
        json!({"jsonrpc":"2.0", "id":5, "method":"tools/list"}),
    );
    assert_eq!(read()["result"], json!({"tools":live_tools}));
    assert!(cli.0.try_wait().unwrap().is_none());

    register_mcp(&mut mac, "Recovered Mac", json!([{"name":"back"}]));
    assert_eq!(read(), notification);
    drop(stdin);
    assert!(cli.exited().success());
    read_stdout.join().unwrap();

    let mut control = daemon.control("control");
    control.ok("shutdown", Value::Null);
    assert!(daemon.child.exited().success());
}

fn ephemeral_spec(root: &Path, request_id: &str, script: &str) -> Value {
    json!({
        "executable": "/bin/sh", "args": ["-c", script], "cwd": root,
        "cols": 80, "rows": 24, "request_id": request_id
    })
}

fn ephemeral_call(rpc: &mut Rpc, method: &str, payload: Value, events: &mut Vec<Value>) -> Value {
    rpc.seq += 1;
    let id = rpc.seq.to_string();
    rpc.send(json!({"id": id, "type": method, "payload": payload}));
    loop {
        let frame = rpc.read();
        if frame["id"] == id {
            return frame;
        }
        assert_eq!(frame["type"], "event", "{frame}");
        events.push(frame);
    }
}

fn ephemeral_output(event: &Value) -> Vec<u8> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    assert_eq!(event["event"], "ephemeral_data");
    assert_eq!(event["encoding"], "base64");
    STANDARD.decode(event["data"].as_str().unwrap()).unwrap()
}

fn ephemeral_exit(rpc: &mut Rpc, events: Vec<Value>, id: &Value) -> (Vec<u8>, Value) {
    let mut output = Vec::new();
    let deadline = Instant::now() + TIMEOUT;
    let mut events = events.into_iter();
    loop {
        assert!(Instant::now() < deadline, "ephemeral PTY {id} did not exit");
        let event = events.next().unwrap_or_else(|| rpc.read());
        assert_eq!(&event["sessionId"], id, "{event}");
        if event["event"] == "ephemeral_exit" {
            assert!(events.next().is_none(), "output followed the exit event");
            return (output, event);
        }
        output.extend(ephemeral_output(&event));
    }
}

#[test]
fn ephemeral_argv_cwd_bytes_natural_exit_and_no_history() {
    let root = sandbox();
    let version = "ephemeral-argv";
    let mut daemon = Daemon::start(root.path(), version, true);
    let (mut ctl, hello) = daemon.connect("control", "argv-owner");
    assert!(
        hello["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!("ephemeral.pty.v1"))
    );
    let mut spec = ephemeral_spec(root.path(), "argv", "");
    // Resolve an executable in a PATH entry relative to the requested cwd.
    std::os::unix::fs::symlink("/bin/sh", root.path().join("literal-shell")).unwrap();
    spec["executable"] = json!("literal-shell");
    spec["env"] = json!({"PATH": ".", "CUSTOM_VALUE": "env with spaces"});
    spec["args"] = json!([
        "-c",
        r#"printf 'arg=<%s> empty=<%s> cwd=<%s> env=<%s>\n' "$1" "$2" "$(pwd -P)" "$CUSTOM_VALUE"; printf '\033\377tail'; exit 23"#,
        "arg-zero",
        r#"$(printf interpolated) ; "quoted" \ backslash"#,
        ""
    ]);
    let created = ctl.ok("ephemeral_create", spec.clone());
    assert_eq!(created["status"], "Spawned");
    assert_eq!(created["active"], true);
    let id = &created["id"];
    let (bytes, exit) = ephemeral_exit(&mut ctl, vec![], id);
    assert!(
        bytes.starts_with(
            format!(
                "arg=<{}> empty=<> cwd=<{}> env=<env with spaces>",
                spec["args"][3].as_str().unwrap(),
                root.path().canonicalize().unwrap().display()
            )
            .as_bytes()
        )
    );
    assert!(bytes.ends_with(b"\x1b\xfftail"), "{bytes:?}");
    assert_eq!(exit["code"], 23);
    assert!(exit["signal"].is_null());
    let retry = ctl.ok("ephemeral_create", spec);
    assert_eq!(retry["id"], *id);
    assert_eq!(retry["pid"], created["pid"]);
    assert_eq!(retry["active"], false);
    assert_eq!(ctl.ok("list", Value::Null), json!([]));
    let history = daemon.runtime.join("history");
    assert_eq!(fs::read_dir(&history).unwrap().count(), 0);
    ctl.ok("shutdown", Value::Null);
    assert!(daemon.child.exited().success());
    let restarted = Daemon::start(root.path(), version, true);
    assert_eq!(
        restarted.control("new-owner").ok("list", Value::Null),
        json!([])
    );
    assert_eq!(fs::read_dir(history).unwrap().count(), 0);
}

#[test]
fn ephemeral_spawn_failure_means_no_exec_and_is_replayed() {
    let root = sandbox();
    let daemon = Daemon::start(root.path(), "ephemeral-failure", false);
    let mut ctl = daemon.control("failure-owner");
    let mut spec = ephemeral_spec(root.path(), "missing", "exit 127");
    spec["executable"] = json!(root.path().join("missing"));
    let failed = ctl.ok("ephemeral_create", spec.clone());
    assert_eq!(failed["status"], "SpawnFailedNotStarted");
    assert_eq!(failed["os_code"], libc::ENOENT);
    spec["executable"] = json!("/bin/sh");
    assert_eq!(ctl.ok("ephemeral_create", spec.clone()), failed);

    spec["request_id"] = json!("plain-executable");
    let plain = root.path().join("plain");
    fs::write(&plain, "printf unexpected > should-not-exist\n").unwrap();
    fs::set_permissions(&plain, fs::Permissions::from_mode(0o700)).unwrap();
    spec["executable"] = json!(plain);
    spec["args"] = json!([]);
    let failed = ctl.ok("ephemeral_create", spec);
    assert_eq!(failed["status"], "SpawnFailedNotStarted");
    assert_eq!(failed["os_code"], libc::ENOEXEC);
    assert!(!root.path().join("should-not-exist").exists());

    let mut spec = ephemeral_spec(root.path(), "invalid-secret", "exit 127");
    spec["askpass_secret"] = json!({"sensitive": "never-echo-this"});
    let rejected = ctl.request("ephemeral_create", spec);
    assert_eq!(rejected["code"], "EINVAL");
    assert!(!rejected.to_string().contains("never-echo-this"));

    let running = ctl.ok(
        "ephemeral_create",
        ephemeral_spec(root.path(), "exec-exit", "exit 127"),
    );
    assert_eq!(running["status"], "Spawned");
    assert_eq!(
        ephemeral_exit(&mut ctl, vec![], &running["id"]).1["code"],
        127
    );
}

#[test]
fn ephemeral_askpass_is_private_one_shot_and_filters_legacy_env() {
    let root = sandbox();
    let daemon = Daemon::start_with(root.path(), "ephemeral-askpass", false, |command| {
        command.env("MOSHI_HUB_ASKPASS_SECRET", "legacy-inherited");
    });
    let mut ctl = daemon.control("askpass-owner");
    let mut spec = ephemeral_spec(
        root.path(),
        "use-askpass",
        r#"
        [ "${MOSHI_HUB_ASKPASS_SECRET+x}" != x ] || exit 40
        [ "${moshi_hub_askpass_secret+x}" != x ] || exit 41
        printf '%s\n' "$MOSHI_EPHEMERAL_ASKPASS_SOCK"
        IFS= read -r go || exit 42
        for _ in 1 2 3 4; do
            result=$("$SSH_ASKPASS" "SSH test prompt") || exit 43
            [ "$result" = 'one use secret ☃' ] || exit 44
        done
        if "$2" ephemeral-askpass; then exit 45; fi
        printf 'askpass-ok'
    "#,
    );
    spec["args"]
        .as_array_mut()
        .unwrap()
        .extend([json!("fixture"), json!("unused"), json!(BIN)]);
    spec["env"] = json!({
        "moshi_hub_askpass_secret": "legacy-override",
        "MOSHI_EPHEMERAL_ASKPASS_SOCK": "/tmp/forged"
    });
    spec["askpass_secret"] = json!("one use secret ☃");
    let created = ctl.ok("ephemeral_create", spec);
    let mut ready = Vec::new();
    while !ready.ends_with(b"\n") {
        ready.extend(ephemeral_output(&ctl.read()));
    }
    let socket = Path::new(std::str::from_utf8(&ready).unwrap().trim());
    assert_eq!(private_mode(socket), 0o600);
    assert_eq!(private_mode(socket.parent().unwrap()), 0o700);
    let mut events = Vec::new();
    assert_eq!(
        ephemeral_call(
            &mut ctl,
            "ephemeral_write",
            json!({"id": created["id"], "data": "go\n"}),
            &mut events
        )["payload"]["accepted"],
        3
    );
    let (output, exit) = ephemeral_exit(&mut ctl, events, &created["id"]);
    assert_eq!(exit["code"], 0, "{exit} {output:?}");
    assert!(output.ends_with(b"askpass-ok"));
    assert!(!String::from_utf8_lossy(&output).contains("one use secret"));
    assert!(!socket.exists());
}

#[test]
fn ephemeral_pause_backpressures_child_and_keeps_binary_input_and_resize() {
    let root = sandbox();
    let daemon = Daemon::start(root.path(), "ephemeral-flow", false);
    let mut ctl = daemon.control("flow-owner");
    let spec = ephemeral_spec(
        root.path(),
        "flow",
        r#"
        stty raw -echo
        printf 'ready\n'
        od -An -v -N 3 -tx1
        stty size
        head -c 2097152 /dev/zero | tr '\000' x
        printf ':tail'
        touch completed
    "#,
    );
    let created = ctl.ok("ephemeral_create", spec);
    let id = &created["id"];
    let mut ready = Vec::new();
    while !ready.ends_with(b"\n") {
        ready.extend(ephemeral_output(&ctl.read()));
    }
    assert_eq!(ready, b"ready\n");
    assert_eq!(ctl.ok("ephemeral_pause", json!({"id": id}))["paused"], true);
    assert_eq!(
        ctl.ok(
            "ephemeral_resize",
            json!({"id": id, "cols": 101, "rows": 37})
        )["resized"],
        true
    );
    let too_large = ctl.request(
        "ephemeral_write",
        json!({"id": id, "data": "x".repeat(256 * 1024 + 1)}),
    );
    assert_eq!(too_large["code"], "EMSGSIZE");
    assert_eq!(
        ctl.ok(
            "ephemeral_write",
            json!({"id": id, "data": "AP+D", "encoding": "base64"})
        )["accepted"],
        3
    );
    std::thread::sleep(Duration::from_millis(120));
    assert!(
        !root.path().join("completed").exists(),
        "child did not backpressure"
    );

    let mut events = Vec::new();
    assert_eq!(
        ephemeral_call(&mut ctl, "ephemeral_resume", json!({"id": id}), &mut events)["payload"]["paused"],
        false
    );
    let (output, exit) = ephemeral_exit(&mut ctl, events, id);
    assert_eq!(exit["code"], 0);
    let header = String::from_utf8_lossy(&output[..output.len().min(256)]);
    let normalized_header: Vec<Vec<&str>> = header
        .lines()
        .map(|line| line.split_whitespace().collect::<Vec<_>>())
        .filter(|tokens| !tokens.is_empty())
        .collect();
    assert!(
        normalized_header
            .iter()
            .any(|tokens| tokens.as_slice() == ["00", "ff", "83"]),
        "unexpected binary echo header: {header:?}"
    );
    assert!(
        normalized_header
            .iter()
            .any(|tokens| tokens.as_slice() == ["37", "101"]),
        "unexpected stty size header: {header:?}"
    );
    assert!(output.ends_with(b":tail"));
    assert_eq!(
        output.iter().filter(|&&byte| byte == b'x').count(),
        2_097_152
    );
}

#[test]
fn ephemeral_owner_half_close_drains_tail_and_replacement_cannot_take_lease() {
    let root = sandbox();
    let daemon = Daemon::start(root.path(), "ephemeral-owner", false);
    let mut ctl = daemon.control("half-close-owner");
    let spec = ephemeral_spec(
        root.path(),
        "half-close",
        r#"
        trap 'printf hup-tail; exit 29' HUP
        # Report readiness from the child. A HUP between printf and fork
        # would otherwise miss sleep and delay the trap past the kill grace.
        while :; do /bin/sh -c 'printf ready; exec sleep 30'; done
    "#,
    );
    let created = ctl.ok("ephemeral_create", spec.clone());
    let id = &created["id"];
    let mut ready = Vec::new();
    while !ready.ends_with(b"ready") {
        ready.extend(ephemeral_output(&ctl.read()));
    }
    let mut outsider = daemon.control("other-owner");
    assert_eq!(
        outsider.request("ephemeral_kill", json!({"id": id}))["code"],
        "ENOTERMINAL"
    );
    ctl.ok("ephemeral_pause", json!({"id": id}));
    ctl.socket.get_ref().shutdown(Shutdown::Write).unwrap();
    let (output, exit) = ephemeral_exit(&mut ctl, vec![], id);
    assert!(output.ends_with(b"hup-tail"), "{output:?}");
    assert_eq!(exit["code"], 29);
    assert!(exit["signal"].is_null());
    assert_eq!(ctl.socket.read(&mut [0]).unwrap(), 0);

    let mut reconnected = daemon.control("half-close-owner");
    let retry = reconnected.ok("ephemeral_create", spec);
    assert_eq!(retry["id"], *id);
    assert_eq!(retry["pid"], created["pid"]);
    assert_eq!(retry["active"], false);
    assert_eq!(
        reconnected.request("ephemeral_write", json!({"id": id, "data": "no"}))["code"],
        "ENOTERMINAL"
    );
}

#[test]
fn ephemeral_reconciles_a_lost_reply_and_escalates_owner_kill() {
    let root = sandbox();
    let daemon = Daemon::start(root.path(), "ephemeral-reconcile", false);
    let mut ctl = daemon.control("lost-reply-owner");
    let spec = ephemeral_spec(
        root.path(),
        "lost-reply",
        r#"
        trap '' HUP
        echo $$ > started
        exec sleep 60
    "#,
    );
    ctl.send(
        json!({"type": "ephemeral_create", "id": "discarded-transport-reply", "payload": spec}),
    );
    let pid: i32 = wait_for(TIMEOUT, || {
        fs::read_to_string(root.path().join("started"))
            .ok()?
            .trim()
            .parse()
            .ok()
    });

    // Replacing the owner connection revokes the original lease, even though
    // the reconnect uses the same logical client id.
    let mut replacement = daemon.control("lost-reply-owner");
    let retry = replacement.ok("ephemeral_create", spec);
    assert_eq!(retry["status"], "Spawned");
    assert_eq!(retry["pid"], pid);
    assert_eq!(retry["active"], false);
    assert_eq!(ctl.read()["id"], "discarded-transport-reply");
    let (_, exit) = ephemeral_exit(&mut ctl, vec![], &retry["id"]);
    assert!(exit["code"].is_null());
    assert_eq!(exit["signal"], libc::SIGKILL);
    // SAFETY: this signal-zero lookup has no side effects on the process.
    assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
    assert_eq!(
        std::io::Error::last_os_error().raw_os_error(),
        Some(libc::ESRCH)
    );

    let created = replacement.ok(
        "ephemeral_create",
        ephemeral_spec(root.path(), "kill-rpc", "exec sleep 60"),
    );
    let mut events = Vec::new();
    let killed = ephemeral_call(
        &mut replacement,
        "ephemeral_kill",
        json!({"id": created["id"]}),
        &mut events,
    );
    assert_eq!(killed["payload"]["killed"], true);
    let (_, exit) = ephemeral_exit(&mut replacement, events, &created["id"]);
    assert!(exit["code"].is_null());
    assert_eq!(exit["signal"], libc::SIGHUP);
}

#[test]
fn blocked_consumer_receives_every_legacy_paste_chunk_and_both_markers() {
    const CHUNK: usize = 16 * 1024;
    let root = sandbox();
    let daemon = Daemon::start(root.path(), "input-credit", false);
    let mut ctl = daemon.control("paste");
    for mib in [2, 4, 8, 16] {
        let id = format!("paste-{mib}");
        let command = format!(
            "stty raw -echo; printf READY; while [ ! -f {id}.go ]; do sleep 0.01; done; exec cat > {id}.bytes"
        );
        ctl.ok(
            "create",
            json!({"id":id,"cols":80,"rows":12,"command":command,"cwd":daemon.home}),
        );
        wait_for(TIMEOUT, || {
            ctl.ok("screenText", json!({"id":id}))["text"]
                .as_str()?
                .contains("READY")
                .then_some(())
        });
        let mut expected = String::from("\x1b[200~");
        ctl.send(json!({"type":"write","id":"notify_open","payload":{"id":id,"data":expected}}));
        let count = mib * 1024 * 1024 / CHUNK;
        for index in 0..count {
            let data = format!("{index:08}").repeat(CHUNK / 8);
            if index == count - 1 {
                // The slave has consumed nothing. A control request behind the
                // notifications proves that the daemon accepted every byte.
                let ack = ctl.ok("write", json!({"id":id,"data":""}));
                assert_eq!(ack["acceptedThrough"], expected.len());
                assert!(ack["writtenThrough"].as_u64().unwrap() < expected.len() as u64);
                assert_eq!(ack["flushed"], false);
                fs::write(daemon.home.join(format!("{id}.go")), []).unwrap();
            }
            ctl.send(json!({"type":"write","id":format!("notify_{index}"),"payload":{"id":id,"data":data}}));
            expected.push_str(&data);
        }
        let end = "\x1b[201~";
        expected.push_str(end);
        // Only this RPC waits for the physical PTY drain. Its server-side
        // deadline is 25s, longer than the normal 6s RPC read timeout.
        ctl.socket
            .get_ref()
            .set_read_timeout(Some(Duration::from_secs(30)))
            .unwrap();
        let ack = ctl.ok("write", json!({"id":id,"data":end,"waitForWrite":true}));
        ctl.socket
            .get_ref()
            .set_read_timeout(Some(TIMEOUT))
            .unwrap();
        assert_eq!(ack["accepted"], true);
        assert_eq!(ack["flushed"], true);
        assert_eq!(ack["acceptedThrough"], expected.len());
        assert_eq!(ack["writtenThrough"], expected.len());
        assert_eq!(ack["availableBytes"], 16 * 1024 * 1024);
        let path = daemon.home.join(format!("{id}.bytes"));
        wait_for(TIMEOUT, || {
            (fs::metadata(&path).ok()?.len() == expected.len() as u64).then_some(())
        });
        assert!(
            fs::read(&path).unwrap() == expected.as_bytes(),
            "payload changed at {mib} MiB"
        );
        ctl.ok("kill", json!({"id":id}));
    }
    ctl.ok("shutdown", json!({"killTerminals":true}));
}

#[test]
fn stalled_physical_write_does_not_block_other_terminals_on_the_control_connection() {
    let root = sandbox();
    let daemon = Daemon::start(root.path(), "input-wait", false);
    let mut ctl = daemon.control("paste");
    ctl.ok(
        "create",
        json!({"id":"blocked","cols":80,"rows":12,
        "command":"stty raw -echo; printf READY; exec sleep 30"}),
    );
    ctl.ok(
        "create",
        json!({"id":"live","cols":80,"rows":12,"command":"exec cat"}),
    );
    wait_for(TIMEOUT, || {
        ctl.ok("screenText", json!({"id":"blocked"}))["text"]
            .as_str()?
            .contains("READY")
            .then_some(())
    });
    ctl.send(json!({"type":"write","id":"pending","payload":{"id":"blocked","data":"x".repeat(512 * 1024),"waitForWrite":true}}));
    for index in 1..32 {
        ctl.send(json!({"type":"write","id":format!("pending-{index}"),
            "payload":{"id":"blocked","data":"x","waitForWrite":true}}));
    }
    let overflow = ctl.request(
        "write",
        json!({"id":"blocked","data":"unsafe","waitForWrite":true}),
    );
    assert_eq!(overflow["code"], "EBUSY");
    let watermark = ctl.ok("write", json!({"id":"blocked","data":""}));
    assert_eq!(watermark["acceptedThrough"], 512 * 1024 + 31);
    assert_eq!(ctl.ok("ping", Value::Null)["terminals"], 2);
    let live = ctl.ok(
        "write",
        json!({"id":"live","data":"responsive\n","waitForWrite":true}),
    );
    assert_eq!(live["flushed"], true);
    wait_for(TIMEOUT, || {
        ctl.ok("screenText", json!({"id":"live"}))["text"]
            .as_str()?
            .contains("responsive")
            .then_some(())
    });
    ctl.send(json!({"type":"kill","id":"stop","payload":{"id":"blocked"}}));
    let replies = (0..33).map(|_| ctl.read()).collect::<Vec<_>>();
    let receipts = replies
        .iter()
        .filter(|r| r["id"] != "stop")
        .collect::<Vec<_>>();
    assert_eq!(receipts.len(), 32);
    for (i, reply) in receipts.iter().enumerate().skip(1) {
        assert_eq!(reply["id"], format!("pending-{i}"));
    }
    let receipt = &receipts[0]["payload"];
    assert_eq!(receipt["accepted"], true);
    assert_eq!(receipt["flushed"], false);
    assert_eq!(receipt["writtenThrough"], 0);
    ctl.ok("shutdown", json!({"killTerminals":true}));
}

#[test]
fn ready_and_cached_viewport_do_not_wait_for_history_replay() {
    let root = sandbox();
    let mut first = Daemon::start(root.path(), "seed", false);
    let mut seed = first.control("seed");
    let id = "preview";
    seed.ok(
        "create",
        json!({
            "id":id,"cols":80,"rows":3,
            "command":"printf 'OLD_HEAD\\n2\\n3\\n4\\nLATEST_TAIL'; exec /bin/sleep 30"
        }),
    );
    wait_for(TIMEOUT, || {
        seed.ok("snapshot", json!({"id":id}))["snapshotAnsi"]
            .as_str()?
            .contains("LATEST_TAIL")
            .then_some(())
    });
    seed.ok("shutdown", Value::Null);
    assert!(first.child.exited().success());
    let history = first.runtime.join("history");
    let dir = history.join(id);
    assert!(dir.join("viewport.json").is_file());
    // Occupy both restore workers in a blocking open. Real metadata and a
    // disk-backed preview for the third session must already be queryable.
    let mut gates = Vec::new();
    for index in 0..2 {
        let gate = history.join(format!("gate-{index}"));
        fs::DirBuilder::new().mode(0o700).create(&gate).unwrap();
        let mut meta: Value =
            serde_json::from_slice(&fs::read(dir.join("meta.json")).unwrap()).unwrap();
        meta["startedAt"] = json!(format!("000{index}"));
        meta["terminalIdentity"] = Value::Null;
        meta["command"] = json!("exec /bin/sleep 30");
        let path = gate.join("meta.json");
        fs::write(&path, serde_json::to_vec(&meta).unwrap()).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        let fifo = gate.join("checkpoint.json");
        let name = std::ffi::CString::new(fifo.as_os_str().as_encoded_bytes()).unwrap();
        // SAFETY: the path is a live, nul-terminated string in our private directory.
        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
        gates.push(fifo);
    }
    let conversation = "c5e6276a-6d40-421d-aca4-601d5d25b89b";
    let record = first.home.join(".moshi/state/moshi-preview.resume.json");
    fs::create_dir_all(record.parent().unwrap()).unwrap();
    fs::write(&record, json!({"version":2,"agent":"codex","pid":123,"running":true,
        "session":{"id":conversation},"launch":{"agent":"codex","args":[],"env":{"PRIVATE":"secret"}}}).to_string()).unwrap();
    fs::set_permissions(&record, fs::Permissions::from_mode(0o600)).unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let path = root.path().to_owned();
    std::thread::spawn(move || {
        let _ = tx.send(Daemon::start(&path, "cold", true));
    });
    let mut daemon = rx
        .recv_timeout(TIMEOUT)
        .expect("READY blocked behind replay");
    let mut control = daemon.control("inspect");
    assert_eq!(control.ok("ping", Value::Null)["restoring"], 3);
    let list = control.ok("list", Value::Null);
    assert_eq!(list.as_array().unwrap().len(), 3);
    let info = control.ok("info", json!({"id":id}));
    assert_eq!(info["restoring"], true);
    assert_eq!(info["daemon"]["generation"], 1);
    let preview = list
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["id"] == id)
        .unwrap();
    assert_eq!(preview["daemon"], info["daemon"]);
    assert_eq!(
        preview["daemon"]["resume"],
        json!({
            "state":"pending", "sessionId":conversation, "agent":"codex"
        })
    );
    assert!(!preview.to_string().contains("secret"));
    assert!(preview["daemon"].get("agentSession").is_none());

    // Recovery is still gated. Both the unacknowledged paste and a process
    // query must leave this control connection responsive to other requests.
    let mut paste = daemon.control("paste");
    paste.send(json!({"id":"notify_start","type":"write","payload":{"id":id,"data":"prefix"}}));
    paste.send(json!({"id":"notify_suffix","type":"write","payload":{"id":id,"data":"suffix\r"}}));
    let start = Instant::now();
    assert_eq!(
        paste.request("processInfo", json!({"id":id}))["code"],
        "EBUSY"
    );
    assert_eq!(paste.ok("ping", Value::Null)["restoring"], 3);
    assert!(start.elapsed() < Duration::from_secs(2));
    // The original 5s wait expires. A rejected notification has no reply:
    // the daemon must close the connection and discard the entire suffix.
    let mut byte = [0];
    assert_eq!(paste.socket.read(&mut byte).unwrap(), 0);
    let view = control.ok("snapshot", json!({"id":id,"scrollbackRows":0}));
    assert_eq!(view["restoring"], true);
    let ansi = view["snapshotAnsi"].as_str().unwrap();
    assert!(ansi.contains("LATEST_TAIL") && !ansi.contains("OLD_HEAD"));
    assert_eq!(
        control.request("create", json!({"id":id,"cols":80,"rows":3}))["code"],
        "EEXIST"
    );
    control
        .send(json!({"id":"notify_resize","type":"resize","payload":{"id":id,"cols":81,"rows":3}}));
    control.send(json!({"id":"restore-attach","type":"attach","payload":{"id":id}}));
    assert_eq!(control.ok("ping", Value::Null)["restoring"], 3);
    for fifo in gates {
        let gate = wait_for(TIMEOUT, || {
            fs::OpenOptions::new()
                .write(true)
                .custom_flags(libc::O_NONBLOCK)
                .open(&fifo)
                .ok()
        });
        fs::remove_file(&fifo).unwrap();
        drop(gate);
    }
    let reply = control.read();
    assert_eq!(reply["id"], "restore-attach");
    let attached = &reply["payload"];
    assert_eq!(attached["info"]["cols"], 81);
    assert_eq!(attached["info"]["daemon"]["generation"], 1);
    assert_eq!(
        control.ok("write", json!({"id":id,"data":""}))["acceptedThrough"],
        0
    );
    assert!(attached["info"]["pid"].as_u64().unwrap() > 1);
    assert!(
        attached["snapshot"]["snapshotAnsi"]
            .as_str()
            .unwrap()
            .contains("OLD_HEAD")
    );
    control.ok("shutdown", json!({"killTerminals":true}));
    assert!(daemon.child.exited().success());
}

#[test]
fn output_larger_than_the_old_pending_limit_stays_incremental_before_timer() {
    use moshi_daemon::history::{
        self,
        log::{Record, decode_log},
    };
    let root = sandbox();
    let mut daemon = Daemon::start_with(root.path(), "bytes", false, |cmd| {
        cmd.args(["--history-flush-ms", "60000"]);
    });
    let mut ctl = daemon.control("producer");
    // Wait for the initial checkpoint before starting the burst. Three MiB
    // fits the OCKL format but exceeds the old pending-journal cutoff.
    ctl.ok("create", json!({
        "id":"output","cols":80,"rows":8,
        "command":"read start; /bin/dd if=/dev/zero bs=65536 count=48 2>/dev/null; printf 'OUTPUT_FINISHED'; exec /bin/sleep 30"
    }));
    let dir = daemon.runtime.join("history/output");
    let generation = history::read_checkpoint(&dir).unwrap().unwrap().generation;
    ctl.ok("write", json!({"id":"output","data":"go\r"}));
    wait_for(Duration::from_secs(15), || {
        let len = fs::metadata(dir.join("output.log")).ok()?.len();
        (len > 2 * 1024 * 1024).then_some(())
    });
    wait_for(TIMEOUT, || {
        ctl.ok("snapshot", json!({"id":"output","scrollbackRows":0}))["snapshotAnsi"]
            .as_str()?
            .contains("OUTPUT_FINISHED")
            .then_some(())
    });
    ctl.ok("shutdown", Value::Null);
    assert!(daemon.child.exited().success());
    assert_eq!(
        history::read_checkpoint(&dir).unwrap().unwrap().generation,
        generation
    );
    let log = decode_log(&fs::read(dir.join("output.log")).unwrap()).unwrap();
    assert!(!log.truncated_tail);
    assert!(log.batches.len() > 1);
    let output = log
        .batches
        .iter()
        .flat_map(|batch| &batch.records)
        .filter_map(|record| match record {
            Record::Output(text) => Some(text.as_str()),
            _ => None,
        })
        .collect::<String>();
    assert_eq!(output.bytes().filter(|&b| b == 0).count(), 3 * 1024 * 1024);
    assert_eq!(output.matches("OUTPUT_FINISHED").count(), 1);
}

#[test]
fn kill_shutdown_waits_for_restore_cleanup_even_past_the_drain_deadline() {
    let root = sandbox();
    let mut first = Daemon::start(root.path(), "before", false);
    let mut seed = first.control("seed");
    let ids = ["old-a", "old-b", "old-c"];
    for id in ids {
        seed.ok(
            "create",
            json!({"id":id,"cols":80,"rows":3,"command":"exec sleep 30"}),
        );
    }
    seed.ok("shutdown", Value::Null);
    assert!(first.child.exited().success());
    let history = first.runtime.join("history");
    let state = first.home.join(".moshi/state");
    fs::create_dir_all(&state).unwrap();
    for id in ids {
        let path = history.join(id).join("checkpoint.json");
        fs::remove_file(&path).unwrap();
        let name = std::ffi::CString::new(path.as_os_str().as_encoded_bytes()).unwrap();
        // SAFETY: path is a live C string in our private temp directory.
        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
        fs::write(state.join(format!("moshi-{id}.resume.json")), b"{}").unwrap();
    }
    let mut cold = Daemon::start(root.path(), "cancel", true);
    let mut ctl = cold.control("cancel");
    assert_eq!(ctl.ok("ping", Value::Null)["restoring"], 3);
    // Two workers are blocked in open(), and the third claim is queued.
    std::thread::sleep(Duration::from_millis(100));
    ctl.ok("shutdown", json!({"killTerminals":true}));
    std::thread::sleep(Duration::from_millis(5250));
    assert!(cold.child.0.try_wait().unwrap().is_none());
    for id in ids {
        // Opening the writing end unblocks a worker. The queued claim
        // cancels before replay and therefore never needs a writer.
        let _ = fs::OpenOptions::new()
            .write(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(history.join(id).join("checkpoint.json"));
    }
    assert!(cold.child.exited().success());
    for id in ids {
        assert!(!history.join(id).exists());
        assert!(!state.join(format!("moshi-{id}.resume.json")).exists());
    }
    let mut next = Daemon::start(root.path(), "after", true);
    let mut ctl = next.control("reuse");
    assert_eq!(ctl.ok("list", Value::Null), json!([]));
    for id in ids {
        ctl.ok(
            "create",
            json!({"id":id,"cols":80,"rows":3,"command":"exec sleep 30"}),
        );
    }
    ctl.ok("shutdown", json!({"killTerminals":true}));
    assert!(next.child.exited().success());
}

#[test]
fn final_viewport_and_closed_precede_reuse_and_old_paste_cannot_cross_generations() {
    let root = sandbox();
    let mut daemon = Daemon::start(root.path(), "reuse", false);
    let mut owner = daemon.control("owner");
    let (mut stream, _) = daemon.connect("stream", "owner");
    let mut paste = daemon.control("paste");
    let (mut legacy, _) = daemon.connect("stream", "paste");
    let create = json!({"id":"reuse","cols":80,"rows":6,
        "command":"printf 'ready'; read answer; printf 'final-output'; exit 17"});
    let old = owner.ok("create", create.clone());
    stream.event("created", "reuse");
    wait_for(TIMEOUT, || {
        owner.ok("screenText", json!({"id":"reuse"}))["text"]
            .as_str()?
            .contains("ready")
            .then_some(())
    });
    let view = owner.ok(
        "attach",
        json!({"id":"reuse","attachmentId":"v","finalViewport":true,"screenText":true}),
    );
    assert!(view["screenText"].as_str().unwrap().contains("ready"));
    assert!(
        view["snapshot"]["snapshotAnsi"]
            .as_str()
            .unwrap()
            .contains("ready")
    );
    paste.ok("attach", json!({"id":"reuse"}));
    paste.send(
        json!({"type":"write","id":"notify_prefix","payload":{"id":"reuse","data":"input\r"}}),
    );
    let exit = stream.event("exit", "reuse");
    assert_eq!(exit["exitCode"], 17);
    assert!(
        exit["finalViewport"]["snapshotAnsi"]
            .as_str()
            .unwrap()
            .contains("final-output")
    );
    stream.event("closed", "reuse");
    let new = owner.ok("create", create);
    assert_ne!(new["daemon"]["lineageId"], old["daemon"]["lineageId"]);
    assert_eq!(stream.event("created", "reuse")["info"]["pid"], new["pid"]);
    assert!(legacy.event("exit", "reuse").get("finalViewport").is_none());
    paste.send(
        json!({"type":"write","id":"notify_tail","payload":{"id":"reuse","data":"unsafe\r"}}),
    );
    assert_eq!(paste.socket.read(&mut [0]).unwrap(), 0);
    assert_eq!(
        owner.ok("write", json!({"id":"reuse","data":""}))["acceptedThrough"],
        0
    );

    // Also verify real ACK-based waitForWrite chunks (`req-*`) bind the first
    // terminal's lineage and refuse to deliver tail chunks into a recreated PTY.
    wait_for(TIMEOUT, || {
        owner.ok("screenText", json!({"id":"reuse"}))["text"]
            .as_str()?
            .contains("ready")
            .then_some(())
    });
    owner.ok("attach", json!({"id":"reuse","attachmentId":"v2"}));
    let mut ack_paste = daemon.control("ack-paste");
    ack_paste.ok("attach", json!({"id":"reuse"}));
    ack_paste.ok(
        "write",
        json!({"id":"reuse","data":"input\r","waitForWrite":true}),
    );
    let second_exit = stream.event("exit", "reuse");
    assert_eq!(second_exit["exitCode"], 17);
    stream.event("closed", "reuse");
    let third = owner.ok(
        "create",
        json!({"id":"reuse","cols":80,"rows":6,
        "command":"printf 'ready'; read answer; printf 'final-output'; exit 17"}),
    );
    assert_ne!(third["daemon"]["lineageId"], new["daemon"]["lineageId"]);
    stream.event("created", "reuse");
    let reply = ack_paste.request(
        "write",
        json!({"id":"reuse","data":"stale-ack-tail\r","waitForWrite":true}),
    );
    assert_eq!(reply["ok"], false, "stale waitForWrite must fail: {reply}");
    assert_eq!(
        owner.ok("write", json!({"id":"reuse","data":""}))["acceptedThrough"],
        0
    );

    owner.ok("shutdown", json!({"killTerminals":true}));
    assert!(daemon.child.exited().success());
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[test]
fn live_handover_preserves_shell_children_and_hooks_across_two_upgrades() {
    let root = sandbox();
    let mut old = Daemon::start(root.path(), "1.0.0+rust", true);
    let mut source = old.control("old");
    let info = source.ok("create",json!({"id":"move","cols":90,"rows":6,"command":r#"
        trap 'echo hangup > hup; exit 71' HUP
        export KEEP=continued
        sleep 120 & job=$!
        echo "$$ $job" > pids
        for i in {1..50}; do echo row-$i; done
        printf '\033]7501;state=working\007\033]7501;id=child:state=working\007'
        while read action; do
          case "$action" in
            hook) printf '{"message":"old-env"}' | "$MOSHI_NODE" "$MOSHI_PANE_TOOL" hook claude Stop "$$";;
            quit) kill "$job"; exit;;
            *) kill -0 "$job" && echo "$KEEP-$action-$$-$job";;
          esac
        done
    "#, "cwd":old.home}));
    let pids = wait_for(TIMEOUT, || {
        fs::read_to_string(old.home.join("pids")).ok().filter(|s| {
            s.strip_suffix('\n')
                .and_then(|line| line.split_once(' '))
                .is_some_and(|(pid, job)| {
                    [pid, job]
                        .into_iter()
                        .all(|n| n.parse::<u32>().is_ok_and(|v| v > 1))
                })
        })
    });
    let pids = pids.trim().replace(' ', "-");
    wait_for(TIMEOUT, || {
        (source.ok("info", json!({"id":"move"}))["programStatus"]["children"][0]["id"] == "child")
            .then_some(())
    });
    source.ok(
        "setOptions",
        json!({"id":"move","set":{"@moshi_bind":"abcdef012345","@moshi_label":"retained"}}),
    );
    source.ok("hookEvent",json!({"id":"move","agent":"claude","event":"SubagentStart","detail":"test","subagent":{"kind":"subagent","id":"worker"}}));
    let original = source.ok("info", json!({"id":"move"}));
    let mut client = source;
    for (index, version) in ["1.1.0+rust", "1.2.0+rust"].into_iter().enumerate() {
        let next = Daemon::start(root.path(), version, true);
        let mut target = next.control("target");
        assert_eq!(target.ok("list", Value::Null), json!([]));
        // Query the live empty daemon while the *other* endpoint owns the mark.
        let unbound = Command::new(BIN)
            .args(["pane", "find-bind", "abcdef012345"])
            .env("MOSHI_DAEMON", next.ready["socketPath"].as_str().unwrap())
            .env(
                "MOSHI_DAEMON_TOKEN_FILE",
                next.ready["tokenPath"].as_str().unwrap(),
            )
            .output()
            .unwrap();
        assert!(unbound.stdout.is_empty());
        let ticket = client.ok("prepareHandover", Value::Null);
        assert_eq!(
            target.ok("handover", ticket.clone())["ids"],
            json!(["move"])
        );
        assert!(old.child.exited().success());
        assert_eq!(target.request("handover", ticket)["ok"], false);
        let after = target.ok("info", json!({"id":"move"}));
        for field in ["pid", "daemon", "createdAtMs", "name", "coldRestored"] {
            assert_eq!(info[field], after[field], "{field}");
        }
        assert_eq!(after["options"]["@moshi_label"], "retained");
        assert_eq!(after["subagents"], original["subagents"]);
        assert_eq!(after["programStatus"], original["programStatus"]);
        let meta: Value =
            serde_json::from_slice(&fs::read(next.runtime.join("history/move/meta.json")).unwrap())
                .unwrap();
        assert_eq!(meta["ownerPid"], next.child.0.id());
        assert_eq!(meta["ownerNonce"], next.ready["launchNonce"]);
        assert!(meta["endedAt"].is_null());
        assert!(!next.runtime.join("history/move/tombstone").exists());
        assert!(!next.home.join("hup").exists());
        let snapshot = target.ok("snapshot", json!({"id":"move","scrollbackRows":200}));
        assert!(snapshot["snapshotAnsi"].as_str().unwrap().contains("row-1"));
        target.ok(
            "write",
            json!({"id":"move","data":format!("test{index}\r")}),
        );
        wait_for(TIMEOUT, || {
            target.ok("capture", json!({"id":"move"}))["text"]
                .as_str()?
                .contains(&format!("continued-test{index}-{pids}"))
                .then_some(())
        });
        let binding = Command::new(BIN)
            .args(["pane", "find-bind", "abcdef012345"])
            .env(
                "MOSHI_DAEMON",
                root.path().join("runtime/moshi-v1-1.0.0+rust.sock"),
            )
            .env(
                "MOSHI_DAEMON_TOKEN_FILE",
                root.path().join("runtime/moshi-v1-1.0.0+rust.token"),
            )
            .output()
            .unwrap();
        assert!(
            binding.stdout.is_empty(),
            "find-bind must not cross registry entries"
        );
        let current = Command::new(BIN)
            .args(["pane", "find-bind", "abcdef012345"])
            .env("MOSHI_DAEMON", next.ready["socketPath"].as_str().unwrap())
            .env(
                "MOSHI_DAEMON_TOKEN_FILE",
                next.ready["tokenPath"].as_str().unwrap(),
            )
            .output()
            .unwrap();
        assert_eq!(
            String::from_utf8(current.stdout).unwrap(),
            format!("move {}\n", info["pid"])
        );
        old = next;
        client = target;
    }
    client.ok("write", json!({"id":"move","data":"hook\r"}));
    wait_for(TIMEOUT, || {
        (client.ok("getOptions", json!({"id":"move"}))["@moshi_event"] == "Stop").then_some(())
    });
    assert_eq!(
        client.ok("readPayload", json!({"id":"move","kind":"stop"}))["payload"],
        r#"{"message":"old-env"}"#
    );
    client.ok("write", json!({"id":"move","data":"quit\r"}));
    wait_for(TIMEOUT, || {
        (client.ok("list", Value::Null) == json!([])).then_some(())
    });
    client.ok("retire", Value::Null);
    assert!(old.child.exited().success());
}
