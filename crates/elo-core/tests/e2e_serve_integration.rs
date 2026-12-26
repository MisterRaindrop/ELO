use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use elo_core_net::{
    DualHttpClientPool, DualProxyConfig, HttpClientOptions, NetworkProxyConfig, ProxyMode,
};
use elo_core_runtime::endpoint::{EndpointPaths, RpcPeer, connect};
use elo_protocol::ELO_CORE_PROTOCOL_VERSION;
use elo_protocol::rpc::{CoreHandshakeRequest, WindowCapability};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::time::{sleep, timeout};

const INDEX: &str = "<!doctype html><title>Web Remote</title><div id=\"root\"></div>";
const OWNER_LINKS: &str = "/v1/guest/links";

struct Gateway {
    url: String,
    http: DualHttpClientPool,
}

impl Gateway {
    async fn request(
        &self,
        method: &str,
        path: &str,
        bearer: Option<&str>,
        input: Option<Value>,
        expected_status: u16,
    ) -> String {
        let mut request = self
            .http
            .app_client()
            .request(method.parse().unwrap(), format!("{}{path}", self.url));
        if let Some(token) = bearer {
            request = request.bearer_auth(token);
        }
        if let Some(input) = input {
            request = request.json(&input);
        }
        let response = request.send().await.unwrap();
        // Guest paths contain a token. Keep paths and response bodies out of diagnostics.
        assert_eq!(
            response.status().as_u16(),
            expected_status,
            "{method} request"
        );
        response.text().await.unwrap()
    }

    async fn command(&self, bearer: &str, name: &str, input: Value, request_id: &str) -> Value {
        let body = self
            .request(
                "POST",
                "/v1/command",
                Some(bearer),
                Some(json!({"command": name, "input": input, "requestId": request_id})),
                200,
            )
            .await;
        let response: Value = serde_json::from_str(&body).unwrap();
        response
            .get("result")
            .expect("mobile command result")
            .clone()
    }
}

async fn start_server(root: &Path, runtime: &Path) -> (Child, Gateway, Value) {
    let web = root.join("web-remote");
    fs::create_dir(&web).unwrap();
    fs::write(web.join("index.html"), INDEX).unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_elo-core"))
        .args(["serve", "--bind", "127.0.0.1", "--port", "0"])
        .arg("--runtime-dir")
        .arg(runtime)
        .arg("--static-dir")
        .arg(&web)
        .arg("--print-pairing")
        .env("GIT_CONFIG_GLOBAL", root.join("empty-gitconfig"))
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()
        .unwrap();

    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let line = lines.next_line().await.unwrap().expect("pairing on stdout");
    let invitation: Value = serde_json::from_str(&line).unwrap();
    let url = text(&invitation["url"]).to_owned();
    let record: Value =
        serde_json::from_slice(&fs::read(runtime.join("elo-serve.json")).unwrap()).unwrap();
    assert_eq!(record["pid"].as_u64(), child.id().map(u64::from));
    assert_eq!(record["bind"], "127.0.0.1");
    assert_eq!(record["url"], url);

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
    .unwrap();
    (child, Gateway { url, http }, invitation)
}

fn text(value: &Value) -> &str {
    value
        .as_str()
        .filter(|s| !s.is_empty())
        .expect("nonempty JSON string")
}

async fn git(repo: &Path, args: &[&str]) {
    let output = Command::new("git")
        .args(args)
        .current_dir(repo)
        .env(
            "GIT_CONFIG_GLOBAL",
            repo.parent().unwrap().join("empty-gitconfig"),
        )
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .await
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

async fn checkpoints(gateway: &Gateway, bearer: &str, repo: &Path) {
    fs::create_dir(repo).unwrap();
    git(repo, &["init", "--quiet", "--template="]).await;
    fs::write(repo.join("app.txt"), "original\n").unwrap();
    fs::write(repo.join(".gitignore"), "*.log\n").unwrap();
    git(repo, &["add", "app.txt", ".gitignore"]).await;
    git(
        repo,
        &[
            "-c",
            "user.name=Smoke Test",
            "-c",
            "user.email=smoke@example.test",
            "commit",
            "-qm",
            "Initial files",
        ],
    )
    .await;

    let scope = json!({"hostId": "local", "directory": repo, "sessionId": "serve-e2e"});
    let created = gateway
        .command(bearer, "mobile:checkpoint-create", scope.clone(), "create")
        .await;
    let checkpoint = &created["checkpoint"];
    let target = json!({"checkpointId": text(&checkpoint["id"])});

    fs::write(repo.join("app.txt"), "changed\n").unwrap();
    fs::write(repo.join("agent-temp.txt"), "agent output\n").unwrap();
    fs::write(repo.join("debug.log"), "keep this log\n").unwrap();
    let list = gateway
        .command(bearer, "mobile:checkpoint-list", scope.clone(), "list")
        .await;
    assert_eq!(list["checkpoints"], json!([checkpoint]));
    let diff = gateway
        .command(bearer, "mobile:checkpoint-diff", target.clone(), "diff")
        .await;
    assert_eq!(diff["checkpoint"], *checkpoint);
    assert_eq!(diff["filesChanged"], 2);
    let patch = text(&diff["diff"]);
    for change in ["-original", "+changed", "agent-temp.txt", "+agent output"] {
        assert!(
            patch.contains(change),
            "checkpoint diff is missing {change}"
        );
    }
    assert!(!patch.contains("debug.log"));

    let restored = gateway
        .command(bearer, "mobile:checkpoint-restore", target, "restore")
        .await;
    assert_eq!(restored["restored"], *checkpoint);
    let safety_backup = &restored["safetyBackup"];
    assert_ne!(text(&safety_backup["id"]), text(&checkpoint["id"]));
    assert_ne!(
        text(&safety_backup["treeHash"]),
        text(&checkpoint["treeHash"])
    );
    assert_eq!(fs::read(repo.join("app.txt")).unwrap(), b"original\n");
    assert!(!repo.join("agent-temp.txt").try_exists().unwrap());
    assert_eq!(
        fs::read(repo.join("debug.log")).unwrap(),
        b"keep this log\n"
    );
    let list = gateway
        .command(
            bearer,
            "mobile:checkpoint-list",
            scope,
            "list-after-restore",
        )
        .await;
    assert_eq!(list["checkpoints"], json!([safety_backup, checkpoint]));
}

async fn guest_links(gateway: &Gateway, bearer: &str, peer: &RpcPeer, repo: &Path) {
    const PRIVATE: [&str; 4] = [
        "fixture-credential",
        "fixture-diff",
        "fixture-file",
        "fixture-system-event",
    ];
    let snapshot_request = || {
        gateway
            .http
            .app_client()
            .get(format!("{}/v1/snapshot", gateway.url))
            .bearer_auth(bearer)
    };
    let before = snapshot_request().send().await.unwrap();
    assert_eq!(before.status().as_u16(), 200);
    let validator = before.headers()["etag"].clone();
    let unchanged = snapshot_request()
        .header("If-None-Match", &validator)
        .send()
        .await
        .unwrap();
    assert_eq!(unchanged.status().as_u16(), 304);
    let bot = peer
        .call("bots.save", json!({"name": "Fixture bot"}), 3000)
        .await
        .unwrap();
    let room = peer
        .call(
            "bots.conversations.save",
            json!({
                "kind": "direct", "name": "Fixture discussion", "memberIds": [bot["id"]],
                "workspace": {
                    "hostId": "local", "path": repo, "credentials": PRIVATE[0],
                    "diff": PRIVATE[1], "fileTree": [PRIVATE[2]],
                },
            }),
            3000,
        )
        .await
        .unwrap();
    let thread_id = text(&room["id"]);
    let mut expected_messages = Vec::new();
    for (sender, author, message) in [
        ("me", "user", "Review this change"),
        ("bot", "bot", "Ready for review"),
        ("system", "system", PRIVATE[3]),
    ] {
        let sender_bot_id = (sender == "bot").then_some(&bot["id"]);
        let saved = peer
            .call(
                "bots.messages.append",
                json!({
                    "conversationId": thread_id, "sender": sender,
                    "senderBotId": sender_bot_id, "text": message,
                }),
                3000,
            )
            .await
            .unwrap();
        if author != "system" {
            expected_messages.push(json!({"id": saved["id"], "author": author, "text": message}));
        }
    }

    let changed = snapshot_request()
        .header("If-None-Match", &validator)
        .send()
        .await
        .unwrap();
    assert_eq!(changed.status().as_u16(), 200);
    assert_ne!(changed.headers()["etag"], validator);
    let owner_snapshot = changed.text().await.unwrap();
    for fixture in PRIVATE {
        assert!(
            owner_snapshot.contains(fixture),
            "private fixture missing from owner snapshot"
        );
    }
    let snapshot: Value = serde_json::from_str(&owner_snapshot).unwrap();
    for message in &mut expected_messages {
        let record = snapshot["workspace"]["messages"]
            .as_array()
            .unwrap()
            .iter()
            .find(|record| record["id"] == message["id"])
            .unwrap();
        assert!(record["createdAt"].as_f64().unwrap() > 0.0);
        message["createdAt"] = record["createdAt"].clone();
    }

    let created: Value = serde_json::from_str(
        &gateway
            .request(
                "POST",
                OWNER_LINKS,
                Some(bearer),
                Some(json!({"threadId": thread_id})),
                201,
            )
            .await,
    )
    .unwrap();
    let link_id = text(&created["id"]);
    let token = text(&created["token"]);
    assert_eq!(token.len(), 43);
    assert_eq!(created["sharePath"], format!("/guest/{token}"));
    let expires = created["expiresAt"].as_i64().unwrap();
    let thread = format!("/v1/guest/{token}/thread");
    let view = gateway.request("GET", &thread, None, None, 200).await;
    for fixture in PRIVATE {
        assert!(
            !view.contains(fixture),
            "guest transcript exposed private data"
        );
    }
    assert_eq!(
        serde_json::from_str::<Value>(&view).unwrap(),
        json!({
            "threadId": thread_id, "title": "Fixture discussion", "expiresAt": expires,
            "messages": expected_messages, "pendingCount": 0,
        })
    );

    let send_message = async |message| {
        let response = gateway
            .request(
                "POST",
                &format!("/v1/guest/{token}/message"),
                None,
                Some(json!({"authorName": "Guest reviewer", "text": message})),
                202,
            )
            .await;
        let pending: Value = serde_json::from_str(&response).unwrap();
        assert_eq!(pending["status"], "pending");
        assert_eq!(pending["threadId"], thread_id);
        assert_eq!(pending["linkId"], link_id);
        assert_eq!(pending["text"], message);
        pending
    };
    let first = send_message("Please keep this feedback").await;
    let second = send_message("Please discard this note").await;

    let list_links = async || {
        let body = gateway
            .request("GET", OWNER_LINKS, Some(bearer), None, 200)
            .await;
        assert!(
            !body.contains(token),
            "owner list exposed the raw guest token"
        );
        let links: Value = serde_json::from_str(&body).unwrap();
        links
    };
    let listed = list_links().await;
    assert_eq!(listed.as_array().unwrap().len(), 1);
    let listed = &listed[0];
    assert_eq!(listed["id"], link_id);
    assert_eq!(listed["threadId"], thread_id);
    assert_eq!(listed["expiresAt"], expires);
    assert_eq!(
        expires - listed["createdAt"].as_i64().unwrap(),
        24 * 60 * 60 * 1000
    );
    assert!(listed.get("token").is_none() && listed.get("tokenHash").is_none());
    assert_eq!(listed["pendingMessages"], json!([first, second]));

    for (message, action, status) in [
        (&first, "approve", "approved"),
        (&second, "dismiss", "dismissed"),
    ] {
        let response = gateway
            .request(
                "POST",
                &format!("/v1/guest/messages/{}/{action}", text(&message["id"])),
                Some(bearer),
                None,
                200,
            )
            .await;
        let mut expected = message.clone();
        expected["status"] = json!(status);
        assert_eq!(serde_json::from_str::<Value>(&response).unwrap(), expected);
    }
    assert_eq!(list_links().await[0]["pendingMessages"], json!([]));
    assert!(
        gateway
            .request(
                "DELETE",
                &format!("{OWNER_LINKS}/{link_id}"),
                Some(bearer),
                None,
                204
            )
            .await
            .is_empty()
    );
    // The gateway returns 404 for revoked tokens and 410 for expired tokens.
    gateway.request("GET", &thread, None, None, 404).await;
    assert_eq!(list_links().await, json!([]));
}

async fn secret_cleanup(
    gateway: &Gateway,
    bearer: &str,
    peer: &RpcPeer,
    child: &mut Child,
    runtime: &Path,
) {
    let caller = peer.clone();
    let grant = tokio::spawn(async move {
        caller
            .call(
                "mobile.secret-request",
                json!({"name": "Fixture API key", "envVar": "FIXTURE_API_KEY"}),
                10_000,
            )
            .await
            .unwrap()
    });
    let id = timeout(Duration::from_secs(5), async {
        loop {
            let pending = gateway
                .command(bearer, "mobile:secret-requests", json!({}), "pending")
                .await;
            if let Some(id) = pending[0]["id"].as_str() {
                assert_eq!(pending[0]["name"], "Fixture API key");
                assert_eq!(pending[0]["delivery"], "file");
                assert!(pending[0].get("value").is_none() && pending[0].get("path").is_none());
                break id.to_owned();
            }
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("secret request became visible");
    let secret_marker = "fixture-secret-bytes";
    let secret = secret_marker.repeat(300);
    let response = gateway.request(
        "POST",
        "/v1/command",
        Some(bearer),
        Some(json!({"command": "mobile:secret-submit", "input": {"id": id, "value": secret}, "requestId": "submit"})),
        200,
    ).await;
    assert!(!response.contains(secret_marker));
    assert!(!response.contains("ephemeral-secrets"));
    assert_eq!(
        serde_json::from_str::<Value>(&response).unwrap()["result"],
        json!({"resolved": true})
    );
    assert_eq!(
        gateway
            .command(bearer, "mobile:secret-requests", json!({}), "after-submit")
            .await,
        json!([])
    );

    let grant = grant.await.unwrap();
    assert_eq!(grant["status"], "granted");
    assert_eq!(grant["envVar"], "FIXTURE_API_KEY");
    let path = PathBuf::from(text(&grant["path"]));
    assert_eq!(path.parent().unwrap(), runtime.join("ephemeral-secrets"));
    assert!(
        fs::read(&path).unwrap() == secret.as_bytes(),
        "granted file must match the submitted bytes"
    );
    #[cfg(unix)]
    let mut open_file = {
        use std::os::unix::fs::PermissionsExt;
        let file = fs::File::open(&path).unwrap();
        assert_eq!(file.metadata().unwrap().permissions().mode() & 0o777, 0o600);
        file
    };

    peer.call("core.retire", Value::Null, 3000).await.unwrap();
    assert!(child.wait().await.unwrap().success());
    assert!(!path.try_exists().unwrap());
    assert!(!runtime.join("elo-serve.json").try_exists().unwrap());
    #[cfg(unix)]
    {
        // The open descriptor still references the inode after unlink.
        use std::io::Read;
        let mut bytes = Vec::new();
        open_file.read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes.len(), secret.len());
        assert!(
            bytes.iter().all(|&byte| byte == 0),
            "secret file was not overwritten"
        );
    }
}

#[tokio::test]
async fn serve_binary_exercises_web_remote_pairing_checkpoints_guest_links_and_secrets() {
    timeout(Duration::from_secs(60), async {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let runtime = root.join("runtime");
        let repo = root.join("repo");
        let (mut child, gateway, invitation) = start_server(&root, &runtime).await;

        for page in ["/", "/guest/any-token"] {
            assert_eq!(gateway.request("GET", page, None, None, 200).await, INDEX);
        }
        gateway.request("GET", OWNER_LINKS, None, None, 401).await;
        gateway
            .request(
                "POST",
                "/v1/command",
                None,
                Some(json!({
                    "command": "mobile:server-info", "input": {}, "requestId": "unauthenticated",
                })),
                401,
            )
            .await;

        let pair = json!({"code": text(&invitation["code"]), "name": "Serve integration test"});
        let response = gateway
            .request("POST", "/v1/pair", None, Some(pair.clone()), 200)
            .await;
        let device: Value = serde_json::from_str(&response).unwrap();
        let bearer = text(&device["token"]);
        gateway
            .request("POST", "/v1/pair", None, Some(pair), 401)
            .await;
        let info = gateway
            .command(bearer, "mobile:server-info", json!({}), "info")
            .await;
        assert_eq!(info["mode"], "elo-core-serve");

        let paths = EndpointPaths::new(&runtime, ELO_CORE_PROTOCOL_VERSION).unwrap();
        let ipc = connect(
            &paths,
            &paths.read_token().unwrap(),
            CoreHandshakeRequest {
                protocol_version: ELO_CORE_PROTOCOL_VERSION,
                client_name: "serve-e2e".into(),
                client_version: elo_core::CORE_VERSION.into(),
                window_capability: WindowCapability::MainWindow,
            },
            None,
        )
        .await
        .unwrap();
        checkpoints(&gateway, bearer, &repo).await;
        guest_links(&gateway, bearer, &ipc.peer, &repo).await;
        secret_cleanup(&gateway, bearer, &ipc.peer, &mut child, &runtime).await;
    })
    .await
    .expect("elo-core serve integration scenario timed out");
}
