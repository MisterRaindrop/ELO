use super::*;
use std::{
    collections::VecDeque,
    net::{TcpListener, TcpStream},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, DuplexStream},
    runtime::Handle,
};
use tokio_tungstenite::tungstenite::{
    accept_hdr,
    handshake::server::{Request, Response},
};

enum Listener {
    Tcp(TcpListener),
    Duplex(VecDeque<DuplexStream>, Handle),
}

impl Listener {
    fn new() -> (Self, String, VecDeque<DuplexStream>) {
        match TcpListener::bind("127.0.0.1:0") {
            Ok(listener) => {
                let endpoint = format!("ws://{}/gemini", listener.local_addr().unwrap());
                (Self::Tcp(listener), endpoint, VecDeque::new())
            }
            Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
                eprintln!(
                    "TCP listen denied; running the WebSocket mock over a Tokio duplex stream"
                );
                let (client, server) = (0..2).map(|_| tokio::io::duplex(32_768)).unzip();
                (
                    Self::Duplex(server, Handle::current()),
                    "ws://127.0.0.1/gemini".into(),
                    client,
                )
            }
            Err(error) => panic!("cannot bind the Gemini Live mock: {error}"),
        }
    }

    fn accept(&mut self) -> TestStream {
        match self {
            Self::Tcp(listener) => {
                let (stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                stream
                    .set_write_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                TestStream::Tcp(stream)
            }
            Self::Duplex(streams, runtime) => {
                TestStream::Duplex(streams.pop_front().unwrap(), runtime.clone())
            }
        }
    }
}

enum TestStream {
    Tcp(TcpStream),
    Duplex(DuplexStream, Handle),
}

impl Read for TestStream {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        match self {
            Self::Tcp(stream) => stream.read(output),
            Self::Duplex(stream, runtime) => runtime.block_on(stream.read(output)),
        }
    }
}

impl Write for TestStream {
    fn write(&mut self, input: &[u8]) -> io::Result<usize> {
        match self {
            Self::Tcp(stream) => stream.write(input),
            Self::Duplex(stream, runtime) => runtime.block_on(stream.write(input)),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        match self {
            Self::Tcp(stream) => stream.flush(),
            Self::Duplex(stream, runtime) => runtime.block_on(stream.flush()),
        }
    }
}

fn start_client(config: GeminiLiveConfig, streams: VecDeque<DuplexStream>) -> GeminiLiveClient {
    if streams.is_empty() {
        GeminiLiveClient::start(config).unwrap()
    } else {
        let (url, declared) = config.validate().unwrap();
        GeminiLiveClient::spawn(config, declared, Transport::Duplex { url, streams }, None)
    }
}

fn accept(listener: &mut Listener) -> WebSocket<TestStream> {
    let stream = listener.accept();
    accept_hdr(stream, |request: &Request, response: Response| {
        assert_eq!(request.uri().query(), Some("key=mock-key"));
        Ok(response)
    })
    .unwrap()
}

fn send(socket: &mut WebSocket<TestStream>, value: Value) {
    socket
        .send(Message::Text(value.to_string().into()))
        .unwrap();
}

fn receive(socket: &mut WebSocket<TestStream>) -> Value {
    let frame = socket.read().unwrap();
    serde_json::from_str(frame.to_text().unwrap()).unwrap()
}

async fn event(client: &GeminiLiveClient) -> GeminiEvent {
    client
        .next_event(Duration::from_secs(5))
        .await
        .expect("expected Gemini Live event")
}

#[tokio::test]
async fn gemini_loopback_handshake_tools_go_away_resume_and_close() {
    let (mut listener, endpoint, streams) = Listener::new();
    let server = tokio::task::spawn_blocking(move || {
        let mut socket = accept(&mut listener);
        let setup = receive(&mut socket);
        assert_eq!(setup["setup"]["model"], "models/gemini-4-live");
        assert_eq!(
            setup["setup"]["tools"][0]["functionDeclarations"][0]["name"],
            "search_notes"
        );
        assert_eq!(setup["setup"]["sessionResumption"], json!({}));
        send(&mut socket, json!({"setupComplete": {}}));
        send(
            &mut socket,
            json!({"toolCall": {"functionCalls": [{"id": "cancelled", "name": "search_notes", "args": {}}]}}),
        );
        send(
            &mut socket,
            json!({"toolCallCancellation": {"ids": ["cancelled"]}}),
        );
        send(
            &mut socket,
            json!({"toolCall": {"functionCalls": [{"id": "lookup", "name": "search_notes", "args": {"tag": "demo"}}]}}),
        );
        let result = receive(&mut socket);
        assert_eq!(
            result["toolResponse"]["functionResponses"][0],
            json!({"id": "lookup", "name": "search_notes", "response": {"found": true}})
        );
        assert_eq!(receive(&mut socket)["realtimeInput"]["text"], "Hello");
        assert_eq!(
            receive(&mut socket)["realtimeInput"]["audio"]["data"],
            "AQIDBA=="
        );
        socket
            .send(Message::Binary(vec![1, 2, 3, 4].into()))
            .unwrap();
        send(
            &mut socket,
            json!({"sessionResumptionUpdate": {"resumable": true, "newHandle": "resume-marker"}}),
        );
        send(&mut socket, json!({"goAway": {"timeLeft": "0.5s"}}));
        assert!(matches!(socket.read().unwrap(), Message::Close(_)));
        let _ = socket.flush();
        drop(socket);
        let mut socket = accept(&mut listener);
        assert_eq!(
            receive(&mut socket)["setup"]["sessionResumption"]["handle"],
            "resume-marker"
        );
        send(&mut socket, json!({"setupComplete": {}}));
        send(
            &mut socket,
            json!({"serverContent": {"turnComplete": true, "outputTranscription": {"text": "Hello"}}}),
        );
        assert!(matches!(socket.read().unwrap(), Message::Close(_)));
        let _ = socket.flush();
    });
    let client = start_client(
        GeminiLiveConfig {
            endpoint,
            api_key: "mock-key".into(),
            function_declarations: vec![json!({"name": "search_notes"})],
            ..Default::default()
        },
        streams,
    );
    assert!(matches!(
        event(&client).await,
        GeminiEvent::SetupComplete {
            resumed: false,
            turn_epoch: 0
        }
    ));
    assert!(matches!(event(&client).await, GeminiEvent::ToolCall { .. }));
    assert!(
        matches!(event(&client).await, GeminiEvent::ToolCallCancellation { ref ids, .. } if ids == &["cancelled"])
    );
    assert!(
        client
            .send_tool_responses(
                0,
                vec![ToolResponse {
                    id: "cancelled".into(),
                    name: "search_notes".into(),
                    response: json!({})
                }]
            )
            .await
            .is_err()
    );
    assert!(
        matches!(event(&client).await, GeminiEvent::ToolCall { ref calls, .. } if calls[0].id == "lookup")
    );
    client
        .send_tool_responses(
            0,
            vec![ToolResponse {
                id: "lookup".into(),
                name: "search_notes".into(),
                response: json!({"found": true}),
            }],
        )
        .await
        .unwrap();
    client.send_text("Hello".into()).await.unwrap();
    client
        .send_audio(0, "audio/pcm;rate=16000".into(), "AQIDBA==".into())
        .await
        .unwrap();
    assert!(
        matches!(event(&client).await, GeminiEvent::Binary { ref data, .. } if data == "AQIDBA==")
    );
    assert!(matches!(event(&client).await, GeminiEvent::GoAway { .. }));
    assert!(matches!(
        event(&client).await,
        GeminiEvent::Reconnecting { attempt: 1, .. }
    ));
    assert!(matches!(
        event(&client).await,
        GeminiEvent::SetupComplete {
            resumed: true,
            turn_epoch: 1
        }
    ));
    assert!(
        matches!(event(&client).await, GeminiEvent::ServerContent { ref content, .. } if content["turnComplete"] == true)
    );
    assert!(
        client
            .send_audio(0, "audio/pcm;rate=16000".into(), "AQIDBA==".into())
            .await
            .is_err()
    );
    client.close().await;
    assert!(matches!(
        event(&client).await,
        GeminiEvent::Closed {
            reason: CloseReason::Client
        }
    ));
    assert_eq!(client.state(), GeminiState::Closed);
    server.await.unwrap();
}

#[tokio::test]
async fn gemini_go_away_without_resume_closes_with_a_sanitized_error() {
    let (mut listener, endpoint, streams) = Listener::new();
    let server = tokio::task::spawn_blocking(move || {
        let mut socket = accept(&mut listener);
        receive(&mut socket);
        send(&mut socket, json!({"setupComplete": {}}));
        send(&mut socket, json!({"goAway": {"timeLeft": "0s"}}));
        assert!(matches!(socket.read().unwrap(), Message::Close(_)));
        let _ = socket.flush();
    });
    let client = start_client(
        GeminiLiveConfig {
            endpoint,
            api_key: "mock-key".into(),
            ..Default::default()
        },
        streams,
    );
    assert!(matches!(
        event(&client).await,
        GeminiEvent::SetupComplete { .. }
    ));
    assert!(matches!(event(&client).await, GeminiEvent::GoAway { .. }));
    assert!(
        matches!(event(&client).await, GeminiEvent::Error { ref error } if error.message.contains("GoAway") && !error.message.contains("mock-key"))
    );
    assert!(matches!(
        event(&client).await,
        GeminiEvent::Closed {
            reason: CloseReason::Error
        }
    ));
    server.await.unwrap();
}
