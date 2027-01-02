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
    supports_input_receipt: bool,
    // Keep the binding even between drains. Only an explicit create/attach
    // on this control connection may switch a paste to a new incarnation.
    bindings: HashMap<String, Lineage>,
    pending: Arc<Mutex<Pending>>,
}

#[derive(Default)]
struct Pending {
    lanes: HashMap<String, Lane>,
    // A viewport cut is independent of input. Retain a rejected fragment
    // until this connection explicitly acknowledges that exact interruption.
    interrupted: HashMap<String, Interruption>,
    bytes: usize,
    failed: bool,
}

struct Interruption {
    lineage: Option<Lineage>,
    notification: String,
}

fn requested_lineage(payload: &Value) -> Option<Lineage> {
    Some(Lineage {
        lineage_id: payload["expectedLineageId"].as_str()?.to_owned(),
        generation: payload["expectedGeneration"].as_u64()?,
    })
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
    supports_input_receipt: bool,
    writer: &Mutex<PeerStream>,
    request: &Request,
    result: protocol::Result<Value>,
) -> io::Result<()> {
    let id = &request.id;
    if !id.starts_with("notify_") {
        return respond(writer, id, result);
    }
    if rejected_notification(request, &result) {
        // Old clients ignore interruption events. Closing control is their
        // only signal to abort dependent writes, including a paste socket.
        if !supports_input_receipt {
            return if request.method == "write" {
                Err(io::Error::new(
                    io::ErrorKind::BrokenPipe,
                    "PTY input interrupted",
                ))
            } else {
                Ok(())
            };
        }
        // Control ordering is essential: a later ping can fence this rejection
        // before another connection is allowed to flush a buffered suffix.
        use std::io::Write;
        let payload = request.payload.as_ref().unwrap_or(&Value::Null);
        let id = payload["id"].as_str().unwrap_or_default();
        let mut event = crate::transport::event(id, "inputInterrupted");
        event["notificationId"] = Value::String(request.id.clone());
        if let Some(lineage) = requested_lineage(payload) {
            // Before PID publication a claim is addressed by lineage alone.
            // Keep that pin on the rejection so it cannot implicate a new id.
            let pid = payload["expectedPid"].as_u64().unwrap_or(0);
            event["terminal"] = serde_json::json!({"id":id, "lineageId":lineage.lineage_id, "generation":lineage.generation, "pid":pid});
        }
        return writer.lock().unwrap().write_all(&protocol::encode(&event)?);
    }
    // Never run the suffix of a rejected paste.
    if request.method == "write" && !matches!(&result, Ok(v) if v["written"] == true) {
        return Err(io::Error::new(
            io::ErrorKind::BrokenPipe,
            "PTY input was not accepted",
        ));
    }
    // A stream close can overtake a control rejection. Opted-in clients
    // interrupt unconfirmed inputs on disconnect instead of replaying a suffix.
    if request
        .payload
        .as_ref()
        .is_some_and(|p| p["receipt"] == true)
    {
        return respond(writer, id, result);
    }
    Ok(())
}

fn rejected_notification(request: &Request, result: &protocol::Result<Value>) -> bool {
    request.id.starts_with("notify_")
        && matches!(result, Err(e) if matches!(e.code, Some("EHANDOVER" | "ESTALE"))
        || e.code == Some("ENOTERMINAL") && request.payload.as_ref().is_some_and(|p| p.get("expectedLineageId").is_some()))
}

fn input_method(request: &Request) -> bool {
    matches!(
        request.method.as_str(),
        "write" | "resize" | "sendText" | "sendKeys" | "guardedWrite"
    )
}

// One control lane can contain an immediate stale rejection and deferred
// fragments for the current claim. Preserve the first failed notification
// of the current incarnation, regardless of which worker answers first.
fn record_rejection(
    server: &Server,
    pending: &Mutex<Pending>,
    request: &Request,
    bound: Option<&Lineage>,
) {
    let Some(payload) = &request.payload else {
        return;
    };
    let Some(id) = payload["id"]
        .as_str()
        .filter(|id| protocol::named_id(id, true))
    else {
        return;
    };
    let state = server.state.lock().unwrap();
    let current = state
        .restoring
        .get(id)
        .map(|p| &p.identity)
        .or_else(|| state.sessions.get(id).map(|t| &t.identity));
    let lineage = requested_lineage(payload).or_else(|| bound.or(current).cloned());
    let mut pending = pending.lock().unwrap();
    if let Some(previous) = pending.interrupted.get(id)
        && (previous.lineage.is_none()
            || previous.lineage == lineage
            || lineage.as_ref() != current)
    {
        return;
    }
    pending.interrupted.insert(
        id.to_owned(),
        Interruption {
            lineage,
            notification: request.id.clone(),
        },
    );
}

impl Writes {
    pub fn new(supports_input_receipt: bool) -> Self {
        Self {
            supports_input_receipt,
            ..Self::default()
        }
    }

    pub fn interrupted(&self, server: &Server, request: &Request) -> bool {
        if !input_method(request) {
            return false;
        }
        let payload = request.payload.as_ref().unwrap_or(&Value::Null);
        let Some(id) = payload["id"].as_str() else {
            return false;
        };
        if !self.pending.lock().unwrap().interrupted.contains_key(id) {
            return false;
        }
        // A different expected lineage from a client is not proof of a
        // replacement. Only a verified, live new incarnation is independent
        // of the rejected fragment. Never change this fence on attach.
        let state = server.state.lock().unwrap();
        let mut pending = self.pending.lock().unwrap();
        let verified = if let Some(current) = state.restoring.get(id) {
            current
                .identity
                .verify_pending(payload)
                .is_ok()
                .then_some(&current.identity)
        } else {
            state
                .sessions
                .get(id)
                .filter(|current| current.verify(id, payload).is_ok())
                .map(|current| &current.identity)
        };
        if let Some(current) = verified
            && pending
                .interrupted
                .get(id)
                .and_then(|b| b.lineage.as_ref())
                .is_some_and(|old| old != current)
            && (requested_lineage(payload).is_some()
                || self.bindings.get(id).is_none_or(|bound| bound == current))
        {
            pending.interrupted.remove(id);
            return false;
        }
        true
    }

    pub fn clear_interruption(
        &self,
        server: &Server,
        request: &Request,
    ) -> protocol::Result<Value> {
        let payload = request.payload.as_ref().unwrap_or(&Value::Null);
        let id = text(&payload["id"], "id")?;
        let notification = text(&payload["notificationId"], "notificationId")?;
        let state = server.state.lock().unwrap();
        let terminal = state.session(id)?;
        if !terminal.descriptor(id).matches(payload) {
            return Err(Error::coded("Terminal identity changed", "ESTALE"));
        }
        let mut pending = self.pending.lock().unwrap();
        if let Some(block) = pending.interrupted.get(id) {
            if block.lineage.as_ref() != Some(&terminal.identity)
                || block.notification != notification
            {
                return Err(Error::coded("Input interruption changed", "ESTALE"));
            }
            pending.interrupted.remove(id);
        }
        Ok(serde_json::json!({"cleared":true}))
    }

    pub fn finish_input(
        &mut self,
        server: &Server,
        writer: &Mutex<PeerStream>,
        request: &Request,
        result: protocol::Result<Value>,
    ) -> io::Result<()> {
        if rejected_notification(request, &result)
            && let Some(payload) = request.payload.as_ref()
            && let Some(id) = payload["id"].as_str()
        {
            record_rejection(server, &self.pending, request, self.bindings.get(id));
        }
        finish(self.supports_input_receipt, writer, request, result)
    }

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
            pending.identity.verify_pending(payload)?;
            (&pending.identity, true)
        } else {
            let terminal = state.sessions.get(id).ok_or_else(|| Error::missing(id))?;
            terminal.verify(id, payload)?;
            (&terminal.identity, false)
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
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        let admission = match server.input_gate.admit(request.id.starts_with("notify_")) {
            Ok(guard) => guard,
            Err(error) => return self.finish_input(server, writer, &request, Err(error)),
        };
        let payload = request.payload.as_ref().unwrap_or(&Value::Null);
        let notify = request.id.starts_with("notify_");
        let wait = request.method == "write" && !notify && payload["waitForWrite"] == true;
        let (id, identity, restoring) = if let Some(identity) = cold {
            if let Err(error) = identity.verify_pending(payload) {
                return self.finish_input(server, writer, &request, Err(error));
            }
            (payload["id"].as_str().unwrap().to_owned(), identity, true)
        } else {
            match self.target(server, payload, notify || wait) {
                Ok(target) => target,
                Err(error) => return self.finish_input(server, writer, &request, Err(error)),
            }
        };
        let mut pending = self.pending.lock().unwrap();
        if pending.failed {
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        let lane = pending.lanes.get(&id);
        let deferred = restoring || lane.is_some_and(|l| l.deferred != 0);
        let supports_input_receipt = self.supports_input_receipt;
        let busy = || {
            finish(
                supports_input_receipt,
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
                Ok(Some(r)) if !wait => {
                    return finish(supports_input_receipt, writer, &request, Ok(r.reply(false)));
                }
                Ok(receipt) => receipt,
                Err(error) => return self.finish_input(server, writer, &request, Err(error)),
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
                    #[cfg(any(target_os = "macos", target_os = "linux"))]
                    let _drain = admission;
                    Self::drain(
                        pending,
                        server,
                        client,
                        generation,
                        writer,
                        id,
                        supports_input_receipt,
                    )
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
        supports_input_receipt: bool,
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
                    // The reader may have enqueued a whole paste before the
                    // first rejection became visible on this connection.
                    let interrupted =
                        pending
                            .lock()
                            .unwrap()
                            .interrupted
                            .get(&id)
                            .is_some_and(|block| {
                                block.lineage.as_ref().is_none_or(|old| old == &identity)
                            });
                    let result = if interrupted && input_method(&job.request) {
                        Err(Error::coded("Input interrupted", "EHANDOVER"))
                    } else {
                        server.route_pinned(&client, generation, &job.request, Some(&identity))
                    };
                    if rejected_notification(&job.request, &result) {
                        record_rejection(&server, &pending, &job.request, Some(&identity));
                    }
                    result
                }
            };
            if finish(supports_input_receipt, &writer, &job.request, result).is_err() {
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

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(super) use admission::InputGate;

#[cfg(any(target_os = "macos", target_os = "linux"))]
mod admission {
    use super::*;
    use std::sync::Condvar;
    use std::time::Instant;

    struct State {
        accepting: bool,
        sealed: bool,
        in_flight: usize,
    }
    pub(in crate::server) struct InputGate {
        state: Mutex<State>,
        changed: Condvar,
    }
    pub(in crate::server) struct Guard(Arc<InputGate>);

    impl Default for InputGate {
        fn default() -> Self {
            Self {
                state: Mutex::new(State {
                    accepting: true,
                    sealed: false,
                    in_flight: 0,
                }),
                changed: Condvar::new(),
            }
        }
    }

    impl InputGate {
        pub(in crate::server) fn admit(
            self: &Arc<Self>,
            notification: bool,
        ) -> protocol::Result<Guard> {
            let mut state = self.state.lock().unwrap();
            // Notifications have no RPC reply. A short wait lets an in-transit
            // key survive a fast rollback without blocking the control reader
            // indefinitely. A sealed sender can never accept another key.
            if notification && !state.accepting && !state.sealed {
                (state, _) = self
                    .changed
                    .wait_timeout_while(state, std::time::Duration::from_millis(100), |s| {
                        !s.accepting && !s.sealed
                    })
                    .unwrap();
            }
            if !state.accepting {
                return Err(Error::coded("Retry after terminal handover", "EHANDOVER"));
            }
            state.in_flight += 1;
            Ok(Guard(self.clone()))
        }

        pub(in crate::server) fn freeze(&self, deadline: Instant) -> io::Result<Freeze<'_>> {
            let mut state = self.state.lock().unwrap();
            if !state.accepting {
                return Err(io::Error::other("terminal handover in progress"));
            }
            state.accepting = false;
            let (mut state, _) = self
                .changed
                .wait_timeout_while(
                    state,
                    deadline.saturating_duration_since(Instant::now()),
                    |s| s.in_flight != 0,
                )
                .unwrap();
            if state.in_flight != 0 {
                state.accepting = true;
                self.changed.notify_all();
                return Err(io::ErrorKind::TimedOut.into());
            }
            Ok(Freeze(Some(self)))
        }
    }

    impl Drop for Guard {
        fn drop(&mut self) {
            let mut state = self.0.state.lock().unwrap();
            state.in_flight -= 1;
            if state.in_flight == 0 {
                self.0.changed.notify_all();
            }
        }
    }

    pub(in crate::server) struct Freeze<'a>(Option<&'a InputGate>);
    impl Freeze<'_> {
        pub(in crate::server) fn seal(&mut self) {
            if let Some(gate) = self.0.take() {
                gate.state.lock().unwrap().sealed = true;
                gate.changed.notify_all();
            }
        }
    }
    impl Drop for Freeze<'_> {
        fn drop(&mut self) {
            if let Some(gate) = self.0 {
                gate.state.lock().unwrap().accepting = true;
                gate.changed.notify_all();
            }
        }
    }
}
