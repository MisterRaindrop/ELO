use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tokio::sync::broadcast;

use crate::protocol::{PushEvent, PushKind};

#[derive(Debug, Clone, Serialize)]
pub struct NumberedEvent {
    pub id: u64,
    #[serde(flatten)]
    pub event: PushEvent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("event history is unavailable for this cursor")]
pub struct ReplayGap;

struct Ring {
    last: u64,
    events: VecDeque<Arc<NumberedEvent>>,
}

pub struct EventHub {
    capacity: usize,
    ring: Mutex<Ring>,
    live: broadcast::Sender<Arc<NumberedEvent>>,
}

impl EventHub {
    pub fn has_subscribers(&self) -> bool {
        self.live.receiver_count() != 0
    }

    /// iOS refreshes the workspace on the existing "workspace" wire event.
    pub fn workspace_changed(&self) {
        self.publish(PushEvent {
            kind: PushKind::Workspace,
            chat_id: None,
            revision: None,
            ts: Some(crate::auth::now_ms()),
        });
    }

    pub fn new(capacity: usize) -> Self {
        let capacity = capacity.clamp(1, 4096);
        let (live, _) = broadcast::channel(capacity);
        Self {
            capacity,
            ring: Mutex::new(Ring {
                last: 0,
                events: VecDeque::new(),
            }),
            live,
        }
    }

    pub fn publish(&self, event: PushEvent) -> u64 {
        let mut ring = self.ring.lock().unwrap();
        ring.last = ring.last.checked_add(1).expect("event ID exhausted");
        let event = Arc::new(NumberedEvent {
            id: ring.last,
            event,
        });
        if ring.events.len() == self.capacity {
            ring.events.pop_front();
        }
        ring.events.push_back(event.clone());
        let _ = self.live.send(event);
        ring.last
    }

    pub fn subscribe(&self, after: Option<u64>) -> Result<EventFeed, ReplayGap> {
        let ring = self.ring.lock().unwrap();
        let replay = if let Some(id) = after {
            if id > ring.last || ring.events.front().is_some_and(|first| id < first.id - 1) {
                return Err(ReplayGap);
            }
            ring.events
                .iter()
                .filter(|event| event.id > id)
                .cloned()
                .collect()
        } else {
            VecDeque::new()
        };
        Ok(EventFeed {
            replay,
            live: self.live.subscribe(),
        })
    }
}

pub struct EventFeed {
    replay: VecDeque<Arc<NumberedEvent>>,
    live: broadcast::Receiver<Arc<NumberedEvent>>,
}

impl EventFeed {
    pub async fn next(&mut self) -> Result<Arc<NumberedEvent>, ReplayGap> {
        if let Some(event) = self.replay.pop_front() {
            return Ok(event);
        }
        self.live.recv().await.map_err(|_| ReplayGap)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::PushKind;

    #[tokio::test]
    async fn replay_precedes_live_and_rejects_gap() {
        let event = || PushEvent {
            kind: PushKind::Workspace,
            chat_id: None,
            revision: None,
            ts: None,
        };
        let hub = EventHub::new(2);
        assert_eq!(hub.publish(event()), 1);
        hub.publish(event());
        let mut feed = hub.subscribe(Some(1)).unwrap();
        hub.publish(event());
        assert_eq!(feed.next().await.unwrap().id, 2);
        assert_eq!(feed.next().await.unwrap().id, 3);
        assert!(hub.subscribe(Some(0)).is_err());
        assert!(hub.subscribe(Some(4)).is_err());
    }
}
