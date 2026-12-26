use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use elo_mobile::auth::{AuthService, PermissionScope};
use elo_mobile::firewall::Command;
use elo_mobile::handlers::artifacts::ArtifactRoot;
use elo_mobile::handlers::notifications::ApnsAllowlist;
use elo_mobile::handlers::{
    Endpoint, MobileHandlers, ProjectRoot, RequestContext, TerminalSubscription,
};
use elo_mobile::persistence::DeviceStore;
use elo_mobile::protocol::{DirectEndpoint, DirectKind, PairResponse, PushEvent, PushKind};
use elo_mobile::terminal_stream::{FrameKind, TerminalFrame, gunzip};
use elo_mobile::{MobileModule, MobileServer, ServerConfig};
use elo_protocol::domain::DomainId;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::rpc::RpcRequest;
use elo_protocol::traits::CoreModule;
use serde_json::{Value, json};
use tokio::io::{
    AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader, DuplexStream,
};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use url::Url;

struct Backend {
    root: String,
    calls: AtomicUsize,
    builds: AtomicUsize,
    version: AtomicUsize,
    terminal_owner: std::sync::Mutex<Option<String>>,
}

const GAPPED_CURSOR: u64 = 9;

#[async_trait]
impl MobileHandlers for Backend {
    async fn workspace_version(&self) -> CoreResult<Option<[u8; 32]>> {
        Ok(Some([self.version.load(Ordering::SeqCst) as u8; 32]))
    }

    async fn workspace(&self) -> CoreResult<Value> {
        self.builds.fetch_add(1, Ordering::SeqCst);
        Ok(json!({
            "hosts":[{"id":"local","isLocal":true,"authRef":"local-token"}],
            "sessions":[{"id":"inside","hostID":"local","directory":self.root},
                {"id":"outside","hostID":"local","directory":"/some/other/project"}],
            "tasks":[{"id":"inside-task","sessionID":"inside","stageID":"one"},
                {"id":"outside-task","sessionID":"outside","stageID":"two"}],
            "stages":[{"id":"one"},{"id":"two"}]
        }))
    }

    async fn resolve_project(&self, id: &str) -> CoreResult<Option<ProjectRoot>> {
        Ok((id == "repo").then(|| ProjectRoot {
            host_id: "local".to_owned(),
            path: self.root.clone(),
        }))
    }

    fn supports(&self, _command: Command) -> bool {
        true
    }
    fn supports_endpoint(&self, _endpoint: Endpoint) -> bool {
        true
    }
    fn supports_terminal_stream(&self) -> bool {
        true
    }

    async fn command(
        &self,
        _context: RequestContext<'_>,
        command: Command,
        input: Value,
    ) -> CoreResult<Value> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Ok(
            json!({"command":command.name(),"input":input,"large":"terminal output ".repeat(200),"token":"hidden"}),
        )
    }

    async fn endpoint(
        &self,
        context: RequestContext<'_>,
        endpoint: Endpoint,
        input: Value,
    ) -> CoreResult<Value> {
        match endpoint {
            Endpoint::TerminalOpen => {
                *self.terminal_owner.lock().unwrap() = Some(context.device_id.to_owned());
                Ok(
                    json!({"connectionId":"terminal-1","transport":"shell","generation":"one","resumed":false}),
                )
            }
            Endpoint::NotificationsRegister => {
                Ok(json!({"registered":true,"fingerprint":input["macFingerprint"]}))
            }
            _ => Ok(json!({"ok":true})),
        }
    }

    async fn terminal_stream(
        &self,
        context: RequestContext<'_>,
        id: &str,
        cursor: u64,
        _resync: bool,
    ) -> CoreResult<TerminalSubscription> {
        if id != "terminal-1"
            || self.terminal_owner.lock().unwrap().as_deref() != Some(context.device_id)
        {
            return Err(CoreError::not_found("terminal attachment expired"));
        }
        let (send, frames) = mpsc::channel(2);
        let (kind, payload) = if cursor == GAPPED_CURSOR {
            (FrameKind::GapError, Vec::new())
        } else {
            (FrameKind::Data, b"hello".to_vec())
        };
        send.try_send(TerminalFrame {
            kind,
            cursor: cursor + 1,
            truncated: false,
            payload,
        })
        .unwrap();
        send.try_send(TerminalFrame::exit(cursor + 1, 0)).unwrap();
        Ok(TerminalSubscription {
            initial_cursor: cursor,
            frames,
        })
    }
}

trait TestIo: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> TestIo for T {}

enum Loopback {
    Tcp(TcpListener),
    Memory(mpsc::Receiver<DuplexStream>),
}

impl axum::serve::Listener for Loopback {
    type Io = Box<dyn TestIo>;
    type Addr = std::net::SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        match self {
            Self::Tcp(listener) => {
                let (stream, address) = axum::serve::Listener::accept(listener).await;
                (Box::new(stream), address)
            }
            Self::Memory(receiver) => {
                let socket = match receiver.recv().await {
                    Some(socket) => socket,
                    None => std::future::pending().await,
                };
                (Box::new(socket), "127.0.0.1:12345".parse().unwrap())
            }
        }
    }

    fn local_addr(&self) -> std::io::Result<Self::Addr> {
        match self {
            Self::Tcp(listener) => listener.local_addr(),
            Self::Memory(_) => Ok("127.0.0.1:12345".parse().unwrap()),
        }
    }
}

struct TestServer {
    server: MobileServer,
    backend: Arc<Backend>,
    address: std::net::SocketAddr,
    memory: Option<mpsc::Sender<DuplexStream>>,
    task: tokio::task::JoinHandle<()>,
    root: tempfile::TempDir,
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl TestServer {
    async fn start() -> Self {
        let root = tempfile::tempdir().unwrap();
        let backend = Arc::new(Backend {
            root: root.path().to_str().unwrap().to_owned(),
            calls: AtomicUsize::new(0),
            builds: AtomicUsize::new(0),
            version: AtomicUsize::new(0),
            terminal_owner: Default::default(),
        });
        let (listener, memory) = match TcpListener::bind(("127.0.0.1", 0)).await {
            Ok(listener) => (Loopback::Tcp(listener), None),
            Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
                let (send, receive) = mpsc::channel(16);
                (Loopback::Memory(receive), Some(send))
            }
            Err(error) => panic!("loopback listener failed: {error}"),
        };
        let address = axum::serve::Listener::local_addr(&listener).unwrap();
        let config = ServerConfig {
            apns_bundles: ApnsAllowlist::new(["org.fork.moshi".to_owned()]).unwrap(),
            direct_endpoints: vec![DirectEndpoint {
                url: format!("https://{address}"),
                fingerprint: "f".repeat(64),
                kind: DirectKind::Tailscale,
            }],
            ..Default::default()
        };
        let auth = Arc::new(AuthService::new(Arc::new(
            DeviceStore::in_memory().unwrap(),
        )));
        let server = MobileServer::new(config, auth, backend.clone());
        let router = server.router();
        let task = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        Self {
            root,
            server,
            backend,
            address,
            memory,
            task,
        }
    }

    async fn connect(&self) -> Box<dyn TestIo> {
        if let Some(memory) = &self.memory {
            let (client, server) = tokio::io::duplex(32 * 1024);
            memory.send(server).await.unwrap();
            Box::new(client)
        } else {
            Box::new(TcpStream::connect(self.address).await.unwrap())
        }
    }

    async fn raw(
        &self,
        method: &str,
        path: &str,
        token: Option<&str>,
        headers: &[(&str, &str)],
        body: Option<Value>,
    ) -> RawResponse {
        let mut socket = self.connect().await;
        let mut request = format!(
            "{method} {path} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n",
            self.address
        );
        if let Some(token) = token {
            request.push_str(&format!("Authorization: Bearer {token}\r\n"));
        }
        for (key, value) in headers {
            request.push_str(&format!("{key}: {value}\r\n"));
        }
        if let Some(body) = body {
            let body = serde_json::to_string(&body).unwrap();
            request.push_str(&format!(
                "Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            ));
        } else {
            request.push_str("\r\n");
        }
        socket.write_all(request.as_bytes()).await.unwrap();
        let mut stream = BufReader::new(socket);
        let mut status = String::new();
        tokio::time::timeout(Duration::from_secs(3), stream.read_line(&mut status))
            .await
            .unwrap()
            .unwrap();
        let status = status
            .split_whitespace()
            .nth(1)
            .expect("HTTP status")
            .parse()
            .unwrap();
        let mut headers = HashMap::new();
        loop {
            let mut line = String::new();
            stream.read_line(&mut line).await.unwrap();
            if line == "\r\n" {
                break;
            }
            let (key, value) = line.split_once(':').unwrap();
            headers.insert(key.to_ascii_lowercase(), value.trim().to_owned());
        }
        RawResponse {
            status,
            headers,
            stream,
        }
    }

    fn invitation(&self, scope: PermissionScope) -> String {
        self.server
            .auth()
            .create_pairing(
                &Url::parse(&format!("https://{}", self.address)).unwrap(),
                &"f".repeat(64),
                scope,
            )
            .unwrap()
    }

    async fn pair(&self, scope: PermissionScope) -> PairResponse {
        let invitation = Url::parse(&self.invitation(scope)).unwrap();
        assert_eq!(invitation.scheme(), "moshi");
        assert_eq!(invitation.host_str(), Some("pair"));
        let code = invitation
            .query_pairs()
            .find(|(key, _)| key == "code")
            .unwrap()
            .1;
        let response = self
            .raw(
                "POST",
                "/v1/pair",
                None,
                &[],
                Some(json!({"code":code,"name":"iPhone","accessMode":"full"})),
            )
            .await;
        assert_eq!(response.status, 200);
        let receipt: PairResponse = serde_json::from_value(response.json().await).unwrap();
        assert_eq!(receipt.protocol, 1);
        let repeat = self
            .raw(
                "POST",
                "/v1/pair",
                None,
                &[],
                Some(json!({"code":code,"name":"another"})),
            )
            .await;
        assert_eq!(repeat.status, 401);
        receipt
    }

    async fn command(&self, token: &str, name: &str, input: Value) -> RawResponse {
        self.raw(
            "POST",
            "/v1/command",
            Some(token),
            &[],
            Some(json!({"command":name,"input":input})),
        )
        .await
    }
}

struct RawResponse {
    status: u16,
    headers: HashMap<String, String>,
    stream: BufReader<Box<dyn TestIo>>,
}

impl RawResponse {
    async fn chunk(&mut self) -> Vec<u8> {
        tokio::time::timeout(Duration::from_secs(3), async {
            let mut line = String::new();
            self.stream.read_line(&mut line).await.unwrap();
            let size = usize::from_str_radix(line.trim(), 16).expect("HTTP chunk length");
            let mut data = vec![0; size];
            self.stream.read_exact(&mut data).await.unwrap();
            let mut end = [0; 2];
            self.stream.read_exact(&mut end).await.unwrap();
            assert_eq!(end, *b"\r\n");
            data
        })
        .await
        .expect("stream chunk was not delivered")
    }

    async fn bytes(mut self) -> Vec<u8> {
        if self
            .headers
            .get("transfer-encoding")
            .is_some_and(|value| value == "chunked")
        {
            let mut data = Vec::new();
            loop {
                let chunk = self.chunk().await;
                if chunk.is_empty() {
                    return data;
                }
                data.extend(chunk);
            }
        }
        let length = self
            .headers
            .get("content-length")
            .and_then(|value| value.parse().ok())
            .unwrap_or(0);
        let mut bytes = vec![0; length];
        self.stream.read_exact(&mut bytes).await.unwrap();
        if self
            .headers
            .get("content-encoding")
            .is_some_and(|value| value == "gzip")
        {
            return gunzip(&bytes, 100_000).unwrap();
        }
        bytes
    }

    async fn json(self) -> Value {
        serde_json::from_slice(&self.bytes().await).unwrap()
    }
}

#[tokio::test]
async fn result_only_and_versioned_snapshots_skip_workspace_builds() {
    let test = TestServer::start().await;
    let device = test.pair(PermissionScope::FullControl).await;
    let token = Some(device.token.as_str());
    let builds = || test.backend.builds.load(Ordering::SeqCst);
    let result = test
        .raw(
            "POST",
            "/v1/command",
            token,
            &[],
            Some(json!({"command":"mobile:bot-snapshot", "resultOnly":true})),
        )
        .await
        .json()
        .await;
    assert_eq!(result["result"]["command"], "mobile:bot-snapshot");
    assert_eq!(result.as_object().unwrap().len(), 1);
    assert_eq!(builds(), 0);

    let first = test
        .raw(
            "GET",
            "/v1/snapshot",
            token,
            &[("Accept-Encoding", "gzip")],
            None,
        )
        .await;
    let etag = first.headers["etag"].clone();
    let first = first.json().await;
    assert!(
        first["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!("mobile:result-only"))
    );
    let same = test
        .raw("GET", "/v1/snapshot", token, &[], None)
        .await
        .json()
        .await;
    assert_eq!(same["workspace"], first["workspace"]);
    let conditional = [("If-None-Match", etag.as_str())];
    assert_eq!(
        test.raw("GET", "/v1/snapshot", token, &conditional, None)
            .await
            .status,
        304
    );
    assert_eq!(builds(), 1);

    let legacy = test
        .command(&device.token, "mobile:bot-snapshot", json!({}))
        .await
        .json()
        .await;
    assert_eq!(legacy["workspace"], first["workspace"]);
    assert!(legacy["sync"]["revision"].as_u64() > first["sync"]["revision"].as_u64());
    assert_eq!(
        test.raw("GET", "/v1/snapshot", token, &conditional, None)
            .await
            .status,
        304
    );
    assert_eq!(builds(), 2);

    let scoped = test
        .pair(PermissionScope::ProjectReadOnly(vec!["repo".into()]))
        .await;
    let scoped_response = test
        .raw(
            "GET",
            "/v1/snapshot",
            Some(&scoped.token),
            &conditional,
            None,
        )
        .await;
    assert_eq!(scoped_response.status, 200);
    assert_ne!(scoped_response.headers["etag"], etag);
    assert_eq!(
        scoped_response.json().await["workspace"]["sessions"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    test.backend.version.fetch_add(1, Ordering::SeqCst);
    let changed = test
        .raw("GET", "/v1/snapshot", token, &conditional, None)
        .await;
    assert_eq!(changed.status, 200);
    assert_ne!(changed.headers["etag"], etag);
    assert_eq!(builds(), 4);
    let current = changed.headers["etag"].clone();
    test.server.revoke(Some(&device.device_id)).await.unwrap();
    assert_eq!(
        test.raw(
            "GET",
            "/v1/snapshot",
            token,
            &[("If-None-Match", &current)],
            None
        )
        .await
        .status,
        401
    );
}

#[tokio::test]
async fn pairing_revocation_and_firewall_over_real_http() {
    let test = TestServer::start().await;
    let invalid = test
        .raw("GET", "/v1/snapshot", Some("wrong"), &[], None)
        .await;
    assert_eq!(invalid.status, 401);
    let device = test.pair(PermissionScope::FullControl).await;
    let snapshot = test
        .raw("GET", "/v1/snapshot", Some(&device.token), &[], None)
        .await;
    let validator = snapshot.headers["etag"].clone();
    assert_eq!(
        snapshot.json().await["workspace"]["hosts"][0].get("authRef"),
        None
    );
    assert_eq!(
        test.raw(
            "GET",
            "/v1/snapshot",
            Some(&device.token),
            &[("If-None-Match", &validator)],
            None
        )
        .await
        .status,
        304
    );
    for channel in [
        "credentials:list",
        "terminal:open",
        "local-directory:pick",
        "settings:update",
        "shell:open-external",
    ] {
        assert_eq!(
            test.command(&device.token, channel, json!({})).await.status,
            403
        );
    }
    assert_eq!(
        test.command(&device.token, "mobile:unknown", json!({}))
            .await
            .status,
        404
    );
    assert_eq!(
        test.command(
            &device.token,
            "mobile:artifacts-list",
            json!({"sessionId":"../../etc/passwd"})
        )
        .await
        .status,
        403
    );
    assert_eq!(
        test.command(
            &device.token,
            "mobile:artifacts-list",
            json!({"sessionId":"inside","path":"C:\\Windows\\secrets"})
        )
        .await
        .status,
        403
    );
    assert_eq!(test.backend.calls.load(Ordering::SeqCst), 0);
    let response = test
        .raw(
            "POST",
            "/v1/command",
            Some(&device.token),
            &[("Accept-Encoding", "gzip")],
            Some(json!({"command":"mobile:artifacts-list","input":{"sessionId":"inside"}})),
        )
        .await;
    assert_eq!(response.status, 200);
    assert_eq!(response.headers["content-encoding"], "gzip");
    assert!(response.json().await["result"].get("token").is_none());
    assert_eq!(
        test.server.revoke(Some(&device.device_id)).await.unwrap(),
        1
    );
    assert_eq!(
        test.raw("GET", "/v1/snapshot", Some(&device.token), &[], None)
            .await
            .status,
        401
    );
}

#[tokio::test]
async fn read_only_and_project_scopes_are_enforced_on_the_server() {
    let test = TestServer::start().await;
    let read = test.pair(PermissionScope::ReadOnly).await;
    assert_eq!(
        test.command(&read.token, "mobile:usage", Value::Null)
            .await
            .status,
        200
    );
    let write = test
        .command(&read.token, "mobile:notes-save", json!({}))
        .await;
    assert_eq!(write.status, 403);
    assert_eq!(write.json().await["code"], "device_read_only");
    assert_eq!(
        test.raw(
            "GET",
            "/v1/terminal/stream?connectionID=x&cursor=0",
            Some(&read.token),
            &[],
            None
        )
        .await
        .status,
        403
    );
    let scoped = test
        .pair(PermissionScope::ProjectScoped(vec!["repo".to_owned()]))
        .await;
    let snapshot = test
        .raw("GET", "/v1/snapshot", Some(&scoped.token), &[], None)
        .await
        .json()
        .await;
    assert_eq!(
        snapshot["workspace"]["sessions"].as_array().unwrap().len(),
        1
    );
    assert_eq!(snapshot["workspace"]["tasks"][0]["id"], "inside-task");
    assert!(snapshot.get("directEndpoints").is_none());
    assert_eq!(
        test.command(
            &scoped.token,
            "mobile:session-chat",
            json!({"hostId":"local","sessionId":"outside","projectId":"repo"})
        )
        .await
        .status,
        403
    );
    assert_eq!(
        test.command(
            &scoped.token,
            "mobile:session-chat",
            json!({"hostId":"local","sessionId":"inside"})
        )
        .await
        .status,
        200
    );
    assert_eq!(
        test.command(&scoped.token, "mobile:usage", json!({"projectId":"repo"}))
            .await
            .status,
        403
    );
    assert_eq!(
        test.raw("GET", "/v1/events", Some(&scoped.token), &[], None)
            .await
            .status,
        403
    );
    let path = test.root.path().join("test.txt");
    std::fs::write(&path, "allowed").unwrap();
    assert_eq!(
        test.command(
            &scoped.token,
            "remote-file:read",
            json!({"hostId":"local","path":path})
        )
        .await
        .status,
        200
    );
    assert_eq!(
        test.command(
            &scoped.token,
            "remote-file:read",
            json!({"hostId":"local","path":test.root.path().join("../outside")})
        )
        .await
        .status,
        403
    );
}

#[tokio::test]
async fn live_event_replay_and_revocation() {
    let test = TestServer::start().await;
    let device = test.pair(PermissionScope::FullControl).await;
    let push = |revision| PushEvent {
        kind: PushKind::Workspace,
        chat_id: None,
        revision: Some(revision),
        ts: None,
    };
    assert_eq!(test.server.events().publish(push(1)), 1);
    assert_eq!(test.server.events().publish(push(2)), 2);
    let mut sse = test
        .raw(
            "GET",
            "/v1/events",
            Some(&device.token),
            &[("Accept", "text/event-stream"), ("Last-Event-ID", "1")],
            None,
        )
        .await;
    assert_eq!(sse.status, 200);
    assert!(sse.headers["content-type"].starts_with("text/event-stream"));
    let mut events = String::new();
    while !events.contains("id: 2") {
        events.push_str(&String::from_utf8(sse.chunk().await).unwrap());
    }
    assert!(events.contains("\"type\":\"hello\""));
    assert!(!events.contains("id: 1"));
    assert_eq!(test.server.events().publish(push(3)), 3);
    while !events.contains("id: 3") {
        events.push_str(&String::from_utf8(sse.chunk().await).unwrap());
    }
    let mut legacy = test
        .raw(
            "GET",
            "/v1/events",
            Some(&device.token),
            &[
                ("Accept", "application/x-ndjson"),
                ("Accept-Encoding", "gzip"),
            ],
            None,
        )
        .await;
    assert!(legacy.headers["content-type"].starts_with("application/x-ndjson"));
    let hello = gunzip(&legacy.chunk().await, 8192).unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&hello).unwrap()["type"],
        "hello"
    );
    test.server.revoke(Some(&device.device_id)).await.unwrap();
    assert!(sse.chunk().await.is_empty());
    assert!(legacy.chunk().await.is_empty());
}

#[tokio::test]
async fn terminal_wire_and_notifications_allowlist() {
    let test = TestServer::start().await;
    let device = test.pair(PermissionScope::FullControl).await;
    let open = test.raw("POST", "/v1/terminal/open", Some(&device.token), &[],
        Some(json!({"requestId":"open-1","hostID":"local","sessionID":"inside","columns":80,"rows":24}))).await;
    assert_eq!(open.json().await["connectionId"], "terminal-1");
    let terminal = test
        .raw(
            "GET",
            "/v1/terminal/stream?connectionID=terminal-1&cursor=0&resync=1",
            Some(&device.token),
            &[],
            None,
        )
        .await;
    assert_eq!(terminal.headers["content-type"], "application/octet-stream");
    let wire = terminal.bytes().await;
    let (data, consumed) = TerminalFrame::decode(&wire).unwrap().unwrap();
    assert_eq!(data.payload, b"hello");
    assert_eq!(
        TerminalFrame::decode(&wire[consumed..]).unwrap().unwrap().0,
        TerminalFrame::exit(1, 0)
    );
    let gap_wire = test
        .raw(
            "GET",
            &format!("/v1/terminal/stream?connectionID=terminal-1&cursor={GAPPED_CURSOR}&resync=1"),
            Some(&device.token),
            &[],
            None,
        )
        .await
        .bytes()
        .await;
    let (gap, consumed) = TerminalFrame::decode(&gap_wire).unwrap().unwrap();
    assert_eq!(gap.kind, FrameKind::GapError);
    assert_eq!(
        TerminalFrame::decode(&gap_wire[consumed..])
            .unwrap()
            .unwrap()
            .0,
        TerminalFrame::exit(gap.cursor, 0)
    );
    let other = test.pair(PermissionScope::FullControl).await;
    assert_eq!(
        test.raw(
            "GET",
            "/v1/terminal/stream?connectionID=terminal-1&cursor=0",
            Some(&other.token),
            &[],
            None
        )
        .await
        .status,
        404
    );
    for (bundle, status) in [
        ("org.fork.moshi.debug", 200),
        ("com.misterraindrop.moshi.ios.dev3", 200),
        ("org.fork.moshiphish", 400),
    ] {
        let response = test.raw("POST", "/v1/notifications/register", Some(&device.token), &[],
            Some(json!({"bundle":bundle,"kind":"bot_needs_you","sandbox":true,"token":"a".repeat(32),"macFingerprint":"forged"}))).await;
        assert_eq!(response.status, status);
        if status == 200 {
            assert_eq!(response.json().await["fingerprint"], "f".repeat(64));
        }
    }
}

#[tokio::test]
async fn authenticated_core_module_dispatch_and_exactly_once_writes() {
    let test = TestServer::start().await;
    let device = test.pair(PermissionScope::FullControl).await;
    let module = MobileModule::new(test.server.clone());
    assert_eq!(module.domain_id(), DomainId::Mobile);
    let request = |method: &str, params: Value| RpcRequest {
        id: "1".to_owned(),
        method: method.to_owned(),
        params,
        timeout_ms: None,
    };
    let health = module
        .handle_rpc(request("mobile.health", Value::Null))
        .await;
    assert!(health.ok);
    assert_eq!(health.result.unwrap()["protocol"], 1);
    let write = || {
        request(
            "mobile.command",
            json!({"token":device.token,"command":"mobile:notes-save","requestId":"write","input":{"title":"note"}}),
        )
    };
    let (first, second) = tokio::join!(module.handle_rpc(write()), module.handle_rpc(write()));
    assert!(first.ok && second.ok);
    assert_eq!(test.backend.calls.load(Ordering::SeqCst), 1);
    let attack = module
        .handle_rpc(request(
            "mobile.command",
            json!({"token":device.token,"command":"settings:update"}),
        ))
        .await;
    assert_eq!(attack.error.unwrap().code, ErrorCode::Forbidden);
    assert!(
        !module
            .handle_rpc(request("mobile.snapshot", json!({"token":"wrong"})))
            .await
            .ok
    );
}

#[tokio::test]
async fn artifact_root_blocks_traversal_and_symlinks() {
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    std::fs::write(root.path().join("one.txt"), "inside").unwrap();
    std::fs::write(outside.path().join("secret"), "outside").unwrap();
    let artifacts = ArtifactRoot::new(root.path()).await.unwrap();
    assert_eq!(artifacts.read("one.txt").await.unwrap(), b"inside");
    assert_eq!(
        artifacts.read("../secret").await.unwrap_err().code,
        ErrorCode::Forbidden
    );
    assert!(
        artifacts
            .read(outside.path().join("secret").to_str().unwrap())
            .await
            .is_err()
    );
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(outside.path(), root.path().join("alias")).unwrap();
        std::os::unix::fs::symlink("one.txt", root.path().join("file-alias")).unwrap();
        assert_eq!(
            artifacts.read("alias/secret").await.unwrap_err().code,
            ErrorCode::Forbidden
        );
        assert_eq!(
            artifacts.read("file-alias").await.unwrap_err().code,
            ErrorCode::Forbidden
        );
    }
}

#[tokio::test]
async fn project_download_reads_local_file_without_reopening_through_backend() {
    let test = TestServer::start().await;
    let scoped = test
        .pair(PermissionScope::ProjectScoped(vec!["repo".into()]))
        .await;
    let nested = test.root.path().join("nested");
    std::fs::create_dir(&nested).unwrap();
    let file = nested.join("test.txt");
    let bytes = vec![b'a'; 512 * 1024];
    std::fs::write(&file, &bytes).unwrap();
    let route = |path: &std::path::Path, kind| {
        let query = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("hostId", "local")
            .append_pair("path", path.to_str().unwrap())
            .append_pair("kind", kind)
            .finish();
        format!("/v1/files/download?{query}")
    };
    let reply = test
        .raw("GET", &route(&file, "file"), Some(&scoped.token), &[], None)
        .await;
    assert_eq!(reply.status, 200);
    assert_eq!(reply.headers["content-length"], bytes.len().to_string());
    #[cfg(unix)]
    {
        // Replace the pathname before consuming the stream. Its open handle
        // continues to provide all of the original bytes.
        std::fs::rename(&file, nested.join("saved.txt")).unwrap();
        std::fs::write(&file, b"replacement").unwrap();
    }
    assert_eq!(reply.bytes().await, bytes);

    let reply = test
        .raw(
            "GET",
            &route(&nested, "directory"),
            Some(&scoped.token),
            &[],
            None,
        )
        .await;
    assert_eq!(reply.status, 200);
    assert_eq!(
        reply.headers["content-type"],
        elo_mobile::handlers::folder::CONTENT_TYPE
    );
    let wire = reply.bytes().await;
    assert!(elo_mobile::handlers::folder::FolderBundle::decode(&wire).is_ok());

    #[cfg(unix)]
    {
        let file_alias = nested.join("file-alias");
        std::os::unix::fs::symlink("test.txt", &file_alias).unwrap();
        let dir_alias = test.root.path().join("dir-alias");
        std::os::unix::fs::symlink(&nested, &dir_alias).unwrap();
        for blocked in [file_alias, dir_alias.join("test.txt")] {
            let reply = test
                .raw(
                    "GET",
                    &route(&blocked, "file"),
                    Some(&scoped.token),
                    &[],
                    None,
                )
                .await;
            assert_eq!(reply.status, 403);
        }
    }
}

#[tokio::test]
async fn websocket_events_and_binary_terminal_are_authenticated() {
    let test = TestServer::start().await;
    let device = test.pair(PermissionScope::FullControl).await;
    let upgrade = [
        ("Upgrade", "websocket"),
        ("Sec-WebSocket-Version", "13"),
        ("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ=="),
    ];
    assert_eq!(
        test.raw("GET", "/v1/events", Some("bad"), &upgrade, None)
            .await
            .status,
        401
    );
    // A real upgrade requires the Connection token in addition to Upgrade.
    async fn ws(test: &TestServer, path: &str, token: &str) -> BufReader<Box<dyn TestIo>> {
        let mut io = test.connect().await;
        io.write_all(format!(
            "GET {path} HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {token}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n", test.address
        ).as_bytes()).await.unwrap();
        let mut stream = BufReader::new(io);
        let mut headers = String::new();
        loop {
            let mut line = String::new();
            assert_ne!(stream.read_line(&mut line).await.unwrap(), 0);
            if line == "\r\n" {
                break;
            }
            headers.push_str(&line);
        }
        assert!(headers.starts_with("HTTP/1.1 101"), "{headers}");
        stream
    }
    async fn frame(stream: &mut BufReader<Box<dyn TestIo>>) -> (u8, Vec<u8>) {
        let mut header = [0u8; 2];
        tokio::time::timeout(Duration::from_secs(3), stream.read_exact(&mut header))
            .await
            .unwrap()
            .unwrap();
        assert_ne!(header[0] & 0x80, 0);
        assert!(header[1] < 126);
        let mut data = vec![0; usize::from(header[1])];
        stream.read_exact(&mut data).await.unwrap();
        (header[0] & 15, data)
    }
    let mut events = ws(&test, "/v1/events", &device.token).await;
    let (opcode, hello) = frame(&mut events).await;
    assert_eq!(opcode, 1);
    assert_eq!(
        serde_json::from_slice::<Value>(&hello).unwrap()["type"],
        "hello"
    );
    let id = test.server.events().publish(PushEvent {
        kind: PushKind::Bot,
        chat_id: None,
        revision: Some(7),
        ts: None,
    });
    let (_, event) = frame(&mut events).await;
    assert_eq!(serde_json::from_slice::<Value>(&event).unwrap()["id"], id);

    assert_eq!(test.raw("POST", "/v1/terminal/open", Some(&device.token), &[],
        Some(json!({"requestId":"ws-open","hostID":"local","sessionID":"inside","columns":80,"rows":24}))).await.status, 200);
    let mut terminal = ws(
        &test,
        "/v1/terminal/stream?connectionID=terminal-1&cursor=3",
        &device.token,
    )
    .await;
    let (opcode, data) = frame(&mut terminal).await;
    assert_eq!(opcode, 2);
    assert_eq!(TerminalFrame::decode(&data).unwrap().unwrap().0.cursor, 4);
    let (opcode, data) = frame(&mut terminal).await;
    assert_eq!(opcode, 2);
    assert_eq!(
        TerminalFrame::decode(&data).unwrap().unwrap().0.kind,
        FrameKind::Exit
    );

    test.server.revoke(Some(&device.device_id)).await.unwrap();
    assert_eq!(frame(&mut events).await.0, 8);
}
