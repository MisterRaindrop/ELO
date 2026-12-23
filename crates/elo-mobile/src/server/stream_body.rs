//! Construct streaming bodies using Axum's HTTP parser over an in-memory pipe.
//! The locked crate exposes Axum's body type but has no direct stream adapter.
use std::future::{Future, pending};
use std::io;
use std::pin::Pin;
use std::task::{Context, Poll};

use axum::Router;
use axum::body::Body;
use axum::routing::post;
use axum::serve::Listener;
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt, DuplexStream, ReadBuf};
use tokio::sync::oneshot;

struct Pipe {
    io: DuplexStream,
    _closed: oneshot::Sender<()>,
}

impl AsyncRead for Pipe {
    fn poll_read(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        data: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.io).poll_read(context, data)
    }
}

impl AsyncWrite for Pipe {
    fn poll_write(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        data: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.io).poll_write(context, data)
    }
    fn poll_flush(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.io).poll_flush(context)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.io).poll_shutdown(context)
    }
}

struct OneConnection(Option<Pipe>);

impl Listener for OneConnection {
    type Io = Pipe;
    type Addr = ();

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        match self.0.take() {
            Some(stream) => (stream, ()),
            None => pending().await,
        }
    }

    fn local_addr(&self) -> io::Result<()> {
        Ok(())
    }
}

pub(super) struct StreamWriter(DuplexStream);

impl StreamWriter {
    pub(super) async fn write(&mut self, data: &[u8]) -> io::Result<()> {
        if !data.is_empty() {
            self.0
                .write_all(format!("{:x}\r\n", data.len()).as_bytes())
                .await?;
            self.0.write_all(data).await?;
            self.0.write_all(b"\r\n").await?;
        }
        Ok(())
    }

    async fn finish(mut self) {
        let _ = self.0.write_all(b"0\r\n\r\n").await;
        let _ = self.0.shutdown().await;
    }
}

pub(super) async fn streaming_body<F, Fut>(produce: F) -> io::Result<Body>
where
    F: FnOnce(StreamWriter) -> Fut + Send + 'static,
    Fut: Future<Output = StreamWriter> + Send + 'static,
{
    let (mut writer, reader) = tokio::io::duplex(32 * 1024);
    let (send, receive) = oneshot::channel();
    // Each listener admits exactly one connection, with no listening socket.
    let send = std::sync::Arc::new(std::sync::Mutex::new(Some(send)));
    let router = Router::new().route(
        "/",
        post(move |body: Body| async move {
            if let Some(send) = send.lock().unwrap().take() {
                let _ = send.send(body);
            }
        }),
    );
    let (closed, stopped) = oneshot::channel();
    let pipe = Pipe {
        io: reader,
        _closed: closed,
    };
    tokio::spawn(async move {
        let _ = axum::serve(OneConnection(Some(pipe)), router)
            .with_graceful_shutdown(async {
                let _ = stopped.await;
            })
            .await;
    });
    writer
        .write_all(b"POST / HTTP/1.1\r\nHost: internal\r\nTransfer-Encoding: chunked\r\n\r\n")
        .await?;
    let body = receive
        .await
        .map_err(|_| io::Error::other("could not initialize streaming response"))?;
    tokio::spawn(async move {
        produce(StreamWriter(writer)).await.finish().await;
    });
    Ok(body)
}
