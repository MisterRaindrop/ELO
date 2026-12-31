#![cfg(unix)]

#[path = "../../elo-mobile/tests/support/uplink.rs"]
mod uplink;

use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use elo_core::serve::uplink_server;
use elo_mobile::terminal_stream::{FrameKind, TerminalFrame};
use serde_json::json;
use tokio::net::UnixStream;
use tokio::process::Command;
use tokio::time::{sleep, timeout};
use uplink::{Peer, connected_pair, preamble};

async fn stream_text(peer: &mut Peer, id: u32, mut wire: Vec<u8>) -> String {
    let mut text = String::new();
    loop {
        while wire.len() >= 2 {
            assert_eq!(wire[0], 0x82, "binary WebSocket message");
            let (start, len) = match wire[1] {
                126 if wire.len() < 4 => break,
                126 => (4, u16::from_be_bytes([wire[2], wire[3]]) as usize),
                n @ 0..=125 => (2, n as usize),
                _ => panic!("unexpected WebSocket header"),
            };
            if wire.len() < start + len {
                break;
            }
            let (frame, used) = TerminalFrame::decode(&wire[start..start + len])
                .unwrap()
                .unwrap();
            assert_eq!(used, len);
            assert_eq!(frame.kind, FrameKind::Data);
            text.push_str(std::str::from_utf8(&frame.payload).unwrap());
            wire.drain(..start + len);
            if text.contains("ELO_TIER_T_OK") {
                return text;
            }
        }
        wire.extend(peer.read(id).await.unwrap());
    }
}

async fn terminal(mut peer: Peer, reconnect: impl Fn() -> UnixStream) {
    let snap = peer.request("/v1/snapshot", None, 200).await;
    assert_eq!(snap["hostId"], "host_test");
    assert_eq!(snap["alwaysOn"], true);
    assert_eq!(snap["minCompatibleProtocol"], 1);
    assert_eq!(
        snap["capabilities"],
        json!([
            "mobile:sessions",
            "mobile:health",
            "mobile:server-info",
            "mobile:terminal-stream"
        ])
    );
    let open = peer
        .request(
            "/v1/terminal/open",
            Some(json!({
                "columns":80,"rows":24,"requestId":"first","hostID":"host_test"
            })),
            200,
        )
        .await;
    let id = open["connectionId"].as_str().unwrap();
    assert_eq!(open["transport"], "shell");
    let sessions = peer
        .request(
            "/v1/command",
            Some(json!({"command":"mobile:sessions"})),
            200,
        )
        .await;
    assert!(
        sessions["result"]
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["id"] == open["sessionID"])
    );
    // Do not accept an echo of the input as proof the shell executed it.
    peer.request(
        "/v1/terminal/write",
        Some(json!({
            "connectionID":id,"requestId":"write","data":"stty -echo; echo READY_$((5+6))\n"
        })),
        200,
    )
    .await;
    let mut cursor = 0;
    let mut text = String::new();
    while !text.contains("READY_11") {
        let part = peer
            .request(
                "/v1/terminal/poll",
                Some(json!({"connectionID":id,"cursor":cursor})),
                200,
            )
            .await;
        cursor = part["cursor"].as_u64().unwrap();
        text.push_str(part["data"].as_str().unwrap());
        assert!(part["exitCode"].is_null(), "{text}");
    }
    peer.request(
        "/v1/terminal/write",
        Some(json!({
            "connectionID":id,"requestId":"echo","data":"echo ELO_TIER_T_OK\n"
        })),
        200,
    )
    .await;
    let (ws, wire) = peer.websocket(id, cursor).await;
    let output = stream_text(&mut peer, ws, wire).await;
    assert!(!output.contains("echo ELO_TIER_T_OK"), "{output}");
    drop(peer);

    let mut other = preamble("terminal-only");
    other.client_pub[31] ^= 1;
    let mut stranger = Peer::connect(reconnect(), other).await;
    stranger
        .request("/v1/terminal/screen", Some(json!({"connectionID":id})), 404)
        .await;
    let mut peer = Peer::connect(reconnect(), preamble("terminal-only")).await;
    let resume = peer
        .request(
            "/v1/terminal/open",
            Some(json!({
                "sessionID":open["sessionID"],"generation":open["generation"],"lastCursor":cursor,
                "requestId":"resume","columns":80,"rows":24
            })),
            200,
        )
        .await;
    assert_eq!(resume["connectionId"], id);
    assert_eq!(resume["resumed"], true);
    assert!(
        resume["initialOutput"]["data"]
            .as_str()
            .unwrap()
            .contains("ELO_TIER_T_OK")
    );
    peer.request(
        "/v1/terminal/resize",
        Some(json!({"connectionID":id,"columns":96,"rows":32})),
        200,
    )
    .await;
    peer.request(
        "/v1/terminal/write",
        Some(json!({"connectionID":id,"requestId":"size","data":"stty size\n"})),
        200,
    )
    .await;
    let mut output = String::new();
    while !output.contains("32 96") {
        let poll = peer
            .request(
                "/v1/terminal/poll",
                Some(json!({"connectionID":id,"cursor":cursor})),
                200,
            )
            .await;
        output.push_str(poll["data"].as_str().unwrap());
        cursor = poll["cursor"].as_u64().unwrap();
    }
    assert!(output.contains("ELO_TIER_T_OK"), "{output}");
    let screen = peer
        .request("/v1/terminal/screen", Some(json!({"connectionID":id})), 200)
        .await;
    assert!(screen["text"].as_str().unwrap().contains("ELO_TIER_T_OK"));
    assert_eq!(screen["rows"], 32);
    peer.request("/v1/terminal/close", Some(json!({"connectionID":id})), 200)
        .await;
    peer.request(
        "/v1/terminal/poll",
        Some(json!({"connectionID":id,"cursor":cursor})),
        404,
    )
    .await;
}

fn isolated(command: &mut Command, home: &Path) {
    // Avoid the real user's startup files, daemon sockets and tmux server.
    command
        .env_clear()
        .env("HOME", home)
        .env("SHELL", "/bin/sh")
        .env("PATH", "/usr/bin:/bin")
        .env("TMUX_TMPDIR", home)
        .kill_on_drop(true);
}

#[tokio::test]
async fn socket_pair_live_pty_websocket_and_reattach() {
    if std::env::var_os("TIER_T_ISOLATED_TEST").is_none() {
        let root = tempfile::tempdir().unwrap();
        // No shared tmux server required. Verify the command arguments and
        // that a discovered name survives the round trip as one argv entry.
        let tmux = root.path().join("tmux");
        std::fs::write(
            &tmux,
            r#"#!/bin/sh
case "$1" in
  fixture-ready) exit 0 ;;
  list-sessions) echo listing >> "$TMUX_TMPDIR/tmux.calls"; [ "$2" = "-F" ] && printf 'Mac SSH\t/home/demo\n' ;;
  attach-session) [ "$2" = "-t" ] && [ "$3" = "=Mac SSH" ] && echo attached && exec cat ;;
  *) exit 1 ;;
esac
"#,
        )
        .unwrap();
        std::fs::set_permissions(&tmux, std::fs::Permissions::from_mode(0o700)).unwrap();
        // First execution of a newly created script can spend more than the
        // discovery timeout in macOS executable validation. Start the fixture
        // once before counting actual list-sessions calls.
        assert!(
            Command::new(&tmux)
                .arg("fixture-ready")
                .status()
                .await
                .unwrap()
                .success()
        );
        let mut cmd = Command::new(std::env::current_exe().unwrap());
        isolated(&mut cmd, root.path());
        cmd.env("PATH", format!("{}:/usr/bin:/bin", root.path().display()));
        let result = cmd
            .env("TIER_T_ISOLATED_TEST", "1")
            .args([
                "--exact",
                "socket_pair_live_pty_websocket_and_reattach",
                "--nocapture",
            ])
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
    let server = uplink_server("host_test".into(), true).unwrap();
    let connect = || connected_pair(server.clone());
    let mut peer = Peer::connect(connect(), preamble("terminal-only")).await;
    let snapshot = peer.request("/v1/snapshot", None, 200).await;
    let sessions = peer
        .request(
            "/v1/command",
            Some(json!({"command":"mobile:sessions"})),
            200,
        )
        .await;
    assert_eq!(sessions["result"], snapshot["workspace"]["sessions"]);
    let calls =
        std::path::PathBuf::from(std::env::var_os("TMUX_TMPDIR").unwrap()).join("tmux.calls");
    assert_eq!(
        std::fs::read_to_string(&calls).unwrap_or_default(),
        "listing\n",
        "{calls:?} {snapshot}"
    );
    let tmux = &snapshot["workspace"]["sessions"][0];
    assert_eq!(tmux["name"], "Mac SSH");
    assert_eq!(tmux["directory"], "/home/demo");
    let open = peer
        .request(
            "/v1/terminal/open",
            Some(json!({
                "sessionID":tmux["id"], "requestId":"tmux", "columns":80,"rows":24
            })),
            200,
        )
        .await;
    assert_eq!(open["transport"], "tmux");
    let data = peer
        .request(
            "/v1/terminal/poll",
            Some(json!({
                "connectionID":open["connectionId"], "cursor":0
            })),
            200,
        )
        .await;
    assert!(data["data"].as_str().unwrap().contains("attached"));
    peer.request(
        "/v1/terminal/close",
        Some(json!({"connectionID":open["connectionId"]})),
        200,
    )
    .await;
    timeout(Duration::from_secs(15), terminal(peer, connect))
        .await
        .unwrap();
}

#[tokio::test]
async fn cli_uds_only_no_tcp_and_real_pty() {
    // The nested SSH daemon path must fit Darwin's shorter sun_path too.
    let home = tempfile::tempdir_in("/tmp").unwrap();
    let socket = home.path().join("run/m.sock");
    let config = home.path().join(".config/elo-uplink");
    std::fs::create_dir_all(&config).unwrap();
    std::fs::write(config.join("config.json"), br#"{"host_id":"host_test"}"#).unwrap();
    let mut command = Command::new(env!("CARGO_BIN_EXE_elo-core"));
    isolated(&mut command, home.path());
    let mut child = command
        .args(["serve", "--uplink-uds"])
        .arg(&socket)
        .args([
            "--enable-mcp",
            "--enable-webhooks",
            "--display-name",
            "  My workstation  ",
        ])
        .stderr(Stdio::inherit())
        .spawn()
        .unwrap();
    let first = timeout(Duration::from_secs(5), async {
        loop {
            if let Ok(stream) = UnixStream::connect(&socket).await {
                break stream;
            }
            assert!(
                child.try_wait().unwrap().is_none(),
                "UDS gateway exited early"
            );
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    for port in [7420, 7421, 7422] {
        let _free = std::net::TcpListener::bind(("127.0.0.1", port))
            .expect("gateway must leave TCP ports free");
    }
    let mut peer = Peer::connect(first, preamble("terminal-only")).await;
    let mut writer = Peer::connect(
        UnixStream::connect(&socket).await.unwrap(),
        preamble("full-control"),
    )
    .await;
    discover_ssh_daemon(&mut peer, &mut writer, home.path()).await;
    timeout(
        Duration::from_secs(15),
        terminal(peer, || {
            let socket = std::os::unix::net::UnixStream::connect(&socket).unwrap();
            socket.set_nonblocking(true).unwrap();
            UnixStream::from_std(socket).unwrap()
        }),
    )
    .await
    .unwrap();
    child.kill().await.unwrap();
}

async fn discover_ssh_daemon(peer: &mut Peer, writer: &mut Peer, home: &Path) {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let runtime = home.join(".moshi/daemon/run/test");
    std::fs::create_dir_all(&runtime).unwrap();
    let token = runtime.join("moshi-v1-test.token");
    std::fs::write(&token, "private-test-token").unwrap();
    std::fs::set_permissions(&token, std::fs::Permissions::from_mode(0o600)).unwrap();
    let listener = tokio::net::UnixListener::bind(runtime.join("moshi-v1-test.sock")).unwrap();
    let daemon = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let (rx, mut tx) = socket.split();
        let mut lines = BufReader::new(rx).lines();
        let hello: serde_json::Value =
            serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(hello["token"], "private-test-token");
        assert_eq!(hello["role"], "control");
        tx.write_all(b"{\"type\":\"hello\",\"ok\":true,\"daemon\":{\"protocolVersion\":1}}\n")
            .await
            .unwrap();
        let request: serde_json::Value =
            serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(request["type"], "list");
        let reply = json!({"id":request["id"],"ok":true,"payload":[{"id":"a","name":"SSH daemon","oscCwd":"/work","options":{"value":"private-test-token"}}]});
        tx.write_all(format!("{reply}\n").as_bytes()).await.unwrap();
    });
    // A second daemon relocates only its socket, so sibling *.token discovery cannot work.
    let relocated = home.join("s-abcd.sock");
    let announced = tokio::net::UnixListener::bind(&relocated).unwrap();
    let details = json!({"pid":std::process::id(),"socketPath":relocated,"tokenPath":token});
    std::fs::write(
        runtime.join("moshi-v1-moved.ready"),
        format!("MOSHI_DAEMON_READY {details}\n"),
    )
    .unwrap();
    let logs = home.join(".claude/projects/app");
    std::fs::create_dir_all(&logs).unwrap();
    std::fs::write(
        logs.join("abc.jsonl"),
        format!(
            "{}\n{}\n",
            json!({"type":"user","cwd":home,"message":{"content":"Explain how this works"}}),
            json!({"type":"assistant","message":{"content":"An answer"}})
        ),
    )
    .unwrap();
    let moved = tokio::spawn(async move {
        for method in ["list", "write", "create"] {
            let (mut socket, _) = announced.accept().await.unwrap();
            let (rx, mut tx) = socket.split();
            let mut lines = BufReader::new(rx).lines();
            let hello: serde_json::Value =
                serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            assert_eq!(hello["token"], "private-test-token");
            tx.write_all(b"{\"type\":\"hello\",\"ok\":true,\"daemon\":{\"protocolVersion\":1}}\n")
                .await
                .unwrap();
            let request: serde_json::Value =
                serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            assert_eq!(request["type"], method);
            let payload = match method {
                "list" => {
                    json!([{"id":"b","name":"relocated","agentType":"claude","agentSessionId":"abc","status":"running"}])
                }
                "write" => {
                    assert_eq!(request["payload"]["id"], "b");
                    assert_eq!(request["payload"]["data"], "continue\r");
                    json!({"written":true})
                }
                _ => {
                    assert_eq!(request["payload"]["name"], "new");
                    assert_eq!(request["payload"]["env"]["ELO_LAUNCH_0"], "--");
                    assert_eq!(request["payload"]["env"]["ELO_LAUNCH_1"], "do it");
                    json!({"id":"created"})
                }
            };
            let reply = json!({"ok":true,"id":request["id"],"payload":payload});
            tx.write_all(format!("{reply}\n").as_bytes()).await.unwrap();
        }
    });
    let snapshot = peer.request("/v1/snapshot", None, 200).await;
    let host = &snapshot["workspace"]["hosts"][0];
    assert_eq!(snapshot["name"], "My workstation");
    assert_eq!(host["name"], "My workstation");
    assert_eq!(host["id"], "host_test");
    assert_eq!(host["uplinkHostID"], "host_test");
    assert_eq!(host["isLocal"], false);
    assert_eq!(host["online"], true);
    assert_ne!(host["address"], "localhost");
    assert!(!host["username"].as_str().unwrap().is_empty());
    assert_eq!(host["port"], 22);
    assert!(
        snapshot["workspace"]["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["name"] == "SSH daemon" && s["directory"] == "/work")
    );
    assert!(!snapshot.to_string().contains("private-test-token"));
    daemon.await.unwrap();
    let snap = writer.request("/v1/snapshot", None, 200).await;
    let rows = snap["workspace"]["sessions"].as_array().unwrap();
    assert!(!rows.iter().any(|r| r["id"] == "claude:abc"));
    let live = rows.iter().find(|r| r["name"] == "relocated").unwrap();
    assert_eq!(live["title"], "Explain how this works");
    assert_eq!(live["agentSessionID"], "abc");
    let chat = writer.request("/v1/command",Some(json!({"command":"mobile:session-chat","input":{"sessionId":live["id"]},"resultOnly":true})),200).await;
    assert_eq!(chat["result"]["available"], true);
    writer.request("/v1/command",Some(json!({"command":"mobile:session-chat-send","input":{"sessionId":live["id"],"text":"continue","identity":chat["result"]["identity"]},"requestId":"msg","resultOnly":true})),200).await;
    let start = writer.request("/v1/command",Some(json!({"command":"mobile:session-start","input":{"name":"new","agent":"claude","prompt":"do it"},"requestId":"new","resultOnly":true})),200).await;
    assert!(
        start["result"]["sessionId"]
            .as_str()
            .unwrap()
            .ends_with(":created")
    );
    moved.await.unwrap();
}
