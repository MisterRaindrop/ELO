#![cfg(unix)]

use moshi_daemon::daemon::stream_v2::{self, Frame, Kind};
use serde::Deserialize;
use serde_json::{Value, json};
use std::io::{self, BufRead, BufReader, Cursor, Read, Write};
use std::os::unix::net::UnixStream;
use std::process::{Child, Command, Stdio};
use std::time::Duration;

// TypeScript consumes this same fixture from this file.
const GOLDEN: &str = r#"
[
  {
    "kind": 1,
    "sid": "s猫",
    "seq": "18364758544493064720",
    "payload": "000aff",
    "wire": "00000012010004fedcba987654321073e78cab000aff"
  },
  {
    "kind": 2,
    "sid": "term",
    "seq": "8",
    "payload": "7b226576656e74223a2265786974222c2265786974436f6465223a307d",
    "wire": "0000002c02000400000000000000087465726d7b226576656e74223a2265786974222c2265786974436f6465223a307d"
  },
  {
    "kind": 3,
    "sid": "term",
    "seq": "9",
    "payload": "7b2267656e65726174696f6e223a342c226174746163686d656e744964223a226131222c22736e617073686f74536571223a397d",
    "wire": "0000004303000400000000000000097465726d7b2267656e65726174696f6e223a342c226174746163686d656e744964223a226131222c22736e617073686f74536571223a397d"
  },
  {
    "kind": 4,
    "sid": "term",
    "seq": "10",
    "payload": "1b5b4873637265656e",
    "wire": "00000018040004000000000000000a7465726d1b5b4873637265656e"
  },
  {
    "kind": 5,
    "sid": "term",
    "seq": "11",
    "payload": "5b226669727374222c227365636f6e64225d",
    "wire": "00000021050004000000000000000b7465726d5b226669727374222c227365636f6e64225d"
  },
  {
    "kind": 6,
    "sid": "",
    "seq": "0",
    "payload": "7b226279746573223a343039367d",
    "wire": "0000001906000000000000000000007b226279746573223a343039367d"
  }
]
"#;

#[derive(Deserialize)]
struct Golden {
    kind: u8,
    sid: String,
    seq: String,
    payload: String,
    wire: String,
}

fn hex(text: &str) -> Vec<u8> {
    text.as_bytes()
        .chunks_exact(2)
        .map(|digits| u8::from_str_radix(std::str::from_utf8(digits).unwrap(), 16).unwrap())
        .collect()
}

struct Fragments<R>(R, u32);

impl<R: Read> Read for Fragments<R> {
    fn read(&mut self, into: &mut [u8]) -> io::Result<usize> {
        let limit = if self.1 == 0 {
            1
        } else {
            self.1 = self.1.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            1 + (self.1 >> 24) as usize % 23
        };
        let len = into.len().min(limit);
        self.0.read(&mut into[..len])
    }
}

#[test]
fn shared_golden_frames_from_hello_and_fragmented_stream() {
    let golden: Vec<Golden> = serde_json::from_str(GOLDEN).unwrap();
    let hello = b"{\"type\":\"hello\",\"ok\":true,\"capabilities\":[\"stream.binary.v2\"]}\n";
    let mut bytes = hello.to_vec();
    for vector in &golden {
        bytes.extend(hex(&vector.wire));
    }
    for seed in [0, 13, 42, 71] {
        let mut stream = BufReader::new(Fragments(Cursor::new(&bytes), seed));
        let mut line = Vec::new();
        stream.read_until(b'\n', &mut line).unwrap();
        assert_eq!(line, hello);
        for vector in &golden {
            let frame = stream_v2::read(&mut stream).unwrap().unwrap();
            assert_eq!(frame.kind as u8, vector.kind);
            assert_eq!(frame.sid, vector.sid);
            assert_eq!(frame.seq, vector.seq.parse::<u64>().unwrap());
            assert_eq!(frame.payload, hex(&vector.payload));
            let mut encoded = Vec::new();
            stream_v2::encode(
                frame.kind,
                &frame.sid,
                frame.seq,
                &frame.payload,
                &mut encoded,
            )
            .unwrap();
            assert_eq!(encoded, hex(&vector.wire));
        }
        assert_eq!(stream_v2::read(&mut stream).unwrap(), None);
    }
}

#[test]
fn invalid_headers_fail_without_reading_a_payload() {
    for (bytes, message) in [
        ("0000000a", "header is truncated"),
        ("0000000b07", "Unknown"),
        ("ffffffff01", "exceeds"),
        ("0000000b010001", "ID length"),
        ("00000090030081", "ID length"),
        ("0010000c010000", "payload exceeds"),
        ("0000000c0100010000000000000000ff", "UTF-8"),
    ] {
        let error = stream_v2::read(&mut Cursor::new(hex(bytes))).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData, "{bytes}");
        assert!(error.to_string().contains(message), "{error}");
    }
    for kind in [
        Kind::Data,
        Kind::ControlJson,
        Kind::AttachBarrier,
        Kind::ViewportSnapshot,
        Kind::ScrollbackPage,
        Kind::CreditAck,
    ] {
        let payload = vec![0; kind.max_payload()];
        let mut encoded = Vec::new();
        stream_v2::encode(kind, &"x".repeat(128), u64::MAX, &payload, &mut encoded).unwrap();
        assert_eq!(
            stream_v2::read(&mut Cursor::new(encoded))
                .unwrap()
                .unwrap()
                .payload,
            payload
        );
        assert!(
            stream_v2::encode(
                kind,
                "",
                0,
                &vec![0; kind.max_payload() + 1],
                &mut Vec::new()
            )
            .is_err()
        );
    }
}

struct Running(Child);

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn read_json(reader: &mut impl BufRead) -> Value {
    let mut line = String::new();
    assert_ne!(reader.read_line(&mut line).unwrap(), 0);
    serde_json::from_str(&line).unwrap()
}

fn send(socket: &mut UnixStream, frame: Value) {
    writeln!(socket, "{frame}").unwrap();
}

fn request(control: &mut BufReader<UnixStream>, method: &str, payload: Value) -> Value {
    send(
        control.get_mut(),
        json!({ "id":"request", "type":method, "payload":payload }),
    );
    let reply = read_json(control);
    assert_eq!(reply["ok"], true, "{reply}");
    reply["payload"].clone()
}

#[test]
fn daemon_pair_switches_at_hello_and_orders_barrier_data_and_exit() {
    let temp = tempfile::Builder::new()
        .prefix("wp15-")
        .tempdir_in("/tmp")
        .unwrap();
    let home = temp.path().join("home");
    std::fs::create_dir(&home).unwrap();
    let mut daemon = Running(
        Command::new(env!("CARGO_BIN_EXE_moshi-daemon"))
            .args([
                "daemon",
                "--daemon-version",
                "wp15",
                "--shell",
                "/bin/bash",
                "--runtime-dir",
            ])
            .arg(temp.path().join("runtime"))
            .env("HOME", &home)
            .stdout(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let mut line = String::new();
    BufReader::new(daemon.0.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let ready: Value =
        serde_json::from_str(line.strip_prefix("MOSHI_DAEMON_READY ").unwrap()).unwrap();
    let token = std::fs::read_to_string(ready["tokenPath"].as_str().unwrap()).unwrap();
    let connect = || {
        let socket = UnixStream::connect(ready["socketPath"].as_str().unwrap()).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        BufReader::new(socket)
    };
    let hello = |role, generation, caps| {
        json!({
            "type":"hello", "version":1, "clientId":"wp15-tests", "token":token.trim(),
            "connectionGeneration":generation, "role":role, "capabilities":caps,
        })
    };
    let caps = [stream_v2::CAPABILITY];
    let mut control = connect();
    send(control.get_mut(), hello("control", "first", &caps));
    let reply = read_json(&mut control);
    assert_eq!(reply["ok"], true);
    assert!(
        reply["capabilities"]
            .as_array()
            .is_none_or(|caps| !caps.contains(&json!(stream_v2::CAPABILITY)))
    );

    let mut stale = connect();
    send(stale.get_mut(), hello("stream", "stale", &caps));
    assert_eq!(read_json(&mut stale)["ok"], false);

    let mut stream = connect();
    stream
        .get_mut()
        .set_write_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let credit = Frame {
        kind: Kind::CreditAck,
        sid: "terminal".into(),
        seq: 22,
        payload: vec![0, b'\n', 0xff],
    };
    let mut both = format!("{}\n", hello("stream", "first", &caps)).into_bytes();
    stream_v2::encode(
        credit.kind,
        &credit.sid,
        credit.seq,
        &credit.payload,
        &mut both,
    )
    .unwrap();
    stream.get_mut().write_all(&both).unwrap();
    assert_eq!(read_json(&mut stream)["capabilities"], json!(caps));
    // Keep the reader idle while sending more than the entire outbound queue can hold.
    let mut flood = Vec::new();
    let payload = vec![0xff; Kind::CreditAck.max_payload()];
    for seq in 23..119 {
        stream_v2::encode(Kind::CreditAck, &credit.sid, seq, &payload, &mut flood).unwrap();
    }
    stream.get_mut().write_all(&flood).unwrap();

    request(
        &mut control,
        "create",
        json!({"id":"terminal", "cols":80, "rows":24}),
    );
    let attached = request(
        &mut control,
        "attach",
        json!({"id":"terminal", "attachmentId":"first"}),
    );
    let mut seq = 0;
    loop {
        let frame = stream_v2::read(&mut stream).unwrap().unwrap();
        assert!(frame.seq > seq);
        seq = frame.seq;
        assert_ne!(frame.kind, Kind::CreditAck, "inbound credit was echoed");
        if frame.kind == Kind::AttachBarrier {
            let barrier: Value = serde_json::from_slice(&frame.payload).unwrap();
            assert_eq!(barrier["generation"], attached["generation"]);
            assert_eq!(barrier["attachmentId"], attached["attachmentId"]);
            assert_eq!(barrier["snapshotSeq"], attached["snapshotSeq"]);
            assert_eq!(json!(frame.seq), attached["snapshotSeq"]);
            break;
        }
    }

    request(
        &mut control,
        "write",
        json!({"id":"terminal", "data":"printf 'FINAL_%s\\n' 15; exit 7\r"}),
    );
    let mut output = String::new();
    loop {
        let frame = stream_v2::read(&mut stream).unwrap().unwrap();
        assert!(frame.seq > seq);
        seq = frame.seq;
        match frame.kind {
            Kind::Data => output.push_str(&String::from_utf8(frame.payload).unwrap()),
            Kind::ControlJson => {
                let event: Value = serde_json::from_slice(&frame.payload).unwrap();
                if event["event"] == "exit" {
                    assert_eq!(event["exitCode"], 7);
                    assert!(output.contains("FINAL_15"), "{output}");
                    break;
                }
            }
            _ => panic!("unexpected frame: {frame:?}"),
        }
    }

    // Invalid input on the stream closes both sides of its pair.
    stream.get_mut().write_all(&hex("0000000bff")).unwrap();
    let mut end = Vec::new();
    control.read_to_end(&mut end).unwrap();
}
