#![cfg(windows)]

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;
use std::path::Path;
use std::process::{Child, ChildStdin, Command, ExitStatus, Stdio};
use std::ptr::null_mut;
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{HANDLE, LocalFree};
use windows_sys::Win32::Security::Authorization::{GetSecurityInfo, SE_FILE_OBJECT};
use windows_sys::Win32::Security::{
    ACCESS_ALLOWED_ACE, ACL, DACL_SECURITY_INFORMATION, EqualSid, GetAce,
    GetSecurityDescriptorControl, OWNER_SECURITY_INFORMATION, SE_DACL_PROTECTED,
};
use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_BACKUP_SEMANTICS, READ_CONTROL};

#[allow(dead_code)]
#[path = "../src/session/windows.rs"]
mod conpty;
#[allow(dead_code)]
#[path = "../src/endpoint/mod.rs"]
mod endpoint;
#[allow(dead_code)]
#[path = "../src/session/input.rs"]
mod input;
#[allow(dead_code)]
#[path = "../src/protocol/mod.rs"]
mod protocol;

const BIN: &str = env!("CARGO_BIN_EXE_moshi-daemon");
const TIMEOUT: Duration = Duration::from_secs(15);

struct Process {
    child: Child,
    lines: Receiver<String>,
}

impl Process {
    fn spawn(command: &mut Command) -> Self {
        let mut child = command.stdout(Stdio::piped()).spawn().unwrap();
        let stdout = child.stdout.take().unwrap();
        let (send, lines) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                if send.send(line).is_err() {
                    break;
                }
            }
        });
        Self { child, lines }
    }

    fn line(&self) -> String {
        self.lines
            .recv_timeout(TIMEOUT)
            .expect("expected process output")
    }

    fn exited(&mut self) -> ExitStatus {
        let deadline = Instant::now() + TIMEOUT;
        loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                return status;
            }
            assert!(Instant::now() < deadline, "process did not exit");
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        if matches!(self.child.try_wait(), Ok(None)) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

fn daemon(runtime: &Path) -> Process {
    Process::spawn(
        Command::new(BIN)
            .args(["daemon", "--runtime-dir"])
            .arg(runtime)
            .args([
                "--daemon-version",
                "0.1.0+rust",
                "--no-restore",
                "--ready",
                "stdout",
            ]),
    )
}

struct Peer {
    bridge: Process,
    input: ChildStdin,
}

impl Peer {
    fn connect(pipe: &str, token: &str) -> Self {
        let mut bridge = Process::spawn(
            Command::new(BIN)
                .args(["bridge", pipe])
                .stdin(Stdio::piped()),
        );
        assert_eq!(bridge.line(), "MOSHI_BRIDGE_READY");
        let input = bridge.child.stdin.take().unwrap();
        let mut peer = Self { bridge, input };
        let hello = peer.exchange(json!({
            "type": "hello", "version": 1, "token": token, "clientId": "wp16-test", "role": "control"
        }));
        assert_eq!(hello["ok"], true, "{hello}");
        peer
    }

    fn exchange(&mut self, frame: Value) -> Value {
        serde_json::to_writer(&mut self.input, &frame).unwrap();
        self.input.write_all(b"\n").unwrap();
        serde_json::from_str(&self.bridge.line()).unwrap()
    }

    fn call(&mut self, method: &str, payload: Value) -> Value {
        let reply = self.exchange(json!({"id": "test", "type": method, "payload": payload}));
        assert_eq!(reply["ok"], true, "{reply}");
        reply["payload"].clone()
    }
}

fn acl_is_private(handle: HANDLE, protected: bool) {
    let mut owner = null_mut();
    let mut dacl: *mut ACL = null_mut();
    let mut descriptor = null_mut();
    // SAFETY: out parameters remain valid during the call. Owner and ACL borrow the descriptor.
    unsafe {
        assert_eq!(
            GetSecurityInfo(
                handle,
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                &mut owner,
                null_mut(),
                &mut dacl,
                null_mut(),
                &mut descriptor
            ),
            0
        );
        assert!(!owner.is_null() && !dacl.is_null());
        assert_eq!((*dacl).AceCount, 1);
        let mut ace = null_mut();
        assert_ne!(GetAce(dacl, 0, &mut ace), 0);
        let ace = ace.cast::<ACCESS_ALLOWED_ACE>();
        assert_eq!((*ace).Header.AceType, 0);
        assert_ne!(EqualSid(owner, (&raw mut (*ace).SidStart).cast()), 0);
        if protected {
            let (mut control, mut revision) = (0, 0);
            assert_ne!(
                GetSecurityDescriptorControl(descriptor, &mut control, &mut revision),
                0
            );
            assert_ne!(control & SE_DACL_PROTECTED, 0);
        }
        LocalFree(descriptor);
    }
}

#[test]
fn native_pipe_and_private_state_cover_the_normal_daemon_entry_point() {
    let base = tempfile::tempdir().unwrap();
    let runtime = base.path().join("Moshi 测试");
    // The Electron launcher can create the runtime directory before spawning Rust.
    fs::create_dir(&runtime).unwrap();
    let mut running = daemon(&runtime);
    let line = running.line();
    let ready: Value =
        serde_json::from_str(line.strip_prefix("MOSHI_DAEMON_READY ").unwrap()).unwrap();
    let socket = ready["socketPath"].as_str().unwrap();
    let socket_file = runtime.join("moshi-v1-0.1.0+rust.sock");
    let canonical = socket_file
        .to_str()
        .unwrap()
        .replace('/', "\\")
        .to_lowercase();
    let hash = format!("{:x}", Sha256::digest(canonical));
    assert_eq!(socket, format!(r"\\.\pipe\moshi-hub-{}", &hash[..24]));

    let token_path = Path::new(ready["tokenPath"].as_str().unwrap());
    let token = fs::read_to_string(token_path).unwrap();
    let state_dir = OpenOptions::new()
        .access_mode(READ_CONTROL)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(&runtime)
        .unwrap();
    acl_is_private(state_dir.as_raw_handle(), true);
    acl_is_private(File::open(token_path).unwrap().as_raw_handle(), true);
    let pipe = OpenOptions::new()
        .read(true)
        .write(true)
        .open(socket)
        .unwrap();
    acl_is_private(pipe.as_raw_handle(), false);
    drop(pipe);

    let mut second = daemon(&runtime);
    assert!(second.line().contains("\"reason\":\"occupied\""));
    assert_eq!(second.exited().code(), Some(20));

    let mut peer = Peer::connect(socket, token.trim());
    assert_eq!(peer.call("ping", Value::Null)["pid"], ready["pid"]);
    assert_eq!(
        peer.call("shutdown", json!({"killTerminals": true}))["shuttingDown"],
        true
    );
    assert!(running.exited().success());
}

#[test]
fn closing_either_connection_releases_its_binary_stream_pair() {
    for close_control in [true, false] {
        let base = tempfile::tempdir().unwrap();
        let running = daemon(&base.path().join("daemon"));
        let ready: Value =
            serde_json::from_str(running.line().strip_prefix("MOSHI_DAEMON_READY ").unwrap())
                .unwrap();
        let socket = ready["socketPath"].as_str().unwrap();
        let token = fs::read_to_string(ready["tokenPath"].as_str().unwrap()).unwrap();
        let mut control = Peer::connect(socket, token.trim());

        let pipe = endpoint::connect(Path::new(socket), Instant::now() + TIMEOUT).unwrap();
        pipe.set_read_timeout(Some(TIMEOUT)).unwrap();
        let mut stream = BufReader::new(pipe);
        protocol::send(
            stream.get_mut(),
            &json!({
                "type": "hello", "version": 1, "token": token.trim(),
                "clientId": "wp16-test", "role": "stream",
                "capabilities": [protocol::stream_v2::CAPABILITY]
            }),
        )
        .unwrap();
        let hello = protocol::read_frame(&mut stream).unwrap().unwrap();
        assert_eq!(hello["ok"], true, "{hello}");
        assert_eq!(
            hello["capabilities"],
            json!([protocol::stream_v2::CAPABILITY])
        );

        if close_control {
            control.bridge.child.kill().unwrap();
            assert!(protocol::stream_v2::read(&mut stream).unwrap().is_none());
        } else {
            drop(stream);
            assert!(control.bridge.exited().success());
        }
    }
}

#[test]
fn conpty_drains_output_during_resize_input_pressure_and_shutdown() {
    let base = tempfile::tempdir().unwrap();
    let mut running = daemon(&base.path().join("daemon"));
    let line = running.line();
    let ready: Value =
        serde_json::from_str(line.strip_prefix("MOSHI_DAEMON_READY ").unwrap()).unwrap();
    let socket = ready["socketPath"].as_str().unwrap();
    let token = fs::read_to_string(ready["tokenPath"].as_str().unwrap()).unwrap();
    let mut peer = Peer::connect(socket, token.trim());
    let command = "echo CONPTY_READY & for /L %i in (1,1,200000) do @echo conpty-test-output";
    let info = peer.call(
        "create",
        json!({"id":"pressure", "cols":80, "rows":24, "command": command}),
    );
    assert!(info["pid"].as_u64().unwrap() > 0);
    let deadline = Instant::now() + TIMEOUT;
    while !peer.call("snapshot", json!({"id":"pressure"}))["snapshotAnsi"]
        .as_str()
        .is_some_and(|snapshot| snapshot.contains("conpty-test-output"))
    {
        assert!(Instant::now() < deadline, "ConPTY output did not arrive");
        std::thread::sleep(Duration::from_millis(20));
    }
    let input = "x".repeat(256 * 1024);
    for _ in 0..3 {
        assert_eq!(
            peer.call("write", json!({"id":"pressure", "data": input}))["written"],
            true
        );
    }
    assert_eq!(
        peer.call("resize", json!({"id":"pressure", "cols":90, "rows":32}))["resized"],
        true
    );
    assert_eq!(
        peer.call("shutdown", json!({"killTerminals":true}))["shuttingDown"],
        true
    );
    assert!(running.exited().success());
    assert_eq!(
        running.lines.recv_timeout(TIMEOUT),
        Err(mpsc::RecvTimeoutError::Disconnected),
        "ConPTY output escaped onto the daemon readiness pipe"
    );
}

#[test]
fn endpoint_accepts_a_same_user_connection_and_transfers_bytes() {
    use std::io::Read;

    let base = tempfile::tempdir().unwrap();
    let runtime = base.path().join("native");
    let paths = endpoint::Paths::new(runtime.to_str().unwrap(), "ffi").unwrap();
    let identity = protocol::Identity {
        pid: std::process::id(),
        started_at_ms: protocol::now_ms(),
        launch_nonce: "win32-test".into(),
        daemon_version: "ffi".into(),
        protocol_version: protocol::VERSION,
        capabilities: protocol::CAPABILITIES,
        engine: "rust",
    };
    let published = match endpoint::Endpoint::publish(paths.clone(), &identity) {
        Ok(published) => published,
        Err(endpoint::PublishError::Unavailable(reason)) => panic!("{reason}"),
        Err(endpoint::PublishError::Io(error)) => panic!("{error}"),
    };
    assert!(published.owned() && !published.lost());
    let deadline = Instant::now() + TIMEOUT;
    let mut peer: endpoint::PeerStream = endpoint::connect(&paths.socket, deadline).unwrap();
    let listener: &endpoint::EndpointListener = &published.listener;
    let mut server = loop {
        match listener.accept() {
            Ok((stream, ())) => break stream,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                assert!(Instant::now() < deadline, "pipe accept timed out");
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(error) => panic!("{error}"),
        }
    };
    peer.set_write_timeout(Some(TIMEOUT)).unwrap();
    server.set_read_timeout(Some(TIMEOUT)).unwrap();
    peer.write_all(b"checked").unwrap();
    let mut received = [0; 7];
    server.read_exact(&mut received).unwrap();
    assert_eq!(&received, b"checked");

    let locked = OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&paths.pid)
        .unwrap();
    assert!(!published.owned() && !published.lost());
    drop(locked);
    endpoint::files::atomic(&paths.pid, b"{").unwrap();
    assert!(!published.owned() && !published.lost());
    let mut replacement = endpoint::PidFile::from(&identity);
    replacement.launch_nonce = "different-launch".into();
    endpoint::files::atomic(&paths.pid, &serde_json::to_vec(&replacement).unwrap()).unwrap();
    assert!(published.lost());
    fs::remove_file(&paths.pid).unwrap();
    assert!(published.lost());
}

#[test]
fn conpty_reports_a_natural_exit_code_and_drains_its_last_frame() {
    let command =
        conpty::shell_command(Some("cmd.exe"), Some("echo LAST_CONPTY_FRAME & exit /b 23"));
    let (pty, reader) = conpty::Pty::spawn(command, 80, 24).unwrap();
    let (send, done) = mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let mut output = Vec::new();
        let result = reader.run(|bytes| output.extend_from_slice(bytes));
        send.send((result, output)).unwrap();
    });
    let (status, output) = done.recv_timeout(TIMEOUT).expect("ConPTY did not finish");
    assert_eq!(status, (23, None));
    assert!(String::from_utf8_lossy(&output).contains("LAST_CONPTY_FRAME"));
    drop(pty);
}

#[test]
fn ephemeral_conpty_rpc_returns_exit_after_raw_output_without_history() {
    use base64::{Engine, engine::general_purpose::STANDARD};

    let root = tempfile::tempdir().unwrap();
    let runtime = root.path().join("runtime");
    let mut server = daemon(&runtime);
    let line = server.line();
    let ready: Value =
        serde_json::from_str(line.strip_prefix("MOSHI_DAEMON_READY ").unwrap()).unwrap();
    assert!(
        ready["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!("ephemeral.pty.v1"))
    );
    assert!(
        !ready["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!("terminal.handover.v1"))
    );
    let token = fs::read_to_string(ready["tokenPath"].as_str().unwrap()).unwrap();
    let mut peer = Peer::connect(ready["socketPath"].as_str().unwrap(), token.trim());
    let mut spec = json!({
        "request_id": "conpty-missing", "executable": root.path().join("missing.exe"),
        "args": [], "cwd": root.path(), "cols": 80, "rows": 24
    });
    let failed = peer.call("ephemeral_create", spec.clone());
    assert_eq!(failed["status"], "SpawnFailedNotStarted");
    assert_eq!(failed["os_code"], 2);

    spec["request_id"] = json!("conpty-running");
    let windows = std::env::var_os("SystemRoot").unwrap();
    spec["executable"] =
        json!(Path::new(&windows).join(r"System32\WindowsPowerShell\v1.0\powershell.exe"));
    spec["args"] = json!([
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "[Console]::Write('ephemeral Windows tail'); exit 23"
    ]);
    let created = peer.call("ephemeral_create", spec.clone());
    assert_eq!(created["status"], "Spawned", "{created}");
    let mut bytes = Vec::new();
    loop {
        let event: Value = serde_json::from_str(&peer.bridge.line()).unwrap();
        assert_eq!(event["sessionId"], created["id"]);
        if event["event"] == "ephemeral_exit" {
            assert_eq!(event["code"], 23);
            assert!(event["signal"].is_null());
            break;
        }
        assert_eq!(event["event"], "ephemeral_data");
        bytes.extend(STANDARD.decode(event["data"].as_str().unwrap()).unwrap());
    }
    assert!(String::from_utf8_lossy(&bytes).contains("ephemeral Windows tail"));
    let replay = peer.call("ephemeral_create", spec);
    assert_eq!(replay["id"], created["id"]);
    assert_eq!(replay["active"], false);
    assert_eq!(fs::read_dir(runtime.join("history")).unwrap().count(), 0);
    peer.call("shutdown", json!({}));
    assert!(server.exited().success());
}
