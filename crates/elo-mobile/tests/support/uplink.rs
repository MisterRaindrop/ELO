//! A phone-side StreamMux peer shared by the mobile and CLI integration tests.
use elo_mobile::{MobileServer, relay::UdsMuxSession};
use std::time::Duration;

use elo_mobile::relay::mux::{MuxEvent, MuxFrame, Role, StreamMux};
use elo_mobile::relay::uds_preamble::{UdsPreamble, encode_mux_record};
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;
use tokio::time::timeout;

pub fn preamble(scope: &str) -> UdsPreamble {
    UdsPreamble {
        flags: 0,
        space_id: "space".into(),
        host_id: "host_test".into(),
        client_pub: [0xab; 32],
        grant_id: "grant_1".into(),
        mobile_scope: scope.into(),
    }
}

pub struct Peer {
    socket: UnixStream,
    mux: StreamMux,
}

impl Peer {
    pub async fn connect(mut socket: UnixStream, principal: UdsPreamble) -> Self {
        for bytes in principal.encode().unwrap().chunks(3) {
            socket.write_all(bytes).await.unwrap();
        }
        Self {
            socket,
            mux: StreamMux::new(Role::Initiator),
        }
    }

    async fn flush(&mut self) {
        while let Some(frame) = self.mux.next_frame() {
            self.socket
                .write_all(&encode_mux_record(&frame).unwrap())
                .await
                .unwrap();
        }
    }

    async fn receive(&mut self) -> Option<MuxEvent> {
        self.flush().await;
        let len = self.socket.read_u16().await.unwrap();
        let mut frame = vec![0; len.into()];
        self.socket.read_exact(&mut frame).await.unwrap();
        self.mux.receive(MuxFrame::decode(&frame).unwrap()).unwrap()
    }

    async fn start(&mut self, request: &[u8]) -> u32 {
        let id = self.mux.open().unwrap();
        assert_eq!(self.mux.write(id, request).unwrap(), request.len());
        id
    }

    pub async fn read(&mut self, id: u32) -> Option<Vec<u8>> {
        loop {
            match self.receive().await {
                Some(MuxEvent::Readable(i)) if i == id => {
                    let bytes = self.mux.take(id, usize::MAX).unwrap();
                    self.mux.acknowledge(id, bytes.len()).unwrap();
                    return Some(bytes);
                }
                Some(MuxEvent::Finished(i)) if i == id => {
                    self.mux.finish(id).unwrap();
                    self.flush().await;
                    return None;
                }
                Some(MuxEvent::Reset(i, _)) if i == id => panic!("unexpected reset"),
                _ => {}
            }
        }
    }

    pub async fn request(&mut self, path: &str, body: Option<Value>, status: u16) -> Value {
        let method = if body.is_some() { "POST" } else { "GET" };
        let body = body.map(|value| value.to_string()).unwrap_or_default();
        let bytes = self
            .http(method, path, "application/json", body.as_bytes(), status)
            .await;
        if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap()
        }
    }

    pub async fn http(
        &mut self,
        method: &str,
        path: &str,
        content_type: &str,
        body: &[u8],
        status: u16,
    ) -> Vec<u8> {
        timeout(Duration::from_secs(8), async {
            let mut request = format!("{method} {path} HTTP/1.1\r\nHost: local\r\nConnection: close\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\n\r\n", body.len()).into_bytes();
            request.extend_from_slice(body);
            let id = self.start(&request).await;
            let mut response = Vec::new();
            while let Some(bytes) = self.read(id).await {
                response.extend(bytes);
            }
            assert!(response.starts_with(format!("HTTP/1.1 {status} ").as_bytes()), "{path}: {}",String::from_utf8_lossy(&response));
            let end = response.windows(4).position(|v| v==b"\r\n\r\n").unwrap();
            response.split_off(end+4)
        }).await.expect("mux HTTP response")
    }

    #[allow(dead_code)]
    pub async fn websocket(&mut self, connection: &str, cursor: u64) -> (u32, Vec<u8>) {
        self.websocket_path(&format!(
            "/v1/terminal/stream?connectionID={connection}&cursor={cursor}&resync=1"
        ))
        .await
    }

    #[allow(dead_code)]
    pub async fn websocket_path(&mut self, path: &str) -> (u32, Vec<u8>) {
        let request = format!(
            "GET {path} HTTP/1.1\r\nHost: local\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
        );
        let id = self.start(request.as_bytes()).await;
        let mut bytes = Vec::new();
        loop {
            bytes.extend(self.read(id).await.unwrap());
            if let Some(pos) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                assert!(
                    bytes.starts_with(b"HTTP/1.1 101 "),
                    "{}",
                    String::from_utf8_lossy(&bytes)
                );
                return (id, bytes.split_off(pos + 4));
            }
        }
    }
}

pub fn connected_pair(server: MobileServer) -> UnixStream {
    let (client, peer) = UnixStream::pair().unwrap();
    tokio::spawn(async move {
        if let Ok(session) = UdsMuxSession::accept(peer).await {
            let _ = session.serve(server).await;
        }
    });
    client
}
