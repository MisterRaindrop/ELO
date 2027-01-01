use super::resume;
use crate::protocol::{Error, Result, now_ms};
use crate::session::{Session, process};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::path::Path;

const STATE: &str = "@moshi_state";
const PERMSEQ: &str = "@moshi_permseq";
const SEQ: &str = "@moshi_seq";
const DETAIL: &str = "@moshi_detail";
pub const BIND: &str = "@moshi_bind";

#[derive(Clone, Deserialize, Serialize)]
pub struct Origin {
    kind: String,
    id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
}

impl Origin {
    pub fn nested(agent: &str, pid: u32) -> Self {
        Self {
            kind: "nested".into(),
            id: format!("nested:{agent}:{pid}"),
            title: None,
            pid: Some(pid),
        }
    }

    fn from_wire(value: &Value) -> Option<Self> {
        let origin: Self = serde_json::from_value(value.clone()).ok()?;
        (matches!(origin.kind.as_str(), "nested" | "subagent")
            && !origin.id.trim().is_empty()
            && origin.id.encode_utf16().count() <= 200
            && origin
                .title
                .as_ref()
                .is_none_or(|title| title.encode_utf16().count() <= 80)
            && origin
                .pid
                .is_none_or(|pid| pid > 0 && pid <= i32::MAX as u32)
            && ["pid", "title"]
                .iter()
                .all(|key| value.get(*key).is_none_or(|v| !v.is_null())))
        .then_some(origin)
    }
}

fn first_string<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter().find_map(|key| {
        value[*key]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    })
}

// Antigravity children can run in the parent's process with no agent_id.
pub(super) fn is_subagent_payload(raw: &Value) -> bool {
    raw["subagent"] == true
        || first_string(raw, &["agent_id", "subagent_id"]).is_some()
        || first_string(raw, &["conversationId"])
            .zip(first_string(raw, &["rootConversationId"]))
            .is_some_and(|(id, root)| id != root)
}

pub fn payload_origin(agent: &str, event: &str, raw: &Value) -> Option<Origin> {
    if !matches!(event, "SubagentStart" | "SubagentStop") && !is_subagent_payload(raw) {
        return None;
    }
    let child = first_string(
        raw,
        &[
            "agent_id",
            "subagent_id",
            "conversation_id",
            "conversationId",
            "session_id",
        ],
    )
    .unwrap_or("default");
    let id = format!("subagent:{agent}:{child}")
        .chars()
        .take(200)
        .collect();
    let title = first_string(
        raw,
        &[
            "agent_type",
            "subagent_type",
            "agent_name",
            "role",
            "name",
            "description",
        ],
    )
    .map(|title| {
        title
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(80)
            .collect()
    });
    Some(Origin {
        kind: "subagent".into(),
        id,
        title,
        pid: None,
    })
}

pub fn bind_mark(mark: &str) -> bool {
    mark.len() == 12
        && mark
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn state(event: &str) -> Option<&'static str> {
    Some(match event {
        "SessionStart" | "Stop" | "Interrupt" => "idle",
        "UserPromptSubmit" | "PreInvocation" | "PostInvocation" | "PreToolUse" | "PostToolUse"
        | "PostToolUseFailure" => "working",
        "PermissionRequest" => "waiting_permission",
        "SessionEnd" => "ended",
        _ => return None,
    })
}

pub fn known_event(event: &str) -> bool {
    state(event).is_some() || matches!(event, "SubagentStart" | "SubagentStop")
}

pub fn mark(session: &mut Session, request: &Value) -> Result<bool> {
    let state = request["state"]
        .as_str()
        .filter(|state| matches!(*state, "idle" | "working"))
        .ok_or_else(|| Error::new("markState: state must be idle or working"))?;
    let (Some(event), Some(expected)) = (request["event"].as_str(), request["expectSeq"].as_f64())
    else {
        return Err(Error::new("markState: expected event and expectSeq"));
    };
    let seq = session.hook_seq();
    if seq as f64 != expected {
        return Ok(false);
    }
    for (key, value) in [
        (STATE, state),
        ("@moshi_event", event),
        (SEQ, &(seq + 1).to_string()),
        (PERMSEQ, ""),
        (DETAIL, ""),
    ] {
        session.options.insert(key.into(), value.into());
    }
    Ok(true)
}

pub struct Applied {
    pub reply: Value,
    pub options_changed: bool,
    pub roster_changed: bool,
}

pub fn process_table(request: &Value) -> HashMap<u32, process::Process> {
    if request.get("agentPid").is_some() || request["subagent"].get("pid").is_some() {
        process::table()
    } else {
        HashMap::new()
    }
}

pub fn apply(
    session: &mut Session,
    request: &Value,
    home: &Path,
    rows: &HashMap<u32, process::Process>,
) -> Result<Applied> {
    let Some(agent) = request["agent"]
        .as_str()
        .filter(|agent| process::AGENTS.contains(agent))
    else {
        return Err(Error::new(
            "hookEvent: agent must be codex, claude, or antigravity",
        ));
    };
    let (Some(event), Some(detail)) = (request["event"].as_str(), request["detail"].as_str())
    else {
        return Err(Error::new("hookEvent: expected event and detail strings"));
    };
    let ignored = |roster_changed| Applied {
        reply: json!({"applied": false, "seq": session.hook_seq()}),
        options_changed: false,
        roster_changed,
    };
    let mut result = ignored(false);
    if request
        .get("_rootPid")
        .is_some_and(|pid| pid.as_u64() != Some(u64::from(session.pty.pid)))
    {
        return Ok(result);
    }
    let payload = request["payload"]
        .as_str()
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .unwrap_or_default();
    let mut origin = request.get("subagent").and_then(Origin::from_wire);
    if request.get("subagent").is_some() && origin.is_none() {
        return Ok(result);
    }
    let facts = &request["session"];
    if origin.is_none() {
        origin = payload_origin(agent, event, &payload).or_else(|| {
            (facts["subagent"] == true).then(|| Origin {
                kind: "subagent".into(),
                id: format!(
                    "subagent:{agent}:{}",
                    facts["sessionId"].as_str().unwrap_or("default")
                )
                .chars()
                .take(200)
                .collect(),
                title: None,
                pid: None,
            })
        });
    }
    let explicit_pid = request.get("agentPid");
    let pid = explicit_pid
        .and_then(Value::as_u64)
        .and_then(|pid| u32::try_from(pid).ok())
        .filter(|pid| *pid > 0 && *pid <= i32::MAX as u32);
    if explicit_pid.is_some() && pid.is_none() {
        return Ok(result);
    }
    let origin_pid = origin.as_ref().and_then(|origin| origin.pid);
    if pid.zip(origin_pid).is_some_and(|(a, b)| a != b) {
        return Ok(result);
    }
    if let Some(pid) = pid.or(origin_pid) {
        let walk = process::walk(rows, pid, Some(session.pty.pid), agent);
        if !walk.inside
            || walk.agent != Some(pid)
            || origin
                .as_ref()
                .is_some_and(|origin| origin.kind == "nested" && !walk.nested)
        {
            return Ok(result);
        }
        if origin.is_some()
            && rows.get(&pid).is_some_and(|row| {
                process::AGENTS
                    .into_iter()
                    .any(|other| other != agent && process::runs_agent(&row.command, other))
                    && !process::runs_agent(&row.command, agent)
            })
        {
            return Ok(result);
        }
        if walk.nested {
            origin.get_or_insert_with(|| Origin::nested(agent, pid)).pid = Some(pid);
        }
    } else if origin
        .as_ref()
        .is_some_and(|origin| origin.kind == "nested")
    {
        return Ok(result);
    }

    let now = request["nowSec"]
        .as_f64()
        .unwrap_or(now_ms() as f64 / 1000.0);
    let mut detail = detail.replace(['\r', '\n'], " ");
    if let Some(origin) = origin {
        result.roster_changed = subagent(
            &mut session.subagents,
            agent,
            event,
            detail,
            (now * 1000.0) as u64,
            origin,
        );
        return Ok(result);
    }
    // A temporary Codex thread can still be reported as a turn, but cannot
    // replace the conversation used by crash recovery.
    let Some(mut state) = state(event) else {
        return Ok(result);
    };
    let seq = session.hook_seq() + 1;
    let mut permseq = String::new();
    if event == "PermissionRequest" {
        permseq = seq.to_string();
    } else if tool_event(event) {
        let old_seq = session
            .options
            .get(PERMSEQ)
            .map(String::as_str)
            .unwrap_or_default();
        let old_detail = session
            .options
            .get(DETAIL)
            .map(String::as_str)
            .unwrap_or_default();
        if !old_seq.is_empty() && old_detail != detail {
            state = "waiting_permission";
            detail = old_detail.to_owned();
            permseq = old_seq.to_owned();
        }
    }
    for (key, value) in [
        (STATE, state),
        ("@moshi_agent", agent),
        ("@moshi_event", event),
        (SEQ, &seq.to_string()),
        (PERMSEQ, &permseq),
        ("@moshi_ts", &now.to_string()),
        (DETAIL, &detail),
    ] {
        session.options.insert(key.into(), value.into());
    }
    if let Some(pid) = pid
        && session.owns_history()
    {
        resume::on_hook(
            home,
            &session.id,
            &mut session.record,
            &mut session.pending_launch,
            &mut session.resume,
            resume::HookReport {
                agent,
                event,
                pid,
                facts,
                launch_id: request["launchId"].as_str(),
            },
        );
    }
    let kind = match event {
        "Stop" => Some("stop"),
        "PermissionRequest" => Some("permission"),
        _ => None,
    };
    if let Some(kind) = kind {
        if let Some(payload) = request["payload"]
            .as_str()
            .filter(|text| text.encode_utf16().count() <= 4 * 1024 * 1024)
        {
            session.hook_payloads.insert(kind.into(), payload.into());
        } else {
            session.hook_payloads.remove(kind);
        }
    }
    Ok(Applied {
        reply: json!({"applied": true, "seq": seq}),
        options_changed: true,
        roster_changed: reset_roster(&mut session.subagents, event),
    })
}

fn tool_event(event: &str) -> bool {
    matches!(event, "PreToolUse" | "PostToolUse" | "PostToolUseFailure")
}

// A parent Stop may leave children working. Only a session boundary
// invalidates native children which have no PID to prune on exit.
fn reset_roster(entries: &mut BTreeMap<String, Value>, event: &str) -> bool {
    if entries.is_empty() || !matches!(event, "SessionStart" | "SessionEnd") {
        return false;
    }
    entries.clear();
    true
}

fn subagent(
    entries: &mut BTreeMap<String, Value>,
    agent: &str,
    event: &str,
    mut detail: String,
    now: u64,
    origin: Origin,
) -> bool {
    if matches!(event, "Stop" | "Interrupt" | "SessionEnd" | "SubagentStop") {
        return entries.remove(&origin.id).is_some();
    }
    if event != "SubagentStart" && state(event).is_none() {
        return false;
    }
    let previous = entries.get(&origin.id).unwrap_or(&Value::Null);
    let mut attention = match (event, detail.as_str()) {
        ("PermissionRequest", _) => Some("permission"),
        ("PreToolUse", "AskUserQuestion" | "request_user_input" | "ask_question") => {
            Some("question")
        }
        _ => None,
    };
    if previous["attention"] == "permission"
        && tool_event(event)
        && previous["detail"].as_str().unwrap_or_default() != detail
    {
        attention = Some("permission");
        detail = previous["detail"].as_str().unwrap_or_default().to_owned();
    }
    let mut next = json!({
        "id": origin.id, "agent": agent, "source": if origin.kind == "nested" { "hook-nested" } else { "hook-subagent" },
        "state": if attention.is_some() { "waiting" } else { "working" },
        "startedAtMs": previous["startedAtMs"].as_u64().unwrap_or(now), "updatedAtMs": now,
    });
    if let Some(attention) = attention {
        next["attention"] = json!(attention);
    }
    if let Some(title) = origin
        .title
        .as_deref()
        .or_else(|| previous["title"].as_str())
    {
        next["title"] = json!(title);
    }
    if let Some(pid) = origin
        .pid
        .map(u64::from)
        .or_else(|| previous["pid"].as_u64())
    {
        next["pid"] = json!(pid);
    }
    if !detail.is_empty() {
        next["detail"] = json!(detail);
    }
    let changed = &next != previous;
    if entries.len() == 64 && !entries.contains_key(&origin.id) {
        let oldest = entries
            .iter()
            .min_by_key(|(_, v)| v["updatedAtMs"].as_u64())
            .map(|(key, _)| key.clone());
        if let Some(oldest) = oldest {
            entries.remove(&oldest);
        }
    }
    entries.insert(origin.id, next);
    changed
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn child_hooks_do_not_complete_a_parent_or_a_sibling() {
        let mut entries = BTreeMap::new();
        let root = json!({"conversationId":"root","rootConversationId":"root"});
        assert!(payload_origin("antigravity", "PreInvocation", &root).is_none());
        let children = [
            (
                "antigravity",
                "PreInvocation",
                "Stop",
                json!({"conversationId":"child","rootConversationId":"root"}),
            ),
            (
                "claude",
                "SubagentStart",
                "SubagentStop",
                json!({"agent_id":"reviewer","agent_type":"Explore"}),
            ),
            (
                "codex",
                "PreToolUse",
                "Interrupt",
                json!({"subagent_id":"worker"}),
            ),
        ];
        for (agent, start, _, payload) in &children {
            let origin = payload_origin(agent, start, payload).unwrap();
            assert!(subagent(
                &mut entries,
                agent,
                start,
                String::new(),
                100,
                origin
            ));
        }
        assert_eq!(entries.len(), 3);
        assert!(!reset_roster(&mut entries, "Stop"));
        assert_eq!(entries["subagent:antigravity:child"]["state"], "working");
        for (agent, _, stop, payload) in &children {
            let origin = payload_origin(agent, stop, payload).unwrap();
            assert!(subagent(
                &mut entries,
                agent,
                stop,
                String::new(),
                200,
                origin
            ));
        }
        assert!(entries.is_empty());
        for boundary in ["SessionEnd", "SessionStart"] {
            let origin = Origin::nested("codex", 123);
            assert!(subagent(
                &mut entries,
                "codex",
                "PermissionRequest",
                String::new(),
                300,
                origin
            ));
            assert_eq!(entries["nested:codex:123"]["state"], "waiting");
            assert!(reset_roster(&mut entries, boundary));
            assert!(entries.is_empty());
        }
    }
}
