use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use async_trait::async_trait;
use axum::{
    Router, ServiceExt,
    body::{Body, Bytes, to_bytes},
    http::{HeaderMap, Request},
    response::Response,
};
use elo_connectors_mcp::{
    ConnectorsMcpModule,
    connectors::{
        Provider,
        poller::{ForgeEvent, ForgePoller, ForgeReader, ForgeSink, PollMode, PollPage},
        store::{
            ChatConnectorStore, ChatThread, Connector, ConnectorConfig, ConnectorStore, RepoRule,
            RepoRuleStore, SqliteConnectorStore,
        },
    },
    mcp::{
        GrantPolicy, GrantStore, LookupRecord, McpServer, RecordKind, ResourceScope,
        SqliteMoshiLookup,
    },
    webhooks::{
        WebhookEvent, WebhookSink, WebhookSource,
        dedup::{DedupStore, Reservation},
        server::{RateLimits, WebhookServer},
        verify::DiscordSignatureVerifier,
    },
};
use elo_protocol::{
    domain::DomainId,
    error::{CoreResult, ErrorCode},
    rpc::{RpcRequest, RpcResponse},
    traits::{CoreModule, CredentialStoreApi},
};
use hmac::{Hmac, Mac};
use reqwest::{Client, StatusCode};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::task::JoinHandle;

struct LiveServer {
    url: String,
    client: Client,
    task: Option<JoinHandle<()>>,
    fallback: Option<Router>,
}

impl LiveServer {
    async fn start(router: Router) -> Self {
        let client = Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();
        match McpServer::bind("127.0.0.1:0".parse().unwrap()).await {
            Ok(listener) => {
                let url = format!("http://{}", listener.local_addr().unwrap());
                let task =
                    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
                Self {
                    url,
                    client,
                    task: Some(task),
                    fallback: None,
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
                eprintln!("OS denied loopback bind; exercising the Axum router in process");
                Self {
                    url: "http://127.0.0.1".into(),
                    client,
                    task: None,
                    fallback: Some(router),
                }
            }
            Err(error) => panic!("Cannot bind test listener: {error}"),
        }
    }

    fn post(&self, path: &str) -> TestRequest<'_> {
        TestRequest {
            server: self,
            builder: self.client.post(format!("{}{path}", self.url)),
        }
    }
}

impl Drop for LiveServer {
    fn drop(&mut self) {
        if let Some(task) = &self.task {
            task.abort();
        }
    }
}

struct TestRequest<'a> {
    server: &'a LiveServer,
    builder: reqwest::RequestBuilder,
}

impl TestRequest<'_> {
    fn header(self, name: &str, value: impl AsRef<str>) -> Self {
        Self {
            builder: self.builder.header(name, value.as_ref()),
            ..self
        }
    }

    fn bearer_auth(self, token: &str) -> Self {
        Self {
            builder: self.builder.bearer_auth(token),
            ..self
        }
    }

    fn json(self, body: &Value) -> Self {
        Self {
            builder: self.builder.json(body),
            ..self
        }
    }

    async fn send(self) -> Result<TestResponse, Box<dyn std::error::Error>> {
        let req = self.builder.build()?;
        let (status, headers, body) = if let Some(router) = &self.server.fallback {
            let mut request = Request::builder()
                .method(req.method())
                .uri(req.url().path())
                .body(Body::from(
                    req.body()
                        .and_then(reqwest::Body::as_bytes)
                        .unwrap_or_default()
                        .to_vec(),
                ))?;
            *request.headers_mut() = req.headers().clone();
            request.headers_mut().insert("host", "127.0.0.1".parse()?);
            let reply = call_router(router.clone(), request).await;
            let (parts, body) = reply.into_parts();
            (
                parts.status,
                parts.headers,
                to_bytes(body, 8 * 1024 * 1024).await?,
            )
        } else {
            let reply = self.server.client.execute(req).await?;
            (
                reply.status(),
                reply.headers().clone(),
                reply.bytes().await?,
            )
        };
        Ok(TestResponse {
            status,
            headers,
            body,
        })
    }
}

async fn call_router<S>(mut router: S, request: Request<Body>) -> Response
where
    S: ServiceExt<Request<Body>, Response = Response, Error = std::convert::Infallible>,
{
    router.call(request).await.unwrap()
}

#[derive(Debug)]
struct TestResponse {
    status: StatusCode,
    headers: HeaderMap,
    body: Bytes,
}

impl TestResponse {
    fn status(&self) -> StatusCode {
        self.status
    }
    fn headers(&self) -> &HeaderMap {
        &self.headers
    }

    fn error_for_status(self) -> Result<Self, StatusCode> {
        if self.status.is_success() {
            Ok(self)
        } else {
            Err(self.status)
        }
    }

    async fn json<T: serde::de::DeserializeOwned>(self) -> serde_json::Result<T> {
        serde_json::from_slice(&self.body)
    }

    async fn text(self) -> Result<String, std::string::FromUtf8Error> {
        String::from_utf8(self.body.to_vec())
    }
}

fn request(id: u32, method: &str, params: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})
}

fn tool(name: &str, arguments: Value) -> Value {
    request(
        2,
        "tools/call",
        json!({"name": name, "arguments": arguments}),
    )
}

async fn mcp_post(server: &LiveServer, token: &str, body: Value) -> Value {
    server
        .post("/mcp")
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap()
}

fn scope(project: &str, conversation: &str, bot: &str) -> ResourceScope {
    ResourceScope {
        project_id: Some(project.into()),
        conversation_id: Some(conversation.into()),
        bot_id: Some(bot.into()),
        all_resources: false,
    }
}

async fn put(
    lookup: &SqliteMoshiLookup,
    kind: RecordKind,
    id: &str,
    parent_id: Option<&str>,
    scope: ResourceScope,
    data: Value,
) {
    lookup
        .upsert(LookupRecord {
            kind,
            id: id.into(),
            parent_id: parent_id.map(str::to_owned),
            scope,
            data,
        })
        .await
        .unwrap();
}

async fn seed(lookup: &SqliteMoshiLookup, project: &str, conversation: &str, bot: &str) {
    let scope = scope(project, conversation, bot);
    let session = format!("session-{conversation}");
    put(
        lookup,
        RecordKind::Conversation,
        conversation,
        None,
        scope.clone(),
        json!({"title": conversation}),
    )
    .await;
    put(
        lookup,
        RecordKind::Session,
        &session,
        None,
        scope.clone(),
        json!({"output": "private terminal output"}),
    )
    .await;
    put(
        lookup,
        RecordKind::Message,
        &format!("message-{conversation}"),
        Some(conversation),
        scope.clone(),
        json!({"text": format!("report for {conversation}")}),
    )
    .await;
    put(
        lookup,
        RecordKind::AgentChat,
        &format!("chat-{conversation}"),
        Some(&session),
        scope,
        json!({"text": format!("agent transcript {conversation}")}),
    )
    .await;
}

fn mcp() -> (McpServer, Arc<SqliteMoshiLookup>) {
    let lookup = Arc::new(SqliteMoshiLookup::in_memory().unwrap());
    (
        McpServer::new(lookup.clone(), Arc::new(GrantStore::default())),
        lookup,
    )
}

#[tokio::test]
async fn mcp_http_negotiates_json_and_sse_and_rejects_untrusted_origin() {
    let (server, _) = mcp();
    let grant = server
        .grants()
        .issue(GrantPolicy::default(), Duration::from_secs(60))
        .unwrap();
    let live = LiveServer::start(server.router()).await;
    let reply = mcp_post(
        &live,
        &grant.token,
        request(1, "initialize", json!({"protocolVersion":"2025-06-18"})),
    )
    .await;
    assert_eq!(reply["result"]["protocolVersion"], "2025-06-18");
    assert_eq!(reply["id"], 1);

    let sse = live
        .post("/mcp")
        .bearer_auth(&grant.token)
        .header("accept", "text/event-stream")
        .json(&request(9, "ping", json!({})))
        .send()
        .await
        .unwrap();
    assert_eq!(sse.headers()["content-type"], "text/event-stream");
    let sse = sse.text().await.unwrap();
    let data: Value =
        serde_json::from_str(sse.lines().nth(1).unwrap().strip_prefix("data: ").unwrap()).unwrap();
    assert_eq!(data, json!({"jsonrpc": "2.0", "id": 9, "result": {}}));
    let notification = live
        .post("/mcp")
        .bearer_auth(&grant.token)
        .json(&json!({"jsonrpc":"2.0", "method":"notifications/initialized"}))
        .send()
        .await
        .unwrap();
    assert_eq!(notification.status(), StatusCode::ACCEPTED);

    let forbidden = live
        .post("/mcp")
        .bearer_auth(&grant.token)
        .header("origin", "https://untrusted.example")
        .json(&request(1, "ping", json!({})))
        .send()
        .await
        .unwrap();
    assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);
    let missing = live
        .post("/mcp")
        .json(&request(1, "ping", json!({})))
        .send()
        .await
        .unwrap();
    assert_eq!(missing.status(), StatusCode::UNAUTHORIZED);
    assert!(McpServer::bind("0.0.0.0:0".parse().unwrap()).await.is_err());
    assert!(server.grants().revoke(grant.id));
    let revoked = live
        .post("/mcp")
        .bearer_auth(&grant.token)
        .json(&request(1, "ping", json!({})))
        .send()
        .await
        .unwrap();
    assert_eq!(revoked.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn omitted_and_empty_scopes_fail_closed_for_list_and_call() {
    let (server, lookup) = mcp();
    seed(&lookup, "A", "chat-a", "bot-a").await;
    let live = LiveServer::start(server.router()).await;
    for policy in [
        json!({"projectId":"A"}),
        json!({"projectId":"A", "scopes":[]}),
        json!({"projectId":"A", "scopes":null}),
    ] {
        let grant = server
            .grants()
            .issue(
                serde_json::from_value(policy).unwrap(),
                Duration::from_secs(60),
            )
            .unwrap();
        let list = mcp_post(&live, &grant.token, request(1, "tools/list", json!({}))).await;
        assert_eq!(list["result"]["tools"], json!([]));
        let call = mcp_post(
            &live,
            &grant.token,
            tool("read_conversation", json!({"conversationId":"chat-a"})),
        )
        .await;
        assert_eq!(call["error"]["code"], -32602);
    }
}

#[tokio::test]
async fn conversation_history_search_and_agent_chat_enforce_every_grant_dimension() {
    let (server, lookup) = mcp();
    seed(&lookup, "A", "chat-a", "bot-a").await;
    seed(&lookup, "A", "other-bot", "bot-b").await;
    seed(&lookup, "A", "other-conversation", "bot-a").await;
    seed(&lookup, "B", "chat-b", "bot-a").await;
    let live = LiveServer::start(server.router()).await;
    for (boundary, hidden) in [
        (json!({"projectId":"A"}), vec!["chat-b"]),
        (
            json!({"projectId":"A", "botId":"bot-a"}),
            vec!["chat-b", "other-bot"],
        ),
        (
            json!({"projectId":"A", "botId":"bot-a", "conversationId":"chat-a"}),
            vec!["chat-b", "other-bot", "other-conversation"],
        ),
    ] {
        let mut policy = boundary;
        policy["scopes"] = json!([
            "list_conversations",
            "read_conversation",
            "search_messages",
            "read_agent_chat"
        ]);
        let grant = server
            .grants()
            .issue(
                serde_json::from_value(policy).unwrap(),
                Duration::from_secs(60),
            )
            .unwrap();
        for conversation in &hidden {
            for (name, args) in [
                ("read_conversation", json!({"conversationId":conversation})),
                (
                    "read_agent_chat",
                    json!({"sessionId":format!("session-{conversation}")}),
                ),
            ] {
                let call = mcp_post(&live, &grant.token, tool(name, args)).await;
                assert_eq!(call["result"]["isError"], true, "{call}");
                assert_eq!(call["result"]["content"][0]["text"], "Resource not found");
            }
        }
        for (name, args, expected) in [
            (
                "read_conversation",
                json!({"conversationId":"chat-a"}),
                "report for chat-a",
            ),
            (
                "read_agent_chat",
                json!({"sessionId":"session-chat-a"}),
                "agent transcript chat-a",
            ),
            (
                "search_messages",
                json!({"query":"report for"}),
                "report for chat-a",
            ),
        ] {
            let call = mcp_post(&live, &grant.token, tool(name, args)).await;
            let text = call["result"]["content"][0]["text"].as_str().unwrap();
            assert!(text.contains(expected), "{text}");
            for hidden in &hidden {
                assert!(!text.contains(hidden), "{text}");
            }
        }
    }
    let forged = lookup
        .upsert(LookupRecord {
            kind: RecordKind::AgentChat,
            id: "forged".into(),
            parent_id: Some("session-chat-b".into()),
            scope: scope("A", "chat-a", "bot-a"),
            data: json!({"text":"forged"}),
        })
        .await
        .unwrap_err();
    assert_eq!(forged.code, ErrorCode::Forbidden);
}

#[cfg(unix)]
#[tokio::test]
async fn local_socket_uses_private_permissions_and_revokes_open_connections() {
    use elo_connectors_mcp::mcp::socket::LocalSocket;
    use std::os::unix::fs::PermissionsExt;
    use tokio::{
        io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
        net::UnixStream,
        sync::oneshot,
    };

    let (server, lookup) = mcp();
    seed(&lookup, "A", "chat-a", "bot-a").await;
    let policy =
        serde_json::from_value(json!({"projectId":"A", "scopes":["list_conversations"]})).unwrap();
    let grant = server
        .grants()
        .issue(policy, Duration::from_secs(60))
        .unwrap();
    let directory = tempfile::tempdir().unwrap();
    std::fs::set_permissions(directory.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    let path = directory.path().join("mcp.sock");
    let socket = match LocalSocket::bind(&path) {
        Ok(socket) => socket,
        Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
            eprintln!(
                "OS denied Unix bind; framing and grant checks are covered with a duplex stream"
            );
            return;
        }
        Err(error) => panic!("Cannot bind Unix test socket: {error}"),
    };
    assert_eq!(
        std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert!(LocalSocket::bind(&path).is_err());
    let (stop, shutdown) = oneshot::channel();
    let serving = server.clone();
    let task = tokio::spawn(socket.serve(serving, async {
        let _ = shutdown.await;
    }));
    let mut stream = BufReader::new(UnixStream::connect(&path).await.unwrap());
    for (method, params) in [
        ("initialize", json!({})),
        ("tools/list", json!({})),
        ("tools/call", json!({"name":"list_conversations"})),
    ] {
        let mut payload = request(1, method, params);
        payload["token"] = json!(&grant.token);
        stream
            .write_all(format!("{payload}\n").as_bytes())
            .await
            .unwrap();
        let mut reply = String::new();
        tokio::time::timeout(Duration::from_secs(3), stream.read_line(&mut reply))
            .await
            .unwrap()
            .unwrap();
        let reply: Value = serde_json::from_str(&reply).unwrap();
        assert!(reply.get("result").is_some(), "{reply}");
    }
    assert!(server.grants().revoke(grant.id));
    let mut ping = request(2, "ping", json!({}));
    ping["token"] = json!(&grant.token);
    stream
        .write_all(format!("{ping}\n").as_bytes())
        .await
        .unwrap();
    let mut reply = String::new();
    stream.read_line(&mut reply).await.unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&reply).unwrap()["error"]["code"],
        -32001
    );
    stop.send(()).unwrap();
    task.await.unwrap().unwrap();
    assert!(!path.exists());
}

#[tokio::test]
async fn expiry_and_read_only_item_and_schedule_boundaries() {
    let (server, lookup) = mcp();
    seed(&lookup, "A", "chat-a", "bot-a").await;
    seed(&lookup, "B", "chat-b", "bot-b").await;
    let scopes = json!([
        "item_add",
        "item_show",
        "schedule_save",
        "schedule_list",
        "schedule_toggle",
        "schedule_run_now"
    ]);
    let write = |project: &str, conversation: &str, bot: &str, read_only| {
        let policy = serde_json::from_value(json!({
            "projectId":project, "conversationId":conversation, "botId":bot, "readOnly":read_only, "scopes":scopes
        })).unwrap();
        server
            .grants()
            .issue(policy, Duration::from_secs(1))
            .unwrap()
    };
    let a = write("A", "chat-a", "bot-a", false);
    let b = write("B", "chat-b", "bot-b", false);
    let ro = write("A", "chat-a", "bot-a", true);
    let item = server
        .call(&a.token, "item_add", json!({"title":"Test item"}))
        .await
        .unwrap();
    assert_eq!(
        server
            .call(&b.token, "item_show", json!({"item":item["id"]}))
            .await
            .unwrap_err()
            .code,
        ErrorCode::NotFound
    );
    assert_eq!(
        server
            .call(&ro.token, "item_add", json!({"title":"Forbidden"}))
            .await
            .unwrap_err()
            .code,
        ErrorCode::Forbidden
    );
    let schedule = server
        .call(
            &a.token,
            "schedule_save",
            json!({
                "name":"Daily review", "prompt":"Review items", "kind":"daily", "localTime":"09:30"
            }),
        )
        .await
        .unwrap();
    assert_eq!(
        server
            .call(
                &b.token,
                "schedule_toggle",
                json!({"scheduleId":schedule["id"],"enabled":false})
            )
            .await
            .unwrap_err()
            .code,
        ErrorCode::NotFound
    );
    let queued = server
        .call(
            &a.token,
            "schedule_run_now",
            json!({"scheduleId":schedule["id"]}),
        )
        .await
        .unwrap();
    assert_eq!(queued["data"]["state"], "queued");
    assert_eq!(lookup.pending_schedule_runs(10).await.unwrap().len(), 1);
    let visible = server
        .call(&ro.token, "schedule_list", json!({}))
        .await
        .unwrap();
    assert_eq!(visible[0]["runs"][0]["id"], queued["id"]);
    tokio::time::sleep(Duration::from_millis(1050)).await;
    assert!(server.grants().authorize(&a.token).is_none());
}

#[derive(Default)]
struct Credentials(Mutex<HashMap<String, String>>);

#[async_trait]
impl CredentialStoreApi for Credentials {
    async fn get_secret(&self, reference: &str) -> CoreResult<Option<String>> {
        Ok(self.0.lock().unwrap().get(reference).cloned())
    }
    async fn set_secret(&self, reference: &str, secret: &str) -> CoreResult<()> {
        self.0
            .lock()
            .unwrap()
            .insert(reference.into(), secret.into());
        Ok(())
    }
    async fn delete_secret(&self, reference: &str) -> CoreResult<()> {
        self.0.lock().unwrap().remove(reference);
        Ok(())
    }
}

const SECRET: &str = "test-webhook-key";
const PUBLIC_KEY: &str = "0707070707070707070707070707070707070707070707070707070707070707";

async fn source(store: &SqliteConnectorStore, creds: &Credentials, id: &str, provider: Provider) {
    creds
        .set_secret(
            id,
            if provider == Provider::Discord {
                PUBLIC_KEY
            } else {
                SECRET
            },
        )
        .await
        .unwrap();
    store
        .save_webhook(WebhookSource {
            id: id.into(),
            bot_id: format!("bot-{id}"),
            provider,
            secret_ref: id.into(),
            enabled: true,
        })
        .await
        .unwrap();
}

fn sign(secret: &str, data: &str) -> String {
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(secret.as_bytes()).unwrap();
    mac.update(data.as_bytes());
    hex::encode(mac.finalize().into_bytes())
}

fn delivery<'a>(server: &'a LiveServer, id: &str, body: &str) -> TestRequest<'a> {
    let request = server
        .post(&format!("/hooks/{id}"))
        .header("content-type", "application/json");
    TestRequest {
        builder: request.builder.body(body.to_owned()),
        ..request
    }
}

fn now_millis() -> u64 {
    (time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as u64
}

#[tokio::test]
async fn one_sources_flood_cannot_exhaust_a_second_sources_rate_budget() {
    let store = Arc::new(SqliteConnectorStore::in_memory().unwrap());
    let creds = Arc::new(Credentials::default());
    source(&store, &creds, "a", Provider::Generic).await;
    source(&store, &creds, "b", Provider::Generic).await;
    let limits = RateLimits {
        per_source: 2,
        total: 8,
        ..RateLimits::default()
    };
    let server = WebhookServer::with_limits(
        store.clone(),
        creds,
        store.clone(),
        limits,
        DedupStore::default(),
    );
    let live = LiveServer::start(server.router()).await;
    let body = "{\"event\": \"same-peer\"}";
    for expected in [401, 401, 429, 429, 429] {
        let call = delivery(&live, "a", body)
            .header("x-webhook-signature", "sha256=bad")
            .send()
            .await
            .unwrap();
        assert_eq!(call.status().as_u16(), expected);
    }
    let result = delivery(&live, "b", body)
        .header(
            "x-webhook-signature",
            format!("sha256={}", sign(SECRET, body)),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(result.status(), StatusCode::OK);
    let events = store.pending_webhooks(10).await.unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].1.bot_id, "bot-b");
}

#[tokio::test]
async fn unknown_source_flood_does_not_spend_registered_quota() {
    let store = Arc::new(SqliteConnectorStore::in_memory().unwrap());
    let creds = Arc::new(Credentials::default());
    source(&store, &creds, "registered", Provider::Generic).await;
    let limits = RateLimits {
        total: 1,
        ..RateLimits::default()
    };
    let server =
        WebhookServer::with_limits(store.clone(), creds, store, limits, DedupStore::default());
    let live = LiveServer::start(server.router()).await;
    for index in 0..200 {
        let reply = delivery(&live, &format!("unknown-{index}"), "{}")
            .send()
            .await
            .unwrap();
        assert_eq!(
            reply.status(),
            if index < 60 {
                StatusCode::UNAUTHORIZED
            } else {
                StatusCode::TOO_MANY_REQUESTS
            }
        );
    }
    let reply = delivery(&live, "registered", "{}")
        .header(
            "x-webhook-signature",
            format!("sha256={}", sign(SECRET, "{}")),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(reply.status(), StatusCode::OK);
}

#[tokio::test]
async fn accepts_more_than_a_full_window_of_deliveries_and_deduplicates_recent_replays() {
    let store = Arc::new(SqliteConnectorStore::in_memory().unwrap());
    let creds = Arc::new(Credentials::default());
    source(&store, &creds, "registered", Provider::Generic).await;
    let limits = RateLimits {
        per_source: 1200,
        ..RateLimits::default()
    };
    let server = WebhookServer::with_limits(
        store.clone(),
        creds,
        store.clone(),
        limits,
        DedupStore::default(),
    );
    let live = LiveServer::start(server.router()).await;
    let signature = format!("sha256={}", sign(SECRET, "{}"));
    let send = |id: String| {
        delivery(&live, "registered", "{}")
            .header("x-webhook-signature", &signature)
            .header("x-webhook-delivery", id)
            .send()
    };
    for id in 0..1025 {
        let reply = send(id.to_string()).await.unwrap();
        assert_eq!(reply.status(), StatusCode::OK, "delivery {id}");
        assert_eq!(reply.json::<Value>().await.unwrap()["duplicate"], false);
    }
    let replay = send("1024".into()).await.unwrap();
    assert_eq!(replay.status(), StatusCode::OK);
    assert_eq!(replay.json::<Value>().await.unwrap()["duplicate"], true);
    let expired = send("0".into()).await.unwrap();
    assert_eq!(expired.status(), StatusCode::OK);
    assert_eq!(expired.json::<Value>().await.unwrap()["duplicate"], false);
}

#[tokio::test]
async fn gitlab_delivery_ids_and_generic_fingerprints_are_deduplicated_per_source() {
    let store = Arc::new(SqliteConnectorStore::in_memory().unwrap());
    let creds = Arc::new(Credentials::default());
    source(&store, &creds, "gitlab", Provider::Gitlab).await;
    source(&store, &creds, "generic", Provider::Generic).await;
    source(&store, &creds, "generic-two", Provider::Generic).await;
    let live =
        LiveServer::start(WebhookServer::new(store.clone(), creds, store.clone()).router()).await;
    let body = r#"{"object_kind":"merge_request","action":"update"}"#;
    for duplicated in [false, true] {
        let result = delivery(&live, "gitlab", body)
            .header("x-gitlab-token", SECRET)
            .header("idempotency-key", "unique-1")
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(result["duplicate"], duplicated);
        let result = delivery(&live, "generic", body)
            .header(
                "x-webhook-signature",
                format!("sha256={}", sign(SECRET, body)),
            )
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(result["duplicate"], duplicated);
    }
    let second = delivery(&live, "generic-two", body)
        .header(
            "x-webhook-signature",
            format!("sha256={}", sign(SECRET, body)),
        )
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(second["duplicate"], false);
    let events = store.pending_webhooks(10).await.unwrap();
    assert_eq!(events.len(), 3);
    assert_eq!(events[0].1.delivery_id, "unique-1");
    assert!(events[1].1.delivery_id.starts_with("sha256:"));
    assert!(store.acknowledge_webhook(events[0].0).await.unwrap());
    assert_eq!(store.pending_webhooks(10).await.unwrap().len(), 2);
}

struct TestDiscordVerifier;
impl DiscordSignatureVerifier for TestDiscordVerifier {
    fn verify(&self, key: &[u8; 32], message: &[u8], signature: &[u8; 64]) -> bool {
        key == &[7; 32]
            && message
                .get(10..)
                .is_some_and(|body| body.starts_with(b"{\"type\":"))
            && signature == &[9; 64]
    }
}

#[tokio::test]
async fn verifies_and_deduplicates_github_linear_slack_and_native_discord() {
    let store = Arc::new(SqliteConnectorStore::in_memory().unwrap());
    let creds = Arc::new(Credentials::default());
    for (id, provider) in [
        ("github", Provider::Github),
        ("linear", Provider::Linear),
        ("slack", Provider::Slack),
        ("discord", Provider::Discord),
    ] {
        source(&store, &creds, id, provider).await;
    }
    let server = WebhookServer::new(store.clone(), creds, store.clone())
        .with_discord_verifier(Arc::new(TestDiscordVerifier));
    let live = LiveServer::start(server.router()).await;
    let now = now_millis();
    let ts = now / 1000;
    let linear = format!(r#"{{"type":"Issue","webhookTimestamp":{now}}}"#);
    let slack = r#"{"type":"event_callback","event_id":"ev-1","event":{"type":"message"}}"#;
    let github = r#"{"action":"opened"}"#;
    let discord = |body| {
        delivery(&live, "discord", body)
            .header("x-signature-timestamp", ts.to_string())
            .header("x-signature-ed25519", "09".repeat(64))
    };
    let ping = discord(r#"{"type":1}"#)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(ping, json!({"type":1}));
    for duplicate in [false, true] {
        for request in [
            delivery(&live, "github", github)
                .header("x-github-event", "pull_request")
                .header("x-github-delivery", "github-1")
                .header(
                    "x-hub-signature-256",
                    format!("sha256={}", sign(SECRET, github)),
                ),
            delivery(&live, "linear", &linear)
                .header("linear-delivery", "linear-1")
                .header("linear-signature", sign(SECRET, &linear)),
            delivery(&live, "slack", slack)
                .header("x-slack-request-timestamp", ts.to_string())
                .header(
                    "x-slack-signature",
                    format!("v0={}", sign(SECRET, &format!("v0:{ts}:{slack}"))),
                ),
        ] {
            let result = request
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json::<Value>()
                .await
                .unwrap();
            assert_eq!(result["duplicate"], duplicate);
        }
        let result = discord(r#"{"type":2,"id":"d-1"}"#)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(result, json!({"type":5}));
    }
    assert_eq!(store.pending_webhooks(10).await.unwrap().len(), 4);
}

#[tokio::test]
async fn rejects_wrong_hmac_gitlab_token_and_signed_replays() {
    let store = Arc::new(SqliteConnectorStore::in_memory().unwrap());
    let creds = Arc::new(Credentials::default());
    for (id, provider) in [
        ("generic", Provider::Generic),
        ("linear", Provider::Linear),
        ("gitlab", Provider::Gitlab),
        ("slack", Provider::Slack),
    ] {
        source(&store, &creds, id, provider).await;
    }
    let live =
        LiveServer::start(WebhookServer::new(store.clone(), creds, store.clone()).router()).await;
    let body = r#"{"id":"same"}"#;
    let now = now_millis();
    let stale = now / 1000 - 600;
    let future = now / 1000 + 600;
    let linear = format!(r#"{{"type":"Issue","webhookTimestamp":{}}}"#, now - 120_000);
    let mac = sign(SECRET, body);
    let mut last_byte = mac.clone();
    last_byte.pop();
    last_byte.push(if mac.ends_with('0') { '1' } else { '0' });
    for request in [
        delivery(&live, "generic", body)
            .header("x-webhook-signature", format!("sha256={last_byte}")),
        delivery(&live, "generic", body).header("x-webhook-signature", "sha256=short"),
        delivery(&live, "gitlab", body).header("x-gitlab-token", "test-webhook-keY"),
        delivery(&live, "linear", &linear).header("linear-signature", sign(SECRET, &linear)),
        delivery(&live, "slack", body)
            .header("x-slack-request-timestamp", stale.to_string())
            .header(
                "x-slack-signature",
                format!("v0={}", sign(SECRET, &format!("v0:{stale}:{body}"))),
            ),
        delivery(&live, "generic", body)
            .header("x-webhook-timestamp", future.to_string())
            .header(
                "x-webhook-signature",
                format!("sha256={}", sign(SECRET, &format!("{future}.{body}"))),
            ),
    ] {
        assert_eq!(
            request.send().await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
    }
    assert!(store.pending_webhooks(10).await.unwrap().is_empty());
}

#[tokio::test]
async fn dedup_reservations_abort_on_failure_and_expire_without_evicting_other_sources() {
    let store = DedupStore::new(Duration::from_secs(1), 2, 1);
    let Reservation::New(a) = store.reserve("a", "one") else {
        panic!()
    };
    assert!(matches!(store.reserve("a", "one"), Reservation::Busy));
    assert!(matches!(store.reserve("a", "two"), Reservation::Busy));
    drop(a);
    let Reservation::New(a) = store.reserve("a", "one") else {
        panic!()
    };
    a.complete();
    let Reservation::New(b) = store.reserve("b", "one") else {
        panic!()
    };
    b.complete();
    assert!(matches!(store.reserve("a", "one"), Reservation::Duplicate));
    assert!(matches!(store.reserve("c", "one"), Reservation::Busy));
    tokio::time::sleep(Duration::from_millis(1050)).await;
    assert!(matches!(store.reserve("c", "one"), Reservation::New(_)));
}

struct FailingSink;
#[async_trait]
impl WebhookSink for FailingSink {
    async fn dispatch(&self, _: WebhookEvent) -> CoreResult<()> {
        Err(elo_protocol::error::CoreError::internal("transient"))
    }
}

#[tokio::test]
async fn failed_dispatch_can_be_retried() {
    let store = Arc::new(SqliteConnectorStore::in_memory().unwrap());
    let creds = Arc::new(Credentials::default());
    source(&store, &creds, "generic", Provider::Generic).await;
    let live =
        LiveServer::start(WebhookServer::new(store, creds, Arc::new(FailingSink)).router()).await;
    for _ in 0..2 {
        let reply = delivery(&live, "generic", "{}")
            .header(
                "x-webhook-signature",
                format!("sha256={}", sign(SECRET, "{}")),
            )
            .send()
            .await
            .unwrap();
        assert_eq!(reply.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            reply.json::<Value>().await.unwrap()["error"],
            "dispatch_unavailable"
        );
    }
}

fn fixture_connector(config: ConnectorConfig) -> Connector {
    Connector {
        id: String::new(),
        bot_id: "bot-a".into(),
        name: "Example".into(),
        enabled: true,
        config,
    }
}

fn github_config() -> ConnectorConfig {
    ConnectorConfig::Github {
        api_base: "https://api.github.com/".parse().unwrap(),
        token_ref: "forge-key".into(),
    }
}

#[tokio::test]
async fn connector_sqlite_store_persists_and_validates_child_routing() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("core.sqlite");
    let store = SqliteConnectorStore::open(&path).unwrap();
    let chat = store
        .save_connector(fixture_connector(ConnectorConfig::Slack {
            team_id: "team".into(),
            app_id: "app".into(),
            bot_token_ref: "slack-key".into(),
            app_token_ref: None,
        }))
        .await
        .unwrap();
    let thread = store
        .save_thread(ChatThread {
            id: "".into(),
            connector_id: chat.id.clone(),
            external_id: "thread-1".into(),
            bot_id: "bot-a".into(),
            conversation_id: "conv-a".into(),
            metadata: json!({"channel":"general"}),
        })
        .await
        .unwrap();
    let forge = store
        .save_connector(fixture_connector(github_config()))
        .await
        .unwrap();
    let rule = store
        .save_repo_rule(RepoRule {
            id: "".into(),
            connector_id: forge.id.clone(),
            bot_id: "bot-a".into(),
            repository: "owner/repo".into(),
            enabled: true,
            own_accounts: vec![],
        })
        .await
        .unwrap();
    assert_eq!(
        store
            .save_repo_rule(RepoRule {
                bot_id: "bot-b".into(),
                ..rule.clone()
            })
            .await
            .unwrap_err()
            .code,
        ErrorCode::Forbidden
    );
    drop(store);

    let store = SqliteConnectorStore::open(path).unwrap();
    assert_eq!(
        store.thread(&chat.id, "thread-1").await.unwrap().unwrap(),
        thread
    );
    assert_eq!(store.repo_rule(&rule.id).await.unwrap().unwrap(), rule);
    assert_eq!(store.connectors(Some("bot-b")).await.unwrap(), vec![]);
    assert!(store.remove_connector(&forge.id).await.unwrap());
    assert!(store.repo_rule(&rule.id).await.unwrap().is_none());
    assert!(store.remove_connector(&chat.id).await.unwrap());
    assert!(store.threads(None).await.unwrap().is_empty());
}

struct StaticReader(PollPage);
#[async_trait]
impl ForgeReader for StaticReader {
    async fn read(
        &self,
        _: &Connector,
        _: &RepoRule,
        _: PollMode,
        _: Option<&str>,
    ) -> CoreResult<PollPage> {
        Ok(self.0.clone())
    }
}

#[derive(Default)]
struct ForgeEvents(Mutex<Vec<String>>);
#[async_trait]
impl ForgeSink for ForgeEvents {
    async fn dispatch(&self, _: &RepoRule, event: ForgeEvent) -> CoreResult<()> {
        self.0.lock().unwrap().push(event.id);
        Ok(())
    }
}

#[tokio::test]
async fn forge_poll_modes_filter_own_account_and_remember_dispatched_events() {
    let store = Arc::new(SqliteConnectorStore::in_memory().unwrap());
    let connector = store
        .save_connector(fixture_connector(github_config()))
        .await
        .unwrap();
    let rule = store
        .save_repo_rule(RepoRule {
            id: "".into(),
            connector_id: connector.id,
            bot_id: "bot-a".into(),
            repository: "owner/repo".into(),
            enabled: true,
            own_accounts: vec!["SELF".into()],
        })
        .await
        .unwrap();
    let event = |id: &str, actor: &str, actor_id: &str| ForgeEvent {
        id: id.into(),
        provider: Provider::Github,
        repository: rule.repository.clone(),
        kind: "review".into(),
        actor: Some(actor.into()),
        actor_id: Some(actor_id.into()),
        payload: json!({}),
    };
    let page = PollPage {
        events: vec![
            event("own-login", "self", "9"),
            event("own-id", "renamed", "8"),
            event("other", "reviewer", "10"),
        ],
        own_accounts: vec!["8".into()],
        next_cursor: Some("3".into()),
    };
    for mode in [PollMode::ForgeEvents, PollMode::RepoRules] {
        let sink = Arc::new(ForgeEvents::default());
        let poller = ForgePoller::new(
            store.clone(),
            Arc::new(StaticReader(page.clone())),
            sink.clone(),
            &rule.id,
            mode,
        );
        assert_eq!(poller.tick().await.unwrap(), 1);
        assert_eq!(poller.tick().await.unwrap(), 0);
        assert_eq!(*sink.0.lock().unwrap(), vec!["other"]);
    }
}

async fn rpc(module: &ConnectorsMcpModule, method: &str, params: Value) -> RpcResponse {
    module
        .handle_rpc(RpcRequest {
            id: "rpc-1".into(),
            method: method.into(),
            params,
            timeout_ms: Some(3000),
        })
        .await
}

#[tokio::test]
async fn core_module_exposes_connectors_webhooks_repo_rules_and_grants() {
    let dir = tempfile::tempdir().unwrap();
    let module = ConnectorsMcpModule::open(
        dir.path().join("core.sqlite"),
        Arc::new(Credentials::default()),
    )
    .unwrap();
    assert_eq!(module.domain_id(), DomainId::ConnectorsMcp);
    let saved = rpc(
        &module,
        "connectors.save",
        json!({
            "id": "", "botId": "bot-a", "name": "GitHub", "provider": "github",
            "apiBase":"https://api.github.com/", "tokenRef":"credential"
        }),
    )
    .await;
    assert!(saved.ok, "{saved:?}");
    let connector = saved.result.unwrap();
    let rules = rpc(
        &module,
        "repo_rules.save",
        json!({
            "id":"", "connectorId":connector["id"], "botId":"bot-a", "repository":"owner/repo"
        }),
    )
    .await;
    assert!(rules.ok, "{rules:?}");
    let webhook = rpc(
        &module,
        "webhooks.save",
        json!({"botId":"bot-a","provider":"generic","secretRef":"hook-key"}),
    )
    .await;
    assert!(webhook.ok, "{webhook:?}");
    let hooks = rpc(&module, "webhooks.list", Value::Null)
        .await
        .result
        .unwrap();
    assert_eq!(hooks.as_array().unwrap().len(), 1);
    let issued = rpc(
        &module,
        "mcp.grant",
        json!({"ttlSeconds":60,"projectId":"p"}),
    )
    .await;
    assert!(issued.ok, "{issued:?}");
    let issued = issued.result.unwrap();
    let data = json!({"token":issued["token"],"request":request(1,"tools/list",json!({}))});
    let result = rpc(&module, "mcp.request", data.clone())
        .await
        .result
        .unwrap();
    assert_eq!(result["result"]["tools"], json!([]));
    let revoked = rpc(&module, "mcp.revoke", json!({"id":issued["id"]})).await;
    assert_eq!(revoked.result.unwrap()["revoked"], true);
    assert_eq!(
        rpc(&module, "mcp.request", data).await.result.unwrap()["error"]["code"],
        -32001
    );
    assert_eq!(
        rpc(&module, "not_a_method", Value::Null)
            .await
            .error
            .unwrap()
            .code,
        ErrorCode::NotFound
    );
    module.shutdown().await.unwrap();
}

#[tokio::test]
async fn legacy_webhooks_are_listed_and_received_after_cutover() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("core.sqlite");
    let db = rusqlite::Connection::open(&path).unwrap();
    db.execute_batch(
        "CREATE TABLE bot_webhooks (
            id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, name TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1, filters_json TEXT NOT NULL DEFAULT '{}',
            secret_set_at INTEGER NOT NULL, created_at INTEGER NOT NULL, last_call_at INTEGER,
            kind TEXT NOT NULL DEFAULT 'generic' CHECK (kind IN ('generic', 'github', 'gitlab')),
            secret_ref TEXT, secret_hash TEXT CHECK (secret_hash IS NULL OR length(secret_hash) = 64)
        );"
    ).unwrap();
    let hash = hex::encode(Sha256::digest(SECRET));
    let hooks = [
        (
            "generic",
            "bot-a",
            "generic",
            None,
            Some(hash.as_str()),
            true,
        ),
        (
            "github",
            "bot-b",
            "github",
            Some("keychain://github"),
            None,
            true,
        ),
        (
            "gitlab",
            "bot-c",
            "gitlab",
            Some("keychain://gitlab"),
            None,
            true,
        ),
        (
            "disabled",
            "bot-d",
            "generic",
            None,
            Some(hash.as_str()),
            false,
        ),
    ];
    for (id, bot_id, kind, reference, hash, enabled) in hooks {
        db.execute(
            "INSERT INTO bot_webhooks VALUES (?1, ?2, 'Legacy name', ?3, '{\"pick\":[\"body.subject\"]}',
                170, 100, 180, ?4, ?5, ?6)",
            rusqlite::params![id, bot_id, enabled, kind, reference, hash],
        ).unwrap();
    }
    drop(db);
    let creds = Arc::new(Credentials::default());
    for reference in ["keychain://github", "keychain://gitlab"] {
        creds.set_secret(reference, SECRET).await.unwrap();
    }
    let module = ConnectorsMcpModule::open(&path, creds.clone()).unwrap();
    let list = rpc(&module, "webhooks.list", Value::Null)
        .await
        .result
        .unwrap();
    assert_eq!(list.as_array().unwrap().len(), hooks.len());
    for (id, bot_id, kind, reference, _, enabled) in hooks {
        let item = list
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == id)
            .unwrap();
        assert_eq!(item["botId"], bot_id);
        assert_eq!(item["provider"], kind);
        assert_eq!(item["secretRef"], reference.unwrap_or_default());
        assert_eq!(item["enabled"], enabled);
        assert!(item.get("legacySecretHash").is_none());
        assert_eq!(
            item["metadata"],
            json!({
                "name":"Legacy name", "filters":{"pick":["body.subject"]},
                "secretSetAt":170, "createdAt":100, "lastCallAt":180
            })
        );
    }
    let live = LiveServer::start(module.webhook_router()).await;
    let signature = format!("sha256={}", sign(SECRET, "{}"));
    for (id, name, value, status) in [
        (
            "generic",
            "authorization",
            format!("Bearer {SECRET}"),
            StatusCode::OK,
        ),
        ("github", "x-hub-signature-256", signature, StatusCode::OK),
        ("gitlab", "x-gitlab-token", SECRET.into(), StatusCode::OK),
        (
            "disabled",
            "x-moshi-webhook-secret",
            SECRET.into(),
            StatusCode::UNAUTHORIZED,
        ),
        (
            "generic",
            "x-moshi-webhook-secret",
            hash.clone(),
            StatusCode::UNAUTHORIZED,
        ),
    ] {
        let reply = delivery(&live, id, "{}")
            .header(name, value)
            .send()
            .await
            .unwrap();
        assert_eq!(reply.status(), status, "{id}");
    }
    assert_eq!(
        delivery(&live, &format!("generic/{SECRET}"), "{}")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    let store = SqliteConnectorStore::open(&path).unwrap();
    let mut bots: Vec<_> = store
        .pending_webhooks(10)
        .await
        .unwrap()
        .into_iter()
        .map(|(_, event)| event.bot_id)
        .collect();
    bots.sort();
    assert_eq!(bots, ["bot-a", "bot-b", "bot-c"]);
    assert!(
        rpc(&module, "webhooks.remove", json!({"id":"gitlab"}))
            .await
            .ok
    );
    rusqlite::Connection::open(&path)
        .unwrap()
        .execute(
            "INSERT INTO bot_webhooks (id, bot_id, name, secret_set_at, created_at, secret_hash)
         VALUES ('later', 'bot-a', 'Added after first startup', 201, 200, ?1)",
            [hash],
        )
        .unwrap();
    let reopened = ConnectorsMcpModule::open(&path, creds).unwrap();
    let list = rpc(&reopened, "webhooks.list", Value::Null)
        .await
        .result
        .unwrap();
    let ids: Vec<_> = list
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["disabled", "generic", "github", "later"]);
}

#[tokio::test]
async fn live_router_can_be_merged_with_mcp() {
    let dir = tempfile::tempdir().unwrap();
    let module = ConnectorsMcpModule::open(
        dir.path().join("core.sqlite"),
        Arc::new(Credentials::default()),
    )
    .unwrap();
    let live = LiveServer::start(module.mcp().router().merge(module.webhook_router())).await;
    assert_eq!(
        live.post("/mcp").send().await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        delivery(&live, "missing", "{}")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
}

struct BlockingSink {
    started: tokio::sync::Notify,
    release: tokio::sync::Notify,
}

#[async_trait]
impl WebhookSink for BlockingSink {
    async fn dispatch(&self, event: WebhookEvent) -> CoreResult<()> {
        if event.source_id == "a" {
            self.started.notify_one();
            self.release.notified().await;
        }
        Ok(())
    }
}

#[tokio::test]
async fn held_source_permit_leaves_capacity_for_other_sources() {
    let store = Arc::new(SqliteConnectorStore::in_memory().unwrap());
    let creds = Arc::new(Credentials::default());
    source(&store, &creds, "a", Provider::Generic).await;
    source(&store, &creds, "b", Provider::Generic).await;
    let sink = Arc::new(BlockingSink {
        started: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
    });
    let limits = RateLimits {
        in_flight_per_source: 1,
        in_flight_total: 2,
        ..RateLimits::default()
    };
    let server =
        WebhookServer::with_limits(store, creds, sink.clone(), limits, DedupStore::default());
    let live = Arc::new(LiveServer::start(server.router()).await);
    let signature = format!("sha256={}", sign(SECRET, "{}"));
    let signature_a = signature.clone();
    let live_a = live.clone();
    let a = tokio::spawn(async move {
        delivery(&live_a, "a", "{}")
            .header("x-webhook-signature", signature_a)
            .send()
            .await
            .unwrap()
            .status()
    });
    tokio::time::timeout(Duration::from_secs(1), sink.started.notified())
        .await
        .unwrap();
    let second_a = delivery(&live, "a", "{}")
        .header("x-webhook-signature", &signature)
        .send()
        .await
        .unwrap();
    let b = delivery(&live, "b", "{}")
        .header("x-webhook-signature", &signature)
        .send()
        .await
        .unwrap();
    sink.release.notify_one();
    assert_eq!(second_a.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(b.status(), StatusCode::OK);
    assert_eq!(a.await.unwrap(), StatusCode::OK);
}
