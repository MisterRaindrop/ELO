use super::{
    Server, State,
    terminal_host::{dimensions, end_history},
};
use crate::agent::{hook, resume};
use crate::emulation::SnapshotCapture;
use crate::endpoint::files::{random_hex, read_owned};
use crate::protocol::{
    Error, Lineage, MAX_LINE, Request, Result, encoded_len, integer, matches_options, object,
    string_map, strings, text,
};
use crate::session::{Session, keys, process};
use serde_json::{Map, Value, json};
use std::io;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, atomic::Ordering};
use std::time::Duration;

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
        let session = state.session(id)?;
        let probe_started = std::time::Instant::now();
        let lineage = session.identity.clone();
        let pid = session.pty.pid;
        let group = session.pty.foreground();
        drop(state);

        let flight = self.process_cache.flight(pid, group);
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
                let info = flight.get_or_init(|| server.process_cache.read(pid, group));
                let current = server
                    .state
                    .lock()
                    .unwrap()
                    .sessions
                    .get(&id)
                    .filter(|s| s.identity == lineage)
                    .inspect(|s| s.observe_process_info(info, probe_started))
                    .is_some();
                if leased.load(Ordering::Acquire)
                    && let Some(writer) = writer.upgrade()
                {
                    let result = if current {
                        Ok(info.clone())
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

    pub fn route(
        self: &Arc<Self>,
        client: &str,
        generation: u64,
        request: &Request,
    ) -> Result<Value> {
        let method = request.method.as_str();
        let payload = request.payload.as_ref().unwrap_or(&Value::Null);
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
            "ping" => {
                let mut response = serde_json::to_value(&self.config.identity).unwrap();
                response["terminals"] = json!(state.sessions.len());
                response["acceptingTerminals"] =
                    json!(state.accepting() && !self.config.relay_only);
                return Ok(response);
            }
            "list" => {
                let mut sessions: Vec<_> = state.sessions.values().collect();
                sessions.sort_by(|a, b| (a.created_at, &a.id).cmp(&(b.created_at, &b.id)));
                let infos = sessions
                    .iter()
                    .map(|session| state.info(session))
                    .collect::<Vec<_>>();
                drop(state);
                return Ok(Value::Array(infos));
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
                | "write"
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
            let mut sessions: Vec<_> = state
                .sessions
                .values()
                .filter(|session| session.options.get(key).is_some_and(|v| v == value))
                .collect();
            sessions.sort_by(|a, b| (a.created_at, &a.id).cmp(&(b.created_at, &b.id)));
            let ids = sessions
                .iter()
                .map(|session| Value::String(session.id.clone()))
                .collect();
            drop(state);
            return Ok(Value::Array(ids));
        }
        let id = text(&payload["id"], "id")?;
        match method {
            "guardedWrite" => {
                let expect = object(&payload["expect"], "expect")?;
                let steps = guard_steps(payload, expect)?;
                let Some(session) = state.sessions.get(id) else {
                    return Ok(json!({"result":"gone", "options":{}, "foreground":""}));
                };
                let lineage = session.identity.clone();
                let lock = Arc::clone(&session.guarded);
                drop(state);
                let _guard = lock.lock().unwrap();
                self.guarded(client, generation, id, &lineage, expect, steps)
            }
            "detach" => {
                // Only clients that negotiated terminal.pause-output.v1 send
                // this extension. A regular detach still releases the view.
                if let Some(paused) = params.get("pauseOutput").and_then(Value::as_bool) {
                    let current = state.clients.get_mut(client).unwrap();
                    if let Some(enabled) = current.attached.get_mut(id) {
                        *enabled = !paused;
                        if paused && let Some((_, stream)) = &current.stream {
                            stream.detach(id);
                        }
                    }
                    return Ok(json!({"detached": false}));
                }
                let (detached, stream) = {
                    let current = state.clients.get_mut(client).unwrap();
                    (
                        current.attached.remove(id).is_some(),
                        current
                            .stream
                            .as_ref()
                            .map(|(_, stream)| Arc::clone(stream)),
                    )
                };
                if detached {
                    state.remove_attachment(id);
                }
                if detached && let Some(stream) = stream {
                    stream.detach(id);
                }
                Ok(json!({"detached": detached}))
            }
            "kill" => {
                let Some(session) = state.sessions.get_mut(id) else {
                    return Ok(json!({"killed":false}));
                };
                end_history(session, None)?;
                session.kill();
                Ok(json!({"killed":true}))
            }
            "attach" => {
                drop(state);
                self.attach_request(client, generation, id, params)
            }
            "info" => Ok(state.info(state.session(id)?)),
            "rename" => {
                let session = state.session_mut(id)?;
                let name = text(&payload["name"], "name")?.to_owned();
                if session.claim.as_ref().is_some_and(|claim| !claim.holds())
                    && session.meta.ended_at.is_none()
                {
                    return Err(Error::new("terminal restore generation changed"));
                }
                let mut meta = session.meta.clone();
                meta.name = name;
                meta.write(&session.dir)?;
                session.meta = meta;
                Ok(state.info(state.session(id)?))
            }
            "snapshot" => {
                drop(state);
                self.snapshot_request(client, generation, id, params)
            }
            "screenText" => {
                let history = params
                    .get("historyLines")
                    .map(|v| integer(v, "historyLines"))
                    .transpose()?
                    .unwrap_or(0)
                    .clamp(0, 2_000) as usize;
                Ok(json!({"text": super::screen::screen_text(state.session(id)?, history)}))
            }
            "screenModes" => Ok(json!(state.session(id)?.emulator.modes())),
            "screenHistoryPage" => state.screen_page(
                id,
                generation,
                text(&payload["snapshotId"], "snapshotId")?,
                params,
            ),
            "capture" => {
                let session = state.session(id)?;
                let history = params
                    .get("historyLines")
                    .map(|v| integer(v, "historyLines"))
                    .transpose()?
                    .unwrap_or(0)
                    .max(0) as usize;
                Ok(json!({"text": session.emulator.capture(history, payload["escapes"] == true)}))
            }
            "write" => {
                let session = state.session_mut(id)?;
                let data = text(&payload["data"], "data")?;
                let bytes = if payload["binary"] == true {
                    data.encode_utf16().map(|unit| unit as u8).collect()
                } else {
                    data.as_bytes().to_vec()
                };
                Ok(json!({"written": session.write(bytes)}))
            }
            "resize" => {
                let State {
                    sessions, screens, ..
                } = &mut *state;
                let session = sessions.get_mut(id).ok_or_else(|| Error::missing(id))?;
                let cols = integer(&payload["cols"], "cols")?;
                let rows = integer(&payload["rows"], "rows")?;
                if cols < 1 || rows < 1 {
                    return Ok(json!({"resized":false}));
                }
                let (cols, rows) = dimensions(cols, rows);
                let (old_cols, old_rows) = (session.meta.cols, session.meta.rows);
                let resized = session.resize(cols, rows)?;
                if resized
                    && (old_cols, old_rows) != (cols, rows)
                    && let Some(screen) = screens.get_mut(id)
                {
                    screen.resized(old_cols != cols, &session.emulator, rows);
                }
                Ok(json!({"resized":resized}))
            }
            "sendText" | "sendKeys" => {
                let session = state.session_mut(id)?;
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
            "getOptions" => Ok(json!(state.session(id)?.options)),
            "setOptions" => {
                let session = state.session_mut(id)?;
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
                    state.broadcast_options(id);
                }
                Ok(response)
            }
            "hookEvent" => {
                let lineage = state.session(id)?.identity.clone();
                drop(state);
                let rows = hook::process_table(payload);
                let mut state = self.state.lock().unwrap();
                let session = ready_session(&mut state, client, generation, id, &lineage)
                    .ok_or_else(|| Error::missing(id))?;
                let applied = hook::apply(session, payload, &self.config.home, &rows)?;
                if applied.options_changed {
                    state.broadcast_options(id);
                }
                if applied.roster_changed {
                    state.broadcast_roster(id);
                }
                Ok(applied.reply)
            }
            "markState" => {
                let marked = hook::mark(state.session_mut(id)?, payload)?;
                if marked {
                    state.broadcast_options(id);
                }
                Ok(json!({"marked":marked}))
            }
            "noteAgentLaunch" => {
                let session = state.session_mut(id)?;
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
            "readPayload" => {
                let kind = payload["kind"]
                    .as_str()
                    .filter(|kind| matches!(*kind, "stop" | "permission"))
                    .ok_or_else(|| Error::new("readPayload: kind must be stop or permission"))?;
                let session = state.sessions.get(id);
                if let Some(payload) = session.and_then(|session| session.hook_payloads.get(kind)) {
                    return Ok(json!({"payload":payload}));
                }
                let created = session.map(|session| session.created_at);
                drop(state);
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
                Ok(json!({"payload":file}))
            }
            _ => unreachable!("method validated above"),
        }
    }

    fn snapshot_request(
        &self,
        client: &str,
        generation: u64,
        id: &str,
        params: &Map<String, Value>,
    ) -> Result<Value> {
        let requested = scrollback_rows(params)?;
        loop {
            let (capture, lineage, stream_seq, snapshot_generation) = {
                let state = self.state.lock().unwrap();
                if state.stopping.is_some()
                    || !state
                        .clients
                        .get(client)
                        .is_some_and(|client| client.generation == generation)
                {
                    return Err(Error::new("Daemon temporarily unavailable; reconnect"));
                }
                let session = state.session(id)?;
                (
                    session.emulator.snapshot_capture(),
                    session.identity.clone(),
                    session.stream_seq,
                    session.snapshot_generation(),
                )
            };
            let (snapshot, _, _) = snapshot(&capture, requested, SNAPSHOT_BUDGET)?;
            let state = self.state.lock().unwrap();
            if state.stopping.is_none()
                && state
                    .clients
                    .get(client)
                    .is_some_and(|client| client.generation == generation)
                && state.sessions.get(id).is_some_and(|session| {
                    session.identity == lineage
                        && session.stream_seq == stream_seq
                        && session.snapshot_generation() == snapshot_generation
                })
            {
                return Ok(snapshot);
            }
        }
    }

    fn attach_request(
        &self,
        client: &str,
        generation: u64,
        id: &str,
        params: &Map<String, Value>,
    ) -> Result<Value> {
        let attachment = params
            .get("attachmentId")
            .map(|value| text(value, "attachmentId"))
            .transpose()?
            .map(str::to_owned);
        if attachment
            .as_deref()
            .is_some_and(|id| !crate::protocol::named_id(id, false))
        {
            return Err(Error::new(
                "attachmentId: expected 1-64 letters, digits, _ or -",
            ));
        }
        let scrollback = scrollback_rows(params)?;
        loop {
            let (
                capture,
                lineage,
                stream_seq,
                snapshot_generation,
                stream,
                sequenced,
                authority,
                layered,
                requested,
                info,
            ) = {
                let state = self.state.lock().unwrap();
                if state.stopping.is_some()
                    || !state
                        .clients
                        .get(client)
                        .is_some_and(|client| client.generation == generation)
                {
                    return Err(Error::new("Daemon temporarily unavailable; reconnect"));
                }
                let stream = state.clients[client]
                    .stream
                    .as_ref()
                    .map(|(_, stream)| Arc::clone(stream));
                let sequenced = stream
                    .as_ref()
                    .is_some_and(|stream| stream.binary || stream.authority);
                if sequenced && attachment.is_none() {
                    return Err(Error::new("attachmentId required for negotiated attach"));
                }
                let authority = stream.as_ref().is_some_and(|stream| stream.authority);
                let session = state.session(id)?;
                let layered = authority
                    && params.get("screenViewport") == Some(&json!(true))
                    && !session.emulator.screen_position().alternate;
                let requested = if layered {
                    let rows = usize::from(session.meta.rows);
                    350.max(rows * 3) - rows
                } else {
                    scrollback
                };
                (
                    session.emulator.snapshot_capture(),
                    session.identity.clone(),
                    session.stream_seq,
                    session.snapshot_generation(),
                    stream,
                    sequenced,
                    authority,
                    layered,
                    requested,
                    state.info(session),
                )
            };
            // Leave room for the request id, barrier fields and command marks. Both the
            // envelope sizing and the JSON snapshot budget run outside Server.state.
            let envelope = encoded_len(&info).map_err(io::Error::from)? + 256 * 1024;
            let (snapshot, history, truncated) = snapshot(
                &capture,
                requested,
                SNAPSHOT_BUDGET.min(MAX_LINE.saturating_sub(envelope)),
            )?;

            let mut state = self.state.lock().unwrap();
            let current_stream = state
                .clients
                .get(client)
                .and_then(|client| client.stream.as_ref().map(|(_, stream)| Arc::clone(stream)));
            let stream_unchanged = match (&stream, &current_stream) {
                (None, None) => true,
                (Some(old), Some(current)) => Arc::ptr_eq(old, current),
                _ => false,
            };
            let unchanged = state.stopping.is_none()
                && state
                    .clients
                    .get(client)
                    .is_some_and(|client| client.generation == generation)
                && state.sessions.get(id).is_some_and(|session| {
                    session.identity == lineage
                        && session.stream_seq == stream_seq
                        && session.snapshot_generation() == snapshot_generation
                })
                && stream_unchanged;
            if !unchanged {
                continue;
            }
            let screen = if let Some(attachment) = attachment.as_deref()
                && (authority || truncated)
            {
                Some(state.screen_metadata(
                    id,
                    generation,
                    attachment,
                    history,
                    layered || truncated,
                )?)
            } else {
                None
            };
            let seq = state.next_seq(id);
            let newly_attached = state
                .clients
                .get_mut(client)
                .expect("validated client")
                .attached
                .insert(id.to_owned(), true)
                .is_none();
            if newly_attached {
                state.add_attachment(id);
            }
            if let Some(stream) = current_stream {
                stream.attach(id, seq, attachment.as_deref(), generation);
            }
            let info = state.info(state.session(id)?);
            drop(state);

            let mut response = json!({"info":info, "snapshot":snapshot});
            if let Some(attachment) = attachment {
                response["attachmentId"] = json!(attachment);
            }
            if let Some(screen) = screen {
                response["screen"] = screen;
            }
            if sequenced {
                response["snapshotSeq"] = json!(seq);
                response["generation"] = json!(generation);
            }
            return Ok(response);
        }
    }

    fn guarded(
        &self,
        client: &str,
        generation: u64,
        id: &str,
        lineage: &Lineage,
        expect: &Map<String, Value>,
        steps: Vec<Step<'_>>,
    ) -> Result<Value> {
        let mut state = self.state.lock().unwrap();
        let Some(session) = ready_session(&mut state, client, generation, id, lineage) else {
            return Ok(gone());
        };
        let original_group = session.pty.foreground();
        drop(state);
        let mut foreground = foreground_name(original_group);
        let mut state = self.state.lock().unwrap();
        let Some(session) = ready_session(&mut state, client, generation, id, lineage) else {
            return Ok(gone());
        };
        if session.pty.foreground() != original_group {
            return Ok(fail(session, "stale", &foreground));
        }
        let empty = Value::Null;
        let expected = |key: &str| expect.get(key).unwrap_or(&empty);
        if expect.get("identity").is_some()
            && (expected("identity")["lineageId"] != lineage.lineage_id
                || expected("identity")["generation"].as_f64() != Some(lineage.generation as f64))
        {
            return Ok(fail(session, "stale", &foreground));
        }
        let mut verdict = check_expectations(session, expect, &foreground, None);
        if let Some(failure) = verdict.filter(|v| *v != "needs_tree") {
            return Ok(fail(session, failure, &foreground));
        }
        let check_tree = verdict == Some("needs_tree");
        let command = expect.get("command");
        if command.is_some() || check_tree {
            let pid = session.pty.pid;
            drop(state);
            let available = command.is_none_or(command_available);
            let tree = available && check_tree && process::agent_in_tree(&process::table(), pid);
            state = self.state.lock().unwrap();
            let Some(session) = ready_session(&mut state, client, generation, id, lineage) else {
                return Ok(gone());
            };
            if !available {
                return Ok(fail(session, "unavailable", &foreground));
            }
            let group = session.pty.foreground();
            drop(state);
            let current = foreground_name(group);
            state = self.state.lock().unwrap();
            let Some(session) = ready_session(&mut state, client, generation, id, lineage) else {
                return Ok(gone());
            };
            if session.pty.foreground() != group {
                return Ok(fail(session, "stale", &current));
            }
            verdict = check_expectations(
                session,
                expect,
                &current,
                Some(tree && current == foreground && group == original_group),
            );
            foreground = current;
            if let Some(failure) = verdict {
                return Ok(fail(session, failure, &foreground));
            }
        }
        let session = state.session_mut(id)?;
        let mut bind = session.options.get(hook::BIND).cloned().unwrap_or_default();
        if steps
            .iter()
            .any(|step| matches!(step, Step::Paste(_, true)))
            && !hook::bind_mark(&bind)
        {
            bind = random_hex(6)?;
            session.options.insert(hook::BIND.into(), bind.clone());
            state.broadcast_options(id);
        }
        for step in steps {
            if let Step::Delay(delay) = step {
                drop(state);
                std::thread::sleep(delay);
                state = self.state.lock().unwrap();
                continue;
            }
            let Some(session) = ready_session(&mut state, client, generation, id, lineage) else {
                return Ok(gone());
            };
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
                return Ok(fail(session, "gone", &foreground));
            }
        }
        let Some(session) = state.sessions.get(id).filter(|s| &s.identity == lineage) else {
            return Ok(gone());
        };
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

const SNAPSHOT_BUDGET: usize = 12 * 1024 * 1024;

fn snapshot(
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

fn ready_session<'a>(
    state: &'a mut State,
    client: &str,
    generation: u64,
    id: &str,
    lineage: &Lineage,
) -> Option<&'a mut Session> {
    if state.stopping.is_some()
        || !state
            .clients
            .get(client)
            .is_some_and(|client| client.generation == generation)
    {
        return None;
    }
    state
        .sessions
        .get_mut(id)
        .filter(|session| &session.identity == lineage)
}

fn check_expectations(
    session: &Session,
    expect: &Map<String, Value>,
    name: &str,
    tree: Option<bool>,
) -> Option<&'static str> {
    let value = |key: &str| expect.get(key).unwrap_or(&Value::Null);
    let option = |key: &str| {
        session
            .options
            .get(key)
            .map(String::as_str)
            .unwrap_or_default()
    };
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
    Command::new("/bin/sh")
        .args([
            "-c",
            "command -v \"$1\"",
            "sh",
            command["name"].as_str().unwrap(),
        ])
        .env("PATH", command["path"].as_str().unwrap())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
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
    fn plain_snapshot_keeps_frame_restore_when_rendition_exceeds_the_budget() {
        let mut emulator = AlacrittyEmulator::new(20, 5).unwrap();
        let mut frame = String::from("shell\x1b[?1049h\x1b[2;4r\x1b[?6h");
        for color in 0..60 {
            frame.push_str(&format!("\x1b[38;2;{color};120;240mx"));
        }
        frame.push_str("\x1b[");
        emulator.feed(frame.as_bytes(), FeedSource::Live);
        let budget = 1_000;
        let capture = emulator.snapshot_capture();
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
        let capture = emulator.snapshot_capture();
        emulator.feed(b" after", FeedSource::Live);
        let (snapshot, _, _) = snapshot(&capture, 0, SNAPSHOT_BUDGET)
            .unwrap_or_else(|error| panic!("snapshot failed: {}", error.reply("test")));
        let ansi = snapshot["snapshotAnsi"].as_str().unwrap();
        assert!(ansi.contains("before"));
        assert!(!ansi.contains("after"));
    }
}
