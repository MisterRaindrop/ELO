//! PTY input credit includes the chunk currently being written. The producer
//! never waits while holding a session lock (a child may be blocked on output).
use std::collections::VecDeque;
use std::sync::{Condvar, Mutex};
use std::time::Instant;

pub const MAX_INPUT_BYTES: usize = 16 * 1024 * 1024;
const COALESCE_BYTES: usize = 64 * 1024;

#[derive(Default)]
pub struct Input {
    state: Mutex<State>,
    changed: Condvar,
}

#[derive(Default)]
struct State {
    queue: VecDeque<Vec<u8>>,
    accepted: u64,
    written: u64,
    closed: bool,
}

#[derive(Clone, Copy, Debug)]
pub struct Credit {
    pub accepted: u64,
    pub written: u64,
    pub available: usize,
}

impl State {
    fn credit(&self) -> Credit {
        Credit {
            accepted: self.accepted,
            written: self.written,
            available: if self.closed {
                0
            } else {
                MAX_INPUT_BYTES - (self.accepted - self.written) as usize
            },
        }
    }
}

impl Input {
    pub fn close(&self) {
        let mut state = self.state.lock().unwrap();
        state.closed = true;
        state.queue.clear();
        self.changed.notify_all();
    }

    // Adjacent small fragments are coalesced in FIFO order. Consequently even
    // byte-at-a-time input cannot induce an unbounded queue of allocations.
    pub fn try_write(&self, bytes: Vec<u8>) -> Result<Credit, Vec<u8>> {
        let mut state = self.state.lock().unwrap();
        if state.closed || bytes.len() > state.credit().available {
            return Err(bytes);
        }
        if !bytes.is_empty() {
            state.accepted += bytes.len() as u64;
            if let Some(last) = state.queue.back_mut()
                && last.len() + bytes.len() <= COALESCE_BYTES
            {
                last.extend_from_slice(&bytes);
            } else {
                state.queue.push_back(bytes);
            }
            self.changed.notify_all();
        }
        Ok(state.credit())
    }

    pub fn wait_for_credit(&self, size: usize, deadline: Instant) -> bool {
        if size > MAX_INPUT_BYTES {
            return false;
        }
        let state = self.state.lock().unwrap();
        let (state, _) = self
            .changed
            .wait_timeout_while(
                state,
                deadline.saturating_duration_since(Instant::now()),
                |state| !state.closed && state.credit().available < size,
            )
            .unwrap();
        !state.closed && state.credit().available >= size
    }

    pub fn wait_for_write(&self, through: u64, deadline: Instant) -> Credit {
        let state = self.state.lock().unwrap();
        let (state, _) = self
            .changed
            .wait_timeout_while(
                state,
                deadline.saturating_duration_since(Instant::now()),
                |state| !state.closed && state.written < through,
            )
            .unwrap();
        state.credit()
    }

    pub fn run(&self, mut write_all: impl FnMut(&[u8]) -> bool) {
        loop {
            let bytes = {
                let state = self.state.lock().unwrap();
                let mut state = self
                    .changed
                    .wait_while(state, |state| !state.closed && state.queue.is_empty())
                    .unwrap();
                let Some(bytes) = state.queue.pop_front() else {
                    return;
                };
                bytes
            };
            if !write_all(&bytes) {
                self.close();
                return;
            }
            self.state.lock().unwrap().written += bytes.len() as u64;
            self.changed.notify_all();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, mpsc};
    use std::time::Duration;

    #[test]
    fn in_flight_bytes_hold_credit_and_failure_wakes_waiters() {
        let input = Arc::new(Input::default());
        let credit = input.try_write(vec![0; MAX_INPUT_BYTES]).unwrap();
        assert_eq!(credit.available, 0);
        let (started, writer) = mpsc::channel();
        let (finish, permit) = mpsc::channel();
        let child = input.clone();
        let worker = std::thread::spawn(move || {
            child.run(|_| {
                started.send(()).unwrap();
                permit.recv().unwrap()
            })
        });
        writer.recv_timeout(Duration::from_secs(3)).unwrap();
        assert!(input.try_write(vec![1]).is_err());
        assert!(!input.wait_for_credit(1, Instant::now()));
        finish.send(true).unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        assert!(input.wait_for_credit(1, deadline));
        let last = input.try_write(vec![1]).unwrap();
        assert_eq!(last.written, credit.accepted);
        writer.recv_timeout(Duration::from_secs(3)).unwrap();
        finish.send(false).unwrap();
        let failed = input.wait_for_write(last.accepted, deadline);
        assert_eq!(failed.written, credit.accepted);
        assert_eq!(failed.available, 0);
        assert!(!input.wait_for_credit(1, deadline));
        worker.join().unwrap();
    }
}
