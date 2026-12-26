//! Per-run speech deltas. Slow readers can detect an overrun and use the
//! final DiscussionReply instead of speaking a discontinuous fragment.
use crate::discussion_runner::Cancellation;
use serde::Serialize;
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::watch;

const CAPACITY: usize = 256;
const MAX_CHARS: usize = 40;

#[derive(Debug, Clone, Serialize)]
pub struct SpeechSegment {
    pub sequence: u64,
    pub speech: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeechPage {
    pub segments: Vec<SpeechSegment>,
    pub next_sequence: u64,
    pub gap: bool,
    pub finished: bool,
}

#[derive(Default)]
struct State {
    pending: String,
    chars: usize,
    next: u64,
    history: VecDeque<SpeechSegment>,
    closed: bool,
}

impl State {
    fn flush(&mut self) {
        self.chars = 0;
        let speech = std::mem::take(&mut self.pending);
        if speech.trim().is_empty() {
            return;
        }
        if self.history.len() == CAPACITY {
            self.history.pop_front();
        }
        self.history.push_back(SpeechSegment {
            sequence: self.next,
            speech,
        });
        self.next += 1;
    }
}

#[derive(Clone)]
pub struct SpeechStream {
    state: Arc<Mutex<State>>,
    signal: watch::Sender<u64>,
    cancellation: Cancellation,
}

impl SpeechStream {
    pub(crate) fn new(cancellation: Cancellation) -> Self {
        Self {
            state: Default::default(),
            signal: watch::channel(0).0,
            cancellation,
        }
    }

    /// Supply only new, speakable text. Never pass reasoning or tool output.
    pub fn push(&self, text: &str) {
        let mut state = self.state.lock().unwrap();
        if state.closed || self.cancellation.is_cancelled() {
            return;
        }
        let before = state.next;
        for ch in text.chars() {
            if self.cancellation.is_cancelled() {
                return;
            }
            if state.pending.ends_with('.') && ch.is_whitespace() {
                state.flush();
            }
            state.pending.push(ch);
            state.chars += 1;
            let boundary = matches!(ch, '。' | '！' | '？' | '!' | '?' | '；' | ';' | '\n');
            // Prefer a complete sentence. Keep numbers and ASCII words intact
            // across small deltas, with an absolute Qwen phrase limit.
            if boundary
                || state.chars >= 220
                || (state.chars >= 32 && ch.is_whitespace())
                || (state.chars >= MAX_CHARS && !ch.is_ascii())
            {
                state.flush();
            }
        }
        if before != state.next {
            self.signal.send_replace(state.next);
        }
    }

    /// A provider closed its spoken section but may still be writing the screen answer.
    pub fn flush(&self) {
        let mut state = self.state.lock().unwrap();
        if !state.closed && !self.cancellation.is_cancelled() {
            state.flush();
            self.signal.send_replace(state.next);
        }
    }

    /// A malformed final response cannot retract already delivered sentences.
    /// Drop only the uncommitted tail so a successful screen reply won't flush it.
    pub fn discard_pending(&self) {
        let mut state = self.state.lock().unwrap();
        state.pending.clear();
        state.chars = 0;
    }

    pub(crate) fn finish(&self, success: bool) {
        let mut state = self.state.lock().unwrap();
        if success && !self.cancellation.is_cancelled() {
            state.flush();
        } else {
            state.pending.clear();
            state.history.clear();
        }
        state.closed = true;
        self.signal.send_replace(state.next);
    }

    pub(crate) async fn page(&self, from: u64, wait: Duration) -> SpeechPage {
        let mut signal = self.signal.subscribe();
        let ready = {
            let state = self.state.lock().unwrap();
            state.closed || state.next != from
        };
        if !ready && !wait.is_zero() {
            tokio::select! {
                _ = self.cancellation.cancelled() => {},
                _ = tokio::time::timeout(wait.min(Duration::from_secs(5)), signal.changed()) => {},
            }
        }
        let state = self.state.lock().unwrap();
        let cancelled = self.cancellation.is_cancelled();
        let gap = from < state.next - state.history.len() as u64 || from > state.next;
        SpeechPage {
            segments: if gap || cancelled {
                vec![]
            } else {
                state
                    .history
                    .iter()
                    .filter(|s| s.sequence >= from)
                    .cloned()
                    .collect()
            },
            next_sequence: state.next,
            gap,
            finished: state.closed || cancelled,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn unicode_segments_have_cursors_and_cancellation_suppresses_late_audio() {
        let cancel = Cancellation::default();
        let stream = SpeechStream::new(cancel.clone());
        stream.push("第一句可以马上开始播报。剩余");
        let page = stream.page(0, Duration::ZERO).await;
        assert_eq!(page.segments[0].speech, "第一句可以马上开始播报。");
        assert!(!page.finished);
        stream.push("内容。");
        assert_eq!(
            stream.page(1, Duration::ZERO).await.segments[0].speech,
            "剩余内容。"
        );
        cancel.cancel();
        stream.push("不要播放。");
        let page = stream.page(0, Duration::ZERO).await;
        assert!(page.finished && page.segments.is_empty());
    }

    #[tokio::test]
    async fn decimals_are_not_sent_as_incomplete_sentences() {
        let stream = SpeechStream::new(Cancellation::default());
        stream.push("The threshold is 12.");
        assert!(stream.page(0, Duration::ZERO).await.segments.is_empty());
        stream.push("75 ms.");
        stream.flush();
        let page = stream.page(0, Duration::ZERO).await;
        assert_eq!(page.segments[0].speech, "The threshold is 12.75 ms.");
        assert!(!page.finished);
    }

    #[tokio::test]
    async fn malformed_final_reply_drops_only_uncommitted_speech() {
        let stream = SpeechStream::new(Cancellation::default());
        stream.push("结论。后续细节");
        stream.discard_pending();
        stream.finish(true);
        let page = stream.page(0, Duration::ZERO).await;
        assert!(page.finished);
        assert_eq!(page.segments.len(), 1);
        assert_eq!(page.segments[0].speech, "结论。");
    }

    #[tokio::test]
    async fn bounded_history_reports_lag_and_flushes_final_tail() {
        let stream = SpeechStream::new(Cancellation::default());
        stream.push(&"中".repeat(MAX_CHARS * CAPACITY + 1));
        stream.finish(true);
        let page = stream.page(0, Duration::ZERO).await;
        assert!(page.gap && page.finished && page.segments.is_empty());
        let tail = stream.page(CAPACITY as u64, Duration::ZERO).await;
        assert_eq!(tail.segments[0].speech, "中");
    }
}
