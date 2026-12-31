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

#[cfg(unix)]
#[path = "../../../elo-mobile/tests/support/uplink.rs"]
mod uplink;

#[cfg(unix)]
mod remote_chat {
    use super::uplink::{Peer, connected_pair, preamble};
    use super::*;
    use crate::serve::tier_t::chat_host::TEST_LISTENER;
    use elo_mobile::protocol::PushKind;
    use std::fs;
    use std::os::unix::fs::symlink;
    use tokio::io::{AsyncBufReadExt, BufReader};
    use tokio::net::UnixStream;
    use tokio::sync::mpsc;

    const ID: &str = "19cfdff5-783b-4168-b6cd-df56f03e6647";

    async fn command(
        peer: &mut Peer,
        method: &str,
        input: Value,
        request_id: &str,
        status: u16,
    ) -> Value {
        peer.request(
            "/v1/command",
            Some(json!({
                "command":method, "input":input, "requestId":request_id, "resultOnly":true
            })),
            status,
        )
        .await["result"]
            .take()
    }

    async fn call(peer: &mut Peer, method: &str, input: Value) -> Value {
        command(peer, method, input, &tier_t::random_id().unwrap(), 200).await
    }

    async fn peer(host: &UplinkHost, scope: &str) -> Peer {
        Peer::connect(connected_pair(host.server.clone()), preamble(scope)).await
    }

    fn row<'a>(rows: &'a Value, id: &str) -> &'a Value {
        rows.as_array()
            .unwrap()
            .iter()
            .find(|r| r["id"] == id || r["sessionId"] == id)
            .unwrap_or_else(|| panic!("missing {id} in {rows}"))
    }

    #[derive(Default)]
    struct Mock {
        chats: Vec<Value>,
        requests: Vec<Value>,
    }

    impl Mock {
        fn dispatch(&mut self, req: &Value) -> Value {
            self.requests.push(req.clone());
            let params = &req["params"];
            let method = req["method"].as_str().unwrap();
            assert!(params.get("hostId").is_none());
            match method {
                "ping" => {
                    json!({"version":"1","nodeVersion":"v22.14.0","chatCount":self.chats.len(),"busyCount":1})
                }
                "subscribe" => json!({"ok":true}),
                "list" => json!({"chats":self.chats.iter().filter(|chat|
                    params["includeArchived"] == true || chat["archived"] != true).collect::<Vec<_>>() }),
                "models" => json!({"agents":[{"id":"codex","available":true}]}),
                "runtime-settings" => params.clone(),
                "create" => {
                    let chat = json!({"id":"new","agent":params["agent"],"cwd":params["directory"],
                        "title":"Created","createdAt":"2026-12-31T04:00:00Z","status":"starting"});
                    self.chats.push(chat.clone());
                    json!({"chat":chat})
                }
                "import" => {
                    let imported = params["chats"].as_array().unwrap();
                    self.chats.extend_from_slice(imported);
                    json!({"imported":imported,"skipped":[]})
                }
                "delete" => {
                    self.chats.retain(|c| c["id"] != params["chatId"]);
                    json!({"chatId":params["chatId"],"ok":true})
                }
                _ => {
                    let chat = self
                        .chats
                        .iter_mut()
                        .find(|c| c["id"] == params["chatId"])
                        .unwrap();
                    match method {
                        "snapshot" => {
                            return json!({"chat":chat,"chatId":chat["id"],"version":7,"unchanged":false,
                            "snapshot":{"events":[{"kind":"user","text":"Initial task"},{"kind":"assistant","text":"Done"}]}});
                        }
                        "rename" => chat["title"] = params["title"].clone(),
                        "archive" => chat["archived"] = params["archived"].clone(),
                        "answer" => {
                            if chat["prompt"]["id"] != params["promptId"] {
                                return json!({"ok":true,"alreadyResolved":true});
                            }
                            chat["prompt"] = Value::Null;
                            chat["status"] = json!("idle");
                        }
                        "send" => {
                            assert_eq!(params["text"], "line one\nline two");
                            assert_eq!(params["clientMessageId"], "message-1");
                            chat["status"] = json!("working");
                        }
                        "stop" | "options" | "recover" => {}
                        _ => panic!("unexpected RPC {method}"),
                    }
                    json!({"ok":true,"chat":chat})
                }
            }
        }

        fn count(&self, method: &str) -> usize {
            self.requests
                .iter()
                .filter(|req| req["method"] == method)
                .count()
        }
    }

    // One UnixStream pair per RPC, including a separate long-lived subscription.
    // The production client performs the same peer verification on both ends.
    async fn gateway(
        home: &Path,
        wake: Option<push_wake::PushWake>,
    ) -> (
        UplinkHost,
        Arc<Mutex<Mock>>,
        mpsc::UnboundedReceiver<UnixStream>,
    ) {
        let root = home.join("workspace");
        fs::create_dir_all(&root).unwrap();
        let mock = Arc::new(Mutex::new(Mock {
            chats: vec![
                json!({"id":ID,"agent":"codex","agentSessionId":"thread-x","cwd":root,
                    "title":"Sidecar title","status":"waiting","preview":"check this",
                    "updatedAt":"2026-12-31T04:00:01.010Z","createdAt":"2026-12-31T04:00:00Z",
                    "prompt":{"id":"permit","kind":"permission","title":"Review change"}}),
                json!({"id":"done","agent":"antigravity","cwd":root,"title":"  ","status":"idle",
                    "createdAt":"2026-12-31T04:00:00Z","preview":"Done!"}),
                json!({"id":"broken","agent":"claude","cwd":root,"status":"idle","lastTurn":{"status":"failed"}}),
                json!({"id":"offline","agent":"claude","cwd":root,"status":"unavailable"}),
                json!({"id":"hidden","agent":"claude","cwd":root,"status":"stopped","archived":true}),
            ],
            ..Default::default()
        }));
        let server = mock.clone();
        let (tx, mut sockets) = mpsc::unbounded_channel::<UnixStream>();
        let (notify, events) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            while let Some(mut stream) = sockets.recv().await {
                let mut line = String::new();
                BufReader::new(&mut stream)
                    .read_line(&mut line)
                    .await
                    .unwrap();
                let req: Value = serde_json::from_str(&line).unwrap();
                let result = server.lock().unwrap().dispatch(&req);
                let reply = json!({"id":req["id"],"ok":true,"result":result});
                stream
                    .write_all(format!("{reply}\n").as_bytes())
                    .await
                    .unwrap();
                if req["method"] == "subscribe" {
                    let _ = notify.send(stream);
                }
            }
        });
        let host = TEST_LISTENER
            .scope(tx, async {
                UplinkHost::new("host_test".into(), true, home.into(), vec![root], wake).unwrap()
            })
            .await;
        (host, mock, events)
    }

    #[tokio::test]
    async fn remote_chat_commands_projection_idempotency_and_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().canonicalize().unwrap();
        let state = home.join(".moshi/state");
        fs::create_dir_all(&state).unwrap();
        let key = format!("chat:{ID}");
        let path = state.join("host-session-meta.json");
        fs::write(
            &path,
            json!({"v":1,"hostId":"host_test","entries":{
                key.clone():{"titleSource":"llm","title":"AI title"},
                "codex:thread-x":{"titleSource":"custom","title":"Other terminal"}
            }})
            .to_string(),
        )
        .unwrap();
        let (host, mock, _events) = gateway(&home, None).await;
        let mut full = peer(&host, "full-control").await;
        let mut ro = peer(&host, "read-only").await;
        let info = call(&mut full, "mobile:server-info", json!({})).await;
        assert_eq!(info["capabilities"], json!(["remote-chat:host"]));
        assert_eq!(
            info["chatHost"],
            json!({"available":true,"running":true,"scriptPresent":false,
            "nodeVersion":"v22.14.0","version":"1","chatCount":5,"busyCount":1,"reason":null})
        );
        let snap = ro.request("/v1/snapshot", None, 200).await;
        let caps = snap["capabilities"].as_array().unwrap();
        assert!(caps.contains(&json!("remote-chat:list")));
        assert!(!caps.contains(&json!("remote-chat:answer")));
        command(&mut ro, "remote-chat:send", json!({}), "deny", 403).await;
        let sessions = &snap["workspace"]["sessions"];
        let chat = row(sessions, &key);
        assert_eq!(
            chat,
            &json!({"id":key,"kind":"structured_chat","chatID":ID,"hostID":"host_test",
            "remoteSessionID":key,"name":"Sidecar title","title":"AI title","agentType":"codex",
            "agentSessionID":"thread-x","directory":home.join("workspace"),"state":"waiting",
            "attentionType":"permission","pendingTool":"Review change","preview":"check this",
            "lastActivityAt":"2026-12-31T04:00:01.010Z"})
        );
        assert_eq!(row(sessions, "chat:done")["name"], "workspace");
        assert_eq!(row(sessions, "chat:broken")["state"], "failed");
        assert_eq!(row(sessions, "chat:offline")["state"], "unavailable");
        assert!(
            !sessions
                .as_array()
                .unwrap()
                .iter()
                .any(|r| r["id"] == "chat:hidden")
        );
        let mut terminal = peer(&host, "terminal-only").await;
        let restricted = terminal.request("/v1/snapshot", None, 200).await;
        assert!(
            !restricted["workspace"]["sessions"]
                .as_array()
                .unwrap()
                .iter()
                .any(|r| r["id"] == key)
        );
        command(
            &mut terminal,
            "remote-chat:list",
            json!({}),
            "forbidden",
            404,
        )
        .await;
        let inbox = call(&mut full, "mobile:inbox", json!({})).await;
        let items = &inbox["items"];
        let waiting = row(items, &key);
        assert_eq!(waiting["source"], "structured_chat");
        assert_eq!(waiting["chatId"], ID);
        assert_eq!(waiting["state"], "waiting");
        assert_eq!(waiting["waitingKind"], "permission");
        assert_eq!(waiting["bell"], true);
        assert_eq!(waiting["canApprove"], false);
        assert_eq!(row(items, "chat:done")["state"], "completed");
        assert_eq!(row(items, "chat:done")["bucket"], "inbox");
        assert_eq!(row(items, "chat:hidden")["bucket"], "settled");
        let marked = call(
            &mut full,
            "mobile:inbox-action",
            json!({"action":"markRead","sessionId":"chat:done"}),
        )
        .await;
        assert_eq!(row(&marked["items"], "chat:done")["unread"], false);
        assert_eq!(
            call(&mut ro, "remote-chat:list", json!({})).await["chats"]
                .as_array()
                .unwrap()
                .len(),
            4
        );
        assert_eq!(
            call(&mut ro, "remote-chat:models", json!({})).await["agents"][0]["id"],
            "codex"
        );
        assert_eq!(
            call(&mut ro, "remote-chat:snapshot", json!({"chatId":ID})).await["version"],
            7
        );
        let answer = json!({"chatId":ID,"promptId":"permit","answer":{"optionIds":["allow"]}});
        for _ in 0..2 {
            let reply = command(
                &mut full,
                "remote-chat:answer",
                answer.clone(),
                "answer-once",
                200,
            )
            .await;
            assert_eq!(reply["ok"], true);
            assert_eq!(reply["chat"]["status"], "idle");
        }
        assert_eq!(mock.lock().unwrap().count("answer"), 1);
        assert_eq!(
            call(&mut full, "remote-chat:answer", answer).await["alreadyResolved"],
            true
        );
        call(
            &mut full,
            "remote-chat:send",
            json!({"chatId":ID,"text":"line one\nline two","clientMessageId":"message-1"}),
        )
        .await;
        let inbox = call(&mut full, "mobile:inbox", json!({})).await;
        assert_eq!(row(&inbox["items"], &key)["bucket"], "working");
        call(
            &mut full,
            "remote-chat:rename",
            json!({"chatId":ID,"title":"Custom"}),
        )
        .await;
        assert_eq!(
            row(&call(&mut full, "mobile:sessions", json!({})).await, &key)["title"],
            "Custom"
        );
        let updated = call(
            &mut full,
            "mobile:session-title-set",
            json!({"sessionId":key,"title":"Second title"}),
        )
        .await;
        assert_eq!(updated["conversationKey"], key);
        assert_eq!(mock.lock().unwrap().chats[0]["title"], "Second title");
        call(
            &mut full,
            "remote-chat:archive",
            json!({"chatId":"done","archived":true}),
        )
        .await;
        let doc: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(doc["entries"][&key]["titleSource"], "custom");
        assert_eq!(doc["entries"]["codex:thread-x"]["title"], "Other terminal");
        assert_eq!(doc["entries"]["chat:done"]["archived"], true);
        let reset = call(
            &mut full,
            "mobile:session-title-set",
            json!({"sessionId":key,"title":null}),
        )
        .await;
        assert_eq!(reset["title"], "AI title");
        assert_eq!(mock.lock().unwrap().chats[0]["title"], "AI title");
        let archived = call(&mut full, "mobile:inbox", json!({})).await;
        let done = row(&archived["items"], "chat:done");
        assert_eq!(done["archived"], true);
        assert_eq!(done["unread"], false);
        command(
            &mut full,
            "mobile:inbox-action",
            json!({"action":"unarchive","threadKey":done["threadKey"],"eventId":"stale"}),
            "stale",
            409,
        )
        .await;
        assert_eq!(mock.lock().unwrap().count("archive"), 1);
        let restored = call(
            &mut full,
            "mobile:inbox-action",
            json!({"action":"unarchive","threadKey":done["threadKey"],"eventId":done["eventId"]}),
        )
        .await;
        assert_eq!(row(&restored["items"], "chat:done")["archived"], false);
        assert_eq!(mock.lock().unwrap().chats[1]["archived"], false);
        for method in ["options", "recover", "stop"] {
            call(
                &mut full,
                &format!("remote-chat:{method}"),
                json!({"chatId":ID}),
            )
            .await;
        }
        call(
            &mut full,
            "remote-chat:runtime-settings",
            json!({"autoName":true}),
        )
        .await;
        call(&mut full, "remote-chat:delete", json!({"chatId":ID})).await;
        let doc: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        assert!(doc["entries"].get(&key).is_none());
    }

    #[tokio::test]
    async fn remote_chat_validates_create_and_every_import_before_forwarding() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().canonicalize().unwrap();
        let (host, mock, _events) = gateway(&home, None).await;
        let mut client = peer(&host, "full-control").await;
        let root = home.join("workspace");
        symlink(&home, root.join("escape")).unwrap();
        for path in [home.clone(), root.join("escape"), root.join("..")] {
            command(
                &mut client,
                "remote-chat:create",
                json!({"agent":"codex","cwd":path}),
                &tier_t::random_id().unwrap(),
                403,
            )
            .await;
        }
        command(
            &mut client,
            "remote-chat:create",
            json!({"agent":"codex","directory":home,"cwd":root}),
            "confused",
            403,
        )
        .await;
        let valid = json!({"agent":"antigravity","cwd":root,"id":"imported","title":"Recovered"});
        command(
            &mut client,
            "remote-chat:import",
            json!({"chats":[valid,{"cwd":home}]}),
            "batch",
            403,
        )
        .await;
        assert_eq!(mock.lock().unwrap().count("create"), 0);
        assert_eq!(mock.lock().unwrap().count("import"), 0);
        let worktree = home.join(".moshi/worktrees/branch");
        fs::create_dir_all(&worktree).unwrap();
        let create = call(
            &mut client,
            "remote-chat:create",
            json!({"hostId":"host_test","agent":"codex","cwd":worktree}),
        )
        .await;
        assert_eq!(create["chat"]["cwd"], json!(worktree));
        let sessions = call(&mut client, "mobile:sessions", json!({})).await;
        assert_eq!(row(&sessions, "chat:new")["state"], "running");
        let imported = call(&mut client, "remote-chat:import", json!({"chats":[valid]})).await;
        assert_eq!(imported["imported"][0]["id"], "imported");
        assert_eq!(mock.lock().unwrap().count("import"), 1);
    }

    #[tokio::test]
    async fn remote_chat_subscription_refreshes_wakes_and_reconnects() {
        async fn projection_pushes(feed: &mut elo_mobile::events::EventFeed) {
            for (kind, wire) in [
                (PushKind::Workspace, "workspace"),
                (PushKind::Inbox, "inbox"),
            ] {
                let received = timeout(Duration::from_secs(2), feed.next())
                    .await
                    .unwrap()
                    .unwrap();
                assert_eq!(received.event.kind, kind);
                let event = serde_json::to_value(&received.event).unwrap();
                assert_eq!(event["type"], wire);
                assert!(event.get("chatId").is_none());
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().canonicalize().unwrap();
        let (tx, mut wakes) = mpsc::unbounded_channel();
        let wake = push_wake::PushWake::local_socket("mock-host-secret", move || {
            let (a, b) = UnixStream::pair()?;
            tx.send(b).unwrap();
            Ok(a)
        })
        .unwrap();
        let (host, mock, mut events) = gateway(&home, Some(wake)).await;
        let mut feed = host.server.events().subscribe(None).unwrap();
        let mut client = peer(&host, "full-control").await;
        call(&mut client, "remote-chat:list", json!({})).await;
        let mut subscription = timeout(Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap();
        projection_pushes(&mut feed).await;
        let key = format!("chat:{ID}");
        for (i, event) in ["chat.summary", "chat.patch", "chat.prompt", "chat.turn_end"]
            .iter()
            .enumerate()
        {
            mock.lock().unwrap().chats[0]["preview"] = json!(format!("preview-{i}"));
            let data = json!({"chatId":ID,"version":i+1,"prompt":{"id":"a","kind":"question","title":"Do it?"}});
            let wire = json!({"event":event,"data":data});
            subscription
                .write_all(format!("{wire}\n").as_bytes())
                .await
                .unwrap();
            projection_pushes(&mut feed).await;
            let items = call(&mut client, "mobile:sessions", json!({})).await;
            assert_eq!(row(&items, &key)["preview"], format!("preview-{i}"));
        }
        timeout(Duration::from_secs(2), async {
            for (verb, response) in [
                ("GET /healthz", r#"{"capabilities":["push_v1"]}"#),
                ("POST /api/v2/hosts/push-wake", r#"{"delivered":1}"#),
            ] {
                let mut channel = wakes.recv().await.unwrap();
                let mut request = String::new();
                channel.read_to_string(&mut request).await.unwrap();
                assert!(request.starts_with(verb));
                if verb.starts_with("POST") {
                    assert!(request.ends_with(r#"{"event":"approval_needed"}"#));
                    assert!(!request.contains(ID));
                }
                channel
                    .write_all(format!("HTTP/1.0 200 OK\r\n\r\n{response}").as_bytes())
                    .await
                    .unwrap();
            }
        })
        .await
        .unwrap();
        drop(subscription);
        projection_pushes(&mut feed).await;
        let _next = timeout(Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap();
        projection_pushes(&mut feed).await;
        assert_eq!(mock.lock().unwrap().count("subscribe"), 2);
    }

    #[tokio::test]
    async fn saved_chats_subscribe_to_a_live_sidecar_before_any_mobile_request() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().canonicalize().unwrap();
        let data = home.join(".moshi/chat-host");
        fs::create_dir_all(&data).unwrap();
        fs::write(
            data.join("structured-chats.json"),
            json!([{"id":ID}]).to_string(),
        )
        .unwrap();
        let (host, mock, mut events) = gateway(&home, None).await;
        let mut subscription = timeout(Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(mock.lock().unwrap().count("ping"), 1);
        assert_eq!(mock.lock().unwrap().count("subscribe"), 1);
        drop(host);
        let mut buffer = [0];
        let read = timeout(Duration::from_secs(2), subscription.read(&mut buffer))
            .await
            .expect("timed out waiting for the gateway to close the subscription");
        match read {
            Ok(0) => {}
            // Linux can report a reset when the gateway drops the socket.
            Err(err) if err.kind() == std::io::ErrorKind::ConnectionReset => {}
            other => panic!("expected gateway shutdown to close the subscription, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn remote_chat_missing_runtime_preserves_existing_host() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().canonicalize().unwrap();
        let host = UplinkHost::new("host_test".into(), true, home.clone(), vec![], None).unwrap();
        let mut client = peer(&host, "full-control").await;
        let info = call(&mut client, "mobile:server-info", json!({})).await;
        assert_eq!(info["chatHost"]["available"], false);
        assert_eq!(info["chatHost"]["running"], false);
        assert_eq!(info["capabilities"], json!([]));
        command(
            &mut client,
            "remote-chat:list",
            json!({}),
            "no-sidecar",
            503,
        )
        .await;
        assert!(!home.join(".moshi/chat-host").exists());
        assert!(
            call(&mut client, "mobile:sessions", json!({}))
                .await
                .is_array()
        );
    }

    #[tokio::test]
    async fn antigravity_offline_history_combines_sqlite_and_brain_under_roots() {
        use rusqlite::{Connection, params};
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().canonicalize().unwrap();
        let cli = home.join(".gemini/antigravity-cli");
        let workspace = home.join("project one");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&cli).unwrap();
        let path = cli.join("conversation_summaries.db");
        let db = Connection::open(&path).unwrap();
        db.execute_batch(
            "CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,
            title TEXT, workspace_uris TEXT, last_modified_time DATETIME, non_top_level INTEGER)",
        )
        .unwrap();
        for (id, title, cwd, nested) in [
            ("first", "Native title", &workspace, 0),
            ("db-only", "Older title", &workspace, 0),
            ("outside", "Secret", &home, 0),
            ("child", "Nested", &workspace, 1),
        ] {
            let uri = format!("file://{}", cwd.to_str().unwrap().replace(' ', "%20"));
            db.execute(
                "INSERT INTO conversation_summaries VALUES (?1,?2,?3,?4,?5)",
                params![
                    id,
                    title,
                    json!([uri]).to_string(),
                    "2026-12-31 09:00:00.456123+00:00",
                    nested
                ],
            )
            .unwrap();
        }
        drop(db);
        let before = fs::read(&path).unwrap();
        for (id, name, dir) in [
            ("first", "transcript_full.jsonl", &workspace),
            ("child", "transcript_full.jsonl", &workspace),
            ("log-only", "transcript.jsonl", &workspace),
            ("private-log", "transcript_full.jsonl", &home),
        ] {
            let logs = cli.join("brain").join(id).join(".system_generated/logs");
            fs::create_dir_all(&logs).unwrap();
            fs::write(logs.join(name),format!("{}\n{}\n{}\n",
                json!({"type":"SYSTEM_MESSAGE","cwd":dir,"sessionId":"wrong-id","content":"Private context"}),
                json!({"type":"USER_INPUT","content":"<USER_REQUEST>Fix a build</USER_REQUEST><ADDITIONAL_METADATA>private"}),
                json!({"type":"PLANNER_RESPONSE","content":"Done","thinking":"not for the client"})
            )).unwrap();
        }
        let host = UplinkHost::new(
            "host_test".into(),
            true,
            home.clone(),
            vec![workspace.clone()],
            None,
        )
        .unwrap();
        let mut client = peer(&host, "full-control").await;
        let history = call(&mut client, "mobile:agent-history", json!({})).await;
        let sessions = &history["sessions"];
        assert_eq!(sessions.as_array().unwrap().len(), 3, "{history}");
        let first = row(sessions, "antigravity:first");
        assert_eq!(first["agent"], "antigravity");
        assert_eq!(first["title"], "Native title");
        assert_eq!(first["directory"], json!(workspace));
        assert_eq!(first["updatedAt"], "2026-12-31T09:00:00.456Z");
        assert_eq!(
            row(sessions, "antigravity:log-only")["title"],
            "Fix a build"
        );
        assert_eq!(row(sessions, "antigravity:db-only")["title"], "Older title");
        let filtered = call(
            &mut client,
            "mobile:agent-history",
            json!({"directory":workspace,"limit":2}),
        )
        .await;
        assert_eq!(filtered["sessions"].as_array().unwrap().len(), 2);
        let log = call(
            &mut client,
            "mobile:session-chat",
            json!({"sessionId":"antigravity:first"}),
        )
        .await;
        assert_eq!(log["agentSessionID"], "first");
        assert_eq!(log["events"][0]["text"], "Fix a build");
        assert_eq!(log["events"][1]["text"], "Done");
        assert!(!log.to_string().contains("not for the client"));
        let summary = call(
            &mut client,
            "mobile:session-chat",
            json!({"sessionId":"antigravity:db-only"}),
        )
        .await;
        assert_eq!(summary["available"], false);
        let agents = tier_a::Agents::new(home, Arc::default(), None);
        assert_eq!(agents.resume("agy:first").await.unwrap().1, "first");
        assert_eq!(
            agents.resume("antigravity:first").await.unwrap(),
            (
                "antigravity",
                "first".to_owned(),
                workspace.to_str().unwrap().to_owned()
            )
        );
        assert_eq!(fs::read(path).unwrap(), before);
    }
}
