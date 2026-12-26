//! Terminal lifetime, per-view restore cuts, and the daemon attachment boundary.

use std::cell::LazyCell;
use std::collections::{BTreeMap, VecDeque};
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::Duration;

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde::{Deserialize, Serialize};
use tokio::sync::{Notify, mpsc};
use tokio::time::Instant;

use crate::scheduler::{
    Ack, CreditStats, OUTPUT_CHUNK_CHARS, OutputEvent, OutputScheduler, ViewerId, utf16_chars,
    utf16_prefix,
};
use crate::screen::{AuthorityScreen, MIRROR_SCROLLBACK, ScreenOutput, ScreenSize, ScreenSnapshot};

pub const RESTORE_QUEUE_LIMIT_CHARS: usize = 2 * 1024 * 1024;
pub const RESTORE_CAPTURE_TIMEOUT_MS: u64 = 10_000;
const RESTORE_ATTEMPTS: usize = 3;
const QUEUED_FRAME_ALLOWANCE: usize = 128;
const MAILBOX_BATCHES: usize = 4096;

/// Callbacks run outside the shared scheduler. Writes and resizes serialize
/// with the affected terminal's authority. Avoid synchronous re-entry into
/// that terminal. Each attachment owns a distinct handle. Detaching leaves
/// the underlying daemon terminal running.
pub trait TerminalPty: Send + Sync {
    fn write(&self, data: &[u8]) -> CoreResult<()>;
    fn resize(&self, size: ScreenSize) -> CoreResult<()>;
    fn set_paused(&self, paused: bool);
    fn detach(&self) {}
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorityVersion {
    pub generation: u64,
    pub epoch: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ReconnectAction {
    Replay,
    RestoreRequired,
}

/// Tracks which daemon attachment may supply the next authoritative cut.
#[derive(Default)]
pub struct ReconnectCoordinator {
    version: Option<AuthorityVersion>,
    restoring: bool,
}

impl ReconnectCoordinator {
    pub fn version(&self) -> Option<AuthorityVersion> {
        self.version
    }

    pub fn restoring(&self) -> bool {
        self.restoring
    }

    pub fn begin(&mut self, version: AuthorityVersion) -> CoreResult<ReconnectAction> {
        match self.version {
            Some(current) if version < current => Err(stale_attachment()),
            Some(current) if version == current && !self.restoring => Ok(ReconnectAction::Replay),
            _ => {
                self.version = Some(version);
                self.restoring = true;
                Ok(ReconnectAction::RestoreRequired)
            }
        }
    }

    fn disconnect(&mut self, version: AuthorityVersion) -> CoreResult<()> {
        if self.version != Some(version) {
            return Err(stale_attachment());
        }
        self.restoring = true;
        Ok(())
    }

    fn check_restore(&self, version: AuthorityVersion) -> CoreResult<()> {
        if self.version != Some(version) || !self.restoring {
            return Err(stale_attachment());
        }
        Ok(())
    }

    fn check_output(&self, version: Option<AuthorityVersion>) -> CoreResult<()> {
        if version != self.version {
            return Err(stale_attachment());
        }
        if self.restoring {
            return Err(restore_required());
        }
        Ok(())
    }
}

fn stale_attachment() -> CoreError {
    CoreError::new(ErrorCode::Conflict, "Stale daemon terminal attachment")
}

fn restore_required() -> CoreError {
    CoreError::retryable(
        ErrorCode::Unavailable,
        "Terminal authority snapshot required",
    )
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Subscription {
    pub connection_id: String,
    pub generation: ViewerId,
    pub view_nonce: String,
    pub core_instance_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ResetReason {
    RestoreOverflow,
    RestoreTimeout,
    DataGap,
    AuthorityChanged,
    Reconnect,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameStamp {
    pub epoch: u64,
    pub output_seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum DeliveryEvent {
    Snapshot {
        #[serde(flatten)]
        stamp: FrameStamp,
        snapshot: ScreenSnapshot,
        #[serde(skip_serializing_if = "Option::is_none")]
        ack: Option<Ack>,
    },
    Data {
        #[serde(flatten)]
        stamp: FrameStamp,
        data: String,
        ack: Ack,
    },
    ResetEpoch {
        #[serde(flatten)]
        stamp: FrameStamp,
        reason: ResetReason,
    },
    Exit {
        #[serde(flatten)]
        stamp: FrameStamp,
        exit_code: Option<i32>,
        signal: Option<i32>,
    },
    CwdChanged {
        #[serde(flatten)]
        stamp: FrameStamp,
        path: String,
    },
    Resize {
        #[serde(flatten)]
        stamp: FrameStamp,
        size: ScreenSize,
    },
}

impl DeliveryEvent {
    pub fn stamp(&self) -> &FrameStamp {
        match self {
            Self::Snapshot { stamp, .. }
            | Self::Data { stamp, .. }
            | Self::ResetEpoch { stamp, .. }
            | Self::Exit { stamp, .. }
            | Self::CwdChanged { stamp, .. }
            | Self::Resize { stamp, .. } => stamp,
        }
    }
}

enum InboxMessage {
    Data {
        stamp: FrameStamp,
        data: Arc<String>,
        ack: Ack,
    },
    Batch(Vec<DeliveryEvent>),
}

impl From<Vec<DeliveryEvent>> for InboxMessage {
    fn from(events: Vec<DeliveryEvent>) -> Self {
        Self::Batch(events)
    }
}

struct Inbox {
    receiver: mpsc::Receiver<InboxMessage>,
    batch: VecDeque<DeliveryEvent>,
}

impl Inbox {
    fn unpack(&mut self, message: InboxMessage) -> Option<DeliveryEvent> {
        match message {
            InboxMessage::Data { stamp, data, ack } => Some(DeliveryEvent::Data {
                stamp,
                data: Arc::unwrap_or_clone(data),
                ack,
            }),
            InboxMessage::Batch(batch) => {
                self.batch = batch.into();
                self.batch.pop_front()
            }
        }
    }
}

/// A reader for one subscription. Cloned handles share a single event stream.
#[derive(Clone)]
pub struct ViewerHandle {
    subscription: Subscription,
    inbox: Arc<tokio::sync::Mutex<Inbox>>,
}

impl ViewerHandle {
    pub fn subscription(&self) -> &Subscription {
        &self.subscription
    }

    pub async fn recv(&self) -> Option<DeliveryEvent> {
        let mut inbox = self.inbox.lock().await;
        if let Some(event) = inbox.batch.pop_front() {
            return Some(event);
        }
        let message = inbox.receiver.recv().await?;
        inbox.unpack(message)
    }

    pub async fn drain(&self, limit: usize) -> Vec<DeliveryEvent> {
        let mut inbox = self.inbox.lock().await;
        let mut events = Vec::new();
        while events.len() < limit {
            if let Some(event) = inbox.batch.pop_front() {
                events.push(event);
            } else if let Ok(message) = inbox.receiver.try_recv() {
                if let Some(event) = inbox.unpack(message) {
                    events.push(event);
                }
            } else {
                break;
            }
        }
        events
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSnapshot {
    pub output_seq: u64,
    pub snapshot: ScreenSnapshot,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalStats {
    pub core_instance_id: String,
    pub authority: Option<AuthorityVersion>,
    pub restore_required: bool,
    pub output_seq: u64,
    pub size: ScreenSize,
    pub viewers: usize,
    pub pending_viewers: usize,
    pub exited: bool,
    pub total_in_flight_chars: usize,
    #[serde(flatten)]
    pub credit: CreditStats,
}

#[derive(Clone)]
enum Delta {
    Data { start: u64, text: String },
    Cwd(String),
    Resize(ScreenSize),
}

impl Delta {
    fn chars(&self) -> usize {
        match self {
            Self::Data { text, .. } => utf16_chars(text),
            Self::Cwd(path) => utf16_chars(path),
            Self::Resize(_) => 0,
        }
    }
}

struct Capture {
    snapshot: Arc<ScreenSnapshot>,
    output_seq: u64,
    tail: Vec<(u64, Arc<Delta>)>,
    queued_chars: usize,
    deadline: u64,
    reset: Option<ResetReason>,
}

enum Phase {
    Pending(Capture),
    Refresh(ResetReason),
    Live,
    Gap,
    Ended,
}

impl Phase {
    fn pending(&self) -> bool {
        matches!(self, Self::Pending(_) | Self::Refresh(_))
    }
}

struct Viewer {
    handle: ViewerHandle,
    sender: Option<mpsc::Sender<InboxMessage>>,
    phase: Phase,
    epoch: u64,
    output_seq: u64,
}

struct Terminal {
    screen: Arc<Mutex<AuthorityScreen>>,
    size: ScreenSize,
    snapshot: Option<Arc<ScreenSnapshot>>,
    viewers: BTreeMap<ViewerId, Viewer>,
    output_seq: u64,
    exit: Option<(Option<i32>, Option<i32>)>,
    authority: ReconnectCoordinator,
    pty: Option<Arc<Attachment>>,
}

impl Terminal {
    fn new(screen: AuthorityScreen, pty: Option<Arc<dyn TerminalPty>>) -> Self {
        Self {
            size: screen.size(),
            screen: Arc::new(Mutex::new(screen)),
            snapshot: None,
            viewers: BTreeMap::new(),
            output_seq: 0,
            exit: None,
            authority: ReconnectCoordinator::default(),
            pty: pty.map(Attachment::new),
        }
    }

    fn current_snapshot(&mut self) -> Arc<ScreenSnapshot> {
        self.snapshot
            .as_ref()
            .expect("snapshot prepared at the screen cut")
            .clone()
    }

    fn capture(&mut self, now: u64, reset: Option<ResetReason>) -> Capture {
        Capture {
            snapshot: self.current_snapshot(),
            output_seq: self.output_seq,
            tail: Vec::new(),
            queued_chars: 0,
            deadline: now.saturating_add(RESTORE_CAPTURE_TIMEOUT_MS),
            reset,
        }
    }

    fn queue(&mut self, chars: usize, now: u64, delta: impl FnOnce() -> Delta) {
        let chars = chars + QUEUED_FRAME_ALLOWANCE;
        let shared = LazyCell::new(|| Arc::new(delta()));
        for viewer in self.viewers.values_mut() {
            let Phase::Pending(capture) = &mut viewer.phase else {
                continue;
            };
            if now >= capture.deadline {
                viewer.phase = Phase::Refresh(ResetReason::RestoreTimeout);
            } else if capture.queued_chars + chars > RESTORE_QUEUE_LIMIT_CHARS {
                viewer.phase = Phase::Refresh(ResetReason::RestoreOverflow);
            } else {
                capture.queued_chars += chars;
                capture.tail.push((self.output_seq, Arc::clone(&shared)));
            }
        }
    }
}

// Producer state changes may originate in the timer and a caller at once.
// Coalesce them in publication order and detach only after the last resume.
#[derive(Default)]
struct PendingControl {
    draining: bool,
    pause: Option<bool>,
    detach: bool,
}

struct Attachment {
    pty: Arc<dyn TerminalPty>,
    control: Mutex<PendingControl>,
}

impl Attachment {
    fn new(pty: Arc<dyn TerminalPty>) -> Arc<Self> {
        Arc::new(Self {
            pty,
            control: Mutex::default(),
        })
    }

    fn schedule(self: &Arc<Self>, pause: Option<bool>, effects: &mut Vec<Effect>) {
        let mut state = self.control.lock().unwrap();
        if let Some(value) = pause {
            state.pause = Some(value);
        } else {
            state.detach = true;
        }
        if !state.draining {
            state.draining = true;
            effects.push(Effect::Control(self.clone()));
        }
    }

    fn drain(&self) {
        loop {
            let mut state = self.control.lock().unwrap();
            if let Some(paused) = state.pause.take() {
                drop(state);
                self.pty.set_paused(paused);
            } else {
                state.draining = false;
                let detach = std::mem::take(&mut state.detach);
                drop(state);
                if detach {
                    self.pty.detach();
                }
                break;
            }
        }
    }
}

enum Effect {
    Control(Arc<Attachment>),
    Recover(String, ViewerId),
    FinalCut {
        id: String,
        screen: Arc<Mutex<AuthorityScreen>>,
        viewers: Vec<(ViewerId, mpsc::Sender<InboxMessage>, FrameStamp)>,
        exit_code: Option<i32>,
        signal: Option<i32>,
    },
}

struct State {
    effects: Vec<Effect>,
    terminals: BTreeMap<String, Terminal>,
    scheduler: OutputScheduler,
    next_view: u64,
    timer_running: bool,
    stopped: bool,
}

struct Inner {
    state: Mutex<State>,
    wake: Arc<Notify>,
    started: Instant,
    instance_id: String,
}

impl Inner {
    fn now(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }
}

impl Drop for Inner {
    fn drop(&mut self) {
        let state = self
            .state
            .get_mut()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for (id, terminal) in &state.terminals {
            if let Some(pty) = &terminal.pty {
                if state.scheduler.stats(id).producer_paused {
                    pty.pty.set_paused(false);
                }
                pty.pty.detach();
            }
        }
        self.wake.notify_one();
    }
}

#[derive(Clone)]
pub struct TerminalDelivery(Arc<Inner>);

impl Default for TerminalDelivery {
    fn default() -> Self {
        Self::new()
    }
}

impl TerminalDelivery {
    pub fn new() -> Self {
        static INSTANCE: AtomicU64 = AtomicU64::new(0);
        let now = time::OffsetDateTime::now_utc().unix_timestamp_nanos();
        Self::with_instance_id(format!(
            "{:x}-{now:x}-{:x}",
            std::process::id(),
            INSTANCE.fetch_add(1, Ordering::Relaxed)
        ))
    }

    /// A core can use the instance ID already advertised in its handshake.
    pub fn with_instance_id(instance_id: String) -> Self {
        Self(Arc::new(Inner {
            state: Mutex::new(State {
                effects: Vec::new(),
                terminals: BTreeMap::new(),
                scheduler: OutputScheduler::default(),
                next_view: 1,
                timer_running: false,
                stopped: false,
            }),
            wake: Arc::new(Notify::new()),
            started: Instant::now(),
            instance_id,
        }))
    }

    pub fn core_instance_id(&self) -> &str {
        &self.0.instance_id
    }

    fn lock_state(&self) -> CoreResult<MutexGuard<'_, State>> {
        let state = self.0.state.lock().expect("terminal delivery state");
        if state.stopped {
            return Err(CoreError::new(
                ErrorCode::Unavailable,
                "Terminal delivery shut down",
            ));
        }
        Ok(state)
    }

    fn read<T>(&self, operation: impl FnOnce(&State) -> CoreResult<T>) -> CoreResult<T> {
        let state = self.lock_state()?;
        operation(&state)
    }

    fn change<T>(&self, operation: impl FnOnce(&mut State, u64) -> CoreResult<T>) -> CoreResult<T> {
        self.commit(self.lock_state()?, operation)
    }

    fn commit<T>(
        &self,
        mut state: MutexGuard<'_, State>,
        operation: impl FnOnce(&mut State, u64) -> CoreResult<T>,
    ) -> CoreResult<T> {
        let result = operation(&mut state, self.0.now());
        if state.timer_running {
            self.0.wake.notify_one();
        } else if !state.stopped && state.deadline().is_some() {
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                state.timer_running = true;
                runtime.spawn(drive(Arc::downgrade(&self.0), self.0.wake.clone()));
            }
        }
        let effects = std::mem::take(&mut state.effects);
        drop(state);
        self.dispatch(effects);
        result
    }

    fn dispatch(&self, effects: Vec<Effect>) {
        for effect in effects {
            match effect {
                Effect::Control(attachment) => attachment.drain(),
                Effect::FinalCut {
                    id,
                    screen,
                    viewers,
                    exit_code,
                    signal,
                } => {
                    // The authority has exited. No more output can race this cut,
                    // and old ACKs cannot arrive after closing the scheduler.
                    let snapshot = screen.lock().unwrap().snapshot(MIRROR_SCROLLBACK);
                    for (viewer, sender, stamp) in viewers {
                        let mut events = snapshot_events(
                            &snapshot,
                            stamp.output_seq,
                            stamp.epoch,
                            Some(ResetReason::DataGap),
                            None,
                        );
                        events.push(DeliveryEvent::Exit {
                            stamp,
                            exit_code,
                            signal,
                        });
                        if sender.try_send(events.into()).is_err() {
                            // A closed inbox can race dispatch. A replacement
                            // with the same terminal id owns a different screen.
                            let mut state = self.0.state.lock().unwrap();
                            if state
                                .terminals
                                .get(&id)
                                .is_some_and(|t| Arc::ptr_eq(&screen, &t.screen))
                            {
                                state.remove_view(&id, viewer, self.0.now());
                                if state.terminals[&id].viewers.is_empty() {
                                    state.terminals.remove(&id);
                                }
                            }
                        }
                    }
                }
                Effect::Recover(id, viewer) => {
                    let _ = self.with_screen(
                        &id,
                        |screen| self.prepare_snapshot(&id, screen),
                        |state, now, ()| {
                            state.flush(&id, now);
                            state.redraw(&id, viewer, ResetReason::DataGap, true, now);
                            Ok(())
                        },
                    );
                }
            }
        }
    }

    // Never wait for a parser with the registry locked. Holding the screen
    // through publication makes its bytes, sequence cut and authority atomic.
    fn with_screen<T, R>(
        &self,
        id: &str,
        prepare: impl FnOnce(&mut AuthorityScreen) -> CoreResult<T>,
        publish: impl FnOnce(&mut State, u64, T) -> CoreResult<R>,
    ) -> CoreResult<R> {
        let owner = self.read(|state| Ok(state.terminal(id)?.screen.clone()))?;
        let mut screen = owner.lock().expect("terminal screen");
        self.read(|state| {
            if Arc::ptr_eq(&owner, &state.terminal(id)?.screen) {
                Ok(())
            } else {
                Err(stale_attachment())
            }
        })?;
        let value = prepare(&mut screen)?;
        // Shutdown closes admission first, then waits for each owner. Once
        // admitted, commit even if shutdown began during a successful write.
        self.commit(self.0.state.lock().unwrap(), move |state, now| {
            let result = publish(state, now, value);
            drop(screen);
            result
        })
    }

    fn prepare_snapshot(&self, id: &str, screen: &AuthorityScreen) -> CoreResult<()> {
        if self.read(|state| Ok(state.terminal(id)?.snapshot.is_none()))? {
            let snapshot = Arc::new(screen.snapshot(MIRROR_SCROLLBACK));
            self.lock_state()?.terminal_mut(id)?.snapshot = Some(snapshot);
        }
        Ok(())
    }

    /// For synchronous embedders without a Tokio runtime, drive due timers manually.
    pub fn poll(&self) {
        let _ = self.change(|state, now| {
            state.tick(now);
            Ok(())
        });
    }

    pub fn register_terminal(
        &self,
        id: &str,
        size: ScreenSize,
        scrollback: usize,
        pty: Option<Arc<dyn TerminalPty>>,
    ) -> CoreResult<()> {
        validate_id(id)?;
        self.change(|state, _| {
            if state.terminals.contains_key(id) {
                return Err(CoreError::new(
                    ErrorCode::Conflict,
                    "Terminal already registered",
                ));
            }
            let screen = AuthorityScreen::new(size.columns, size.rows, scrollback)?;
            state
                .terminals
                .insert(id.to_owned(), Terminal::new(screen, pty));
            Ok(())
        })
    }

    /// Creates a local mirror on first open. Registered daemon PTYs keep their
    /// existing size and attachment. The same nonce returns the same view.
    pub fn open(&self, id: &str, view_nonce: &str, size: ScreenSize) -> CoreResult<ViewerHandle> {
        validate_id(id)?;
        validate_id(view_nonce)?;
        self.change(|state, _| {
            if !state.terminals.contains_key(id) {
                let screen = AuthorityScreen::new(size.columns, size.rows, MIRROR_SCROLLBACK)?;
                state
                    .terminals
                    .insert(id.to_owned(), Terminal::new(screen, None));
            }
            Ok(())
        })?;
        self.with_screen(
            id,
            |screen| self.prepare_snapshot(id, screen),
            |state, now, ()| state.open_view(id, view_nonce, self.core_instance_id(), None, now),
        )
    }

    pub fn viewer(&self, id: &str, generation: ViewerId) -> CoreResult<ViewerHandle> {
        self.read(|state| {
            state
                .terminal(id)?
                .viewers
                .get(&generation)
                .map(|viewer| viewer.handle.clone())
                .ok_or_else(unknown_view)
        })
    }

    /// Publishes exactly one authoritative snapshot, then the retained post-cut
    /// frames. The lock is the parser barrier and the publication boundary.
    pub fn ready(&self, id: &str, generation: ViewerId) -> CoreResult<()> {
        self.with_screen(
            id,
            |screen| {
                // Claim the retained cut under the same lock as the expiry
                // timer. A concurrent timer cannot invalidate it while ready
                // is preparing the publication.
                let reason = {
                    let mut state = self.lock_state()?;
                    let terminal = state.terminal_mut(id)?;
                    let view = terminal
                        .viewers
                        .get_mut(&generation)
                        .ok_or_else(unknown_view)?;
                    if !view.phase.pending() {
                        return Ok(None);
                    }
                    if terminal.authority.restoring() {
                        return Err(restore_required());
                    }
                    match std::mem::replace(
                        &mut view.phase,
                        Phase::Refresh(ResetReason::RestoreTimeout),
                    ) {
                        Phase::Pending(c) if self.0.now() < c.deadline => return Ok(Some(c)),
                        Phase::Refresh(reason) => reason,
                        _ => ResetReason::RestoreTimeout,
                    }
                };
                self.prepare_snapshot(id, screen)?;
                Ok(Some(
                    self.lock_state()?
                        .terminal_mut(id)?
                        .capture(self.0.now(), Some(reason)),
                ))
            },
            |state, now, capture| match capture {
                Some(capture) => state.ready(id, generation, now, capture),
                None => Ok(()),
            },
        )
    }

    pub fn feed_output(&self, id: &str, bytes: &[u8]) -> CoreResult<()> {
        self.feed(id, None, bytes)
    }

    pub fn feed_authority(
        &self,
        id: &str,
        version: AuthorityVersion,
        bytes: &[u8],
    ) -> CoreResult<()> {
        self.feed(id, Some(version), bytes)
    }

    fn feed(&self, id: &str, version: Option<AuthorityVersion>, bytes: &[u8]) -> CoreResult<()> {
        self.with_screen(
            id,
            |screen| {
                self.read(|state| {
                    let terminal = state.terminal(id)?;
                    terminal.check_alive()?;
                    terminal.authority.check_output(version)
                })?;
                Ok(screen.feed(bytes))
            },
            |state, now, output| {
                state.terminal_mut(id)?.snapshot = None;
                state.output(id, output, now);
                Ok(())
            },
        )
    }

    pub fn ack(&self, id: &str, generation: ViewerId, ack: Ack) -> CoreResult<()> {
        self.change(|state, now| {
            if !state.terminal(id)?.viewers.contains_key(&generation) {
                return Err(unknown_view());
            }
            let events = state.scheduler.ack(id, generation, ack, now);
            state.apply(events, now);
            Ok(())
        })
    }

    pub fn write(&self, id: &str, data: &[u8]) -> CoreResult<()> {
        self.write_from(id, None, data)
    }

    pub fn write_from(
        &self,
        id: &str,
        generation: Option<ViewerId>,
        data: &[u8],
    ) -> CoreResult<()> {
        self.with_screen(
            id,
            |_| {
                let pty = self.read(|state| {
                    let terminal = state.terminal(id)?;
                    terminal.check_view(generation)?;
                    terminal.check_alive()?;
                    if terminal.authority.restoring() {
                        return Err(restore_required());
                    }
                    terminal.pty.clone().ok_or_else(|| {
                        CoreError::retryable(ErrorCode::Unavailable, "Terminal PTY is not attached")
                    })
                })?;
                pty.pty.write(data)
            },
            |state, now, ()| {
                state.scheduler.note_input(id, now);
                Ok(())
            },
        )
    }

    pub fn resize(&self, id: &str, size: ScreenSize) -> CoreResult<()> {
        self.resize_from(id, None, size)
    }

    pub fn resize_from(
        &self,
        id: &str,
        generation: Option<ViewerId>,
        size: ScreenSize,
    ) -> CoreResult<()> {
        let size = size.validate()?;
        self.with_screen(
            id,
            |screen| {
                let pty = self.read(|state| {
                    let terminal = state.terminal(id)?;
                    terminal.check_view(generation)?;
                    terminal.check_alive()?;
                    if terminal.authority.restoring() {
                        return Err(restore_required());
                    }
                    Ok(terminal.pty.clone())
                })?;
                if screen.size() == size {
                    return Ok(false);
                }
                if let Some(pty) = pty {
                    pty.pty.resize(size)?;
                }
                screen.resize(size.columns, size.rows)?;
                Ok(true)
            },
            |state, now, changed| {
                if changed {
                    state.flush(id, now);
                    let terminal = state.terminal_mut(id)?;
                    terminal.size = size;
                    terminal.snapshot = None;
                    state.control(id, Delta::Resize(size), now);
                }
                Ok(())
            },
        )
    }

    pub fn snapshot(&self, id: &str, history: usize) -> CoreResult<TerminalSnapshot> {
        let owner = self.read(|state| Ok(state.terminal(id)?.screen.clone()))?;
        let screen = owner.lock().expect("terminal screen");
        let output_seq = self.read(|state| {
            let terminal = state.terminal(id)?;
            if !Arc::ptr_eq(&owner, &terminal.screen) || terminal.authority.restoring() {
                return Err(restore_required());
            }
            Ok(terminal.output_seq)
        })?;
        Ok(TerminalSnapshot {
            output_seq,
            snapshot: screen.snapshot(history),
        })
    }

    pub fn stats(&self, id: &str) -> CoreResult<TerminalStats> {
        self.read(|state| {
            let terminal = state.terminal(id)?;
            Ok(TerminalStats {
                core_instance_id: self.core_instance_id().to_owned(),
                authority: terminal.authority.version(),
                restore_required: terminal.authority.restoring(),
                output_seq: terminal.output_seq,
                size: terminal.size,
                viewers: terminal.viewers.len(),
                pending_viewers: terminal
                    .viewers
                    .values()
                    .filter(|v| v.phase.pending())
                    .count(),
                exited: terminal.exit.is_some(),
                total_in_flight_chars: state.scheduler.total_in_flight(),
                credit: state.scheduler.stats(id),
            })
        })
    }

    /// A fresh authority requires a snapshot before any bytes from that
    /// attachment may be delivered. Keep the existing viewer handles.
    pub fn begin_reconnect(
        &self,
        id: &str,
        version: AuthorityVersion,
    ) -> CoreResult<ReconnectAction> {
        self.with_screen(
            id,
            |_| Ok(()),
            |state, now, ()| {
                let terminal = state.terminal_mut(id)?;
                terminal.check_alive()?;
                let action = terminal.authority.begin(version)?;
                if action == ReconnectAction::RestoreRequired {
                    state.invalidate(id, now);
                }
                Ok(action)
            },
        )
    }

    pub fn daemon_disconnected(&self, id: &str, version: AuthorityVersion) -> CoreResult<()> {
        self.with_screen(
            id,
            |_| Ok(()),
            |state, now, ()| {
                state.terminal_mut(id)?.authority.disconnect(version)?;
                state.invalidate(id, now);
                Ok(())
            },
        )
    }

    /// Drives a daemon reattachment with a bounded attempt to capture each cut.
    /// The transport yields the attachment before releasing its post-cut bytes.
    pub async fn reconnect_authority<C, F>(
        &self,
        id: &str,
        version: AuthorityVersion,
        mut capture: C,
    ) -> CoreResult<ReconnectAction>
    where
        C: FnMut() -> F,
        F: Future<Output = CoreResult<(ScreenSnapshot, Arc<dyn TerminalPty>)>>,
    {
        let action = self.begin_reconnect(id, version)?;
        if action == ReconnectAction::Replay {
            return Ok(action);
        }
        let mut last_error = restore_required();
        for _ in 0..RESTORE_ATTEMPTS {
            self.read(|state| state.terminal(id)?.authority.check_restore(version))?;
            match tokio::time::timeout(Duration::from_millis(RESTORE_CAPTURE_TIMEOUT_MS), capture())
                .await
            {
                Ok(Ok((snapshot, pty))) => {
                    if let Err(error) = self.restore_authority(id, version, &snapshot, pty.clone())
                    {
                        pty.detach();
                        return Err(error);
                    }
                    return Ok(action);
                }
                Ok(Err(error)) if error.retryable => last_error = error,
                Ok(Err(error)) => return Err(error),
                Err(_) => {
                    last_error = CoreError::retryable(
                        ErrorCode::Timeout,
                        "Terminal authority capture timed out",
                    );
                }
            }
        }
        Err(last_error)
    }

    /// The daemon transport hands over the snapshot at its stream cut, followed
    /// by only the post-cut bytes via `feed_authority`.
    pub fn restore_authority(
        &self,
        id: &str,
        version: AuthorityVersion,
        snapshot: &ScreenSnapshot,
        pty: Arc<dyn TerminalPty>,
    ) -> CoreResult<()> {
        self.with_screen(
            id,
            |screen| {
                self.read(|state| {
                    let terminal = state.terminal(id)?;
                    terminal.check_alive()?;
                    terminal.authority.check_restore(version)
                })?;
                *screen = AuthorityScreen::from_snapshot(snapshot, screen.scrollback_cap())?;
                Ok(Arc::new(screen.snapshot(MIRROR_SCROLLBACK)))
            },
            |state, now, snapshot| {
                let terminal = state.terminal_mut(id)?;
                terminal.size = snapshot.size;
                terminal.snapshot = Some(snapshot);
                terminal.authority.restoring = false;
                terminal.pty = Some(Attachment::new(pty));
                let viewers: Vec<_> = terminal
                    .viewers
                    .iter()
                    .filter_map(|(&id, viewer)| matches!(viewer.phase, Phase::Gap).then_some(id))
                    .collect();
                for viewer in viewers {
                    state.redraw(id, viewer, ResetReason::AuthorityChanged, false, now);
                }
                Ok(())
            },
        )
    }

    /// Replaces a previous incarnation of the nonce and prepares a new barrier.
    /// A missing terminal on a restarted core needs reattachment by the host.
    pub fn reconnect_view(
        &self,
        id: &str,
        nonce: &str,
        version: Option<AuthorityVersion>,
    ) -> CoreResult<ViewerHandle> {
        validate_id(id)?;
        validate_id(nonce)?;
        self.read(|state| {
            state
                .terminals
                .get(id)
                .map(|_| ())
                .ok_or_else(restore_required)
        })?;
        self.with_screen(
            id,
            |screen| self.prepare_snapshot(id, screen),
            |state, now, ()| {
                let terminal = state.terminals.get(id).ok_or_else(restore_required)?;
                terminal.check_alive()?;
                if terminal.authority.restoring()
                    || version.is_some_and(|version| Some(version) != terminal.authority.version())
                {
                    return Err(restore_required());
                }
                let old = terminal.viewers.iter().find_map(|(&id, viewer)| {
                    (viewer.handle.subscription.view_nonce == nonce).then_some(id)
                });
                if let Some(old) = old {
                    state.remove_view(id, old, now);
                }
                state.open_view(
                    id,
                    nonce,
                    self.core_instance_id(),
                    Some(ResetReason::Reconnect),
                    now,
                )
            },
        )
    }

    pub fn close_view(&self, id: &str, generation: ViewerId) -> CoreResult<bool> {
        self.with_screen(
            id,
            |_| Ok(()),
            |state, now, ()| {
                let exists = state.terminal(id)?.viewers.contains_key(&generation);
                if exists {
                    state.remove_view(id, generation, now);
                    if state.terminal(id)?.viewers.is_empty() && state.terminal(id)?.exit.is_some()
                    {
                        state.terminals.remove(id);
                    }
                }
                Ok(exists)
            },
        )
    }

    pub fn exit(&self, id: &str, exit_code: Option<i32>, signal: Option<i32>) -> CoreResult<bool> {
        self.finish(id, None, exit_code, signal).or_else(|e| {
            if e.code == ErrorCode::NotFound {
                Ok(false)
            } else {
                Err(e)
            }
        })
    }

    pub fn authority_exit(
        &self,
        id: &str,
        version: AuthorityVersion,
        exit_code: Option<i32>,
        signal: Option<i32>,
    ) -> CoreResult<bool> {
        self.finish(id, Some(version), exit_code, signal)
    }

    fn finish(
        &self,
        id: &str,
        version: Option<AuthorityVersion>,
        exit_code: Option<i32>,
        signal: Option<i32>,
    ) -> CoreResult<bool> {
        self.with_screen(
            id,
            |screen| {
                self.read(|state| {
                    if version.is_some() {
                        state.terminal(id)?.authority.check_output(version)?;
                    }
                    Ok(())
                })?;
                Ok(screen.finish())
            },
            |state, now, output| state.exit(id, exit_code, signal, now, output),
        )
    }

    pub fn shutdown(&self) {
        let mut state = self.0.state.lock().expect("terminal delivery state");
        state.stopped = true;
        let owners: Vec<_> = state
            .terminals
            .iter()
            .map(|(id, t)| (id.clone(), t.screen.clone()))
            .collect();
        drop(state);
        for (id, owner) in owners {
            let output = owner.lock().unwrap().finish();
            let mut state = self.0.state.lock().unwrap();
            let _ = state.exit(&id, None, None, self.0.now(), output);
            state.terminals.remove(&id);
            let effects = std::mem::take(&mut state.effects);
            drop(state);
            self.dispatch(effects);
        }
        self.0.wake.notify_one();
    }
}

fn validate_id(id: &str) -> CoreResult<()> {
    if id.is_empty() || id.len() > 512 || id.chars().any(char::is_control) {
        return Err(CoreError::invalid_argument("Invalid terminal identifier"));
    }
    Ok(())
}

fn unknown_view() -> CoreError {
    CoreError::not_found("Unknown terminal subscription")
}

impl Terminal {
    fn check_view(&self, generation: Option<ViewerId>) -> CoreResult<()> {
        if generation.is_some_and(|generation| !self.viewers.contains_key(&generation)) {
            return Err(unknown_view());
        }
        Ok(())
    }

    fn check_alive(&self) -> CoreResult<()> {
        if self.exit.is_some() {
            return Err(CoreError::new(ErrorCode::Conflict, "Terminal has exited"));
        }
        Ok(())
    }
}

impl State {
    fn terminal(&self, id: &str) -> CoreResult<&Terminal> {
        self.terminals
            .get(id)
            .ok_or_else(|| CoreError::not_found("Unknown terminal connection"))
    }

    fn terminal_mut(&mut self, id: &str) -> CoreResult<&mut Terminal> {
        self.terminals
            .get_mut(id)
            .ok_or_else(|| CoreError::not_found("Unknown terminal connection"))
    }

    fn open_view(
        &mut self,
        id: &str,
        nonce: &str,
        instance: &str,
        reset: Option<ResetReason>,
        now: u64,
    ) -> CoreResult<ViewerHandle> {
        let generation = self.next_view;
        let terminal = self.terminal_mut(id)?;
        terminal.check_alive()?;
        if terminal.authority.restoring() {
            return Err(restore_required());
        }
        if let Some(viewer) = terminal
            .viewers
            .values()
            .find(|v| v.handle.subscription.view_nonce == nonce)
        {
            return Ok(viewer.handle.clone());
        }
        // Ordinary sends are serialized by State. The final batch can be
        // assembled outside its lock after the producer relinquishes the inbox.
        let (sender, receiver) = mpsc::channel(MAILBOX_BATCHES + 1);
        let handle = ViewerHandle {
            subscription: Subscription {
                connection_id: id.to_owned(),
                generation,
                view_nonce: nonce.to_owned(),
                core_instance_id: instance.to_owned(),
            },
            inbox: Arc::new(tokio::sync::Mutex::new(Inbox {
                receiver,
                batch: VecDeque::new(),
            })),
        };
        let capture = terminal.capture(now, reset);
        terminal.viewers.insert(
            generation,
            Viewer {
                handle: handle.clone(),
                sender: Some(sender),
                phase: Phase::Pending(capture),
                epoch: 0,
                output_seq: 0,
            },
        );
        self.next_view = generation
            .checked_add(1)
            .expect("terminal view generation exhausted");
        Ok(handle)
    }

    fn ready(&mut self, id: &str, viewer: ViewerId, now: u64, capture: Capture) -> CoreResult<()> {
        self.flush(id, now);
        let terminal = self.terminal_mut(id)?;
        terminal
            .viewers
            .get_mut(&viewer)
            .ok_or_else(unknown_view)?
            .phase = Phase::Live;
        let exit = terminal.exit;
        let epoch = self.scheduler.add_subscriber(id, viewer, now);
        let mut events = snapshot_events(
            &capture.snapshot,
            capture.output_seq,
            epoch,
            capture.reset,
            None,
        );
        let mut output_seq = capture.output_seq;
        for (seq, delta) in capture.tail {
            output_seq = seq;
            match delta.as_ref() {
                Delta::Data { start, text } => {
                    let mut rest = text.as_str();
                    let mut end = *start;
                    while !rest.is_empty() {
                        let (piece, chars) = utf16_prefix(rest, OUTPUT_CHUNK_CHARS);
                        end += chars as u64;
                        let ack = self.scheduler.account_tail(id, viewer, chars, now);
                        events.push(DeliveryEvent::Data {
                            stamp: FrameStamp {
                                epoch,
                                output_seq: end,
                            },
                            data: piece.to_owned(),
                            ack,
                        });
                        rest = &rest[piece.len()..];
                    }
                }
                delta => events.push(control_event(delta.clone(), epoch, seq)),
            }
        }
        if let Some((exit_code, signal)) = exit {
            events.push(DeliveryEvent::Exit {
                stamp: FrameStamp { epoch, output_seq },
                exit_code,
                signal,
            });
            let effects = self.scheduler.remove_subscriber(id, viewer, now);
            self.apply(effects, now);
        }
        let current = self
            .terminal_mut(id)?
            .viewers
            .get_mut(&viewer)
            .ok_or_else(unknown_view)?;
        current.epoch = epoch;
        current.output_seq = output_seq;
        if exit.is_some() {
            current.phase = Phase::Ended;
        }
        self.send(id, viewer, events, now);
        Ok(())
    }

    fn output(&mut self, id: &str, output: ScreenOutput, now: u64) {
        if !output.text.is_empty() {
            let terminal = self.terminals.get_mut(id).expect("output terminal");
            terminal.snapshot = None;
            let start = terminal.output_seq;
            let chars = utf16_chars(&output.text);
            terminal.output_seq += chars as u64;
            let events = self.scheduler.enqueue_frame::<Arc<String>>(
                id,
                &output.text,
                Some(chars),
                start,
                now,
            );
            terminal.queue(chars, now, || Delta::Data {
                start,
                text: output.text,
            });
            self.apply(events, now);
        }
        if !output.cwd_changes.is_empty() {
            self.flush(id, now);
            for path in output.cwd_changes {
                self.control(id, Delta::Cwd(path), now);
            }
        }
    }

    fn control(&mut self, id: &str, delta: Delta, now: u64) {
        let terminal = self.terminals.get_mut(id).expect("control terminal");
        terminal.queue(delta.chars(), now, || delta.clone());
        let viewers: Vec<_> = terminal
            .viewers
            .iter()
            .filter_map(|(&id, viewer)| {
                matches!(viewer.phase, Phase::Live).then_some((id, viewer.epoch))
            })
            .collect();
        let seq = terminal.output_seq;
        for (viewer, epoch) in viewers {
            self.send(
                id,
                viewer,
                vec![control_event(delta.clone(), epoch, seq)],
                now,
            );
        }
    }

    fn flush(&mut self, id: &str, now: u64) {
        let events = self.scheduler.flush_frames::<Arc<String>>(id, now);
        self.apply(events, now);
    }

    fn tick(&mut self, now: u64) {
        for terminal in self.terminals.values_mut() {
            for viewer in terminal.viewers.values_mut() {
                if matches!(&viewer.phase, Phase::Pending(capture) if now >= capture.deadline) {
                    viewer.phase = Phase::Refresh(ResetReason::RestoreTimeout);
                }
            }
        }
        let events = self.scheduler.tick_frames::<Arc<String>>(now);
        self.apply(events, now);
    }

    fn deadline(&self) -> Option<u64> {
        self.terminals
            .values()
            .flat_map(|terminal| terminal.viewers.values())
            .filter_map(|viewer| match &viewer.phase {
                Phase::Pending(capture) => Some(capture.deadline),
                _ => None,
            })
            .chain(self.scheduler.deadline())
            .min()
    }

    fn apply<T: Into<Arc<String>>>(&mut self, events: Vec<OutputEvent<T>>, now: u64) {
        for event in events {
            match event {
                OutputEvent::Data {
                    connection_id,
                    viewer_id,
                    data,
                    output_seq,
                    ack,
                } => {
                    let stamp = FrameStamp {
                        epoch: ack.epoch,
                        output_seq,
                    };
                    self.send(
                        &connection_id,
                        viewer_id,
                        InboxMessage::Data {
                            stamp,
                            data: data.into(),
                            ack,
                        },
                        now,
                    );
                }
                OutputEvent::ProducerPaused {
                    connection_id,
                    paused,
                } => {
                    if self.scheduler.stats(&connection_id).producer_paused == paused
                        && let Some(pty) = self
                            .terminals
                            .get(&connection_id)
                            .and_then(|terminal| terminal.pty.as_ref())
                    {
                        pty.schedule(Some(paused), &mut self.effects);
                    }
                }
                OutputEvent::Gap {
                    connection_id,
                    viewer_id,
                } => {
                    if let Some(viewer) = self
                        .terminals
                        .get_mut(&connection_id)
                        .and_then(|terminal| terminal.viewers.get_mut(&viewer_id))
                    {
                        viewer.phase = Phase::Gap;
                    }
                }
                OutputEvent::GapDrained {
                    connection_id,
                    viewer_id,
                } => self.effects.push(Effect::Recover(connection_id, viewer_id)),
            }
        }
    }

    fn redraw(
        &mut self,
        id: &str,
        viewer: ViewerId,
        reason: ResetReason,
        recovery: bool,
        now: u64,
    ) {
        let Some(terminal) = self.terminals.get_mut(id) else {
            return;
        };
        if terminal.exit.is_some()
            || terminal.authority.restoring()
            || !terminal
                .viewers
                .get(&viewer)
                .is_some_and(|v| matches!(v.phase, Phase::Gap))
        {
            return;
        }
        let snapshot = terminal.current_snapshot();
        let output_seq = terminal.output_seq;
        let (epoch, ack) = if recovery {
            let Some(ack) = self
                .scheduler
                .recover(id, viewer, utf16_chars(&snapshot.ansi), now)
            else {
                return;
            };
            (ack.epoch, Some(ack))
        } else {
            (self.scheduler.add_subscriber(id, viewer, now), None)
        };
        let current = self
            .terminals
            .get_mut(id)
            .unwrap()
            .viewers
            .get_mut(&viewer)
            .unwrap();
        current.phase = Phase::Live;
        current.epoch = epoch;
        current.output_seq = output_seq;
        self.send(
            id,
            viewer,
            snapshot_events(&snapshot, output_seq, epoch, Some(reason), ack),
            now,
        );
    }

    fn send(&mut self, id: &str, viewer: ViewerId, message: impl Into<InboxMessage>, now: u64) {
        let Some(terminal) = self.terminals.get_mut(id) else {
            return;
        };
        let Some(view) = terminal.viewers.get_mut(&viewer) else {
            return;
        };
        let message = message.into();
        if let InboxMessage::Data { stamp, .. } = &message {
            view.output_seq = stamp.output_seq;
        }
        if let Some(sender) = &view.sender {
            let reserved = sender.capacity() <= 1 && !matches!(view.phase, Phase::Ended);
            if reserved && terminal.exit.is_some() {
                // The final flush itself overflowed. Replace it with the same
                // authoritative cut used for a viewer that timed out on ACKs.
                view.phase = Phase::Gap;
            } else if reserved || sender.try_send(message).is_err() {
                // Closing the inbox makes a stalled transport reconnect from authority.
                tracing::debug!(connection_id = id, viewer, "terminal event inbox exhausted");
                self.remove_view(id, viewer, now);
            } else if matches!(view.phase, Phase::Ended) {
                view.sender = None;
            }
        }
    }

    fn remove_view(&mut self, id: &str, viewer: ViewerId, now: u64) {
        if let Some(terminal) = self.terminals.get_mut(id) {
            terminal.viewers.remove(&viewer);
        }
        let events = self.scheduler.remove_subscriber(id, viewer, now);
        self.apply(events, now);
    }

    fn invalidate(&mut self, id: &str, now: u64) {
        let events = self.scheduler.close(id, now);
        self.apply(events, now);
        let terminal = self.terminals.get_mut(id).expect("authority terminal");
        terminal.snapshot = None;
        if let Some(pty) = terminal.pty.take() {
            pty.schedule(None, &mut self.effects);
        }
        for viewer in terminal.viewers.values_mut() {
            viewer.phase = if viewer.phase.pending() {
                Phase::Refresh(ResetReason::AuthorityChanged)
            } else {
                Phase::Gap
            };
        }
    }

    fn exit(
        &mut self,
        id: &str,
        exit_code: Option<i32>,
        signal: Option<i32>,
        now: u64,
        final_output: ScreenOutput,
    ) -> CoreResult<bool> {
        let Some(terminal) = self.terminals.get_mut(id) else {
            return Ok(false);
        };
        if terminal.exit.is_some() {
            return Ok(false);
        }
        terminal.exit = Some((exit_code, signal));
        terminal.authority.restoring = false;

        self.output(id, final_output, now);
        self.flush(id, now);
        let events = self.scheduler.close(id, now);
        self.apply(events, now);
        let terminal = self.terminals.get_mut(id).expect("exiting terminal");
        if let Some(pty) = terminal.pty.take() {
            pty.schedule(None, &mut self.effects);
        }
        let mut exits = Vec::new();
        let mut gapped = Vec::new();
        for (&viewer, state) in &mut terminal.viewers {
            if matches!(state.phase, Phase::Gap) {
                state.phase = Phase::Ended;
                state.epoch = self.scheduler.fresh_epoch();
                state.output_seq = terminal.output_seq;
                if let Some(sender) = state.sender.take() {
                    gapped.push((
                        viewer,
                        sender,
                        FrameStamp {
                            epoch: state.epoch,
                            output_seq: state.output_seq,
                        },
                    ));
                }
            } else if !state.phase.pending() {
                state.phase = Phase::Ended;
                exits.push((viewer, state.epoch, state.output_seq));
            }
        }
        if !gapped.is_empty() {
            self.effects.push(Effect::FinalCut {
                id: id.to_owned(),
                screen: terminal.screen.clone(),
                viewers: gapped,
                exit_code,
                signal,
            });
        }
        for (viewer, epoch, output_seq) in exits {
            let stamp = FrameStamp { epoch, output_seq };
            self.send(
                id,
                viewer,
                vec![DeliveryEvent::Exit {
                    stamp,
                    exit_code,
                    signal,
                }],
                now,
            );
        }
        if self.terminal(id)?.viewers.is_empty() {
            self.terminals.remove(id);
        }
        Ok(true)
    }
}

fn snapshot_events(
    snapshot: &ScreenSnapshot,
    output_seq: u64,
    epoch: u64,
    reset: Option<ResetReason>,
    ack: Option<Ack>,
) -> Vec<DeliveryEvent> {
    let stamp = FrameStamp { epoch, output_seq };
    let mut events = Vec::with_capacity(if reset.is_some() { 2 } else { 1 });
    if let Some(reason) = reset {
        events.push(DeliveryEvent::ResetEpoch {
            stamp: stamp.clone(),
            reason,
        });
    }
    events.push(DeliveryEvent::Snapshot {
        stamp,
        snapshot: snapshot.clone(),
        ack,
    });
    events
}

fn control_event(delta: Delta, epoch: u64, output_seq: u64) -> DeliveryEvent {
    let stamp = FrameStamp { epoch, output_seq };
    match delta {
        Delta::Cwd(path) => DeliveryEvent::CwdChanged { stamp, path },
        Delta::Resize(size) => DeliveryEvent::Resize { stamp, size },
        Delta::Data { .. } => unreachable!("data is accounted through the scheduler"),
    }
}

async fn drive(inner: Weak<Inner>, wake: Arc<Notify>) {
    loop {
        let deadline = {
            let Some(inner) = inner.upgrade() else { return };
            let delivery = TerminalDelivery(inner.clone());
            let mut state = inner.state.lock().expect("terminal delivery state");
            if !state.stopped {
                state.tick(inner.now());
                let effects = std::mem::take(&mut state.effects);
                // A stalled terminal must never park the sole scheduler task.
                // Controls coalesce per attachment and each gap drains once.
                for effect in effects {
                    let delivery = delivery.clone();
                    tokio::task::spawn_blocking(move || delivery.dispatch(vec![effect]));
                }
                if let Some(deadline) = state.deadline() {
                    inner.started + Duration::from_millis(deadline)
                } else {
                    state.timer_running = false;
                    return;
                }
            } else {
                state.timer_running = false;
                return;
            }
        };
        tokio::select! {
            _ = tokio::time::sleep_until(deadline) => {},
            _ = wake.notified() => {},
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn full_mailbox_keeps_a_final_snapshot_and_exit_after_ack_timeout() {
        let delivery = TerminalDelivery::new();
        let view = delivery
            .open("shell", "slow", ScreenSize::default())
            .unwrap();
        let generation = view.subscription().generation;
        delivery.ready("shell", generation).unwrap();
        // One snapshot and 4095 separate data batches, all still unread.
        for _ in 1..MAILBOX_BATCHES {
            delivery.feed_output("shell", b"x").unwrap();
            delivery.lock_state().unwrap().flush("shell", 0);
        }
        assert_eq!(view.inbox.lock().await.receiver.len(), MAILBOX_BATCHES);
        tokio::time::advance(Duration::from_millis(crate::scheduler::ACK_SILENCE_MS)).await;
        delivery.poll();
        assert_eq!(delivery.stats("shell").unwrap().credit.gapped_viewers, 1);
        delivery.feed_output("shell", b"\r\nlast").unwrap();
        delivery.exit("shell", Some(17), None).unwrap();
        assert_eq!(view.drain(MAILBOX_BATCHES).await.len(), MAILBOX_BATCHES);
        let events = view.drain(4).await;
        assert!(matches!(events.as_slice(), [
            DeliveryEvent::ResetEpoch { reason: ResetReason::DataGap, .. },
            DeliveryEvent::Snapshot { snapshot, .. },
            DeliveryEvent::Exit { exit_code: Some(17), .. }
        ] if snapshot.text.ends_with("last")));
        assert!(
            events
                .iter()
                .all(|event| event.stamp() == events[0].stamp())
        );
        assert!(view.recv().await.is_none());
        assert!(delivery.close_view("shell", generation).unwrap());
        assert_eq!(
            delivery.stats("shell").unwrap_err().code,
            ErrorCode::NotFound
        );
    }

    #[tokio::test]
    async fn failed_final_cut_releases_the_last_viewer() {
        let delivery = TerminalDelivery::new();
        let view = delivery
            .open("shell", "gone", ScreenSize::default())
            .unwrap();
        let generation = view.subscription().generation;
        delivery.ready("shell", generation).unwrap();
        delivery.lock_state().unwrap().apply::<String>(
            vec![OutputEvent::Gap {
                connection_id: "shell".into(),
                viewer_id: generation,
            }],
            0,
        );
        view.inbox.lock().await.receiver.close();
        delivery.exit("shell", Some(0), None).unwrap();
        assert_eq!(
            delivery.stats("shell").unwrap_err().code,
            ErrorCode::NotFound
        );
    }

    #[test]
    fn stalled_pty_cannot_block_another_terminals_parser_or_snapshot() {
        use std::sync::mpsc;
        struct Slow(mpsc::Sender<()>, Mutex<mpsc::Receiver<()>>);
        impl TerminalPty for Slow {
            fn write(&self, _: &[u8]) -> CoreResult<()> {
                self.0.send(()).unwrap();
                self.1
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(5))
                    .unwrap();
                Ok(())
            }
            fn resize(&self, _: ScreenSize) -> CoreResult<()> {
                Ok(())
            }
            fn set_paused(&self, _: bool) {}
        }
        let delivery = TerminalDelivery::new();
        let (started, entered) = mpsc::channel();
        let (release, blocked) = mpsc::channel();
        let slow = Arc::new(Slow(started, Mutex::new(blocked)));
        delivery
            .register_terminal("a", ScreenSize::default(), 0, Some(slow))
            .unwrap();
        delivery
            .register_terminal("b", ScreenSize::default(), 0, None)
            .unwrap();
        std::thread::scope(|scope| {
            scope.spawn(|| delivery.write("a", b"wait").unwrap());
            entered.recv_timeout(Duration::from_secs(2)).unwrap();
            let (done, complete) = mpsc::channel();
            let other = delivery.clone();
            scope.spawn(move || {
                other.feed_output("b", b"alive").unwrap();
                done.send(other.snapshot("b", 0).unwrap()).unwrap();
            });
            let result = complete.recv_timeout(Duration::from_secs(2));
            // Shutdown must close admission without rejecting the write
            // already in progress, or holding the global lock while it drains.
            scope.spawn(|| delivery.shutdown());
            let deadline = std::time::Instant::now() + Duration::from_secs(2);
            while !delivery.0.state.lock().unwrap().stopped {
                assert!(std::time::Instant::now() < deadline);
                std::thread::yield_now();
            }
            release.send(()).unwrap();
            assert_eq!(result.unwrap().output_seq, 5);
        });
    }

    #[tokio::test(start_paused = true)]
    async fn reads_leave_the_pending_restore_timer_asleep() {
        let delivery = TerminalDelivery::new();
        let size = ScreenSize {
            columns: 40,
            rows: 5,
        };
        let view = delivery.open("shell", "view", size).unwrap();
        let generation = view.subscription().generation;
        assert!(delivery.lock_state().unwrap().timer_running);

        // This task has not yielded to drive, so any wake permit is observable here.
        assert_eq!(delivery.stats("shell").unwrap().pending_viewers, 1);
        delivery.viewer("shell", generation).unwrap();
        delivery.snapshot("shell", 0).unwrap();
        assert_eq!(
            delivery.stats("missing").unwrap_err().code,
            ErrorCode::NotFound
        );
        let mut wake = std::pin::pin!(delivery.0.wake.notified());
        assert!(!wake.as_mut().enable());
        delivery.feed_output("shell", b"output").unwrap();
        assert!(wake.as_mut().enable());

        delivery.shutdown();
        assert_eq!(
            delivery.stats("shell").unwrap_err().code,
            ErrorCode::Unavailable
        );
    }
}
