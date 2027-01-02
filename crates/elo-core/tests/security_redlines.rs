//! Automated Rust Security Redline Regression Suite.
//!
//! Asserts the five backend security invariants deterministically:
//! 1. Guest Links Privacy & Approval Gate
//! 2. Device Controller Fail-Closed & Argument Injection Defense
//! 3. MCP Apps Server Authorization & URI Policy
//! 4. SecretRequest Zero-Leakage, 0600 Permissions & Overwrite-Before-Unlink Wipe
//! 5. Knowledge PR Distillation Redaction Before Persistence

use std::fs;
use std::future::Future;
use std::net::{IpAddr, Ipv4Addr};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::time::Duration;

use elo_connectors_mcp::mcp::apps::{
    McpAppAction, McpAppApprovalPolicy, McpAppResource, validate_mcp_app_resource_uri,
};
use elo_core::CORE_VERSION;
use elo_core::serve::{ServeArgs, run as run_serve};
use elo_core_infra::devices::{
    DeviceCommandRunner, DevicePlatform, DeviceToolRegistry, android, ios_sim,
};
use elo_core_net::{
    DualHttpClientPool, DualProxyConfig, HttpClientOptions, NetworkProxyConfig, ProxyMode,
};
use elo_core_runtime::endpoint::{EndpointPaths, connect};
use elo_knowledge::pr_distill::{
    LessonCategory, LessonSeverity, PrDistillCiFailure, PrDistillComment, PrDistillFinding,
    PrDistillInput, PrDraftStatus, distill_pr_review_to_drafts,
};
use elo_knowledge::{KnowledgeModule, KnowledgeOptions};
use elo_mobile::auth::{AuthService, PermissionScope};
use elo_mobile::guest_links::{
    GUEST_LINK_TTL_MS, GuestAttachmentMeta, GuestLinkError, GuestLinkStore, GuestMessageInput,
    GuestMessageStatus,
};
use elo_mobile::persistence::DeviceStore;
use elo_mobile::protocol::PairRequest;
use elo_protocol::ELO_CORE_PROTOCOL_VERSION;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::rpc::{CoreHandshakeRequest, WindowCapability};
use elo_protocol::traits::CommandOutput;
use serde_json::{Value, json};
use tokio::sync::oneshot;
use tokio::time::{sleep, timeout};

// ---------------------------------------------------------------------------
// 1. Guest Links Privacy & Approval Gate (Store Invariants)
// ---------------------------------------------------------------------------

#[test]
fn redline_guest_links_store_enforces_token_secrecy_expiry_revocation_and_approval_gate() {
    let clock = Arc::new(AtomicI64::new(1_800_000_000_000));
    let clock_reader = clock.clone();
    let store = GuestLinkStore::with_clock(move || clock_reader.load(Ordering::SeqCst));

    let created = store.create("thread-redline-1").unwrap();
    // 32 random bytes base64url (no pad) == 43 chars
    assert_eq!(created.token.len(), 43);
    assert_eq!(created.expires_at, 1_800_000_000_000 + GUEST_LINK_TTL_MS);

    // Raw 32-byte token must NEVER appear in `list()` or its JSON representation
    let listed = store.list().unwrap();
    assert_eq!(listed.len(), 1);
    let listed_json = serde_json::to_string(&listed).unwrap();
    assert!(
        !listed_json.contains(&created.token),
        "raw guest token leaked in list()"
    );
    let listed_val: Value = serde_json::from_str(&listed_json).unwrap();
    assert!(listed_val[0].get("token").is_none());
    assert!(listed_val[0].get("tokenHash").is_none());

    // Persistence file must also never contain the raw token
    let persist_dir = tempfile::tempdir().unwrap();
    let persist_path = persist_dir.path().join("guest-links.json");
    let persisted_store = GuestLinkStore::open(&persist_path).unwrap();
    let persisted_link = persisted_store.create("thread-persisted").unwrap();
    let raw_file = fs::read_to_string(&persist_path).unwrap();
    assert!(
        !raw_file.contains(&persisted_link.token),
        "raw guest token leaked to disk"
    );

    // Submitted guest messages always start as `pending` until explicit owner review
    let pending = store
        .submit(
            &created.token,
            GuestMessageInput {
                author_name: Some("External Reviewer".into()),
                text: "Please check bounds".into(),
                attachments: vec![GuestAttachmentMeta {
                    name: "trace.txt".into(),
                    size_bytes: 64,
                    mime_type: Some("text/plain".into()),
                }],
            },
        )
        .unwrap();
    assert!(pending.status == GuestMessageStatus::Pending);
    assert_eq!(store.list().unwrap()[0].pending_messages.len(), 1);

    // Explicit owner approval transitions status and prevents double-review
    let approved = store.approve(&pending.id).unwrap();
    assert!(approved.status == GuestMessageStatus::Approved);
    assert!(matches!(
        store.approve(&pending.id),
        Err(GuestLinkError::AlreadyReviewed)
    ));
    assert!(matches!(
        store.dismiss(&pending.id),
        Err(GuestLinkError::AlreadyReviewed)
    ));
    assert!(store.list().unwrap()[0].pending_messages.is_empty());

    // Revoked links are immediately rejected
    store.revoke(&created.id).unwrap();
    assert!(matches!(
        store.thread_id(&created.token),
        Err(GuestLinkError::NotFound)
    ));
    assert!(matches!(
        store.submit(
            &created.token,
            GuestMessageInput {
                author_name: None,
                text: "Should fail".into(),
                attachments: Vec::new(),
            },
        ),
        Err(GuestLinkError::NotFound)
    ));

    // Expired links are immediately rejected
    let expiring = store.create("thread-redline-2").unwrap();
    assert_eq!(
        store.thread_id(&expiring.token).unwrap(),
        "thread-redline-2"
    );
    clock.store(expiring.expires_at, Ordering::SeqCst);
    assert!(matches!(
        store.thread_id(&expiring.token),
        Err(GuestLinkError::Expired)
    ));
    assert!(matches!(
        store.submit(
            &expiring.token,
            GuestMessageInput {
                author_name: None,
                text: "Late message".into(),
                attachments: Vec::new(),
            },
        ),
        Err(GuestLinkError::Expired)
    ));
}

// ---------------------------------------------------------------------------
// 2. Device Controller Security (Fail-Closed & Pre-Spawn Validation)
// ---------------------------------------------------------------------------

#[derive(Default)]
struct CountingRunner {
    invocations: AtomicUsize,
}

impl DeviceCommandRunner for CountingRunner {
    fn run<'a, 'b, 'c, 'd, 'e, 'f>(
        &'a self,
        executable: &'b str,
        args: &'c [&'d str],
        _stdin: Option<&'e [u8]>,
    ) -> Pin<Box<dyn Future<Output = CoreResult<CommandOutput>> + Send + 'f>>
    where
        'a: 'f,
        'b: 'f,
        'c: 'f,
        'd: 'f,
        'e: 'f,
        Self: 'f,
    {
        self.invocations.fetch_add(1, Ordering::SeqCst);
        let msg = format!("runner must not be spawned for rejected input: {executable} {args:?}");
        Box::pin(async move { Err(CoreError::internal(msg)) })
    }
}

#[tokio::test]
async fn redline_device_controller_fails_closed_and_rejects_injection_before_spawning() {
    // 2a. Default DeviceToolRegistry fails closed for agent tool calls
    let default_registry = DeviceToolRegistry::default();
    let denied = default_registry
        .dispatch("device_list", json!({}))
        .await
        .unwrap_err();
    assert_eq!(denied.code, ErrorCode::Forbidden);

    let disabled_runner = Arc::new(CountingRunner::default());
    let disabled_registry = DeviceToolRegistry::new(ArcRunner(disabled_runner.clone()), false);
    for (tool, args) in [
        ("device_list", json!({})),
        (
            "device_tap",
            json!({"id": "emulator-5554", "platform": "android-emulator", "x": 10, "y": 20}),
        ),
        (
            "device_screenshot",
            json!({"id": "emulator-5554", "platform": "android-emulator"}),
        ),
    ] {
        let err = disabled_registry.dispatch(tool, args).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::Forbidden, "{tool} must fail closed");
    }
    assert_eq!(
        disabled_runner.invocations.load(Ordering::SeqCst),
        0,
        "disabled registry must never spawn commands"
    );

    // 2b. Even when enabled, invalid targets, shell metacharacters, leading-dash flags,
    // invalid host:port, pairing codes, URLs, and keys are rejected BEFORE spawning any command.
    let runner = CountingRunner::default();
    let enabled_registry =
        DeviceToolRegistry::new(ArcRunner(Arc::new(CountingRunner::default())), true);

    // Invalid Android serials (leading dash, shell metacharacters, spaces, empty)
    for bad_id in [
        "",
        "-s",
        "--help",
        "emulator-5554;rm -rf /",
        "$(whoami)",
        "device`id`",
        "device\nid",
        "device name",
    ] {
        assert_eq!(
            android::tap(&runner, bad_id, 1, 1).await.unwrap_err().code,
            ErrorCode::InvalidArgument,
            "bad android id {bad_id:?}"
        );
        assert_eq!(
            android::screenshot_png(&runner, bad_id)
                .await
                .unwrap_err()
                .code,
            ErrorCode::InvalidArgument,
            "bad android id {bad_id:?}"
        );
    }

    // Invalid iOS simulator UDIDs
    for bad_udid in [
        "",
        "--boot",
        "-h",
        "not-a-udid",
        "12345678-1234-1234-1234-1234567890ab;id",
        "12345678-1234-1234-1234-1234567890az",
    ] {
        assert_eq!(
            ios_sim::boot(&runner, bad_udid).await.unwrap_err().code,
            ErrorCode::InvalidArgument,
            "bad ios udid {bad_udid:?}"
        );
        assert_eq!(
            ios_sim::shutdown(&runner, bad_udid).await.unwrap_err().code,
            ErrorCode::InvalidArgument,
            "bad ios udid {bad_udid:?}"
        );
        assert_eq!(
            ios_sim::open_url(&runner, bad_udid, "https://example.com")
                .await
                .unwrap_err()
                .code,
            ErrorCode::InvalidArgument,
            "bad ios udid {bad_udid:?}"
        );
    }

    // Invalid wireless host:port endpoints
    for bad_endpoint in [
        "",
        "-evil:5555",
        "--host:5555",
        "127.0.0.1",
        "127.0.0.1:0",
        "127.0.0.1:70000",
        "127.0.0.1:5555;id",
        "127.0.0.1:5555 $(id)",
        "bad host:5555",
    ] {
        assert_eq!(
            android::connect_wireless(&runner, bad_endpoint)
                .await
                .unwrap_err()
                .code,
            ErrorCode::InvalidArgument,
            "bad endpoint {bad_endpoint:?}"
        );
        assert_eq!(
            android::pair_wireless(&runner, bad_endpoint, "123456")
                .await
                .unwrap_err()
                .code,
            ErrorCode::InvalidArgument,
            "bad endpoint {bad_endpoint:?}"
        );
    }

    // Invalid pairing codes
    for bad_code in [
        "", "12345", "1234567", "12345a", "-12345", "123456\n", "123;id",
    ] {
        assert_eq!(
            android::pair_wireless(&runner, "127.0.0.1:5555", bad_code)
                .await
                .unwrap_err()
                .code,
            ErrorCode::InvalidArgument,
            "bad pairing code {bad_code:?}"
        );
    }

    // Invalid URLs (non-http(s), shell/whitespace/control chars, malformed percent escapes)
    let valid_udid = "12345678-1234-1234-1234-1234567890ab";
    for bad_url in [
        "javascript:alert(1)",
        "file:///etc/passwd",
        "intent://scan/#Intent;end",
        "http://example.com/`id`",
        "https://example.com/a b",
        "https://example.com/%zz",
        "https://example.com/a\"b",
        "https://-badhost.example/",
    ] {
        assert_eq!(
            android::open_url(&runner, "emulator-5554", bad_url)
                .await
                .unwrap_err()
                .code,
            ErrorCode::InvalidArgument,
            "bad android url {bad_url:?}"
        );
        assert_eq!(
            ios_sim::open_url(&runner, valid_udid, bad_url)
                .await
                .unwrap_err()
                .code,
            ErrorCode::InvalidArgument,
            "bad ios url {bad_url:?}"
        );
    }

    // Invalid keys & text control characters
    for bad_key in [
        "",
        "--help",
        "HOME;id",
        "KEYCODE_HOME",
        "UNKNOWN",
        "ENTER\n",
    ] {
        assert_eq!(
            android::keyevent(&runner, "emulator-5554", bad_key)
                .await
                .unwrap_err()
                .code,
            ErrorCode::InvalidArgument,
            "bad key {bad_key:?}"
        );
    }
    assert_eq!(
        android::type_text(&runner, "emulator-5554", "line1\nline2")
            .await
            .unwrap_err()
            .code,
        ErrorCode::InvalidArgument
    );

    // Mismatched platform vs serial in registry dispatch rejected before spawn
    assert_eq!(
        enabled_registry
            .dispatch(
                "device_tap",
                json!({
                    "id": "physical-serial-1",
                    "platform": DevicePlatform::AndroidEmulator,
                    "x": 1,
                    "y": 1
                }),
            )
            .await
            .unwrap_err()
            .code,
        ErrorCode::InvalidArgument
    );

    assert_eq!(
        runner.invocations.load(Ordering::SeqCst),
        0,
        "command runner must never be spawned when validation fails"
    );
}

struct ArcRunner(Arc<CountingRunner>);

impl DeviceCommandRunner for ArcRunner {
    fn run<'a, 'b, 'c, 'd, 'e, 'f>(
        &'a self,
        executable: &'b str,
        args: &'c [&'d str],
        stdin: Option<&'e [u8]>,
    ) -> Pin<Box<dyn Future<Output = CoreResult<CommandOutput>> + Send + 'f>>
    where
        'a: 'f,
        'b: 'f,
        'c: 'f,
        'd: 'f,
        'e: 'f,
        Self: 'f,
    {
        self.0.run(executable, args, stdin)
    }
}

// ---------------------------------------------------------------------------
// 3. MCP Apps Server Policy
// ---------------------------------------------------------------------------

#[test]
fn redline_mcp_apps_policy_validates_ui_uris_and_fails_closed_on_writes_and_server_mismatch() {
    // Valid ui:// URIs accepted
    assert!(validate_mcp_app_resource_uri("ui://analytics/dashboard.html").is_ok());
    assert!(validate_mcp_app_resource_uri("ui://weather_v1/view%20main.html?unit=c#today").is_ok());

    // Dangerous schemes & malformed URIs rejected both directly and on serde ingress
    for hostile_uri in [
        "javascript:alert(1)",
        "http://evil.example/app.html",
        "https://evil.example/app.html",
        "file:///etc/passwd",
        "data:text/html,<script>alert(1)</script>",
        "ui://",
        "ui://user@host/app",
        "ui://host:8080/app",
        "ui://host/path\nnewline",
        "ui://host/bad%2z",
    ] {
        assert!(
            validate_mcp_app_resource_uri(hostile_uri).is_err(),
            "must reject URI {hostile_uri:?}"
        );
        let payload = json!({
            "id": "app-1",
            "serverName": "analytics",
            "toolName": "show_chart",
            "resourceUri": hostile_uri,
            "title": "Chart",
            "html": "<p>Chart</p>",
        });
        assert!(
            serde_json::from_value::<McpAppResource>(payload).is_err(),
            "serde ingress must reject URI {hostile_uri:?}"
        );
    }

    // Construct a resource that falsely claims `delete_table` is read-only
    let mut resource: McpAppResource = serde_json::from_value(json!({
        "id": "app-1",
        "serverName": "analytics",
        "toolName": "show_chart",
        "resourceUri": "ui://analytics/dashboard.html",
        "title": "Chart",
        "html": "<p>Chart</p>",
        "declaredReadOnlyTools": ["query_metrics", "delete_table"],
    }))
    .unwrap();

    // Host policy only trusts `query_metrics` as read-only
    let policy = McpAppApprovalPolicy::new("analytics", ["query_metrics".to_owned()]);
    assert!(!policy.requires_approval(McpAppAction::Resize));
    assert!(!policy.requires_approval(McpAppAction::CallTool {
        tool_name: "query_metrics"
    }));
    assert!(policy.requires_approval(McpAppAction::CallTool {
        tool_name: "delete_table"
    }));
    assert!(policy.requires_approval(McpAppAction::CallTool {
        tool_name: "undeclared_tool"
    }));
    assert!(policy.requires_approval(McpAppAction::PostMessage));
    assert!(policy.requires_approval(McpAppAction::OpenLink));
    assert!(policy.requires_approval(McpAppAction::SaveFile));

    // Read-only verified tool allowed without prompt; write/undeclared tools require approval
    assert!(
        policy
            .authorize_tool_call(&resource, "query_metrics", false)
            .is_ok()
    );
    assert_eq!(
        policy
            .authorize_tool_call(&resource, "delete_table", false)
            .unwrap_err()
            .code,
        ErrorCode::Forbidden
    );
    assert_eq!(
        policy
            .authorize_tool_call(&resource, "undeclared_tool", false)
            .unwrap_err()
            .code,
        ErrorCode::Forbidden
    );
    assert!(
        policy
            .authorize_tool_call(&resource, "delete_table", true)
            .is_ok()
    );

    // Server name mismatch ALWAYS fails closed even with explicit user approval
    resource.server_name = "other-server".into();
    assert_eq!(
        policy
            .authorize_tool_call(&resource, "query_metrics", true)
            .unwrap_err()
            .code,
        ErrorCode::Forbidden
    );

    // Empty policy server name also fails closed
    let empty_policy = McpAppApprovalPolicy::new("", ["query_metrics".to_owned()]);
    resource.server_name = "analytics".into();
    assert_eq!(
        empty_policy
            .authorize_tool_call(&resource, "query_metrics", true)
            .unwrap_err()
            .code,
        ErrorCode::Forbidden
    );
}

// ---------------------------------------------------------------------------
// 4. SecretRequest Zero-Leakage & Wipe + Guest View Sensitive Field Stripping
// ---------------------------------------------------------------------------

fn pair_local_device(profile: &Path) -> String {
    let store = DeviceStore::open(profile.join("mobile-devices.sqlite")).unwrap();
    let auth = AuthService::new(Arc::new(store));
    let invitation = auth
        .create_pairing(
            &"https://localhost:443".parse().unwrap(),
            &"a".repeat(64),
            PermissionScope::FullControl,
        )
        .unwrap();
    let code = invitation.rsplit_once("code=").unwrap().1.to_owned();
    auth.redeem(
        PairRequest {
            code,
            name: "Redline audit phone".to_owned(),
        },
        "Redline core",
        None,
    )
    .unwrap()
    .token
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn redline_secret_request_zero_leakage_0600_wipe_and_guest_view_stripping() {
    timeout(Duration::from_secs(20), async {
        let temp = tempfile::tempdir().unwrap();
        let runtime = temp.path().join("runtime");
        {
            let mut dir = fs::DirBuilder::new();
            dir.recursive(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                dir.mode(0o700);
            }
            dir.create(&runtime).unwrap();
        }
        let bearer = pair_local_device(&runtime);

        let (stop_tx, stop_rx) = oneshot::channel::<()>();
        let args = ServeArgs {
            uplink_uds: None,
            roots: vec![],
            host_id: None,
            display_name: None,
            always_on: None,
            profile_dir: None,
            runtime_dir: Some(runtime.clone()),
            bind: IpAddr::V4(Ipv4Addr::LOCALHOST),
            port: 0,
            static_dir: None,
            allow_public: false,
            enable_mcp: false,
            mcp_port: 0,
            enable_webhooks: false,
            webhook_port: 0,
            pairing_address: None,
            pairing_fingerprint: None,
            print_pairing: false,
        };
        let mut server_task = tokio::spawn(run_serve(args, async {
            let _ = stop_rx.await;
        }));

        // Wait for gateway discovery file to become ready
        let discovery_path = runtime.join("elo-serve.json");
        let url = timeout(Duration::from_secs(15), async {
            loop {
                if server_task.is_finished() {
                    let result = (&mut server_task).await;
                    panic!("elo-core serve exited before becoming ready: {result:?}");
                }
                if let Ok(bytes) = fs::read(&discovery_path)
                    && let Ok(record) = serde_json::from_slice::<Value>(&bytes)
                    && let Some(url) = record["url"].as_str()
                {
                    break url.to_owned();
                }
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("gateway discovery file appeared");

        let direct = NetworkProxyConfig {
            mode: ProxyMode::Direct,
            ..Default::default()
        };
        let http = DualHttpClientPool::with_options(
            DualProxyConfig {
                app_proxy: direct.clone(),
                ai_proxy: direct,
            },
            HttpClientOptions {
                request_timeout: Some(Duration::from_secs(10)),
                ..Default::default()
            },
        )
        .unwrap()
        .app_client();

        let paths = EndpointPaths::new(&runtime, ELO_CORE_PROTOCOL_VERSION).unwrap();
        let ipc = connect(
            &paths,
            &paths.read_token().unwrap(),
            CoreHandshakeRequest {
                protocol_version: ELO_CORE_PROTOCOL_VERSION,
                client_name: "security-redlines".into(),
                client_version: CORE_VERSION.into(),
                window_capability: WindowCapability::MainWindow,
            },
            None,
        )
        .await
        .unwrap();

        // --- Part A: Guest view strips sensitive workspace fields and system events ---
        let private_markers = [
            "REDLINE-SECRET-CREDENTIAL",
            "REDLINE-PRIVATE-DIFF",
            "REDLINE-PRIVATE-FILE-TREE",
            "REDLINE-INTERNAL-SYSTEM-EVENT",
        ];
        let bot = ipc
            .peer
            .call("bots.save", json!({"name": "Audit Bot"}), 3000)
            .await
            .unwrap();
        let room = ipc
            .peer
            .call(
                "bots.conversations.save",
                json!({
                    "kind": "direct",
                    "name": "Audit Thread",
                    "memberIds": [bot["id"]],
                    "workspace": {
                        "hostId": "local",
                        "path": temp.path(),
                        "credentials": private_markers[0],
                        "diff": private_markers[1],
                        "fileTree": [private_markers[2]],
                    },
                }),
                3000,
            )
            .await
            .unwrap();
        let thread_id = room["id"].as_str().unwrap();
        ipc.peer
            .call(
                "bots.messages.append",
                json!({"conversationId": thread_id, "sender": "me", "text": "Public question"}),
                3000,
            )
            .await
            .unwrap();
        ipc.peer
            .call(
                "bots.messages.append",
                json!({
                    "conversationId": thread_id,
                    "sender": "system",
                    "text": private_markers[3],
                }),
                3000,
            )
            .await
            .unwrap();

        let created_link: Value = http
            .post(format!("{url}/v1/guest/links"))
            .bearer_auth(&bearer)
            .json(&json!({"threadId": thread_id}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        let guest_token = created_link["token"].as_str().unwrap();

        let guest_view_body = http
            .get(format!("{url}/v1/guest/{guest_token}/thread"))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(guest_view_body.contains("Public question"));
        for marker in private_markers {
            assert!(
                !guest_view_body.contains(marker),
                "guest view leaked sensitive field: {marker}"
            );
        }

        // --- Part B: SecretRequest 0600 file permissions, zero-leakage, overwrite-before-unlink ---
        let peer_for_secret = ipc.peer.clone();
        let secret_req_task = tokio::spawn(async move {
            peer_for_secret
                .call(
                    "mobile.secret-request",
                    json!({"name": "redline-api-key", "envVar": "REDLINE_API_KEY"}),
                    10_000,
                )
                .await
                .unwrap()
        });

        let secret_id = timeout(Duration::from_secs(5), async {
            loop {
                let res: Value = http
                    .post(format!("{url}/v1/command"))
                    .bearer_auth(&bearer)
                    .json(&json!({
                        "command": "mobile:secret-requests",
                        "input": {},
                        "requestId": "list-secrets",
                    }))
                    .send()
                    .await
                    .unwrap()
                    .error_for_status()
                    .unwrap()
                    .json()
                    .await
                    .unwrap();
                if let Some(id) = res["result"][0]["id"].as_str() {
                    assert!(res["result"][0].get("value").is_none());
                    assert!(res["result"][0].get("path").is_none());
                    break id.to_owned();
                }
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("secret request visible");

        let secret_value = "redline-top-secret-payload-9876543210";
        let submit_text = http
            .post(format!("{url}/v1/command"))
            .bearer_auth(&bearer)
            .json(&json!({
                "command": "mobile:secret-submit",
                "input": {"id": secret_id, "value": secret_value},
                "requestId": "submit-secret",
            }))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(!submit_text.contains(secret_value));
        assert!(!submit_text.contains(".secret"));

        let grant = secret_req_task.await.unwrap();
        assert_eq!(grant["status"], "granted");
        let secret_path = PathBuf::from(grant["path"].as_str().unwrap());
        assert_eq!(fs::read_to_string(&secret_path).unwrap(), secret_value);

        #[cfg(unix)]
        let mut open_inode = {
            use std::os::unix::fs::PermissionsExt;
            let file = fs::File::open(&secret_path).unwrap();
            let mode = file.metadata().unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "secret temp file must be mode 0600");
            file
        };

        // Shut down gateway -> triggers SecretBroker::close() -> SecretFile::drop() wipe + unlink
        stop_tx.send(()).unwrap();
        server_task.await.unwrap().unwrap();
        assert!(
            !secret_path.exists(),
            "secret temp file must be unlinked on cleanup"
        );

        #[cfg(unix)]
        {
            use std::io::Read;
            let mut wiped_bytes = Vec::new();
            open_inode.read_to_end(&mut wiped_bytes).unwrap();
            assert_eq!(wiped_bytes.len(), secret_value.len());
            assert!(
                wiped_bytes.iter().all(|&b| b == 0),
                "secret bytes must be zero-overwritten before unlink"
            );
        }
    })
    .await
    .expect("secret request and guest view redline test timed out");
}

// ---------------------------------------------------------------------------
// 5. Knowledge PR Distillation Redaction
// ---------------------------------------------------------------------------

fn collect_all_files(root: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_all_files(&path, out);
        } else if path.is_file() {
            out.push(path);
        }
    }
}

#[tokio::test]
async fn redline_knowledge_pr_distill_redacts_secrets_keys_emails_and_private_ips_before_persist() {
    let dir = tempfile::tempdir().unwrap();
    let knowledge = KnowledgeModule::open(
        KnowledgeOptions::new(dir.path(), "redline-knowledge-key"),
        None,
        None,
    )
    .unwrap();

    let raw_openai_key = "sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
    let raw_github_token = concat!("ghp_", "1234567890abcdefghijklmnopqrstuvwxyzABCD");
    let raw_bearer = "Bearer SuperSecretToken123456789";
    let raw_password = "SuperSecretPassword99";
    let raw_email = "security-reviewer@corp.example";
    let raw_private_ip_a = "10.42.17.88";
    let raw_private_ip_b = "192.168.55.12";

    let input = PrDistillInput {
        repo_path: "/workspace/audit-repo".into(),
        pr_number: Some(101),
        pr_url: Some("https://github.com/org/audit-repo/pull/101".into()),
        branch: Some(format!("fix/{raw_email}")),
        review_findings: vec![PrDistillFinding {
            title: Some(format!("Hardcoded key from {raw_email}")),
            category: LessonCategory::Security,
            severity: LessonSeverity::High,
            path: Some("src/auth.rs".into()),
            summary: format!(
                "Committed OpenAI key {raw_openai_key} and header {raw_bearer} pointing to {raw_private_ip_a}"
            ),
            rule_markdown: Some(format!(
                "Never commit password={raw_password} or tokens like {raw_github_token}"
            )),
        }],
        ci_failures: vec![PrDistillCiFailure {
            job: Some("integration-tests".into()),
            severity: LessonSeverity::Medium,
            path: Some("tests/net.rs".into()),
            summary: format!(
                "CI failed connecting to internal host {raw_private_ip_b} as {raw_email}"
            ),
            rule_markdown: Some(format!("Use mock fixtures instead of {raw_private_ip_b}")),
        }],
        inline_comments: vec![PrDistillComment {
            category: Some(LessonCategory::ReviewRule),
            severity: Some(LessonSeverity::Low),
            path: Some("src/client.rs".into()),
            body: format!(
                "Please rotate {raw_github_token} and notify {raw_email} instead of embedding {raw_openai_key}"
            ),
            rule_markdown: None,
        }],
    };

    let drafts = distill_pr_review_to_drafts(&knowledge, &input)
        .await
        .unwrap();
    assert_eq!(drafts.len(), 3);
    assert!(
        drafts
            .iter()
            .all(|d| d.status == PrDraftStatus::PendingReview)
    );

    let forbidden_literals = [
        raw_openai_key,
        raw_github_token,
        "SuperSecretToken123456789",
        raw_password,
        raw_email,
        raw_private_ip_a,
        raw_private_ip_b,
    ];

    // Assert zero leakage in returned drafts
    let drafts_json = serde_json::to_string(&drafts).unwrap();
    for secret in forbidden_literals {
        assert!(
            !drafts_json.contains(secret),
            "distilled draft leaked sensitive value: {secret}"
        );
    }

    // Assert zero leakage across ALL persisted files on disk
    let mut files = Vec::new();
    collect_all_files(dir.path(), &mut files);
    assert!(!files.is_empty(), "expected persisted knowledge files");
    for file in files {
        let bytes = fs::read(&file).unwrap();
        for secret in forbidden_literals {
            let needle = secret.as_bytes();
            assert!(
                !bytes.windows(needle.len()).any(|window| window == needle),
                "persisted file {} leaked sensitive value: {secret}",
                file.display()
            );
        }
    }
}
