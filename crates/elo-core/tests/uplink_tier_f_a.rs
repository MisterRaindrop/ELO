#![cfg(unix)]

#[path = "../../elo-mobile/tests/support/uplink.rs"]
mod uplink;

use std::fs;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use elo_core::serve::{
    UplinkHost,
    push_wake::{PushWake, WakeEvent},
};
use elo_mobile::handlers::sha256_hex;
use serde_json::{Value, json};
use tokio::time::timeout;
use uplink::{Peer, connected_pair, preamble};

fn host(home: &Path, wake: Option<PushWake>) -> UplinkHost {
    let root = home.join("workspace");
    let other = home.join("other");
    fs::create_dir_all(&root).unwrap();
    fs::create_dir_all(&other).unwrap();
    UplinkHost::new(
        "host_test".into(),
        true,
        home.to_owned(),
        vec![root, other],
        wake,
    )
    .unwrap()
}

async fn connect(host: &UplinkHost, scope: &str) -> Peer {
    Peer::connect(connected_pair(host.server.clone()), preamble(scope)).await
}

async fn call(peer: &mut Peer, name: &str, mut input: Value, status: u16) -> Value {
    static NEXT: AtomicUsize = AtomicUsize::new(1);
    if input.get("hostId").is_none() {
        input["hostId"] = json!("host_test");
    }
    let id = NEXT.fetch_add(1, Ordering::Relaxed).to_string();
    peer.request(
        "/v1/command",
        Some(json!({"command":name,"input":input,"requestId":id})),
        status,
    )
    .await["result"]
        .take()
}

#[tokio::test]
async fn workspace_scopes_and_capabilities() {
    let home = tempfile::tempdir().unwrap();
    let host = host(home.path(), None);
    let logs = home.path().join(".claude/projects/a");
    fs::create_dir_all(&logs).unwrap();
    fs::write(logs.join("example.jsonl"), "{}\n").unwrap();
    for scope in ["terminal-only", "read-only", "full-control"] {
        let mut peer = connect(&host, scope).await;
        let snap = peer.request("/v1/snapshot", None, 200).await;
        let caps = snap["capabilities"].as_array().unwrap();
        for name in ["mobile:sessions", "mobile:health", "mobile:server-info"] {
            assert!(caps.contains(&json!(name)));
        }
        assert_eq!(
            caps.contains(&json!("mobile:terminal-stream")),
            scope != "read-only"
        );
        for cmd in elo_mobile::firewall::commands() {
            let expected = (cmd.host_files() || cmd.host_agent())
                && scope != "terminal-only"
                && (scope != "read-only" || cmd.is_read());
            assert_eq!(
                caps.contains(&json!(cmd.name())),
                expected,
                "{scope} {}",
                cmd.name()
            );
        }
        let sessions = call(&mut peer, "mobile:sessions", json!({}), 200).await;
        for list in [&snap["workspace"]["sessions"], &sessions] {
            assert_eq!(
                list.as_array()
                    .unwrap()
                    .iter()
                    .any(|s| s["id"] == "claude:example"),
                scope != "terminal-only"
            );
        }
        if scope == "terminal-only" {
            for name in [
                "remote-directory:list",
                "mobile:approvals",
                "mobile:session-chat",
            ] {
                call(&mut peer, name, json!({}), 404).await;
            }
            peer.request("/v1/files/download?hostId=host_test&path=a", None, 404)
                .await;
            peer.request(
                "/v1/files/upload?hostId=host_test&directory=.&name=x",
                Some(json!({})),
                404,
            )
            .await;
        }
    }
}

#[tokio::test]
async fn rooted_files_atomic_write_and_scoped_binary_transfers() {
    let home = tempfile::tempdir().unwrap();
    let host = host(home.path(), None);
    let dir = home.path().join("workspace").canonicalize().unwrap();
    let file = dir.join("hello.txt");
    fs::write(&file, "before").unwrap();
    fs::set_permissions(&file, fs::Permissions::from_mode(0o640)).unwrap();
    fs::write(home.path().join("private"), "private").unwrap();
    symlink(home.path(), dir.join("escape")).unwrap();
    symlink(home.path().join("private"), dir.join("alias")).unwrap();
    for name in ["src", "target", "node_modules", ".git"] {
        fs::create_dir(dir.join(name)).unwrap();
        fs::write(dir.join(name).join("hit.rs"), "text").unwrap();
    }
    let mut peer = connect(&host, "full-control").await;
    let mut ro = connect(&host, "read-only").await;
    let list = call(&mut ro, "remote-directory:list", json!({}), 200).await;
    assert_eq!(list["path"], json!(dir));
    assert!(list["parentPath"].is_null());
    assert_eq!(list["entries"][0]["kind"], "directory");
    assert!(
        list["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["kind"] == "symlink")
    );
    call(
        &mut peer,
        "remote-directory:list",
        json!({"path":home.path().join("other")}),
        200,
    )
    .await;
    call(
        &mut peer,
        "remote-directory:list",
        json!({"hostId":"foreign"}),
        404,
    )
    .await;
    let before = call(&mut peer, "remote-file:read", json!({"path":file}), 200).await;
    assert_eq!(before["content"], "before");
    assert_eq!(before["sha256"], sha256_hex(b"before"));
    let write = json!({"path":file,"content":"updated","expectedSha256":before["sha256"]});
    call(&mut ro, "remote-file:write", write.clone(), 403).await;
    let old = fs::File::open(&file).unwrap();
    let result = call(&mut peer, "remote-file:write", write.clone(), 200).await;
    assert_eq!(result["bytes"], 7);
    assert_eq!(result["sha256"], sha256_hex(b"updated"));
    assert_eq!(old.metadata().unwrap().len(), 6);
    assert_eq!(file.metadata().unwrap().permissions().mode() & 0o777, 0o640);
    call(&mut peer, "remote-file:write", write, 409).await;
    assert_eq!(fs::read_to_string(&file).unwrap(), "updated");
    for path in ["../private", "escape/private", "alias"] {
        call(&mut peer, "remote-file:read", json!({"path":path}), 403).await;
        call(
            &mut peer,
            "remote-file:write",
            json!({"path":path,"content":"no"}),
            403,
        )
        .await;
    }
    call(
        &mut peer,
        "remote-file:write",
        json!({"path":"escape/new","content":"no"}),
        403,
    )
    .await;
    call(
        &mut peer,
        "remote-file:read",
        json!({"path":"bad\0path"}),
        400,
    )
    .await;
    assert_eq!(
        fs::read_to_string(home.path().join("private")).unwrap(),
        "private"
    );
    let search = call(
        &mut peer,
        "remote-files:search",
        json!({"directory":dir,"query":"hit"}),
        200,
    )
    .await;
    assert_eq!(search["files"].as_array().unwrap().len(), 1);
    assert_eq!(search["files"][0]["relativePath"], "src/hit.rs");
    fs::write(dir.join("large"), vec![b'x'; 2 * 1024 * 1024 + 1]).unwrap();
    assert_eq!(
        call(&mut ro, "remote-file:read", json!({"path":"large"}), 200).await["truncated"],
        true
    );
    let upload = "/v1/files/upload?hostId=host_test&directory=.&name=raw";
    let media = "application/octet-stream";
    ro.http("POST", upload, media, b"no", 403).await;
    peer.http("POST", upload, media, b"\0\xffxyz", 200).await;
    assert_eq!(
        call(&mut peer, "remote-file:read", json!({"path":"raw"}), 200).await["binary"],
        true
    );
    assert_eq!(
        ro.http(
            "GET",
            "/v1/files/download?hostId=host_test&path=raw",
            media,
            b"",
            200
        )
        .await,
        b"\0\xffxyz"
    );
    peer.http(
        "POST",
        "/v1/files/upload?hostId=host_test&directory=escape&name=new",
        media,
        b"no",
        403,
    )
    .await;
    peer.request(
        "/v1/files/download?hostId=host_test&path=escape%2Fprivate",
        None,
        403,
    )
    .await;
}

fn git(dir: &Path, args: &[&str]) -> String {
    let result = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    String::from_utf8(result.stdout).unwrap().trim().to_owned()
}

#[tokio::test]
async fn git_repository_round_trip_and_literal_arguments() {
    let home = tempfile::tempdir().unwrap();
    let host = host(home.path(), None);
    let dir = home.path().join("workspace").canonicalize().unwrap();
    git(&dir, &["init", "-b", "main"]);
    git(&dir, &["config", "user.email", "test@example.invalid"]);
    git(&dir, &["config", "user.name", "Host Test"]);
    let mut peer = connect(&host, "full-control").await;
    let mut ro = connect(&host, "read-only").await;
    let name = "-a b.txt";
    let file = dir.join(name);
    fs::write(&file, "first\n").unwrap();
    let inspect = json!({"directory":dir,"historyOffset":0});
    let status = call(&mut peer, "remote-git:inspect", inspect.clone(), 200).await;
    assert_eq!(status["repositoryPath"], json!(dir));
    assert_eq!(status["changes"][0]["indexStatus"], "?");
    let stage = json!({"path":dir,"filePath":name,"staged":true});
    call(&mut ro, "remote-git:stage", stage.clone(), 403).await;
    call(&mut peer, "remote-git:stage", stage.clone(), 200).await;
    let diff = json!({"repositoryPath":dir,"path":name,"scope":"staged"});
    assert!(
        call(&mut ro, "remote-git-diff:read", diff, 200).await["content"]
            .as_str()
            .unwrap()
            .contains("+first")
    );
    let message = "literal $(touch SHOULD_NOT_EXIST)";
    let commit = call(
        &mut peer,
        "remote-git:commit",
        json!({"path":dir,"message":message,"paths":[],"stageAll":false}),
        200,
    )
    .await;
    assert_eq!(commit["summary"], message);
    assert_eq!(commit["hash"], git(&dir, &["rev-parse", "HEAD"]));
    assert!(!dir.join("SHOULD_NOT_EXIST").exists());
    let status = call(&mut ro, "remote-git:inspect", inspect, 200).await;
    assert_eq!(status["headHash"], commit["hash"]);
    assert_eq!(status["commits"][0]["subject"], message);
    assert_eq!(status["changes"], json!([]));
    let details = call(
        &mut ro,
        "remote-git-commit:read",
        json!({"repositoryPath":dir,"revision":commit["hash"]}),
        200,
    )
    .await;
    assert!(details["content"].as_str().unwrap().contains("+first"));
    assert_eq!(details["files"][0]["path"], name);
    fs::write(&file, "second\n").unwrap();
    let diff = json!({"repositoryPath":dir,"path":name,"scope":"unstaged"});
    assert!(
        call(&mut ro, "remote-git-diff:read", diff, 200).await["content"]
            .as_str()
            .unwrap()
            .contains("+second")
    );
    call(&mut peer, "remote-git:stage", stage, 200).await;
    call(
        &mut peer,
        "remote-git:stage",
        json!({"path":dir,"paths":[name],"staged":false}),
        200,
    )
    .await;
    assert_eq!(git(&dir, &["diff", "--cached"]), "");
    call(
        &mut peer,
        "remote-git:discard",
        json!({"path":dir,"filePath":name}),
        200,
    )
    .await;
    assert_eq!(fs::read_to_string(&file).unwrap(), "first\n");
    call(
        &mut peer,
        "remote-git:checkout",
        json!({"path":dir,"branch":"next","create":true}),
        200,
    )
    .await;
    let branches = call(&mut ro, "remote-git:branches", json!({"path":dir}), 200).await;
    assert_eq!(branches["current"], "next");
    assert_eq!(branches["branches"].as_array().unwrap().len(), 2);
    call(
        &mut peer,
        "remote-git:checkout",
        json!({"path":dir,"branch":"main"}),
        200,
    )
    .await;
    assert_eq!(git(&dir, &["branch", "--show-current"]), "main");
    call(
        &mut peer,
        "remote-git:stage",
        json!({"path":dir,"paths":["../private"]}),
        403,
    )
    .await;
    call(
        &mut peer,
        "remote-git:checkout",
        json!({"path":dir,"branch":"--detach"}),
        400,
    )
    .await;
    call(
        &mut peer,
        "remote-git-commit:read",
        json!({"path":dir,"revision":"--help"}),
        400,
    )
    .await;
}

#[tokio::test]
async fn claude_and_codex_jsonl_and_incremental_cursor() {
    let home = tempfile::tempdir().unwrap();
    let claude = home.path().join(".claude/projects/a");
    let codex = home.path().join(".codex/sessions/2026/12/17");
    fs::create_dir_all(&claude).unwrap();
    fs::create_dir_all(&codex).unwrap();
    let file = claude.join("chat.jsonl");
    let records = r#"bad line
{"type":"user","sessionId":"c1","cwd":"/tmp","timestamp":"2026-12-17T01:00:00Z","message":{"content":"hello"}}
{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"private"},{"type":"text","text":"answer"},{"type":"tool_use","name":"Bash","id":"tool1","input":{"command":"pwd"}}]}}
"#;
    fs::write(&file, records).unwrap();
    fs::write(codex.join("rollout.jsonl"),r#"{"type":"session_meta","payload":{"id":"x1","cwd":"/tmp"}}
{"type":"event_msg","payload":{"type":"user_message","message":"duplicate"}}
{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"question"}]}}
{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"codex reply"}]}}
{"type":"response_item","payload":{"type":"function_call","call_id":"a","name":"shell","arguments":"{}"}}
{"type":"response_item","payload":{"type":"function_call_output","call_id":"a","output":"done"}}
"#).unwrap();
    symlink(&file, codex.join("escape.jsonl")).unwrap();
    let host = host(home.path(), None);
    let mut peer = connect(&host, "read-only").await;
    let list = call(&mut peer, "mobile:sessions", json!({}), 200).await;
    assert_eq!(
        list.as_array()
            .unwrap()
            .iter()
            .filter(|s| s["agentType"].is_string())
            .count(),
        2
    );
    let a = call(
        &mut peer,
        "mobile:session-chat",
        json!({"sessionId":"claude:c1","cursor":""}),
        200,
    )
    .await;
    assert_eq!(a["available"], true);
    assert_eq!(a["turns"][0]["role"], "user");
    assert_eq!(a["events"][1]["text"], "answer");
    assert_eq!(a["turns"][2]["toolName"], "Bash");
    assert!(!a.to_string().contains("private"));
    fs::write(
        &file,
        format!(
            "{records}{}\n",
            json!({"type":"assistant","message":{"content":"next"}})
        ),
    )
    .unwrap();
    let next = call(
        &mut peer,
        "mobile:session-chat",
        json!({"sessionId":"claude:c1","cursor":a["cursor"],"eventsOnly":true}),
        200,
    )
    .await;
    assert_eq!(next["events"].as_array().unwrap().len(), 1);
    assert_eq!(next["events"][0]["text"], "next");
    assert!(next.get("turns").is_none());
    let b = call(
        &mut peer,
        "mobile:session-chat",
        json!({"sessionId":"codex:x1"}),
        200,
    )
    .await;
    assert_eq!(b["agent"], "codex");
    assert_eq!(b["events"][1]["text"], "codex reply");
    assert_eq!(b["events"][3]["kind"], "result");
    assert_eq!(b["events"][3]["callID"], "a");
    let mut writer = connect(&host, "full-control").await;
    call(&mut writer,"mobile:session-chat-send",json!({"sessionId":"claude:c1","text":"test","identity":a["identity"],"sequence":a["sequence"]}),409).await;
    call(
        &mut writer,
        "mobile:session-chat-send",
        json!({"sessionId":"codex:x1","text":"test"}),
        404,
    )
    .await;
}

async fn queue(host: &UplinkHost) -> tokio::task::JoinHandle<bool> {
    let producer = host.clone();
    let action = tokio::spawn(async move {
        let card = json!({"sessionId":"claude:one","tool":"Bash","prompt":"private command","input":{"command":"pwd"}});
        producer
            .request_approval(card.as_object().unwrap().clone())
            .await
    });
    timeout(Duration::from_secs(1), async {
        while host.approvals.list()[0].is_null() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    action
}

#[tokio::test]
async fn approvals_are_shared_one_shot_and_bound_to_session_and_sequence() {
    let home = tempfile::tempdir().unwrap();
    let host = host(home.path(), None);
    let mut peer = connect(&host, "full-control").await;
    let mut ro = connect(&host, "read-only").await;
    let request = queue(&host).await;
    let cards = call(&mut ro, "mobile:approvals", json!({}), 200).await;
    let session = json!({"sessionId":"claude:one"});
    let card = call(&mut ro, "mobile:session-approval", session.clone(), 200).await;
    assert_eq!(card["open"], true);
    assert_eq!(card["id"], cards[0]["id"]);
    let answer = json!({"id":card["id"],"allowed":true});
    call(&mut ro, "mobile:approval-resolve", answer.clone(), 403).await;
    call(&mut peer, "mobile:approval-resolve", answer.clone(), 200).await;
    assert!(request.await.unwrap());
    call(&mut peer, "mobile:approval-resolve", answer, 404).await;
    assert_eq!(
        call(&mut peer, "mobile:approvals", json!({}), 200).await,
        json!([])
    );
    let request = queue(&host).await;
    let mut decision =
        json!({"sessionId":"claude:one","permissionSeq":card["permissionSeq"],"approve":false});
    call(
        &mut peer,
        "mobile:session-approval-decide",
        decision.clone(),
        409,
    )
    .await;
    decision["permissionSeq"] = call(&mut ro, "mobile:session-approval", session.clone(), 200)
        .await["permissionSeq"]
        .clone();
    call(
        &mut ro,
        "mobile:session-approval-decide",
        decision.clone(),
        403,
    )
    .await;
    call(&mut peer, "mobile:session-approval-decide", decision, 200).await;
    assert!(!request.await.unwrap());
    assert_eq!(
        call(&mut peer, "mobile:session-approval", session, 200).await["open"],
        false
    );
}

#[tokio::test]
async fn approval_wakes_local_relay_without_card_or_session_data() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::UnixStream;
    let home = tempfile::tempdir().unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::channel(8);
    let client = PushWake::local_socket("mock-host-secret", move || {
        let (client, server) = UnixStream::pair()?;
        tx.try_send(server).unwrap();
        Ok(client)
    })
    .unwrap();
    let host = host(home.path(), Some(client));
    let mut peer = connect(&host, "full-control").await;
    let request = queue(&host).await;
    timeout(Duration::from_secs(4), async {
        for (event, category) in [
            (None, "approval_needed"),
            (Some(WakeEvent::AgentCompleted), "agent_completed"),
            (Some(WakeEvent::AgentError), "agent_error"),
        ] {
            if let Some(event) = event {
                host.push_wake(event);
            }
            if event.is_none() {
                let mut health = rx.recv().await.unwrap();
                let mut wire = String::new();
                health.read_to_string(&mut wire).await.unwrap();
                assert!(wire.starts_with("GET /healthz "));
                assert!(!wire.contains("mock-host-secret"));
                // A stalled Relay must never delay a decision.
                let cards = call(&mut peer, "mobile:approvals", json!({}), 200).await;
                call(
                    &mut peer,
                    "mobile:approval-resolve",
                    json!({"id":cards[0]["id"],"allowed":false}),
                    200,
                )
                .await;
                health
                    .write_all(b"HTTP/1.0 200 OK\r\n\r\n{\"capabilities\":[\"push_v1\"]}")
                    .await
                    .unwrap();
            }
            let mut post = rx.recv().await.unwrap();
            let mut bytes = String::new();
            post.read_to_string(&mut bytes).await.unwrap();
            assert!(bytes.starts_with("POST /api/v2/hosts/push-wake "));
            let (headers, body) = bytes.split_once("\r\n\r\n").unwrap();
            assert!(
                headers
                    .lines()
                    .any(|line| line == "authorization: Bearer mock-host-secret")
            );
            assert_eq!(body, json!({"event":category}).to_string());
            assert!(!headers.contains("private") && !headers.contains("claude"));
            post.write_all(b"HTTP/1.0 204 No Content\r\n\r\n")
                .await
                .unwrap();
        }
    })
    .await
    .unwrap();
    assert!(!request.await.unwrap());
}

#[tokio::test]
async fn push_wake_rechecks_capability_after_auth_failure_and_never_retries_post() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::UnixStream;

    let (tx, mut rx) = tokio::sync::mpsc::channel(8);
    let client = PushWake::local_socket("mock-host-secret", move || {
        let (client, server) = UnixStream::pair()?;
        tx.try_send(server).unwrap();
        Ok(client)
    })
    .unwrap();
    let relay = async {
        for (method, response) in [
            ("GET", "200 OK\r\n\r\n{\"capabilities\":[\"push_v1\"]}"),
            ("POST", "401 Unauthorized\r\n\r\n"),
            ("GET", "200 OK\r\n\r\n{\"capabilities\":[]}"),
        ] {
            let mut socket = rx.recv().await.unwrap();
            let mut wire = String::new();
            socket.read_to_string(&mut wire).await.unwrap();
            assert!(wire.starts_with(method));
            assert_eq!(wire.contains("mock-host-secret"), method == "POST");
            socket
                .write_all(format!("HTTP/1.0 {response}").as_bytes())
                .await
                .unwrap();
        }
    };
    let wakes = async {
        assert!(client.send(WakeEvent::AgentCompleted).await.is_err());
        assert!(client.send(WakeEvent::AgentError).await.is_err());
    };
    timeout(Duration::from_secs(3), async {
        tokio::join!(relay, wakes);
    })
    .await
    .unwrap();
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn push_wake_reuses_the_http_connection_and_probes_once_per_instance() {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let relay = async {
        for _ in 0..2 {
            let mut socket = BufReader::new(listener.accept().await.unwrap().0);
            for method in ["GET", "POST", "POST"] {
                let mut head = String::new();
                while !head.ends_with("\r\n\r\n") {
                    assert!(socket.read_line(&mut head).await.unwrap() > 0);
                }
                assert!(head.starts_with(method));
                assert_eq!(head.contains("mock-host-secret"), method == "POST");
                let len = head
                    .lines()
                    .find_map(|line| line.strip_prefix("content-length: "))
                    .map_or(0, |length| length.parse::<usize>().unwrap());
                let mut bytes = vec![0; len];
                socket.read_exact(&mut bytes).await.unwrap();
                let payload = if method == "GET" {
                    r#"{"capabilities":["push_v1"]}"#
                } else {
                    r#"{"ok":true,"apns_configured":true,"attempted":2,"delivered":1,"pruned":1}"#
                };
                socket
                    .get_mut()
                    .write_all(
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{payload}",
                            payload.len()
                        )
                        .as_bytes(),
                    )
                    .await
                    .unwrap();
            }
        }
    };
    let wakes = async {
        for _ in 0..2 {
            let client = PushWake::new(&origin, None, "mock-host-secret").unwrap();
            client.send(WakeEvent::AgentCompleted).await.unwrap();
            client.clone().send(WakeEvent::AgentError).await.unwrap();
        }
    };
    timeout(Duration::from_secs(5), async {
        tokio::join!(relay, wakes);
    })
    .await
    .unwrap();
}

#[test]
fn load_relay_settings_and_reject_plaintext_downgrade() {
    let home = tempfile::tempdir().unwrap();
    let config = home.path().join(".config/elo-uplink");
    fs::create_dir_all(&config).unwrap();
    fs::write(
        config.join("config.json"),
        json!({"relay_url":"wss://relay.example.invalid","fingerprint":"aa".repeat(32)})
            .to_string(),
    )
    .unwrap();
    fs::write(config.join("host_secret"), "test\n").unwrap();
    PushWake::from_home(home.path()).unwrap();
    assert!(PushWake::new("http://remote.invalid", None, "test").is_err());
    assert!(PushWake::new("http://127.0.0.1", Some(&"aa".repeat(32)), "test").is_err());
    assert!(PushWake::new("https://example.invalid", Some("bad"), "test").is_err());
    assert!(PushWake::new("https://example.invalid", None, "test\r\nother").is_err());
}

#[tokio::test]
async fn prompt_reaches_only_the_bound_live_pane_or_owned_attachment() {
    // Isolate tmux and the login shell without mutating parent process env.
    if std::env::var_os("ELO_PROMPT_TEST_CHILD").is_none() {
        let home = tempfile::tempdir().unwrap();
        let tmux = home.path().join("tmux");
        fs::write(
            &tmux,
            r#"#!/bin/sh
case "$1" in
    list-sessions) printf 'work\t/tmp\n' ;;
    list-panes) printf '%%14\t137\t1\t1\t0\tclaude\tidle\twork\n' ;;
    send-keys) printf '%s\n' "$@" > "$HOME/keys" ;;
    *) exit 1 ;;
esac
"#,
        )
        .unwrap();
        fs::set_permissions(&tmux, fs::Permissions::from_mode(0o700)).unwrap();
        let result = tokio::process::Command::new(std::env::current_exe().unwrap())
            .env_clear()
            .env("HOME", home.path())
            .env("SHELL", "/bin/sh")
            .env("PATH", format!("{}:/usr/bin:/bin", home.path().display()))
            .env("ELO_PROMPT_TEST_CHILD", "1")
            .args([
                "--exact",
                "prompt_reaches_only_the_bound_live_pane_or_owned_attachment",
                "--nocapture",
            ])
            .kill_on_drop(true)
            .output()
            .await
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        return;
    }
    let home = std::env::home_dir().unwrap();
    let logs = home.join(".claude/projects/demo");
    let state = home.join(".moshi/state");
    fs::create_dir_all(&logs).unwrap();
    fs::create_dir_all(&state).unwrap();
    let hook = state.join("pane-14.transcript.json");
    let mut metadata = json!({"agent":"claude","panePid":137,"payload":{"session_id":"abc"}});
    fs::write(&hook, metadata.to_string()).unwrap();
    fs::write(
        logs.join("abc.jsonl"),
        r#"{"type":"user","message":{"content":"first"}}"#,
    )
    .unwrap();
    let host = host(&home, None);
    let mut peer = connect(&host, "full-control").await;
    let page = call(
        &mut peer,
        "mobile:session-chat",
        json!({"sessionId":"tmux:work"}),
        200,
    )
    .await;
    assert_eq!(page["agentSessionID"], "abc");
    let send = json!({"sessionId":"claude:abc","identity":page["identity"],"sequence":page["sequence"],"text":"hi;"});
    assert_eq!(
        call(&mut peer, "mobile:session-chat-send", send.clone(), 200).await["sent"],
        true
    );
    assert_eq!(
        fs::read_to_string(home.join("keys")).unwrap(),
        "send-keys\n-t\n%14\n-H\n68\n69\n3b\n;\nsend-keys\n-t\n%14\nEnter\n"
    );
    let host_copy = host.clone();
    let decision = tokio::spawn(async move {
        let card = json!({"sessionId":"claude:abc","tool":"Read"});
        host_copy
            .request_approval(card.as_object().unwrap().clone())
            .await
    });
    timeout(Duration::from_secs(1), async {
        while host.approvals.list()[0].is_null() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let view = call(
        &mut peer,
        "mobile:session-approval",
        json!({"sessionId":"tmux:work"}),
        200,
    )
    .await;
    assert_eq!(view["open"], true);
    call(
        &mut peer,
        "mobile:session-approval-decide",
        json!({"sessionId":"tmux:work","permissionSeq":view["permissionSeq"],"approve":true}),
        200,
    )
    .await;
    assert!(decision.await.unwrap());
    metadata["panePid"] = json!(138);
    fs::write(&hook, metadata.to_string()).unwrap();
    call(&mut peer, "mobile:session-chat-send", send, 404).await;

    let open = peer
        .request(
            "/v1/terminal/open",
            Some(json!({"requestId":"shell","columns":80,"rows":24})),
            200,
        )
        .await;
    let mut principal = preamble("full-control");
    principal.client_pub[0] ^= 1;
    let mut other = Peer::connect(connected_pair(host.server.clone()), principal).await;
    let input = json!({"sessionId":open["sessionID"],"text":"echo ANSWER_$((6*7))"});
    call(&mut other, "mobile:session-chat-send", input.clone(), 404).await;
    call(&mut peer, "mobile:session-chat-send", input, 200).await;
    let mut cursor = 0;
    let mut text = String::new();
    timeout(Duration::from_secs(5), async {
        while !text.contains("ANSWER_42") {
            let out = peer
                .request(
                    "/v1/terminal/poll",
                    Some(json!({"connectionID":open["connectionId"],"cursor":cursor})),
                    200,
                )
                .await;
            text.push_str(out["data"].as_str().unwrap());
            cursor = out["cursor"].as_u64().unwrap();
        }
    })
    .await
    .unwrap();
    peer.request(
        "/v1/terminal/close",
        Some(json!({"connectionID":open["connectionId"]})),
        200,
    )
    .await;
}

#[tokio::test]
async fn default_home_root_and_folder_transfer_keep_uplink_credentials_private() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().canonicalize().unwrap();
    let config = home.join(".config/elo-uplink");
    fs::create_dir_all(&config).unwrap();
    fs::write(config.join("host_secret"), "fixture").unwrap();
    fs::create_dir(home.join("bundle")).unwrap();
    fs::write(home.join("bundle/data"), b"data").unwrap();
    let host = UplinkHost::new("host_test".into(), true, home.clone(), vec![], None).unwrap();
    let mut peer = connect(&host, "full-control").await;
    assert_eq!(
        call(&mut peer, "remote-directory:list", json!({}), 200).await["path"],
        json!(home)
    );
    call(
        &mut peer,
        "remote-file:read",
        json!({"path":config.join("host_secret")}),
        403,
    )
    .await;
    peer.request(
        "/v1/files/download?hostId=host_test&path=.config&kind=directory",
        None,
        403,
    )
    .await;
    let media = "application/vnd.moshi.folder";
    let bundle = peer
        .http(
            "GET",
            "/v1/files/download?hostId=host_test&path=bundle&kind=directory",
            media,
            b"",
            200,
        )
        .await;
    assert!(bundle.starts_with(b"MOSHIF01"));
    peer.http(
        "POST",
        "/v1/files/upload?hostId=host_test&directory=.&name=unpacked&kind=directory",
        media,
        &bundle,
        200,
    )
    .await;
    assert_eq!(fs::read(home.join("unpacked/data")).unwrap(), b"data");
}

#[test]
fn repeated_workspace_roots_are_uplink_only() {
    use clap::Parser;
    #[derive(Parser)]
    struct Cli {
        #[command(flatten)]
        args: elo_core::serve::ServeArgs,
    }
    let args = Cli::parse_from([
        "serve",
        "--uplink-uds",
        "/tmp/mobile.sock",
        "--root",
        "/one",
        "--root",
        "/two",
    ])
    .args;
    assert_eq!(args.roots, vec![Path::new("/one"), Path::new("/two")]);
    assert!(Cli::try_parse_from(["serve", "--root", "/one"]).is_err());
}
