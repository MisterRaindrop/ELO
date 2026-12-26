use std::collections::HashMap;
use std::io;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};

use axum::serve::Listener;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::sync::{Notify, mpsc};
use tokio_tungstenite::tungstenite::Message;

use super::{RelayError, socket::Socket};
use crate::relay::mux::{MAX_STREAMS, MuxEvent, Role, StreamMux};
use crate::relay::noise::NoiseTransport;

#[derive(Default)]
struct StreamWake {
    read: Option<Waker>,
    write: Option<Waker>,
    remote_fin: bool,
    reset: bool,
}

struct State {
    mux: StreamMux,
    streams: HashMap<u32, StreamWake>,
    closed: bool,
}

struct Shared {
    state: Mutex<State>,
    work: Notify,
}

pub struct MuxIo {
    id: u32,
    shared: Arc<Shared>,
    shutdown: bool,
}

impl MuxIo {
    fn new(id: u32, shared: Arc<Shared>) -> Self {
        Self {
            id,
            shared,
            shutdown: false,
        }
    }
}

fn broken() -> io::Error {
    io::ErrorKind::ConnectionReset.into()
}
fn wake(waker: &mut Option<Waker>) {
    if let Some(waker) = waker.take() {
        waker.wake();
    }
}

impl AsyncRead for MuxIo {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let mut state = self.shared.state.lock().unwrap();
        if buffer.remaining() == 0 {
            return Poll::Ready(Ok(()));
        }
        let remote_fin = match state.streams.get(&self.id) {
            Some(signal) if !signal.reset => signal.remote_fin,
            _ => return Poll::Ready(Err(broken())),
        };
        if let Ok(count) = state.mux.read_into(self.id, buffer.initialize_unfilled())
            && count > 0
        {
            state
                .mux
                .acknowledge(self.id, count)
                .map_err(|_| broken())?;
            buffer.advance(count);
            self.shared.work.notify_one();
            return Poll::Ready(Ok(()));
        }
        if remote_fin {
            return Poll::Ready(Ok(()));
        }
        state.streams.get_mut(&self.id).unwrap().read = Some(cx.waker().clone());
        Poll::Pending
    }
}

impl AsyncWrite for MuxIo {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bytes: &[u8],
    ) -> Poll<io::Result<usize>> {
        if bytes.is_empty() {
            return Poll::Ready(Ok(0));
        }
        let mut state = self.shared.state.lock().unwrap();
        if state.closed {
            return Poll::Ready(Err(broken()));
        }
        match state.mux.write(self.id, bytes).map_err(|_| broken())? {
            0 => {
                state.streams.get_mut(&self.id).ok_or_else(broken)?.write =
                    Some(cx.waker().clone());
                Poll::Pending
            }
            count => {
                self.shared.work.notify_one();
                Poll::Ready(Ok(count))
            }
        }
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let mut state = self.shared.state.lock().unwrap();
        if state.closed {
            return Poll::Ready(Err(broken()));
        }
        match state.mux.pending_bytes(self.id) {
            Some(count) if count > 0 => {
                state.streams.get_mut(&self.id).ok_or_else(broken)?.write =
                    Some(cx.waker().clone());
                Poll::Pending
            }
            _ => Poll::Ready(Ok(())),
        }
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        if self.shutdown {
            return Poll::Ready(Ok(()));
        }
        self.shared
            .state
            .lock()
            .unwrap()
            .mux
            .finish(self.id)
            .map_err(|_| broken())?;
        self.shutdown = true;
        self.shared.work.notify_one();
        Poll::Ready(Ok(()))
    }
}

impl Drop for MuxIo {
    fn drop(&mut self) {
        let mut state = self.shared.state.lock().unwrap();
        state.streams.remove(&self.id);
        if !self.shutdown
            && state.mux.pending_bytes(self.id).is_some()
            && state.mux.reset(self.id, 1).is_err()
        {
            state.closed = true;
        }
        self.shared.work.notify_one();
    }
}

pub struct RelaySession {
    shared: Arc<Shared>,
    incoming: Option<mpsc::Receiver<MuxIo>>,
    driver: tokio::task::JoinHandle<Result<(), RelayError>>,
}

impl RelaySession {
    pub(crate) fn start(socket: Socket, noise: NoiseTransport, role: Role) -> Self {
        let (bridge, MuxListener(receive)) = MuxBridge::negotiated(role, noise.wide_mux());
        let shared = bridge.shared.clone();
        let driver = tokio::spawn(async move { drive(socket, noise, bridge).await });
        Self {
            shared,
            incoming: Some(receive),
            driver,
        }
    }

    pub fn open(&self) -> Result<MuxIo, RelayError> {
        let mut state = self.shared.state.lock().unwrap();
        if state.closed {
            return Err(RelayError::Closed);
        }
        let id = state.mux.open()?;
        state.streams.insert(id, StreamWake::default());
        self.shared.work.notify_one();
        Ok(MuxIo::new(id, self.shared.clone()))
    }

    pub(crate) fn take_listener(&mut self) -> Option<MuxListener> {
        self.incoming.take().map(MuxListener)
    }

    pub(crate) async fn wait(&mut self) -> Result<(), RelayError> {
        (&mut self.driver).await.map_err(|_| RelayError::Closed)?
    }
}

impl Drop for RelaySession {
    fn drop(&mut self) {
        self.driver.abort();
        drop(CloseState(self.shared.clone()));
    }
}

struct CloseState(Arc<Shared>);
impl Drop for CloseState {
    fn drop(&mut self) {
        let mut state = self.0.state.lock().unwrap();
        state.closed = true;
        for stream in state.streams.values_mut() {
            stream.reset = true;
            wake(&mut stream.read);
            wake(&mut stream.write);
        }
    }
}

pub(crate) struct MuxListener(mpsc::Receiver<MuxIo>);

impl Listener for MuxListener {
    type Io = MuxIo;
    type Addr = ();

    async fn accept(&mut self) -> (MuxIo, ()) {
        match self.0.recv().await {
            Some(io) => (io, ()),
            None => std::future::pending().await,
        }
    }

    fn local_addr(&self) -> io::Result<()> {
        Ok(())
    }
}

/// Transport-independent half of the bridge. All mux transitions happen under
/// the same lock as MuxIo reads/writes. No transport I/O holds that lock.
pub(in crate::relay) struct MuxBridge {
    shared: Arc<Shared>,
    incoming: mpsc::Sender<MuxIo>,
}

impl MuxBridge {
    pub(in crate::relay) fn new(role: Role) -> (Self, MuxListener) {
        Self::negotiated(role, false)
    }
    fn negotiated(role: Role, wide: bool) -> (Self, MuxListener) {
        let shared = Arc::new(Shared {
            state: Mutex::new(State {
                mux: StreamMux::negotiated(role, wide),
                streams: HashMap::new(),
                closed: false,
            }),
            work: Notify::new(),
        });
        let (send, receive) = mpsc::channel(MAX_STREAMS);
        (
            Self {
                shared,
                incoming: send,
            },
            MuxListener(receive),
        )
    }

    pub(in crate::relay) async fn notified(&self) {
        self.shared.work.notified().await;
    }

    pub(in crate::relay) fn encode_next(
        &self,
        wire: &mut Vec<u8>,
        prefix: usize,
    ) -> Result<bool, RelayError> {
        let mut state = self.shared.state.lock().unwrap();
        if state.closed {
            return Err(RelayError::Closed);
        }
        let Some(id) = state.mux.encode_next(wire, prefix) else {
            return Ok(false);
        };
        if let Some(signal) = state.streams.get_mut(&id) {
            wake(&mut signal.write);
        }
        Ok(true)
    }

    pub(in crate::relay) fn receive(&self, wire: &[u8]) -> Result<(), RelayError> {
        let opened = {
            let mut state = self.shared.state.lock().unwrap();
            match state.mux.receive_wire(wire)? {
                Some(MuxEvent::Opened(id)) => {
                    state.streams.insert(id, StreamWake::default());
                    Some(id)
                }
                Some(MuxEvent::Readable(id)) => {
                    if let Some(signal) = state.streams.get_mut(&id) {
                        wake(&mut signal.read);
                    }
                    None
                }
                Some(MuxEvent::Finished(id)) => {
                    if let Some(signal) = state.streams.get_mut(&id) {
                        signal.remote_fin = true;
                        wake(&mut signal.read);
                    }
                    None
                }
                Some(MuxEvent::Reset(id, _)) => {
                    if let Some(signal) = state.streams.get_mut(&id) {
                        signal.reset = true;
                        wake(&mut signal.read);
                        wake(&mut signal.write);
                    }
                    None
                }
                _ => None,
            }
        };
        if let Some(id) = opened
            && self
                .incoming
                .try_send(MuxIo::new(id, self.shared.clone()))
                .is_err()
        {
            return Err(RelayError::Closed);
        }
        // OPEN, PING and WINDOW may all unblock the separate UDS writer.
        self.shared.work.notify_one();
        Ok(())
    }
}

impl Drop for MuxBridge {
    fn drop(&mut self) {
        drop(CloseState(self.shared.clone()));
    }
}

async fn drive(
    mut socket: Socket,
    mut noise: NoiseTransport,
    bridge: MuxBridge,
) -> Result<(), RelayError> {
    let mut heartbeat = tokio::time::interval(std::time::Duration::from_secs(15));
    let mut last_receive = tokio::time::Instant::now();
    let mut plain = Vec::new();
    loop {
        let mut burst = 0;
        while burst < 4 && bridge.encode_next(&mut plain, 0)? {
            let packet = noise.seal(&plain)?;
            socket.send(Message::Binary(packet.into())).await?;
            burst += 1;
        }
        tokio::select! {
            _ = bridge.notified() => {},
            _ = tokio::task::yield_now(), if burst == 4 => {},
            _ = heartbeat.tick() => {
                if last_receive.elapsed() >= std::time::Duration::from_secs(40) { return Err(RelayError::Timeout); }
                bridge.shared.state.lock().unwrap().mux.ping(0)?;
            }
            received = socket.recv() => {
                last_receive = tokio::time::Instant::now();
                match received? {
                    Message::Ping(payload) => socket.send(Message::Pong(payload)).await?,
                    Message::Pong(_) => {},
                    Message::Binary(bytes) => {
                        noise.open_into(&bytes, &mut plain)?;
                        bridge.receive(&plain)?;
                    }
                    Message::Close(_) => return Ok(()),
                    _ => return Err(RelayError::Invalid),
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::relay::mux::MuxFrame;
    use crate::relay::noise::{self, Initiator, RelayKind};
    use axum::Router;
    use axum::extract::ws::{Message as ServerMessage, WebSocketUpgrade};
    use axum::routing::get;
    use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};

    struct OneConnection(Option<DuplexStream>);

    impl Listener for OneConnection {
        type Io = DuplexStream;
        type Addr = ();
        async fn accept(&mut self) -> (DuplexStream, ()) {
            if let Some(io) = self.0.take() {
                (io, ())
            } else {
                std::future::pending().await
            }
        }
        fn local_addr(&self) -> io::Result<()> {
            Ok(())
        }
    }

    #[tokio::test]
    async fn websocket_noise_and_stream_io_round_trip() {
        let keypair = noise::generate_keypair().unwrap();
        let private_key: [u8; 32] = keypair.private.try_into().unwrap();
        let public_key: [u8; 32] = keypair.public.try_into().unwrap();
        let (client, server) = tokio::io::duplex(32 * 1024);
        let app = Router::new().route(
            "/ws",
            get(move |ws: WebSocketUpgrade| async move {
                ws.on_upgrade(move |mut socket| async move {
                    // Go Relay emits its first control frame immediately after upgrade.
                    if socket
                        .send(ServerMessage::Text("ready".into()))
                        .await
                        .is_err()
                    {
                        return;
                    }
                    let Some(Ok(ServerMessage::Binary(first))) = socket.recv().await else {
                        return;
                    };
                    let (reply, handshake) =
                        noise::respond(&private_key, "mac", RelayKind::Interactive, &first, 0)
                            .unwrap();
                    socket
                        .send(ServerMessage::Binary(reply.to_vec().into()))
                        .await
                        .unwrap();
                    let mut noise = handshake.transport;
                    let mut mux = StreamMux::new(Role::Responder);
                    while let Some(Ok(ServerMessage::Binary(wire))) = socket.recv().await {
                        let frame = MuxFrame::decode(&noise.open(&wire).unwrap()).unwrap();
                        match mux.receive(frame).unwrap() {
                            Some(MuxEvent::Readable(id)) => {
                                let data = mux.take(id, 4096).unwrap();
                                mux.acknowledge(id, data.len()).unwrap();
                                assert_eq!(mux.write(id, &data).unwrap(), data.len());
                            }
                            Some(MuxEvent::Finished(id)) => mux.finish(id).unwrap(),
                            _ => {}
                        }
                        while let Some(frame) = mux.next_frame() {
                            let wire = noise.seal(&frame.encode().unwrap()).unwrap();
                            if socket
                                .send(ServerMessage::Binary(wire.into()))
                                .await
                                .is_err()
                            {
                                return;
                            }
                        }
                    }
                })
            }),
        );
        let serving = tokio::spawn(async move {
            axum::serve(OneConnection(Some(server)), app).await.unwrap();
        });
        tokio::time::timeout(std::time::Duration::from_secs(4), async {
            let mut socket = Socket::upgrade_test(client).await.unwrap();
            assert_eq!(socket.recv().await.unwrap(), Message::Text("ready".into()));
            let (initiator, first) =
                Initiator::start(&public_key, "mac", RelayKind::Interactive, 0).unwrap();
            socket
                .send(Message::Binary(first.to_vec().into()))
                .await
                .unwrap();
            let Message::Binary(reply) = socket.recv().await.unwrap() else {
                panic!("expected Noise response")
            };
            let session = RelaySession::start(
                socket,
                initiator.finish(&reply).unwrap().transport,
                Role::Initiator,
            );
            let mut first = session.open().unwrap();
            let mut second = session.open().unwrap();
            async fn echo(io: &mut MuxIo, input: &[u8]) {
                io.write_all(input).await.unwrap();
                io.flush().await.unwrap();
                io.shutdown().await.unwrap();
                let mut output = Vec::new();
                io.read_to_end(&mut output).await.unwrap();
                assert_eq!(input, output);
            }
            tokio::join!(echo(&mut first, b"terminal"), echo(&mut second, b"events"));
        })
        .await
        .unwrap();
        serving.abort();
    }
}
