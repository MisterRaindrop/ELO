use crate::endpoint::{
    PeerStream,
    files::{atomic, read_private},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::fs::DirBuilder;
use std::io::{self, BufRead, Read, Write};
use std::net::Shutdown;
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use std::sync::{Arc, mpsc};
use std::thread::{self, JoinHandle};
use std::time::Duration;

pub const VERSION: u64 = 1;
pub const MAX_FRAME_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_CONCURRENT: usize = 16;
pub const DESCRIPTOR_LIMIT: usize = 64 * 1024;
const WRITE_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpProxyDescriptor {
    pub version: u64,
    pub pid: u32,
    pub launch_nonce: String,
    pub socket_path: PathBuf,
    pub registered_at_ms: u64,
    pub mac_label: String,
    pub profile: String,
    pub engine: Option<String>,
}

pub enum Frame {
    Json(Value),
    Invalid,
    Oversized { needs_drain: bool },
}

pub fn read_frame(reader: &mut impl BufRead) -> io::Result<Option<Frame>> {
    loop {
        let mut line = Vec::new();
        if reader
            .take((MAX_FRAME_BYTES + 2) as u64)
            .read_until(b'\n', &mut line)?
            == 0
        {
            return Ok(None);
        }
        let terminated = line.last() == Some(&b'\n');
        if line.len() - usize::from(terminated) > MAX_FRAME_BYTES {
            return Ok(Some(Frame::Oversized {
                needs_drain: !terminated,
            }));
        }
        if !terminated {
            return Ok(None);
        }
        if !line.iter().all(u8::is_ascii_whitespace) {
            return Ok(Some(
                serde_json::from_slice(&line).map_or(Frame::Invalid, Frame::Json),
            ));
        }
    }
}

pub fn read_socket(reader: &mut impl BufRead) -> io::Result<Option<Value>> {
    match read_frame(reader)? {
        None => Ok(None),
        Some(Frame::Json(value)) => Ok(Some(value)),
        Some(Frame::Invalid) => Err(invalid("Invalid MCP NDJSON")),
        Some(Frame::Oversized { .. }) => Err(invalid("MCP frame exceeds the byte limit")),
    }
}

pub fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

pub fn encode(value: &Value) -> io::Result<Vec<u8>> {
    let mut line = serde_json::to_vec(value)?;
    if line.len() > MAX_FRAME_BYTES {
        return Err(invalid("MCP frame exceeds the byte limit"));
    }
    line.push(b'\n');
    Ok(line)
}

pub fn send(writer: &mut impl Write, value: &Value) -> io::Result<()> {
    writer.write_all(&encode(value)?)
}

pub fn load_tools(path: &Path, profile: Option<&str>, mode: &str) -> Option<Vec<Value>> {
    let cache: Value = serde_json::from_slice(&read_private(path, MAX_FRAME_BYTES).ok()?).ok()?;
    let saved_profile = cache["profile"].as_str()?;
    if profile.is_some_and(|profile| profile != saved_profile) || cache["mode"] != mode {
        return None;
    }
    cache["tools"].as_array().cloned()
}

pub fn save_tools(path: &Path, profile: &str, mode: &str, tools: &[Value]) -> io::Result<()> {
    let contents = encode(&json!({"profile": profile, "mode": mode, "tools": tools}))?;
    let parent = path.parent().filter(|dir| !dir.as_os_str().is_empty());
    if let Some(parent) = parent {
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(parent)?;
    }
    atomic(&std::path::absolute(path)?, &contents[..contents.len() - 1])
}

pub struct Wire {
    sender: mpsc::SyncSender<Queued>,
    socket: PeerStream,
    writer: JoinHandle<()>,
    bytes: Arc<AtomicUsize>,
}

struct Queued {
    line: Arc<[u8]>,
    bytes: Arc<AtomicUsize>,
}

impl Drop for Queued {
    fn drop(&mut self) {
        self.bytes.fetch_sub(self.line.len(), Relaxed);
    }
}

impl Wire {
    pub fn new(socket: PeerStream) -> io::Result<Self> {
        socket.set_write_timeout(Some(WRITE_TIMEOUT))?;
        let mut output = socket.try_clone()?;
        let (sender, receiver) = mpsc::sync_channel::<Queued>(32);
        let writer = thread::Builder::new()
            .name("mcp-writer".into())
            .spawn(move || {
                while let Ok(frame) = receiver.recv() {
                    if output.write_all(&frame.line).is_err() {
                        break;
                    }
                }
                let _ = output.shutdown(Shutdown::Both);
            })?;
        Ok(Self {
            sender,
            socket,
            writer,
            bytes: Arc::new(AtomicUsize::new(0)),
        })
    }

    pub fn send(&self, value: &Value) -> io::Result<()> {
        self.queue(encode(value)?.into())
    }

    pub fn queue(&self, line: Arc<[u8]>) -> io::Result<()> {
        if self
            .bytes
            .try_update(Relaxed, Relaxed, |queued| {
                let next = queued + line.len();
                (next <= 4 * MAX_FRAME_BYTES).then_some(next)
            })
            .is_ok()
            && self
                .sender
                .try_send(Queued {
                    line,
                    bytes: Arc::clone(&self.bytes),
                })
                .is_ok()
        {
            return Ok(());
        }
        let _ = self.socket.shutdown(Shutdown::Both);
        Err(io::Error::new(
            io::ErrorKind::BrokenPipe,
            "MCP writer unavailable",
        ))
    }

    pub fn abort(self) {
        let _ = self.socket.shutdown(Shutdown::Both);
    }

    pub fn finish(self) -> JoinHandle<()> {
        let _ = self.socket.shutdown(Shutdown::Read);
        self.writer
    }
}
