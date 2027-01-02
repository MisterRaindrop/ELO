mod support;

use std::process::Command;
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;

use elo_core::{CORE_VERSION, EloCoreConfig, assemble};
use elo_core_runtime::endpoint::connect;
use elo_core_runtime::lifecycle::{InstanceLock, RETIRING};
use elo_protocol::ELO_CORE_PROTOCOL_VERSION;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::rpc::{CoreHandshakeRequest, WindowCapability};
use elo_terminal_delivery::{ScreenSize, TerminalPty};
use serde_json::{Value, json};
use tokio::sync::Notify;
use tokio::time::timeout;

const DEADLINE: Duration = Duration::from_secs(5);

#[test]
fn print_capabilities_is_a_profile_independent_json_probe() {
    let profile = tempfile::tempdir().unwrap();
    let missing = profile.path().join("does-not-exist");
    for flag in ["--profile-dir", "--runtime-dir"] {
        let probe = Command::new(env!("CARGO_BIN_EXE_elo-core"))
            .arg(flag)
            .arg(&missing)
            .arg("--print-capabilities")
            .output()
            .unwrap();
        assert!(probe.status.success(), "{flag}: {:?}", probe.stderr);
        let data: Value = serde_json::from_slice(&probe.stdout).unwrap();
        assert_eq!(data["protocolVersion"], ELO_CORE_PROTOCOL_VERSION);
        assert_eq!(data["coreVersion"], CORE_VERSION);
        assert_eq!(data["domains"], json!(support::EXPECTED_DOMAINS));
        assert!(!missing.exists());
    }

    let conflict = Command::new(env!("CARGO_BIN_EXE_elo-core"))
        .args([
            "--profile-dir",
            "profile",
            "--runtime-dir",
            "runtime",
            "--print-capabilities",
        ])
        .output()
        .unwrap();
    assert_eq!(conflict.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&conflict.stderr).contains("cannot be used with"));

    for flag in ["--version", "-V"] {
        let version = Command::new(env!("CARGO_BIN_EXE_elo-core"))
            .arg(flag)
            .output()
            .unwrap();
        assert!(version.status.success());
        assert_eq!(
            String::from_utf8(version.stdout).unwrap().trim(),
            format!("elo-core {CORE_VERSION}")
        );
    }
}

#[cfg(unix)]
fn unix_bind_is_denied() -> bool {
    let probe = tempfile::tempdir_in("/tmp").unwrap();
    match tokio::net::UnixListener::bind(probe.path().join("probe.sock")) {
        Ok(_) => false,
        Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => true,
        Err(error) => panic!("Unexpected Unix listener failure: {error}"),
    }
}

fn hello(window_capability: WindowCapability) -> CoreHandshakeRequest {
    CoreHandshakeRequest {
        protocol_version: ELO_CORE_PROTOCOL_VERSION,
        client_name: "elo-core-assembly-test".to_owned(),
        client_version: CORE_VERSION.to_owned(),
        window_capability,
    }
}

// A synchronous PTY write gives the test control over when an admitted request finishes.
struct HeldPty {
    entered: Arc<Notify>,
    release: Mutex<mpsc::Receiver<()>>,
}

impl TerminalPty for HeldPty {
    fn write(&self, _data: &[u8]) -> CoreResult<()> {
        self.entered.notify_one();
        self.release
            .lock()
            .unwrap()
            .recv_timeout(DEADLINE)
            .map_err(|_| CoreError::internal("test never released the PTY write"))
    }

    fn resize(&self, _size: ScreenSize) -> CoreResult<()> {
        Ok(())
    }

    fn set_paused(&self, _paused: bool) {}
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn connects_dispatches_and_drains_on_retirement() {
    #[cfg(unix)]
    if unix_bind_is_denied() {
        // The mount and domain assertions also run in the library's socket-free
        // assembly test. The runtime's session API needs an actual listener.
        eprintln!(
            "Unix listener denied. The socket-free assembly test covers the mounted domains."
        );
        return;
    }

    let profile = tempfile::tempdir().unwrap();
    let runtime_dir = profile.path().join("core-runtime");
    let routing = support::enable_rust(&runtime_dir);
    let device_token = support::paired_device(profile.path());
    let core = assemble(EloCoreConfig {
        runtime_dir: Some(runtime_dir),
        home_dir: Some(profile.path().to_path_buf()),
        ..EloCoreConfig::default()
    })
    .await
    .unwrap();
    let paths = core.runtime.paths().clone();
    let token = paths.read_token().unwrap();
    let mobile_token = core
        .runtime
        .issue_capability_token(WindowCapability::Mobile)
        .unwrap();
    let record = core.runtime.record().clone();
    let lifecycle = core.lifecycle();
    let terminals = core.app.terminals.clone();
    let entered = Arc::new(Notify::new());
    let (release, released) = mpsc::channel();
    terminals
        .register_terminal(
            "drain",
            ScreenSize::default(),
            0,
            Some(Arc::new(HeldPty {
                entered: entered.clone(),
                release: Mutex::new(released),
            })),
        )
        .unwrap();
    let server = tokio::spawn(core.serve());

    let client = connect(&paths, &token, hello(WindowCapability::MainWindow), None)
        .await
        .unwrap();
    assert_eq!(client.handshake.protocol_version, ELO_CORE_PROTOCOL_VERSION);
    assert_eq!(client.handshake.core_version, CORE_VERSION);
    assert_eq!(client.handshake.instance_id, record.instance_id);
    support::exercise_domains(async |method, params| client.peer.call(method, params, 3000).await)
        .await;
    support::exercise_mobile_workspace(
        async |method, params| client.peer.call(method, params, 3000).await,
        &device_token,
        "drain",
    )
    .await;
    let actual = client
        .peer
        .call("core.get-domain-routing", Value::Null, 1000)
        .await
        .unwrap();
    assert_eq!(actual, json!(routing));

    let mobile = connect(&paths, &mobile_token, hello(WindowCapability::Mobile), None)
        .await
        .unwrap();
    for peer in [&client.peer, &mobile.peer] {
        assert_eq!(
            peer.call("core.ping", Value::Null, 1000).await.unwrap(),
            json!({"ok": true, "protocolVersion": ELO_CORE_PROTOCOL_VERSION, "retiring": false})
        );
    }
    assert_eq!(
        mobile
            .peer
            .call("autopilot:verification-list", json!({}), 1000)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Forbidden,
    );
    assert!(
        mobile
            .peer
            .call("mobile.health", Value::Null, 1000)
            .await
            .is_ok()
    );
    assert_eq!(
        mobile
            .peer
            .call("voice.settings.get", Value::Null, 1000)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Forbidden,
    );

    let pending = {
        let peer = client.peer.clone();
        tokio::spawn(async move {
            peer.call(
                "terminal.write",
                json!({"connectionId": "drain", "data": "test"}),
                5000,
            )
            .await
        })
    };
    timeout(DEADLINE, entered.notified()).await.unwrap();
    lifecycle.retire();
    assert!(lifecycle.is_retiring());
    assert!(!server.is_finished());
    let retiring = client
        .peer
        .call("core-db.health", Value::Null, 1000)
        .await
        .unwrap_err();
    assert_eq!(retiring.code, ErrorCode::Unavailable);
    assert_eq!(retiring.message, RETIRING);
    assert!(retiring.retryable);

    release.send(()).unwrap();
    assert_eq!(
        timeout(DEADLINE, pending).await.unwrap().unwrap().unwrap(),
        Value::Null
    );
    timeout(DEADLINE, server).await.unwrap().unwrap().unwrap();
    assert!(terminals.stats("drain").is_err());
    assert!(InstanceLock::read(paths.runtime_dir(), ELO_CORE_PROTOCOL_VERSION).is_err());
}

// A profile keeps every domain on Node until someone changes it. What only this engine can do
// has to work there too.
#[tokio::test]
async fn serves_what_node_cannot_do_while_every_domain_is_on_node() {
    #[cfg(unix)]
    if unix_bind_is_denied() {
        eprintln!("Unix listener denied. The router's own test covers native-only methods.");
        return;
    }

    let profile = tempfile::tempdir().unwrap();
    let core = assemble(EloCoreConfig {
        runtime_dir: Some(profile.path().join("core-runtime")),
        home_dir: Some(profile.path().to_path_buf()),
        ..EloCoreConfig::default()
    })
    .await
    .unwrap();
    let paths = core.runtime.paths().clone();
    let token = paths.read_token().unwrap();
    let lifecycle = core.lifecycle();
    let server = tokio::spawn(core.serve());
    let client = connect(&paths, &token, hello(WindowCapability::MainWindow), None)
        .await
        .unwrap();
    let call = async |method: &str, params: Value| client.peer.call(method, params, 3000).await;

    assert_eq!(
        call("devices.agent-control-get", Value::Null)
            .await
            .unwrap(),
        json!({"enabled": false})
    );
    assert_eq!(
        call("knowledge.recall", json!({"repoPath": "/checkout"}))
            .await
            .unwrap(),
        json!({"lessons": [], "promptMarkdown": ""})
    );
    for method in [
        "mobile.health",
        "knowledge.knowledge.list",
        "knowledge.pr-distill",
    ] {
        assert_eq!(
            call(method, json!({})).await.unwrap_err().code,
            ErrorCode::Unavailable,
            "{method}"
        );
    }

    lifecycle.retire();
    drop(client);
    timeout(DEADLINE, server).await.unwrap().unwrap().unwrap();
}
