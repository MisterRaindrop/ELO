use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use sha2::{Digest, Sha256};

#[derive(Clone)]
pub struct DedupStore {
    ttl: Duration,
    capacity: usize,
    per_source: usize,
    state: Arc<Mutex<State>>,
}

type EventKey = (String, [u8; 32]);

#[derive(Default)]
struct State {
    // None while a dispatch is in progress. Completed entries are ordered by expiry.
    entries: HashMap<EventKey, Option<Instant>>,
    completed: VecDeque<(Instant, EventKey)>,
    counts: HashMap<String, usize>,
}

impl State {
    fn remove(&mut self, key: &EventKey) {
        if self.entries.remove(key).is_some() {
            let count = self
                .counts
                .get_mut(&key.0)
                .expect("entry has a source count");
            *count -= 1;
            if *count == 0 {
                self.counts.remove(&key.0);
            }
        }
    }

    fn prune(&mut self, now: Instant) {
        while self
            .completed
            .front()
            .is_some_and(|(until, _)| *until <= now)
        {
            if let Some((_, key)) = self.completed.pop_front() {
                self.remove(&key);
            }
        }
    }
}

pub enum Reservation {
    New(Pending),
    Duplicate,
    Busy,
}

pub struct Pending {
    store: DedupStore,
    key: Option<EventKey>,
}

impl DedupStore {
    pub fn new(ttl: Duration, capacity: usize, per_source: usize) -> Self {
        Self {
            ttl: ttl.clamp(Duration::from_secs(1), Duration::from_secs(30 * 24 * 3600)),
            capacity: capacity.max(1),
            per_source: per_source.max(1),
            state: Default::default(),
        }
    }

    pub fn reserve(&self, source: &str, delivery: &str) -> Reservation {
        let key = (source.to_owned(), Sha256::digest(delivery).into());
        let Ok(mut state) = self.state.lock() else {
            return Reservation::Busy;
        };
        state.prune(Instant::now());
        if let Some(expiration) = state.entries.get(&key) {
            return if expiration.is_some() {
                Reservation::Duplicate
            } else {
                Reservation::Busy
            };
        }
        if state.entries.len() >= self.capacity
            || state.counts.get(source).copied().unwrap_or(0) >= self.per_source
        {
            // Reuse this source's oldest completed slot. Reservations in flight
            // and other sources' replay windows keep their capacity.
            let Some(oldest) = state.completed.iter().position(|(_, key)| key.0 == source) else {
                return Reservation::Busy;
            };
            let (_, key) = state
                .completed
                .remove(oldest)
                .expect("completed entry exists");
            state.remove(&key);
        }
        state.entries.insert(key.clone(), None);
        *state.counts.entry(source.to_owned()).or_default() += 1;
        Reservation::New(Pending {
            store: self.clone(),
            key: Some(key),
        })
    }
}

impl Default for DedupStore {
    fn default() -> Self {
        Self::new(Duration::from_secs(24 * 3600), 16_384, 1024)
    }
}

impl Pending {
    pub fn complete(mut self) {
        if let Ok(mut state) = self.store.state.lock()
            && let Some(key) = self.key.take()
        {
            let expires = Instant::now() + self.store.ttl;
            state.entries.insert(key.clone(), Some(expires));
            state.completed.push_back((expires, key));
        }
    }
}

impl Drop for Pending {
    fn drop(&mut self) {
        if let Some(key) = &self.key
            && let Ok(mut state) = self.store.state.lock()
        {
            state.remove(key);
        }
    }
}

pub(crate) fn fingerprint(body: &[u8], timestamp: Option<u64>) -> String {
    let mut digest = Sha256::new();
    if let Some(timestamp) = timestamp {
        digest.update([1]);
        digest.update(timestamp.to_be_bytes());
    } else {
        digest.update([0]);
    }
    digest.update(body);
    format!("sha256:{}", hex::encode(digest.finalize()))
}
