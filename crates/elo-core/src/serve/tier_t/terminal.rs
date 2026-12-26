use std::collections::VecDeque;
use std::io;
use std::time::Duration;

use elo_mobile::handlers::TerminalSubscription;
use elo_mobile::terminal_stream::{FrameKind, MAX_PAYLOAD, TerminalFrame};
use elo_protocol::error::{CoreError, CoreResult};
use elo_terminal_delivery::AuthorityScreen;
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::AbortHandle;
use tokio::time::timeout;

use super::{daemon, io_error, missing, pty};

pub(super) enum Backend {
    Pty(pty::Pty),
    Daemon(daemon::Attachment),
}

pub(super) enum Action {
    Write(String),
    Resize((u16, u16)),
}

pub(super) enum Request {
    Input(Action, oneshot::Sender<io::Result<()>>),
    Screen(oneshot::Sender<io::Result<Value>>),
    Viewport(u64, oneshot::Sender<Delta>),
}

pub(super) trait Control {
    async fn apply(&mut self, action: &Action) -> io::Result<()>;
}

pub(super) async fn apply_input(
    control: &mut impl Control,
    output: &watch::Sender<Output>,
    action: Action,
    reply: oneshot::Sender<io::Result<()>>,
) -> io::Result<()> {
    if reply.is_closed() {
        return Ok(());
    }
    let result = timeout(Duration::from_secs(5), control.apply(&action)).await?;
    if result.is_ok()
        && let Action::Resize(size) = action
    {
        output.send_modify(|out| {
            if out.size != size {
                out.size = size;
                out.viewport = None;
                if let Some(screen) = &mut out.screen {
                    let _ = screen.resize(size.0, size.1);
                }
            }
        });
    }
    let failed = result.is_err();
    let _ = reply.send(result);
    if failed {
        return Err(io::Error::other("terminal input failed"));
    }
    Ok(())
}

pub(super) async fn process_input(
    mut control: impl Control,
    mut input: mpsc::Receiver<Request>,
    output: &watch::Sender<Output>,
) -> io::Result<i32> {
    while let Some(Request::Input(action, reply)) = input.recv().await {
        apply_input(&mut control, output, action, reply).await?;
    }
    Ok(-1)
}

const HISTORY_BYTES: usize = 256 * 1024;
const HISTORY_CHUNKS: usize = 4096;

// Cursor counts complete UTF-8 chunks, independently of daemon stream sequences.
// Only a PTY owned here needs a VT parser. Daemon sessions retain a viewport
// at one cursor plus bounded UTF-8 deltas, never a second terminal grid.
pub(super) struct Output {
    screen: Option<Box<AuthorityScreen>>,
    size: (u16, u16),
    viewport: Option<(u64, String)>,
    chunks: VecDeque<String>,
    bytes: usize,
    cursor: u64,
    exit: Option<i32>,
}

pub(super) struct Delta {
    data: String,
    reset: bool,
    gap: bool,
    cursor: u64,
    exit: Option<i32>,
}

impl Delta {
    fn json(self) -> Value {
        let mut result = json!({"cursor":self.cursor,"data":self.data,"exitCode":self.exit,"reset":self.reset,"truncated":self.reset});
        if self.gap {
            result["gap"] = json!(true);
        }
        result
    }

    fn frame(self, resync: bool) -> TerminalFrame {
        let kind = match (self.reset, resync && !self.gap) {
            (false, _) => FrameKind::Data,
            (true, true) => FrameKind::Reset,
            (true, false) => FrameKind::GapError,
        };
        TerminalFrame {
            kind,
            cursor: self.cursor,
            truncated: kind == FrameKind::Reset,
            payload: self.data.into_bytes(),
        }
    }
}

impl Output {
    fn new(size: (u16, u16), local: bool) -> CoreResult<Self> {
        Ok(Self {
            screen: if local {
                Some(Box::new(AuthorityScreen::new(size.0, size.1, 200)?))
            } else {
                None
            },
            size,
            viewport: None,
            chunks: VecDeque::new(),
            bytes: 0,
            cursor: 0,
            exit: None,
        })
    }

    pub(super) fn push(&mut self, bytes: &[u8]) {
        let text = self.screen.as_mut().expect("local PTY").feed(bytes).text;
        self.push_text(text);
    }

    pub(super) fn initialize_daemon(&mut self, ansi: String) {
        if ansi.len() > HISTORY_BYTES {
            self.invalidate_history();
            self.set_viewport(ansi);
        } else {
            self.push_text(ansi);
        }
    }

    pub(super) fn push_text(&mut self, text: String) {
        if text.is_empty() {
            return;
        }
        self.cursor += 1;
        self.bytes += text.len();
        self.chunks.push_back(text);
        while self.bytes > HISTORY_BYTES || self.chunks.len() > HISTORY_CHUNKS {
            self.bytes -= self.chunks.pop_front().unwrap().len();
        }
        if self
            .viewport
            .as_ref()
            .is_some_and(|(cut, _)| self.cursor - cut > self.chunks.len() as u64)
        {
            self.viewport = None;
        }
    }

    // Invalidate immediately, even if the daemon exits before it can answer
    // the new attach. An ordinary subscriber recovery leaves deltas intact.
    pub(super) fn invalidate_history(&mut self) {
        self.chunks.clear();
        self.bytes = 0;
        self.viewport = None;
        self.cursor += 1;
    }

    pub(super) fn set_viewport(&mut self, ansi: String) {
        self.viewport = Some((self.cursor, ansi));
    }

    pub(super) fn screen_response(&self, text: &str, size: (u16, u16)) -> Value {
        json!({"ok":true, "cursor":self.cursor, "text":text,
            "columns":size.0, "rows":size.1})
    }

    // None means a daemon viewport is required. Strict subscribers take the
    // empty GapError branch before any rendering, IPC or payload allocation.
    pub(super) fn delta(&self, cursor: u64, resync: bool) -> Option<Delta> {
        let count = self.cursor.checked_sub(cursor)?;
        let reset = count > self.chunks.len() as u64;
        let data = self.replay(count, reset, resync);
        // With no authority left to ask, report the lost cut explicitly.
        if data.is_none() && self.exit.is_none() {
            return None;
        }
        Some(Delta {
            gap: data.is_none(),
            data: data.unwrap_or_default(),
            reset,
            cursor: self.cursor,
            exit: self.exit,
        })
    }

    fn replay(&self, count: u64, reset: bool, resync: bool) -> Option<String> {
        let (mut data, replay) = if !reset {
            (String::new(), count)
        } else if !resync {
            (String::new(), 0)
        } else if let Some(screen) = &self.screen {
            let mut ansi = screen.snapshot_ansi(0);
            if ansi.len() > MAX_PAYLOAD {
                // Pathologically dense cell styling can exceed the mobile wire
                // limit. Preserve the visible text without splitting an escape.
                ansi = format!("\x1bc{}", screen.screen_text(0).replace('\n', "\r\n"));
                ansi.truncate(ansi.floor_char_boundary(MAX_PAYLOAD));
            }
            (ansi, 0)
        } else {
            let (cut, viewport) = self.viewport.as_ref()?;
            (viewport.clone(), self.cursor - cut)
        };
        for chunk in self.chunks.range(self.chunks.len() - replay as usize..) {
            if data.len() + chunk.len() > MAX_PAYLOAD {
                return None;
            }
            data.push_str(chunk);
        }
        Some(data)
    }
}

#[derive(Clone)]
pub(super) struct Terminal {
    pub owner: String,
    pub source: String,
    pub id: String,
    pub transport: &'static str,
    input: mpsc::Sender<Request>,
    output: watch::Receiver<Output>,
    task: AbortHandle,
}

impl Terminal {
    pub fn start(
        id: String,
        owner: String,
        source: String,
        transport: &'static str,
        (cols, rows): (u16, u16),
        backend: Backend,
    ) -> CoreResult<Self> {
        let (input, requests) = mpsc::channel(16);
        let mut backend = backend;
        let mut state = Output::new((cols, rows), matches!(backend, Backend::Pty(_)))?;
        if let Backend::Daemon(daemon) = &mut backend {
            daemon.initialize(&mut state);
        }
        let (tx, output) = watch::channel(state);
        let task = tokio::spawn(async move {
            let (status, viewport) = match backend {
                Backend::Pty(pty) => pty.run(requests, &tx).await.map(|code| (code, None)),
                Backend::Daemon(daemon) => daemon.run(requests, &tx).await,
            }
            .unwrap_or((-1, None));
            tx.send_modify(|out| {
                if let Some(ansi) = viewport {
                    out.set_viewport(ansi);
                }
                out.exit = Some(status);
            });
        })
        .abort_handle();
        Ok(Self {
            id,
            owner,
            source,
            transport,
            input,
            output,
            task,
        })
    }

    pub fn live(&self) -> bool {
        !self.task.is_finished()
    }

    pub fn close(&self) {
        self.task.abort();
    }

    pub async fn opened(&self, input: &Value, reused: bool) -> CoreResult<Value> {
        let current = self.output.borrow().cursor;
        let cursor = input["lastCursor"]
            .as_u64()
            .filter(|&cursor| reused && input["generation"] == self.id && cursor <= current);
        let mut result = json!({
            "connectionId":self.id, "transport":self.transport, "sessionID":self.source,
            "generation":self.id, "resumed":cursor.is_some()
        });
        if let Some(attachment) = input["attachmentId"].as_str().filter(|s| s.len() <= 128) {
            result["attachmentId"] = json!(attachment);
        }
        if reused || input["initialOutput"] == 1 {
            result["initialOutput"] = self.delta(cursor.unwrap_or(0), true).await?.json();
        }
        Ok(result)
    }

    async fn delta(&self, cursor: u64, resync: bool) -> CoreResult<Delta> {
        {
            let out = self.output.borrow();
            if cursor > out.cursor {
                return Err(CoreError::invalid_argument("invalid terminal cursor"));
            }
            if let Some(delta) = out.delta(cursor, resync) {
                return Ok(delta);
            }
        }
        let (reply, done) = oneshot::channel();
        if self
            .input
            .send(Request::Viewport(cursor, reply))
            .await
            .is_ok()
            && let Ok(delta) = done.await
        {
            return Ok(delta);
        }
        // The attachment drops in-flight and queued requests just before
        // publishing its last viewport and exit code in one watch update.
        let mut output = self.output.clone();
        let ended = output
            .wait_for(|out| out.exit.is_some())
            .await
            .map_err(|_| missing())?;
        ended.delta(cursor, resync).ok_or_else(missing)
    }

    pub async fn screen(&self) -> CoreResult<Value> {
        {
            let out = self.output.borrow();
            if let Some(screen) = &out.screen {
                return Ok(out.screen_response(&screen.screen_text(0), out.size));
            }
        }
        let (reply, done) = oneshot::channel();
        self.input
            .send(Request::Screen(reply))
            .await
            .map_err(|_| missing())?;
        done.await.map_err(|_| missing())?.map_err(io_error)
    }

    pub async fn send(&self, action: Action) -> CoreResult<()> {
        let (reply, done) = oneshot::channel();
        self.input
            .send(Request::Input(action, reply))
            .await
            .map_err(|_| missing())?;
        done.await.map_err(|_| missing())?.map_err(io_error)
    }

    pub async fn poll(mut self, input: &Value) -> CoreResult<Value> {
        let cursor = input["cursor"]
            .as_u64()
            .ok_or_else(|| CoreError::invalid_argument("invalid terminal cursor"))?;
        if input["immediate"] != 1 && input["immediate"] != true {
            let _ = timeout(
                Duration::from_secs(20),
                self.output
                    .wait_for(|out| out.cursor != cursor || out.exit.is_some()),
            )
            .await;
        }
        Ok(self.delta(cursor, true).await?.json())
    }

    pub fn subscribe(&self, mut cursor: u64, resync: bool) -> CoreResult<TerminalSubscription> {
        let mut output = self.output.clone();
        if cursor > output.borrow().cursor {
            return Err(CoreError::invalid_argument("invalid terminal cursor"));
        }
        let initial_cursor = cursor;
        let (tx, frames) = mpsc::channel(2);
        let terminal = self.clone();
        tokio::spawn(async move {
            loop {
                let (current, exit) = {
                    let state = output.borrow_and_update();
                    (state.cursor, state.exit)
                };
                let mut final_gap = None;
                let frame = if current == cursor {
                    exit.map(|code| TerminalFrame::exit(cursor, code))
                } else {
                    match terminal.delta(cursor, resync).await {
                        Ok(delta) => {
                            if delta.reset && (delta.gap || !resync) {
                                final_gap = delta.exit;
                            }
                            Some(delta.frame(resync))
                        }
                        Err(_) => break,
                    }
                };
                if let Some(frame) = frame {
                    cursor = frame.cursor;
                    let last = matches!(frame.kind, FrameKind::GapError | FrameKind::Exit);
                    if tx.send(frame).await.is_err() {
                        break;
                    }
                    if let Some(code) = final_gap {
                        let _ = tx.send(TerminalFrame::exit(cursor, code)).await;
                    }
                    if last {
                        break;
                    }
                } else {
                    tokio::select! {
                        _ = tx.closed() => break,
                        changed = output.changed() => if changed.is_err() { break; },
                    }
                }
            }
        });
        Ok(TerminalSubscription {
            initial_cursor,
            frames,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounded_history_handles_strict_gaps_and_replays_from_a_daemon_viewport() {
        let mut out = Output::new((80, 24), false).unwrap();
        assert!(out.screen.is_none());
        for _ in 0..=HISTORY_CHUNKS {
            out.push_text("x".into());
        }
        assert_eq!(out.chunks.len(), HISTORY_CHUNKS);
        let strict = out.delta(0, false).unwrap().frame(false);
        assert_eq!(strict.kind, FrameKind::GapError);
        assert!(strict.payload.is_empty());
        assert!(out.delta(0, true).is_none());
        let cut = out.cursor;
        out.set_viewport("viewport".into());
        out.push_text("后".into());
        assert_eq!(out.delta(cut, true).unwrap().data, "后");
        let reset = out.delta(0, true).unwrap().frame(true);
        assert_eq!(reset.kind, FrameKind::Reset);
        assert_eq!(reset.payload, "viewport后".as_bytes());
        out.push_text("y".repeat(HISTORY_BYTES + 1));
        assert!(out.viewport.is_none());
        assert!(out.chunks.is_empty());
    }

    #[test]
    fn local_pty_retains_split_utf8_and_only_restores_the_visible_grid() {
        let mut out = Output::new((12, 2), true).unwrap();
        out.push(b"old\r\nsecond\r\n");
        for _ in 0..HISTORY_CHUNKS {
            out.push(b"\r");
        }
        let cursor = out.cursor;
        out.push(&"新".as_bytes()[..1]);
        assert_eq!(out.cursor, cursor);
        out.push(&"新".as_bytes()[1..]);
        assert_eq!(out.delta(cursor, true).unwrap().data, "新");
        let reset = out.delta(0, true).unwrap();
        assert!(reset.reset);
        assert!(reset.data.contains('新'));
        assert!(!reset.data.contains("old"));
        assert!(out.delta(0, false).unwrap().data.is_empty());
    }
}
