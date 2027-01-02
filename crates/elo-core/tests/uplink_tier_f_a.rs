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
    fs::write(logs.join("example.jsonl"),format!("{}\n{}\n",
        json!({"type":"user","cwd":home.path().join("workspace"),"message":{"content":"explain the parser"}}),
        json!({"type":"assistant","message":{"content":"answer"}}))).unwrap();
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
            assert!(
                !list
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|s| s["id"] == "claude:example")
            );
        }
        if scope == "terminal-only" {
            for name in [
                "remote-directory:list",
                "mobile:approvals",
                "mobile:session-chat",
                "mobile:agent-history",
                "mobile:inbox",
                "mobile:inbox-action",
                "mobile:session-title-set",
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
        } else {
            let history = call(&mut peer, "mobile:agent-history", json!({}), 200).await;
            assert_eq!(history["sessions"][0]["id"], "claude:example");
            assert_eq!(history["sessions"][0]["title"], "explain the parser");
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
    let cwd = home.path().join("workspace");
    let records = r#"bad line
{"type":"user","sessionId":"c1","cwd":"/tmp","timestamp":"2026-12-17T01:00:00Z","message":{"content":"explain this test case"}}
{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"private"},{"type":"text","text":"answer"},{"type":"tool_use","name":"Bash","id":"tool1","input":{"command":"pwd"}}]}}
"#.replace("/tmp",cwd.to_str().unwrap());
    fs::write(&file, &records).unwrap();
    fs::write(codex.join("rollout.jsonl"),r#"{"type":"session_meta","payload":{"id":"x1","cwd":"/tmp"}}
{"type":"event_msg","payload":{"type":"user_message","message":"duplicate"}}
{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"question"}]}}
{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"codex reply"}]}}
{"type":"response_item","payload":{"type":"function_call","call_id":"a","name":"shell","arguments":"{}"}}
{"type":"response_item","payload":{"type":"function_call_output","call_id":"a","output":"done"}}
"#.replace("/tmp",cwd.to_str().unwrap())).unwrap();
    symlink(&file, codex.join("escape.jsonl")).unwrap();
    let host = host(home.path(), None);
    let mut peer = connect(&host, "read-only").await;
    let list = call(&mut peer, "mobile:sessions", json!({}), 200).await;
    let history = call(&mut peer, "mobile:agent-history", json!({}), 200).await;
    assert_eq!(history["sessions"].as_array().unwrap().len(), 2);
    for id in ["claude:c1", "codex:x1"] {
        assert!(!list.as_array().unwrap().iter().any(|s| s["id"] == id));
        assert!(
            history["sessions"]
                .as_array()
                .unwrap()
                .iter()
                .any(|s| s["id"] == id)
        );
    }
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
        make_program(&tmux);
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
        format!(
            "{}\n{}\n",
            json!({"type":"user","cwd":home.join("workspace"), "message":{"content":"first"}}),
            json!({"type":"assistant","message":{"content":"ready"}})
        ),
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
    let merged = call(&mut peer, "mobile:sessions", json!({}), 200).await;
    assert_eq!(merged.as_array().unwrap().len(), 1);
    assert_eq!(merged[0]["id"], "tmux:work");
    assert_eq!(merged[0]["agentSessionID"], "abc");
    assert_eq!(merged[0]["title"], "first");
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
    let provider = config.join("summary-provider.json");
    fs::write(&provider, r#"{"apiKey":"private-fixture"}"#).unwrap();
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
    for scope in ["read-only", "full-control"] {
        let mut client = connect(&host, scope).await;
        call(
            &mut client,
            "remote-file:read",
            json!({"path":provider}),
            403,
        )
        .await;
        call(
            &mut client,
            "remote-files:search",
            json!({"directory":config,"query":"summary-provider"}),
            403,
        )
        .await;
        let search = call(
            &mut client,
            "remote-files:search",
            json!({"directory":home,"query":"summary-provider"}),
            200,
        )
        .await;
        assert_eq!(search["files"], json!([]));
    }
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
        "--display-name",
        "Build node",
        "--root",
        "/one",
        "--root",
        "/two",
    ])
    .args;
    assert_eq!(args.display_name.as_deref(), Some("Build node"));
    assert_eq!(args.roots, vec![Path::new("/one"), Path::new("/two")]);
    assert!(Cli::try_parse_from(["serve", "--root", "/one"]).is_err());
}

fn transcript(home: &Path, agent: &str, id: &str, cwd: &Path, user: &str) -> std::path::PathBuf {
    let (dir, records) = if agent == "claude" {
        (
            ".claude/projects/app",
            vec![
                json!({"type":"user","sessionId":id,"cwd":cwd,"message":{"content":user}}),
                json!({"type":"assistant","message":{"content":"Here is the answer."}}),
            ],
        )
    } else {
        (
            ".codex/sessions/2026/12/17",
            vec![
                json!({"type":"session_meta","payload":{"id":id,"cwd":cwd}}),
                json!({"type":"response_item","payload":{"role":"user","content":[{"type":"input_text","text":"<environment_context>cwd</environment_context>"}]}}),
                json!({"type":"event_msg","payload":{"type":"user_message","message":user}}),
                json!({"type":"event_msg","payload":{"type":"agent_message","message":"Here is the answer."}}),
            ],
        )
    };
    let dir = home.join(dir);
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join(format!("{id}.jsonl"));
    fs::write(
        &path,
        records
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n"),
    )
    .unwrap();
    path
}

#[tokio::test]
async fn history_filters_before_limiting_and_uses_host_title_precedence() {
    use std::time::UNIX_EPOCH;
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().canonicalize().unwrap();
    let host = host(&home, None);
    let root = home.join("workspace");
    let other = home.join("other");
    symlink(&other, root.join("alias")).unwrap();
    let state = home.join(".moshi/state");
    fs::create_dir_all(&state).unwrap();
    let meta = json!({"v":1, "hostId":"host_test", "entries":{
        "claude:t44":{"titleSource":"custom","title":"My title"},
        "claude:t43":{"titleSource":"llm","title":"Superseded"},
        "claude:t42":{"titleSource":"llm","title":"Generated"}
    }});
    fs::write(state.join("host-session-meta.json"), meta.to_string()).unwrap();
    for n in 1..=44 {
        let id = if n == 1 {
            "one".to_owned()
        } else {
            format!("t{n}")
        };
        let cwd = if n == 1 { &other } else { &root };
        let path = transcript(&home, "claude", &id, cwd, &format!("Review change {n}"));
        if n >= 43 {
            let text = fs::read_to_string(&path).unwrap();
            let native = json!({"type":"ai-title","aiTitle":"Native title"});
            fs::write(&path, format!("{text}\n{native}\n")).unwrap();
        }
        fs::File::open(&path)
            .unwrap()
            .set_modified(UNIX_EPOCH + Duration::from_secs(n))
            .unwrap();
    }
    let mut peer = connect(&host, "read-only").await;
    let cmd = "mobile:agent-history";
    let history = call(&mut peer, cmd, json!({}), 200).await;
    let sessions = history["sessions"].as_array().unwrap();
    assert_eq!(sessions.len(), 40);
    assert_eq!(
        sessions[0],
        json!({"id":"claude:t44","agent":"claude","title":"My title",
        "directory":root,"updatedAt":"1970-01-01T00:00:44Z"})
    );
    assert_eq!(sessions[1]["title"], "Native title");
    assert_eq!(sessions[2]["title"], "Generated");
    assert_eq!(sessions[3]["title"], "Review change 41");
    assert_eq!(sessions[39]["id"], "claude:t5");
    let all = call(&mut peer, cmd, json!({"limit":999,"directory":""}), 200).await;
    assert_eq!(all["sessions"].as_array().unwrap().len(), 44);
    let first = call(&mut peer, cmd, json!({"limit":0}), 200).await;
    assert_eq!(first["sessions"], json!([sessions[0]]));
    let filtered = call(&mut peer, cmd, json!({"directory":"alias/","limit":1}), 200).await;
    assert_eq!(
        filtered,
        json!({"sessions":[{"id":"claude:one","agent":"claude",
        "title":"Review change 1","directory":other,"updatedAt":"1970-01-01T00:00:01Z"}]})
    );
    call(&mut peer, cmd, json!({"directory":home}), 403).await;
    call(&mut peer, cmd, json!({"directory":false}), 400).await;
    call(&mut peer, cmd, json!({"hostId":"another"}), 404).await;

    let mut writer = connect(&host, "full-control").await;
    let rename = json!({"sessionId":"claude:t43","title":"Renamed in history"});
    call(&mut peer, "mobile:session-title-set", rename.clone(), 403).await;
    call(&mut writer, "mobile:session-title-set", rename, 200).await;
    let renamed = call(&mut peer, cmd, json!({"limit":2}), 200).await;
    assert_eq!(renamed["sessions"][1]["title"], "Renamed in history");

    // Even a card outside the default history page must appear immediately.
    let request = queue(&host).await;
    let snapshot = peer.request("/v1/snapshot", None, 200).await;
    let rows: Vec<_> = snapshot["workspace"]["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["agentType"] == "claude")
        .collect();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["id"], "claude:one");
    assert_eq!(rows[0]["state"], "waiting_permission");
    assert_eq!(rows[0]["pendingTool"], "Bash");
    assert_eq!(rows[0]["archived"], false);
    host.approvals
        .resolve(&json!({"id":rows[0]["approvalId"],"allowed":false}))
        .unwrap();
    assert!(!request.await.unwrap());
}

#[tokio::test]
async fn inbox_filters_probes_orphans_and_paths_and_counts_real_attention() {
    use std::time::UNIX_EPOCH;
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().canonicalize().unwrap();
    let root = home.join("workspace");
    let host = host(&home, None);
    transcript(
        &home,
        "claude",
        "one",
        &root,
        "<system-reminder>setup</system-reminder> Review\n the changes",
    );
    transcript(&home, "codex", "two", &root, "Investigate the build");
    let old = transcript(&home, "claude", "three", &root, "An old question");
    fs::File::open(&old)
        .unwrap()
        .set_modified(UNIX_EPOCH + Duration::from_secs(10))
        .unwrap();
    for (i, question) in [
        "hello",
        "ping",
        "test",
        "ok",
        "Reply with exactly: pong",
        "  ",
    ]
    .iter()
    .enumerate()
    {
        transcript(&home, "codex", &format!("probe{i}"), &root, question);
    }
    let orphan = transcript(&home, "claude", "partial", &root, "Unanswered");
    fs::write(
        orphan,
        json!({"type":"user","cwd":root,"message":{"content":"Unanswered"}}).to_string(),
    )
    .unwrap();
    transcript(&home, "claude", "outside", &home, "An unrelated session");
    let mut reader = connect(&host, "read-only").await;
    let mut writer = connect(&host, "full-control").await;
    let request = queue(&host).await;
    let snap = reader.request("/v1/snapshot", None, 200).await;
    let node = &snap["workspace"]["hosts"][0];
    assert_eq!(node["isLocal"], false);
    assert_eq!(node["uplinkHostID"], "host_test");
    assert_ne!(node["address"], "localhost");
    assert!(!node["username"].as_str().unwrap().is_empty());
    assert!(
        snap["workspace"]["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .all(|s| s["hostID"] == "host_test")
    );
    let inbox = call(&mut reader, "mobile:inbox", json!({}), 200).await;
    assert_eq!(inbox["aiSummaryEnabled"], false);
    assert!(elo_mobile::server::valid_gateway_timestamp(
        inbox["updatedAt"].as_str().unwrap()
    ));
    let items = inbox["items"].as_array().unwrap();
    let mut keys = std::collections::HashSet::new();
    for item in items {
        assert_eq!(item["hostId"], "host_test");
        assert_eq!(item["hostName"], node["name"]);
        assert_eq!(item["source"], "session");
        assert!(item["priority"].is_i64());
        assert!(!item["threadKey"].as_str().unwrap().is_empty());
        assert!(keys.insert(&item["threadKey"]));
        assert!(!item["eventId"].as_str().unwrap().is_empty());
        assert!(item["timestamp"].as_i64().unwrap().unsigned_abs() <= 8_640_000_000_000_000);
    }
    assert_eq!(
        inbox["badgeCount"],
        items
            .iter()
            .filter(|i| i["archived"] == false
                && (i["state"] == "waiting" || i["unread"] == true || i["bell"] == true))
            .count()
    );
    assert_eq!(inbox["badgeCount"], 1);
    let standalone = items
        .iter()
        .filter(|item| {
            item["sessionId"].as_str().unwrap().starts_with("claude:")
                || item["sessionId"].as_str().unwrap().starts_with("codex:")
        })
        .collect::<Vec<_>>();
    assert_eq!(standalone.len(), 1, "{standalone:#?}");
    let waiting = standalone[0];
    assert_eq!(waiting["sessionId"], "claude:one");
    assert_eq!(waiting["title"], "Review the changes");
    assert_eq!(waiting["state"], "waiting");
    assert_eq!(waiting["waitingKind"], "permission");
    assert_eq!(waiting["bell"], true);
    assert_eq!(waiting["canApprove"], true);
    assert_eq!(
        waiting["actions"],
        json!(["open", "markRead", "archive", "approve", "deny"])
    );
    let history = call(&mut reader, "mobile:agent-history", json!({}), 200).await;
    let sessions = history["sessions"].as_array().unwrap();
    assert_eq!(sessions.len(), 3, "{sessions:#?}");
    assert!(
        sessions
            .iter()
            .any(|s| s["title"] == "Investigate the build")
    );
    assert_eq!(sessions[2]["id"], "claude:three");
    assert_eq!(sessions[2]["updatedAt"], "1970-01-01T00:00:10Z");
    let mut feed = host.server.events().subscribe(None).unwrap();
    call(
        &mut writer,
        "mobile:approval-resolve",
        json!({"id":waiting["approvalId"],"allowed":true}),
        200,
    )
    .await;
    assert!(request.await.unwrap());
    let after = call(&mut reader, "mobile:inbox", json!({}), 200).await;
    assert_eq!(after["badgeCount"], 0);
    assert!(
        !after["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["sessionId"] == "claude:one")
    );
    let after = call(&mut reader, "mobile:sessions", json!({}), 200).await;
    assert!(
        !after
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["id"] == "claude:one")
    );
    let event = timeout(Duration::from_millis(500), feed.next())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.event.kind, elo_mobile::protocol::PushKind::Workspace);
}

async fn event_frame(peer: &mut Peer, id: u32, buf: &mut Vec<u8>) -> Value {
    timeout(Duration::from_secs(5), async {
        loop {
            if buf.len() >= 2 {
                assert_eq!(buf[0], 0x81);
                let len = buf[1] as usize;
                assert!(len < 126);
                if buf.len() >= len + 2 {
                    let value = serde_json::from_slice(&buf[2..len + 2]).unwrap();
                    buf.drain(..len + 2);
                    return value;
                }
            }
            buf.extend(peer.read(id).await.unwrap());
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn host_events_report_task_projection_and_atomic_hook_on_the_uplink_websocket() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().canonicalize().unwrap();
    let host = host(&home, None);
    let mut terminal = connect(&host, "terminal-only").await;
    terminal.request("/v1/events", None, 403).await;
    let mut reader = connect(&host, "read-only").await;
    let snap = reader.request("/v1/snapshot", None, 200).await;
    assert!(
        snap["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!("mobile:events"))
    );
    assert_eq!(snap["workspace"]["tasks"], json!([]));
    let mut events = connect(&host, "read-only").await;
    let (id, mut wire) = events.websocket_path("/v1/events").await;
    assert_eq!(
        event_frame(&mut events, id, &mut wire).await["type"],
        "hello"
    );
    let state = home.join(".moshi/state");
    fs::create_dir_all(&state).unwrap();
    let file = state.join("host-tasks.json");
    let stage = json!({"id":"todo","title":"Next"});
    let task = json!({"id":"1","title":"Test","stageID":"todo","sessionID":"s1","sessionIds":["s1","tmux:work"],
        "assistant":"codex","updatedAt":"2026-12-31T00:00:00.000Z","note":"hello","needsAttention":true,
        "completed":false,"priority":"high","repo":"app","directory":"/app","branch":"main"});
    let mut doc = json!({"v":1,"hostId":"host_test","stages":[stage],"tasks":[task]});
    doc["tasks"][0]["privateExtra"] = json!("omit");
    fs::write(&file, doc.to_string()).unwrap();
    let event = event_frame(&mut events, id, &mut wire).await;
    assert_eq!(event["type"], "workspace");
    let workspace = &reader.request("/v1/snapshot", None, 200).await["workspace"];
    assert_eq!(workspace["tasks"], json!([task]));
    assert_eq!(workspace["stages"], json!([stage]));
    let private = terminal.request("/v1/snapshot", None, 200).await;
    assert_eq!(private["workspace"]["tasks"], json!([]));
    assert_eq!(private["workspace"]["stages"], json!([]));
    assert!(
        !private["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!("mobile:events"))
    );

    let stamp = home.join(".moshi/run/hook-notify.json");
    for kind in ["approval_needed", "agent_completed", "agent_error"] {
        let result = tokio::process::Command::new(env!("CARGO_BIN_EXE_elo-core"))
            .env_clear()
            .env("HOME", &home)
            .args(["notify-hook", "--event", kind, "--session", "s1"])
            .output()
            .await
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        let body: Value = serde_json::from_slice(&fs::read(&stamp).unwrap()).unwrap();
        assert_eq!(body["event"], kind);
        assert_eq!(body["session"], "s1");
        assert!(body["timestamp"].is_i64());
        assert_eq!(
            stamp.metadata().unwrap().permissions().mode() & 0o777,
            0o600
        );
        let update = event_frame(&mut events, id, &mut wire).await;
        assert_eq!(update["type"], "workspace");
        assert!(update["id"].as_u64() > event["id"].as_u64());
    }
    assert_eq!(fs::read_dir(stamp.parent().unwrap()).unwrap().count(), 1);
    for invalid in [
        "{".to_owned(),
        "[]".into(),
        "null".into(),
        doc.to_string().replace("host_test", "foreign"),
    ] {
        fs::write(&file, invalid).unwrap();
        assert_eq!(
            reader.request("/v1/snapshot", None, 200).await["workspace"]["tasks"],
            json!([])
        );
    }
    fs::write(&file, doc.to_string()).unwrap();
    fs::File::options()
        .write(true)
        .open(&file)
        .unwrap()
        .set_len(2 * 1024 * 1024 + 1)
        .unwrap();
    assert_eq!(
        reader.request("/v1/snapshot", None, 200).await["workspace"]["tasks"],
        json!([])
    );
    fs::remove_file(&file).unwrap();
    fs::write(home.join("outside"), doc.to_string()).unwrap();
    symlink(home.join("outside"), &file).unwrap();
    assert_eq!(
        reader.request("/v1/snapshot", None, 200).await["workspace"]["tasks"],
        json!([])
    );
}

#[tokio::test]
async fn starts_worktrees_and_resumes_indexed_agents_with_literal_tmux_argv() {
    use std::io::Write;
    use std::process::Stdio;
    if std::env::var_os("ELO_LAUNCH_FIXTURE").is_none() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().canonicalize().unwrap();
        let tmux = home.join("tmux");
        fs::write(
            &tmux,
            r#"#!/bin/sh
case "$1" in
  new-session) printf '%s\0' "$@" > "$HOME/argv"; printf '%s\t%s\n' "$4" "$6" > "$HOME/live" ;;
  list-sessions) cat "$HOME/live" ;;
  *) exit 1 ;;
esac
"#,
        )
        .unwrap();
        make_program(&tmux);
        let out = tokio::process::Command::new(std::env::current_exe().unwrap())
            .env_clear()
            .env("HOME", &home)
            .env("SHELL", "/bin/sh")
            .env("PATH", format!("{}:/usr/bin:/bin", home.display()))
            .env("ELO_LAUNCH_FIXTURE", "1")
            .args([
                "--exact",
                "starts_worktrees_and_resumes_indexed_agents_with_literal_tmux_argv",
                "--nocapture",
            ])
            .kill_on_drop(true)
            .output()
            .await
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        return;
    }
    let home = std::env::home_dir().unwrap();
    let node = host(&home, None);
    let root = home.join("workspace");
    let other = home.join("other");
    let private = home.join(".config/elo-uplink");
    fs::create_dir_all(&private).unwrap();
    symlink(&private, root.join("escape")).unwrap();
    let mut peer = connect(&node, "full-control").await;
    let mut ro = connect(&node, "read-only").await;
    for cmd in ["mobile:session-start", "mobile:session-resume"] {
        call(&mut ro, cmd, json!({}), 403).await;
    }
    for path in [&private, &root.join("escape"), &home] {
        call(
            &mut peer,
            "mobile:session-start",
            json!({"directory":path}),
            403,
        )
        .await;
    }
    for bad in [
        json!({"name":"-bad"}),
        json!({"agent":"codex;bad"}),
        json!({"agent":"claude","model":"--help"}),
        json!({"agent":"codex","permission":"custom"}),
        json!({"checkout":"worktree","worktreeBranch":"-f"}),
        json!({"checkout":"worktree","worktreeBranch":"x/y\nfoo"}),
        json!({"checkout":"worktree","worktreeTask":"../escaped"}),
        json!({"checkout":"worktree","worktreeBase":"--help"}),
    ] {
        call(&mut peer, "mobile:session-start", bad, 400).await;
    }
    assert!(!home.join("argv").exists());
    // Use fast-import to seed an isolated repository without an index.
    git(&root, &["init", "-b", "main"]);
    let mut import = Command::new("git")
        .current_dir(&root)
        .args(["fast-import", "--quiet"])
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    import.stdin.take().unwrap().write_all(b"commit refs/heads/main\ncommitter Test <test@example.com> 1234567890 +0000\ndata 4\ninit\nM 100644 inline file.txt\ndata 5\nhello\n\ndone\n").unwrap();
    assert!(import.wait().unwrap().success());
    let sub = root.join("sub");
    fs::create_dir(&sub).unwrap();
    let nested = UplinkHost::new(
        "host_test".into(),
        true,
        home.clone(),
        vec![sub.clone()],
        None,
    )
    .unwrap();
    let mut restricted = connect(&nested, "full-control").await;
    call(
        &mut restricted,
        "mobile:session-start",
        json!({"directory":sub,"checkout":"worktree"}),
        403,
    )
    .await;
    let parent = root.join(".elo-worktrees");
    symlink(&other, &parent).unwrap();
    let start = json!({"directory":sub,"agent":"codex","name":"work","checkout":"worktree",
        "worktreeBranch":"feature/new-task","worktreeBase":"main","model":"gpt-test","effort":"high","permission":"auto",
        "prompt":"do this 'literally'\n$(touch unsafe)"});
    call(&mut peer, "mobile:session-start", start.clone(), 403).await;
    assert!(!other.join("feature-new-task").exists());
    fs::remove_file(&parent).unwrap();
    let mut feed = node.server.events().subscribe(None).unwrap();
    let result = call(&mut peer, "mobile:session-start", start.clone(), 200).await;
    timeout(Duration::from_millis(500), feed.next())
        .await
        .unwrap()
        .unwrap();
    let worktree = parent.join("feature-new-task");
    assert_eq!(
        result["worktree"],
        json!({"path":worktree,"repo":root,"base":"main","branch":"feature/new-task"})
    );
    assert_eq!(result["directory"], json!(worktree));
    assert_eq!(result["sessionId"], "tmux:work");
    assert_eq!(result["hostId"], "host_test");
    assert_eq!(result["launch"], "sent");
    assert_eq!(result["launchError"], Value::Null);
    assert_eq!(
        fs::read_to_string(worktree.join("file.txt")).unwrap(),
        "hello"
    );
    assert_eq!(
        git(&worktree, &["branch", "--show-current"]),
        "feature/new-task"
    );
    let argv = || {
        fs::read_to_string(home.join("argv"))
            .unwrap()
            .split_terminator('\0')
            .map(str::to_owned)
            .collect::<Vec<_>>()
    };
    assert_eq!(
        argv(),
        [
            "new-session",
            "-d",
            "-s",
            "work",
            "-c",
            worktree.to_str().unwrap(),
            "--",
            "/usr/bin/env",
            "codex",
            "--model",
            "gpt-test",
            "-c",
            "model_reasoning_effort=high",
            "--sandbox",
            "workspace-write",
            "--ask-for-approval",
            "on-request",
            "--",
            start["prompt"].as_str().unwrap()
        ]
    );
    let live = call(&mut peer, "mobile:inbox", json!({}), 200).await;
    assert_eq!(live["items"][0]["bucket"], "working");
    assert_eq!(live["items"][0]["state"], "running");
    assert_eq!(live["badgeCount"], 0);
    let shell = call(
        &mut peer,
        "mobile:session-start",
        json!({"name":"shell","agent":"shell"}),
        200,
    )
    .await;
    assert_eq!(shell["directory"], json!(root));
    assert_eq!(shell["launch"], "none");
    assert_eq!(
        argv(),
        [
            "new-session",
            "-d",
            "-s",
            "shell",
            "-c",
            root.to_str().unwrap()
        ]
    );

    transcript(&home, "claude", "abc", &root, "Explain my code");
    transcript(&home, "codex", "xyz", &other, "Check the build");
    transcript(&home, "codex", "foreign", &home, "Outside the root");
    let fresh = host(&home, None);
    let mut peer = connect(&fresh, "full-control").await;
    call(
        &mut peer,
        "mobile:session-resume",
        json!({"sessionId":"codex:foreign"}),
        404,
    )
    .await;
    call(
        &mut peer,
        "mobile:session-resume",
        json!({"sessionId":"codex:missing"}),
        404,
    )
    .await;
    let mut events = fresh.server.events().subscribe(None).unwrap();
    let resumed = call(
        &mut peer,
        "mobile:session-resume",
        json!({"sessionID":"claude:abc","message":"--help $USER"}),
        200,
    )
    .await;
    timeout(Duration::from_millis(500), events.next())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(resumed["resumed"], true);
    assert_eq!(resumed["directory"], json!(root));
    assert_eq!(resumed["launch"], "sent");
    assert_eq!(
        &argv()[8..],
        ["claude", "--resume", "abc", "--", "--help $USER"]
    );
    let resumed = call(
        &mut peer,
        "mobile:session-resume",
        json!({"sessionId":"codex:xyz"}),
        200,
    )
    .await;
    assert_eq!(resumed["directory"], json!(other));
    assert_eq!(resumed["launch"], "started");
    assert_eq!(&argv()[8..], ["codex", "resume", "xyz"]);
    let unscoped = UplinkHost::new("host_test".into(), true, home.clone(), vec![], None).unwrap();
    let mut peer = connect(&unscoped, "full-control").await;
    call(
        &mut peer,
        "mobile:session-start",
        json!({"directory":private}),
        403,
    )
    .await;
}

/// Runs it once: macOS scans a new program before its first run, for longer than the core waits for tmux.
fn make_program(path: &Path) {
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
    Command::new(path).output().unwrap();
}

// Run the current test with live, explicitly bound tmux sessions. Keep PATH
// isolated from the other tests and never query the developer's tmux server.
fn run_with_live_sessions() -> bool {
    if std::env::var_os("ELO_LIVE_SESSION_FIXTURE").is_some() {
        return false;
    }
    let tmp = tempfile::tempdir().unwrap();
    let tmux = tmp.path().join("tmux");
    fs::write(
        &tmux,
        r#"#!/bin/sh
[ "$1" = list-sessions ] || exit 1
printf 'one\t~\tclaude\tone\tidle\ntwo\t~\tcodex\ttwo\tidle\n'
"#,
    )
    .unwrap();
    make_program(&tmux);
    let result = Command::new(std::env::current_exe().unwrap())
        .env_clear()
        .env("HOME", tmp.path())
        .env("PATH", format!("{}:/usr/bin:/bin", tmp.path().display()))
        .env("ELO_LIVE_SESSION_FIXTURE", "1")
        .args([
            "--exact",
            std::thread::current().name().unwrap(),
            "--nocapture",
        ])
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    true
}

#[tokio::test]
async fn watcher_refreshes_transcript_summaries_without_a_hook() {
    if run_with_live_sessions() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().canonicalize().unwrap();
    let host = host(&home, None);
    let mut feed = host.server.events().subscribe(None).unwrap();
    let mut reader = connect(&host, "read-only").await;
    // Prime the shared cache so the watcher's first sample has a known baseline.
    let initial = reader.request("/v1/snapshot", None, 200).await;
    assert!(!initial.to_string().contains("Diagnose the failed build"));
    transcript(
        &home,
        "codex",
        "two",
        &home.join("workspace"),
        "Diagnose the failed build",
    );
    let changed = timeout(Duration::from_secs(7), feed.next())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        changed.event.kind,
        elo_mobile::protocol::PushKind::Workspace
    );
    let updated = reader.request("/v1/snapshot", None, 200).await;
    assert!(
        updated["workspace"]["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["id"] == "tmux:two" && s["title"] == "Diagnose the failed build")
    );
}

fn inbox_item<'a>(inbox: &'a Value, id: &str) -> &'a Value {
    let items = inbox["items"].as_array().unwrap();
    assert_eq!(
        inbox["badgeCount"],
        items
            .iter()
            .filter(|i| i["archived"] != true
                && (i["state"] == "waiting" || i["unread"] == true || i["bell"] == true))
            .count()
    );
    items.iter().find(|item| item["sessionId"] == id).unwrap()
}

#[tokio::test]
async fn host_session_rename_clear_and_desktop_reload_use_the_same_conversation() {
    if run_with_live_sessions() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().canonicalize().unwrap();
    let host = host(&home, None);
    let root = home.join("workspace");
    let log = transcript(&home, "claude", "one", &root, "Investigate a build");
    let mut text = fs::read_to_string(&log).unwrap();
    text.push_str("\n{\"type\":\"ai-title\",\"aiTitle\":\"Native title\"}\n");
    fs::write(&log, text).unwrap();
    transcript(&home, "codex", "two", &root, "Review the changes");
    let mut writer = connect(&host, "full-control").await;
    let mut reader = connect(&host, "read-only").await;
    let mut events = host.server.events().subscribe(None).unwrap();
    let cmd = "mobile:session-title-set";
    let title = format!("  Test\u{0}{} \n", "改".repeat(100));
    let input = json!({"sessionID":"tmux:one","title":title});
    call(&mut reader, cmd, input.clone(), 403).await;
    call(
        &mut writer,
        cmd,
        json!({"sessionId":"claude:missing","title":"Oops"}),
        404,
    )
    .await;
    call(
        &mut writer,
        cmd,
        json!({"sessionId":"tmux:one","title":42}),
        400,
    )
    .await;
    let result = call(&mut writer, cmd, input, 200).await;
    assert_eq!(
        result,
        json!({"ok":true,"sessionId":"tmux:one","conversationKey":"claude:one",
        "title":format!("Test{}","改".repeat(76))})
    );
    timeout(Duration::from_secs(1), events.next())
        .await
        .unwrap()
        .unwrap();
    let snap = reader.request("/v1/snapshot", None, 200).await;
    let row = snap["workspace"]["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == "tmux:one")
        .unwrap();
    assert_eq!(row["agentSessionID"], "one");
    assert_eq!(row["title"], result["title"]);
    let path = home.join(".moshi/state/host-session-meta.json");
    let mut doc: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(doc["entries"]["claude:one"]["titleSource"], "custom");
    assert_eq!(doc["entries"]["claude:one"]["titleLocked"], true);
    let now = doc["updatedAt"].clone();
    doc["entries"]["codex:two"] = json!({"title":"Generated","titleSource":"llm","titleLocked":true,
        "summary":"Desktop summary","summarySource":"llm","progress":"2/3","summaryLanguage":"en","updatedAt":now});
    let other = path.with_extension("new");
    fs::write(&other, doc.to_string()).unwrap();
    fs::rename(&other, &path).unwrap();
    let inbox = call(&mut reader, "mobile:inbox", json!({}), 200).await;
    let one = inbox_item(&inbox, "tmux:one");
    assert_eq!(one["title"], result["title"]);
    assert_eq!(one["summaryTitle"], one["title"]);
    assert_eq!(one["summarySource"], "rule");
    let two = inbox_item(&inbox, "tmux:two");
    assert_eq!(two["summaryTitle"], "Generated");
    assert_eq!(two["summaryText"], "Desktop summary");
    assert_eq!(two["summaryProgress"], "2/3");
    assert_eq!(two["summarySource"], "llm");
    let history = call(&mut reader, "mobile:agent-history", json!({}), 200).await;
    for (id, item) in [("claude:one", one), ("codex:two", two)] {
        let record = history["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == id)
            .unwrap();
        assert_eq!(record["title"], item["title"]);
    }
    assert_eq!(
        call(
            &mut writer,
            cmd,
            json!({"sessionId":"tmux:one","title":null}),
            200
        )
        .await["title"],
        "Native title"
    );
    call(
        &mut writer,
        cmd,
        json!({"sessionId":"tmux:two","title":"Override"}),
        200,
    )
    .await;
    assert_eq!(
        call(
            &mut writer,
            cmd,
            json!({"sessionId":"tmux:two","title":"   "}),
            200
        )
        .await["title"],
        "Generated"
    );
    let doc: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(doc["entries"]["codex:two"]["summary"], "Desktop summary");
    assert_eq!(doc["entries"]["claude:one"]["titleLocked"], false);
}

#[tokio::test]
async fn host_inbox_actions_are_atomic_persistent_and_do_not_hide_waiting_or_old_sessions() {
    if run_with_live_sessions() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().canonicalize().unwrap();
    let host = host(&home, None);
    let root = home.join("workspace");
    transcript(&home, "claude", "one", &root, "Review pending work");
    let old = transcript(&home, "codex", "two", &root, "Investigate old changes");
    fs::File::open(&old)
        .unwrap()
        .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(10))
        .unwrap();
    let mut writer = connect(&host, "full-control").await;
    let mut reader = connect(&host, "read-only").await;
    let mut events = host.server.events().subscribe(None).unwrap();
    let inbox = call(&mut writer, "mobile:inbox", json!({}), 200).await;
    let one = inbox_item(&inbox, "tmux:one");
    let two = inbox_item(&inbox, "tmux:two");
    assert_eq!(one["actions"], json!(["open", "markRead", "archive"]));
    assert_eq!(two["actions"], json!(["open", "markUnread", "unarchive"]));
    let action = |item: &Value, action: &str| json!({"action":action,"threadKey":item["threadKey"],"eventId":item["eventId"]});
    let cmd = "mobile:inbox-action";
    call(&mut reader, cmd, action(one, "markRead"), 403).await;
    let read = call(&mut writer, cmd, action(one, "markRead"), 200).await;
    timeout(Duration::from_secs(1), events.next())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        inbox_item(&read, "tmux:one")["actions"],
        json!(["open", "markUnread", "archive"])
    );
    assert_eq!(read["badgeCount"], 0);
    let unread = call(&mut writer, cmd, action(one, "markUnread"), 200).await;
    assert_eq!(inbox_item(&unread, "tmux:one")["unread"], true);
    let unarchived = call(&mut writer, cmd, action(two, "unarchive"), 200).await;
    assert_eq!(inbox_item(&unarchived, "tmux:two")["bucket"], "inbox");
    assert_eq!(inbox_item(&unarchived, "tmux:two")["archived"], false);
    let path = home.join(".moshi/state/host-session-meta.json");
    let before = fs::read(&path).unwrap();
    call(&mut writer,cmd,json!({"action":"archiveAll","items":[one,{"threadKey":two["threadKey"],"eventId":"stale"}]}),409).await;
    assert_eq!(fs::read(&path).unwrap(), before);
    let partial = call(
        &mut writer,
        cmd,
        json!({"action":"markAllRead","items":[one]}),
        200,
    )
    .await;
    assert_eq!(inbox_item(&partial, "tmux:one")["unread"], false);
    assert_eq!(inbox_item(&partial, "tmux:two")["unread"], true);
    let all = call(&mut writer, cmd, json!({"action":"markAllRead"}), 200).await;
    assert_eq!(all["badgeCount"], 0);
    let settled = call(&mut writer, cmd, action(one, "archive"), 200).await;
    let archived = inbox_item(&settled, "tmux:one");
    assert_eq!(archived["bucket"], "settled");
    assert_eq!(archived["unread"], false);
    let rest = call(&mut writer, cmd, json!({"action":"archiveAll"}), 200).await;
    assert_eq!(inbox_item(&rest, "tmux:two")["archived"], true);
    let restarted =
        UplinkHost::new("host_test".into(), true, home.clone(), vec![root], None).unwrap();
    let mut client = connect(&restarted, "full-control").await;
    let after = call(&mut client, "mobile:inbox", json!({}), 200).await;
    assert_eq!(inbox_item(&after, "tmux:one")["archived"], true);
    let approval = queue(&restarted).await;
    let waiting = call(&mut client, "mobile:inbox", json!({}), 200).await;
    let item = inbox_item(&waiting, "tmux:one");
    assert_eq!(item["state"], "waiting");
    assert_eq!(item["archived"], false);
    assert_eq!(item["unread"], true);
    let marked = call(&mut client, cmd, action(item, "markRead"), 200).await;
    let read = inbox_item(&marked, "tmux:one");
    assert_eq!(read["unread"], false);
    assert_eq!(marked["badgeCount"], 1);
    assert_eq!(
        read["actions"],
        json!(["open", "markRead", "archive", "approve", "deny"])
    );
    call(
        &mut client,
        "mobile:approval-resolve",
        json!({"id":item["approvalId"],"allowed":false}),
        200,
    )
    .await;
    assert!(!approval.await.unwrap());
}
