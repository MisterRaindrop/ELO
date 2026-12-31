//! Session and inbox projections share one immutable metadata snapshot per request.
use std::collections::{HashMap, HashSet};
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use elo_mobile::auth::now_ms;
use elo_mobile::events::EventHub;
use elo_mobile::handlers::sha256_hex;
use elo_mobile::relay::uplink_uds::effective_uid;
use elo_mobile::server::{gateway_timestamp, gateway_timestamp_nanos, valid_gateway_timestamp};
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde_json::{Value, json};
use tokio::sync::Notify;

use super::session_meta::{conversation_key, resolve_title};
use super::summarizer::Provider;
use super::{HostHandlers, owned_bytes, session_meta, summarizer};
use crate::serve::tier_a;

const TASKS: &str = ".moshi/state/host-tasks.json";
const HOOK: &str = ".moshi/run/hook-notify.json";
const DAY_MS: i64 = 86_400_000;

fn projection(path: &Path, host: &str) -> Option<(Vec<Value>, Vec<Value>)> {
    let bytes = owned_bytes(path, 2 * 1024 * 1024, false).ok()?;
    let mut doc: Value = serde_json::from_slice(&bytes).ok()?;
    if !doc.is_object()
        || doc
            .get("v")
            .or_else(|| doc.get("version"))
            .is_some_and(|v| v != 1)
        || doc.get("hostId").is_some_and(|id| id != host)
    {
        return None;
    }
    let rows = |source: &mut Value, task: bool| {
        let mut seen = HashSet::new();
        source
            .as_array_mut()
            .into_iter()
            .flatten()
            .filter_map(|item| {
                let row = item.as_object_mut()?;
                let id = row.get("id")?.as_str()?.to_string();
                if id.is_empty() || !row.get("title")?.is_string() {
                    return None;
                }
                if task
                    && (!["stageID", "assistant", "note"]
                        .iter()
                        .all(|key| row.get(*key).is_some_and(Value::is_string))
                        || !row.get("needsAttention")?.is_boolean()
                        || !valid_gateway_timestamp(row.get("updatedAt")?.as_str()?)
                        || ["priority", "repo", "directory", "branch", "sessionID"]
                            .iter()
                            .any(|key| {
                                row.get(*key)
                                    .is_some_and(|v| !v.is_null() && !v.is_string())
                            })
                        || row
                            .get("completed")
                            .is_some_and(|v| !v.is_boolean() && !v.is_null())
                        || row.get("sessionIds").is_some_and(|v| {
                            !v.as_array().is_some_and(|a| a.iter().all(Value::is_string))
                        }))
                {
                    return None;
                }
                row.retain(|key, _| {
                    matches!(key.as_str(), "id" | "title")
                        || (task
                            && matches!(
                                key.as_str(),
                                "stageID"
                                    | "sessionID"
                                    | "assistant"
                                    | "updatedAt"
                                    | "note"
                                    | "needsAttention"
                                    | "completed"
                                    | "priority"
                                    | "repo"
                                    | "sessionIds"
                                    | "directory"
                                    | "branch"
                            ))
                });
                seen.insert(id).then(|| item.take())
            })
            .collect()
    };
    Some((
        rows(&mut doc["stages"], false),
        rows(&mut doc["tasks"], true),
    ))
}

struct Projection {
    rows: Vec<Value>,
    metadata: Arc<Value>,
    enabled: bool,
    now: i64,
}

// Keep archived rows in the shared projection for inbox actions. Only the
// workspace/sidebar filters them out, after applying host metadata.
pub(super) fn merge_chats(rows: &mut Vec<Value>, chats: Vec<Value>) {
    let mut seen: HashSet<_> = rows
        .iter()
        .filter_map(|row| row["id"].as_str().map(str::to_owned))
        .collect();
    for chat in chats {
        let Some(chat_id) = chat["id"].as_str().filter(|id| !id.is_empty()) else {
            continue;
        };
        let id = format!("chat:{chat_id}");
        if !seen.insert(id.clone()) {
            continue;
        }
        let cwd = chat["cwd"].as_str().unwrap_or("~");
        let name = chat["title"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| Path::new(cwd).file_name()?.to_str())
            .unwrap_or(cwd);
        let state = match chat["status"].as_str() {
            Some("working" | "starting") => "running",
            Some("waiting") => "waiting",
            Some("unavailable") => "unavailable",
            _ if chat["lastTurn"]["status"] == "failed" => "failed",
            _ => "done",
        };
        let time = chat["updatedAt"]
            .as_str()
            .filter(|s| !s.is_empty())
            .or(chat["createdAt"].as_str());
        let mut row = json!({
            "id":id, "chatID":chat_id, "remoteSessionID":id, "kind":"structured_chat",
            "directory":cwd, "name":name, "title":name, "agentType":chat["agent"],
            "state":state, "preview":chat["preview"], "lastActivityAt":time,
            "lastActivityAtMs":time.and_then(gateway_timestamp_nanos).map(|ns| (ns / 1_000_000) as i64),
            "archived":chat["archived"] == true,
        });
        if let Some(native) = chat["agentSessionId"].as_str().filter(|s| !s.is_empty()) {
            row["agentSessionID"] = json!(native);
        }
        if state == "waiting" {
            row["attentionType"] = chat["prompt"]["kind"].clone();
            row["pendingTool"] = chat["prompt"]["title"].clone();
            row["promptId"] = chat["prompt"]["id"].clone();
        }
        rows.push(row);
    }
}

fn waiting(row: &Value) -> bool {
    matches!(
        row["state"].as_str(),
        Some("waiting_permission" | "waiting" | "blocked")
    )
}

fn running(row: &Value) -> bool {
    let id = row["id"].as_str().unwrap_or_default();
    let live = id.starts_with("tmux:") || id.starts_with("daemon:") || id.starts_with("shell:");
    match row["state"].as_str() {
        Some("running" | "working" | "active") => true,
        Some("completed" | "done" | "failed" | "error") => false,
        Some("ended" | "idle") => {
            live && !id.starts_with("daemon:") && !row["agentSessionID"].is_string()
        }
        _ if waiting(row) => false,
        _ => live,
    }
}

fn rule_title(row: &Value) -> &str {
    ["title", "name", "id"]
        .into_iter()
        .find_map(|key| row[key].as_str().filter(|s| !s.trim().is_empty()))
        .unwrap_or("Session")
}

fn display_title(
    entry: &Value,
    native: Option<&str>,
    rule: &str,
    provider: Option<&Provider>,
) -> String {
    let (title, _) = resolve_title(entry, native, rule);
    Provider::display_title(provider, title)
}

fn archived(row: &Value, meta: &Value, now: i64) -> bool {
    if row["kind"] == "structured_chat" {
        return row["archived"] == true || meta["archived"] == true;
    }
    !waiting(row)
        && !running(row)
        && meta["archived"].as_bool().unwrap_or_else(|| {
            row["lastActivityAtMs"]
                .as_i64()
                .is_some_and(|ms| now.saturating_sub(ms) > DAY_MS)
        })
}

fn inbox_snapshot(view: &Projection, host: &str, name: &str) -> Value {
    let now = view.now;
    let mut seen = HashSet::new();
    let mut items = Vec::new();
    for row in &view.rows {
        let Some(id) = row["id"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        let thread = format!("session:{host}:{id}");
        if !seen.insert(thread.clone()) {
            continue;
        }
        let meta = &view.metadata["entries"][conversation_key(row)];
        let time = row["lastActivityAtMs"]
            .as_i64()
            .filter(|v| v.unsigned_abs() <= 8_640_000_000_000_000);
        let timestamp = time.unwrap_or(now);
        let waiting = waiting(row);
        let can_approve = waiting && row["approvalId"].is_string() && row["permissionSeq"].is_u64();
        let archived = row["archived"] == true;
        // An archive or read edit is not a new session event. In particular
        // the event ID must survive an archive/unarchive round trip.
        let state = if waiting {
            "waiting"
        } else if running(row) {
            "running"
        } else if matches!(row["state"].as_str(), Some("failed" | "error")) {
            "failed"
        } else if row["state"] == "idle" && row["programStatusState"] == "idle" {
            "idle"
        } else if matches!(row["state"].as_str(), Some("done" | "completed"))
            || now.saturating_sub(timestamp) <= DAY_MS
        {
            "completed"
        } else {
            "idle"
        };
        let (priority, bucket) = if archived {
            (3, "settled")
        } else if waiting {
            (0, "inbox")
        } else if state == "running" {
            (2, "working")
        } else {
            (1, "inbox")
        };
        let event = format!(
            "{thread}:{state}:{}:{}",
            time.unwrap_or(0),
            row["approvalId"]
                .as_str()
                .or(row["promptId"].as_str())
                .unwrap_or_default()
        );
        let unread = !archived
            && meta["readEventId"] != event
            && (waiting
                || state != "running"
                || meta.get("readEventId").is_some_and(Value::is_null));
        let mut actions = vec![
            "open",
            if unread || waiting {
                "markRead"
            } else {
                "markUnread"
            },
            if archived { "unarchive" } else { "archive" },
        ];
        if can_approve {
            actions.extend(["approve", "deny"]);
        }
        let title = rule_title(row);
        let mut item = json!({
            "threadKey":thread,"eventId":event,"source":"session","hostId":host,"hostName":name,
            "sessionId":id,"title":title,"directory":row["directory"].as_str().unwrap_or("~"),
            "agentType":row["agentType"].as_str().unwrap_or("shell"),"priority":priority,
            "timestamp":timestamp,"state":state,"bucket":bucket,"unread":unread,"bell":waiting,
            "archived":archived,"actions":actions,"canApprove":can_approve,
            "summaryTitle":title, "summaryText":meta["summary"].as_str(),
            "summaryProgress":meta["progress"].as_str(),
            "summarySource":if meta["summarySource"] == "llm" { "llm" } else { "rule" },
        });
        if row["kind"] == "structured_chat" {
            item["source"] = json!("structured_chat");
            item["chatId"] = row["chatID"].clone();
            item["detail"] = if waiting {
                row["pendingTool"].clone()
            } else {
                row["preview"].clone()
            };
        }
        if waiting {
            item["waitingKind"] = json!(match row["attentionType"].as_str() {
                Some("permission") => "permission",
                _ if row["state"] == "waiting_permission" => "permission",
                Some("question") => "question",
                _ => "waiting",
            });
        }
        if can_approve {
            item["permissionSeq"] = row["permissionSeq"].clone();
            item["approvalId"] = row["approvalId"].clone();
        }
        items.push(item);
    }
    items.sort_by_key(|item| {
        (
            item["priority"].as_i64(),
            std::cmp::Reverse(item["timestamp"].as_i64()),
        )
    });
    let badge = items
        .iter()
        .filter(|item| {
            item["archived"] != true
                && (item["state"] == "waiting" || item["unread"] == true || item["bell"] == true)
        })
        .count();
    json!({"items":items,"badgeCount":badge,"updatedAt":gateway_timestamp(now),"aiSummaryEnabled":view.enabled})
}

fn action_targets(
    view: &Projection,
    snapshot: &Value,
    input: &Value,
    bulk: bool,
) -> CoreResult<Vec<(String, String)>> {
    let invalid = || CoreError::invalid_argument("invalid inbox reference");
    let items = snapshot["items"].as_array().ok_or_else(invalid)?;
    let refs = if bulk {
        match input.get("items") {
            Some(value) => value.as_array().ok_or_else(invalid)?.as_slice(),
            None => items.as_slice(),
        }
    } else {
        std::slice::from_ref(input)
    };
    let keys: HashMap<_, _> = view
        .rows
        .iter()
        .filter_map(|row| Some((row["id"].as_str()?, conversation_key(row))))
        .collect();
    let events: HashMap<_, _> = items
        .iter()
        .filter_map(|item| Some((item["threadKey"].as_str()?, item)))
        .collect();
    refs.iter()
        .map(|reference| {
            let by_chat = reference["sessionId"]
                .as_str()
                .filter(|id| id.starts_with("chat:"))
                .and_then(|id| items.iter().find(|item| item["sessionId"] == id));
            let thread = reference["threadKey"]
                .as_str()
                .or_else(|| by_chat?["threadKey"].as_str())
                .ok_or_else(invalid)?;
            let event = reference["eventId"]
                .as_str()
                .or_else(|| by_chat?["eventId"].as_str())
                .ok_or_else(invalid)?;
            let item = events
                .get(thread)
                .filter(|item| {
                    item["eventId"] == event
                        && reference
                            .get("sessionId")
                            .is_none_or(|id| id == &item["sessionId"])
                })
                .ok_or_else(|| CoreError::new(ErrorCode::Conflict, "inbox event has changed"))?;
            let key = keys
                .get(item["sessionId"].as_str().ok_or_else(invalid)?)
                .ok_or_else(invalid)?;
            Ok((key.clone(), event.to_owned()))
        })
        .collect()
}

fn stamp(path: &Path) -> Option<(SystemTime, u64)> {
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || meta.uid() != effective_uid() {
        return None;
    }
    Some((meta.modified().ok()?, meta.ino()))
}

impl HostHandlers {
    pub(super) async fn binding(&self, id: &str) -> Option<String> {
        let daemon = id.starts_with("daemon:");
        if !daemon && !id.starts_with("tmux:") {
            return None;
        }
        let found = self.discover().await;
        let row = if daemon {
            &found
                .daemons
                .iter()
                .find(|d| d.session["id"] == id)?
                .session
        } else {
            found.tmux.iter().find(|s| s["id"] == id)?
        };
        if let Some(key) = tier_a::binding(row) {
            return self.agents.qualify(key).await;
        }
        // Discovery has only explicit identities. Use the same set of live
        // claims as the sidebar for chat, prompt and approval lookups.
        if daemon && matches!(row["agentType"].as_str(), Some("claude" | "codex")) {
            let (rows, _) = self.session_rows().await;
            return tier_a::binding(rows.iter().find(|r| r["id"] == id)?);
        }
        None
    }

    pub(super) async fn agent_history(&self, input: &Value) -> CoreResult<Value> {
        let invalid = || CoreError::invalid_argument("invalid agent history parameters");
        let limit = match &input["limit"] {
            Value::Null => 40,
            value => value.as_i64().ok_or_else(invalid)?.clamp(1, 200) as usize,
        };
        let directory = match &input["directory"] {
            Value::Null => None,
            Value::String(dir) if dir.trim().is_empty() => None,
            Value::String(dir) => Some(self.files.directory(dir.trim())?),
            _ => return Err(invalid()),
        };
        let (index, metadata, provider) = tokio::join!(
            self.agents.index(),
            self.meta.snapshot(),
            self.summaries.config()
        );
        let metadata = metadata.unwrap_or_default();
        // The index is sorted by descending mtime, with ID as the tie-breaker.
        // Reading history must not schedule summaries for closed sessions.
        let sessions = index
            .iter()
            .filter(|t| directory.is_none() || t.canonical_cwd == directory)
            .take(limit)
            .map(|t| {
                let entry = &metadata["entries"][&t.id];
                let title = display_title(
                    entry,
                    t.native_title.as_deref(),
                    &t.rule_title,
                    provider.as_ref(),
                );
                json!({"id":t.id, "agent":t.agent, "title":title, "directory":t.cwd,
                    "updatedAt":gateway_timestamp(t.updated)})
            })
            .collect::<Vec<_>>();
        Ok(json!({"sessions":sessions}))
    }

    async fn projected(&self, schedule: bool) -> Projection {
        let ((mut rows, sources), metadata, provider) = tokio::join!(
            self.session_rows(),
            self.meta.snapshot(),
            self.summaries.config()
        );
        let now = now_ms();
        let enabled = provider.is_some();
        let can_schedule = schedule && enabled && metadata.is_ok();
        let metadata = metadata.unwrap_or_default();
        for row in &mut rows {
            let key = conversation_key(row);
            let entry = &metadata["entries"][&key];
            let (transcript, native) = sources.lookup(&key);
            let rule = transcript.map_or_else(|| rule_title(row), |t| t.rule_title.as_str());
            row["title"] = json!(display_title(entry, native, rule, provider.as_ref()));
            let archived = archived(row, entry, now);
            row["archived"] = json!(archived);
            if can_schedule
                && !archived
                && let Some(t) = transcript
            {
                let active = running(row) || waiting(row);
                let updated = row["lastActivityAtMs"].as_i64().unwrap_or(t.updated);
                if active || now.saturating_sub(updated) <= DAY_MS {
                    self.summaries.enqueue(t, entry);
                }
            }
        }
        Projection {
            rows,
            metadata,
            enabled,
            now,
        }
    }

    pub(super) async fn sessions(&self) -> Vec<Value> {
        let mut rows = self.projected(true).await.rows;
        rows.retain_mut(|row| {
            if row["kind"] != "structured_chat" {
                return true;
            }
            if row["archived"] == true {
                return false;
            }
            let fields = row.as_object_mut().unwrap();
            fields.remove("archived");
            fields.remove("lastActivityAtMs");
            fields.remove("promptId");
            true
        });
        rows
    }

    pub(super) async fn inbox(&self) -> Value {
        inbox_snapshot(
            &self.projected(true).await,
            &self.host_id,
            &self.display_name,
        )
    }

    pub(super) async fn inbox_action(&self, input: &Value) -> CoreResult<Value> {
        let (read, archive) = match input["action"].as_str() {
            Some("markRead" | "markAllRead") => (Some(true), None),
            Some("markUnread") => (Some(false), None),
            Some("archive" | "archiveAll") => (Some(true), Some(true)),
            Some("unarchive") => (None, Some(false)),
            _ => return Err(CoreError::invalid_argument("invalid inbox action")),
        };
        let bulk = matches!(input["action"].as_str(), Some("markAllRead" | "archiveAll"));
        let view = self.projected(false).await;
        let snapshot = inbox_snapshot(&view, &self.host_id, &self.display_name);
        // Validate every event before touching the file, including bulk edits.
        let targets = action_targets(&view, &snapshot, input, bulk)?;
        if let Some(archived) = archive {
            for (key, _) in &targets {
                if let Some(id) = key.strip_prefix("chat:") {
                    self.agents
                        .chat_host
                        .call("archive", &json!({"chatId":id,"archived":archived}))
                        .await?;
                }
            }
        }
        self.meta
            .update(move |entries, now| {
                for (key, event) in &targets {
                    let item = &mut entries[key];
                    item["updatedAt"] = json!(now);
                    if let Some(read) = read {
                        item["readEventId"] = json!(read.then_some(event));
                        item["readAt"] = json!(read.then_some(now));
                    }
                    if let Some(archive) = archive {
                        session_meta::edit_archive(item, archive, now);
                    }
                }
            })
            .await?;
        Ok(self.inbox().await)
    }

    pub(super) async fn set_session_title(&self, input: &Value) -> CoreResult<Value> {
        let id = tier_a::session_id(input)?;
        let title = match &input["title"] {
            Value::String(text) => text.as_str(),
            Value::Null => "",
            _ => return Err(CoreError::invalid_argument("invalid session title")),
        };
        let ((rows, sources), provider) =
            tokio::join!(self.session_rows(), self.summaries.config());
        let title = Provider::display_title(provider.as_ref(), title);
        let row = rows.iter().find(|row| row["id"] == id);
        let key = row.map_or_else(|| id.to_owned(), conversation_key);
        let (transcript, native) = sources.lookup(&key);
        // A history ID remains editable without synthesizing a terminal row.
        if row.is_none() && transcript.is_none() {
            return Err(CoreError::not_found("unknown session"));
        }
        let reset = if id.starts_with("chat:") && title.is_empty() {
            let fallback = row
                .and_then(|r| Path::new(r["directory"].as_str()?).file_name()?.to_str())
                .unwrap_or("Chat");
            self.meta.reset_chat_title(&key, fallback).await?
        } else {
            None
        };
        let name = reset.as_deref().unwrap_or(&title);
        if let Some(chat_id) = id.strip_prefix("chat:")
            && !name.is_empty()
        {
            self.agents
                .chat_host
                .call("rename", &json!({"chatId":chat_id,"title":name}))
                .await?;
        }
        let edit_key = key.clone();
        let doc = self
            .meta
            .update(move |entries, now| {
                session_meta::edit_title(entries, &edit_key, &title, now);
            })
            .await?;
        let resolved = display_title(
            &doc["entries"][&key],
            native,
            reset.as_deref().unwrap_or_else(|| {
                transcript.map_or_else(|| row.map_or(id, rule_title), |t| t.rule_title.as_str())
            }),
            provider.as_ref(),
        );
        Ok(json!({"ok":true,"sessionId":id,"conversationKey":key,"title":resolved}))
    }

    pub(super) async fn sync_chat_meta(
        &self,
        method: &str,
        input: &Value,
        result: &Value,
    ) -> CoreResult<()> {
        let id = input["chatId"]
            .as_str()
            .ok_or_else(|| CoreError::invalid_argument("missing chatId"))?;
        let key = format!("chat:{id}");
        let title = if method == "rename" {
            let title = result["chat"]["title"]
                .as_str()
                .or(input["title"].as_str())
                .unwrap_or_default();
            Some(Provider::display_title(
                self.summaries.config().await.as_ref(),
                title,
            ))
        } else {
            None
        };
        let archived = (method == "archive")
            .then(|| input["archived"].as_bool())
            .flatten();
        let delete = method == "delete";
        self.meta
            .update(move |entries, now| {
                if let Some(title) = &title {
                    session_meta::edit_title(entries, &key, title, now);
                } else if let Some(archived) = archived {
                    session_meta::edit_archive(&mut entries[&key], archived, now);
                } else if delete {
                    entries.as_object_mut().unwrap().remove(&key);
                }
            })
            .await?;
        Ok(())
    }

    pub(super) async fn tasks(&self) -> (Vec<Value>, Vec<Value>) {
        let path = self.home.join(TASKS);
        let host = self.host_id.clone();
        tokio::task::spawn_blocking(move || projection(&path, &host))
            .await
            .ok()
            .flatten()
            .unwrap_or_default()
    }

    pub(super) fn watch(self: &Arc<Self>, events: Arc<EventHub>, pending: Arc<Notify>) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let host = Arc::downgrade(self);
        let hook = self.home.join(HOOK);
        let tasks = self.home.join(TASKS);
        let metadata = self.home.join(session_meta::PATH);
        let provider = self.home.join(summarizer::PATH);
        let stamps = move || {
            (
                stamp(&hook),
                stamp(&tasks),
                stamp(&metadata),
                stamp(&provider),
            )
        };
        let mut files = stamps();
        runtime.spawn(async move {
            let mut last = None;
            let mut interval = tokio::time::interval(Duration::from_millis(250));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut scanned = None;
            loop {
                tokio::select! {
                    _ = pending.notified() => events.workspace_changed(),
                    _ = interval.tick() => {}
                }
                let Some(host) = host.upgrade() else { break };
                if !events.has_subscribers() {
                    continue;
                }
                let current = stamps();
                if current != files {
                    if current.0 != files.0 {
                        host.agents.invalidate().await;
                        *host.discovery.lock().await = None;
                    }
                    files = current;
                    events.workspace_changed();
                }
                if scanned.is_some_and(|at: Instant| at.elapsed() < Duration::from_secs(2)) {
                    continue;
                }
                let sessions = host.sessions().await;
                let approvals = host.agents.approvals.list();
                let hash =
                    sha256_hex(&serde_json::to_vec(&(sessions, approvals)).unwrap_or_default());
                if last.replace(hash.clone()).is_some_and(|old| old != hash) {
                    events.workspace_changed();
                }
                scanned = Some(Instant::now());
            }
        });
    }
}
