use super::{
    Server,
    runtime::{Runtime, Terminal},
    terminal_host::{dimensions, end_history},
};
use crate::agent::{hook, resume};
use crate::emulation::SnapshotCapture;
use crate::endpoint::files::{random_hex, read_owned};
use crate::protocol::{
    Error, Lineage, MAX_LINE, Request, Result, encoded_len, integer, matches_options, object,
    string_map, strings, text,
};
use crate::session::{
    Session,
    input::{Credit, Input},
    keys, process,
};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::io;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, atomic::Ordering};
use std::time::{Duration, Instant};

pub(super) struct WriteReceipt {
    input: Arc<Input>,
    accepted: Credit,
    deadline: Instant,
}

impl WriteReceipt {
    pub fn rejected() -> Value {
        json!({"written":false, "accepted":false, "availableBytes":0})
    }

    pub fn reply(self, wait_for_write: bool) -> Value {
        let credit = if wait_for_write {
            self.input
                .wait_for_write(self.accepted.accepted, self.deadline)
        } else {
            self.accepted
        };
        // V1 written means enqueued. The byte watermark only advances after
        // the complete chunk reaches the OS. A timeout must not trigger a retry.
        json!({
            "written":true, "accepted":true, "acceptedThrough":self.accepted.accepted,
            "writtenThrough":credit.written, "availableBytes":credit.available,
            "flushed":credit.written >= self.accepted.accepted,
        })
    }
}

impl Server {
    pub(super) fn queue_process_info(
        self: &Arc<Self>,
        client: &str,
        generation: u64,
        request: &Request,
        writer: &Arc<Mutex<super::PeerStream>>,
    ) -> Result<()> {
        let payload = request.payload.as_ref().unwrap_or(&Value::Null);
        object(payload, "processInfo")?;
        let id = text(&payload["id"], "id")?;
        // Pin the terminal at dispatch, before a later kill/create can reuse its id.
        let state = self.state.lock().unwrap();
        let owner = state
            .clients
            .get(client)
            .filter(|c| c.generation == generation && state.stopping.is_none())
            .ok_or_else(|| Error::new("Daemon temporarily unavailable; reconnect"))?;
        let leased = Arc::clone(&owner.leased);
        if state.restoring.contains_key(id) {
            return Err(Error::coded("Terminal is still restoring", "EBUSY"));
        }
        let terminal = state.session(id)?;
        terminal.verify(id, payload)?;
        drop(state);
        let session = terminal.lock();
        let probe_started = std::time::Instant::now();
        let lineage = session.identity.clone();
        let pid = session.pty.pid;
        let group = session.pty.foreground();
        let brain = process::TerminalBrain::capture(&self.config.home, &session);
        drop(session);

        let flight = self.process_cache.flight(pid, group, brain.as_ref());
        let server = Arc::downgrade(self);
        let writer = Arc::downgrade(writer);
        let id = id.to_owned();
        let request_id = request.id.clone();
        self.process_jobs
            .try_send(Box::new(move || {
                if !leased.load(Ordering::Acquire) {
                    return;
                }
                let Some(server) = server.upgrade() else {
                    return;
                };
                let mut info = flight
                    .get_or_init(|| server.process_cache.read(pid, group, brain.as_ref()))
                    .clone();
                let current = {
                    #[cfg(unix)]
                    let _cut = server.hook_cut.read().unwrap();
                    let session = terminal.lock();
                    if !session.closed && session.identity == lineage {
                        // A new hook can arrive while a worker reads the previous idle turn.
                        if brain.is_some()
                            && brain
                                != process::TerminalBrain::capture(&server.config.home, &session)
                        {
                            info.as_object_mut().unwrap().remove("nestedAgents");
                        }
                        session.observe_process_info(&info, probe_started);
                        true
                    } else {
                        false
                    }
                };
                if leased.load(Ordering::Acquire)
                    && let Some(writer) = writer.upgrade()
                {
                    let result = if current {
                        Ok(info)
                    } else {
                        Err(Error::missing(&id))
                    };
                    if super::respond(&writer, &request_id, result).is_err() {
                        // A partial NDJSON frame cannot be followed by another reply.
                        let _ = writer.lock().unwrap().shutdown(std::net::Shutdown::Both);
                    }
                }
            }))
            .map_err(|_| Error::coded("Process query queue is busy", "EBUSY"))
    }

    // Cached previews are immediately usable. Only commands requiring the
    // live terminal join its FIFO, fenced to the claim seen by the reader.
    pub(super) fn restoring_target(&self, request: &Request) -> Option<Lineage> {
        let method = request.method.as_str();
        if matches!(
            method,
            "ping"
                | "list"
                | "info"
                | "create"
                | "findByOption"
                | "restoreOrphans"
                | "retire"
                | "shutdown"
                | "write"
                | "processInfo"
        ) {
            return None;
        }
        let payload = request.payload.as_ref()?;
        let id = payload["id"].as_str()?;
        let state = self.state.lock().unwrap();
        let pending = state.restoring.get(id)?;
        if method == "snapshot"
            && pending.viewport.is_some()
            && payload["scrollbackRows"].as_i64().is_some_and(|n| n <= 0)
        {
            return None;
        }
        Some(pending.identity.clone())
    }

    pub fn route(
        self: &Arc<Self>,
        client: &str,
        generation: u64,
        request: &Request,
    ) -> Result<Value> {
        self.route_pinned(client, generation, request, None)
    }

    pub(super) fn route_pinned(
        self: &Arc<Self>,
        client: &str,
        generation: u64,
        request: &Request,
        expected: Option<&Lineage>,
    ) -> Result<Value> {
        let method = request.method.as_str();
        let payload = request.payload.as_ref().unwrap_or(&Value::Null);
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        // A deferred lane already owns admission until its last pinned job
        // finishes. Never re-admit it against a freeze that is waiting for it.
        let _input = if expected.is_none() && matches!(method, "resize" | "write") {
            Some(self.input_gate.admit(request.id.starts_with("notify_"))?)
        } else {
            None
        };
        if method == "write" && !self.config.relay_only {
            let receipt = self.write_request(client, generation, payload, expected, true)?;
            return Ok(receipt.map_or_else(WriteReceipt::rejected, |r| {
                r.reply(!request.id.starts_with("notify_") && payload["waitForWrite"] == true)
            }));
        }
        // Fence both control mutations and the separate binary input path at the cut.
        #[cfg(unix)]
        let _transition = if matches!(method, "handover" | "ping") {
            None
        } else if matches!(method, "hookEvent" | "info" | "findByOption") {
            Some(self.hook_cut.read().unwrap())
        } else {
            // A target may already serve new terminals. Wait for its import
            // without telling clients that the new daemon is retiring.
            if method == "create" && self.state.lock().unwrap().retired {
                return Err(Error::coded("Daemon is retiring", "ERETIRING"));
            }
            Some(self.handover.read().unwrap())
        };
        let mut state = self.state.lock().unwrap();
        if !state
            .clients
            .get(client)
            .is_some_and(|client| client.generation == generation)
            || state.stopping.is_some()
        {
            return Err(Error::new("Daemon temporarily unavailable; reconnect"));
        }
        if self.config.relay_only {
            match method {
                "list" => return Ok(json!([])),
                "ping" | "retire" | "shutdown" => {}
                _ => {
                    return Err(Error::coded(
                        "Relay-only daemon does not host terminals",
                        "ERELAYONLY",
                    ));
                }
            }
        }
        match method {
            #[cfg(any(target_os = "macos", target_os = "linux"))]
            "prepareHandover" => {
                drop(state);
                let (ticket, id) = self.prepare_handover()?;
                return Ok(json!({"ticket":ticket,"transactionId":id}));
            }
            #[cfg(any(target_os = "macos", target_os = "linux"))]
            "handoverStatus" => {
                drop(state);
                return Ok(self
                    .decisions
                    .lock()
                    .unwrap()
                    .lookup(text(&payload["transactionId"], "transactionId")?));
            }
            #[cfg(any(target_os = "macos", target_os = "linux"))]
            "handover" => {
                drop(state);
                let terminals = self.receive_handover(text(&payload["ticket"], "ticket")?)?;
                return Ok(
                    json!({"ids": terminals.iter().map(|t| &t.id).collect::<Vec<_>>(), "terminals": terminals}),
                );
            }
            "ping" => {
                let mut response = serde_json::to_value(&self.config.identity).unwrap();
                response["terminals"] = json!(state.sessions.len() + state.restoring.len());
                if !state.restoring.is_empty() {
                    response["restoring"] = json!(state.restoring.len());
                }
                response["acceptingTerminals"] =
                    json!(state.accepting() && !self.config.relay_only);
                return Ok(response);
            }
            "list" => {
                let pending: Vec<_> = state.restoring.values().cloned().collect();
                let sessions: Vec<_> = state
                    .sessions
                    .iter()
                    .map(|(id, terminal)| (terminal.clone(), state.attachments(id)))
                    .collect();
                drop(state);
                let mut infos: Vec<_> = sessions
                    .into_iter()
                    .filter_map(|(terminal, attached)| {
                        let session = terminal.lock();
                        (!session.closed).then(|| {
                            (
                                session.created_at,
                                session.id.clone(),
                                session.info(attached),
                            )
                        })
                    })
                    .collect();
                infos.extend(
                    pending
                        .into_iter()
                        .map(|p| (p.created_at, p.id.clone(), p.info())),
                );
                infos.sort_by(|a, b| (a.0, &a.1).cmp(&(b.0, &b.1)));
                return Ok(Value::Array(
                    infos.into_iter().map(|(_, _, info)| info).collect(),
                ));
            }
            "retire" => {
                state.retired = true;
                return Ok(json!({"retiring": true}));
            }
            "shutdown" => {
                if request.payload.is_some() {
                    object(payload, method)?;
                }
                return Ok(json!({"shuttingDown": true}));
            }
            "restoreOrphans" => {
                drop(state);
                return Ok(json!({"restored": self.restore()}));
            }
            "create" => {
                if !state.accepting() {
                    return Err(Error::coded(
                        "Daemon is retiring; create terminals in the newest daemon",
                        "ERETIRING",
                    ));
                }
                let info = self.create(&mut state, object(payload, method)?)?;
                drop(state);
                if let Some(id) = info["id"].as_str() {
                    self.flush_history(id);
                }
                return Ok(info);
            }
            _ => {}
        }
        if !matches!(
            method,
            "info"
                | "attach"
                | "detach"
                | "resize"
                | "kill"
                | "rename"
                | "snapshot"
                | "capture"
                | "screenText"
                | "screenModes"
                | "screenHistoryPage"
                | "sendText"
                | "sendKeys"
                | "getOptions"
                | "setOptions"
                | "findByOption"
                | "guardedWrite"
                | "hookEvent"
                | "markState"
                | "noteAgentLaunch"
                | "readPayload"
        ) {
            return Err(Error::new(format!("Unknown request {method}")));
        }
        let params = object(payload, method)?;
        if method == "findByOption" {
            let key = text(&payload["key"], "key")?;
            let value = text(&payload["value"], "value")?;
            let terminals: Vec<_> = state.sessions.values().cloned().collect();
            drop(state);
            let mut ids: Vec<_> = terminals
                .iter()
                .filter_map(|terminal| {
                    let session = terminal.lock();
                    (!session.closed && session.options.get(key).is_some_and(|v| v == value))
                        .then(|| (session.created_at, session.id.clone()))
                })
                .collect();
            ids.sort();
            return Ok(Value::Array(
                ids.into_iter().map(|(_, id)| Value::String(id)).collect(),
            ));
        }
        let id = text(&payload["id"], "id")?;
        if method == "attach"
            && payload.get("expectedLineageId").is_some()
            && let Some(exit) = state.final_exit(id, payload)
        {
            return self.attach_exit(&state, client, generation, &exit, params);
        }
        if let Some(pending) = state.restoring.get(id).cloned() {
            pending.identity.verify_pending(payload)?;
            if method == "info" {
                drop(state);
                return Ok(pending.info());
            }
            if method == "snapshot"
                && scrollback_rows(params)? == 0
                && let Some(viewport) = &pending.viewport
            {
                drop(state);
                let mut value =
                    serde_json::to_value(&viewport.snapshot).map_err(io::Error::from)?;
                value["restoring"] = json!(true);
                if let Some(frame) = &viewport.frame_restore {
                    value["frameRestoreAnsi"] = json!(frame);
                }
                return Ok(value);
            }
            if expected.is_none() {
                // A new claim appeared after dispatch. Never wait on the
                // control reader or implicitly switch to a different owner.
                return Err(Error::coded("Terminal is still restoring", "EBUSY"));
            }
            state = self.await_restore(state, id)?;
        }
        let terminal = state.sessions.get(id).cloned();
        if let Some(identity) = expected
            && !terminal.as_ref().is_some_and(|t| &t.identity == identity)
        {
            return Err(Error::missing(id));
        }
        if let Some(terminal) = &terminal {
            terminal.verify(id, payload)?;
        } else if payload.get("expectedLineageId").is_some() {
            return Err(Error::missing(id));
        }
        drop(state);
        if method == "readPayload" {
            let kind = payload["kind"]
                .as_str()
                .filter(|kind| matches!(*kind, "stop" | "permission"))
                .ok_or_else(|| Error::new("readPayload: kind must be stop or permission"))?;
            let session = terminal.as_ref().map(|terminal| terminal.lock());
            if let Some(payload) = session
                .as_ref()
                .and_then(|session| session.hook_payloads.get(kind))
            {
                return Ok(json!({"payload":payload}));
            }
            let created = session.map(|session| session.created_at);

            let file = resume::state_path(&self.config.home, id, kind).and_then(|path| {
                let (bytes, info) = read_owned(&path, 16 * 1024 * 1024 - 1024, 0o077).ok()?;
                let ms = info
                    .modified()
                    .ok()?
                    .duration_since(std::time::UNIX_EPOCH)
                    .ok()?
                    .as_millis() as u64;
                created
                    .is_none_or(|created| ms.saturating_add(1000) >= created)
                    .then(|| String::from_utf8_lossy(&bytes).into_owned())
            });
            return Ok(json!({"payload":file}));
        }
        let Some(terminal) = terminal else {
            return match method {
                "guardedWrite" => Ok(gone()),
                "kill" => Ok(json!({"killed":false})),
                "detach" => Ok(json!({"detached":false})),
                "screenHistoryPage" => Ok(super::screen::stale(text(
                    &payload["snapshotId"],
                    "snapshotId",
                )?)),
                _ => Err(Error::missing(id)),
            };
        };
        match method {
            "guardedWrite" => {
                let expect = object(&payload["expect"], "expect")?;
                let steps = guard_steps(payload, expect)?;
                let session = terminal.lock();
                let lineage = session.identity.clone();
                let lock = Arc::clone(&session.guarded);
                drop(session);
                let _guard = lock.lock().unwrap();
                return self.guarded(client, generation, &terminal, &lineage, expect, steps);
            }
            "attach" => {
                let attached = self.attach_request(client, generation, &terminal, params);
                // Exit may have won the terminal lock between lookup and cut.
                if attached.is_err() && payload.get("expectedLineageId").is_some() {
                    let state = self.state.lock().unwrap();
                    let exit = state.final_exit(id, payload);
                    if let Some(exit) = exit {
                        return self.attach_exit(&state, client, generation, &exit, params);
                    }
                }
                return attached;
            }
            "snapshot" => return self.snapshot_request(client, generation, &terminal, params),
            "hookEvent" => {
                let rows = hook::process_table(payload);
                let _record = terminal.resume_io.lock().unwrap();
                let mut session = self.ready(client, generation, &terminal)?;
                let applied = hook::apply(&mut session, payload, &self.config.home, &rows)?;
                if applied.options_changed {
                    session.broadcast_options(self);
                }
                if applied.roster_changed {
                    session.broadcast_roster(self);
                }
                return Ok(applied.reply);
            }
            _ => {}
        }
        let mut session = self.ready(client, generation, &terminal)?;
        match method {
            "detach" => {
                let paused = params.get("pauseOutput").and_then(Value::as_bool);
                let mut state = self.state.lock().unwrap();
                let current = state
                    .clients
                    .get_mut(client)
                    .filter(|c| c.generation == generation)
                    .ok_or_else(|| Error::missing(id))?;
                if !current.attached.contains_key(id) {
                    return Ok(json!({"detached":false}));
                }
                let stream = current.stream.as_ref().map(|(_, stream)| stream.clone());
                if let Some(paused) = paused {
                    current.attached.insert(id.to_owned(), !paused);
                } else {
                    current.attached.remove(id);
                    state.remove_attachment(id);
                }
                drop(state);
                session.set_subscriber(
                    generation,
                    paused.and(stream.clone()),
                    paused == Some(false),
                );
                if paused != Some(false)
                    && let Some(stream) = &stream
                {
                    stream.detach(id);
                }
                // Observe the cut without allocating a new sequence number.
                // A missing stream or a terminating session cannot certify it.
                if paused.is_some()
                    && stream.is_some()
                    && session.killing.is_none()
                    && session.meta.ended_at.is_none()
                {
                    return Ok(json!({
                        "detached": false,
                        "streamSeq": session.stream_seq,
                        "resizeGeneration": session.resize_generation(),
                        "cols": session.meta.cols,
                        "rows": session.meta.rows,
                    }));
                }
                Ok(json!({"detached":paused.is_none()}))
            }
            "kill" => {
                end_history(&mut session, None)?;
                session.kill();
                Ok(json!({"killed":true}))
            }
            "info" => Ok(self.terminal_info(&session)),
            "rename" => {
                let name = text(&payload["name"], "name")?.to_owned();
                if session.claim.as_ref().is_some_and(|claim| !claim.holds())
                    && session.meta.ended_at.is_none()
                {
                    return Err(Error::new("terminal restore generation changed"));
                }
                let mut meta = session.meta.clone();
                meta.name = name;
                session.write_meta(meta)?;
                Ok(self.terminal_info(&session))
            }
            "screenText" => {
                let history = params
                    .get("historyLines")
                    .map(|v| integer(v, "historyLines"))
                    .transpose()?
                    .unwrap_or(0)
                    .clamp(0, 2_000) as usize;
                Ok(json!({"text": super::screen::screen_text(&session, history)}))
            }
            "screenModes" => Ok(json!(session.emulator.modes())),
            "screenHistoryPage" => session.screen_page(
                generation,
                text(&payload["snapshotId"], "snapshotId")?,
                params,
            ),
            "capture" => {
                let history = params
                    .get("historyLines")
                    .map(|v| integer(v, "historyLines"))
                    .transpose()?
                    .unwrap_or(0)
                    .max(0) as usize;
                Ok(json!({"text": session.emulator.capture(history, payload["escapes"] == true)}))
            }
            "resize" => {
                let cols = integer(&payload["cols"], "cols")?;
                let rows = integer(&payload["rows"], "rows")?;
                if cols < 1 || rows < 1 {
                    return Ok(json!({"resized":false}));
                }
                let (cols, rows) = dimensions(cols, rows);
                let (old_cols, old_rows) = (session.meta.cols, session.meta.rows);
                let resized = session.resize(cols, rows)?;
                if resized && (old_cols, old_rows) != (cols, rows) {
                    // A resize racing the pause request may already be part of
                    // both replies, even if the size has since changed back.
                    session.next_seq();
                    session.invalidate_cuts();
                    let Runtime {
                        session, screen, ..
                    } = &mut *session;
                    screen.resized(old_cols != cols, &session.emulator, rows);
                }
                if session.history_due() {
                    self.schedule_history(&terminal, &mut session);
                }
                Ok(json!({"resized":resized}))
            }
            "sendText" | "sendKeys" => {
                let key_list = if method == "sendKeys" {
                    Some(
                        strings(&payload["keys"])
                            .ok_or_else(|| Error::new("keys: expected an array of strings"))?,
                    )
                } else {
                    None
                };
                if !expectation(params)?
                    .is_none_or(|expect| matches_options(&session.options, expect))
                {
                    return Ok(json!({"result":"stale", "options":session.options}));
                }
                let modes = session.emulator.modes();
                let data = if let Some(key_list) = key_list {
                    keys::encode(&key_list, modes.application_cursor)?
                } else {
                    let body = text(&payload["text"], "text")?;
                    if payload["paste"] == true {
                        keys::paste(body, modes.bracketed_paste)
                    } else {
                        body.to_owned()
                    }
                };
                if !session.write(data.into_bytes()) {
                    return Err(Error::new("Terminal input queue is full or closed"));
                }
                Ok(json!({"result":"sent"}))
            }
            "getOptions" => Ok(json!(session.options)),
            "setOptions" => {
                let set = string_map(&payload["set"], "set", true)?;
                let ok = expectation(params)?
                    .is_none_or(|expect| matches_options(&session.options, expect));
                if ok {
                    for (name, value) in set {
                        if let Some(value) = value.as_str() {
                            session.options.insert(name.clone(), value.to_owned());
                        } else {
                            session.options.remove(name);
                        }
                    }
                }
                let response = json!({"ok":ok, "options":session.options});
                if ok {
                    session.broadcast_options(self);
                }
                Ok(response)
            }
            "markState" => {
                let marked = hook::mark(&mut session, payload)?;
                if marked {
                    session.broadcast_options(self);
                }
                Ok(json!({"marked":marked}))
            }
            "noteAgentLaunch" => {
                if params.get("launch").is_some_and(Value::is_null) {
                    session.pending_launch = None;
                    return Ok(json!({"noted":true}));
                }
                let Some((recipe, launch_id)) = resume::Recipe::from_wire(&payload["launch"]).zip(
                    payload["launchId"]
                        .as_str()
                        .filter(|id| resume::launch_id(id)),
                ) else {
                    return Err(Error::new(
                        "noteAgentLaunch: expected { agent, args, env } and a launch id",
                    ));
                };
                session.pending_launch = Some(resume::Noted::new(recipe, launch_id.to_owned()));
                Ok(json!({"noted":true}))
            }
            _ => unreachable!("method validated above"),
        }
    }

    fn terminal_info(&self, session: &Session) -> Value {
        let count = self.state.lock().unwrap().attachments(&session.id);
        session.info(count)
    }

    fn ready<'a>(
        &self,
        client: &str,
        generation: u64,
        terminal: &'a Arc<Terminal>,
    ) -> Result<std::sync::MutexGuard<'a, Runtime>> {
        let session = terminal.lock();
        let state = self.state.lock().unwrap();
        if session.closed
            || !state
                .sessions
                .get(&session.id)
                .is_some_and(|s| Arc::ptr_eq(s, terminal))
        {
            return Err(Error::missing(&session.id));
        }
        if state.stopping.is_some()
            || !state
                .clients
                .get(client)
                .is_some_and(|c| c.generation == generation)
        {
            return Err(Error::new("Daemon temporarily unavailable; reconnect"));
        }
        Ok(session)
    }

    pub(super) fn write_request(
        &self,
        client: &str,
        generation: u64,
        payload: &Value,
        expected: Option<&Lineage>,
        may_wait: bool,
    ) -> Result<Option<WriteReceipt>> {
        #[cfg(unix)]
        let _transition = self.handover.read().unwrap();
        object(payload, "write")?;
        let id = text(&payload["id"], "id")?;
        let state = self.state.lock().unwrap();
        if let Some(pending) = state.restoring.get(id) {
            pending.identity.verify_pending(payload)?;
        }
        let state = if may_wait {
            self.await_restore(state, id)?
        } else {
            state
        };
        let terminal = state.session(id)?;
        drop(state);
        terminal.verify(id, payload)?;
        if expected.is_some_and(|identity| identity != &terminal.identity) {
            return Err(Error::missing(id));
        }
        let data = text(&payload["data"], "data")?;
        let mut bytes = if payload["binary"] == true {
            data.encode_utf16().map(|unit| unit as u8).collect()
        } else {
            data.as_bytes().to_vec()
        };
        let deadline = Instant::now() + Duration::from_secs(25);
        let mut session = self.ready(client, generation, &terminal)?;
        let input = Arc::clone(session.pty.input());
        let accepted = loop {
            if session.killing.is_some() {
                return Ok(None);
            }
            match session.enqueue(bytes) {
                Ok(credit) => break credit,
                Err(pending) => {
                    drop(session);
                    if !may_wait
                        || Instant::now() >= deadline
                        || !input.wait_for_credit(pending.len(), deadline)
                    {
                        return Ok(None);
                    }
                    bytes = pending;
                    session = self.ready(client, generation, &terminal)?;
                }
            }
        };
        drop(session);
        Ok(Some(WriteReceipt {
            input,
            accepted,
            deadline,
        }))
    }

    fn snapshot_request(
        &self,
        client: &str,
        generation: u64,
        terminal: &Arc<Terminal>,
        params: &Map<String, Value>,
    ) -> Result<Value> {
        let rows = scrollback_rows(params)?;
        // This RPC is a point-in-time read without a subscription. New PTY
        // output cannot invalidate its cut. Only a resize requires a retry.
        for attempt in 0..=MAX_CUT_RETRIES {
            let fallback = attempt == MAX_CUT_RETRIES;
            let requested = if fallback { 0 } else { rows };
            let session = self.ready(client, generation, terminal)?;
            let cut = session.resize_generation();
            let capture = session.emulator.snapshot_capture(requested);
            drop(session);
            let (mut value, _, _) = snapshot(&capture, requested, SNAPSHOT_BUDGET)?;
            let session = self.ready(client, generation, terminal)?;
            if fallback || session.resize_generation() == cut {
                if fallback && rows > 0 && capture.history_rows() > 0 {
                    value["scrollbackTruncated"] = json!(true);
                }
                return Ok(value);
            }
        }
        unreachable!()
    }

    fn attach_exit(
        &self,
        state: &super::State,
        client: &str,
        generation: u64,
        exit: &super::terminal_host::FinalExit,
        params: &Map<String, Value>,
    ) -> Result<Value> {
        let attachment = params
            .get("attachmentId")
            .map(|v| text(v, "attachmentId"))
            .transpose()?;
        if attachment.is_some_and(|id| !crate::protocol::named_id(id, false)) {
            return Err(Error::new("Invalid attachment id"));
        }
        let stream = state
            .clients
            .get(client)
            .filter(|c| c.generation == generation)
            .ok_or_else(|| Error::new("Client disconnected"))?
            .stream
            .as_ref()
            .map(|(_, s)| s.clone());
        let mut response = json!({"info":exit.info,"snapshot":exit.snapshot,"attachmentId":attachment,"exited":true});
        if let Some(stream) = stream {
            let cut = exit.seq.saturating_sub(1);
            if stream.binary || stream.authority {
                if attachment.is_none() {
                    return Err(Error::new("attachmentId required for negotiated attach"));
                }
                response["snapshotSeq"] = json!(cut);
                response["generation"] = json!(generation);
            }
            stream.replay_final_exit(
                &exit.identity.id,
                exit.seq,
                attachment,
                generation,
                &exit.event,
            );
        } else {
            response["finalExit"] = exit.event.clone();
        }
        Ok(response)
    }

    fn attach_request(
        &self,
        client: &str,
        generation: u64,
        terminal: &Arc<Terminal>,
        params: &Map<String, Value>,
    ) -> Result<Value> {
        let attachment = params
            .get("attachmentId")
            .map(|value| text(value, "attachmentId"))
            .transpose()?;
        if attachment.is_some_and(|id| !crate::protocol::named_id(id, false)) {
            return Err(Error::new(
                "attachmentId: expected 1-64 letters, digits, _ or -",
            ));
        }
        let scrollback = scrollback_rows(params)?;
        for attempt in 0..=MAX_CUT_RETRIES {
            let fallback = attempt == MAX_CUT_RETRIES;
            let mut session = self.ready(client, generation, terminal)?;
            let id = session.id.clone();
            let stream = self
                .state
                .lock()
                .unwrap()
                .clients
                .get(client)
                .filter(|c| c.generation == generation)
                .and_then(|c| c.stream.as_ref().map(|(_, stream)| stream.clone()));
            let sequenced = stream.as_ref().is_some_and(|s| s.binary || s.authority);
            if sequenced && attachment.is_none() {
                return Err(Error::new("attachmentId required for negotiated attach"));
            }
            let authority = stream.as_ref().is_some_and(|stream| stream.authority);
            // In alternate mode the active grid has no scrollback. Bound the
            // saved normal grid as well and page its older rows by the same cut.
            let layered = authority && params.get("screenViewport") == Some(&Value::Bool(true));
            let requested = if fallback {
                0
            } else if layered {
                let rows = usize::from(session.meta.rows);
                350.max(rows * 3) - rows
            } else {
                scrollback
            };

            let mut info = self.terminal_info(&session);
            let resize = session.resize_generation();
            let cut = session.next_seq();
            let screen_cut = session.screen_cut();
            let capture = session.emulator.snapshot_capture(requested);
            let screen_text = (params.get("screenText") == Some(&Value::Bool(true)))
                .then(|| super::screen::screen_text(&session, 0));
            let encode = || -> Result<_> {
                let envelope = encoded_len(&info).map_err(io::Error::from)?
                    + 256 * 1024
                    + encoded_len(&screen_text).map_err(io::Error::from)?;
                snapshot(
                    &capture,
                    requested,
                    SNAPSHOT_BUDGET.min(MAX_LINE.saturating_sub(envelope)),
                )
            };
            // A final small viewport is committed synchronously under just
            // this terminal's lock, even under continuous resize or output.
            let encoded = if fallback {
                encode()
            } else {
                if let Some(stream) = &stream {
                    session.start_replay(generation, stream.clone(), cut);
                }
                drop(session);
                let encoded = encode();
                session = terminal.lock();
                encoded
            };
            let (mut snapshot, history, mut truncated) = match encoded {
                Ok(value) => value,
                Err(error) => {
                    session.finish_replay(cut, false);
                    return Err(error);
                }
            };
            if fallback && scrollback > 0 && capture.history_rows() > 0 {
                truncated = true;
                snapshot["scrollbackTruncated"] = json!(true);
            }
            let mut state = self.state.lock().unwrap();
            if session.closed
                || state.stopping.is_some()
                || !state
                    .sessions
                    .get(&id)
                    .is_some_and(|t| Arc::ptr_eq(t, terminal))
                || !state
                    .clients
                    .get(client)
                    .is_some_and(|c| c.generation == generation)
            {
                drop(state);
                session.finish_replay(cut, false);
                return Err(Error::new("Daemon temporarily unavailable; reconnect"));
            }
            let current = state.clients.get_mut(client).unwrap();
            let same_stream = match (&stream, &current.stream) {
                (None, None) => true,
                (Some(a), Some((_, b))) => Arc::ptr_eq(a, b),
                _ => false,
            };
            if !same_stream
                || resize != session.resize_generation()
                || !fallback && stream.is_some() && !session.replay_ready(cut)
            {
                drop(state);
                session.finish_replay(cut, false);
                continue;
            }
            if current.attached.insert(id.clone(), true).is_none() {
                state.add_attachment(&id);
            }
            info["attachedClients"] = json!(state.attachments(&id));
            drop(state);
            let screen = attachment
                .filter(|_| authority || truncated)
                .map(|attachment| {
                    session.screen_metadata(
                        screen_cut,
                        generation,
                        attachment,
                        history,
                        layered || truncated,
                    )
                });
            if let Some(stream) = stream {
                stream.attach(&id, cut, attachment, generation);
                session.finish_replay(cut, true);
                session.set_subscriber(generation, Some(stream), true);
                if params.get("finalViewport") == Some(&Value::Bool(true)) {
                    Arc::make_mut(&mut session.subscribers)
                        .last_mut()
                        .unwrap()
                        .final_viewport = true;
                }
            }
            drop(session);

            let mut response = json!({"info":info, "snapshot":snapshot});
            if let Some(text) = screen_text {
                response["screenText"] = Value::String(text);
            }
            if let Some(attachment) = attachment {
                response["attachmentId"] = json!(attachment);
            }
            if let Some(screen) = screen {
                response["screen"] = screen;
            }
            if sequenced {
                response["snapshotSeq"] = json!(cut);
                response["generation"] = json!(generation);
            }
            return Ok(response);
        }
        Err(Error::new("Stream changed during attach; reconnect"))
    }

    fn guarded(
        &self,
        client: &str,
        generation: u64,
        terminal: &Arc<Terminal>,
        lineage: &Lineage,
        expect: &Map<String, Value>,
        steps: Vec<Step<'_>>,
    ) -> Result<Value> {
        let ready = || {
            self.ready(client, generation, terminal)
                .ok()
                .filter(|s| &s.identity == lineage)
        };
        let Some(session) = ready() else {
            return Ok(gone());
        };
        let original_group = session.pty.foreground();
        drop(session);
        let mut foreground = foreground_name(original_group);
        let Some(mut session) = ready() else {
            return Ok(gone());
        };
        if session.pty.foreground() != original_group {
            return Ok(fail(&session, "stale", &foreground));
        }
        let empty = Value::Null;
        let expected = |key: &str| expect.get(key).unwrap_or(&empty);
        if expect.get("identity").is_some()
            && (expected("identity")["lineageId"] != lineage.lineage_id
                || expected("identity")["generation"].as_f64() != Some(lineage.generation as f64))
        {
            return Ok(fail(&session, "stale", &foreground));
        }
        let mut verdict = check_expectations(&session.options, expect, &foreground, None);
        if let Some(failure) = verdict.filter(|v| *v != "needs_tree") {
            return Ok(fail(&session, failure, &foreground));
        }
        let check_tree = verdict == Some("needs_tree");
        let command = expect.get("command");
        if command.is_some() || check_tree {
            let pid = session.pty.pid;
            drop(session);
            let available = command.is_none_or(command_available);
            let tree = available && check_tree && process::agent_in_tree(&process::table(), pid);
            session = match ready() {
                Some(s) => s,
                None => return Ok(gone()),
            };
            if !available {
                return Ok(fail(&session, "unavailable", &foreground));
            }
            let group = session.pty.foreground();
            drop(session);
            let current = foreground_name(group);
            session = match ready() {
                Some(s) => s,
                None => return Ok(gone()),
            };
            if session.pty.foreground() != group {
                return Ok(fail(&session, "stale", &current));
            }
            verdict = check_expectations(
                &session.options,
                expect,
                &current,
                Some(tree && current == foreground && group == original_group),
            );
            foreground = current;
            if let Some(failure) = verdict {
                return Ok(fail(&session, failure, &foreground));
            }
        }
        let mut bind = session.options.get(hook::BIND).cloned().unwrap_or_default();
        if steps
            .iter()
            .any(|step| matches!(step, Step::Paste(_, true)))
            && !hook::bind_mark(&bind)
        {
            bind = random_hex(6)?;
            session.options.insert(hook::BIND.into(), bind.clone());
            session.broadcast_options(self);
        }
        for step in steps {
            if let Step::Delay(delay) = step {
                drop(session);
                std::thread::sleep(delay);
                session = match ready() {
                    Some(s) => s,
                    None => return Ok(gone()),
                };
                continue;
            }
            let modes = session.emulator.modes();
            let bytes = match step {
                Step::Paste(body, true) => {
                    keys::paste(&format!("{body}\n\n[moshi:{bind}]"), modes.bracketed_paste)
                        .into_bytes()
                }
                Step::Paste(body, false) => keys::paste(body, modes.bracketed_paste).into_bytes(),
                Step::Literal(text) => text.as_bytes().to_vec(),
                Step::Keys(list) => keys::encode(&list, modes.application_cursor)?.into_bytes(),
                Step::Delay(_) => unreachable!(),
            };
            if !session.write(bytes) {
                return Ok(fail(&session, "gone", &foreground));
            }
        }
        Ok(json!({"result":"sent", "options":session.options}))
    }
}

fn foreground_name(group: Option<u32>) -> String {
    group.map(process::process_name).unwrap_or_default()
}

fn scrollback_rows(params: &Map<String, Value>) -> Result<usize> {
    Ok(params
        .get("scrollbackRows")
        .map(|value| integer(value, "scrollbackRows"))
        .transpose()?
        .map_or(usize::MAX, |count| count.max(0) as usize))
}

const MAX_CUT_RETRIES: usize = 2;
const SNAPSHOT_BUDGET: usize = 12 * 1024 * 1024;

pub(super) fn snapshot(
    capture: &SnapshotCapture,
    requested: usize,
    budget: usize,
) -> Result<(Value, usize, bool)> {
    let total = capture.history_rows();
    let requested = requested.min(total);
    let frame = capture.frame_restore();
    let mut history = requested;
    loop {
        if let Some(mut candidate) = capture.bounded_snapshot(history, budget) {
            candidate.scrollback_lines = total;
            candidate.pending_utf8_base64.clear();
            let mut value = serde_json::to_value(candidate).map_err(io::Error::from)?;
            if let Some(frame) = &frame {
                value["frameRestoreAnsi"] = json!(frame);
            }
            if history < requested {
                value["scrollbackTruncated"] = json!(true);
            }
            if encoded_len(&value).map_err(io::Error::from)? <= budget {
                return Ok((value, history, history < requested));
            }
        }
        if history == 0 {
            // Even an exceptionally large viewport keeps its grid and text.
            let mut candidate = capture.plain_viewport();
            candidate.scrollback_lines = total;
            let mut value = serde_json::to_value(candidate).map_err(io::Error::from)?;
            if let Some(frame) = &frame {
                value["frameRestoreAnsi"] = json!(frame);
            }
            if total > 0 {
                value["scrollbackTruncated"] = json!(true);
            }
            if encoded_len(&value).map_err(io::Error::from)? > budget {
                return Err(Error::new(
                    "Terminal metadata leaves insufficient room for the viewport",
                ));
            }
            return Ok((value, 0, total > 0));
        }
        history /= 2;
    }
}

fn expectation(params: &Map<String, Value>) -> Result<Option<&Map<String, Value>>> {
    params
        .get("expect")
        .map(|value| string_map(value, "expect", true))
        .transpose()
}

enum Step<'a> {
    Paste(&'a str, bool),
    Literal(&'a str),
    Keys(Vec<&'a str>),
    Delay(Duration),
}

fn guard_steps<'a>(payload: &'a Value, expect: &Map<String, Value>) -> Result<Vec<Step<'a>>> {
    let steps = payload["steps"]
        .as_array()
        .filter(|steps| steps.len() <= 16)
        .ok_or_else(|| Error::new("guardedWrite: expected { id, expect, steps[] }"))?;
    if expect.get("state").is_some_and(|v| strings(v).is_none()) {
        return Err(Error::new(
            "guardedWrite: expect.state must be a string array",
        ));
    }
    if expect
        .get("seq")
        .is_some_and(|v| !v.is_string() && !v.is_number())
    {
        return Err(Error::new(
            "guardedWrite: expect.seq must be a number or a string",
        ));
    }
    if expect.get("permissionSeq").is_some_and(|v| !v.is_string()) {
        return Err(Error::new(
            "guardedWrite: expect.permissionSeq must be a string",
        ));
    }
    if expect
        .get("foreground")
        .is_some_and(|v| !matches!(v.as_str(), Some("agent" | "shell" | "any")))
    {
        return Err(Error::new(
            "guardedWrite: expect.foreground must be agent, shell or any",
        ));
    }
    if expect.get("foregroundCommand").is_some_and(|v| {
        v.as_str()
            .is_none_or(|name| name.trim().is_empty() || name.chars().any(char::is_control))
    }) {
        return Err(Error::new(
            "guardedWrite: expect.foregroundCommand must be a non-empty string without control characters",
        ));
    }
    if expect.get("command").is_some_and(|v| {
        !v["name"].as_str().is_some_and(|name| {
            (1..=64).contains(&name.len())
                && name
                    .bytes()
                    .all(|ch| ch.is_ascii_alphanumeric() || b"._-".contains(&ch))
        }) || !v["path"].is_string()
    }) {
        return Err(Error::new(
            "guardedWrite: expect.command must be { name, path }",
        ));
    }
    if expect.get("identity").is_some_and(|v| {
        !v["lineageId"].is_string()
            || !v["generation"]
                .as_f64()
                .is_some_and(|n| (0.0..((1u64 << 53) as f64)).contains(&n) && n.fract() == 0.0)
    }) {
        return Err(Error::new(
            "guardedWrite: expect.identity must be { lineageId, generation }",
        ));
    }
    steps
        .iter()
        .map(|step| {
            if let Some(delay) = step["delayMs"]
                .as_f64()
                .filter(|delay| (0.0..=2000.0).contains(delay))
            {
                return Ok(Step::Delay(Duration::from_secs_f64(delay / 1000.0)));
            }
            if let Some(text) = step["paste"].as_str() {
                return Ok(Step::Paste(text, step["mark"] == true));
            }
            if let Some(text) = step["literal"].as_str() {
                return Ok(Step::Literal(text));
            }
            if let Some(keys) = strings(&step["keys"]) {
                return Ok(Step::Keys(keys));
            }
            Err(Error::new(format!("guardedWrite: invalid step {step}")))
        })
        .collect()
}

fn check_expectations(
    options: &BTreeMap<String, String>,
    expect: &Map<String, Value>,
    name: &str,
    tree: Option<bool>,
) -> Option<&'static str> {
    let value = |key: &str| expect.get(key).unwrap_or(&Value::Null);
    let option = |key: &str| options.get(key).map(String::as_str).unwrap_or_default();
    if expect
        .get("foregroundCommand")
        .is_some_and(|expected| expected.as_str() != Some(name))
    {
        return Some("busy");
    }
    let shell = process::is_shell(name);
    match (value("foreground").as_str(), shell) {
        (Some("agent"), true) => return Some("shell"),
        (Some("shell"), false) => return Some("busy"),
        _ => {}
    }
    if value("agentInTree") == true {
        if shell || name.is_empty() {
            return Some("not_agent");
        }
        if !process::is_agent_command(name) {
            match tree {
                None => return Some("needs_tree"),
                Some(false) => return Some("not_agent"),
                Some(true) => {}
            }
        }
    }
    if strings(value("state")).is_some_and(|states| !states.contains(&option("@moshi_state"))) {
        return Some("stale");
    }
    let seq = option("@moshi_seq");
    if let Some(needed) = expect.get("seq") {
        let observed = if needed.is_number() && seq.is_empty() {
            "0"
        } else {
            seq
        };
        let numeric = needed.as_f64().map(|n| n.to_string());
        if needed.as_str().or(numeric.as_deref()) != Some(observed) {
            return Some("stale");
        }
    }
    if value("permissionSeq")
        .as_str()
        .is_some_and(|seq| seq != option("@moshi_permseq"))
    {
        return Some("stale");
    }
    None
}

#[cfg(unix)]
fn command_available(command: &Value) -> bool {
    crate::cloexec_guard::spawn(
        Command::new("/bin/sh")
            .args([
                "-c",
                "command -v \"$1\"",
                "sh",
                command["name"].as_str().unwrap(),
            ])
            .env("PATH", command["path"].as_str().unwrap())
            .stdout(Stdio::null())
            .stderr(Stdio::null()),
    )
    .and_then(|mut c| c.wait())
    .is_ok_and(|status| status.success())
}

#[cfg(windows)]
fn command_available(command: &Value) -> bool {
    use std::os::windows::process::CommandExt;
    let name = command["name"].as_str().unwrap();
    // guard_steps validates the name. $PATH: restricts where.exe to the
    // request's search path and the absolute executable avoids PATH hijacking.
    let lookup = format!(r#"""%SystemRoot%\System32\where.exe" /q $PATH:{name}""#);
    Command::new(crate::session::default_shell())
        .args(["/d", "/s", "/c"])
        .raw_arg(lookup)
        .env("PATH", command["path"].as_str().unwrap())
        .creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

fn fail(session: &Session, result: &str, foreground: &str) -> Value {
    json!({"result":result, "options":session.options, "foreground":foreground})
}

fn gone() -> Value {
    json!({"result":"gone", "options":{}, "foreground":""})
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::emulation::{AlacrittyEmulator, FeedSource, TerminalEmulator};

    #[test]
    fn guarded_eof_requires_the_exact_foreground_command() {
        let payload = json!({
            "expect": {"foreground": "agent", "agentInTree": true, "foregroundCommand": "codex"},
            "steps": [{"literal": "\x04"}]
        });
        let expect = payload["expect"].as_object().unwrap();
        assert!(guard_steps(&payload, expect).is_ok());
        let options = BTreeMap::new();
        assert_eq!(check_expectations(&options, expect, "codex", None), None);
        assert_eq!(
            check_expectations(&options, expect, "claude", None),
            Some("busy")
        );
    }

    #[test]
    fn guarded_write_rejects_invalid_foreground_commands() {
        for invalid in [
            json!(""),
            json!("   "),
            json!("codex\n"),
            json!("co\x00dex"),
            json!("co\u{85}dex"),
            json!(42),
            Value::Null,
        ] {
            let payload = json!({
                "expect": {"foregroundCommand": invalid},
                "steps": [{"literal": "\x04"}]
            });
            assert!(guard_steps(&payload, payload["expect"].as_object().unwrap()).is_err());
        }
    }

    #[test]
    fn plain_snapshot_keeps_frame_restore_when_rendition_exceeds_the_budget() {
        let mut emulator = AlacrittyEmulator::new(20, 5).unwrap();
        let mut frame = String::from("shell\x1b[?1049h\x1b[2;4r\x1b[?6h");
        for color in 0..60 {
            frame.push_str(&format!("\x1b[38;2;{color};120;240mx"));
        }
        frame.push_str("\x1b[");
        emulator.feed(frame.as_bytes(), FeedSource::Live);
        let budget = 1_000;
        let capture = emulator.snapshot_capture(usize::MAX);
        assert!(capture.bounded_snapshot(0, budget).is_none());
        let (snapshot, history, truncated) = snapshot(&capture, 0, budget)
            .map_err(|error| error.reply("snapshot"))
            .unwrap();
        assert_eq!((history, truncated), (0, false));
        assert_eq!(snapshot["pendingEscapeTailAnsi"], "\x1b[");
        assert_eq!(
            snapshot["frameRestoreAnsi"],
            capture.frame_restore().unwrap()
        );
        assert!(
            snapshot["snapshotAnsi"]
                .as_str()
                .unwrap()
                .contains("\x1b[2;4r")
        );
        assert!(encoded_len(&snapshot).unwrap() <= budget);
    }

    #[test]
    fn snapshot_capture_renders_after_the_emulator_lock_is_released() {
        let mut emulator = AlacrittyEmulator::new(20, 5).unwrap();
        emulator.feed(b"before", FeedSource::Live);
        let capture = emulator.snapshot_capture(usize::MAX);
        emulator.feed(b" after", FeedSource::Live);
        let (snapshot, _, _) = snapshot(&capture, 0, SNAPSHOT_BUDGET)
            .unwrap_or_else(|error| panic!("snapshot failed: {}", error.reply("test")));
        let ansi = snapshot["snapshotAnsi"].as_str().unwrap();
        assert!(ansi.contains("before"));
        assert!(!ansi.contains("after"));
    }
}
