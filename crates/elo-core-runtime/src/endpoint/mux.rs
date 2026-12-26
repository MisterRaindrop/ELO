//! Both peers send request, response and cancel frames on the same stream.

use std::collections::HashMap;
use std::io;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::rpc::{RpcRequest, RpcResponse};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc, oneshot, watch};
use tokio::task::{AbortHandle, JoinSet};

use crate::lifecycle::{Admission, ClientSession};
use crate::router::{DEFAULT_TIMEOUT_MS, reply, request_timeout, timeout_error};

const MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;
const MAX_IN_FLIGHT: usize = 32;
const WRITE_DEADLINE: Duration = Duration::from_secs(5);
pub(crate) const CONNECTION_CLOSED: &str = "connection_closed";

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", content = "payload", rename_all = "kebab-case")]
enum Frame {
    Request(RpcRequest),
    Response(RpcResponse),
    Cancel { id: String },
}

pub(super) struct NdjsonReader<R> {
    reader: BufReader<R>,
    partial: Vec<u8>,
}

impl<R: AsyncRead + Unpin> NdjsonReader<R> {
    pub(super) fn new(read: R) -> Self {
        Self {
            reader: BufReader::new(read),
            partial: Vec::new(),
        }
    }

    // Keep partial bytes on the reader because select! can cancel this future.
    pub(super) async fn frame<T: DeserializeOwned>(&mut self) -> io::Result<Option<T>> {
        loop {
            let bytes = self.reader.fill_buf().await?;
            if bytes.is_empty() {
                return if self.partial.is_empty() {
                    Ok(None)
                } else {
                    Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "incomplete NDJSON frame",
                    ))
                };
            }
            let newline = bytes.iter().position(|&byte| byte == b'\n');
            let count = newline.unwrap_or(bytes.len());
            if count > MAX_FRAME_BYTES - self.partial.len() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "oversized NDJSON frame",
                ));
            }
            self.partial.extend_from_slice(&bytes[..count]);
            self.reader.consume(count + usize::from(newline.is_some()));
            if newline.is_some() {
                let result = serde_json::from_slice(&self.partial).map_err(io::Error::other);
                self.partial.clear();
                if self.partial.capacity() > CHUNK {
                    self.partial = Vec::new();
                }
                return result.map(Some);
            }
        }
    }
}

pub(super) async fn write_frame<W: AsyncWrite + Unpin, T: Serialize>(
    write: &mut W,
    frame: &T,
) -> io::Result<()> {
    let mut bytes = Vec::new();
    encode(&mut bytes, frame)?;
    write_frame_bytes(write, &bytes).await
}

const CHUNK: usize = 64 * 1024;

struct Limited<'a>(&'a mut Vec<u8>);

impl io::Write for Limited<'_> {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        if data.len() > MAX_FRAME_BYTES - self.0.len() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "oversized NDJSON frame",
            ));
        }
        // Avoid Vec's geometric growth overshooting the hard limit for
        // irregular string sizes. Reserve space for the trailing newline.
        if self.0.capacity() > MAX_FRAME_BYTES / 2 && self.0.len() + data.len() > self.0.capacity()
        {
            self.0.reserve_exact(MAX_FRAME_BYTES + 1 - self.0.len());
        }
        self.0.extend_from_slice(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn encode(bytes: &mut Vec<u8>, frame: &impl Serialize) -> io::Result<()> {
    bytes.clear();
    serde_json::to_writer(Limited(bytes), frame)?;
    if bytes.len() == bytes.capacity() && bytes.len() > MAX_FRAME_BYTES / 2 {
        bytes.reserve_exact(1);
    }
    bytes.push(b'\n');
    Ok(())
}

// Frames cannot be interleaved on legacy NDJSON. Keep a single deadline for
// all chunks and yield between them so inbound calls and cancels can progress.
async fn write_frame_bytes<W: AsyncWrite + Unpin>(write: &mut W, bytes: &[u8]) -> io::Result<()> {
    tokio::time::timeout(WRITE_DEADLINE, async {
        for (index, chunk) in bytes.chunks(CHUNK).enumerate() {
            if index > 0 {
                tokio::task::yield_now().await;
            }
            write.write_all(chunk).await?;
        }
        Ok(())
    })
    .await?
}

enum Payload {
    Control(Frame),
    Encoded(Vec<u8>, Option<OwnedSemaphorePermit>),
}

// A bounded walk allows small interactive responses to bypass bulk permits.
// Budget for escaped strings, delimiters and numbers without serializing twice.
fn fits_inline(value: &Value, remaining: &mut usize) -> bool {
    if *remaining < 32 {
        return false;
    }
    *remaining -= 32;
    let charge = |size: usize, remaining: &mut usize| {
        if size > *remaining / 6 {
            return false;
        }
        *remaining -= size * 6;
        true
    };
    match value {
        Value::String(s) => charge(s.len(), remaining),
        Value::Object(map) => map
            .iter()
            .all(|(key, item)| charge(key.len(), remaining) && fits_inline(item, remaining)),
        Value::Array(items) => items.iter().all(|item| fits_inline(item, remaining)),
        _ => true,
    }
}

// Reserve the worst case before encoding, then release early for small
// replies. At most two full-size response buffers can be queued or in use.
struct Encoder {
    slots: Arc<Semaphore>,
    pool: Mutex<Vec<Vec<u8>>>,
}

impl Encoder {
    fn new() -> Self {
        Self {
            slots: Arc::new(Semaphore::new(2)),
            pool: Mutex::default(),
        }
    }

    async fn response(self: Arc<Self>, reply_frame: RpcResponse) -> io::Result<Payload> {
        let mut budget = 4096;
        if reply_frame
            .error
            .as_ref()
            .is_none_or(|error| error.message.len() <= 1024)
            && reply_frame
                .result
                .as_ref()
                .is_none_or(|value| fits_inline(value, &mut budget))
        {
            let mut bytes = self.pool.lock().unwrap().pop().unwrap_or_default();
            encode(&mut bytes, &Frame::Response(reply_frame))?;
            return Ok(Payload::Encoded(bytes, None));
        }
        let slot = self
            .slots
            .clone()
            .acquire_owned()
            .await
            .map_err(io::Error::other)?;
        tokio::task::spawn_blocking(move || {
            let mut bytes = self.pool.lock().unwrap().pop().unwrap_or_default();
            let frame = Frame::Response(reply_frame);
            if let Err(error) = encode(&mut bytes, &frame) {
                if error.kind() != io::ErrorKind::InvalidInput {
                    return Err(error);
                }
                let Frame::Response(response) = frame else {
                    unreachable!()
                };
                let error = CoreError::new(
                    ErrorCode::Internal,
                    "RPC response exceeds 8 MiB frame limit",
                );
                bytes = Vec::new();
                encode(&mut bytes, &Frame::Response(reply(response.id, Err(error))))?;
            }
            let hold = (bytes.capacity() > CHUNK).then_some(slot);
            Ok(Payload::Encoded(bytes, hold))
        })
        .await
        .map_err(io::Error::other)?
    }

    fn recycle(&self, mut bytes: Vec<u8>) {
        if bytes.capacity() <= CHUNK {
            bytes.clear();
            let mut pool = self.pool.lock().unwrap();
            if pool.len() < 8 {
                pool.push(bytes);
            }
        }
    }
}

#[async_trait]
pub trait RpcHandler: Send + Sync + 'static {
    async fn handle(&self, request: RpcRequest) -> RpcResponse;
}

struct Outgoing {
    frame: Payload,
    // For forward RPC, retirement waits until the response is written.
    _admission: Option<Admission>,
}

type PendingCalls = HashMap<String, oneshot::Sender<RpcResponse>>;

struct Shared {
    outbound: mpsc::Sender<Outgoing>,
    pending: Mutex<PendingCalls>,
    closed: watch::Sender<bool>,
}

#[derive(Clone)]
pub struct RpcPeer(Arc<Shared>);

impl RpcPeer {
    pub fn is_closed(&self) -> bool {
        *self.0.closed.borrow()
    }

    pub fn close(&self) {
        self.0.closed.send_replace(true);
        self.0
            .pending
            .lock()
            .expect("RPC pending lock poisoned")
            .clear();
    }

    pub async fn closed(&self) {
        let mut changes = self.0.closed.subscribe();
        let _ = changes.wait_for(|closed| *closed).await;
    }

    /// A deadline or dropping the call future sends a cancel frame if the
    /// request was queued. Request IDs are separate in each direction.
    pub async fn call(
        &self,
        method: impl Into<String>,
        params: Value,
        timeout_ms: u32,
    ) -> CoreResult<Value> {
        if self.is_closed() {
            return Err(closed_error());
        }
        if timeout_ms == 0 {
            return Err(timeout_error());
        }
        let request = RpcRequest {
            id: uuid::Uuid::new_v4().to_string(),
            method: method.into(),
            params,
            timeout_ms: Some(timeout_ms),
        };
        let id = request.id.clone();
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self.0.pending.lock().expect("RPC pending lock poisoned");
            if self.is_closed() {
                return Err(closed_error());
            }
            if pending.len() >= MAX_IN_FLIGHT {
                return Err(overloaded_error());
            }
            pending.insert(id.clone(), tx);
        }
        let mut call = PendingCall {
            peer: self,
            id,
            sent: false,
        };
        self.enqueue(Frame::Request(request), None)?;
        call.sent = true;

        let response = tokio::time::timeout(request_timeout(timeout_ms), rx)
            .await
            .map_err(|_| timeout_error())?
            .map_err(|_| closed_error())?;
        match (response.ok, response.error, response.result) {
            (true, None, result) => Ok(result.unwrap_or(Value::Null)),
            (false, Some(error), None) => Err(error),
            _ => Err(CoreError::new(
                ErrorCode::ProtocolError,
                "malformed RPC response",
            )),
        }
    }

    fn enqueue(&self, frame: Frame, admission: Option<Admission>) -> CoreResult<()> {
        self.queue(Payload::Control(frame), admission)
    }

    fn queue(&self, frame: Payload, admission: Option<Admission>) -> CoreResult<()> {
        self.0
            .outbound
            .try_send(Outgoing {
                frame,
                _admission: admission,
            })
            .map_err(|error| match error {
                mpsc::error::TrySendError::Closed(_) => closed_error(),
                mpsc::error::TrySendError::Full(_) => overloaded_error(),
            })
    }
}

struct PendingCall<'a> {
    peer: &'a RpcPeer,
    id: String,
    sent: bool,
}

impl Drop for PendingCall<'_> {
    fn drop(&mut self) {
        let outstanding = self
            .peer
            .0
            .pending
            .lock()
            .expect("RPC pending lock poisoned")
            .remove(&self.id)
            .is_some();
        if outstanding
            && self.sent
            && self
                .peer
                .enqueue(
                    Frame::Cancel {
                        id: self.id.clone(),
                    },
                    None,
                )
                .is_err()
        {
            // Closing the stream still cancels work if the writer queue is stalled.
            self.peer.close();
        }
    }
}

pub(super) struct Driver {
    peer: RpcPeer,
    outbound: mpsc::Receiver<Outgoing>,
}

pub(super) fn channel() -> (RpcPeer, Driver) {
    let (outbound, receiver) = mpsc::channel(MAX_IN_FLIGHT * 2);
    let (closed, _) = watch::channel(false);
    let peer = RpcPeer(Arc::new(Shared {
        outbound,
        pending: Mutex::default(),
        closed,
    }));
    let driver = Driver {
        peer: peer.clone(),
        outbound: receiver,
    };
    (peer, driver)
}

impl Drop for Driver {
    fn drop(&mut self) {
        self.peer.close();
    }
}

impl Driver {
    pub(super) async fn run<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
        mut self,
        read: NdjsonReader<R>,
        mut write: W,
        handler: Option<Arc<dyn RpcHandler>>,
        session: Option<ClientSession>,
    ) -> io::Result<()> {
        let peer = self.peer.clone();
        let encoder = Arc::new(Encoder::new());
        let mut incoming = Incoming {
            encoder: encoder.clone(),
            peer: peer.clone(),
            handler,
            session,
            jobs: JoinSet::new(),
            active: HashMap::new(),
        };
        let result = tokio::select! {
            _ = peer.closed() => Ok(()),
            result = incoming.read(read) => result,
            result = async {
                let mut scratch = Vec::new();
                while let Some(outgoing) = self.outbound.recv().await {
                    match outgoing.frame {
                        Payload::Control(frame) => {
                            encode(&mut scratch, &frame)?;
                            write_frame_bytes(&mut write, &scratch).await?;
                            if scratch.capacity() > CHUNK { scratch = Vec::new(); }
                        }
                        Payload::Encoded(bytes, _slot) => {
                            write_frame_bytes(&mut write, &bytes).await?;
                            encoder.recycle(bytes);
                        }
                    }
                }
                Ok(())
            } => result,
        };
        peer.close();
        incoming.jobs.shutdown().await;
        result
    }
}

struct Incoming {
    peer: RpcPeer,
    handler: Option<Arc<dyn RpcHandler>>,
    session: Option<ClientSession>,
    encoder: Arc<Encoder>,
    jobs: JoinSet<(String, io::Result<Payload>, Option<Admission>)>,
    active: HashMap<String, AbortHandle>,
}

impl Incoming {
    async fn read<R: AsyncRead + Unpin>(&mut self, mut read: NdjsonReader<R>) -> io::Result<()> {
        loop {
            tokio::select! {
                completed = self.jobs.join_next_with_id(), if !self.jobs.is_empty() => {
                    match completed {
                        Some(Ok((task, (id, payload, admission)))) => {
                            if self.active.get(&id).is_some_and(|handle| handle.id() == task) {
                                self.active.remove(&id);
                                self.peer.queue(payload?, admission).map_err(io::Error::other)?;
                            }
                        }
                        Some(Err(error)) if !error.is_cancelled() => return Err(io::Error::other(error)),
                        _ => {}
                    }
                }
                frame = read.frame() => match frame? {
                    None => return Ok(()),
                    Some(Frame::Request(request)) => self.request(request)?,
                    Some(Frame::Response(response)) => {
                        if let Some(sender) = self.peer.0.pending.lock().expect("RPC pending lock poisoned").remove(&response.id) {
                            let _ = sender.send(response);
                        }
                    }
                    Some(Frame::Cancel { id }) => {
                        if let Some(task) = self.active.remove(&id) {
                            task.abort();
                        }
                    }
                }
            }
        }
    }

    fn request(&mut self, request: RpcRequest) -> io::Result<()> {
        if request.id.is_empty() || request.id.len() > 128 || self.active.contains_key(&request.id)
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid or duplicate RPC id",
            ));
        }
        let Some(handler) = self.handler.clone() else {
            return self.send(
                reply(
                    request.id,
                    Err(CoreError::forbidden("reverse RPC is disabled")),
                ),
                None,
            );
        };
        if self.jobs.len() >= MAX_IN_FLIGHT {
            return self.send(reply(request.id, Err(overloaded_error())), None);
        }
        let admission = match self.session.as_ref().map(ClientSession::admit).transpose() {
            Ok(admission) => admission,
            Err(error) => return self.send(reply(request.id, Err(error)), None),
        };
        let id = request.id.clone();
        let encoder = self.encoder.clone();
        self.active.insert(
            id.clone(),
            self.jobs.spawn(async move {
                let timeout_ms = request.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS);
                let response = if timeout_ms == 0 {
                    reply(id, Err(timeout_error()))
                } else {
                    match tokio::time::timeout(request_timeout(timeout_ms), handler.handle(request))
                        .await
                    {
                        Ok(mut response) => {
                            response.id = id;
                            response
                        }
                        Err(_) => reply(id, Err(timeout_error())),
                    }
                };
                (
                    response.id.clone(),
                    encoder.response(response).await,
                    admission,
                )
            }),
        );
        Ok(())
    }

    fn send(&self, response: RpcResponse, admission: Option<Admission>) -> io::Result<()> {
        self.peer
            .enqueue(Frame::Response(response), admission)
            .map_err(io::Error::other)
    }
}

pub(super) fn closed_error() -> CoreError {
    CoreError::retryable(ErrorCode::Unavailable, CONNECTION_CLOSED)
}

fn overloaded_error() -> CoreError {
    CoreError::retryable(ErrorCode::Unavailable, "RPC connection is at capacity")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::duplex;

    #[tokio::test]
    async fn ndjson_preserves_partial_frames_when_the_reader_is_cancelled() {
        let (mut write, read) = duplex(128);
        let mut read = NdjsonReader::new(read);
        write.write_all(b"{\"id\":").await.unwrap();
        assert!(
            tokio::time::timeout(Duration::ZERO, read.frame::<Value>())
                .await
                .is_err()
        );
        write.write_all(b"1}\n{\"id\":2}\npartial").await.unwrap();
        assert_eq!(read.frame::<Value>().await.unwrap().unwrap()["id"], 1);
        assert_eq!(read.frame::<Value>().await.unwrap().unwrap()["id"], 2);
        drop(write);
        assert_eq!(
            read.frame::<Value>().await.unwrap_err().kind(),
            io::ErrorKind::UnexpectedEof
        );
    }

    #[tokio::test]
    async fn ndjson_rejects_an_oversize_line_before_parsing() {
        let bytes = vec![b' '; MAX_FRAME_BYTES + 1];
        let mut read = NdjsonReader::new(bytes.as_slice());
        assert_eq!(
            read.frame::<Value>().await.unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
    }

    #[tokio::test]
    async fn encoder_reuses_small_buffers_and_caps_large_frames_before_writing() {
        let encoder = Arc::new(Encoder::new());
        let mut bytes = Vec::new();
        let err = encode(&mut bytes, &"x".repeat(MAX_FRAME_BYTES + 1)).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidInput);
        assert!(bytes.capacity() < CHUNK);
        let sample = || reply("id".into(), Ok(Value::String("small".into())));
        let Payload::Encoded(first, None) = encoder.clone().response(sample()).await.unwrap()
        else {
            panic!()
        };
        let address = first.as_ptr();
        encoder.recycle(first);
        let Payload::Encoded(next, None) = encoder.clone().response(sample()).await.unwrap() else {
            panic!()
        };
        assert_eq!(address, next.as_ptr());
        let large = || reply("id".into(), Ok(Value::String("大".repeat(CHUNK))));
        let a = encoder.clone().response(large()).await.unwrap();
        let b = encoder.clone().response(large()).await.unwrap();
        assert_eq!(encoder.slots.available_permits(), 0);
        let inline = tokio::time::timeout(Duration::ZERO, encoder.clone().response(sample()))
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(inline, Payload::Encoded(_, None)));
        drop((a, b));
        assert_eq!(encoder.slots.available_permits(), 2);
    }

    struct TestHandler;

    #[async_trait]
    impl RpcHandler for TestHandler {
        async fn handle(&self, request: RpcRequest) -> RpcResponse {
            let value = if request.method == "large" {
                Value::String("x".repeat(MAX_FRAME_BYTES))
            } else {
                request.params
            };
            reply(request.id, Ok(value))
        }
    }

    #[tokio::test]
    async fn oversized_response_returns_rpc_error_and_preserves_connection() {
        let (client, server) = duplex(1024);
        let (read, write) = tokio::io::split(client);
        let (server_read, server_write) = tokio::io::split(server);
        let (peer, driver) = channel();
        let (_, server_driver) = channel();
        let client_task = tokio::spawn(driver.run(NdjsonReader::new(read), write, None, None));
        let server_task = tokio::spawn(server_driver.run(
            NdjsonReader::new(server_read),
            server_write,
            Some(Arc::new(TestHandler)),
            None,
        ));

        assert_eq!(
            peer.call("large", Value::Null, 5_000).await.unwrap_err(),
            CoreError::new(
                ErrorCode::Internal,
                "RPC response exceeds 8 MiB frame limit"
            )
        );
        let params = Value::String("still connected".into());
        assert_eq!(
            peer.call("echo", params.clone(), 5_000).await.unwrap(),
            params
        );

        peer.close();
        client_task.await.unwrap().unwrap();
        server_task.await.unwrap().unwrap();
    }
}
