use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use elo_protocol::error::{CoreError, CoreResult};
use elo_protocol::snapshot::RevisionedSnapshot;
use serde::Serialize;
use serde_json::Value;
use time::OffsetDateTime;
use tokio::sync::{broadcast, watch};

type Snapshot<T> = Arc<RevisionedSnapshot<T>>;

/// Identifies one in-flight host refresh. Starting a newer refresh supersedes it.
pub struct HostSyncToken {
    host_id: String,
    generation: Arc<()>,
}

/// Allocates revisions and publishes within one critical section so subscribers
/// see revisions in commit order, even when publishers run on different threads.
pub struct SnapshotCoordinator<T> {
    revision: AtomicU64,
    state: Mutex<State<T>>,
    all: Publications<T>,
    business: Publications<T>,
}

struct State<T> {
    current: Snapshot<T>,
    fingerprint: Value,
    sync_tokens: HashMap<String, Arc<()>>,
}

struct Publications<T> {
    latest: watch::Sender<Snapshot<T>>,
    events: broadcast::Sender<Snapshot<T>>,
}

impl<T> Publications<T> {
    fn new(initial: Snapshot<T>, capacity: usize) -> Self {
        let (latest, _) = watch::channel(initial);
        let (events, _) = broadcast::channel(capacity);
        Self { latest, events }
    }

    fn publish(&self, snapshot: &Snapshot<T>) {
        self.latest.send_replace(Arc::clone(snapshot));
        let _ = self.events.send(Arc::clone(snapshot));
    }
}

impl<T: Clone + Serialize> SnapshotCoordinator<T> {
    pub fn new(initial: T) -> CoreResult<Self> {
        Self::with_capacity(initial, 64)
    }

    pub fn with_capacity(initial: T, capacity: usize) -> CoreResult<Self> {
        if capacity == 0 || capacity > usize::MAX >> 1 {
            return Err(CoreError::invalid_argument(
                "Snapshot broadcast capacity is out of range",
            ));
        }
        let fingerprint = business_fingerprint(&initial)?;
        let current = wrap(0, initial);
        Ok(Self {
            revision: AtomicU64::new(0),
            all: Publications::new(Arc::clone(&current), capacity),
            business: Publications::new(Arc::clone(&current), capacity),
            state: Mutex::new(State {
                current,
                fingerprint,
                sync_tokens: HashMap::new(),
            }),
        })
    }

    pub fn revision(&self) -> u64 {
        self.revision.load(Ordering::Acquire)
    }

    pub fn current(&self) -> CoreResult<Snapshot<T>> {
        Ok(Arc::clone(&self.lock()?.current))
    }

    /// Latest-value subscription including the initial snapshot. Clone borrowed values
    /// before holding them across a mutation or await, as with any Tokio watch receiver.
    pub fn watch(&self) -> watch::Receiver<Snapshot<T>> {
        self.all.latest.subscribe()
    }

    pub fn watch_business(&self) -> watch::Receiver<Snapshot<T>> {
        self.business.latest.subscribe()
    }

    /// Subscribe to future revisions. A lagging receiver can recover through `watch`.
    pub fn subscribe(&self) -> broadcast::Receiver<Snapshot<T>> {
        self.all.events.subscribe()
    }

    pub fn subscribe_business(&self) -> broadcast::Receiver<Snapshot<T>> {
        self.business.events.subscribe()
    }

    pub fn replace(&self, payload: T) -> CoreResult<Snapshot<T>> {
        self.commit(&mut *self.lock()?, payload)
    }

    /// Make a synchronous change based on the latest payload. Each successful
    /// mutation gets a revision, including timestamp-only changes.
    pub fn update(&self, change: impl FnOnce(&mut T)) -> CoreResult<Snapshot<T>> {
        let mut state = self.lock()?;
        let mut next = state.current.payload.clone();
        change(&mut next);
        self.commit(&mut state, next)
    }

    pub fn begin_host_sync(&self, host_id: impl Into<String>) -> CoreResult<HostSyncToken> {
        let host_id = host_id.into();
        let generation = Arc::new(());
        self.lock()?
            .sync_tokens
            .insert(host_id.clone(), Arc::clone(&generation));
        Ok(HostSyncToken {
            host_id,
            generation,
        })
    }

    /// Apply a probe result at most once and only if its host token is current.
    pub fn complete_host_sync(
        &self,
        token: HostSyncToken,
        change: impl FnOnce(&mut T),
    ) -> CoreResult<Option<Snapshot<T>>> {
        let mut state = self.lock()?;
        if !state
            .sync_tokens
            .get(&token.host_id)
            .is_some_and(|current| Arc::ptr_eq(current, &token.generation))
        {
            return Ok(None);
        }
        state.sync_tokens.remove(&token.host_id);
        let mut next = state.current.payload.clone();
        change(&mut next);
        self.commit(&mut state, next).map(Some)
    }

    /// For host edits, removal, and disconnect, invalidate the probe and amend
    /// the snapshot together so an older result cannot publish after the change.
    pub fn update_host(
        &self,
        host_id: &str,
        change: impl FnOnce(&mut T),
    ) -> CoreResult<Snapshot<T>> {
        let mut state = self.lock()?;
        let mut next = state.current.payload.clone();
        change(&mut next);
        let snapshot = self.commit(&mut state, next)?;
        state.sync_tokens.remove(host_id);
        Ok(snapshot)
    }

    fn lock(&self) -> CoreResult<MutexGuard<'_, State<T>>> {
        self.state
            .lock()
            .map_err(|_| CoreError::internal("Snapshot state lock is poisoned"))
    }

    fn commit(&self, state: &mut State<T>, payload: T) -> CoreResult<Snapshot<T>> {
        let fingerprint = business_fingerprint(&payload)?;
        let revision = self
            .revision
            .load(Ordering::Relaxed)
            .checked_add(1)
            .ok_or_else(|| CoreError::internal("Snapshot revision exhausted"))?;
        let snapshot = wrap(revision, payload);
        state.current = Arc::clone(&snapshot);
        self.revision.store(revision, Ordering::Release);
        self.all.publish(&snapshot);
        if fingerprint != state.fingerprint {
            state.fingerprint = fingerprint;
            self.business.publish(&snapshot);
        }
        Ok(snapshot)
    }
}

fn wrap<T>(revision: u64, payload: T) -> Snapshot<T> {
    let generated_at_ms = (OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64;
    Arc::new(RevisionedSnapshot {
        revision,
        generated_at_ms,
        payload,
    })
}

/// JSON object order does not affect Value equality. Only sync timestamps at
/// the host snapshot level are volatile. Session and task properties still count.
fn business_fingerprint<T: Serialize>(payload: &T) -> CoreResult<Value> {
    let mut value = serde_json::to_value(payload)
        .map_err(|error| CoreError::internal(format!("Unable to fingerprint snapshot: {error}")))?;
    if let Some(object) = value.as_object_mut() {
        object.remove("lastSyncedAt");
        if let Some(hosts) = object.get_mut("hosts").and_then(Value::as_array_mut) {
            for host in hosts.iter_mut().filter_map(Value::as_object_mut) {
                host.remove("lastSyncedAt");
            }
        }
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::*;

    #[test]
    fn failed_fingerprint_keeps_the_current_revision_and_payload() {
        let coordinator = SnapshotCoordinator::new(BTreeMap::<Vec<u8>, u8>::new()).unwrap();
        let watch = coordinator.watch();
        assert!(
            coordinator
                .update(|payload| {
                    payload.insert(vec![0], 1);
                })
                .is_err()
        );
        assert_eq!(coordinator.revision(), 0);
        assert!(coordinator.current().unwrap().payload.is_empty());
        assert!(!watch.has_changed().unwrap());
    }
}
