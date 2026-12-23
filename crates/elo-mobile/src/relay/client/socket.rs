use std::future::poll_fn;
use std::io::{self, Read, Write};
use std::pin::Pin;
use std::task::{Context, Poll, Waker};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::{
    self, Error, Message, WebSocket,
    client::IntoClientRequest,
    protocol::{Role, WebSocketConfig},
};
use tokio_tungstenite::{Connector, MaybeTlsStream};
use url::Url;

use super::RelayError;

trait TransportIo: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> TransportIo for T {}

/// Retain any plain WebSocket bytes arriving with HTTP 101. TLS connections
/// are framed by rustls, whose plaintext reads preserve the first TLS chunk.
struct UpgradeIo {
    tcp: Box<dyn TransportIo>,
    plain: Option<PlainUpgrade>,
}

#[derive(Default)]
struct PlainUpgrade {
    buffered: Vec<u8>,
    sent: usize,
    header_end: Option<usize>,
    complete: bool,
}

impl AsyncRead for UpgradeIo {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        output: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let Self { tcp, plain } = &mut *self;
        let Some(state) = plain else {
            return Pin::new(tcp).poll_read(cx, output);
        };
        if state.complete && state.sent == state.buffered.len() {
            return Pin::new(tcp).poll_read(cx, output);
        }
        while state.header_end.is_none() {
            let mut bytes = [0; 4096];
            let mut input = ReadBuf::new(&mut bytes);
            std::task::ready!(Pin::new(&mut *tcp).poll_read(cx, &mut input))?;
            if input.filled().is_empty() {
                state.header_end = Some(state.buffered.len());
                break;
            }
            state.buffered.extend_from_slice(input.filled());
            state.header_end = state
                .buffered
                .windows(4)
                .position(|bytes| bytes == b"\r\n\r\n")
                .map(|index| index + 4);
            if state.buffered.len() > 64 * 1024 {
                return Poll::Ready(Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "oversized WebSocket upgrade",
                )));
            }
        }
        let end = if state.complete {
            state.buffered.len()
        } else {
            state.header_end.unwrap()
        };
        let count = (end - state.sent).min(output.remaining());
        output.put_slice(&state.buffered[state.sent..state.sent + count]);
        state.sent += count;
        Poll::Ready(Ok(()))
    }
}

impl AsyncWrite for UpgradeIo {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bytes: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.tcp).poll_write(cx, bytes)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.tcp).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.tcp).poll_shutdown(cx)
    }
}

struct PollIo {
    stream: MaybeTlsStream<UpgradeIo>,
    waker: Option<Waker>,
}

fn into_io<T>(poll: Poll<io::Result<T>>) -> io::Result<T> {
    match poll {
        Poll::Ready(result) => result,
        Poll::Pending => Err(io::ErrorKind::WouldBlock.into()),
    }
}

impl Read for PollIo {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        let mut context =
            Context::from_waker(self.waker.as_ref().expect("socket polled with a waker"));
        let mut output = ReadBuf::new(bytes);
        into_io(Pin::new(&mut self.stream).poll_read(&mut context, &mut output))?;
        Ok(output.filled().len())
    }
}

impl Write for PollIo {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let mut context =
            Context::from_waker(self.waker.as_ref().expect("socket polled with a waker"));
        into_io(Pin::new(&mut self.stream).poll_write(&mut context, bytes))
    }
    fn flush(&mut self) -> io::Result<()> {
        let mut context =
            Context::from_waker(self.waker.as_ref().expect("socket polled with a waker"));
        into_io(Pin::new(&mut self.stream).poll_flush(&mut context))
    }
}

pub(crate) struct Socket(WebSocket<PollIo>);

impl Socket {
    pub(crate) async fn connect(
        url: &Url,
        headers: &[(&str, &str)],
        connector: Option<Connector>,
    ) -> Result<Self, RelayError> {
        let host = url.host_str().ok_or(RelayError::Invalid)?;
        let host = host.trim_start_matches('[').trim_end_matches(']');
        let port = url.port_or_known_default().ok_or(RelayError::Invalid)?;
        let tcp = TcpStream::connect((host, port)).await?;
        tcp.set_nodelay(true)?;
        Self::upgrade(url, headers, connector, Box::new(tcp)).await
    }

    async fn upgrade(
        url: &Url,
        headers: &[(&str, &str)],
        connector: Option<Connector>,
        tcp: Box<dyn TransportIo>,
    ) -> Result<Self, RelayError> {
        let mut request = url
            .as_str()
            .into_client_request()
            .map_err(|_| RelayError::Invalid)?;
        for (name, value) in headers {
            let name = tungstenite::http::HeaderName::from_bytes(name.as_bytes())
                .map_err(|_| RelayError::Invalid)?;
            let mut value =
                tungstenite::http::HeaderValue::from_str(value).map_err(|_| RelayError::Invalid)?;
            value.set_sensitive(true);
            request.headers_mut().insert(name, value);
        }
        let io = UpgradeIo {
            tcp,
            plain: (url.scheme() == "ws").then(PlainUpgrade::default),
        };
        let payload_limit = if url.path() == "/v1/terminal/stream" {
            crate::terminal_stream::MAX_PAYLOAD + crate::terminal_stream::HEADER_BYTES
        } else {
            crate::relay::noise::MAX_MESSAGE
        };
        let config = WebSocketConfig::default()
            .read_buffer_size(32 * 1024)
            .write_buffer_size(0)
            .max_write_buffer_size(512 * 1024)
            .max_message_size(Some(payload_limit))
            .max_frame_size(Some(payload_limit));
        let (connection, _) =
            tokio_tungstenite::client_async_tls_with_config(request, io, Some(config), connector)
                .await
                .map_err(RelayError::from_ws)?;
        let mut stream = connection.into_inner();
        if let MaybeTlsStream::Plain(io) = &mut stream
            && let Some(plain) = &mut io.plain
        {
            plain.complete = true;
        }
        let io = PollIo {
            stream,
            waker: None,
        };
        Ok(Self(WebSocket::from_raw_socket(
            io,
            Role::Client,
            Some(config),
        )))
    }

    #[cfg(test)]
    pub(crate) async fn upgrade_test(io: tokio::io::DuplexStream) -> Result<Self, RelayError> {
        let url = Url::parse("ws://relay.example.test/ws").unwrap();
        Self::upgrade(&url, &[], None, Box::new(io)).await
    }

    pub(crate) async fn recv(&mut self) -> Result<Message, RelayError> {
        self.poll(|socket| socket.read()).await
    }

    pub(crate) async fn send(&mut self, message: Message) -> Result<(), RelayError> {
        let mut message = Some(message);
        tokio::time::timeout(
            Duration::from_secs(10),
            self.poll(move |socket| {
                if let Some(message) = message.take() {
                    socket.write(message)?;
                }
                socket.flush()
            }),
        )
        .await
        .map_err(|_| RelayError::Timeout)?
    }

    async fn poll<T>(
        &mut self,
        mut operation: impl FnMut(&mut WebSocket<PollIo>) -> tungstenite::Result<T>,
    ) -> Result<T, RelayError> {
        poll_fn(|cx| {
            self.0.get_mut().waker = Some(cx.waker().clone());
            match operation(&mut self.0) {
                Err(Error::Io(error)) if error.kind() == io::ErrorKind::WouldBlock => Poll::Pending,
                result => Poll::Ready(result.map_err(RelayError::from_ws)),
            }
        })
        .await
    }
}
