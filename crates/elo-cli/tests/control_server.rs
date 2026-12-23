use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process::Command;
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

const MOSHI: &str = env!("CARGO_BIN_EXE_moshi");

fn fixture(listener: TcpListener, expected: &[(&str, &str, Value)]) {
    listener.set_nonblocking(true).unwrap();
    let deadline = Instant::now() + Duration::from_secs(20);
    for (index, (method, endpoint, body)) in expected.iter().enumerate() {
        let mut stream = loop {
            match listener.accept() {
                Ok((stream, _)) => break stream,
                Err(error)
                    if error.kind() == io::ErrorKind::WouldBlock && Instant::now() < deadline =>
                {
                    thread::sleep(Duration::from_millis(10));
                }
                Err(error) => panic!("No request for {method} {endpoint}: {error}"),
            }
        };
        verify_request(&mut stream, method, endpoint, body);
        let data = json!({"ok": true,"result": {"call": index}}).to_string();
        write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{data}", data.len()).unwrap();
    }
}

fn verify_request(stream: &mut TcpStream, method: &str, endpoint: &str, body: &Value) {
    stream.set_nonblocking(false).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    assert_eq!(line.trim_end(), format!("{method} {endpoint} HTTP/1.1"));
    let mut headers = std::collections::HashMap::new();
    loop {
        line.clear();
        assert_ne!(reader.read_line(&mut line).unwrap(), 0);
        if line == "\r\n" {
            break;
        }
        let (name, value) = line.split_once(':').unwrap();
        headers.insert(name.to_ascii_lowercase(), value.trim().to_owned());
    }
    assert_eq!(headers["authorization"], "Bearer fixture-token");
    assert_eq!(headers["accept"], "application/json");
    if body.is_null() {
        assert!(!headers.contains_key("content-type"));
    } else {
        assert_eq!(headers["content-type"], "application/json; charset=utf-8");
        let mut data = vec![0; headers["content-length"].parse().unwrap()];
        reader.read_exact(&mut data).unwrap();
        assert_eq!(&serde_json::from_slice::<Value>(&data).unwrap(), body);
    }
}

#[test]
fn binary_control_commands_round_trip_to_a_loopback_server() {
    let listener = match TcpListener::bind(("127.0.0.1", 0)) {
        Ok(listener) => listener,
        // Sandboxed workers may disallow opening any listening socket. The unit suite
        // exercises the same reqwest requests and response decoder with a mock transport.
        Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
            eprintln!("Skipping TCP fixture because loopback bind is denied: {error}");
            return;
        }
        Err(error) => panic!("Failed to bind TCP fixture: {error}"),
    };
    let local = listener.local_addr().unwrap();
    let expected = vec![
        ("GET", "/v1/status", Value::Null),
        (
            "POST",
            "/v1/worker/spawn",
            json!({"prompt":"do work", "readOnly": true, "worktree":true}),
        ),
        (
            "POST",
            "/v1/worker/wait",
            json!({"workerId":"worker-1", "timeoutMs":1250}),
        ),
        (
            "POST",
            "/v1/ask",
            json!({"title":"Title", "question":"Question", "allowCustom":false, "options":["One","Two"]}),
        ),
        ("POST", "/v1/verify", json!({"commands":["echo done"]})),
        (
            "POST",
            "/v1/finding/add",
            json!({"title":"Finding", "severity":"low", "evidence":"Proof", "reproduced":false}),
        ),
        (
            "POST",
            "/v1/browser",
            json!({"action":"open", "url":"https://example.invalid/"}),
        ),
        ("POST", "/v1/browser", json!({"action":"inspect"})),
        ("POST", "/v1/browser", json!({"action":"screenshot"})),
    ];
    let server = thread::spawn(move || fixture(listener, &expected));
    for (index, argv) in [
        &["status"][..],
        &[
            "worker",
            "spawn",
            "--prompt",
            "do work",
            "--read-only",
            "--worktree",
        ],
        &["worker", "wait", "worker-1", "--timeout=1.25"],
        &[
            "ask",
            "--title=Title",
            "--question=Question",
            "--option=One",
            "--option=Two",
            "--no-custom",
        ],
        &["verify", "--command=echo done"],
        &[
            "finding",
            "add",
            "--title=Finding",
            "--severity=low",
            "--evidence=Proof",
        ],
        &["browser", "open", "https://example.invalid/"],
        &["browser", "inspect"],
        &["browser", "screenshot"],
    ]
    .into_iter()
    .enumerate()
    {
        let output = Command::new(MOSHI)
            .arg("--json")
            .args(argv)
            .env("MOSHI_API_URL", format!(" http://{local}/// "))
            .env("MOSHI_RUN_TOKEN", " fixture-token ")
            .env("MOSHI_RUN_ID", "fixture-run")
            .env("NO_PROXY", "*")
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(0), "{argv:?}: {output:?}");
        assert!(output.stderr.is_empty(), "{argv:?}: {output:?}");
        assert_eq!(
            serde_json::from_slice::<Value>(&output.stdout).unwrap(),
            json!({"ok":true,"result":{"call":index}})
        );
    }
    server.join().unwrap();
}

#[test]
fn binary_reports_missing_control_credentials_and_invalid_requests() {
    for (argv, expected) in [
        (&["status", "--json"][..], "MOSHI_API_URL"),
        (
            &["finding", "add", "--line=0", "--json"][..],
            "Missing required option",
        ),
    ] {
        let output = Command::new(MOSHI)
            .args(argv)
            .env_remove("MOSHI_API_URL")
            .env_remove("MOSHI_RUN_TOKEN")
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(1), "{output:?}");
        assert!(output.stderr.is_empty(), "{output:?}");
        let json = serde_json::from_slice::<Value>(&output.stdout).unwrap();
        assert_eq!(json["ok"], false);
        assert!(json["error"].as_str().unwrap().contains(expected), "{json}");
    }
}
