use std::collections::VecDeque;
use std::io;
use std::time::Duration;

use elo_mobile::handlers::TerminalSubscription;
use elo_mobile::terminal_stream::{FrameKind, TerminalFrame};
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

pub(super) struct Request {
    action: Action,
    reply: oneshot::Sender<io::Result<()>>,
}

pub(super) trait Control {
    async fn apply(&mut self, action: &Action) -> io::Result<()>;
}

pub(super) async fn process_input(
    mut control: impl Control,
    mut input: mpsc::Receiver<Request>,
    output: &watch::Sender<Output>,
) -> io::Result<i32> {
    while let Some(request) = input.recv().await {
        if request.reply.is_closed() {
            continue;
        }
        let result = timeout(Duration::from_secs(5), control.apply(&request.action)).await?;
        if result.is_ok()
            && let Action::Resize((cols, rows)) = request.action
        {
            // Dimensions were validated before sending the resize.
            output.send_modify(|out| {
                let _ = out.screen.resize(cols, rows);
            });
        }
        let failed = result.is_err();
        let _ = request.reply.send(result);
        if failed {
            break;
        }
    }
    Ok(-1)
}

// Cursor counts complete UTF-8 chunks. Slow clients replay from a bounded
// history or get a screen reset without applying backpressure to the PTY.
pub(super) struct Output {
    screen: AuthorityScreen,
    chunks: VecDeque<String>,
    bytes: usize,
    cursor: u64,
    exit: Option<i32>,
}

impl Output {
    pub(super) fn push(&mut self, bytes: &[u8]) {
        let text = self.screen.feed(bytes).text;
        if !text.is_empty() {
            self.cursor += 1;
            self.bytes += text.len();
            self.chunks.push_back(text);
            while self.bytes > 256 * 1024 || self.chunks.len() > 4096 {
                self.bytes -= self.chunks.pop_front().unwrap().len();
            }
        }
    }

    fn delta(&self, cursor: u64) -> CoreResult<(String, bool)> {
        let count = self
            .cursor
            .checked_sub(cursor)
            .ok_or_else(|| CoreError::invalid_argument("invalid terminal cursor"))?;
        if count > self.chunks.len() as u64 {
            return Ok((self.screen.snapshot_ansi(0), true));
        }
        Ok((
            self.chunks
                .range(self.chunks.len() - count as usize..)
                .map(String::as_str)
                .collect(),
            false,
        ))
    }

    fn json(&self, cursor: u64) -> CoreResult<Value> {
        let (data, reset) = self.delta(cursor)?;
        Ok(
            json!({"cursor":self.cursor,"data":data,"exitCode":self.exit,"reset":reset,"truncated":reset}),
        )
    }

    fn frame(&self, cursor: u64, resync: bool) -> Option<TerminalFrame> {
        if cursor == self.cursor {
            return self.exit.map(|code| TerminalFrame::exit(cursor, code));
        }
        let (data, reset) = self.delta(cursor).ok()?;
        let kind = match (reset, resync) {
            (false, _) => FrameKind::Data,
            (true, true) => FrameKind::Reset,
            (true, false) => FrameKind::GapError,
        };
        Some(TerminalFrame {
            kind,
            cursor: self.cursor,
            truncated: kind == FrameKind::Reset,
            payload: if kind == FrameKind::GapError {
                Vec::new()
            } else {
                data.into_bytes()
            },
        })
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
        let (tx, output) = watch::channel(Output {
            screen: AuthorityScreen::new(cols, rows, 200)?,
            chunks: VecDeque::new(),
            bytes: 0,
            cursor: 0,
            exit: None,
        });
        let task = tokio::spawn(async move {
            let status = match backend {
                Backend::Pty(pty) => pty.run(requests, &tx).await,
                Backend::Daemon(daemon) => daemon.run(requests, &tx).await,
            };
            tx.send_modify(|out| out.exit = Some(status.unwrap_or(-1)));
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

    pub fn opened(&self, input: &Value, reused: bool) -> CoreResult<Value> {
        let state = self.output.borrow();
        let cursor = input["lastCursor"]
            .as_u64()
            .filter(|&cursor| reused && input["generation"] == self.id && cursor <= state.cursor);
        let mut result = json!({
            "connectionId":self.id, "transport":self.transport, "sessionID":self.source,
            "generation":self.id, "resumed":cursor.is_some()
        });
        if let Some(attachment) = input["attachmentId"].as_str().filter(|s| s.len() <= 128) {
            result["attachmentId"] = json!(attachment);
        }
        if reused || input["initialOutput"] == 1 {
            result["initialOutput"] = state.json(cursor.unwrap_or(0))?;
        }
        Ok(result)
    }

    pub fn screen(&self) -> Value {
        let out = self.output.borrow();
        json!({"ok":true, "cursor":out.cursor, "text":out.screen.screen_text(0),
            "columns":out.screen.size().columns, "rows":out.screen.size().rows})
    }

    pub async fn send(&self, action: Action) -> CoreResult<()> {
        let (reply, done) = oneshot::channel();
        self.input
            .send(Request { action, reply })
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
        self.output.borrow().json(cursor)
    }

    pub fn subscribe(&self, mut cursor: u64, resync: bool) -> CoreResult<TerminalSubscription> {
        let mut output = self.output.clone();
        if cursor > output.borrow().cursor {
            return Err(CoreError::invalid_argument("invalid terminal cursor"));
        }
        let initial_cursor = cursor;
        let (tx, frames) = mpsc::channel(2);
        tokio::spawn(async move {
            loop {
                let frame = output.borrow_and_update().frame(cursor, resync);
                if let Some(frame) = frame {
                    cursor = frame.cursor;
                    let last = matches!(frame.kind, FrameKind::GapError | FrameKind::Exit);
                    if tx.send(frame).await.is_err() || last {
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
