use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use std::time::Duration;

use crate::endpoint::{BearerToken, ConnectedCore, EndpointPaths, RpcHandler, connect};
use crate::lifecycle::{CoreRuntime, InstanceLock, RETIRING, profile_runtime_dir};
use crate::router::{MethodRoute, Router};
use crate::shell_services::{
    PUSH_PANEL_EVENT, REQUEST_UI_BROWSER_ACTION, SET_BADGE, SHOW_NOTIFICATION, ShellServicesClient,
    UI_OFFLINE,
};
use async_trait::async_trait;
use elo_protocol::ELO_CORE_PROTOCOL_VERSION;
use elo_protocol::domain::{DomainId, EngineTarget};
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::rpc::{CoreHandshakeRequest, RpcRequest, RpcResponse, WindowCapability};
use elo_protocol::traits::{CoreModule, ShellServicesApi};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::sync::{Notify, mpsc};
use tokio::task::JoinHandle;

const TEST_DEADLINE: Duration = Duration::from_secs(5);

fn hello(role: WindowCapability) -> CoreHandshakeRequest {
    CoreHandshakeRequest {
        protocol_version: ELO_CORE_PROTOCOL_VERSION,
        client_name: "runtime-test".into(),
        client_version: "1".into(),
        window_capability: role,
    }
}

fn error(result: CoreResult<ConnectedCore>) -> CoreError {
    match result {
        Ok(_) => panic!("handshake should have failed"),
        Err(error) => error,
    }
}

fn response(id: String, result: CoreResult<Value>) -> RpcResponse {
    match result {
        Ok(value) => RpcResponse {
            id,
            ok: true,
            result: Some(value),
            error: None,
        },
        Err(error) => RpcResponse {
            id,
            ok: false,
            result: None,
            error: Some(error),
        },
    }
}

#[derive(Default)]
struct Gate {
    entered: Notify,
    release: Notify,
}

struct TestModule {
    shell: ShellServicesClient,
    wait: Arc<Gate>,
    calls: Arc<AtomicUsize>,
    shutdowns: Arc<AtomicUsize>,
}

#[async_trait]
impl CoreModule for TestModule {
    fn domain_id(&self) -> DomainId {
        DomainId::Knowledge
    }

    async fn handle_rpc(&self, mut request: RpcRequest) -> RpcResponse {
        self.calls.fetch_add(1, Ordering::Relaxed);
        let result = match request.method.as_str() {
            "knowledge.reverse" => {
                self.shell
                    .request_ui_browser_action("inspect", request.params, 2_000)
                    .await
            }
            "knowledge.wait" => {
                self.wait.entered.notify_one();
                self.wait.release.notified().await;
                Ok(json!("finished"))
            }
            _ => Ok(request.params.take()),
        };
        response(request.id, result)
    }

    async fn shutdown(&self) -> CoreResult<()> {
        self.shutdowns.fetch_add(1, Ordering::Relaxed);
        Ok(())
    }
}

#[derive(Default)]
struct TestTransport {
    #[cfg(unix)]
    pairs: Option<mpsc::Sender<tokio::net::UnixStream>>,
}

impl TestTransport {
    fn bind(dir: &std::path::Path, version: &str) -> (CoreRuntime, Self) {
        #[cfg(unix)]
        {
            // Seatbelt may deny pathname binds while allowing connected Unix sockets.
            // Probe separately so permission failures in runtime publication still fail.
            let probe = tempfile::tempdir_in("/tmp").unwrap();
            match tokio::net::UnixListener::bind(probe.path().join("s")) {
                Ok(_) => {}
                Err(error) if error.raw_os_error() == Some(libc::EPERM) => {
                    let (tx, rx) = mpsc::channel(8);
                    let runtime = CoreRuntime::bind_with(dir, version, |paths| {
                        crate::endpoint::Endpoint::bind_pair(paths, rx)
                    })
                    .unwrap();
                    return (runtime, Self { pairs: Some(tx) });
                }
                Err(error) => panic!("could not probe Unix listener support: {error}"),
            }
        }
        (CoreRuntime::bind(dir, version).unwrap(), Self::default())
    }

    async fn connect(
        &self,
        paths: &EndpointPaths,
        token: &BearerToken,
        request: CoreHandshakeRequest,
        reverse: Option<Arc<dyn RpcHandler>>,
    ) -> CoreResult<ConnectedCore> {
        #[cfg(unix)]
        if let Some(pairs) = &self.pairs {
            let (client, server) = tokio::net::UnixStream::pair().unwrap();
            crate::endpoint::verify_peer_uid(&client).unwrap();
            pairs.send(server).await.unwrap();
            return tokio::time::timeout(
                TEST_DEADLINE,
                crate::endpoint::connect_stream(client, token, request, reverse),
            )
            .await
            .unwrap();
        }
        connect(paths, token, request, reverse).await
    }
}

struct Fixture {
    transport: TestTransport,
    _profile: TempDir,
    runtime: CoreRuntime,
    router: Router,
    gate: Arc<Gate>,
    calls: Arc<AtomicUsize>,
    shutdowns: Arc<AtomicUsize>,
}

impl Fixture {
    fn new() -> Self {
        use WindowCapability::*;
        let profile = tempfile::tempdir().unwrap();
        let dir = profile_runtime_dir(Some(profile.path())).unwrap();
        let (runtime, transport) = TestTransport::bind(&dir, "build-one");
        let mut router = Router::open(profile.path().join("domain-routing.json")).unwrap();
        let gate = Arc::new(Gate::default());
        let calls = Arc::default();
        let shutdowns = Arc::default();
        let module = Arc::new(TestModule {
            shell: runtime.shell_services(),
            wait: Arc::clone(&gate),
            calls: Arc::clone(&calls),
            shutdowns: Arc::clone(&shutdowns),
        });
        router
            .mount(
                module,
                [
                    MethodRoute::new(
                        "knowledge.echo",
                        [MainWindow, CodePopout, Cli, Mobile, PluginGuest],
                    ),
                    MethodRoute::main_window("knowledge.reverse"),
                    MethodRoute::main_window("knowledge.wait"),
                    MethodRoute::main_window("knowledge.internal"),
                    MethodRoute::main_window("knowledge.native").native_only(),
                    // An overly broad module allowlist cannot override Electron's desktop rule.
                    MethodRoute::new("terminal:open", [MainWindow, Mobile, PluginGuest]),
                ],
            )
            .unwrap();
        router
            .set_target(DomainId::Knowledge, EngineTarget::Rust)
            .unwrap();
        Self {
            transport,
            _profile: profile,
            runtime,
            router,
            gate,
            calls,
            shutdowns,
        }
    }
}

async fn finish(server: JoinHandle<CoreResult<()>>) {
    tokio::time::timeout(TEST_DEADLINE, server)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn endpoint_authenticates_bearer_protocol_and_bound_capabilities() {
    use WindowCapability::*;
    let Fixture {
        transport,
        _profile,
        runtime,
        router,
        ..
    } = Fixture::new();
    let paths = runtime.paths().clone();
    let token = paths.read_token().unwrap();
    let record = runtime.record().clone();
    let delegated = runtime.issue_capability_token(PluginGuest).unwrap();
    let revoked = runtime.issue_capability_token(Mobile).unwrap();
    runtime.revoke_capability_token(&revoked);
    let lifecycle = runtime.lifecycle();

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if transport.pairs.is_none() {
            assert_eq!(
                std::fs::metadata(paths.socket_path())
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
            assert_eq!(
                std::fs::metadata(paths.socket_path().parent().unwrap())
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o700
            );
        }
        std::fs::set_permissions(paths.token_path(), std::fs::Permissions::from_mode(0o644))
            .unwrap();
        assert_eq!(
            paths.read_token().err().unwrap().kind(),
            std::io::ErrorKind::PermissionDenied
        );
        std::fs::set_permissions(paths.token_path(), std::fs::Permissions::from_mode(0o600))
            .unwrap();
    }
    let server = tokio::spawn(runtime.serve(Arc::new(router)));

    let wrong = BearerToken::from_hex(&"a3".repeat(32)).unwrap();
    assert_eq!(
        error(
            transport
                .connect(&paths, &wrong, hello(MainWindow), None)
                .await
        )
        .code,
        ErrorCode::Unauthorized
    );
    assert_eq!(
        error(
            transport
                .connect(&paths, &delegated, hello(MainWindow), None)
                .await
        )
        .code,
        ErrorCode::Unauthorized
    );
    assert_eq!(
        error(
            transport
                .connect(&paths, &revoked, hello(Mobile), None)
                .await
        )
        .code,
        ErrorCode::Unauthorized
    );
    let mut mismatched = hello(MainWindow);
    mismatched.protocol_version += 1;
    assert_eq!(
        error(transport.connect(&paths, &token, mismatched, None).await).code,
        ErrorCode::ProtocolError
    );

    let guest = transport
        .connect(&paths, &delegated, hello(PluginGuest), None)
        .await
        .unwrap();
    assert_eq!(guest.handshake.instance_id, record.instance_id);
    assert_eq!(guest.handshake.pid, record.pid);
    assert_eq!(guest.handshake.core_version, "build-one");
    assert_eq!(
        guest
            .peer
            .call("knowledge.echo", json!("guest"), 1_000)
            .await
            .unwrap(),
        "guest"
    );

    lifecycle.retire();
    finish(server).await;
    assert!(!paths.token_path().exists());
    #[cfg(unix)]
    assert!(!paths.socket_path().exists());
}

#[tokio::test]
async fn core_ping_is_available_to_every_authenticated_role() {
    use WindowCapability::*;
    let Fixture {
        transport,
        _profile,
        runtime,
        router,
        ..
    } = Fixture::new();
    let paths = runtime.paths().clone();
    let owner_token = paths.read_token().unwrap();
    let lifecycle = runtime.lifecycle();
    let clients = [MainWindow, CodePopout, Cli, Mobile, PluginGuest].map(|role| {
        let token = if role == MainWindow {
            owner_token.clone()
        } else {
            runtime.issue_capability_token(role).unwrap()
        };
        (role, token)
    });
    let server = tokio::spawn(runtime.serve(Arc::new(router)));

    for (role, token) in clients {
        let client = transport
            .connect(&paths, &token, hello(role), None)
            .await
            .unwrap();
        assert_eq!(
            client
                .peer
                .call("core.ping", Value::Null, 1_000)
                .await
                .unwrap(),
            json!({"ok": true, "protocolVersion": ELO_CORE_PROTOCOL_VERSION, "retiring": false}),
            "{role:?}"
        );
    }

    lifecycle.retire();
    finish(server).await;
}

#[tokio::test]
async fn router_blocks_desktop_calls_and_persists_settings_rollback() {
    use WindowCapability::*;
    let Fixture {
        transport,
        _profile,
        runtime,
        router,
        calls,
        ..
    } = Fixture::new();
    let paths = runtime.paths().clone();
    let token = paths.read_token().unwrap();
    let server = tokio::spawn(runtime.serve(Arc::new(router)));

    for role in [PluginGuest, Mobile, Cli, CodePopout] {
        let client = transport
            .connect(&paths, &token, hello(role), None)
            .await
            .unwrap();
        let spoofed = json!({"windowCapability":"main-window"});
        for method in [
            "terminal:open",
            "knowledge.internal",
            "core.set-domain-routing",
            "core.retire",
        ] {
            let failure = client
                .peer
                .call(method, spoofed.clone(), 1_000)
                .await
                .unwrap_err();
            assert_eq!(failure.code, ErrorCode::Forbidden, "{role:?} {method}");
        }
    }
    assert_eq!(calls.load(Ordering::Relaxed), 0);

    let main = transport
        .connect(&paths, &token, hello(MainWindow), None)
        .await
        .unwrap();
    assert_eq!(
        main.peer
            .call("terminal:open", json!("opened"), 1_000)
            .await
            .unwrap(),
        "opened"
    );
    main.peer
        .call(
            "core.set-domain-routing",
            json!({"domain":"knowledge","target":"legacy-node"}),
            1_000,
        )
        .await
        .unwrap();
    assert_eq!(
        main.peer
            .call("terminal:open", json!(null), 1_000)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Unavailable
    );
    // The Node engine has no such method, so there is nothing to leave it to.
    assert_eq!(
        main.peer
            .call("knowledge.native", json!("served"), 1_000)
            .await
            .unwrap(),
        "served"
    );
    let reopened = Router::open(_profile.path().join("domain-routing.json")).unwrap();
    assert_eq!(
        reopened.routing_config().target_for(DomainId::Knowledge),
        EngineTarget::LegacyNode
    );
    main.peer
        .call("core.retire", json!(null), 1_000)
        .await
        .unwrap();
    finish(server).await;
}

#[tokio::test]
async fn retirement_keeps_single_owner_until_admitted_work_replies() {
    let Fixture {
        transport,
        _profile,
        runtime,
        router,
        gate,
        shutdowns,
        ..
    } = Fixture::new();
    let paths = runtime.paths().clone();
    let token = paths.read_token().unwrap();
    let before = runtime.record().clone();
    assert_eq!(InstanceLock::read(paths.runtime_dir(), 1).unwrap(), before);
    assert!(
        matches!(CoreRuntime::bind(paths.runtime_dir(), "duplicate"), Err(error) if error.code == ErrorCode::Conflict)
    );
    let other = InstanceLock::acquire(paths.runtime_dir(), 2, "other protocol").unwrap();
    let server = tokio::spawn(runtime.serve(Arc::new(router)));

    let client = transport
        .connect(&paths, &token, hello(WindowCapability::MainWindow), None)
        .await
        .unwrap();
    let request = {
        let peer = client.peer.clone();
        tokio::spawn(async move { peer.call("knowledge.wait", Value::Null, 4_000).await })
    };
    tokio::time::timeout(TEST_DEADLINE, gate.entered.notified())
        .await
        .unwrap();
    client
        .peer
        .call("core.retire", Value::Null, 1_000)
        .await
        .unwrap();

    let retiring = client
        .peer
        .call("knowledge.echo", Value::Null, 1_000)
        .await
        .unwrap_err();
    assert_eq!(retiring.message, RETIRING);
    assert!(retiring.retryable);
    let rejected = error(
        transport
            .connect(&paths, &token, hello(WindowCapability::Cli), None)
            .await,
    );
    assert_eq!(rejected.message, RETIRING);
    assert!(
        matches!(CoreRuntime::bind(paths.runtime_dir(), "duplicate"), Err(error) if error.code == ErrorCode::Conflict)
    );
    gate.release.notify_one();
    assert_eq!(request.await.unwrap().unwrap(), "finished");
    finish(server).await;
    assert_eq!(shutdowns.load(Ordering::Relaxed), 1);
    let (next, _transport) = TestTransport::bind(paths.runtime_dir(), "build-two");
    assert_ne!(next.record().instance_id, before.instance_id);
    assert_eq!(
        InstanceLock::read(paths.runtime_dir(), 2).unwrap(),
        *other.record()
    );
}

struct Reverse {
    entered: mpsc::UnboundedSender<String>,
    dropped: mpsc::UnboundedSender<String>,
}

struct OnDrop {
    action: String,
    dropped: mpsc::UnboundedSender<String>,
}

impl Drop for OnDrop {
    fn drop(&mut self) {
        let _ = self.dropped.send(self.action.clone());
    }
}

#[async_trait]
impl RpcHandler for Reverse {
    async fn handle(&self, request: RpcRequest) -> RpcResponse {
        if request.method != REQUEST_UI_BROWSER_ACTION {
            let _ = self.entered.send(request.method);
            return response(request.id, Ok(request.params));
        }
        let action = request.params["action"].as_str().unwrap();
        let _ = self.entered.send(action.to_owned());
        if action != "inspect" {
            let _drop = OnDrop {
                action: action.to_owned(),
                dropped: self.dropped.clone(),
            };
            std::future::pending::<()>().await;
        }
        response(request.id, Ok(request.params["params"].clone()))
    }
}

async fn receive(receiver: &mut mpsc::UnboundedReceiver<String>) -> String {
    tokio::time::timeout(TEST_DEADLINE, receiver.recv())
        .await
        .unwrap()
        .unwrap()
}

#[tokio::test]
async fn reverse_rpc_is_multiplexed_single_responder_and_cancellable() {
    use WindowCapability::{MainWindow, Mobile};
    let Fixture {
        transport,
        _profile,
        runtime,
        router,
        ..
    } = Fixture::new();
    let paths = runtime.paths().clone();
    let token = paths.read_token().unwrap();
    let shell = runtime.shell_services();
    let server = tokio::spawn(runtime.serve(Arc::new(router)));

    let offline = shell
        .request_ui_browser_action("inspect", Value::Null, 1_000)
        .await
        .unwrap_err();
    assert_eq!(
        (offline.code, offline.message.as_str()),
        (ErrorCode::Unavailable, UI_OFFLINE)
    );

    let (entered, mut started) = mpsc::unbounded_channel();
    let (dropped, mut cancelled) = mpsc::unbounded_channel();
    let handler = Arc::new(Reverse { entered, dropped });
    assert_eq!(
        error(
            transport
                .connect(&paths, &token, hello(Mobile), Some(handler.clone()))
                .await
        )
        .code,
        ErrorCode::Forbidden
    );
    let client = transport
        .connect(&paths, &token, hello(MainWindow), Some(handler.clone()))
        .await
        .unwrap();
    assert_eq!(
        error(
            transport
                .connect(&paths, &token, hello(MainWindow), Some(handler.clone()))
                .await
        )
        .code,
        ErrorCode::Conflict
    );

    let payload = json!({"tab":42});
    assert_eq!(
        client
            .peer
            .call("knowledge.reverse", payload.clone(), 2_000)
            .await
            .unwrap(),
        payload
    );
    assert_eq!(receive(&mut started).await, "inspect");
    shell.show_notification("hello", None).await.unwrap();
    shell.set_badge("knowledge", 1).await.unwrap();
    shell
        .push_panel_event("plugin", "event", json!({"value":true}))
        .await
        .unwrap();
    assert_eq!(receive(&mut started).await, SHOW_NOTIFICATION);
    assert_eq!(receive(&mut started).await, SET_BADGE);
    assert_eq!(receive(&mut started).await, PUSH_PANEL_EVENT);

    let timeout = {
        let shell = shell.clone();
        tokio::spawn(async move {
            shell
                .request_ui_browser_action("timeout-test", Value::Null, 200)
                .await
        })
    };
    assert_eq!(receive(&mut started).await, "timeout-test");
    assert_eq!(
        client
            .peer
            .call("knowledge.echo", json!(9), 1_000)
            .await
            .unwrap(),
        9
    );
    let failure = timeout.await.unwrap().unwrap_err();
    assert_eq!(
        (failure.code, failure.message.as_str()),
        (ErrorCode::Timeout, "timeout")
    );
    assert_eq!(receive(&mut cancelled).await, "timeout-test");

    let cancel = {
        let shell = shell.clone();
        tokio::spawn(async move {
            shell
                .request_ui_browser_action("cancel-test", Value::Null, 30_000)
                .await
        })
    };
    assert_eq!(receive(&mut started).await, "cancel-test");
    cancel.abort();
    assert!(cancel.await.unwrap_err().is_cancelled());
    assert_eq!(receive(&mut cancelled).await, "cancel-test");

    let disconnected = {
        let shell = shell.clone();
        tokio::spawn(async move {
            shell
                .request_ui_browser_action("disconnect-test", Value::Null, 30_000)
                .await
        })
    };
    assert_eq!(receive(&mut started).await, "disconnect-test");
    drop(client);
    let failure = tokio::time::timeout(TEST_DEADLINE, disconnected)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(
        (failure.code, failure.message.as_str()),
        (ErrorCode::Unavailable, UI_OFFLINE)
    );
    assert_eq!(receive(&mut cancelled).await, "disconnect-test");
    let retire = transport
        .connect(&paths, &token, hello(MainWindow), Some(handler))
        .await
        .unwrap();
    assert_eq!(
        shell
            .request_ui_browser_action("inspect", json!("reconnected"), 1_000)
            .await
            .unwrap(),
        "reconnected"
    );
    retire
        .peer
        .call("core.retire", Value::Null, 1_000)
        .await
        .unwrap();
    finish(server).await;
}

#[cfg(unix)]
#[tokio::test]
async fn long_profile_paths_use_a_private_short_socket() {
    let profile = tempfile::tempdir().unwrap();
    let deep = profile.path().join("long-profile".repeat(15));
    let dir = profile_runtime_dir(Some(&deep)).unwrap();
    let (runtime, transport) = TestTransport::bind(&dir, "long");
    let paths = runtime.paths().clone();
    assert!(!paths.socket_path().starts_with(paths.runtime_dir()));
    let token = paths.read_token().unwrap();
    let router = Router::open(deep.join("settings.json")).unwrap();
    let server = tokio::spawn(runtime.serve(Arc::new(router)));
    let client = transport
        .connect(&paths, &token, hello(WindowCapability::MainWindow), None)
        .await
        .unwrap();
    client
        .peer
        .call("core.retire", Value::Null, 1_000)
        .await
        .unwrap();
    finish(server).await;
}

#[cfg(windows)]
#[tokio::test]
async fn windows_endpoint_uses_local_named_pipe_namespace() {
    let Fixture {
        _profile, runtime, ..
    } = Fixture::new();
    let path = runtime.paths().socket_path().to_str().unwrap();
    assert!(path.starts_with(r"\\.\pipe\elo-core-v1-"), "{path}");
    assert_eq!(path.rsplit('-').next().unwrap().len(), 32);
}
