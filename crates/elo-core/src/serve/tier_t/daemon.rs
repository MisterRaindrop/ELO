//! Control stays on v1 NDJSON. Streams negotiate binary v2 independently.
//! Only locally discovered paths may be dialed. Neither paths nor tokens go to iOS.
use std::env;
use std::io;
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::path::{Path, PathBuf};
use std::time::Duration;

use elo_mobile::auth::token_hash;
use elo_mobile::relay::verify_peer_uid;
use elo_mobile::terminal_stream::MAX_PAYLOAD;
use elo_terminal_delivery::AuthorityScreen;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::JoinSet;
use tokio::time::{Instant, sleep_until, timeout};

use super::terminal::{Action, Control, Delta, Output, Request, apply_input};
use super::{random_id, session};

pub(super) struct Target {
    pub session: Value,
    socket: PathBuf,
    id: String,
}

fn sockets() -> Vec<PathBuf> {
    let mut pending = Vec::new();
    if let Some(home) = env::home_dir() {
        pending.push((home.join(".moshi"), 0));
    }
    if let Some(dir) = env::var_os("XDG_RUNTIME_DIR") {
        pending.push((PathBuf::from(dir).join("moshi"), 1));
    }
    let mut paths = Vec::new();
    while let Some((dir, depth)) = pending.pop() {
        let Ok(entries) = dir.read_dir() else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if kind.is_socket()
                && name.ends_with(".sock")
                && (name.starts_with("moshi-v1-")
                    || name.starts_with("moshi-daemon")
                    || name == "daemon.sock")
            {
                paths.push(entry.path());
                if paths.len() == 32 {
                    return paths;
                }
            } else if kind.is_dir()
                && depth < 4
                && (depth != 0
                    || matches!(
                        name.as_ref(),
                        "daemon" | "daemons" | "run" | "runtime" | "profiles"
                    ))
                && !matches!(name.as_ref(), "history" | "versions" | "node_modules")
            {
                // Includes ~/.moshi/daemon/run/<profile>, used by Mac SSH.
                pending.push((entry.path(), depth + 1));
            }
        }
    }
    paths
}

pub(super) async fn discover() -> Vec<Target> {
    let mut queries = JoinSet::new();
    for socket in tokio::task::spawn_blocking(sockets)
        .await
        .unwrap_or_default()
    {
        queries.spawn(timeout(Duration::from_secs(2), list(socket)));
    }
    let mut targets = Vec::new();
    while let Some(result) = queries.join_next().await {
        if let Ok(Ok(Ok(items))) = result {
            targets.extend(items);
        }
    }
    targets.sort_by(|a, b| a.session["id"].as_str().cmp(&b.session["id"].as_str()));
    targets
}

async fn list(socket: PathBuf) -> io::Result<Vec<Target>> {
    let mut control = Channel::connect(&socket, &random_id()?, "control").await?;
    let list = control.request("list", Value::Null).await?;
    let key = u64::from_be_bytes(
        token_hash(&socket.to_string_lossy())[..8]
            .try_into()
            .unwrap(),
    );
    Ok(list
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|info| {
            let id = info["id"].as_str()?;
            let name = info["name"].as_str().unwrap_or(id);
            let dir = info["oscCwd"].as_str().unwrap_or("~");
            Some(Target {
                session: session(&format!("daemon:{key:016x}:{id}"), name, "shell", dir),
                socket: socket.clone(),
                id: id.to_owned(),
            })
        })
        .collect())
}

const BINARY: &str = "stream.binary.v2";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);

struct Channel {
    reader: BufReader<UnixStream>,
    binary: bool,
}

struct Event {
    seq: Option<u64>,
    body: Body,
}

enum Body {
    Data(String),
    Control(Value),
    Barrier(Value),
}

fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}

impl Channel {
    fn new(socket: UnixStream) -> Self {
        Self {
            reader: BufReader::new(socket),
            binary: false,
        }
    }

    async fn connect(path: &Path, client: &str, role: &str) -> io::Result<Self> {
        let socket = UnixStream::connect(path).await?;
        verify_peer_uid(&socket)?;
        let token_path = path.with_extension("token");
        let meta = tokio::fs::symlink_metadata(&token_path).await?;
        if !meta.is_file()
            || meta.uid() != socket.peer_cred()?.uid()
            || meta.mode() & 0o077 != 0
            || meta.len() > 4096
        {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let file = tokio::fs::File::open(token_path).await?;
        let opened = file.metadata().await?;
        if (opened.dev(), opened.ino()) != (meta.dev(), meta.ino()) {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let mut token = String::new();
        file.take(4097).read_to_string(&mut token).await?;
        if token.len() > 4096 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Self::hello(socket, token.trim(), client, role).await
    }

    async fn hello(socket: UnixStream, token: &str, client: &str, role: &str) -> io::Result<Self> {
        let mut channel = Self::new(socket);
        let mut hello = json!({
            "type":"hello","version":1,"token":token,"clientId":client,"role":role
        });
        if role == "stream" {
            hello["capabilities"] = json!([BINARY]);
        }
        let reply = channel.exchange(hello).await?;
        if reply["type"] != "hello" || reply["daemon"]["protocolVersion"] != 1 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        channel.binary = role == "stream"
            && reply["capabilities"]
                .as_array()
                .is_some_and(|caps| caps.iter().any(|cap| cap == BINARY));
        Ok(channel)
    }

    // Keep using the hello reader: a daemon may pipeline the first frame. Check
    // kind-specific stream_v2 limits before allocating any peer-sized buffer.
    async fn event(&mut self, id: &str) -> io::Result<Event> {
        loop {
            if !self.binary {
                let mut value = self.read().await?;
                if value["sessionId"] != id {
                    continue;
                }
                let body = match value["event"].as_str() {
                    Some("data") => match value["data"].take() {
                        Value::String(text) => Body::Data(text),
                        _ => return Err(invalid()),
                    },
                    Some("attached") => Body::Barrier(value),
                    _ => Body::Control(value),
                };
                return Ok(Event { seq: None, body });
            }
            let len = self.reader.read_u32().await? as usize;
            if len < 11 {
                return Err(invalid());
            }
            let kind = self.reader.read_u8().await?;
            let limit = match kind {
                1 => 1024 * 1024,
                2 => 256 * 1024,
                3 => 64 * 1024,
                _ => return Err(invalid()),
            };
            let sid_len = self.reader.read_u16().await? as usize;
            if sid_len > 128 || len < 11 + sid_len || len - 11 - sid_len > limit {
                return Err(invalid());
            }
            let seq = self.reader.read_u64().await?;
            let mut sid = [0; 128];
            self.reader.read_exact(&mut sid[..sid_len]).await?;
            let mut bytes = vec![0; len - 11 - sid_len];
            self.reader.read_exact(&mut bytes).await?;
            if &sid[..sid_len] != id.as_bytes() {
                continue;
            }
            let body = match kind {
                1 => Body::Data(String::from_utf8(bytes).map_err(|_| invalid())?),
                2 => Body::Control(serde_json::from_slice(&bytes)?),
                _ => Body::Barrier(serde_json::from_slice(&bytes)?),
            };
            return Ok(Event {
                seq: Some(seq),
                body,
            });
        }
    }

    async fn read(&mut self) -> io::Result<Value> {
        let mut buf = Vec::new();
        (&mut self.reader)
            .take(16 * 1024 * 1024 + 1)
            .read_until(b'\n', &mut buf)
            .await?;
        if buf.last() != Some(&b'\n') {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        Ok(serde_json::from_slice(&buf)?)
    }

    async fn exchange(&mut self, frame: Value) -> io::Result<Value> {
        let mut bytes = serde_json::to_vec(&frame)?;
        bytes.push(b'\n');
        self.reader.get_mut().write_all(&bytes).await?;
        let reply = self.read().await?;
        if reply["ok"] != true || reply["id"] != frame["id"] {
            return Err(io::Error::other("moshi-daemon rejected request"));
        }
        Ok(reply)
    }

    async fn request(&mut self, method: &str, payload: Value) -> io::Result<Value> {
        // Exactly one outstanding request per control socket.
        let mut reply = self
            .exchange(json!({"id":"1","type":method,"payload":payload}))
            .await?;
        Ok(reply["payload"].take())
    }
}

pub(super) struct Attachment {
    control: DaemonControl,
    events: Channel,
    initial: Snapshot,
}

struct Snapshot {
    ansi: String,
    text: Option<String>,
    size: (u16, u16),
    attachment: Option<String>,
    seq: Option<u64>,
    generation: Option<u64>,
}

impl Snapshot {
    fn matches(&self, event: &Event) -> bool {
        let Body::Barrier(marker) = &event.body else {
            return false;
        };
        self.attachment.as_deref() == marker["attachmentId"].as_str()
            && self.seq == event.seq
            && self.seq == marker["snapshotSeq"].as_u64()
            && self.generation == marker["generation"].as_u64()
    }
}

impl Target {
    pub async fn attach(&self, size: (u16, u16)) -> io::Result<Attachment> {
        timeout(Duration::from_secs(3), async {
            let client = random_id()?;
            let control = Channel::connect(&self.socket, &client, "control").await?;
            let events = Channel::connect(&self.socket, &client, "stream").await?;
            self.attach_channels(size, control, events).await
        })
        .await?
    }

    async fn attach_channels(
        &self,
        size: (u16, u16),
        control: Channel,
        mut events: Channel,
    ) -> io::Result<Attachment> {
        let mut control = DaemonControl {
            channel: control,
            id: self.id.clone(),
            binary: events.binary,
            size,
        };
        let initial = control.snapshot(Capture::Initial).await?;
        if initial.attachment.is_some() {
            while !initial.matches(&events.event(&self.id).await?) {}
        }
        control.apply(&Action::Resize(size)).await?;
        Ok(Attachment {
            control,
            events,
            initial,
        })
    }
}

enum Capture {
    Initial,
    Viewport,
    Screen,
}

enum RecoveryRequest {
    Gap,
    Viewport(u64, oneshot::Sender<Delta>),
    Screen(oneshot::Sender<io::Result<Value>>),
}

struct Recovery {
    snapshot: Option<Snapshot>,
    gap: bool,
    request: RecoveryRequest,
    deadline: Instant,
}

impl Recovery {
    fn publish(self, output: &watch::Sender<Output>) {
        let snapshot = self.snapshot.expect("matched attach barrier");
        output.send_modify(|out| {
            out.set_viewport(snapshot.ansi);
            match self.request {
                RecoveryRequest::Gap => {}
                RecoveryRequest::Viewport(cursor, reply) => {
                    if let Some(delta) = out.delta(cursor, true) {
                        let _ = reply.send(delta);
                    }
                }
                RecoveryRequest::Screen(reply) => {
                    let result = snapshot
                        .text
                        .as_deref()
                        .map(|text| out.screen_response(text, snapshot.size))
                        .ok_or_else(invalid);
                    let _ = reply.send(result);
                }
            }
        });
    }
}

impl Attachment {
    pub fn initialize(&mut self, out: &mut Output) {
        out.initialize_daemon(std::mem::take(&mut self.initial.ansi));
    }

    pub async fn run(
        mut self,
        mut input: mpsc::Receiver<Request>,
        output: &watch::Sender<Output>,
    ) -> io::Result<(i32, Option<String>)> {
        let id = self.control.id.clone();
        let mut last_seq = self.initial.seq;
        let mut pending: Option<Recovery> = None;
        loop {
            // Never cancel an in-progress read_exact/read_until when a write,
            // resize, or late mobile subscriber arrives on the other socket.
            let mut next = std::pin::pin!(self.events.event(&id));
            let event = loop {
                let deadline = pending.as_ref().map_or_else(Instant::now, |r| r.deadline);
                tokio::select! {
                    event = &mut next => break event?,
                    _ = sleep_until(deadline), if pending.is_some() => return Err(io::ErrorKind::TimedOut.into()),
                    request = input.recv(), if pending.is_none() => match request {
                        None => return Ok((-1, None)),
                        Some(Request::Input(action, reply)) => {
                            apply_input(&mut self.control, output, action, reply).await?;
                        }
                        Some(Request::Screen(reply)) => {
                            if !reply.is_closed() {
                                pending = self.control.recover(output, RecoveryRequest::Screen(reply)).await?;
                            }
                        }
                        Some(Request::Viewport(cursor, reply)) => {
                            if !reply.is_closed() {
                                let cached = output.borrow().delta(cursor, true);
                                if let Some(delta) = cached {
                                    let _ = reply.send(delta);
                                } else {
                                    pending = self.control.recover(output, RecoveryRequest::Viewport(cursor, reply)).await?;
                                }
                            }
                        }
                    },
                }
            };

            if let Some(snapshot) = pending.as_ref().and_then(|r| r.snapshot.as_ref())
                && snapshot.matches(&event)
            {
                last_seq = event.seq;
                pending.take().unwrap().publish(output);
                continue;
            }
            // Coalesced data reports the final sequence in the batch. Only an
            // explicit dataGap means bytes were dropped; jumps alone are normal.
            if event.seq.is_some() && event.seq <= last_seq {
                continue;
            }
            last_seq = event.seq;
            match event.body {
                Body::Data(data) => {
                    if !pending.as_ref().is_some_and(|r| r.gap) {
                        output.send_modify(|out| out.push_text(data));
                    }
                }
                Body::Control(value) => match value["event"].as_str() {
                    Some("exit") => {
                        // The final cut is carried by the ordered exit event.
                        // A legacy or oversized cut must never hide the code.
                        let code = value["exitCode"].as_i64().unwrap_or(-1) as i32;
                        let viewport = mobile_ansi(&value["finalViewport"], self.control.size).ok();
                        return Ok((code, viewport));
                    }
                    Some("closed") => return Ok((-1, None)),
                    Some("dataGap") => {
                        output.send_modify(Output::invalidate_history);
                        if let Some(recovery) = &mut pending {
                            recovery.gap = true;
                        } else {
                            pending = self.control.recover(output, RecoveryRequest::Gap).await?;
                        }
                    }
                    _ => {}
                },
                Body::Barrier(_) => {}
            }
        }
    }
}

struct DaemonControl {
    channel: Channel,
    id: String,
    binary: bool,
    size: (u16, u16),
}

fn snapshot_size(snapshot: &Value) -> Option<(u16, u16)> {
    Some((
        snapshot["cols"].as_u64()?.try_into().ok()?,
        snapshot["rows"].as_u64()?.try_into().ok()?,
    ))
}

fn render(ansi: &str, size: (u16, u16)) -> io::Result<AuthorityScreen> {
    let mut screen = AuthorityScreen::new(size.0, size.1, 0).map_err(|_| invalid())?;
    screen.feed(ansi.as_bytes());
    Ok(screen)
}

// The daemon's JSON budget is larger than a complete mobile reset frame.
// Remove the saved grid first. Normal-buffer scrollback can also be embedded
// in snapshotAnsi itself, so rebuild only its visible rows on that slow path.
fn mobile_ansi(snapshot: &Value, size: (u16, u16)) -> io::Result<String> {
    let history = snapshot["scrollbackAnsi"].as_str().unwrap_or_default();
    let modes = snapshot["rehydrateSequences"].as_str().unwrap_or_default();
    let grid = snapshot["snapshotAnsi"].as_str().ok_or_else(invalid)?;
    let tail = snapshot["pendingEscapeTailAnsi"]
        .as_str()
        .unwrap_or_default();
    let active_len = modes.len() + grid.len() + tail.len();
    if active_len + history.len() <= MAX_PAYLOAD {
        return Ok([history, modes, grid, tail].concat());
    }
    if active_len <= MAX_PAYLOAD {
        return Ok([modes, grid, tail].concat());
    }
    let screen = render(&[modes, grid].concat(), size)?;
    let mut styled = screen.snapshot_ansi(0);
    if styled.len() + tail.len() <= MAX_PAYLOAD {
        styled.push_str(tail);
        return Ok(styled);
    }

    // Dense true-colour cells may still be too large. Only the plain text
    // can be shortened. Keep complete mode, cursor and pending escape bytes.
    let (x, y) = screen.cursor();
    let cursor = format!("\x1b[{};{}H", y + 1, x + 1);
    let prefix = "\x1bc";
    let budget = MAX_PAYLOAD
        .checked_sub(prefix.len() + modes.len() + cursor.len() + tail.len())
        .ok_or_else(invalid)?;
    let mut text = screen.screen_text(0).replace('\n', "\r\n");
    text.truncate(text.floor_char_boundary(budget));
    Ok([prefix, modes, &text, &cursor, tail].concat())
}

impl DaemonControl {
    async fn snapshot(&mut self, capture: Capture) -> io::Result<Snapshot> {
        let initial = matches!(capture, Capture::Initial);
        let screen = matches!(capture, Capture::Screen);
        let mut payload = json!({"id":self.id,"scrollbackRows":if initial { 100 } else { 0 },
            "finalViewport":true});
        if screen {
            payload["screenText"] = json!(true);
        }
        if self.binary || !initial {
            payload["attachmentId"] = json!(random_id()?);
        }
        let attached = self.channel.request("attach", payload.clone()).await?;
        let attachment = attached["attachmentId"].as_str().map(str::to_owned);
        let seq = attached["snapshotSeq"].as_u64();
        let generation = attached["generation"].as_u64();
        if self.binary && (attachment.is_none() || seq.is_none() || generation.is_none())
            || attachment.is_some() && attached["attachmentId"] != payload["attachmentId"]
        {
            return Err(invalid());
        }
        let snapshot = &attached["snapshot"];
        let size = snapshot_size(snapshot).unwrap_or(self.size);
        let ansi = mobile_ansi(snapshot, size)?;
        let text = if screen {
            // A marker is essential to pair text and cursor. Older daemons
            // can omit screenText, in which case render that same cut once.
            if attachment.is_none() {
                return Err(io::ErrorKind::Unsupported.into());
            }
            Some(match attached["screenText"].as_str() {
                Some(text) => text.to_owned(),
                None => render(&ansi, size)?.screen_text(0),
            })
        } else {
            None
        };
        Ok(Snapshot {
            ansi,
            text,
            size,
            attachment,
            seq,
            generation,
        })
    }

    async fn recover(
        &mut self,
        output: &watch::Sender<Output>,
        request: RecoveryRequest,
    ) -> io::Result<Option<Recovery>> {
        let capture = match request {
            RecoveryRequest::Screen(_) => Capture::Screen,
            _ => Capture::Viewport,
        };
        let snapshot = match timeout(REQUEST_TIMEOUT, self.snapshot(capture)).await? {
            Ok(snapshot) => Some(snapshot),
            Err(err) => {
                if let RecoveryRequest::Screen(reply) = request {
                    let _ = reply.send(Err(err));
                    return Ok(None);
                }
                // The session can disappear from the control registry while
                // its exit is still queued on the other socket. Drain that
                // stream up to the same deadline before declaring failure.
                None
            }
        };
        let markerless = snapshot.as_ref().is_some_and(|s| s.attachment.is_none());
        let recovery = Recovery {
            snapshot,
            gap: matches!(request, RecoveryRequest::Gap),
            request,
            deadline: Instant::now() + REQUEST_TIMEOUT,
        };
        if markerless {
            // Legacy NDJSON without attach markers resumes on the attach reply.
            recovery.publish(output);
            Ok(None)
        } else {
            Ok(Some(recovery))
        }
    }
}

impl Control for DaemonControl {
    async fn apply(&mut self, action: &Action) -> io::Result<()> {
        match action {
            Action::Resize((cols, rows)) => {
                self.channel
                    .request("resize", json!({"id":self.id,"cols":cols,"rows":rows}))
                    .await?;
                self.size = (*cols, *rows);
            }
            Action::Write(data) => {
                let reply = self
                    .channel
                    .request("write", json!({"id":self.id,"data":data}))
                    .await?;
                if reply["written"] != true {
                    return Err(io::ErrorKind::WriteZero.into());
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::super::terminal::{Backend, Terminal};
    use super::*;
    use elo_mobile::terminal_stream::{FrameKind, TerminalFrame};

    async fn reply(stream: &mut Channel, frame: Value) {
        stream
            .reader
            .get_mut()
            .write_all(format!("{frame}\n").as_bytes())
            .await
            .unwrap();
    }

    async fn binary(stream: &mut UnixStream, kind: u8, seq: u64, payload: &[u8]) {
        stream.write_u32((15 + payload.len()) as u32).await.unwrap();
        stream.write_u8(kind).await.unwrap();
        stream.write_u16(4).await.unwrap();
        stream.write_u64(seq).await.unwrap();
        stream.write_all(b"term").await.unwrap();
        stream.write_all(payload).await.unwrap();
    }

    async fn attach_reply(peer: &mut Channel, stream: &mut UnixStream, seq: u64, ansi: &str) {
        let request = peer.read().await.unwrap();
        assert_eq!(request["type"], "attach");
        assert_eq!(request["payload"]["finalViewport"], true);
        assert_eq!(
            request["payload"]["scrollbackRows"],
            if seq == 2 { 100 } else { 0 }
        );
        let marker = json!({"attachmentId":request["payload"]["attachmentId"],"snapshotSeq":seq,"generation":42});
        let mut payload = marker.clone();
        payload["snapshot"] = json!({"snapshotAnsi":ansi});
        reply(
            peer,
            json!({"id":request["id"],"ok":true,"payload":payload}),
        )
        .await;
        binary(stream, 3, seq, marker.to_string().as_bytes()).await;
    }

    async fn binary_terminal(initial: &str) -> (Terminal, Channel, UnixStream) {
        let (control, peer) = UnixStream::pair().unwrap();
        let (events, stream) = UnixStream::pair().unwrap();
        let mut peer = Channel::new(peer);
        let mut stream = Channel::new(stream);
        let target = Target {
            session: Value::Null,
            socket: PathBuf::new(),
            id: "term".into(),
        };
        let (attached, ()) = tokio::join!(
            async {
                let events = Channel::hello(events, "token", "client", "stream")
                    .await
                    .unwrap();
                target
                    .attach_channels((80, 24), Channel::new(control), events)
                    .await
                    .unwrap()
            },
            async {
                let hello = stream.read().await.unwrap();
                assert_eq!(hello["capabilities"], json!([BINARY]));
                reply(&mut stream, json!({"type":"hello","ok":true,"daemon":{"protocolVersion":1},"capabilities":[BINARY]})).await;
                binary(stream.reader.get_mut(), 1, 1, b"before-cut").await;
                attach_reply(&mut peer, stream.reader.get_mut(), 2, initial).await;
                let request = peer.read().await.unwrap();
                assert_eq!(request["type"], "resize");
                reply(
                    &mut peer,
                    json!({"id":request["id"],"ok":true,"payload":{"resized":true}}),
                )
                .await;
            }
        );
        let term = Terminal::start(
            "id".into(),
            "dev".into(),
            "src".into(),
            "moshi-daemon",
            (80, 24),
            Backend::Daemon(attached),
        )
        .unwrap();
        (term, peer, stream.reader.into_inner())
    }

    #[tokio::test]
    async fn binary_stream_recovers_both_gap_types_at_the_matching_attach_barrier() {
        timeout(Duration::from_secs(5), async {
            let (term, mut peer, mut stream) = binary_terminal("start").await;
            let stream = &mut stream;
            let mut strict = term.subscribe(0, false).unwrap().frames;
            assert_eq!(strict.recv().await.unwrap().payload, b"start");
            binary(stream, 1, 5, "合并".as_bytes()).await;
            binary(stream, 1, 5, b"duplicate").await;
            assert_eq!(strict.recv().await.unwrap().payload, "合并".as_bytes());
            // Overflow replay history. A strict subscriber sends no attach request.
            binary(stream, 1, 6, &vec![b'x'; 300_000]).await;
            let error = strict.recv().await.unwrap();
            assert_eq!(error.kind, FrameKind::GapError);
            assert!(error.payload.is_empty());
            let poll = json!({"cursor":0});
            let (a, b, ()) = tokio::join!(
                term.clone().poll(&poll),
                term.clone().poll(&poll),
                attach_reply(&mut peer, stream, 7, "viewport")
            );
            let a = a.unwrap();
            assert_eq!(a, b.unwrap());
            assert_eq!(a["data"], "viewport");
            assert_eq!(a["reset"], true);
            assert_eq!(a["cursor"], error.cursor);
            let mut resumed = term.subscribe(error.cursor, true).unwrap().frames;
            binary(stream, 2, 8, br#"{"event":"dataGap","sessionId":"term"}"#).await;
            binary(stream, 1, 9, b"discarded").await;
            attach_reply(&mut peer, stream, 10, "recovered").await;
            let reset = resumed.recv().await.unwrap();
            assert_eq!(reset.kind, FrameKind::Reset);
            assert_eq!(reset.payload, b"recovered");
            binary(stream, 1, 10, b"covered").await;
            binary(stream, 1, 11, b"live").await;
            let next = resumed.recv().await.unwrap();
            assert_eq!(next.kind, FrameKind::Data);
            assert_eq!(next.payload, b"live");
            binary(
                stream,
                2,
                12,
                br#"{"event":"exit","sessionId":"term","exitCode":7}"#,
            )
            .await;
            assert_eq!(
                resumed.recv().await.unwrap(),
                elo_mobile::terminal_stream::TerminalFrame::exit(next.cursor, 7)
            );
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn screen_text_waits_for_the_matching_cut_and_preserves_later_data() {
        timeout(Duration::from_secs(5), async {
            let (term, mut peer, mut stream) = binary_terminal("start").await;
            let (screen, ()) = tokio::join!(term.screen(), async {
                let request = peer.read().await.unwrap();
                assert_eq!(request["type"], "attach");
                assert_eq!(request["payload"]["screenText"], true);
                assert_eq!(request["payload"]["scrollbackRows"], 0);
                let marker = json!({"attachmentId":request["payload"]["attachmentId"],"snapshotSeq":5,"generation":42});
                let mut payload = marker.clone();
                payload["snapshot"] = json!({"snapshotAnsi":"startbefore","cols":90,"rows":30});
                payload["screenText"] = json!("authority");
                reply(&mut peer, json!({"id":request["id"],"ok":true,"payload":payload})).await;
                binary(&mut stream, 1, 4, b"before").await;
                binary(&mut stream, 3, 5, marker.to_string().as_bytes()).await;
                binary(&mut stream, 1, 6, b"after").await;
            });
            let screen = screen.unwrap();
            assert_eq!(screen, json!({"ok":true,"text":"authority","cursor":2,"columns":90,"rows":30}));
            let next = term.clone().poll(&json!({"cursor":screen["cursor"]})).await.unwrap();
            assert_eq!(next["data"], "after");
        }).await.unwrap();
    }

    #[tokio::test]
    async fn final_viewport_survives_an_overflow_and_a_racing_rejected_attach() {
        timeout(Duration::from_secs(5), async {
            let (term, mut peer, mut stream) = binary_terminal("start").await;
            let mut strict = term.subscribe(0, false).unwrap().frames;
            assert_eq!(strict.recv().await.unwrap().payload, b"start");
            binary(&mut stream, 1, 3, &vec![b'x'; 300_000]).await;
            let gap = strict.recv().await.unwrap();
            assert_eq!(gap.kind, FrameKind::GapError);
            let input = json!({"cursor":0});
            let (poll, ()) = tokio::join!(term.clone().poll(&input), async {
                let request = peer.read().await.unwrap();
                assert_eq!(request["type"], "attach");
                reply(&mut peer, json!({"id":request["id"],"ok":false})).await;
                binary(
                    &mut stream,
                    2,
                    4,
                    br#"{"event":"exit","exitCode":17,"finalViewport":{"snapshotAnsi":"final"}}"#,
                )
                .await;
            });
            let poll = poll.unwrap();
            assert_eq!(poll["reset"], true);
            assert_eq!(poll["data"], "final");
            assert_eq!(poll["exitCode"], 17);
            assert_eq!(poll["cursor"], gap.cursor);
            assert_eq!(term.clone().poll(&input).await.unwrap(), poll);
            let mut frames = term.subscribe(0, true).unwrap().frames;
            let reset = frames.recv().await.unwrap();
            assert_eq!(reset.kind, FrameKind::Reset);
            assert_eq!(reset.payload, b"final");
            assert_eq!(
                frames.recv().await.unwrap(),
                TerminalFrame::exit(reset.cursor, 17)
            );
            assert!(frames.recv().await.is_none());
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn legacy_exit_without_a_final_cut_reports_an_unrecoverable_gap_and_exit() {
        timeout(Duration::from_secs(5), async {
            let (term, mut peer, mut stream) = binary_terminal("start").await;
            binary(&mut stream, 2, 3, br#"{"event":"dataGap"}"#).await;
            let request = peer.read().await.unwrap();
            reply(&mut peer, json!({"id":request["id"],"ok":false})).await;
            binary(&mut stream, 2, 4, br#"{"event":"exit","exitCode":5}"#).await;
            let mut frames = term.subscribe(1, true).unwrap().frames;
            let gap = frames.recv().await.unwrap();
            assert_eq!(gap.kind, FrameKind::GapError);
            assert_eq!(
                frames.recv().await.unwrap(),
                TerminalFrame::exit(gap.cursor, 5)
            );
            let poll = term.poll(&json!({"cursor":0})).await.unwrap();
            assert_eq!(poll["gap"], true);
            assert_eq!(poll["data"], "");
            assert_eq!(poll["exitCode"], 5);
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn large_initial_and_gap_snapshots_recover_inside_a_single_mobile_frame() {
        timeout(Duration::from_secs(10), async {
            let large = format!("{}hello", "\x1b[0m".repeat(MAX_PAYLOAD / 4));
            let (term, mut peer, mut stream) = binary_terminal(&large).await;
            let mut frames = term.subscribe(0, true).unwrap().frames;
            let initial = frames.recv().await.unwrap();
            assert!(initial.encode().is_ok());
            assert!(
                String::from_utf8(initial.payload)
                    .unwrap()
                    .contains("hello")
            );
            binary(&mut stream, 2, 3, br#"{"event":"dataGap"}"#).await;
            attach_reply(&mut peer, &mut stream, 4, &large).await;
            let reset = frames.recv().await.unwrap();
            assert_eq!(reset.kind, FrameKind::Reset);
            assert!(reset.encode().is_ok());
            assert!(String::from_utf8(reset.payload).unwrap().contains("hello"));
            binary(&mut stream, 1, 5, b"later").await;
            assert_eq!(frames.recv().await.unwrap().payload, b"later");
        })
        .await
        .unwrap();
    }

    #[test]
    fn oversized_history_and_dense_colour_preserve_visible_text_and_the_pending_escape() {
        let modes = "\x1b[?2004h";
        let tail = "\x1b[38;";
        let mut snapshot = json!({
            "scrollbackAnsi":"x".repeat(MAX_PAYLOAD),
            "rehydrateSequences":modes,
            "snapshotAnsi":"now",
            "pendingEscapeTailAnsi":tail
        });
        assert_eq!(
            mobile_ansi(&snapshot, (80, 24)).unwrap(),
            format!("{modes}now{tail}")
        );
        snapshot["snapshotAnsi"] =
            json!("\x1b[38;2;255;110;100mA\x1b[38;2;110;255;100mB".repeat(60_000));
        let ansi = mobile_ansi(&snapshot, (500, 240)).unwrap();
        assert!(ansi.len() <= MAX_PAYLOAD);
        assert!(ansi.starts_with("\x1bc"));
        assert!(ansi.ends_with(tail));
        assert_eq!(
            render(&ansi, (500, 240)).unwrap().screen_text(0),
            vec!["AB".repeat(250); 240].join("\n")
        );
    }

    #[tokio::test]
    async fn binary_length_is_checked_before_allocating_or_reading_a_payload() {
        let (events, mut stream) = UnixStream::pair().unwrap();
        let mut events = Channel::new(events);
        events.binary = true;
        stream.write_u32(u32::MAX).await.unwrap();
        stream.write_u8(1).await.unwrap();
        stream.write_u16(4).await.unwrap();
        assert!(
            matches!(events.event("term").await, Err(err) if err.kind() == io::ErrorKind::InvalidData)
        );
    }

    #[tokio::test]
    async fn daemon_control_and_stream_share_a_client_and_replay_live_output() {
        let (control, peer) = UnixStream::pair().unwrap();
        let (events, stream) = UnixStream::pair().unwrap();
        let server = tokio::spawn(async move {
            let mut peer = Channel::new(peer);
            let mut stream = Channel::new(stream);
            for (role, socket) in [("control", &mut peer), ("stream", &mut stream)] {
                let hello = socket.read().await.unwrap();
                assert_eq!(hello["role"], role);
                assert_eq!(hello["clientId"], "same");
                assert_eq!(hello["token"], "private");
                reply(
                    socket,
                    json!({"type":"hello","ok":true,"daemon":{"protocolVersion":1}}),
                )
                .await;
            }
            for (method, result) in [
                ("attach", json!({"snapshot":{"snapshotAnsi":"before"}})),
                ("resize", json!({"resized":true})),
                ("write", json!({"written":true})),
            ] {
                let request = peer.read().await.unwrap();
                assert_eq!(request["type"], method);
                assert_eq!(request["payload"]["id"], "term");
                if method == "write" {
                    assert_eq!(request["payload"]["data"], "test");
                }
                reply(
                    &mut peer,
                    json!({"id":request["id"],"ok":true,"payload":result}),
                )
                .await;
            }
            reply(
                &mut stream,
                json!({"type":"event","event":"data","sessionId":"term","data":"after"}),
            )
            .await;
            let request = peer.read().await.unwrap();
            assert_eq!(request["type"], "attach");
            assert_eq!(request["payload"]["screenText"], true);
            reply(&mut peer, json!({"id":request["id"],"ok":false})).await;
            reply(
                &mut stream,
                json!({"event":"data","sessionId":"term","data":"still live"}),
            )
            .await;
            // A v1 peer can support attach markers without either the binary
            // sequence header or the optional screenText response field.
            let request = peer.read().await.unwrap();
            assert_eq!(request["type"], "attach");
            let marker = &request["payload"]["attachmentId"];
            reply(
                &mut peer,
                json!({"id":request["id"],"ok":true,"payload":{
                    "attachmentId":marker,"snapshot":{"snapshotAnsi":"beforeafterstill live"}
                }}),
            )
            .await;
            reply(
                &mut stream,
                json!({"event":"attached","sessionId":"term","attachmentId":marker}),
            )
            .await;
            // Closing an attachment must disconnect the client, never send kill.
            assert!(peer.read().await.is_err());
        });
        timeout(Duration::from_secs(3), async {
            let control = Channel::hello(control, "private", "same", "control")
                .await
                .unwrap();
            let events = Channel::hello(events, "private", "same", "stream")
                .await
                .unwrap();
            let target = Target {
                session: Value::Null,
                socket: PathBuf::new(),
                id: "term".into(),
            };
            let attach = target
                .attach_channels((80, 24), control, events)
                .await
                .unwrap();
            let term = Terminal::start(
                "id".into(),
                "device".into(),
                "source".into(),
                "moshi-daemon",
                (80, 24),
                Backend::Daemon(attach),
            )
            .unwrap();
            term.send(Action::Write("test".into())).await.unwrap();
            let mut frames = term.subscribe(0, true).unwrap().frames;
            let mut output = Vec::new();
            while output.len() < "beforeafter".len() {
                output.extend(frames.recv().await.unwrap().payload);
            }
            assert_eq!(output, b"beforeafter");
            assert!(term.screen().await.is_err());
            assert_eq!(frames.recv().await.unwrap().payload, b"still live");
            let screen = term.screen().await.unwrap();
            assert_eq!(screen["text"], "beforeafterstill live");
            assert_eq!(screen["cursor"], 3);
            term.close();
            server.await.unwrap();
        })
        .await
        .unwrap();
    }
}
