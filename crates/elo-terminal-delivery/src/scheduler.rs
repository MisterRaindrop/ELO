//! Credit rules follow Moshi's terminal-output-scheduler and Orca's MIT-licensed
//! PTY delivery layer (Copyright Stably AI). The caller supplies monotonic time.

use std::collections::BTreeMap;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

pub const OUTPUT_CHUNK_CHARS: usize = 16 * 1024;
pub const CONNECTION_IN_FLIGHT_CHARS: usize = 512 * 1024;
pub const TOTAL_IN_FLIGHT_CHARS: usize = 8 * 1024 * 1024;
pub const PENDING_HARD_LIMIT_CHARS: usize = 2 * 1024 * 1024;
pub const PRODUCER_HIGH_WATER_CHARS: usize = 256 * 1024;
pub const PRODUCER_LOW_WATER_CHARS: usize = 32 * 1024;
pub const ACK_SILENCE_MS: u64 = 10_000;

const INTERACTIVE_CONNECTION_RESERVE: usize = 512 * 1024;
const INTERACTIVE_TOTAL_RESERVE: usize = 256 * 1024;
const SUBSCRIBER_HARD_LIMIT: usize =
    PENDING_HARD_LIMIT_CHARS + CONNECTION_IN_FLIGHT_CHARS + INTERACTIVE_CONNECTION_RESERVE;
const INTERACTIVE_WINDOW_MS: u64 = 1_000;
const CHUNKS_PER_ROUND: usize = 2;
const ROUND_DELAY_MS: u64 = 2;
const CONTINUE_DELAY_MS: u64 = 1;
const FAST_PATH_MAX_CHARS: usize = 512;
const FAST_PATH_COOLDOWN_MS: u64 = 4;

pub type ViewerId = u64;

pub fn utf16_chars(text: &str) -> usize {
    if text.is_ascii() {
        text.len()
    } else {
        // A UTF-8 leading byte starts one scalar. Four-byte scalars need
        // a second UTF-16 unit. Both byte comparisons can be vectorized.
        text.bytes()
            .map(|byte| usize::from(byte & 0xc0 != 0x80) + usize::from(byte >= 0xf0))
            .sum()
    }
}

/// Returns the longest UTF-8 prefix that fits in the supplied UTF-16 budget.
pub fn utf16_prefix(text: &str, limit: usize) -> (&str, usize) {
    let end = limit.min(text.len());
    if text.as_bytes()[..end].is_ascii() {
        return (&text[..end], end);
    }
    let mut chars = 0;
    for (offset, ch) in text.char_indices() {
        let next = chars + ch.len_utf16();
        if next > limit {
            return (&text[..offset], chars);
        }
        chars = next;
    }
    (text, chars)
}

/// Carries only an incomplete UTF-8 scalar between reads. Invalid bytes follow
/// the lossy UTF-8 policy used by the PTY decoder.
#[derive(Default)]
pub(crate) struct Utf8Stream {
    pending: Vec<u8>,
}

impl Utf8Stream {
    pub fn push(&mut self, bytes: &[u8]) -> String {
        if self.pending.is_empty() {
            if let Ok(text) = std::str::from_utf8(bytes) {
                return text.to_owned();
            }
        }
        let mut input = std::mem::take(&mut self.pending);
        input.extend_from_slice(bytes);
        let mut remaining = input.as_slice();
        while let Err(error) = std::str::from_utf8(remaining) {
            let rest = &remaining[error.valid_up_to()..];
            if let Some(invalid) = error.error_len() {
                remaining = &rest[invalid..];
            } else {
                let end = input.len() - rest.len();
                self.pending.extend_from_slice(rest);
                input.truncate(end);
                break;
            }
        }
        String::from_utf8_lossy(&input).into_owned()
    }

    pub fn pending(&self) -> &[u8] {
        &self.pending
    }

    pub fn restore_pending(&mut self, bytes: &[u8]) -> bool {
        if bytes.is_empty()
            || (bytes.len() <= 3
                && std::str::from_utf8(bytes)
                    .is_err_and(|error| error.valid_up_to() == 0 && error.error_len().is_none()))
        {
            self.pending.clear();
            self.pending.extend_from_slice(bytes);
            return true;
        }
        false
    }

    pub fn finish(&mut self) -> &'static str {
        if self.pending.is_empty() {
            return "";
        }
        self.pending.clear();
        "\u{fffd}"
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Ack {
    pub chars: usize,
    pub epoch: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OutputEvent<T> {
    Data {
        connection_id: String,
        viewer_id: ViewerId,
        data: T,
        output_seq: u64,
        ack: Ack,
    },
    ProducerPaused {
        connection_id: String,
        paused: bool,
    },
    Gap {
        connection_id: String,
        viewer_id: ViewerId,
    },
    GapDrained {
        connection_id: String,
        viewer_id: ViewerId,
    },
}

pub type SchedulerEvent = OutputEvent<String>;

// Public scheduler callers receive owned strings. Delivery shares a frame
// between inboxes and can move the last reader's string out of the Arc.
pub(crate) trait FramePayload: Clone {
    fn from_piece(text: &str) -> Self;
}

impl FramePayload for String {
    fn from_piece(text: &str) -> Self {
        text.to_owned()
    }
}

impl FramePayload for Arc<String> {
    fn from_piece(text: &str) -> Self {
        Arc::new(text.to_owned())
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreditStats {
    pub pending_chars: usize,
    pub in_flight_chars: usize,
    pub live_viewers: usize,
    pub gapped_viewers: usize,
    pub producer_paused: bool,
}

struct Credit {
    outstanding: usize,
    epoch: u64,
    last_ack: u64,
    gap_at: Option<u64>,
}

#[derive(Default)]
struct Connection {
    pending: String,
    head: usize,
    pending_chars: usize,
    sent_seq: u64,
    viewers: BTreeMap<ViewerId, Credit>,
    outstanding: usize,
    last_input: Option<u64>,
    last_fast_dispatch: Option<u64>,
    fast_dispatch_pending: bool,
    producer_paused: bool,
}

impl Connection {
    fn interactive(&self, now: u64) -> bool {
        self.last_input
            .is_some_and(|last| now.saturating_sub(last) < INTERACTIVE_WINDOW_MS)
    }

    fn credit_limit(&self, now: u64) -> usize {
        CONNECTION_IN_FLIGHT_CHARS
            + if self.interactive(now) {
                INTERACTIVE_CONNECTION_RESERVE
            } else {
                0
            }
    }

    fn available(&self, in_flight: usize, now: u64) -> usize {
        let total = TOTAL_IN_FLIGHT_CHARS
            + if self.interactive(now) {
                INTERACTIVE_TOTAL_RESERVE
            } else {
                0
            };
        self.credit_limit(now)
            .saturating_sub(self.outstanding)
            .min(total.saturating_sub(in_flight))
    }

    fn has_viewers(&self) -> bool {
        self.viewers.values().any(|viewer| viewer.gap_at.is_none())
    }

    fn update_credit(&mut self, in_flight: &mut usize) -> bool {
        let before = self.outstanding;
        self.outstanding = self
            .viewers
            .values()
            .filter(|viewer| viewer.gap_at.is_none())
            .map(|viewer| viewer.outstanding)
            .max()
            .unwrap_or(0);
        *in_flight = *in_flight - before + self.outstanding;
        self.outstanding < before
    }

    /// If a live viewer has room, stop charging the shared connection for
    /// exhausted viewers. Their existing epochs must still drain before reset.
    fn isolate_lagging<T>(&mut self, id: &str, now: u64, events: &mut Vec<OutputEvent<T>>) -> bool {
        let limit = self.credit_limit(now);
        if self.pending_chars == 0 || self.outstanding + 2 <= limit {
            return false;
        }
        let required = self.pending[self.head..]
            .chars()
            .next()
            .unwrap()
            .len_utf16();
        if self.outstanding + required <= limit
            || !self
                .viewers
                .values()
                .any(|v| v.gap_at.is_none() && v.outstanding + required <= limit)
        {
            return false;
        }
        for (&viewer, credit) in &mut self.viewers {
            if credit.outstanding + required > limit {
                mark_gap(id, viewer, credit, now, events);
            }
        }
        true
    }

    fn clear_pending(&mut self) {
        self.pending.clear();
        self.head = 0;
        self.pending_chars = 0;
        self.fast_dispatch_pending = false;
    }

    fn discard_pending(&mut self) {
        self.clear_pending();
        self.pending = String::new();
    }

    fn append(&mut self, data: &str, chars: usize, start_seq: u64) {
        if self.head == self.pending.len() {
            self.pending.clear();
            self.head = 0;
            self.sent_seq = start_seq;
        } else {
            debug_assert_eq!(self.sent_seq + self.pending_chars as u64, start_seq);
            if self.head >= self.pending.len() / 2 {
                self.pending.drain(..self.head);
                self.head = 0;
            }
        }
        self.pending.push_str(data);
        self.pending_chars += chars;
    }
}

/// A timer-driven scheduler without a runtime dependency at the call site.
/// Apply each operation's events in order before applying a later operation.
pub struct OutputScheduler {
    connections: BTreeMap<String, Connection>,
    insertion_order: Vec<String>,
    in_flight: usize,
    next_epoch: u64,
    rotation: usize,
    timer: Option<(u64, bool)>,
    fast_path: bool,
}

impl Default for OutputScheduler {
    fn default() -> Self {
        Self::new(std::env::var_os("MOSHI_DISABLE_FASTPATH").as_deref() != Some("1".as_ref()))
    }
}

impl OutputScheduler {
    pub fn new(fast_path: bool) -> Self {
        Self {
            connections: BTreeMap::new(),
            insertion_order: Vec::new(),
            in_flight: 0,
            next_epoch: 0,
            rotation: 0,
            timer: None,
            fast_path,
        }
    }

    fn ensure_connection(&mut self, id: &str) -> &mut Connection {
        self.connections.entry(id.to_owned()).or_insert_with(|| {
            self.insertion_order.push(id.to_owned());
            Connection::default()
        })
    }

    pub fn deadline(&self) -> Option<u64> {
        self.timer.map(|(at, _)| at)
    }

    fn schedule(&mut self, at: u64, silence_check: bool) {
        self.timer.get_or_insert((at, silence_check));
    }

    pub fn stats(&self, id: &str) -> CreditStats {
        let Some(connection) = self.connections.get(id) else {
            return CreditStats::default();
        };
        let live = connection
            .viewers
            .values()
            .filter(|viewer| viewer.gap_at.is_none())
            .count();
        CreditStats {
            pending_chars: connection.pending_chars,
            in_flight_chars: connection.outstanding,
            live_viewers: live,
            gapped_viewers: connection.viewers.len() - live,
            producer_paused: connection.producer_paused,
        }
    }

    pub(crate) fn fresh_epoch(&mut self) -> u64 {
        allocate_epoch(&mut self.next_epoch)
    }

    pub fn total_in_flight(&self) -> usize {
        self.in_flight
    }

    pub fn add_subscriber(&mut self, id: &str, viewer: ViewerId, now: u64) -> u64 {
        if let Some(credit) = self
            .connections
            .get(id)
            .and_then(|state| state.viewers.get(&viewer))
        {
            return credit.epoch;
        }
        let epoch = allocate_epoch(&mut self.next_epoch);
        self.ensure_connection(id).viewers.insert(
            viewer,
            Credit {
                outstanding: 0,
                epoch,
                last_ack: now,
                gap_at: None,
            },
        );
        epoch
    }

    pub fn remove_subscriber(
        &mut self,
        id: &str,
        viewer: ViewerId,
        now: u64,
    ) -> Vec<SchedulerEvent> {
        let mut events = Vec::new();
        if let Some(connection) = self.connections.get_mut(id) {
            connection.viewers.remove(&viewer);
            if connection.update_credit(&mut self.in_flight) && self.timer.is_some() {
                self.timer = Some((now, false));
            }
            if !connection.has_viewers() {
                connection.discard_pending();
                settle_producer(id, connection, &mut events);
            }
        }
        events
    }

    pub fn note_input(&mut self, id: &str, now: u64) {
        self.ensure_connection(id).last_input = Some(now);
    }

    pub fn enqueue(
        &mut self,
        id: &str,
        data: &str,
        start_seq: u64,
        now: u64,
    ) -> Vec<SchedulerEvent> {
        self.enqueue_frame(id, data, None, start_seq, now)
    }

    pub(crate) fn enqueue_frame<T: FramePayload>(
        &mut self,
        id: &str,
        data: &str,
        known_chars: Option<usize>,
        start_seq: u64,
        now: u64,
    ) -> Vec<OutputEvent<T>> {
        let mut events = Vec::new();
        if data.is_empty() {
            return events;
        }
        let Some(connection) = self.connections.get_mut(id) else {
            return events;
        };
        let chars = known_chars.unwrap_or_else(|| utf16_chars(data));
        if connection.pending_chars + chars > PENDING_HARD_LIMIT_CHARS {
            let limit = connection.credit_limit(now);
            for (&viewer_id, credit) in &mut connection.viewers {
                if chars > PENDING_HARD_LIMIT_CHARS || credit.outstanding >= limit {
                    mark_gap(id, viewer_id, credit, now, &mut events);
                }
            }
            connection.update_credit(&mut self.in_flight);
            while connection.has_viewers()
                && connection.pending_chars + chars > PENDING_HARD_LIMIT_CHARS
            {
                send_piece(id, connection, OUTPUT_CHUNK_CHARS, now, &mut events);
                connection.update_credit(&mut self.in_flight);
            }
            connection.fast_dispatch_pending = false;
            if self.timer.is_some() {
                self.timer = Some((now, false));
            }
        }
        if !connection.has_viewers() {
            connection.discard_pending();
            settle_producer(id, connection, &mut events);
            // Gapped viewers with outstanding data still need their drain deadline.
            if let Some(at) = silence_deadline(connection) {
                self.schedule(at, true);
            }
            return events;
        }
        let was_empty = connection.pending_chars == 0;
        connection.append(data, chars, start_seq);
        settle_producer(id, connection, &mut events);
        let can_send = connection.available(self.in_flight, now) > 0;
        if was_empty
            && chars <= FAST_PATH_MAX_CHARS
            && self.fast_path
            && can_send
            && connection.interactive(now)
            && connection
                .last_fast_dispatch
                .is_none_or(|last| now.saturating_sub(last) >= FAST_PATH_COOLDOWN_MS)
        {
            connection.fast_dispatch_pending = true;
            self.timer = Some((now, false));
        } else {
            if (can_send || connection.viewers.len() > 1)
                && self.timer.is_some_and(|(_, silence_check)| silence_check)
            {
                self.timer = None;
            }
            self.schedule(now.saturating_add(ROUND_DELAY_MS), false);
        }
        events
    }

    pub fn flush_connection(&mut self, id: &str, now: u64) -> Vec<SchedulerEvent> {
        self.flush_frames(id, now)
    }

    pub(crate) fn flush_frames<T: FramePayload>(
        &mut self,
        id: &str,
        now: u64,
    ) -> Vec<OutputEvent<T>> {
        let mut events = Vec::new();
        if let Some(connection) = self.connections.get_mut(id) {
            connection.fast_dispatch_pending = false;
            if connection.pending_chars > 0 {
                send_piece(id, connection, connection.pending_chars, now, &mut events);
                connection.update_credit(&mut self.in_flight);
                settle_producer(id, connection, &mut events);
            }
            if let Some(at) = silence_deadline(connection) {
                self.schedule(at, true);
            }
        }
        events
    }

    /// Releases existing draws after a reset while preserving queued live bytes.
    pub fn write_off(&mut self, id: &str, now: u64) {
        if let Some(connection) = self.connections.get_mut(id) {
            for credit in connection
                .viewers
                .values_mut()
                .filter(|credit| credit.gap_at.is_none())
            {
                credit.outstanding = 0;
                credit.epoch = allocate_epoch(&mut self.next_epoch);
            }
            let released = connection.update_credit(&mut self.in_flight);
            if connection.pending_chars > 0 || (released && self.timer.is_some()) {
                self.timer = Some((now, false));
            }
        }
    }

    /// Abandons pending bytes at an authority reset. The reset snapshot covers
    /// them. Viewers are re-enrolled with a new epoch after the cut.
    pub fn close(&mut self, id: &str, now: u64) -> Vec<SchedulerEvent> {
        if let Some(connection) = self.connections.remove(id) {
            self.insertion_order.retain(|item| item != id);
            self.in_flight -= connection.outstanding;
            if connection.outstanding > 0 && self.timer.is_some() {
                self.timer = Some((now, false));
            }
            if connection.producer_paused {
                return vec![OutputEvent::ProducerPaused {
                    connection_id: id.into(),
                    paused: false,
                }];
            }
        }
        Vec::new()
    }

    pub fn ack(&mut self, id: &str, viewer: ViewerId, ack: Ack, now: u64) -> Vec<SchedulerEvent> {
        let mut events = Vec::new();
        let Some(connection) = self.connections.get_mut(id) else {
            return events;
        };
        let Some(credit) = connection.viewers.get_mut(&viewer) else {
            return events;
        };
        if credit.epoch != ack.epoch
            || ack.chars == 0
            || ack.chars as u64 > 9_007_199_254_740_991
            || credit.outstanding == 0
        {
            return events;
        }
        credit.outstanding = credit.outstanding.saturating_sub(ack.chars);
        credit.last_ack = now;
        if credit.outstanding == 0 && credit.gap_at.is_some() {
            events.push(drained(id, viewer));
        }
        let released = connection.update_credit(&mut self.in_flight);
        if (released && self.timer.is_some()) || connection.pending_chars > 0 {
            self.timer = Some((now, false));
        }
        events
    }

    /// Opens a fresh credit epoch for a viewer whose previous stream drained.
    pub fn recover(
        &mut self,
        id: &str,
        viewer: ViewerId,
        snapshot_chars: usize,
        now: u64,
    ) -> Option<Ack> {
        let connection = self.connections.get_mut(id)?;
        // Only reserve room for a concurrent live viewer. A single viewer
        // continues to account for its entire redraw against the global cap.
        let headroom = if connection.has_viewers() {
            OUTPUT_CHUNK_CHARS
        } else {
            0
        };
        let credit = connection.viewers.get_mut(&viewer)?;
        if credit.gap_at.is_none() || credit.outstanding != 0 {
            return None;
        }
        let epoch = allocate_epoch(&mut self.next_epoch);
        let chars = snapshot_chars.min(CONNECTION_IN_FLIGHT_CHARS - headroom);
        *credit = Credit {
            outstanding: chars,
            epoch,
            last_ack: now,
            gap_at: None,
        };
        connection.update_credit(&mut self.in_flight);
        if chars > 0 {
            self.schedule(now.saturating_add(ACK_SILENCE_MS), true);
        }
        Some(Ack { chars, epoch })
    }

    /// Account for the ordered tail sent as part of a ready handshake.
    pub(crate) fn account_tail(
        &mut self,
        id: &str,
        viewer: ViewerId,
        chars: usize,
        now: u64,
    ) -> Ack {
        let connection = self.connections.get_mut(id).expect("ready connection");
        let credit = connection.viewers.get_mut(&viewer).expect("ready viewer");
        let epoch = credit.epoch;
        credit.outstanding += chars;
        connection.update_credit(&mut self.in_flight);
        if chars > 0 {
            self.schedule(now.saturating_add(ACK_SILENCE_MS), true);
        }
        Ack { chars, epoch }
    }

    /// Runs one due round. A silent viewer releases shared credit at ten
    /// seconds. Its own restore waits for its old writes to drain or time out.
    pub fn tick(&mut self, now: u64) -> Vec<SchedulerEvent> {
        self.tick_frames(now)
    }

    pub(crate) fn tick_frames<T: FramePayload>(&mut self, now: u64) -> Vec<OutputEvent<T>> {
        let mut events = Vec::new();
        if self.deadline().is_none_or(|at| at > now) {
            return events;
        }
        self.timer = None;
        for (id, connection) in &mut self.connections {
            for (&viewer, credit) in &mut connection.viewers {
                if credit.outstanding == 0 {
                    continue;
                }
                if let Some(gap_at) = credit.gap_at {
                    if now.saturating_sub(gap_at) >= ACK_SILENCE_MS {
                        credit.outstanding = 0;
                        credit.epoch = allocate_epoch(&mut self.next_epoch);
                        events.push(drained(id, viewer));
                    }
                } else if now.saturating_sub(credit.last_ack) >= ACK_SILENCE_MS {
                    mark_gap(id, viewer, credit, now, &mut events);
                }
            }
            connection.update_credit(&mut self.in_flight);
            if !connection.has_viewers() {
                connection.discard_pending();
                settle_producer(id, connection, &mut events);
            }
        }

        let mut waiting: Vec<_> = self
            .insertion_order
            .iter()
            .filter(|id| self.connections[*id].pending_chars > 0)
            .collect();
        if !waiting.is_empty() {
            self.rotation = (self.rotation + 1) % waiting.len();
            waiting.rotate_left(self.rotation);
            waiting.sort_by_key(|id| !self.connections[*id].interactive(now));
        }
        let mut sent = false;
        for id in waiting {
            let connection = self.connections.get_mut(id).expect("waiting connection");
            let fast = std::mem::take(&mut connection.fast_dispatch_pending);
            for piece in 0..CHUNKS_PER_ROUND {
                if connection.isolate_lagging(id, now, &mut events) {
                    connection.update_credit(&mut self.in_flight);
                }
                let available = connection
                    .available(self.in_flight, now)
                    .min(OUTPUT_CHUNK_CHARS);
                if !send_piece(id, connection, available, now, &mut events) {
                    break;
                }
                if fast && piece == 0 {
                    connection.last_fast_dispatch = Some(now);
                }
                connection.update_credit(&mut self.in_flight);
                sent = true;
            }
            settle_producer(id, connection, &mut events);
        }
        if sent
            && self
                .connections
                .values()
                .any(|connection| connection.pending_chars > 0)
        {
            self.schedule(now.saturating_add(CONTINUE_DELAY_MS), false);
        } else if let Some(at) = self.connections.values().filter_map(silence_deadline).min() {
            self.schedule(at, true);
        }
        events
    }
}

fn allocate_epoch(next: &mut u64) -> u64 {
    let epoch = *next;
    *next = epoch
        .checked_add(1)
        .expect("terminal credit epoch exhausted");
    epoch
}

fn silence_deadline(connection: &Connection) -> Option<u64> {
    connection
        .viewers
        .values()
        .filter(|credit| credit.outstanding > 0)
        .map(|credit| {
            credit
                .gap_at
                .unwrap_or(credit.last_ack)
                .saturating_add(ACK_SILENCE_MS)
        })
        .min()
}

fn settle_producer<T>(id: &str, connection: &mut Connection, events: &mut Vec<OutputEvent<T>>) {
    let paused = if connection.producer_paused {
        connection.pending_chars >= PRODUCER_LOW_WATER_CHARS
    } else {
        connection.pending_chars > PRODUCER_HIGH_WATER_CHARS
    };
    if paused != connection.producer_paused {
        connection.producer_paused = paused;
        events.push(OutputEvent::ProducerPaused {
            connection_id: id.into(),
            paused,
        });
    }
}

fn mark_gap<T>(
    id: &str,
    viewer: ViewerId,
    credit: &mut Credit,
    now: u64,
    events: &mut Vec<OutputEvent<T>>,
) {
    if credit.gap_at.is_some() {
        return;
    }
    credit.gap_at = Some(now);
    events.push(OutputEvent::Gap {
        connection_id: id.into(),
        viewer_id: viewer,
    });
    if credit.outstanding == 0 {
        events.push(drained(id, viewer));
    }
}

fn drained<T>(id: &str, viewer: ViewerId) -> OutputEvent<T> {
    OutputEvent::GapDrained {
        connection_id: id.into(),
        viewer_id: viewer,
    }
}

fn send_piece<T: FramePayload>(
    id: &str,
    connection: &mut Connection,
    limit: usize,
    now: u64,
    events: &mut Vec<OutputEvent<T>>,
) -> bool {
    if limit == 0 || connection.pending_chars == 0 {
        return false;
    }
    let remaining = &connection.pending[connection.head..];
    let (data, chars) = if limit >= connection.pending_chars {
        (remaining, connection.pending_chars)
    } else if remaining.len() == connection.pending_chars {
        // Only ASCII has equal UTF-8 byte and UTF-16 unit lengths.
        (&remaining[..limit], limit)
    } else {
        utf16_prefix(remaining, limit)
    };
    if chars == 0 {
        return false;
    }
    connection.head += data.len();
    connection.pending_chars -= chars;
    connection.sent_seq += chars as u64;
    let viewers = connection.viewers.len();
    let mut payload = None;
    for (index, (&viewer, credit)) in connection.viewers.iter_mut().enumerate() {
        if credit.gap_at.is_some() {
            continue;
        }
        if credit.outstanding > 0 && credit.outstanding + chars > SUBSCRIBER_HARD_LIMIT {
            mark_gap(id, viewer, credit, now, events);
            continue;
        }
        if credit.outstanding == 0 {
            credit.last_ack = now;
        }
        credit.outstanding += chars;
        events.push(OutputEvent::Data {
            connection_id: id.into(),
            viewer_id: viewer,
            data: if index + 1 == viewers {
                payload.take().unwrap_or_else(|| T::from_piece(data))
            } else {
                payload.get_or_insert_with(|| T::from_piece(data)).clone()
            },
            output_seq: connection.sent_seq,
            ack: Ack {
                chars,
                epoch: credit.epoch,
            },
        });
    }
    if connection.pending_chars == 0 {
        connection.clear_pending();
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run_until(scheduler: &mut OutputScheduler, until: u64) -> Vec<SchedulerEvent> {
        let mut events = Vec::new();
        while let Some(at) = scheduler.deadline().filter(|at| *at <= until) {
            events.extend(scheduler.tick(at));
        }
        events
    }

    fn delivered(events: &[SchedulerEvent], viewer: ViewerId) -> String {
        events
            .iter()
            .filter_map(|event| match event {
                SchedulerEvent::Data {
                    viewer_id, data, ..
                } if *viewer_id == viewer => Some(data.as_str()),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn healthy_ack_keeps_delivery_moving_while_slow_view_drains() {
        let mut scheduler = OutputScheduler::new(true);
        let fast = scheduler.add_subscriber("a", 1, 0);
        scheduler.add_subscriber("a", 2, 0);
        let initial = "a".repeat(CONNECTION_IN_FLIGHT_CHARS);
        let data = format!("{initial}tail");
        let mut events = scheduler.enqueue("a", &data, 0, 0);
        events.extend(run_until(&mut scheduler, 100));
        assert_eq!(delivered(&events, 1), initial);
        assert_eq!(delivered(&events, 2), initial);
        assert_eq!(scheduler.total_in_flight(), CONNECTION_IN_FLIGHT_CHARS);
        scheduler.ack(
            "a",
            1,
            Ack {
                chars: initial.len(),
                epoch: fast,
            },
            100,
        );
        let events = run_until(&mut scheduler, 200);
        assert_eq!(delivered(&events, 1), "tail");
        assert!(delivered(&events, 2).is_empty());
        assert_eq!(scheduler.stats("a").gapped_viewers, 1);
        assert_eq!(scheduler.total_in_flight(), 4);
        scheduler.remove_subscriber("a", 2, 200);
        assert_eq!(scheduler.total_in_flight(), 4);
    }

    #[test]
    fn one_remaining_utf16_unit_cannot_block_a_surrogate_pair() {
        let mut scheduler = OutputScheduler::new(true);
        let epoch = scheduler.add_subscriber("a", 1, 0);
        scheduler.add_subscriber("a", 2, 0);
        let chars = CONNECTION_IN_FLIGHT_CHARS - 1;
        scheduler.enqueue("a", &"a".repeat(chars), 0, 0);
        run_until(&mut scheduler, 100);
        scheduler.ack("a", 1, Ack { chars, epoch }, 100);
        scheduler.enqueue("a", "😀", chars as u64, 100);
        let events = run_until(&mut scheduler, 102);
        assert_eq!(delivered(&events, 1), "😀");
        assert!(delivered(&events, 2).is_empty());
        assert_eq!(scheduler.stats("a").gapped_viewers, 1);
    }

    #[test]
    fn delivery_viewers_share_frame_storage_with_independent_ack_epochs() {
        let mut scheduler = OutputScheduler::new(true);
        let a = scheduler.add_subscriber("s", 1, 0);
        let b = scheduler.add_subscriber("s", 2, 0);
        scheduler.enqueue("s", "界😀", 0, 0);
        let events = scheduler.tick_frames::<Arc<String>>(2);
        let [
            OutputEvent::Data {
                data: first,
                ack: first_ack,
                output_seq: 3,
                ..
            },
            OutputEvent::Data {
                data: second,
                ack: second_ack,
                output_seq: 3,
                ..
            },
        ] = events.as_slice()
        else {
            panic!("expected both viewers to receive the frame")
        };
        assert!(Arc::ptr_eq(first, second));
        assert_eq!(first.as_str(), "界😀");
        assert_eq!(*first_ack, Ack { chars: 3, epoch: a });
        assert_eq!(*second_ack, Ack { chars: 3, epoch: b });
        assert_ne!(a, b);
    }

    #[test]
    fn draining_reuses_capacity_and_removing_the_last_view_releases_it() {
        let mut scheduler = OutputScheduler::new(true);
        scheduler.add_subscriber("a", 1, 0);
        let data = "界".repeat(PRODUCER_HIGH_WATER_CHARS + 1);
        scheduler.enqueue("a", &data, 0, 0);
        let capacity = scheduler.connections["a"].pending.capacity();
        assert!(capacity >= data.len());

        let drained = scheduler.flush_connection("a", 1);
        assert_eq!(delivered(&drained, 1), data);
        assert_eq!(scheduler.connections["a"].pending.capacity(), capacity);

        scheduler.enqueue("a", &data, utf16_chars(&data) as u64, 2);
        assert!(scheduler.stats("a").producer_paused);
        let removed = scheduler.remove_subscriber("a", 1, 2);
        assert!(matches!(
            removed.as_slice(),
            [SchedulerEvent::ProducerPaused { paused: false, .. }]
        ));
        assert_eq!(scheduler.stats("a"), CreditStats::default());
        assert_eq!(scheduler.connections["a"].pending.capacity(), 0);
    }

    #[test]
    fn lag_gap_times_out_old_epoch_without_stalling_the_survivor() {
        let mut scheduler = OutputScheduler::new(true);
        let live = scheduler.add_subscriber("a", 1, 0);
        let stale = scheduler.add_subscriber("a", 2, 0);
        let data = "x".repeat(CONNECTION_IN_FLIGHT_CHARS);
        scheduler.enqueue("a", &data, 0, 0);
        run_until(&mut scheduler, 100);
        scheduler.ack(
            "a",
            1,
            Ack {
                chars: data.len(),
                epoch: live,
            },
            100,
        );
        scheduler.enqueue("a", "tail", data.len() as u64, 100);
        let events = run_until(&mut scheduler, 102);
        assert!(
            events
                .iter()
                .any(|event| matches!(event, SchedulerEvent::Gap { viewer_id: 2, .. }))
        );
        assert_eq!(delivered(&events, 1), "tail");
        assert_eq!(delivered(&events, 2), "");
        scheduler.ack(
            "a",
            1,
            Ack {
                chars: 4,
                epoch: live,
            },
            102,
        );
        assert!(scheduler.recover("a", 2, 100, 102).is_none());
        let drained_at = ACK_SILENCE_MS + 102;
        assert!(run_until(&mut scheduler, drained_at - 1).is_empty());
        assert!(matches!(
            run_until(&mut scheduler, drained_at).as_slice(),
            [SchedulerEvent::GapDrained { viewer_id: 2, .. }]
        ));
        let ack = scheduler
            .recover("a", 2, 2 * CONNECTION_IN_FLIGHT_CHARS, drained_at)
            .unwrap();
        assert!(ack.epoch > stale);
        assert_eq!(ack.chars, CONNECTION_IN_FLIGHT_CHARS - OUTPUT_CHUNK_CHARS);
        scheduler.ack(
            "a",
            2,
            Ack {
                chars: data.len(),
                epoch: stale,
            },
            drained_at,
        );
        assert_eq!(
            scheduler.stats("a").in_flight_chars,
            CONNECTION_IN_FLIGHT_CHARS - OUTPUT_CHUNK_CHARS
        );
        scheduler.enqueue("a", "next", (data.len() + 4) as u64, drained_at);
        assert_eq!(
            delivered(&run_until(&mut scheduler, drained_at + 2), 2),
            "next"
        );
    }

    #[test]
    fn utf16_splits_scalars_and_stream_decoder_carries_partial_input() {
        let mut scheduler = OutputScheduler::new(true);
        scheduler.add_subscriber("unicode", 1, 0);
        let data = format!("{}界😀é終", "a".repeat(OUTPUT_CHUNK_CHARS - 2));
        scheduler.enqueue("unicode", &data, 0, 0);
        let events = run_until(&mut scheduler, 2);
        assert_eq!(delivered(&events, 1), data);
        let [
            SchedulerEvent::Data { ack: first, .. },
            SchedulerEvent::Data {
                data: last,
                ack: second,
                output_seq,
                ..
            },
        ] = events.as_slice()
        else {
            panic!("expected two complete scalar chunks");
        };
        assert_eq!(first.chars, OUTPUT_CHUNK_CHARS - 1);
        assert_eq!(last, "😀é終");
        assert_eq!(second.chars, 4);
        assert_eq!(*output_seq, (OUTPUT_CHUNK_CHARS + 3) as u64);

        let mut decoder = Utf8Stream::default();
        assert_eq!(decoder.push(&[b'A', 0xf0, 0x9f]), "A");
        assert_eq!(decoder.push(&[0x98]), "");
        assert_eq!(decoder.push(&[0x80, 0xff, b'Z']), "😀�Z");
        assert_eq!(decoder.push(&[0xc3]), "");
        assert_eq!(decoder.finish(), "�");
        assert_eq!(decoder.finish(), "");
    }

    #[test]
    fn hard_limit_preserves_the_healthy_prefix_and_signals_pause_and_resume() {
        let mut scheduler = OutputScheduler::new(true);
        let healthy = scheduler.add_subscriber("a", 1, 0);
        let slow = scheduler.add_subscriber("a", 2, 0);
        let data = "x".repeat(CONNECTION_IN_FLIGHT_CHARS);
        scheduler.enqueue("a", &data, 0, 0);
        run_until(&mut scheduler, 100);
        scheduler.ack(
            "a",
            1,
            Ack {
                chars: data.len(),
                epoch: healthy,
            },
            100,
        );
        let queued = "😀".repeat(PENDING_HARD_LIMIT_CHARS / 2);
        let events = scheduler.enqueue("a", &queued, data.len() as u64, 100);
        assert!(matches!(
            events.as_slice(),
            [SchedulerEvent::ProducerPaused { paused: true, .. }]
        ));
        let overflow = scheduler.enqueue(
            "a",
            "next",
            (data.len() + PENDING_HARD_LIMIT_CHARS) as u64,
            100,
        );
        assert!(matches!(
            overflow.first(),
            Some(SchedulerEvent::Gap { viewer_id: 2, .. })
        ));
        let mut got = delivered(&overflow, 1);
        let mut resumed = false;
        for now in (100..1000).step_by(100) {
            scheduler.ack(
                "a",
                1,
                Ack {
                    chars: CONNECTION_IN_FLIGHT_CHARS,
                    epoch: healthy,
                },
                now,
            );
            let events = run_until(&mut scheduler, now + 99);
            assert_eq!(delivered(&events, 2), "");
            got.push_str(&delivered(&events, 1));
            resumed |= events
                .iter()
                .any(|event| matches!(event, SchedulerEvent::ProducerPaused { paused: false, .. }));
        }
        assert_eq!(got, format!("{queued}next"));
        assert!(resumed);
        assert!(matches!(
            scheduler
                .ack(
                    "a",
                    2,
                    Ack {
                        chars: data.len(),
                        epoch: slow
                    },
                    1000
                )
                .as_slice(),
            [SchedulerEvent::GapDrained { viewer_id: 2, .. }]
        ));
    }

    #[test]
    fn global_credit_releases_when_quiet_connections_pass_the_silence_deadline() {
        let mut scheduler = OutputScheduler::new(true);
        let overflow = "x".repeat(PENDING_HARD_LIMIT_CHARS + 1);
        for number in 0..TOTAL_IN_FLIGHT_CHARS / CONNECTION_IN_FLIGHT_CHARS {
            let id = format!("quiet-{number}");
            scheduler.add_subscriber(&id, 1, 0);
            let events = scheduler.enqueue(&id, &overflow, 0, 0);
            assert!(matches!(
                events.as_slice(),
                [
                    SchedulerEvent::Gap { .. },
                    SchedulerEvent::GapDrained { .. }
                ]
            ));
            assert_eq!(
                scheduler.recover(&id, 1, overflow.len(), 0).unwrap().chars,
                CONNECTION_IN_FLIGHT_CHARS
            );
        }
        assert_eq!(scheduler.total_in_flight(), TOTAL_IN_FLIGHT_CHARS);
        scheduler.add_subscriber("other", 2, 0);
        scheduler.enqueue("other", "live", 0, 0);
        assert!(run_until(&mut scheduler, ACK_SILENCE_MS - 1).is_empty());
        let events = run_until(&mut scheduler, ACK_SILENCE_MS);
        assert_eq!(delivered(&events, 2), "live");
        assert_eq!(scheduler.total_in_flight(), 4);
    }

    #[test]
    fn interactive_fast_path_rotates_and_respects_its_cooldown() {
        let mut scheduler = OutputScheduler::new(true);
        scheduler.add_subscriber("flood", 1, 0);
        scheduler.add_subscriber("typed", 2, 0);
        scheduler.enqueue("flood", &"f".repeat(OUTPUT_CHUNK_CHARS * 4), 0, 0);
        scheduler.note_input("typed", 0);
        scheduler.enqueue("typed", "echo", 0, 0);
        let events = run_until(&mut scheduler, 0);
        assert!(matches!(
            events.first(),
            Some(SchedulerEvent::Data { viewer_id: 2, .. })
        ));
        assert_eq!(delivered(&events, 1).len(), OUTPUT_CHUNK_CHARS * 2);
        run_until(&mut scheduler, 1);
        scheduler.enqueue("typed", "two", 4, 2);
        assert_eq!(delivered(&run_until(&mut scheduler, 3), 2), "");
        assert_eq!(delivered(&run_until(&mut scheduler, 4), 2), "two");
        scheduler.enqueue("typed", "three", 7, 4);
        assert_eq!(delivered(&run_until(&mut scheduler, 4), 2), "three");
    }
}
