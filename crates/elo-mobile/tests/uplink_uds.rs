#![cfg(unix)]

#[path = "support/uplink.rs"]
mod uplink;

use async_trait::async_trait;
use elo_mobile::auth::AuthService;
use elo_mobile::firewall::Command;
use elo_mobile::handlers::{MobileHandlers, RequestContext, TerminalSubscription};
use elo_mobile::persistence::DeviceStore;
use elo_mobile::relay::{bind_uplink_uds, serve_uplink_uds};
use elo_mobile::terminal_stream::TerminalFrame;
use elo_mobile::{MobileServer, ServerConfig};
use elo_protocol::error::CoreResult;
use serde_json::{Value, json};
use std::os::unix::fs::{PermissionsExt, symlink};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;
use tokio::sync::{mpsc, watch};
use tokio::time::timeout;
use uplink::{Peer, preamble};

struct Backend(mpsc::Sender<mpsc::Sender<TerminalFrame>>);

#[async_trait]
impl MobileHandlers for Backend {
    async fn workspace(&self) -> CoreResult<Value> {
        Ok(
            json!({"tasks":[1], "bots":[2], "inbox":[3], "sessions":[{"id":"local"},
                {"id":"claude:private","agentType":"claude"},
                {"id":"shell:live","state":"waiting_permission","approvalId":"private"}]}),
        )
    }
    fn supports(&self, _: Command) -> bool {
        true
    }
    fn supports_terminal_stream(&self) -> bool {
        true
    }
    async fn terminal_stream(
        &self,
        _: RequestContext<'_>,
        _: &str,
        cursor: u64,
        _: bool,
    ) -> CoreResult<TerminalSubscription> {
        let (tx, frames) = mpsc::channel(2);
        self.0.send(tx).await.unwrap();
        Ok(TerminalSubscription {
            initial_cursor: cursor,
            frames,
        })
    }
}

#[tokio::test]
async fn private_bind_preserves_live_sockets_and_replaces_stale_sockets() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("run");
    let path = dir.join("m.sock");
    let listener = bind_uplink_uds(&path).unwrap();
    assert_eq!(dir.metadata().unwrap().permissions().mode() & 0o777, 0o700);
    assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, 0o600);
    assert!(bind_uplink_uds(&path).is_err());
    drop(listener);
    drop(bind_uplink_uds(&path).unwrap());
}

#[tokio::test]
async fn rejects_unsafe_paths_without_removing_files_or_changing_directory_modes() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("run");
    let path = dir.join("m.sock");
    std::fs::create_dir(&dir).unwrap();
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(
        bind_uplink_uds(&path).unwrap_err().kind(),
        std::io::ErrorKind::PermissionDenied
    );
    assert_eq!(dir.metadata().unwrap().permissions().mode() & 0o777, 0o755);
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    std::fs::write(&path, b"keep").unwrap();
    assert!(bind_uplink_uds(&path).is_err());
    let link = dir.join("link");
    symlink(&path, &link).unwrap();
    assert!(bind_uplink_uds(&link).is_err());
    assert_eq!(std::fs::read(&path).unwrap(), b"keep");
    assert!(link.is_symlink());
    assert!(bind_uplink_uds(&dir.join("a".repeat(108))).is_err());
}

#[tokio::test]
async fn real_listener_tier_t_scope_framing_and_revocation() {
    exercise(true).await;
}

#[tokio::test]
async fn socket_pair_tier_t_scope_framing_and_revocation() {
    exercise(false).await;
}

async fn exercise(bind: bool) {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("run/m.sock");
    let (streams, mut subscriptions) = mpsc::channel(2);
    let server = MobileServer::new(
        ServerConfig {
            host_id: Some("host_test".into()),
            always_on: Some(true),
            min_compatible_protocol: Some(1),
            uplink_tier_t_only: true,
            ..Default::default()
        },
        Arc::new(AuthService::new(Arc::new(
            DeviceStore::in_memory().unwrap(),
        ))),
        Arc::new(Backend(streams)),
    );
    let (stop, shutdown) = watch::channel(false);
    let task = bind.then(|| {
        tokio::spawn(serve_uplink_uds(
            bind_uplink_uds(&path).unwrap(),
            server.clone(),
            shutdown,
        ))
    });
    let connect = || async {
        if bind {
            UnixStream::connect(&path).await.unwrap()
        } else {
            uplink::connected_pair(server.clone())
        }
    };
    let valid = preamble("terminal-only").encode().unwrap();
    for bad in [
        b"FAIL\x01\x00\x00\x10".to_vec(),
        b"ELOU\x02\x00\x00\x10".to_vec(),
        b"ELOU\x01\x00\x08\x01".to_vec(),
        preamble("administrator").encode().unwrap(),
        [valid.as_slice(), &[0, 8]].concat(),
        [valid.as_slice(), &[255, 255]].concat(),
    ] {
        let mut stream = connect().await;
        stream.write_all(&bad).await.unwrap();
        assert!(
            timeout(Duration::from_secs(1), stream.read_u8())
                .await
                .unwrap()
                .is_err()
        );
    }
    let mut peer = Peer::connect(connect().await, preamble("terminal-only")).await;
    let snapshot = peer.request("/v1/snapshot", None, 200).await;
    let health = peer.request("/v1/health", None, 200).await;
    for value in [&snapshot, &health] {
        assert_eq!(value["alwaysOn"], true);
        assert_eq!(value["hostId"], "host_test");
        assert_eq!(value["minCompatibleProtocol"], 1);
        assert_eq!(value["protocol"], 1);
    }
    assert_eq!(
        snapshot["capabilities"],
        json!([
            "mobile:sessions",
            "mobile:health",
            "mobile:server-info",
            "mobile:terminal-stream"
        ])
    );
    assert_eq!(
        snapshot["workspace"]["sessions"],
        json!([{"id":"local"},{"id":"shell:live","state":"running"}])
    );
    assert_eq!(snapshot["workspace"]["tasks"], json!([]));
    assert_eq!(snapshot["workspace"]["bots"], json!([]));
    assert!(snapshot["workspace"].get("inbox").is_none());
    peer.request(
        "/v1/command",
        Some(json!({"command":"mobile:bot-snapshot"})),
        404,
    )
    .await;
    peer.request("/v1/pair", Some(json!({})), 404).await;
    let mut readonly = Peer::connect(connect().await, preamble("read-only")).await;
    readonly
        .request("/v1/terminal/write", Some(json!({"data":"echo x"})), 403)
        .await;
    let snapshot = readonly.request("/v1/snapshot", None, 200).await;
    assert!(!snapshot["capabilities"].to_string().contains("terminal"));
    let mut wrong = preamble("full-control");
    wrong.host_id = "different".into();
    Peer::connect(connect().await, wrong)
        .await
        .request("/v1/snapshot", None, 401)
        .await;

    timeout(Duration::from_secs(2), async {
        peer.websocket("term1", 0).await;
        peer.websocket("term2", 0).await;
        let first = subscriptions.recv().await.unwrap();
        let second = subscriptions.recv().await.unwrap();
        assert!(!first.is_closed() && !second.is_closed());
        drop(peer);
        tokio::join!(first.closed(), second.closed());
    })
    .await
    .expect("dropping one tunnel immediately cancels both idle WebSockets");
    readonly.request("/v1/health", None, 200).await;
    stop.send_replace(true);
    if let Some(task) = task {
        task.await.unwrap().unwrap();
    }
}

#[tokio::test]
async fn uplink_scopes_limit_even_a_permissive_desktop_adapter() {
    use elo_mobile::firewall;
    let (tx, _) = mpsc::channel(1);
    // Default configuration exercises the per-connection UDS restriction
    // independently of the legacy server flag.
    let server = MobileServer::new(
        ServerConfig::default(),
        Arc::new(AuthService::new(Arc::new(
            DeviceStore::in_memory().unwrap(),
        ))),
        Arc::new(Backend(tx)),
    );
    for scope in ["full-control", "read-only", "terminal-only"] {
        let mut peer = Peer::connect(uplink::connected_pair(server.clone()), preamble(scope)).await;
        let snapshot = peer.request("/v1/snapshot", None, 200).await;
        let caps = snapshot["capabilities"].as_array().unwrap();
        for cmd in firewall::commands() {
            let expected = matches!(
                cmd.name(),
                "remote-directory:list"
                    | "remote-files:search"
                    | "remote-file:read"
                    | "remote-file:write"
                    | "remote-git:inspect"
                    | "remote-git-diff:read"
                    | "remote-git:stage"
                    | "remote-git:discard"
                    | "remote-git:commit"
                    | "remote-git:checkout"
                    | "remote-git:branches"
                    | "remote-git-commit:read"
                    | "remote-chat:list"
                    | "remote-chat:models"
                    | "remote-chat:snapshot"
                    | "remote-chat:create"
                    | "remote-chat:send"
                    | "remote-chat:answer"
                    | "remote-chat:stop"
                    | "remote-chat:options"
                    | "remote-chat:rename"
                    | "remote-chat:archive"
                    | "remote-chat:delete"
                    | "remote-chat:recover"
                    | "remote-chat:runtime-settings"
                    | "remote-chat:import"
                    | "mobile:agent-history"
                    | "mobile:inbox"
                    | "mobile:inbox-action"
                    | "mobile:session-title-set"
                    | "mobile:session-start"
                    | "mobile:session-resume"
                    | "mobile:session-chat"
                    | "mobile:session-chat-send"
                    | "mobile:session-chat-prompt"
                    | "mobile:session-chat-answer"
                    | "mobile:approvals"
                    | "mobile:approval-resolve"
                    | "mobile:session-approval"
                    | "mobile:session-approval-decide"
            ) && scope != "terminal-only"
                && (scope != "read-only" || cmd.is_read());
            assert_eq!(
                caps.contains(&json!(cmd.name())),
                expected,
                "{scope} {}",
                cmd.name()
            );
        }
        for name in [
            "task:create",
            "mobile:task-read",
            "mobile:bot-items",
            "mobile:knowledge-status",
            "stage:create",
            "mobile:autopilot-summary",
            "mobile:hosts",
            "structured-chat:list",
        ] {
            peer.request("/v1/commands", Some(json!({"command":name})), 404)
                .await;
        }
        peer.request("/v1/guest/links", None, 404).await;
        if scope == "terminal-only" {
            for name in ["mobile:agent-history", "mobile:inbox", "remote-chat:list"] {
                peer.request("/v1/command", Some(json!({"command":name})), 404)
                    .await;
            }
        }
        if scope != "full-control" {
            for name in [
                "remote-file:write",
                "remote-git:stage",
                "remote-git:discard",
                "remote-git:commit",
                "remote-git:checkout",
                "remote-chat:answer",
                "remote-chat:import",
                "mobile:session-start",
                "mobile:inbox-action",
                "mobile:session-title-set",
                "mobile:session-resume",
                "mobile:session-chat-send",
                "mobile:approval-resolve",
                "mobile:session-approval-decide",
            ] {
                peer.request(
                    "/v1/command",
                    Some(json!({"command":name})),
                    if scope == "read-only" { 403 } else { 404 },
                )
                .await;
            }
        }
    }
}

#[tokio::test]
async fn host_features_require_handler_support() {
    struct Empty;
    impl MobileHandlers for Empty {}
    let server = MobileServer::new(
        ServerConfig {
            uplink_tier_t_only: true,
            ..Default::default()
        },
        Arc::new(AuthService::new(Arc::new(
            DeviceStore::in_memory().unwrap(),
        ))),
        Arc::new(Empty),
    );
    let mut peer = Peer::connect(uplink::connected_pair(server), preamble("full-control")).await;
    assert_eq!(
        peer.request("/v1/snapshot", None, 200).await["capabilities"],
        json!(["mobile:events"])
    );
    for name in ["remote-file:read", "mobile:sessions", "mobile:session-chat"] {
        peer.request("/v1/command", Some(json!({"command":name})), 404)
            .await;
    }
}
