//! Lightweight, read-only views for a headless host.
use std::collections::HashSet;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use elo_mobile::auth::now_ms;
use elo_mobile::events::EventHub;
use elo_mobile::handlers::sha256_hex;
use elo_mobile::relay::uplink_uds::effective_uid;
use elo_mobile::server::{gateway_timestamp, valid_gateway_timestamp};
use serde_json::{Value, json};
use tokio::sync::Notify;

use super::{HostHandlers, owned_bytes};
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

fn inbox_snapshot(rows: Vec<Value>, host: &str, name: &str, now: i64) -> Value {
    let mut seen = HashSet::new();
    let mut items = Vec::new();
    for row in rows {
        let Some(id) = row["id"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        let thread = format!("session:{host}:{id}");
        if !seen.insert(thread.clone()) {
            continue;
        }
        let time = row["lastActivityAtMs"]
            .as_i64()
            .filter(|v| v.unsigned_abs() <= 8_640_000_000_000_000);
        let timestamp = time.unwrap_or(now);
        let waiting = row["state"] == "waiting_permission";
        let live = id.starts_with("tmux:") || id.starts_with("daemon:") || id.starts_with("shell:");
        let active = matches!(
            row["state"].as_str(),
            Some("running" | "working" | "active")
        );
        let (priority, bucket, state, unread, archived) = if waiting {
            (0, "inbox", "waiting", true, false)
        } else if active
            || (live
                && (!row["agentSessionID"].is_string()
                    || !matches!(
                        row["state"].as_str(),
                        Some("ended" | "completed" | "done" | "idle")
                    )))
        {
            (2, "working", "running", false, false)
        } else if now.saturating_sub(timestamp) <= DAY_MS {
            (1, "inbox", "completed", true, false)
        } else {
            (3, "settled", "idle", false, true)
        };
        let title = row["title"]
            .as_str()
            .filter(|t| !t.trim().is_empty())
            .or_else(|| row["name"].as_str())
            .unwrap_or(id);
        let event = format!(
            "{thread}:{state}:{}:{}",
            time.unwrap_or(0),
            row["approvalId"].as_str().unwrap_or_default()
        );
        let mut item = json!({
            "threadKey":thread,"eventId":event,"source":"session","hostId":host,"hostName":name,
            "sessionId":id,"title":title,"directory":row["directory"].as_str().unwrap_or("~"),
            "agentType":row["agentType"].as_str().unwrap_or("shell"),"priority":priority,
            "timestamp":timestamp,"state":state,"bucket":bucket,"unread":unread,"bell":waiting,
            "archived":archived,"actions":["open"],"canApprove":waiting
        });
        if waiting {
            item["waitingKind"] = json!("permission");
            item["actions"] = json!(["open", "approve", "deny"]);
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
    json!({"items":items,"badgeCount":badge,"updatedAt":gateway_timestamp(now),"aiSummaryEnabled":false})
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
        let row = if id.starts_with("daemon:") {
            self.discover()
                .await
                .daemons
                .iter()
                .find(|d| d.session["id"] == id)?
                .session
                .clone()
        } else if id.starts_with("tmux:") {
            self.discover()
                .await
                .tmux
                .iter()
                .find(|s| s["id"] == id)?
                .clone()
        } else {
            return None;
        };
        let key = tier_a::binding(&row)?;
        self.agents.qualify(key).await
    }

    pub(super) async fn inbox(&self) -> Value {
        inbox_snapshot(
            self.sessions().await,
            &self.host_id,
            &self.display_name,
            now_ms(),
        )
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
        let mut files = (stamp(&hook), stamp(&tasks));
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
                let current = (stamp(&hook), stamp(&tasks));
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
