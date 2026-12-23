use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde::Serialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::{AbortHandle, Id, JoinSet};

use crate::model::{protocol, timeout};

const MAX_FRAME: usize = 16 * 1024 * 1024;
const MAX_PENDING: usize = 128;
const SHUTDOWN_GRACE: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WireFormat {
    JsonRpc2,
    Codex,
}

#[derive(Debug, Clone, Serialize)]
pub struct RpcFault {
    pub code: i32,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl RpcFault {
    pub fn new(code: i32, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            data: None,
        }
    }

    pub fn method_not_found(method: &str) -> Self {
        Self::new(-32601, format!("Unsupported agent request: {method}"))
    }
}

#[async_trait]
pub trait RpcHandler: Send + Sync + 'static {
    /// Runs in wire order before subsequent responses become visible to callers.
    fn notification(&self, _method: &str, _params: Value) {}

    async fn request(&self, method: &str, _params: Value) -> Result<Value, RpcFault> {
        Err(RpcFault::method_not_found(method))
    }
}

pub struct NoopHandler;
impl RpcHandler for NoopHandler {}

#[derive(Clone)]
pub struct StdioClient {
    inner: Arc<Connection>,
    owner: Arc<Owner>,
}

struct Owner {
    stop: watch::Sender<bool>,
    reaped: Option<watch::Receiver<bool>>,
}

impl Drop for Owner {
    fn drop(&mut self) {
        self.stop.send_replace(true);
    }
}

struct Connection {
    outbound: mpsc::Sender<Vec<u8>>,
    closed: watch::Sender<Option<CoreError>>,
    pending: Mutex<HashMap<u64, oneshot::Sender<CoreResult<Value>>>>,
    next_id: AtomicU64,
    wire: WireFormat,
}

fn unavailable(message: impl Into<String>) -> CoreError {
    CoreError::retryable(ErrorCode::Unavailable, message)
}

impl StdioClient {
    pub fn from_io<R, W>(
        reader: R,
        writer: W,
        wire: WireFormat,
        handler: Arc<dyn RpcHandler>,
    ) -> Self
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        Self::connect(reader, writer, wire, handler, None)
    }

    pub fn spawn(
        mut command: Command,
        wire: WireFormat,
        handler: Arc<dyn RpcHandler>,
    ) -> CoreResult<Self> {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|err| {
                CoreError::new(
                    ErrorCode::IoError,
                    format!("Could not start agent process: {err}"),
                )
            })?;
        let stdin = child.stdin.take().expect("piped child stdin");
        let stdout = child.stdout.take().expect("piped child stdout");
        let mut stderr = child.stderr.take().expect("piped child stderr");
        let (reaped, wait_reaped) = watch::channel(false);
        let client = Self::connect(stdout, stdin, wire, handler, Some(wait_reaped));
        let connection = client.inner.clone();
        let mut closed = connection.closed.subscribe();
        tokio::spawn(async move {
            let drain = tokio::spawn(async move {
                let _ = tokio::io::copy(&mut stderr, &mut tokio::io::sink()).await;
            });
            let exit = tokio::select! {
                exit = child.wait() => {
                    // The last response can still be buffered in the child's pipe after exit.
                    let _ = tokio::time::timeout(SHUTDOWN_GRACE, closed.wait_for(Option::is_some)).await;
                    exit
                },
                () = async { let _ = closed.wait_for(Option::is_some).await; } => {
                    match tokio::time::timeout(SHUTDOWN_GRACE, child.wait()).await {
                        Ok(exit) => exit,
                        Err(_) => {
                            let _ = child.start_kill();
                            child.wait().await
                        }
                    }
                }
            };
            drain.abort();
            let reason = match exit {
                Ok(status) => format!("Agent process exited ({status})"),
                Err(err) => format!("Could not wait for agent process: {err}"),
            };
            connection.close(unavailable(reason));
            reaped.send_replace(true);
        });
        Ok(client)
    }

    fn connect<R, W>(
        reader: R,
        mut writer: W,
        wire: WireFormat,
        handler: Arc<dyn RpcHandler>,
        reaped: Option<watch::Receiver<bool>>,
    ) -> Self
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let (outbound, mut frames) = mpsc::channel::<Vec<u8>>(32);
        let (stop, mut stopping) = watch::channel(false);
        let (closed, mut closing) = watch::channel(None);
        let inner = Arc::new(Connection {
            outbound,
            closed,
            pending: Mutex::default(),
            next_id: AtomicU64::new(1),
            wire,
        });
        let connection = inner.clone();
        tokio::spawn(async move {
            let reason = tokio::select! {
                result = read_frames(reader, &connection, handler) => result,
                result = write_frames(&mut writer, &mut frames) => result,
                _ = stopping.wait_for(|stopping| *stopping) => unavailable("Agent connection shut down"),
                _ = closing.wait_for(Option::is_some) => unavailable("Agent connection closed"),
            };
            connection.close(reason);
            let _ = tokio::time::timeout(SHUTDOWN_GRACE, writer.shutdown()).await;
        });
        Self {
            inner,
            owner: Arc::new(Owner { stop, reaped }),
        }
    }

    pub async fn request(
        &self,
        method: &str,
        params: Value,
        deadline: Duration,
    ) -> CoreResult<Value> {
        tokio::time::timeout(deadline, self.call(method, params))
            .await
            .map_err(|_| timeout(&format!("Agent request timed out: {method}")))?
    }

    async fn call(&self, method: &str, params: Value) -> CoreResult<Value> {
        let id = self.inner.next_id.fetch_add(1, Ordering::Relaxed);
        let (reply, response) = oneshot::channel();
        {
            let mut pending = self.inner.pending.lock().unwrap();
            self.check_open()?;
            if pending.len() >= MAX_PENDING {
                return Err(unavailable("Too many outstanding agent requests"));
            }
            pending.insert(id, reply);
        }
        let _guard = RequestGuard {
            connection: &self.inner,
            id,
        };
        self.inner
            .send(json!({"id": id, "method": method, "params": params}))
            .await?;
        response
            .await
            .map_err(|_| unavailable("Agent response channel closed"))?
    }

    pub async fn notify(&self, method: &str, params: Value) -> CoreResult<()> {
        tokio::time::timeout(
            SHUTDOWN_GRACE,
            self.inner.send(json!({"method": method, "params": params})),
        )
        .await
        .map_err(|_| timeout("Could not send agent notification"))?
    }

    pub fn check_open(&self) -> CoreResult<()> {
        self.inner.check_open()
    }

    pub async fn closed(&self) -> CoreError {
        let mut closed = self.inner.closed.subscribe();
        closed
            .wait_for(Option::is_some)
            .await
            .expect("connection owns the state")
            .clone()
            .expect("closed connection has a reason")
    }

    pub async fn shutdown(&self) {
        self.owner.stop.send_replace(true);
        self.closed().await;
        if let Some(mut reaped) = self.owner.reaped.clone() {
            let _ = reaped.wait_for(|reaped| *reaped).await;
        }
    }
}

struct RequestGuard<'a> {
    connection: &'a Connection,
    id: u64,
}

impl Drop for RequestGuard<'_> {
    fn drop(&mut self) {
        self.connection.pending.lock().unwrap().remove(&self.id);
    }
}

impl Connection {
    fn check_open(&self) -> CoreResult<()> {
        self.closed.borrow().clone().map_or(Ok(()), Err)
    }

    fn close(&self, error: CoreError) {
        let mut pending = self.pending.lock().unwrap();
        if self.closed.borrow().is_none() {
            self.closed.send_replace(Some(error.clone()));
            for (_, reply) in pending.drain() {
                let _ = reply.send(Err(error.clone()));
            }
        }
    }

    async fn send(&self, mut frame: Value) -> CoreResult<()> {
        self.check_open()?;
        if self.wire == WireFormat::JsonRpc2 {
            frame["jsonrpc"] = json!("2.0");
        }
        let mut data = serde_json::to_vec(&frame).expect("JSON values serialize");
        if data.len() >= MAX_FRAME {
            return Err(CoreError::invalid_argument("Agent frame exceeds 16 MiB"));
        }
        data.push(b'\n');
        self.outbound.send(data).await.map_err(|_| {
            self.check_open()
                .err()
                .unwrap_or_else(|| unavailable("Agent input closed"))
        })
    }
}

async fn write_frames<W: AsyncWrite + Unpin>(
    writer: &mut W,
    frames: &mut mpsc::Receiver<Vec<u8>>,
) -> CoreError {
    while let Some(frame) = frames.recv().await {
        if let Err(err) = writer.write_all(&frame).await {
            return unavailable(format!("Writing agent input failed: {err}"));
        }
        if let Err(err) = writer.flush().await {
            return unavailable(format!("Flushing agent input failed: {err}"));
        }
    }
    unavailable("Agent input closed")
}

async fn read_frames<R: AsyncRead + Unpin>(
    input: R,
    connection: &Arc<Connection>,
    handler: Arc<dyn RpcHandler>,
) -> CoreError {
    let mut reader = BufReader::new(input);
    let mut line = Vec::new();
    let mut requests = JoinSet::new();
    let mut reverse: HashMap<String, AbortHandle> = HashMap::new();
    let mut request_ids: HashMap<Id, String> = HashMap::new();
    loop {
        // Keep the frame future alive while completed reverse requests are collected.
        let result = {
            let frame = read_line(&mut reader, &mut line);
            tokio::pin!(frame);
            loop {
                tokio::select! {
                    biased;
                    Some(result) = requests.join_next_with_id(), if !requests.is_empty() => {
                        let task = match result {
                            Ok((task, ())) => task,
                            Err(err) if err.is_cancelled() => err.id(),
                            Err(err) => return CoreError::internal(format!("Agent request handler failed: {err}")),
                        };
                        if let Some(id) = request_ids.remove(&task) {
                            reverse.remove(&id);
                        }
                    }
                    result = &mut frame => break result,
                }
            }
        };
        match result {
            Err(err) => return err,
            Ok(false) => return unavailable("Agent closed stdout"),
            Ok(true) => {}
        }
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let mut message: Value = match serde_json::from_slice(&line) {
            Ok(value) => value,
            Err(_) => return protocol("Malformed JSON from agent stdout"),
        };
        let Some(fields) = message.as_object_mut() else {
            return protocol("Agent frame must be an object");
        };
        let version = fields.remove("jsonrpc");
        if (version.is_some() || connection.wire == WireFormat::JsonRpc2)
            && version != Some(json!("2.0"))
        {
            return protocol("Agent frame has an invalid JSON-RPC version");
        }
        let id = fields.remove("id");
        if let Some(method) = fields.remove("method") {
            let Some(method) = method.as_str() else {
                return protocol("Agent method must be a string");
            };
            let params = fields.remove("params").unwrap_or_default();
            let Some(id) = id else {
                if connection.wire == WireFormat::Codex
                    && method == "serverRequest/resolved"
                    && let Some(id) = params.get("requestId")
                    && let Some(request) = reverse.get(&id.to_string())
                {
                    request.abort();
                }
                handler.notification(method, params);
                continue;
            };
            if !(id.is_number() || id.is_string() || id.is_null()) {
                return protocol("Invalid agent request ID");
            }
            if requests.len() >= MAX_PENDING {
                return protocol("Too many reverse agent requests");
            }
            let key = id.to_string();
            if reverse.contains_key(&key) {
                return protocol("Agent reused a pending reverse request ID");
            }
            let connection = connection.clone();
            let handler = handler.clone();
            let method = method.to_owned();
            let request = requests.spawn(async move {
                let frame = match handler.request(&method, params).await {
                    Ok(result) => json!({"id": id, "result": result}),
                    Err(error) => json!({"id": id, "error": error}),
                };
                if let Err(error) = connection.send(frame).await {
                    connection.close(error);
                }
            });
            request_ids.insert(request.id(), key.clone());
            reverse.insert(key, request);
        } else {
            let result = match (fields.remove("result"), fields.remove("error")) {
                (Some(result), None) => Ok(result),
                (None, Some(error)) if error["code"].is_i64() && error["message"].is_string() => {
                    Err(protocol(format!(
                        "Agent RPC error {}: {}",
                        error["code"],
                        error["message"].as_str().unwrap()
                    )))
                }
                _ => return protocol("Invalid agent response"),
            };
            let Some(id) = id else {
                return protocol("Agent response has no ID");
            };
            if let Some(id) = id.as_u64()
                && let Some(reply) = connection.pending.lock().unwrap().remove(&id)
            {
                let _ = reply.send(result);
            }
        }
    }
}

async fn read_line(
    reader: &mut (impl AsyncBufRead + Unpin),
    line: &mut Vec<u8>,
) -> CoreResult<bool> {
    line.clear();
    loop {
        let input = reader
            .fill_buf()
            .await
            .map_err(|err| unavailable(format!("Reading agent output failed: {err}")))?;
        if input.is_empty() {
            return if line.is_empty() {
                Ok(false)
            } else {
                Err(protocol("Truncated agent frame"))
            };
        }
        let newline = input.iter().position(|&byte| byte == b'\n');
        let len = newline.map_or(input.len(), |offset| offset + 1);
        if line.len() + len > MAX_FRAME {
            return Err(protocol("Agent frame exceeds 16 MiB"));
        }
        line.extend_from_slice(&input[..len]);
        reader.consume(len);
        if newline.is_some() {
            return Ok(true);
        }
    }
}
