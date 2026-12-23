use std::{
    collections::{HashMap, VecDeque},
    sync::Mutex,
};

use elo_protocol::error::{CoreError, CoreResult};
use serde::{Deserialize, Serialize};

use crate::{conflict, id, require_text};

pub const MAX_MESSAGE_TEXT: usize = 100_000;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Priority {
    Background,
    #[default]
    Normal,
    Urgent,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueLane {
    pub conversation_id: String,
    pub bot_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnqueueMessage {
    #[serde(flatten)]
    pub lane: QueueLane,
    pub text: String,
    #[serde(default)]
    pub priority: Priority,
    /// Latest draft wins while the message is pending. Unkeyed messages always retain their text.
    #[serde(default)]
    pub coalesce_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedMessage {
    pub id: String,
    #[serde(flatten)]
    pub message: EnqueueMessage,
}

#[derive(Default)]
struct QueueState {
    pending: VecDeque<QueuedMessage>,
    active: HashMap<String, QueueLane>,
}

/// Claims are exclusive per (conversation, bot). Priority takes precedence over FIFO between
/// lanes, and an earlier message always stays ahead of later messages in its own lane.
pub struct BotMessageQueue {
    max_parallel: usize,
    max_pending: usize,
    state: Mutex<QueueState>,
}

impl BotMessageQueue {
    pub fn new(max_parallel: usize, max_pending: usize) -> CoreResult<Self> {
        if max_parallel == 0 || max_pending == 0 {
            return Err(CoreError::invalid_argument("Queue limits must be positive"));
        }
        Ok(Self {
            max_parallel,
            max_pending,
            state: Mutex::default(),
        })
    }

    pub fn enqueue(&self, message: EnqueueMessage) -> CoreResult<QueuedMessage> {
        require_text(&message.lane.conversation_id, "Conversation ID", 200)?;
        require_text(&message.lane.bot_id, "Bot ID", 200)?;
        require_text(&message.text, "Message", MAX_MESSAGE_TEXT)?;
        if let Some(key) = &message.coalesce_key {
            require_text(key, "Coalescing key", 200)?;
        }
        let mut state = self
            .state
            .lock()
            .map_err(|_| CoreError::internal("Queue lock poisoned"))?;
        if let Some(existing) = state
            .pending
            .iter_mut()
            .rev()
            .find(|entry| entry.message.lane == message.lane)
            .filter(|entry| {
                message.coalesce_key.is_some() && entry.message.coalesce_key == message.coalesce_key
            })
        {
            existing.message = message;
            return Ok(existing.clone());
        }
        if state.pending.len() >= self.max_pending {
            return Err(conflict("The message queue is full"));
        }
        let entry = QueuedMessage {
            id: id("queued-message"),
            message,
        };
        state.pending.push_back(entry.clone());
        Ok(entry)
    }

    pub fn pending(&self, conversation: Option<&str>) -> CoreResult<Vec<QueuedMessage>> {
        let state = self
            .state
            .lock()
            .map_err(|_| CoreError::internal("Queue lock poisoned"))?;
        Ok(state
            .pending
            .iter()
            .filter(|entry| conversation.is_none_or(|id| entry.message.lane.conversation_id == id))
            .cloned()
            .collect())
    }

    pub fn cancel(&self, id: &str) -> CoreResult<bool> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| CoreError::internal("Queue lock poisoned"))?;
        if state.active.contains_key(id) {
            return Err(conflict("Message delivery is in progress"));
        }
        let Some(index) = state.pending.iter().position(|entry| entry.id == id) else {
            return Ok(false);
        };
        state.pending.remove(index);
        Ok(true)
    }

    pub fn claim_next(&self) -> CoreResult<Option<QueuedMessage>> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| CoreError::internal("Queue lock poisoned"))?;
        if state.active.len() >= self.max_parallel {
            return Ok(None);
        }
        let mut seen: std::collections::HashSet<_> = state.active.values().collect();
        let selected = state
            .pending
            .iter()
            .enumerate()
            .filter(|(_, entry)| seen.insert(&entry.message.lane))
            .max_by_key(|(index, entry)| (entry.message.priority, std::cmp::Reverse(*index)))
            .map(|(index, _)| index);
        let Some(entry) = selected.and_then(|index| state.pending.remove(index)) else {
            return Ok(None);
        };
        state
            .active
            .insert(entry.id.clone(), entry.message.lane.clone());
        Ok(Some(entry))
    }

    pub fn finish(&self, id: &str) -> CoreResult<bool> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| CoreError::internal("Queue lock poisoned"))?;
        Ok(state.active.remove(id).is_some())
    }
}
