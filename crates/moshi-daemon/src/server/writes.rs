//! The control reader never waits for a restore, PTY credit or a physical
//! write. Each blocked terminal has one short-lived FIFO drain. Unrelated
//! requests on the same socket (in particular kill) remain serviceable.
use super::{PeerStream, Server, respond, router::WriteReceipt};
use crate::protocol::{self, Error, Lineage, Request, text};
use crate::session::input::MAX_INPUT_BYTES;
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::io;
use std::net::Shutdown;
use std::sync::{Arc, Mutex, Weak};

const MAX_DRAINS: usize = 32;
const MAX_ACKS: usize = 32;
const MAX_FRAGMENTS: usize = 4096;

#[derive(Default)]
pub(super) struct Writes {
    // Keep the binding even between drains. Only an explicit create/attach
    // on this control connection may switch a paste to a new incarnation.
    bindings: HashMap<String, Lineage>,
    pending: Arc<Mutex<Pending>>,
}

#[derive(Default)]
struct Pending {
    lanes: HashMap<String, Lane>,
    bytes: usize,
    failed: bool,
}

#[derive(Default)]
struct Lane {
    queue: VecDeque<Job>,
    acks: usize,
    deferred: usize,
}

enum Work {
    Accepted(WriteReceipt),
    Deferred(Lineage),
}

struct Job {
    request: Request,
    work: Work,
    cost: usize,
    wait: bool,
}

pub(super) fn finish(
    writer: &Mutex<PeerStream>,
    request: &Request,
    result: protocol::Result<Value>,
) -> io::Result<()> {
    let id = &request.id;
    if !id.starts_with("notify_") {
        return respond(writer, id, result);
    }
    // No error reply is possible. Never run the suffix of a rejected paste.
    if request.method == "write" && !matches!(result, Ok(v) if v["written"] == true) {
        return Err(io::Error::new(
            io::ErrorKind::BrokenPipe,
            "PTY input was not accepted",
        ));
    }
    Ok(())
}

impl Writes {
    pub fn rebind(&mut self, info: &Value) {
        if let Some(id) = info["id"].as_str() {
            self.bindings.remove(id);
        }
    }

    fn target(
        &mut self,
        server: &Server,
        payload: &Value,
        bind: bool,
    ) -> protocol::Result<(String, Lineage, bool)> {
        let id = text(&payload["id"], "id")?;
        text(&payload["data"], "data")?;
        let state = server.state.lock().unwrap();
        let (identity, restoring) = if let Some(pending) = state.restoring.get(id) {
            (&pending.identity, true)
        } else {
            (
                &state
                    .sessions
                    .get(id)
                    .ok_or_else(|| Error::missing(id))?
                    .identity,
                false,
            )
        };
        match self.bindings.get(id) {
            Some(old) if old != identity => return Err(Error::missing(id)),
            None if bind || restoring => {
                self.bindings.insert(id.to_owned(), identity.clone());
            }
            _ => {}
        }
        Ok((id.to_owned(), identity.clone(), restoring))
    }

    pub fn dispatch(
        &mut self,
        server: &Arc<Server>,
        client: &str,
        generation: u64,
        writer: &Arc<Mutex<PeerStream>>,
        mut request: Request,
        cold: Option<Lineage>,
    ) -> io::Result<()> {
        // A credit-blocked fragment is not in Pty::input yet. Keep the
        // handover fence aware of it until the entire FIFO has drained.
        #[cfg(unix)]
        let admission = server.input_drains.clone();
        let payload = request.payload.as_ref().unwrap_or(&Value::Null);
        let notify = request.id.starts_with("notify_");
        let wait = request.method == "write" && !notify && payload["waitForWrite"] == true;
        let (id, identity, restoring) = if let Some(identity) = cold {
            (payload["id"].as_str().unwrap().to_owned(), identity, true)
        } else {
            match self.target(server, payload, notify || wait) {
                Ok(target) => target,
                Err(error) => return finish(writer, &request, Err(error)),
            }
        };
        let mut pending = self.pending.lock().unwrap();
        if pending.failed {
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        let lane = pending.lanes.get(&id);
        let deferred = restoring || lane.is_some_and(|l| l.deferred != 0);
        let busy = || {
            finish(
                writer,
                &request,
                Err(Error::coded("PTY input queue is busy", "EBUSY")),
            )
        };
        // Only this reader adds jobs. Workers can only release slots while
        // the lock is dropped, so this check reserves an ACK before enqueue.
        let full = lane.is_none() && pending.lanes.len() >= MAX_DRAINS
            || lane.is_some_and(|l| l.queue.len() >= MAX_FRAGMENTS || wait && l.acks >= MAX_ACKS);
        if (wait || deferred) && (full || request.id.len() > MAX_INPUT_BYTES - pending.bytes) {
            drop(pending);
            return busy();
        }
        drop(pending);

        // Enqueue in socket order whenever possible, even behind an older
        // physical ACK. A later kill must not overtake an accepted write.
        let receipt = if deferred {
            None
        } else {
            match server.write_request(client, generation, payload, Some(&identity), false) {
                Ok(Some(r)) if !wait => return finish(writer, &request, Ok(r.reply(false))),
                Ok(receipt) => receipt,
                Err(error) => return finish(writer, &request, Err(error)),
            }
        };
        let (work, cost) = match receipt {
            Some(r) => (Work::Accepted(r), request.id.len()),
            None => {
                // Charge all retained fields when restore or input credit
                // defers a write. Subsequent fragments must queue behind it.
                let cost = protocol::encoded_len(payload)? + request.id.len();
                if full {
                    return busy();
                }
                (Work::Deferred(identity), cost)
            }
        };
        pending = self.pending.lock().unwrap();
        if cost > MAX_INPUT_BYTES - pending.bytes {
            drop(pending);
            return busy();
        }
        if matches!(work, Work::Accepted(_)) {
            request.payload = None;
        }
        pending.bytes += cost;
        let start = !pending.lanes.contains_key(&id);
        let lane = pending.lanes.entry(id.clone()).or_default();
        lane.acks += usize::from(wait);
        lane.deferred += usize::from(matches!(work, Work::Deferred(_)));
        lane.queue.push_back(Job {
            request,
            work,
            cost,
            wait,
        });
        drop(pending);
        if start {
            let pending = self.pending.clone();
            let server = server.clone();
            let client = client.to_owned();
            let writer = Arc::downgrade(writer);
            std::thread::Builder::new()
                .name("daemon-write".into())
                .spawn(move || {
                    #[cfg(unix)]
                    let _drain = admission;
                    Self::drain(pending, server, client, generation, writer, id)
                })?;
        }
        Ok(())
    }

    fn drain(
        pending: Arc<Mutex<Pending>>,
        server: Arc<Server>,
        client: String,
        generation: u64,
        writer: Weak<Mutex<PeerStream>>,
        id: String,
    ) {
        loop {
            let job = {
                let mut state = pending.lock().unwrap();
                if state.failed {
                    return;
                }
                let Some(job) = state.lanes.get_mut(&id).unwrap().queue.pop_front() else {
                    state.lanes.remove(&id);
                    return;
                };
                job
            };
            let Some(writer) = writer.upgrade() else {
                return;
            };
            let deferred = matches!(job.work, Work::Deferred(_));
            let result = match job.work {
                Work::Accepted(receipt) => Ok(receipt.reply(true)),
                Work::Deferred(identity) => {
                    server.route_pinned(&client, generation, &job.request, Some(&identity))
                }
            };
            if finish(&writer, &job.request, result).is_err() {
                pending.lock().unwrap().failed = true;
                let _ = writer.lock().unwrap().shutdown(Shutdown::Both);
                return;
            }
            let mut state = pending.lock().unwrap();
            state.bytes -= job.cost;
            let lane = state.lanes.get_mut(&id).unwrap();
            lane.acks -= usize::from(job.wait);
            lane.deferred -= usize::from(deferred);
        }
    }
}
