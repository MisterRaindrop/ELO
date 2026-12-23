#[path = "../tests/support/mod.rs"]
mod support;

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::time::Duration;

use elo_agents::daily_chat::{DailyChat, Language};
use elo_agents::model::{MessageRole, Prompt, TurnItem, TurnStatus};
use elo_agents::providers::{
    HttpProvider, MockResponse, ProviderConfig, ProviderEvent, ProviderKind, StreamDecoder,
};
use elo_agents::sse::SseParser;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot};

use support::{finished, wait_until};

#[test]
fn sse_handles_comments_multiline_bom_crlf_split_utf8_and_done() {
    let bytes =
        "\u{feff}: hello\r\nevent: message\r\ndata: 水\r\ndata:  café\r\n\r\ndata: [DONE]\n\n"
            .as_bytes();
    for stride in 1..=bytes.len() {
        let mut parser = SseParser::default();
        let mut output = Vec::new();
        for chunk in bytes.chunks(stride) {
            parser
                .push(chunk, |event| {
                    output.push((
                        event.event.as_deref().unwrap_or_default().to_owned(),
                        event.data.to_string(),
                        event.is_done(),
                    ));
                    Ok(())
                })
                .unwrap();
        }
        assert_eq!(
            output,
            [
                ("message".into(), "水\n café".into(), false),
                ("".into(), "[DONE]".into(), true)
            ]
        );
        assert!(!parser.has_partial_event());
    }
    let mut parser = SseParser::default();
    let source = b"event: demo\ndata: payload\n\n";
    parser
        .push(source, |event| {
            assert!(matches!(event.data, Cow::Borrowed("payload")));
            assert!(matches!(event.event, Some(Cow::Borrowed("demo"))));
            assert_eq!(event.data.as_ptr(), source[18..].as_ptr());
            Ok(())
        })
        .unwrap();
    parser
        .push(b"data: incomplete\n", |_| panic!("partial event"))
        .unwrap();
    assert!(parser.has_partial_event());
}

#[test]
fn provider_decoder_assembles_tool_and_reasoning_deltas() {
    let mut decoder = StreamDecoder::new(ProviderKind::Anthropic);
    let mut parser = SseParser::default();
    let mut events = Vec::new();
    let frames = [
        (
            "content_block_delta",
            json!({"index":0,"delta":{"type":"thinking_delta","thinking":"Think"}}),
        ),
        (
            "content_block_start",
            json!({"index":1,"content_block":{"type":"tool_use","id":"call","name":"lookup","input":{}}}),
        ),
        (
            "content_block_delta",
            json!({"index":1,"delta":{"type":"input_json_delta","partial_json":"{\"city\":"}}),
        ),
        (
            "content_block_delta",
            json!({"index":1,"delta":{"type":"input_json_delta","partial_json":"\"Paris\"}"}}),
        ),
        ("content_block_stop", json!({"index":1})),
        ("message_stop", json!({})),
    ];
    for (kind, data) in frames {
        parser
            .push(
                format!("event: {kind}\ndata: {data}\n\n").as_bytes(),
                |event| {
                    decoder.decode(event, |item| {
                        events.push(item);
                        Ok(())
                    })
                },
            )
            .unwrap();
    }
    assert!(decoder.done());
    assert_eq!(
        events,
        [
            ProviderEvent::Reasoning("Think".into()),
            ProviderEvent::ToolCall {
                id: "call".into(),
                name: "lookup".into(),
                arguments: json!({"city":"Paris"})
            },
        ]
    );
}

type Incoming = (reqwest::Request, oneshot::Sender<MockResponse>);

enum TestServer {
    Tcp(TcpListener),
    InMemory {
        incoming: mpsc::Sender<Incoming>,
        requests: mpsc::Receiver<Incoming>,
    },
}

impl TestServer {
    async fn bind() -> Self {
        match TcpListener::bind("127.0.0.1:0").await {
            Ok(listener) => Self::Tcp(listener),
            Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
                eprintln!(
                    "TCP loopback unavailable ({error}); exercising the HTTP requests and stream through in-memory transport"
                );
                let (incoming, requests) = mpsc::channel(8);
                Self::InMemory { incoming, requests }
            }
            Err(error) => panic!("Could not bind loopback HTTP mock: {error}"),
        }
    }

    fn provider(&self, kind: ProviderKind) -> HttpProvider {
        let base_url = match self {
            Self::Tcp(listener) => format!("http://{}/v1/", listener.local_addr().unwrap()),
            Self::InMemory { .. } => "http://127.0.0.1/v1/".to_owned(),
        };
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let provider = HttpProvider::with_client(
            client,
            ProviderConfig {
                provider: kind,
                base_url: Some(base_url),
                api_key: Some("mock-key".into()),
                model: "mock".into(),
                max_tokens: None,
            },
        )
        .unwrap();
        if let Self::InMemory { incoming, .. } = self {
            let incoming = incoming.clone();
            return provider.with_mock(std::sync::Arc::new(move |request| {
                let incoming = incoming.clone();
                Box::pin(async move {
                    let (reply, response) = oneshot::channel();
                    incoming.send((request, reply)).await.unwrap();
                    Ok(response.await.unwrap())
                })
            }));
        }
        provider
    }

    async fn request(&mut self) -> Request {
        match self {
            Self::Tcp(listener) => Request::read(listener).await,
            Self::InMemory { requests, .. } => {
                let (request, reply) =
                    tokio::time::timeout(Duration::from_secs(5), requests.recv())
                        .await
                        .unwrap()
                        .unwrap();
                let url = request.url();
                let query = url
                    .query()
                    .map(|query| format!("?{query}"))
                    .unwrap_or_default();
                let head = format!("{} {}{query} HTTP/1.1", request.method(), url.path());
                let headers = request
                    .headers()
                    .iter()
                    .map(|(key, value)| (key.to_string(), value.to_str().unwrap().to_owned()))
                    .collect();
                let body =
                    serde_json::from_slice(request.body().unwrap().as_bytes().unwrap()).unwrap();
                Request {
                    head,
                    headers,
                    body,
                    connection: Connection::InMemory {
                        reply: Some(reply),
                        chunks: None,
                    },
                }
            }
        }
    }
}

enum Connection {
    Tcp(BufReader<TcpStream>),
    InMemory {
        reply: Option<oneshot::Sender<MockResponse>>,
        chunks: Option<mpsc::Sender<Vec<u8>>>,
    },
}

struct Request {
    head: String,
    headers: BTreeMap<String, String>,
    body: Value,
    connection: Connection,
}

impl Request {
    async fn read(listener: &TcpListener) -> Self {
        let (stream, _) = tokio::time::timeout(Duration::from_secs(5), listener.accept())
            .await
            .unwrap()
            .unwrap();
        let mut stream = BufReader::new(stream);
        let mut head = String::new();
        stream.read_line(&mut head).await.unwrap();
        let mut headers = BTreeMap::new();
        loop {
            let mut line = String::new();
            assert_ne!(stream.read_line(&mut line).await.unwrap(), 0);
            if line == "\r\n" {
                break;
            }
            let (key, value) = line.split_once(':').unwrap();
            headers.insert(key.to_ascii_lowercase(), value.trim().to_owned());
        }
        let mut body = vec![0; headers["content-length"].parse().unwrap()];
        stream.read_exact(&mut body).await.unwrap();
        Self {
            head,
            headers,
            body: serde_json::from_slice(&body).unwrap(),
            connection: Connection::Tcp(stream),
        }
    }

    async fn sse_start(&mut self) {
        match &mut self.connection {
            Connection::Tcp(stream) => stream.get_mut().write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
            ).await.unwrap(),
            Connection::InMemory { reply, chunks } => {
                let (send, receive) = mpsc::channel(32);
                *chunks = Some(send);
                assert!(reply.take().unwrap().send(MockResponse {
                    status: reqwest::StatusCode::OK, mime: "text/event-stream; charset=utf-8", chunks: receive,
                }).is_ok());
            }
        }
    }

    async fn chunk(&mut self, data: &[u8]) {
        match &mut self.connection {
            Connection::Tcp(stream) => {
                let stream = stream.get_mut();
                // The provider may close the socket as soon as it sees its terminal event.
                let _ = stream
                    .write_all(format!("{:x}\r\n", data.len()).as_bytes())
                    .await;
                let _ = stream.write_all(data).await;
                let _ = stream.write_all(b"\r\n").await;
                let _ = stream.flush().await;
            }
            Connection::InMemory { chunks, .. } => {
                let _ = chunks.as_ref().unwrap().send(data.to_vec()).await;
            }
        }
    }

    async fn sse_finish(&mut self) {
        match &mut self.connection {
            Connection::Tcp(stream) => {
                let _ = stream.get_mut().write_all(b"0\r\n\r\n").await;
            }
            Connection::InMemory { chunks, .. } => {
                chunks.take();
            }
        }
    }

    async fn cancelled(&mut self) {
        tokio::time::timeout(Duration::from_secs(5), async {
            match &mut self.connection {
                Connection::Tcp(stream) => {
                    let mut buffer = [0];
                    let received = stream.read(&mut buffer).await;
                    assert!(
                        matches!(received, Ok(0))
                            || received.is_err_and(
                                |error| error.kind() == std::io::ErrorKind::ConnectionReset
                            )
                    );
                }
                Connection::InMemory { chunks, .. } => chunks.as_ref().unwrap().closed().await,
            }
        })
        .await
        .unwrap();
    }

    async fn unary(&mut self, data: Value) {
        let data = data.to_string();
        match &mut self.connection {
            Connection::Tcp(stream) => stream.get_mut().write_all(format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{data}", data.len()
            ).as_bytes()).await.unwrap(),
            Connection::InMemory { reply, .. } => {
                let (send, receive) = mpsc::channel(1);
                send.try_send(data.into_bytes()).unwrap();
                assert!(reply.take().unwrap().send(MockResponse {
                    status: reqwest::StatusCode::OK, mime: "application/json", chunks: receive,
                }).is_ok());
            }
        }
    }
}

async fn provider_turn(provider: ProviderKind, events: &str) {
    let mut server = TestServer::bind().await;
    let chat = DailyChat::default();
    let thread = chat
        .create_with_provider(
            provider.id().to_owned(),
            server.provider(provider),
            Language::English,
            false,
            None,
        )
        .unwrap();
    let frames = events.as_bytes().to_vec();
    let mock = tokio::spawn(async move {
        let mut req = server.request().await;
        assert_eq!(req.headers["accept"], "text/event-stream");
        match provider {
            ProviderKind::OpenaiChatCompletions => {
                assert!(req.head.starts_with("POST /v1/chat/completions "));
                assert_eq!(req.headers["authorization"], "Bearer mock-key");
                assert_eq!(req.body["messages"][1]["content"], "question");
            }
            ProviderKind::OpenaiResponses => {
                assert!(req.head.starts_with("POST /v1/responses "));
                assert_eq!(req.headers["authorization"], "Bearer mock-key");
                assert_eq!(req.body["input"][0]["content"][0]["text"], "question");
                assert_eq!(req.body["store"], false);
            }
            ProviderKind::Anthropic => {
                assert!(req.head.starts_with("POST /v1/messages "));
                assert_eq!(req.headers["x-api-key"], "mock-key");
                assert_eq!(req.headers["anthropic-version"], "2023-06-01");
                assert_eq!(req.body["messages"][0]["content"][0]["text"], "question");
            }
            ProviderKind::Gemini => {
                assert!(
                    req.head
                        .starts_with("POST /v1/models/mock:streamGenerateContent?alt=sse ")
                );
                assert_eq!(req.headers["x-goog-api-key"], "mock-key");
                assert_eq!(req.body["contents"][0]["parts"][0]["text"], "question");
            }
        }
        req.sse_start().await;
        for chunk in frames.chunks(17) {
            req.chunk(chunk).await;
        }
        req.sse_finish().await;
    });
    let turn = chat.send(&thread.id, Prompt::text("question")).unwrap();
    let turn = finished(chat.harness(), &turn.id).await;
    assert_eq!(turn.status, TurnStatus::Completed, "{:?}", turn.items);
    assert!(turn.items.iter().any(|item| matches!(item,
        TurnItem::Message { role: MessageRole::Assistant, text, .. } if text == "Hello 世界")));
    assert_eq!(
        chat.thread(&thread.id).unwrap().title.as_deref(),
        Some("question")
    );
    mock.await.unwrap();
}

#[tokio::test]
async fn openai_compatible_http_sse_turn() {
    provider_turn(
        ProviderKind::OpenaiChatCompletions,
        concat!(
            "data: {\"choices\":[{\"delta\":{\"content\":\"Hello \"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"世界\"}}]}\n\n",
            "data: [DONE]\n\n",
        ),
    )
    .await;
}

#[tokio::test]
async fn openai_responses_http_sse_turn() {
    provider_turn(
        ProviderKind::OpenaiResponses,
        concat!(
            "event: response.output_text.delta\ndata: {\"delta\":\"Hello \"}\n\n",
            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"世界\"}\n\n",
            "data: {\"type\":\"response.completed\"}\n\n",
        ),
    )
    .await;
}

#[tokio::test]
async fn anthropic_http_sse_turn() {
    provider_turn(ProviderKind::Anthropic, concat!(
        "event: ping\ndata: {\"type\":\"ping\"}\n\n",
        "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"Hello \"}}\n\n",
        "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"世界\"}}\n\n",
        "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
    )).await;
}

#[tokio::test]
async fn gemini_http_sse_turn() {
    provider_turn(ProviderKind::Gemini, concat!(
        "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"Hello \"}]}}]}\n\n",
        "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"世界\"}]},\"finishReason\":\"STOP\"}]}\n\n",
    )).await;
}

#[tokio::test]
async fn daily_chat_cancel_interrupts_stalled_sse_and_preserves_partial_reply() {
    let mut server = TestServer::bind().await;
    let chat = DailyChat::default();
    let thread = chat
        .create_with_provider(
            "openai".into(),
            server.provider(ProviderKind::OpenaiChatCompletions),
            Language::English,
            false,
            None,
        )
        .unwrap();
    let mock = tokio::spawn(async move {
        let mut req = server.request().await;
        req.sse_start().await;
        req.chunk(b"data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n")
            .await;
        req.cancelled().await;
    });
    let turn = chat.send(&thread.id, Prompt::text("question")).unwrap();
    wait_until(|| (chat.harness().turn(&turn.id).unwrap().items.len() == 2).then_some(())).await;
    chat.harness().cancel(&turn.id).unwrap();
    let output = finished(chat.harness(), &turn.id).await;
    assert_eq!(output.status, TurnStatus::Cancelled);
    assert!(matches!(&output.items[1], TurnItem::Message { text, .. } if text == "partial"));
    assert!(chat.thread(&thread.id).unwrap().title.is_none());
    mock.await.unwrap();
}

#[tokio::test]
async fn gemini_generates_localized_title_and_next_turn_includes_history() {
    let mut server = TestServer::bind().await;
    let chat = DailyChat::default();
    let thread = chat
        .create_with_provider(
            "gemini".into(),
            server.provider(ProviderKind::Gemini),
            Language::SimplifiedChinese,
            true,
            None,
        )
        .unwrap();
    let mock = tokio::spawn(async move {
        let mut first = server.request().await;
        assert_eq!(first.body["contents"][0]["parts"][0]["text"], "首问");
        first.sse_start().await;
        first.chunk("data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"首答\"}]},\"finishReason\":\"STOP\"}]}\n\n".as_bytes()).await;
        first.sse_finish().await;
        let mut title = server.request().await;
        assert!(
            title
                .head
                .starts_with("POST /v1/models/mock:generateContent ")
        );
        assert_eq!(title.headers["accept"], "application/json");
        assert!(
            title.body["systemInstruction"]["parts"][0]["text"]
                .as_str()
                .unwrap()
                .contains("简体中文")
        );
        assert!(
            title.body["contents"][0]["parts"][0]["text"]
                .as_str()
                .unwrap()
                .contains("首答")
        );
        title.unary(json!({"candidates":[{"content":{"parts":[{"text":"“问答标题”"}]},"finishReason":"STOP"}]})).await;
        let mut second = server.request().await;
        assert_eq!(second.body["contents"][0]["parts"][0]["text"], "首问");
        assert_eq!(second.body["contents"][1]["role"], "model");
        assert_eq!(second.body["contents"][1]["parts"][0]["text"], "首答");
        assert_eq!(second.body["contents"][2]["parts"][0]["text"], "再问");
        second.sse_start().await;
        second.chunk("data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"再答\"}]},\"finishReason\":\"STOP\"}]}\n\n".as_bytes()).await;
        second.sse_finish().await;
    });
    let first = chat.send(&thread.id, Prompt::text("首问")).unwrap();
    assert_eq!(
        finished(chat.harness(), &first.id).await.status,
        TurnStatus::Completed
    );
    assert_eq!(
        chat.thread(&thread.id).unwrap().title.as_deref(),
        Some("问答标题")
    );
    let next = chat.send(&thread.id, Prompt::text("再问")).unwrap();
    assert_eq!(
        finished(chat.harness(), &next.id).await.status,
        TurnStatus::Completed
    );
    mock.await.unwrap();
}

#[tokio::test]
async fn truncated_provider_stream_fails_and_preserves_received_text() {
    let mut server = TestServer::bind().await;
    let chat = DailyChat::default();
    let thread = chat
        .create_with_provider(
            "openai".into(),
            server.provider(ProviderKind::OpenaiResponses),
            Language::English,
            false,
            None,
        )
        .unwrap();
    let mock = tokio::spawn(async move {
        let mut req = server.request().await;
        req.sse_start().await;
        req.chunk(b"data: {\"type\":\"response.output_text.delta\",\"delta\":\"partial\"}\n\n")
            .await;
        req.chunk(b"data: {\"type\":\"response.compl").await;
        req.sse_finish().await;
    });
    let running = chat.send(&thread.id, Prompt::text("question")).unwrap();
    let turn = finished(chat.harness(), &running.id).await;
    assert_eq!(turn.status, TurnStatus::Failed);
    assert!(matches!(&turn.items[1], TurnItem::Message { text, .. } if text == "partial"));
    assert!(
        matches!(&turn.items[2], TurnItem::Error { error, .. } if error.code == elo_protocol::error::ErrorCode::ProtocolError)
    );
    mock.await.unwrap();
}
