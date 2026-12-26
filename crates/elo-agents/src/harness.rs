use std::collections::BTreeMap;
use std::future::Future;
use std::io::{self, Write};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde::Serialize;
use serde_json::Value;
use tokio::sync::{oneshot, watch};
use tokio::time::Instant;

use crate::model::{
    ApprovalDecision, ApprovalRequest, ApprovalState, MessageRole, Prompt, Thread, ThreadBackend,
    Turn, TurnItem, TurnStatus, cancelled, conflict, new_id, now_ms,
};

#[derive(Default, Clone)]
pub struct Harness {
    state: Arc<Mutex<State>>,
}

#[derive(Default)]
struct State {
    closed: bool,
    threads: BTreeMap<String, Thread>,
    turns: BTreeMap<String, Arc<Turn>>,
    running: BTreeMap<String, watch::Sender<bool>>,
    approvals: BTreeMap<String, ApprovalRequest>,
    pending: BTreeMap<String, Pending>,
}

struct Pending {
    deadline: Instant,
    reply: oneshot::Sender<ApprovalState>,
}

const SNAPSHOT_MAX_BYTES: usize = 4 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SnapshotPage {
    thread: Thread,
    turns: Vec<Turn>,
    truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    omitted_turn_id: Option<String>,
}

fn json_size(value: &impl Serialize, budget: usize) -> Option<usize> {
    struct Budget(usize);
    impl Write for Budget {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.0 = self
                .0
                .checked_sub(bytes.len())
                .ok_or(io::ErrorKind::WriteZero)?;
            Ok(bytes.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    let mut remaining = Budget(budget);
    serde_json::to_writer(&mut remaining, value).ok()?;
    Some(budget - remaining.0)
}

#[cfg(test)]
mod snapshot_tests {
    use super::*;

    #[test]
    fn completed_turns_share_storage_and_skip_live_turns() {
        let harness = Harness::default();
        let thread = harness
            .create_thread(ThreadBackend::DailyChat, "test".into(), None, None)
            .unwrap();
        let (_, run) = harness.begin(&thread.id, Prompt::text("first")).unwrap();
        run.append_text("answer", "response", false);
        run.finish(Ok(()));
        let before = harness.completed(&thread.id).unwrap();
        let (_, next) = harness.begin(&thread.id, Prompt::text("second")).unwrap();
        let after = harness.completed(&thread.id).unwrap();
        assert_eq!(after.len(), 1);
        assert!(Arc::ptr_eq(&before[0], &after[0]));
        next.finish(Ok(()));
    }

    #[test]
    fn oversized_turn_returns_bounded_page_and_cursor() {
        let harness = Harness::default();
        let thread = harness
            .create_thread(ThreadBackend::Codex, "test".into(), None, None)
            .unwrap();
        let (oldest, run) = harness.begin(&thread.id, Prompt::text("small")).unwrap();
        run.finish(Ok(()));
        let (oversized, run) = harness
            .begin(&thread.id, Prompt::text("large".repeat(SNAPSHOT_MAX_BYTES)))
            .unwrap();
        run.finish(Ok(()));
        let page = harness
            .snapshot_page(&thread.id, None, None, Some(1024), None)
            .unwrap();
        assert!(serde_json::to_vec(&page).unwrap().len() <= 1024);
        assert!(page.truncated && page.turns.is_empty());
        assert_eq!(page.omitted_turn_id.as_deref(), Some(oversized.id.as_str()));
        let previous = harness
            .snapshot_page(
                &thread.id,
                None,
                None,
                Some(1024),
                page.next_cursor.as_deref(),
            )
            .unwrap();
        assert_eq!(previous.thread.turn_ids, [oldest.id]);
        assert!(!previous.truncated);
    }
}

impl Harness {
    pub fn create_thread(
        &self,
        backend: ThreadBackend,
        agent_id: String,
        remote_id: Option<String>,
        title: Option<String>,
    ) -> CoreResult<Thread> {
        let title = title.map(validate_title).transpose()?;
        let mut state = self.state.lock().unwrap();
        state.ensure_open()?;
        let thread = Thread {
            id: new_id(),
            backend,
            agent_id,
            remote_id,
            title,
            created_at_ms: now_ms(),
            turn_ids: Vec::new(),
        };
        state.threads.insert(thread.id.clone(), thread.clone());
        Ok(thread)
    }

    pub fn threads(&self) -> Vec<Thread> {
        let mut threads: Vec<_> = self
            .state
            .lock()
            .unwrap()
            .threads
            .values()
            .cloned()
            .collect();
        threads.sort_by(|a, b| {
            b.created_at_ms
                .cmp(&a.created_at_ms)
                .then_with(|| a.id.cmp(&b.id))
        });
        threads
    }

    pub fn thread(&self, id: &str) -> CoreResult<Thread> {
        self.state
            .lock()
            .unwrap()
            .threads
            .get(id)
            .cloned()
            .ok_or_else(|| CoreError::not_found("Thread not found"))
    }

    pub fn turns(&self, thread_id: &str) -> CoreResult<Vec<Turn>> {
        self.snapshot(thread_id).map(|(_, turns)| turns)
    }

    pub fn snapshot(&self, thread_id: &str) -> CoreResult<(Thread, Vec<Turn>)> {
        let (thread, turns) = self.shared_snapshot(thread_id)?;
        Ok((thread, turns.iter().map(|turn| (**turn).clone()).collect()))
    }

    fn shared_snapshot(&self, thread_id: &str) -> CoreResult<(Thread, Vec<Arc<Turn>>)> {
        let state = self.state.lock().unwrap();
        let thread = state
            .threads
            .get(thread_id)
            .ok_or_else(|| CoreError::not_found("Thread not found"))?;
        let turns = thread
            .turn_ids
            .iter()
            .map(|id| state.turns[id].clone())
            .collect();
        Ok((thread.clone(), turns))
    }

    pub(crate) fn needs_title(&self, thread_id: &str) -> CoreResult<bool> {
        self.state
            .lock()
            .unwrap()
            .threads
            .get(thread_id)
            .map(|thread| thread.title.is_none())
            .ok_or_else(|| CoreError::not_found("Thread not found"))
    }

    pub(crate) fn completed(&self, thread_id: &str) -> CoreResult<Vec<Arc<Turn>>> {
        let state = self.state.lock().unwrap();
        let thread = state
            .threads
            .get(thread_id)
            .ok_or_else(|| CoreError::not_found("Thread not found"))?;
        Ok(thread
            .turn_ids
            .iter()
            .map(|id| &state.turns[id])
            .filter(|turn| turn.status == TurnStatus::Completed)
            .cloned()
            .collect())
    }

    pub(crate) fn snapshot_page(
        &self,
        thread_id: &str,
        backend: Option<ThreadBackend>,
        max_turns: Option<usize>,
        max_bytes: Option<usize>,
        cursor: Option<&str>,
    ) -> CoreResult<SnapshotPage> {
        let limit = max_turns.unwrap_or(usize::MAX);
        if limit == 0 {
            return Err(CoreError::invalid_argument("maxTurns must be positive"));
        }
        let budget = max_bytes
            .unwrap_or(SNAPSHOT_MAX_BYTES)
            .min(SNAPSHOT_MAX_BYTES);
        let too_small =
            || CoreError::invalid_argument("maxBytes is too small for snapshot metadata");
        let state = self.state.lock().unwrap();
        let thread = state
            .threads
            .get(thread_id)
            .ok_or_else(|| CoreError::not_found("Thread not found"))?;
        if backend.is_some_and(|backend| thread.backend != backend) {
            return Err(CoreError::not_found("Daily Chat thread not found"));
        }
        let end = match cursor {
            Some(cursor) => thread
                .turn_ids
                .iter()
                .position(|id| id == cursor)
                .ok_or_else(|| CoreError::invalid_argument("Invalid snapshot cursor"))?,
            None => thread.turn_ids.len(),
        };
        let mut page = SnapshotPage {
            thread: Thread {
                id: thread.id.clone(),
                backend: thread.backend,
                agent_id: thread.agent_id.clone(),
                remote_id: thread.remote_id.clone(),
                title: thread.title.clone(),
                created_at_ms: thread.created_at_ms,
                turn_ids: Vec::new(),
            },
            turns: Vec::new(),
            truncated: false,
            next_cursor: None,
            omitted_turn_id: None,
        };
        let mut used = json_size(&page, budget).ok_or_else(too_small)?;
        let mut start = end;
        while start > 0 && page.turns.len() < limit {
            let id = &thread.turn_ids[start - 1];
            // Both arrays grow together. Turn IDs are generated UUIDs and need no escaping.
            let separators = if page.turns.is_empty() { 0 } else { 2 };
            let id_bytes = id.len() + 2 + separators;
            let cursor_bytes = if start > 1 {
                r#","nextCursor":"""#.len() + id.len()
            } else {
                0
            };
            let remaining = budget.saturating_sub(used + id_bytes + cursor_bytes);
            let turn = state.turns[id].as_ref();
            let Some(turn_bytes) = json_size(turn, remaining) else {
                if page.turns.is_empty() {
                    // A single turn may exceed even the default budget. Report its ID
                    // and advance so callers can still page through older turns.
                    page.omitted_turn_id = Some(id.clone());
                    start -= 1;
                }
                break;
            };
            used += id_bytes + turn_bytes;
            page.thread.turn_ids.push(id.clone());
            page.turns.push(turn.clone());
            start -= 1;
        }
        page.truncated = start > 0 || page.omitted_turn_id.is_some();
        if start > 0 {
            page.next_cursor = Some(thread.turn_ids[start].clone());
        }
        page.thread.turn_ids.reverse();
        page.turns.reverse();
        // Covers the empty page for an oversized turn, including its extra metadata.
        json_size(&page, budget).ok_or_else(too_small)?;
        Ok(page)
    }

    pub fn turn(&self, id: &str) -> CoreResult<Turn> {
        self.state
            .lock()
            .unwrap()
            .turns
            .get(id)
            .map(|turn| turn.as_ref().clone())
            .ok_or_else(|| CoreError::not_found("Turn not found"))
    }

    pub fn rename(&self, id: &str, title: String) -> CoreResult<Thread> {
        let title = validate_title(title)?;
        let mut state = self.state.lock().unwrap();
        let thread = state
            .threads
            .get_mut(id)
            .ok_or_else(|| CoreError::not_found("Thread not found"))?;
        thread.title = Some(title);
        Ok(thread.clone())
    }

    pub(crate) fn set_first_title(&self, id: &str, title: String) {
        if let Some(thread) = self.state.lock().unwrap().threads.get_mut(id)
            && thread.title.is_none()
        {
            thread.title = Some(title);
        }
    }

    pub fn begin(&self, thread_id: &str, prompt: Prompt) -> CoreResult<(Turn, TurnRun)> {
        prompt.validate()?;
        let mut state = self.state.lock().unwrap();
        state.ensure_open()?;
        let thread = state
            .threads
            .get(thread_id)
            .ok_or_else(|| CoreError::not_found("Thread not found"))?;
        if thread
            .turn_ids
            .last()
            .is_some_and(|id| state.running.contains_key(id))
        {
            return Err(conflict("Thread already has a running turn"));
        }
        let turn = Turn {
            id: new_id(),
            thread_id: thread_id.to_owned(),
            status: TurnStatus::Running,
            items: vec![TurnItem::Message {
                id: new_id(),
                role: MessageRole::User,
                text: prompt.text,
                images: prompt.images,
            }],
            started_at_ms: now_ms(),
            finished_at_ms: None,
        };
        let (cancel, cancellation) = watch::channel(false);
        state.running.insert(turn.id.clone(), cancel);
        state.turns.insert(turn.id.clone(), Arc::new(turn.clone()));
        state
            .threads
            .get_mut(thread_id)
            .unwrap()
            .turn_ids
            .push(turn.id.clone());
        let run = TurnRun {
            harness: self.clone(),
            thread_id: thread_id.to_owned(),
            id: turn.id.clone(),
            cancellation,
        };
        Ok((turn, run))
    }

    pub fn cancel(&self, turn_id: &str) -> CoreResult<Turn> {
        let mut state = self.state.lock().unwrap();
        let turn = state
            .turns
            .get(turn_id)
            .cloned()
            .ok_or_else(|| CoreError::not_found("Turn not found"))?;
        if let Some(signal) = state.running.get(turn_id) {
            signal.send_replace(true);
            state.cancel_approvals(turn_id);
        }
        drop(state);
        Ok(turn.as_ref().clone())
    }

    pub fn approval(&self, id: &str) -> CoreResult<ApprovalRequest> {
        let mut state = self.state.lock().unwrap();
        state.expire(id);
        state
            .approvals
            .get(id)
            .cloned()
            .ok_or_else(|| CoreError::not_found("Approval not found"))
    }

    pub fn pending_approvals(&self, thread_id: Option<&str>) -> Vec<ApprovalRequest> {
        let mut state = self.state.lock().unwrap();
        let ids: Vec<_> = state.pending.keys().cloned().collect();
        ids.into_iter()
            .filter_map(|id| {
                state.expire(&id);
                let request = &state.approvals[&id];
                (request.state == ApprovalState::Pending
                    && thread_id.is_none_or(|thread_id| request.thread_id == thread_id))
                .then(|| request.clone())
            })
            .collect()
    }

    pub fn resolve_approval(
        &self,
        id: &str,
        decision: ApprovalDecision,
    ) -> CoreResult<ApprovalRequest> {
        let mut state = self.state.lock().unwrap();
        state.expire(id);
        let request = state
            .approvals
            .get(id)
            .ok_or_else(|| CoreError::not_found("Approval not found"))?;
        if request.state != ApprovalState::Pending {
            return Err(conflict("Approval is no longer pending"));
        }
        if !request.decisions.contains(&decision) {
            return Err(CoreError::invalid_argument(
                "Decision is unavailable for this request",
            ));
        }
        state.settle(id, ApprovalState::Resolved { decision });
        Ok(state.approvals[id].clone())
    }

    pub(crate) fn shutdown(&self) {
        let mut state = self.state.lock().unwrap();
        state.closed = true;
        for (id, signal) in std::mem::take(&mut state.running) {
            signal.send_replace(true);
            let turn = Arc::make_mut(state.turns.get_mut(&id).unwrap());
            turn.finished_at_ms = Some(now_ms());
            turn.status = TurnStatus::Cancelled;
        }
        let ids: Vec<_> = state.pending.keys().cloned().collect();
        for id in ids {
            state.settle(&id, ApprovalState::Cancelled);
        }
    }
}

impl State {
    fn ensure_open(&self) -> CoreResult<()> {
        if self.closed {
            return Err(CoreError::new(
                ErrorCode::Unavailable,
                "Agent harness is shut down",
            ));
        }
        Ok(())
    }

    fn current_turn(&mut self, id: &str) -> Option<&mut Turn> {
        if *self.running.get(id)?.borrow() {
            return None;
        }
        self.turns.get_mut(id).map(Arc::make_mut)
    }

    fn settle(&mut self, id: &str, status: ApprovalState) {
        let Some(pending) = self.pending.remove(id) else {
            return;
        };
        let request = self.approvals.get_mut(id).unwrap();
        request.state = status;
        let turn = Arc::make_mut(self.turns.get_mut(&request.turn_id).unwrap());
        if let Some(TurnItem::ApprovalRequest { request, .. }) =
            turn.items.iter_mut().find(|item| item.id() == id)
        {
            request.state = status;
        }
        let _ = pending.reply.send(status);
    }

    fn expire(&mut self, id: &str) {
        if self
            .pending
            .get(id)
            .is_some_and(|p| Instant::now() >= p.deadline)
        {
            self.settle(id, ApprovalState::TimedOut);
        }
    }

    fn cancel_approvals(&mut self, turn_id: &str) {
        let ids: Vec<_> = self
            .pending
            .keys()
            .filter(|&id| self.approvals[id].turn_id == turn_id)
            .cloned()
            .collect();
        for id in ids {
            self.settle(&id, ApprovalState::Cancelled);
        }
    }
}

#[derive(Clone)]
pub struct TurnRun {
    harness: Harness,
    pub thread_id: String,
    pub id: String,
    cancellation: watch::Receiver<bool>,
}

impl TurnRun {
    pub fn is_cancelled(&self) -> bool {
        *self.cancellation.borrow()
    }

    pub async fn cancelled(&self) {
        let mut receiver = self.cancellation.clone();
        let _ = receiver.wait_for(|value| *value).await;
    }

    pub fn put(&self, item: TurnItem) {
        if matches!(item, TurnItem::ApprovalRequest { .. }) {
            return;
        }
        if let Some(turn) = self.harness.state.lock().unwrap().current_turn(&self.id) {
            if let Some(previous) = turn.items.iter_mut().find(|old| old.id() == item.id()) {
                if !matches!(previous, TurnItem::ApprovalRequest { .. }) {
                    *previous = item;
                }
            } else {
                turn.items.push(item);
            }
        }
    }

    pub fn append_text(&self, id: &str, text: &str, reasoning: bool) {
        if text.is_empty() {
            return;
        }
        let mut state = self.harness.state.lock().unwrap();
        let Some(turn) = state.current_turn(&self.id) else {
            return;
        };
        match turn.items.iter_mut().find(|item| item.id() == id) {
            Some(TurnItem::Message {
                role: MessageRole::Assistant,
                text: current,
                ..
            })
            | Some(TurnItem::Reasoning { text: current, .. }) => current.push_str(text),
            None if reasoning => turn.items.push(TurnItem::Reasoning {
                id: id.to_owned(),
                text: text.to_owned(),
            }),
            None => turn.items.push(TurnItem::Message {
                id: id.to_owned(),
                role: MessageRole::Assistant,
                text: text.to_owned(),
                images: Vec::new(),
            }),
            _ => {}
        }
    }

    pub fn launch<F>(&self, task: F)
    where
        F: Future<Output = CoreResult<()>> + Send + 'static,
    {
        let mut completion = TurnCompletion(Some(self.clone()));
        tokio::spawn(async move {
            let result = task.await;
            completion.0.take().unwrap().finish(result);
        });
    }

    pub fn finish(&self, result: CoreResult<()>) {
        let mut state = self.harness.state.lock().unwrap();
        let Some(signal) = state.running.remove(&self.id) else {
            return;
        };
        state.cancel_approvals(&self.id);
        let turn = Arc::make_mut(state.turns.get_mut(&self.id).unwrap());
        turn.finished_at_ms = Some(now_ms());
        turn.status = match result {
            _ if *signal.borrow() => TurnStatus::Cancelled,
            Ok(()) => TurnStatus::Completed,
            Err(error) if error.code == ErrorCode::Cancelled => TurnStatus::Cancelled,
            Err(error) => {
                turn.items.push(TurnItem::Error {
                    id: new_id(),
                    error,
                });
                TurnStatus::Failed
            }
        };
    }

    pub async fn request_approval(
        &self,
        method: &str,
        details: Value,
        decisions: Vec<ApprovalDecision>,
        timeout: Duration,
    ) -> ApprovalState {
        let id = new_id();
        let deadline = Instant::now() + timeout;
        let (reply, mut decision) = oneshot::channel();
        {
            let mut state = self.harness.state.lock().unwrap();
            let Some(turn) = state.current_turn(&self.id) else {
                return ApprovalState::Cancelled;
            };
            let request = ApprovalRequest {
                id: id.clone(),
                thread_id: self.thread_id.clone(),
                turn_id: self.id.clone(),
                method: method.to_owned(),
                details,
                decisions,
                expires_at_ms: now_ms()
                    .saturating_add(timeout.as_millis().try_into().unwrap_or(i64::MAX)),
                state: ApprovalState::Pending,
            };
            turn.items.push(TurnItem::ApprovalRequest {
                id: id.clone(),
                request: request.clone(),
            });
            state.approvals.insert(id.clone(), request);
            state
                .pending
                .insert(id.clone(), Pending { deadline, reply });
        }
        let _guard = CancelApproval {
            harness: self.harness.clone(),
            id: id.clone(),
        };
        tokio::select! {
            result = &mut decision => result.unwrap_or(ApprovalState::Cancelled),
            () = tokio::time::sleep_until(deadline) => {
                self.harness.state.lock().unwrap().state_after_expiry(&id)
            }
        }
    }
}

impl State {
    fn state_after_expiry(&mut self, id: &str) -> ApprovalState {
        self.settle(id, ApprovalState::TimedOut);
        self.approvals[id].state
    }
}

struct CancelApproval {
    harness: Harness,
    id: String,
}

impl Drop for CancelApproval {
    fn drop(&mut self) {
        self.harness
            .state
            .lock()
            .unwrap()
            .settle(&self.id, ApprovalState::Cancelled);
    }
}

struct TurnCompletion(Option<TurnRun>);

impl Drop for TurnCompletion {
    fn drop(&mut self) {
        if let Some(run) = self.0.take() {
            run.finish(Err(if run.is_cancelled() {
                cancelled()
            } else {
                CoreError::internal("Turn worker ended unexpectedly")
            }));
        }
    }
}

pub(crate) fn validate_title(title: String) -> CoreResult<String> {
    let title = title.trim();
    if title.is_empty() || title.chars().count() > 200 || title.chars().any(char::is_control) {
        return Err(CoreError::invalid_argument(
            "Expected a nonempty title of up to 200 characters",
        ));
    }
    Ok(title.to_owned())
}
