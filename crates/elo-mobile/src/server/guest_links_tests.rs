use std::sync::atomic::{AtomicI64, AtomicUsize};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};
use tokio::sync::mpsc;
use url::Url;

use super::*;
use crate::auth::PermissionScope;
use crate::guest_links::GUEST_LINK_TTL_MS;
use crate::persistence::DeviceStore;

const START: i64 = 1_800_000_000_000;
const MIB: u64 = 1024 * 1024;
const ADDRESS: &str = "127.0.0.1:12345";

struct Backend {
    calls: AtomicUsize,
    workspace: Mutex<Value>,
}

impl Backend {
    fn new() -> Self {
        Self {
            calls: AtomicUsize::new(0),
            workspace: Mutex::new(json!({
                "conversations": [
                    {"id":"one","name":"Shared room","brainModel":"private-model","apiKey":"private-key"},
                    {"id":"two","name":"Private room","diff":"private-diff"}
                ],
                "messages": [
                    {"id":"u","conversationId":"one","author":"user","text":"Hello","createdAt":1700,
                     "meta":{"diff":"private-diff","fileTree":["private-file"],"token":"private-token",
                             "approval":{"prompt":"private-approval"},"model":"private-model"}},
                    {"id":"a","conversationId":"one","author":"bot","text":"Hello back","createdAt":1701},
                    {"id":"d","conversationId":"one","author":"assistant","type":"diff","text":"private-diff"},
                    {"id":"p","conversationId":"one","author":"system","text":"private-approval"},
                    {"id":"f","conversationId":"one","author":"assistant","kind":"file-tree","text":"private-file"},
                    {"id":"m","conversationId":"one","author":"assistant","text":{"model":"private-model"}},
                    {"id":"s","conversationId":"two","author":"user","text":"other transcript"}
                ],
                "fileTree":["private-file"],
                "approvalPrompts":["private-approval"],
                "credentials":{"token":"private-token"}
            })),
        }
    }
}

#[async_trait]
impl MobileHandlers for Backend {
    async fn workspace(&self) -> CoreResult<Value> {
        Ok(self.workspace.lock().unwrap().clone())
    }

    fn supports(&self, _command: firewall::Command) -> bool {
        true
    }

    async fn command(
        &self,
        _context: RequestContext<'_>,
        _command: firewall::Command,
        _input: Value,
    ) -> CoreResult<Value> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Ok(Value::Null)
    }
}

struct TestListener(mpsc::Receiver<DuplexStream>);

impl axum::serve::Listener for TestListener {
    type Io = DuplexStream;
    type Addr = std::net::SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        let stream = match self.0.recv().await {
            Some(stream) => stream,
            None => std::future::pending().await,
        };
        (stream, ADDRESS.parse().unwrap())
    }

    fn local_addr(&self) -> io::Result<Self::Addr> {
        Ok(ADDRESS.parse().unwrap())
    }
}

struct TestServer {
    connections: mpsc::Sender<DuplexStream>,
    task: tokio::task::JoinHandle<io::Result<()>>,
    state: MobileServer,
    backend: Arc<Backend>,
    clock: Arc<AtomicI64>,
    owner: String,
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl TestServer {
    async fn start() -> Self {
        let clock = Arc::new(AtomicI64::new(START));
        let clock_for_auth = clock.clone();
        let auth = Arc::new(AuthService::with_clock(
            Arc::new(DeviceStore::in_memory().unwrap()),
            None,
            move || clock_for_auth.load(Ordering::SeqCst),
        ));
        let backend = Arc::new(Backend::new());
        let state = MobileServer::new(ServerConfig::default(), auth, backend.clone());
        let (connections, incoming) = mpsc::channel(8);
        let router = state.router();
        let task = tokio::spawn(async move { axum::serve(TestListener(incoming), router).await });
        let mut server = Self {
            connections,
            task,
            state,
            backend,
            clock,
            owner: String::new(),
        };
        server.owner = server.pair(PermissionScope::FullControl).await;
        server
    }

    async fn pair(&self, scope: PermissionScope) -> String {
        let origin = Url::parse(&format!("https://{ADDRESS}")).unwrap();
        let invitation = self
            .state
            .auth()
            .create_pairing(&origin, &"a".repeat(64), scope)
            .unwrap();
        let code = Url::parse(&invitation)
            .unwrap()
            .query_pairs()
            .find(|(key, _)| key == "code")
            .unwrap()
            .1
            .into_owned();
        let response = self
            .call(
                "POST",
                "/v1/pair",
                None,
                json!({"code":code,"name":"test device"}),
            )
            .await;
        assert_eq!(response.status, 200);
        response.json["token"].as_str().unwrap().to_owned()
    }

    async fn call(&self, method: &str, path: &str, bearer: Option<&str>, body: Value) -> Reply {
        let (mut stream, server) = tokio::io::duplex(32 * 1024);
        self.connections.send(server).await.unwrap();
        let mut request =
            format!("{method} {path} HTTP/1.1\r\nHost: {ADDRESS}\r\nConnection: close\r\n");
        if let Some(bearer) = bearer {
            request.push_str(&format!("Authorization: Bearer {bearer}\r\n"));
        }
        if body.is_null() {
            request.push_str("\r\n");
        } else {
            let body = body.to_string();
            request.push_str(&format!(
                "Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            ));
        }
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).await.unwrap();
        let (headers, body) = response.split_once("\r\n\r\n").unwrap();
        let status = headers.split_whitespace().nth(1).unwrap().parse().unwrap();
        Reply {
            status,
            headers: headers.to_owned(),
            json: if body.is_empty() {
                Value::Null
            } else {
                serde_json::from_str(body).unwrap_or_else(|_| json!(body))
            },
        }
    }

    async fn create(&self, thread_id: &str) -> Link {
        let response = self
            .call(
                "POST",
                "/v1/guest/links",
                Some(&self.owner),
                json!({"threadId":thread_id}),
            )
            .await;
        assert_eq!(response.status, 201, "{}", response.json);
        assert!(response.headers.contains("cache-control: no-store"));
        assert_eq!(response.json.as_object().unwrap().len(), 4);
        let token = response.json["token"].as_str().unwrap().to_owned();
        assert_eq!(URL_SAFE_NO_PAD.decode(&token).unwrap().len(), 32);
        assert_eq!(response.json["sharePath"], format!("/guest/{token}"));
        assert_eq!(
            response.json["expiresAt"],
            self.clock.load(Ordering::SeqCst) + GUEST_LINK_TTL_MS
        );
        Link {
            id: response.json["id"].as_str().unwrap().to_owned(),
            token,
        }
    }

    async fn list(&self) -> Value {
        let reply = self
            .call("GET", "/v1/guest/links", Some(&self.owner), Value::Null)
            .await;
        assert_eq!(reply.status, 200);
        reply.json
    }

    async fn view(&self, link: &Link) -> Reply {
        self.call(
            "GET",
            &format!("/v1/guest/{}/thread", link.token),
            None,
            Value::Null,
        )
        .await
    }

    async fn submit(&self, link: &Link, body: Value) -> Reply {
        self.call(
            "POST",
            &format!("/v1/guest/{}/message", link.token),
            None,
            body,
        )
        .await
    }

    async fn review(&self, message: &Value, action: &str, bearer: Option<&str>) -> Reply {
        let id = message["id"].as_str().unwrap();
        self.call(
            "POST",
            &format!("/v1/guest/messages/{id}/{action}"),
            bearer,
            Value::Null,
        )
        .await
    }

    async fn revoke(&self, link: &Link) -> Reply {
        self.call(
            "DELETE",
            &format!("/v1/guest/links/{}", link.id),
            Some(&self.owner),
            Value::Null,
        )
        .await
    }
}

struct Link {
    id: String,
    token: String,
}

struct Reply {
    status: u16,
    headers: String,
    json: Value,
}

fn attachment(size: u64) -> Value {
    json!({"name":"note.txt","sizeBytes":size,"mimeType":"text/plain"})
}

fn message(attachments: Vec<Value>) -> Value {
    json!({"text":"Please review","authorName":"Guest","attachments":attachments})
}

#[tokio::test]
async fn guest_link_projects_a_single_live_thread_and_requires_owner_approval() {
    let server = TestServer::start().await;
    let read_only = server.pair(PermissionScope::ReadOnly).await;
    let project = server
        .pair(PermissionScope::ProjectScoped(vec!["repo".into()]))
        .await;
    for (caller, status) in [
        (None, 401),
        (Some(read_only.as_str()), 403),
        (Some(project.as_str()), 403),
    ] {
        let reply = server
            .call("POST", "/v1/guest/links", caller, json!({"threadId":"one"}))
            .await;
        assert_eq!(reply.status, status);
        assert_eq!(
            server
                .call("GET", "/v1/guest/links", caller, Value::Null)
                .await
                .status,
            if caller == Some(read_only.as_str()) {
                200
            } else {
                status
            }
        );
    }
    let missing = server
        .call(
            "POST",
            "/v1/guest/links",
            Some(&server.owner),
            json!({"threadId":"missing"}),
        )
        .await;
    assert_eq!(missing.status, 404);

    let link = server.create("one").await;
    assert_eq!(server.list().await[0]["viewerConnected"], false);
    let view = server
        .call(
            "GET",
            &format!("/v1/guest/{}/thread?threadId=two", link.token),
            None,
            Value::Null,
        )
        .await;
    assert_eq!(view.status, 200);
    assert!(view.headers.contains("referrer-policy: no-referrer"));
    assert_eq!(
        view.json,
        json!({
            "threadId":"one","title":"Shared room","expiresAt":START + GUEST_LINK_TTL_MS,"pendingCount":0,
            "messages":[
                {"id":"u","author":"user","text":"Hello","createdAt":1700.0},
                {"id":"a","author":"bot","text":"Hello back","createdAt":1701.0}
            ]
        })
    );
    assert_eq!(server.list().await[0]["viewerConnected"], true);

    let mut input = message(vec![attachment(4)]);
    input["threadId"] = json!("two");
    input["status"] = json!("approved");
    input["attachments"][0]["url"] = json!("https://private.example/file");
    let submission = server.submit(&link, input).await;
    assert_eq!(submission.status, 202);
    assert_eq!(submission.json["threadId"], "one");
    assert_eq!(submission.json["linkId"], link.id);
    assert_eq!(submission.json["status"], "pending");
    assert_eq!(submission.json["attachments"], json!([attachment(4)]));

    server.backend.workspace.lock().unwrap()["messages"]
        .as_array_mut()
        .unwrap()
        .push(json!({
            "id":"latest","conversationId":"one","author":"assistant","text":"Live update"
        }));
    let view = server.view(&link).await;
    assert_eq!(view.json["pendingCount"], 1);
    assert_eq!(view.json["messages"][2]["text"], "Live update");
    assert_eq!(view.json["messages"].as_array().unwrap().len(), 3);
    assert_eq!(server.backend.calls.load(Ordering::SeqCst), 0);
    let listed = server.list().await;
    assert_eq!(listed[0]["pendingMessages"], json!([submission.json]));
    assert!(!listed.to_string().contains(&link.token));
    assert!(listed[0].get("tokenHash").is_none());

    assert_eq!(
        server
            .review(&submission.json, "approve", Some(&link.token))
            .await
            .status,
        401
    );
    assert_eq!(
        server
            .review(&submission.json, "approve", Some(&read_only))
            .await
            .status,
        403
    );
    let (first, second) = tokio::join!(
        server.review(&submission.json, "approve", Some(&server.owner)),
        server.review(&submission.json, "approve", Some(&server.owner)),
    );
    let (approved, conflict) = if first.status == 200 {
        (first, second)
    } else {
        (second, first)
    };
    assert_eq!(approved.status, 200);
    assert_eq!(conflict.status, 409);
    assert_eq!(approved.json["status"], "approved");
    assert_eq!(approved.json["threadId"], "one");
    assert_eq!(approved.json["text"], "Please review");
    assert_eq!(approved.json["attachments"], json!([attachment(4)]));
    assert_eq!(server.list().await[0]["pendingMessages"], json!([]));
    assert_eq!(server.view(&link).await.json["pendingCount"], 0);
    assert_eq!(server.backend.calls.load(Ordering::SeqCst), 0);

    server.clock.fetch_add(30_000, Ordering::SeqCst);
    assert_eq!(server.list().await[0]["viewerConnected"], false);
}

#[tokio::test]
async fn guest_attachments_respect_per_message_and_pending_limits_and_dismissal() {
    let server = TestServer::start().await;
    let link = server.create("one").await;
    for invalid in [
        message(vec![attachment(1); 5]),
        message(vec![attachment(6 * MIB), attachment(4 * MIB + 1)]),
        message(vec![attachment(u64::MAX)]),
        json!({"text":"x".repeat(8_001)}),
    ] {
        assert_eq!(server.submit(&link, invalid).await.status, 400);
    }
    let first = server.submit(&link, json!({
        "text": "x".repeat(8_000),
        "attachments": vec![attachment(2 * MIB), attachment(2 * MIB), attachment(2 * MIB), attachment(4 * MIB)]
    })).await;
    assert_eq!(first.status, 202);
    let second = server
        .submit(&link, message(vec![attachment(10 * MIB)]))
        .await;
    assert_eq!(second.status, 202);
    assert_eq!(
        server
            .submit(&link, message(vec![attachment(1)]))
            .await
            .status,
        400
    );
    let another = server.create("two").await;
    assert_eq!(
        server
            .submit(&another, message(vec![attachment(10 * MIB)]))
            .await
            .status,
        202
    );

    let dismissed = server
        .review(&first.json, "dismiss", Some(&server.owner))
        .await;
    assert_eq!(dismissed.status, 200);
    assert_eq!(dismissed.json["status"], "dismissed");
    assert_eq!(dismissed.json["attachments"], json!([]));
    assert_eq!(
        server
            .review(&first.json, "approve", Some(&server.owner))
            .await
            .status,
        409
    );
    assert_eq!(
        server
            .submit(&link, message(vec![attachment(10 * MIB)]))
            .await
            .status,
        202
    );
    assert_eq!(server.view(&link).await.json["pendingCount"], 2);

    assert_eq!(
        server
            .review(&second.json, "approve", Some(&server.owner))
            .await
            .status,
        200
    );
    assert_eq!(
        server
            .submit(&link, message(vec![attachment(10 * MIB)]))
            .await
            .status,
        202
    );
    assert_eq!(server.backend.calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn replacement_and_revocation_invalidate_tokens_and_purge_messages() {
    let server = TestServer::start().await;
    let old = server.create("one").await;
    let pending = server.submit(&old, message(vec![attachment(1)])).await;
    let replacement = server.create("one").await;
    assert_ne!(old.token, replacement.token);
    let invalid = Link {
        id: replacement.id.clone(),
        token: "a".repeat(43),
    };
    assert_eq!(server.view(&invalid).await.status, 404);
    assert_eq!(server.view(&old).await.status, 404);
    assert_eq!(server.submit(&old, message(vec![])).await.status, 404);
    assert_eq!(
        server
            .review(&pending.json, "approve", Some(&server.owner))
            .await
            .status,
        404
    );
    assert_eq!(server.list().await.as_array().unwrap().len(), 1);
    assert_eq!(server.list().await[0]["id"], replacement.id);

    let pending = server.submit(&replacement, message(vec![])).await;
    assert_eq!(server.revoke(&replacement).await.status, 204);
    assert_eq!(server.view(&replacement).await.status, 404);
    assert_eq!(
        server.submit(&replacement, message(vec![])).await.status,
        404
    );
    assert_eq!(
        server
            .review(&pending.json, "dismiss", Some(&server.owner))
            .await
            .status,
        404
    );
    assert_eq!(server.list().await, json!([]));
}

#[tokio::test]
async fn guest_link_expires_at_exactly_24_hours() {
    let server = TestServer::start().await;
    let link = server.create("one").await;
    let pending = server
        .submit(&link, message(vec![attachment(10 * MIB)]))
        .await;
    server
        .clock
        .store(START + GUEST_LINK_TTL_MS - 1, Ordering::SeqCst);
    assert_eq!(server.view(&link).await.status, 200);
    server.clock.fetch_add(1, Ordering::SeqCst);
    assert_eq!(server.view(&link).await.status, 410);
    assert_eq!(server.submit(&link, message(vec![])).await.status, 410);
    assert_eq!(
        server
            .submit(&link, json!({"attachments": null}))
            .await
            .status,
        410
    );
    assert_eq!(
        server
            .review(&pending.json, "approve", Some(&server.owner))
            .await
            .status,
        404
    );
    assert_eq!(server.list().await, json!([]));
    assert_eq!(server.view(&link).await.status, 410);
}

#[tokio::test]
async fn write_receipts_evict_oldest_completed_instead_of_failing_at_cap() {
    let server = TestServer::start().await;
    let devices = server.state.0.auth.active_devices().unwrap();
    let device = devices.iter().next().unwrap().clone();
    for i in 0..(MAX_RECEIPTS + 5) {
        let req_id = format!("req-{i}");
        let mut fp = [0u8; 32];
        fp[0..8].copy_from_slice(&(i as u64).to_be_bytes());
        let val = server
            .state
            .once(&device, Some(&req_id), fp, false, async move {
                Ok(json!({ "n": i }))
            })
            .await
            .expect("write beyond MAX_RECEIPTS must evict oldest completed receipt");
        assert_eq!(val["n"], json!(i));
    }
    let writes = server.state.0.writes.lock().unwrap();
    assert_eq!(writes.receipts.len(), MAX_RECEIPTS);
    assert!(!writes.receipts.contains_key(&(device.id.clone(), "req-0".to_owned())));
    assert!(writes.receipts.contains_key(&(device.id, format!("req-{}", MAX_RECEIPTS + 4))));
}
