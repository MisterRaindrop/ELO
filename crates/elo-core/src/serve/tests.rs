use std::net::SocketAddr;

use clap::Parser;
use elo_core_net::DualHttpClientPool;
use elo_core_runtime::endpoint::{EndpointPaths, connect};
use elo_protocol::ELO_CORE_PROTOCOL_VERSION;
use elo_protocol::rpc::{CoreHandshakeRequest, WindowCapability};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::oneshot;
use tokio::time::{sleep, timeout};

use super::*;

#[derive(Parser)]
struct TestCli {
    #[command(flatten)]
    args: ServeArgs,
}

#[test]
fn parses_gateway_flags_and_restricts_public_binds() {
    let defaults = TestCli::parse_from(["serve"]).args;
    assert_eq!(defaults.bind, IpAddr::V4(Ipv4Addr::LOCALHOST));
    assert_eq!(defaults.port, 7420);
    assert!(!defaults.allow_public);
    for addr in [
        "127.0.0.1",
        "192.168.1.10",
        "10.0.0.3",
        "100.64.0.1",
        "100.127.255.254",
        "::1",
        "fd7a:115c:a1e0::1",
        "::ffff:192.168.0.1",
    ] {
        assert!(private_bind(addr.parse().unwrap()), "{addr}");
    }
    for addr in [
        "0.0.0.0",
        "::",
        "8.8.8.8",
        "2001:4860::1",
        "::ffff:8.8.8.8",
        "100.128.0.1",
        "198.51.100.9",
    ] {
        assert!(!private_bind(addr.parse().unwrap()), "{addr}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn serves_http_and_ipc_and_retires_cleanly() {
    timeout(Duration::from_secs(20), exercise_gateway())
        .await
        .unwrap();
}

async fn exercise_gateway() {
    let temp = tempfile::tempdir().unwrap();
    let static_dir = temp.path().join("web");
    let runtime = temp.path().join("runtime");
    std::fs::create_dir(&static_dir).unwrap();
    std::fs::write(static_dir.join("index.html"), "<h1>Web Remote</h1>").unwrap();
    std::fs::write(static_dir.join("app.js"), "console.log('ELO')").unwrap();
    std::fs::write(temp.path().join("outside.txt"), "private").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(temp.path().join("outside.txt"), static_dir.join("link.txt"))
        .unwrap();
    let mut args = TestCli::parse_from([
        "serve",
        "--port",
        "0",
        "--enable-mcp",
        "--mcp-port",
        "0",
        "--enable-webhooks",
        "--webhook-port",
        "0",
        "--print-pairing",
    ])
    .args;
    args.runtime_dir = Some(runtime.clone());
    args.static_dir = Some(static_dir.clone());
    let (stop, stopped) = oneshot::channel();
    let (publish, pairing) = oneshot::channel();
    let server = tokio::spawn(run_with_pairing(
        args,
        EloCoreConfig {
            home_dir: Some(temp.path().to_path_buf()),
            ..Default::default()
        },
        async {
            let _ = stopped.await;
        },
        |pairing| {
            publish.send(pairing).expect("test waiting for pairing");
            Ok(())
        },
    ));
    let invitation = pairing.await.unwrap();
    let discovery = runtime.join("elo-serve.json");
    let record: Value = serde_json::from_slice(&std::fs::read(&discovery).unwrap()).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            discovery.metadata().unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    assert_eq!(record["pid"], std::process::id());
    assert_eq!(record["bind"], "127.0.0.1");
    assert_eq!(
        record["staticDir"],
        static_dir.canonicalize().unwrap().to_str().unwrap()
    );
    assert!(record["startedAt"].as_str().unwrap().ends_with('Z'));
    assert!(record.get("code").is_none());
    assert_eq!(record["url"], invitation["url"]);

    let http = DualHttpClientPool::new(Default::default())
        .unwrap()
        .app_client();
    let url = record["url"].as_str().unwrap();
    let get = |path| http.get(format!("{url}{path}"));
    let health = get("/v1/health").send().await.unwrap();
    assert_eq!(health.status(), 200);
    assert_eq!(health.json::<Value>().await.unwrap()["protocol"], 1);
    let page = get("/sessions/active")
        .header("Origin", url)
        .send()
        .await
        .unwrap();
    assert_eq!(page.status(), 200);
    assert_eq!(page.headers()["cache-control"], "no-cache");
    assert_eq!(page.headers()["content-type"], "text/html; charset=utf-8");
    assert_eq!(page.headers()["x-frame-options"], "DENY");
    assert_eq!(page.headers()["x-content-type-options"], "nosniff");
    assert_eq!(page.headers()["access-control-allow-origin"], url);
    assert_eq!(page.text().await.unwrap(), "<h1>Web Remote</h1>");
    let preflight = http
        .request("OPTIONS".parse().unwrap(), format!("{url}/v1/command"))
        .header("Origin", url)
        .header("Access-Control-Request-Method", "POST")
        .send()
        .await
        .unwrap();
    assert_eq!(preflight.status(), 204);
    assert_eq!(preflight.headers()["access-control-allow-origin"], url);
    let asset = get("/app.js").send().await.unwrap();
    assert_eq!(
        asset.headers()["content-type"],
        "text/javascript; charset=utf-8"
    );
    assert_eq!(asset.text().await.unwrap(), "console.log('ELO')");
    assert_eq!(
        get("/v1/no-such-endpoint").send().await.unwrap().status(),
        404
    );
    assert_eq!(
        get("/v1/health")
            .header("Origin", "https://foreign.example")
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    #[cfg(unix)]
    assert_eq!(get("/link.txt").send().await.unwrap().status(), 403);
    let address = url
        .strip_prefix("http://")
        .unwrap()
        .parse::<SocketAddr>()
        .unwrap();
    for path in [
        "/../etc/passwd",
        "/%2e%2e/etc/passwd",
        "/%252e%252e/etc/passwd",
    ] {
        // A raw request preserves dot segments HTTP clients normally normalize.
        let mut socket = tokio::net::TcpStream::connect(address).await.unwrap();
        socket
            .write_all(
                format!("GET {path} HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\r\n")
                    .as_bytes(),
            )
            .await
            .unwrap();
        let mut response = String::new();
        socket.read_to_string(&mut response).await.unwrap();
        assert!(
            response.starts_with("HTTP/1.1 403 ") || response.starts_with("HTTP/1.1 404 "),
            "{response}"
        );
    }
    assert_eq!(
        http.post(record["mcpUrl"].as_str().unwrap())
            .body("{}")
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    assert_eq!(
        http.post(format!(
            "{}/hooks/unknown",
            record["webhookUrl"].as_str().unwrap()
        ))
        .send()
        .await
        .unwrap()
        .status(),
        401
    );

    let pair = || {
        http.post(format!("{url}/v1/pair"))
            .json(&json!({"code": invitation["code"], "name": "Test Remote"}))
    };
    let token = pair()
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap()["token"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(pair().send().await.unwrap().status(), 401);
    let command = |name, input, id| {
        http.post(format!("{url}/v1/command"))
            .bearer_auth(&token)
            .json(&json!({"command": name, "input": input, "requestId": id}))
    };
    let info = command("mobile:server-info", json!({}), "info")
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(info["result"]["mode"], "elo-core-serve");
    assert_eq!(info["result"]["domains"], json!(crate::DOMAINS));
    assert_eq!(info["result"]["version"], crate::CORE_VERSION);
    for name in [
        "mobile:hosts",
        "mobile:sessions",
        "mobile:worktrees",
        "mobile:usage",
        "mobile:rate-limits",
        "mobile:inbox",
    ] {
        let response = command(name, json!({}), name).send().await.unwrap();
        assert!(
            response.status().is_success(),
            "{name}: {}",
            response.text().await.unwrap()
        );
    }

    let paths = EndpointPaths::new(&runtime, ELO_CORE_PROTOCOL_VERSION).unwrap();
    let client = connect(
        &paths,
        &paths.read_token().unwrap(),
        CoreHandshakeRequest {
            protocol_version: ELO_CORE_PROTOCOL_VERSION,
            client_name: "gateway-test".into(),
            client_version: crate::CORE_VERSION.into(),
            window_capability: WindowCapability::MainWindow,
        },
        None,
    )
    .await
    .unwrap();
    client
        .peer
        .call("core-db.health", Value::Null, 1000)
        .await
        .unwrap();
    let mcp_grant = client
        .peer
        .call("mcp.grant", json!({"allResources":true}), 1000)
        .await
        .unwrap();
    let mcp = http
        .post(record["mcpUrl"].as_str().unwrap())
        .bearer_auth(mcp_grant["token"].as_str().unwrap())
        .json(&json!({"jsonrpc":"2.0", "id":1, "method":"initialize"}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(mcp["result"]["serverInfo"]["name"], "moshi");

    let thread = client.peer.call("agents.daily_chat.create", json!({
        "title": "Gateway activity", "config": {"provider": "openai-compatible", "model": "test",
            "baseUrl":"http://127.0.0.1:1"},
    }), 1000).await.unwrap();
    let inbox = command("mobile:inbox", json!({}), "inbox")
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let item = &inbox["result"]["items"][0];
    assert_eq!(item["title"], "Gateway activity");
    assert_eq!(item["sessionId"], thread["id"]);
    assert_eq!(inbox["workspace"]["sessions"][0]["kind"], "shell");
    let action = command(
        "mobile:inbox-action",
        json!({
            "action": "markUnread", "threadKey": item["threadKey"], "eventId": item["eventId"],
        }),
        "inbox-action",
    )
    .send()
    .await
    .unwrap()
    .error_for_status()
    .unwrap()
    .json::<Value>()
    .await
    .unwrap();
    assert_eq!(action["result"]["badgeCount"], 1);
    assert_eq!(action["result"]["items"][0]["unread"], true);

    let peer = client.peer.clone();
    let waiting = tokio::spawn(async move {
        peer.call(
            "mobile.secret-request",
            json!({"name":"api-key", "envVar":"API_KEY"}),
            10000,
        )
        .await
        .unwrap()
    });
    let id = loop {
        let response = command("mobile:secret-requests", json!({}), "list")
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        if let Some(id) = response["result"][0]["id"].as_str() {
            assert_eq!(response["result"][0]["name"], "api-key");
            assert_eq!(response["result"][0]["delivery"], "file");
            break id.to_owned();
        }
        sleep(Duration::from_millis(10)).await;
    };
    let secret = "sensitive test value";
    let submit = || {
        command(
            "mobile:secret-submit",
            json!({"id": id, "value": secret}),
            "submit",
        )
    };
    for _ in 0..2 {
        let response = submit()
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(!response.contains(secret));
        assert!(!response.contains(".secret"));
        assert_eq!(
            serde_json::from_str::<Value>(&response).unwrap()["result"],
            json!({"resolved":true})
        );
    }
    let grant = waiting.await.unwrap();
    assert_eq!(grant["status"], "granted");
    assert_eq!(grant["envVar"], "API_KEY");
    let file = PathBuf::from(grant["path"].as_str().unwrap());
    assert_eq!(std::fs::read_to_string(&file).unwrap(), secret);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(file.metadata().unwrap().permissions().mode() & 0o777, 0o600);
    }
    let peer = client.peer.clone();
    let denied = tokio::spawn(async move {
        peer.call("mobile.secret-request", json!({"name":"denied-key"}), 10000)
            .await
            .unwrap()
    });
    let denied_id = loop {
        let response = command("mobile:secret-requests", json!({}), "list")
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        if let Some(id) = response["result"][0]["id"].as_str() {
            break id.to_owned();
        }
        sleep(Duration::from_millis(10)).await;
    };
    let cancelled = command(
        "mobile:secret-cancel",
        json!({"id": denied_id, "reason":"Declined"}),
        "cancel",
    )
    .send()
    .await
    .unwrap()
    .error_for_status()
    .unwrap()
    .json::<Value>()
    .await
    .unwrap();
    assert_eq!(cancelled["result"], json!({"resolved":true}));
    assert_eq!(
        denied.await.unwrap(),
        json!({"status":"denied", "reason":"Declined"})
    );
    let events = get("/v1/events").bearer_auth(&token).send().await.unwrap();
    assert!(events.status().is_success());
    stop.send(()).unwrap();
    server.await.unwrap().unwrap();
    assert!(!discovery.exists());
    assert!(!file.exists());
    assert!(get("/v1/health").send().await.is_err());
}
