use crate::speech::{SpeechPage, SpeechStream};
use crate::{conflict, valid_id};
use async_trait::async_trait;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, VecDeque},
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};
use tokio::sync::watch;

#[derive(Clone)]
pub struct Cancellation(watch::Sender<bool>);

impl Default for Cancellation {
    fn default() -> Self {
        Self(watch::channel(false).0)
    }
}

impl Cancellation {
    pub fn cancel(&self) {
        self.0.send_replace(true);
    }
    pub fn is_cancelled(&self) -> bool {
        *self.0.borrow()
    }

    pub async fn cancelled(&self) {
        let mut signal = self.0.subscribe();
        let _ = signal.wait_for(|cancelled| *cancelled).await;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunKind {
    Chat,
    Queue,
    Mobile,
    Live,
}

#[derive(Clone)]
struct RunEntry {
    id: String,
    kind: RunKind,
    cancellation: Cancellation,
}

pub struct RunRegistry {
    active: Mutex<BTreeMap<String, RunEntry>>,
    revision: watch::Sender<u64>,
    capacity: usize,
    reserved_live: usize,
}

impl Default for RunRegistry {
    fn default() -> Self {
        Self {
            reserved_live: 1,
            ..Self::new(16)
        }
    }
}

impl RunRegistry {
    pub fn new(capacity: usize) -> Self {
        Self {
            active: Mutex::new(BTreeMap::new()),
            revision: watch::channel(0).0,
            capacity: capacity.max(1),
            reserved_live: 0,
        }
    }

    pub fn is_busy(&self, discussion_id: &str) -> bool {
        self.active().contains_key(discussion_id)
    }

    pub fn is_call_active(&self, discussion_id: &str) -> bool {
        self.active()
            .get(discussion_id)
            .is_some_and(|entry| entry.kind == RunKind::Live)
    }

    pub fn active_count(&self) -> usize {
        self.active().len()
    }

    pub fn cancel_for(&self, discussion_id: &str) {
        if let Some(entry) = self.active().get(discussion_id) {
            entry.cancellation.cancel();
        }
    }

    pub fn cancel_all(&self) {
        for entry in self.active().values() {
            entry.cancellation.cancel();
        }
    }

    pub fn try_register(
        self: &Arc<Self>,
        discussion_id: &str,
        run_id: &str,
        kind: RunKind,
    ) -> CoreResult<RunLease> {
        if !valid_id(discussion_id) || !valid_id(run_id) {
            return Err(CoreError::invalid_argument("Invalid discussion or run ID"));
        }
        self.try_acquire(discussion_id, run_id, kind, Cancellation::default())
            .ok_or_else(|| conflict("Voice run admission is occupied"))
    }

    fn active(&self) -> MutexGuard<'_, BTreeMap<String, RunEntry>> {
        self.active
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn try_acquire(
        self: &Arc<Self>,
        discussion_id: &str,
        id: &str,
        kind: RunKind,
        cancellation: Cancellation,
    ) -> Option<RunLease> {
        let mut active = self.active();
        if cancellation.is_cancelled()
            || active.len() == self.capacity
            || (kind != RunKind::Live
                && self.reserved_live != 0
                && active
                    .values()
                    .filter(|entry| entry.kind != RunKind::Live)
                    .count()
                    >= self.capacity - self.reserved_live)
            || active.contains_key(discussion_id)
            || active.values().any(|entry| entry.id == id)
        {
            return None;
        }
        active.insert(
            discussion_id.into(),
            RunEntry {
                id: id.into(),
                kind,
                cancellation: cancellation.clone(),
            },
        );
        Some(RunLease {
            registry: self.clone(),
            discussion_id: discussion_id.into(),
            cancellation,
        })
    }

    async fn acquire(
        self: &Arc<Self>,
        input: &DiscussionJob,
        cancellation: &Cancellation,
    ) -> Option<RunLease> {
        let mut changes = self.revision.subscribe();
        loop {
            if let Some(lease) = self.try_acquire(
                &input.discussion_id,
                &input.id,
                input.kind,
                cancellation.clone(),
            ) {
                return Some(lease);
            }
            tokio::select! {
                biased;
                () = cancellation.cancelled() => return None,
                _ = changes.changed() => {}
            }
        }
    }
}

pub struct RunLease {
    registry: Arc<RunRegistry>,
    discussion_id: String,
    cancellation: Cancellation,
}

impl RunLease {
    pub fn cancellation(&self) -> Cancellation {
        self.cancellation.clone()
    }
}

impl Drop for RunLease {
    fn drop(&mut self) {
        self.registry.active().remove(&self.discussion_id);
        self.registry
            .revision
            .send_modify(|revision| *revision = revision.wrapping_add(1));
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscussionJob {
    pub id: String,
    pub discussion_id: String,
    pub kind: RunKind,
    pub language: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct DiscussionReply {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speech: Option<String>,
}

#[async_trait]
pub trait DiscussionDispatcher: Send + Sync {
    async fn dispatch(
        &self,
        job: DiscussionJob,
        cancellation: Cancellation,
    ) -> CoreResult<DiscussionReply>;

    async fn dispatch_stream(
        &self,
        job: DiscussionJob,
        cancellation: Cancellation,
        stream: SpeechStream,
    ) -> CoreResult<DiscussionReply> {
        let reply = self.dispatch(job, cancellation).await?;
        if let Some(speech) = &reply.speech {
            stream.push(speech);
        }
        Ok(reply)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum RunStatus {
    Queued,
    Running,
    Completed { reply: DiscussionReply },
    Failed { error: CoreError },
    Cancelled,
}

impl RunStatus {
    fn finished(&self) -> bool {
        !matches!(self, Self::Queued | Self::Running)
    }
}

#[derive(Clone)]
pub struct QueuedRun {
    pub id: String,
    pub discussion_id: String,
    status: watch::Receiver<RunStatus>,
    speech: SpeechStream,
}

impl QueuedRun {
    pub fn status(&self) -> RunStatus {
        self.status.borrow().clone()
    }

    pub async fn speech_from(&self, sequence: u64, wait: Duration) -> SpeechPage {
        self.speech.page(sequence, wait).await
    }

    pub async fn wait(mut self) -> RunStatus {
        match self.status.wait_for(RunStatus::finished).await {
            Ok(status) => status.clone(),
            Err(_) => RunStatus::Failed {
                error: CoreError::internal("Voice discussion worker stopped"),
            },
        }
    }
}

struct Job {
    data: DiscussionJob,
    status: watch::Sender<RunStatus>,
    speech: SpeechStream,
    cancellation: Cancellation,
}

impl Job {
    fn handle(&self) -> QueuedRun {
        QueuedRun {
            id: self.data.id.clone(),
            discussion_id: self.data.discussion_id.clone(),
            status: self.status.subscribe(),
            speech: self.speech.clone(),
        }
    }
}

#[derive(Default)]
struct DiscussionQueue {
    pending: VecDeque<Arc<Job>>,
    current: Option<Arc<Job>>,
}

#[derive(Default)]
struct QueueState {
    queues: BTreeMap<String, DiscussionQueue>,
    jobs: BTreeMap<String, Arc<Job>>,
    completed: VecDeque<String>,
    closed: bool,
}

pub struct DiscussionQueueRunner {
    registry: Arc<RunRegistry>,
    dispatcher: Arc<dyn DiscussionDispatcher>,
    state: Mutex<QueueState>,
    active_queues: watch::Sender<usize>,
}

impl DiscussionQueueRunner {
    pub fn new(registry: Arc<RunRegistry>, dispatcher: Arc<dyn DiscussionDispatcher>) -> Arc<Self> {
        Arc::new(Self {
            registry,
            dispatcher,
            state: Mutex::new(QueueState::default()),
            active_queues: watch::channel(0).0,
        })
    }

    pub fn enqueue(self: &Arc<Self>, data: DiscussionJob) -> CoreResult<QueuedRun> {
        if !valid_id(&data.id)
            || !valid_id(&data.discussion_id)
            || data.kind == RunKind::Live
            || !crate::service::valid_language(&data.language)
            || data.text.trim().is_empty()
            || data.text.len() > 64_000
        {
            return Err(CoreError::invalid_argument("Invalid voice discussion job"));
        }
        let mut state = self.state();
        if state.closed {
            return Err(CoreError::new(
                ErrorCode::Unavailable,
                "Voice discussion runner is closed",
            ));
        }
        if state.jobs.contains_key(&data.id) {
            return Err(conflict("Voice discussion run ID already used"));
        }
        let discussion_id = data.discussion_id.clone();
        let start_worker = !state.queues.contains_key(&discussion_id);
        if start_worker && state.queues.len() >= 128 {
            return Err(CoreError::retryable(
                ErrorCode::Unavailable,
                "Too many active voice discussion queues",
            ));
        }
        let queue = state.queues.entry(discussion_id.clone()).or_default();
        if queue.pending.len() + usize::from(queue.current.is_some()) >= 20 {
            return Err(conflict("Voice discussion queue is full"));
        }

        let cancellation = Cancellation::default();
        let job = Arc::new(Job {
            data,
            status: watch::channel(RunStatus::Queued).0,
            speech: SpeechStream::new(cancellation.clone()),
            cancellation,
        });
        queue.pending.push_back(job.clone());
        state.jobs.insert(job.data.id.clone(), job.clone());
        if start_worker {
            self.active_queues.send_replace(state.queues.len());
            let runner = self.clone();
            tokio::spawn(async move { runner.drain(&discussion_id).await });
        }
        Ok(job.handle())
    }

    pub fn get(&self, id: &str) -> Option<QueuedRun> {
        self.state().jobs.get(id).map(|job| job.handle())
    }

    pub fn cancel_run(&self, discussion_id: &str, run_id: &str) -> bool {
        let mut state = self.state();
        let Some(queue) = state.queues.get_mut(discussion_id) else {
            return false;
        };
        if let Some(index) = queue.pending.iter().position(|job| job.data.id == run_id) {
            let job = queue.pending.remove(index).expect("queue position exists");
            job.cancellation.cancel();
            Self::finish(&mut state, &job, RunStatus::Cancelled);
            return true;
        }
        if let Some(job) = queue.current.as_ref().filter(|job| job.data.id == run_id) {
            job.cancellation.cancel();
            return true;
        }
        false
    }

    pub fn cancel_discussion(&self, discussion_id: &str) -> bool {
        let mut state = self.state();
        let Some(queue) = state.queues.get_mut(discussion_id) else {
            return false;
        };
        if let Some(job) = &queue.current {
            job.cancellation.cancel();
        }
        let pending = std::mem::take(&mut queue.pending);
        for job in pending {
            job.cancellation.cancel();
            Self::finish(&mut state, &job, RunStatus::Cancelled);
        }
        true
    }

    pub async fn shutdown(&self) {
        let mut active = self.active_queues.subscribe();
        let discussions = {
            let mut state = self.state();
            state.closed = true;
            state.queues.keys().cloned().collect::<Vec<_>>()
        };
        for discussion_id in discussions {
            self.cancel_discussion(&discussion_id);
        }
        let _ = active.wait_for(|count| *count == 0).await;
    }

    fn state(&self) -> MutexGuard<'_, QueueState> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn finish(state: &mut QueueState, job: &Job, status: RunStatus) {
        job.speech
            .finish(matches!(status, RunStatus::Completed { .. }));
        job.status.send_replace(status);
        state.completed.push_back(job.data.id.clone());
        if state.completed.len() > 256
            && let Some(id) = state.completed.pop_front()
        {
            state.jobs.remove(&id);
        }
    }

    fn next(&self, discussion_id: &str) -> Option<Arc<Job>> {
        let mut state = self.state();
        let queue = state
            .queues
            .get_mut(discussion_id)
            .expect("drain owns its queue");
        queue.current = queue.pending.pop_front();
        if let Some(job) = &queue.current {
            return Some(job.clone());
        }
        state.queues.remove(discussion_id);
        self.active_queues.send_replace(state.queues.len());
        None
    }

    async fn drain(&self, discussion_id: &str) {
        while let Some(job) = self.next(discussion_id) {
            let status = self.run(&job).await;
            let mut state = self.state();
            let queue = state
                .queues
                .get_mut(discussion_id)
                .expect("drain owns its queue");
            queue.current = None;
            let status = if job.cancellation.is_cancelled() {
                RunStatus::Cancelled
            } else {
                status
            };
            Self::finish(&mut state, &job, status);
        }
    }

    async fn run(&self, job: &Job) -> RunStatus {
        let Some(_lease) = self.registry.acquire(&job.data, &job.cancellation).await else {
            return RunStatus::Cancelled;
        };
        if job.cancellation.is_cancelled() {
            return RunStatus::Cancelled;
        }
        job.status.send_replace(RunStatus::Running);
        let dispatcher = self.dispatcher.clone();
        let data = job.data.clone();
        let cancellation = job.cancellation.clone();
        let stream = job.speech.clone();
        let mut task =
            tokio::spawn(
                async move { dispatcher.dispatch_stream(data, cancellation, stream).await },
            );
        let result = tokio::select! {
            biased;
            () = job.cancellation.cancelled() => {
                if tokio::time::timeout(Duration::from_secs(2), &mut task).await.is_err() {
                    task.abort();
                    let _ = task.await;
                }
                return RunStatus::Cancelled;
            }
            result = &mut task => result,
        };
        match result {
            Ok(Ok(reply)) => RunStatus::Completed { reply },
            Ok(Err(error)) => RunStatus::Failed { error },
            Err(_) => RunStatus::Failed {
                error: CoreError::internal("Voice discussion dispatcher failed"),
            },
        }
    }
}
