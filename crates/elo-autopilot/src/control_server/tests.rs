#[path = "../../tests/support/mod.rs"]
mod support;

use std::path::Path;
use std::sync::Arc;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use super::*;
use crate::config::Language;
use support::{StubDriver, TestShell, engine, run_input, until};

fn project(engine: &AutopilotEngine, path: &Path) {
    engine
        .store()
        .create(
            Entity::Project,
            json!({"id":"p","name":"Project","path":path,"isolation":"direct_lock"}),
        )
        .unwrap();
}

fn new_run(engine: &AutopilotEngine, goal: &str) -> String {
    engine.create_run(run_input("p", goal)).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

#[derive(Clone)]
struct TestServer {
    live: Option<Arc<ControlServer>>,
    state: ServerState,
}

impl TestServer {
    async fn start(engine: AutopilotEngine) -> Self {
        match ControlServer::start(engine.clone()).await {
            Ok(server) => {
                assert!(server.address().ip().is_loopback());
                let state = ServerState {
                    engine,
                    access: server.access.clone(),
                };
                Self {
                    live: Some(Arc::new(server)),
                    state,
                }
            }
            Err(error)
                if error.code == ErrorCode::IoError
                    && matches!(
                        error.message.as_str(), message if message.contains("Operation not permitted") || message.contains("Permission denied")
                    ) =>
            {
                // Sandboxed runners may prohibit binding even to loopback.
                // Exercise the same Axum request handler, including auth, JSON
                // parsing, and response formatting; use TCP on unrestricted hosts.
                eprintln!("Loopback bind denied; exercising Axum control handler in process");
                let access = ControlAccess {
                    url: "http://127.0.0.1:43129".into(),
                    audience: Uuid::new_v4().to_string(),
                    store: engine.store().clone(),
                    shutdown: Cancellation::default(),
                };
                engine.set_control(access.clone()).unwrap();
                Self {
                    live: None,
                    state: ServerState { engine, access },
                }
            }
            Err(error) => panic!("{error}"),
        }
    }

    fn issue(&self, id: &str, options: GrantOptions) -> CoreResult<ControlGrant> {
        self.state.access.issue(id, options)
    }

    async fn stop(self) {
        if let Some(live) = self.live {
            Arc::into_inner(live)
                .expect("last server reference")
                .shutdown()
                .await
                .unwrap();
        } else {
            self.state.access.shutdown.cancel();
            self.state.access.revoke_all().unwrap();
        }
    }

    async fn http(
        &self,
        method: &str,
        path: &str,
        token: &str,
        body: &str,
        extra: &str,
    ) -> (u16, Value) {
        if let Some(server) = &self.live {
            return http(server.address(), method, path, token, body, extra).await;
        }
        let mut request = Request::builder()
            .method(method)
            .uri(path)
            .header(header::HOST, "127.0.0.1:43129")
            .header(header::AUTHORIZATION, format!("Bearer {token}"));
        for (name, value) in extra.lines().filter_map(|line| line.split_once(':')) {
            request = request.header(name, value.trim());
        }
        let response = dispatch(
            State(self.state.clone()),
            request.body(Body::from(body.to_owned())).unwrap(),
        )
        .await;
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        let status = response.status().as_u16();
        let body = to_bytes(response.into_body(), MAX_BODY_BYTES)
            .await
            .unwrap();
        (status, serde_json::from_slice(&body).unwrap())
    }
}

async fn http(
    addr: SocketAddr,
    method: &str,
    path: &str,
    token: &str,
    body: &str,
    extra: &str,
) -> (u16, Value) {
    let mut stream = TcpStream::connect(addr).await.unwrap();
    stream.write_all(format!("{method} {path} HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{extra}\r\n{body}",
        body.len()).as_bytes()).await.unwrap();
    let mut response = Vec::new();
    tokio::time::timeout(Duration::from_secs(10), stream.read_to_end(&mut response))
        .await
        .unwrap()
        .unwrap();
    let response = String::from_utf8(response).unwrap();
    let (headers, body) = response.split_once("\r\n\r\n").unwrap();
    let status = headers.split_whitespace().nth(1).unwrap().parse().unwrap();
    assert!(
        headers
            .to_ascii_lowercase()
            .contains("cache-control: no-store"),
        "{headers}"
    );
    (
        status,
        serde_json::from_str(body)
            .unwrap_or_else(|e| panic!("Invalid response JSON ({e}): {response}")),
    )
}

#[tokio::test]
async fn loopback_control_routes_authenticate_and_use_cli_payloads() {
    let dir = tempfile::tempdir().unwrap();
    let shell = Arc::new(TestShell::default());
    let engine = engine(
        dir.path(),
        shell.clone(),
        Arc::new(StubDriver),
        Language::En,
    );
    project(&engine, dir.path());
    let run = new_run(&engine, "First");
    let other = new_run(&engine, "Second");
    engine
        .store()
        .update(Entity::Run, &run, json!({"state":"running"}))
        .unwrap();
    let artifact = engine
        .store()
        .create(
            Entity::Artifact,
            json!({"runId":run,"kind":"log","name":"result","data":{"ok":true}}),
        )
        .unwrap();
    let foreign = engine
        .store()
        .create(
            Entity::Artifact,
            json!({"runId":other,"kind":"log","name":"private"}),
        )
        .unwrap();
    let server = TestServer::start(engine.clone()).await;
    let grant = server.issue(&run, GrantOptions::default()).unwrap();
    let token = &grant.token;
    let expected_env = grant.environment("elo", Some(45678)).unwrap();
    assert_eq!(expected_env["MOSHI_API_URL"], "http://127.0.0.1:45678");
    assert_eq!(expected_env["MOSHI_RUN_ID"], run);
    assert_ne!(
        engine.store().list(Entity::Token, Some(&run)).unwrap()[0]["digest"],
        *token
    );

    let (status, result) = server.http("GET", "/v1/status", token, "", "").await;
    assert_eq!(status, 200);
    assert_eq!(result["result"]["run"]["id"], run);
    assert_eq!(result["result"]["project"]["name"], "Project");
    assert_eq!(
        server.http("GET", "/v1/status", "wrong", "", "").await.0,
        401
    );
    assert_eq!(
        server.http("POST", "/v1/status", token, "{}", "").await.0,
        405
    );
    assert_eq!(
        server
            .http(
                "GET",
                "/v1/status",
                token,
                "",
                "Origin: http://example.invalid\r\n"
            )
            .await
            .0,
        403
    );
    assert_eq!(
        server
            .http("GET", &format!("/v1/runs/{other}/status"), token, "", "")
            .await
            .0,
        403
    );

    let (status, result) = server.http("GET", "/v1/artifacts", token, "", "").await;
    assert_eq!(status, 200);
    assert_eq!(result["result"], json!([artifact]));
    assert_eq!(
        server
            .http(
                "GET",
                &format!("/v1/artifacts/{}", foreign["id"].as_str().unwrap()),
                token,
                "",
                ""
            )
            .await
            .0,
        403
    );
    let (status, result) = server
        .http(
            "GET",
            &format!("/v1/artifacts/{}", artifact["id"].as_str().unwrap()),
            token,
            "",
            "",
        )
        .await;
    assert_eq!(status, 200);
    assert_eq!(result["result"], artifact);

    let (status,result) = server.http("POST","/v1/finding/add",token,r#"{"severity":"low","title":"Finding","evidence":"Observed","reproduced":true,"line":42}"#,"").await;
    assert_eq!(status, 200);
    assert_eq!(result["result"]["runId"], run);
    assert_eq!(result["result"]["line"], 42);
    assert_eq!(
        server.http("GET", "/v1/logs", token, "", "").await.1["result"][1]["kind"],
        "turn"
    );

    let (status, result) = server
        .http(
            "POST",
            "/v1/browser",
            token,
            r#"{"action":"open","url":"https://example.invalid/"}"#,
            "",
        )
        .await;
    assert_eq!(status, 200);
    assert_eq!(result["result"]["opened"], true);
    assert_eq!(shell.calls.lock().unwrap().len(), 1);
    assert_eq!(
        server
            .http(
                "POST",
                "/v1/browser",
                token,
                r#"{"action":"open","url":"file:///a"}"#,
                ""
            )
            .await
            .0,
        400
    );
    assert_eq!(
        server
            .http(
                "POST",
                "/v1/verify",
                token,
                r#"{"commands":["git push origin main"]}"#,
                ""
            )
            .await
            .0,
        403
    );
    let (status, result) = server
        .http(
            "POST",
            "/v1/verify",
            token,
            r#"{"commands":["echo verified"]}"#,
            "",
        )
        .await;
    assert_eq!(status, 200, "{result}");
    assert_eq!(result["result"]["passed"], true);
    assert_eq!(result["result"]["attempt"], 1);

    let read_only = server
        .issue(
            &run,
            GrantOptions {
                read_only: true,
                ..GrantOptions::default()
            },
        )
        .unwrap();
    assert_eq!(
        server
            .http(
                "POST",
                "/v1/worker/spawn",
                &read_only.token,
                r#"{"prompt":"review"}"#,
                ""
            )
            .await
            .0,
        403
    );
    let (status, result) = server
        .http(
            "POST",
            "/v1/worker/spawn",
            token,
            r#"{"prompt":" review ","readOnly":true,"worktree":false}"#,
            "",
        )
        .await;
    assert_eq!(status, 200, "{result}");
    let worker_id = result["result"]["id"].as_str().unwrap();
    let wait = json!({"workerId":worker_id,"timeoutMs":2000}).to_string();
    let (status, result) = server
        .http("POST", "/v1/worker/wait", token, &wait, "")
        .await;
    assert_eq!(status, 200, "{result}");
    assert_eq!(result["result"]["result"], "Worker handled review");
    let other_grant = server.issue(&other, GrantOptions::default()).unwrap();
    assert_eq!(
        server
            .http("POST", "/v1/worker/wait", &other_grant.token, &wait, "")
            .await
            .0,
        403
    );

    let asker = tokio::spawn({
        let server = server.clone();
        let token = token.clone();
        async move {
            server.http("POST","/v1/ask",&token,r#"{"title":"Confirm","question":"Choose","options":["yes"],"allowCustom":false}"#,"").await
        }
    });
    until(|| engine.store().require(Entity::Run, &run).unwrap()["state"] == "waiting_decision")
        .await;
    let decisions = engine.store().list(Entity::Decision, Some(&run)).unwrap();
    let decision_id = decisions[0]["id"].as_str().unwrap();
    assert_eq!(
        engine
            .answer_decision(decision_id, "invalid", "desktop")
            .unwrap_err()
            .code,
        ErrorCode::InvalidArgument
    );
    engine
        .answer_decision(decision_id, "yes", "desktop")
        .unwrap();
    assert_eq!(
        asker.await.unwrap(),
        (
            200,
            json!({"ok":true,"result":{"decisionId":decision_id,"answer":"yes"}})
        )
    );

    assert_eq!(
        server.http("POST", "/v1/approve", token, "{}", "").await.0,
        403
    );
    let waiting = new_run(&engine, "Approve");
    let approval = engine
        .store()
        .create(
            Entity::Approval,
            json!({"runId":waiting,"title":"Review","detail":"Review the change","risk":"low"}),
        )
        .unwrap();
    engine
        .store()
        .update(Entity::Run, &waiting, json!({"state":"waiting_approval"}))
        .unwrap();
    let privileged = server
        .issue(
            &waiting,
            GrantOptions {
                can_approve: true,
                ..GrantOptions::default()
            },
        )
        .unwrap();
    let approve = json!({"approvalId":approval["id"],"approved":true}).to_string();
    let (status, result) = server
        .http("POST", "/v1/approve", &privileged.token, &approve, "")
        .await;
    assert_eq!(status, 200, "{result}");
    assert_eq!(result["result"]["status"], "approved");
    assert_eq!(
        engine.status(&waiting).unwrap()["run"]["state"],
        "inbox_ready"
    );
    assert_eq!(
        server
            .http("POST", &format!("/v1/runs/{other}/cancel"), token, "", "")
            .await
            .0,
        403
    );
    let (status, result) = server.http("POST", "/v1/cancel", token, "", "").await;
    assert_eq!(status, 200);
    assert_eq!(result["result"]["state"], "cancelled");
    assert_eq!(server.http("GET", "/v1/status", token, "", "").await.0, 401);
    assert_eq!(engine.status(&other).unwrap()["run"]["state"], "queued");
    server.stop().await;
    assert!(engine.store().list(Entity::Token, None).unwrap().is_empty());
}
