//! Shared with Desktop. The only durable state here is HostSessionMetaV1.
//! Missing marks inherit the host defaults; false/null are explicit edits.
use std::collections::HashMap;
use std::fs::{self, DirBuilder, OpenOptions, Permissions};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use elo_mobile::auth::now_ms;
use elo_mobile::handlers::OpenedEntry;
use elo_mobile::relay::uplink_uds::effective_uid;
use elo_mobile::server::{gateway_timestamp, gateway_timestamp_nanos};
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde_json::{Value, json};

use super::{owned_bytes, random_id};
use crate::io_error;
use crate::serve::tier_a;

pub(super) const PATH: &str = ".moshi/state/host-session-meta.json";
const LIMIT: usize = 2 * 1024 * 1024;
type Stamp = (SystemTime, u64, u64, u64);

pub(super) fn conversation_key(row: &Value) -> String {
    // Structured chats keep the same identity across agent switches, imports
    // and the first turn (which may not have a provider session ID yet).
    if row["kind"] == "structured_chat"
        && let Some(id) = row["id"].as_str()
    {
        return id.to_owned();
    }
    if let Some((agent, native)) = tier_a::agent_identity(row) {
        return format!("{agent}:{native}");
    }
    row["id"].as_str().unwrap_or_default().to_owned()
}

pub(super) fn edit_title(entries: &mut Value, key: &str, title: &str, now: &str) {
    if title.is_empty() && entries[key]["titleSource"] != "custom" {
        return;
    }
    let item = &mut entries[key];
    if title.is_empty() {
        let fields = item.as_object_mut().unwrap();
        fields.remove("title");
        fields.remove("titleSource");
        item["titleLocked"] = json!(false);
    } else {
        item["title"] = json!(title);
        item["titleSource"] = json!("custom");
        item["titleLocked"] = json!(true);
    }
    item["updatedAt"] = json!(now);
}

pub(super) fn edit_archive(item: &mut Value, archived: bool, now: &str) {
    item["archived"] = json!(archived);
    item["archivedAt"] = json!(archived.then_some(now));
    item["updatedAt"] = json!(now);
}

pub(super) fn sanitize_title(title: &str) -> String {
    let clean: String = title.chars().filter(|c| !c.is_control()).collect();
    clean
        .trim()
        .chars()
        .take(80)
        .collect::<String>()
        .trim_end()
        .to_owned()
}

pub(super) fn resolve_title<'a>(
    meta: &'a Value,
    native: Option<&'a str>,
    rule: &'a str,
) -> (&'a str, &'static str) {
    let saved = meta["title"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if meta["titleSource"] == "custom"
        && let Some(title) = saved
    {
        return (title, "custom");
    }
    if let Some(title) = native.filter(|s| !s.trim().is_empty()) {
        return (title, "native");
    }
    match (meta["titleSource"].as_str(), saved) {
        (Some("native"), Some(title)) => (title, "native"),
        (Some("llm"), Some(title)) => (title, "llm"),
        _ => (rule, "rule"),
    }
}

fn stamp(path: &Path) -> io::Result<Option<Stamp>> {
    match path.symlink_metadata() {
        Ok(m) if m.is_file() && m.uid() == effective_uid() && m.len() <= LIMIT as u64 => {
            Ok(Some((m.modified()?, m.dev(), m.ino(), m.len())))
        }
        Ok(_) => Err(io::ErrorKind::PermissionDenied.into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

#[derive(Default)]
struct Cache {
    current: Option<(Option<Stamp>, Arc<Value>)>,
    // V1 stores a single title. Retain the previous generated title across a
    // temporary override without publishing extra fields into Desktop's schema.
    generated: HashMap<String, String>,
}

pub(super) struct HostSessionMetaV1 {
    path: PathBuf,
    host: String,
    cache: Mutex<Cache>,
}

impl HostSessionMetaV1 {
    pub(super) fn new(home: &Path, host: &str) -> Arc<Self> {
        Arc::new(Self {
            path: home.join(PATH),
            host: host.into(),
            cache: Mutex::default(),
        })
    }

    fn load(&self, cache: &mut Cache) -> CoreResult<Arc<Value>> {
        let version = stamp(&self.path).map_err(io_error)?;
        if let Some((last, doc)) = &cache.current
            && *last == version
        {
            return Ok(doc.clone());
        }
        let doc = if version.is_some() {
            let bytes = owned_bytes(&self.path, LIMIT as u64, false).map_err(io_error)?;
            let invalid = || CoreError::invalid_argument("invalid host session metadata");
            let doc: Value = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
            if doc["v"] != 1
                || doc["hostId"] != self.host
                || !doc["entries"]
                    .as_object()
                    .is_some_and(|entries| entries.values().all(Value::is_object))
            {
                return Err(invalid());
            }
            doc
        } else {
            json!({"v":1, "hostId":self.host, "entries":{}})
        };
        cache
            .generated
            .retain(|k, _| doc["entries"][k]["titleSource"] == "custom");
        let doc = Arc::new(doc);
        cache.current = Some((version, doc.clone()));
        Ok(doc)
    }

    pub(super) async fn snapshot(self: &Arc<Self>) -> CoreResult<Arc<Value>> {
        let store = self.clone();
        tokio::task::spawn_blocking(move || store.load(&mut store.cache.lock().unwrap()))
            .await
            .map_err(|_| CoreError::internal("session metadata worker failed"))?
    }

    // V1 has no separate original-title field. When clearing an override,
    // propagate the same generated title that commit() will restore locally.
    pub(super) async fn reset_chat_title(
        self: &Arc<Self>,
        key: &str,
        fallback: &str,
    ) -> CoreResult<Option<String>> {
        let store = self.clone();
        let key = key.to_owned();
        let fallback = fallback.to_owned();
        tokio::task::spawn_blocking(move || {
            let mut cache = store.cache.lock().unwrap();
            let doc = store.load(&mut cache)?;
            Ok((doc["entries"][&key]["titleSource"] == "custom")
                .then(|| cache.generated.get(&key).cloned().unwrap_or(fallback)))
        })
        .await
        .map_err(|_| CoreError::internal("session metadata worker failed"))?
    }

    pub(super) async fn update(
        self: &Arc<Self>,
        edit: impl Fn(&mut Value, &str) + Send + 'static,
    ) -> CoreResult<Arc<Value>> {
        let store = self.clone();
        tokio::task::spawn_blocking(move || store.commit(edit))
            .await
            .map_err(|_| CoreError::internal("session metadata worker failed"))?
    }

    fn commit(&self, edit: impl Fn(&mut Value, &str)) -> CoreResult<Arc<Value>> {
        let mut cache = self.cache.lock().unwrap();
        // Rebase the narrow field edits if Desktop replaced the file while
        // the temporary copy was being written. Never publish a stale cache.
        for _ in 0..3 {
            let old = self.load(&mut cache)?;
            let before = cache.current.as_ref().unwrap().0;
            let mut doc = (*old).clone();
            let now = gateway_timestamp(now_ms());
            edit(&mut doc["entries"], &now);
            if doc == *old {
                return Ok(old);
            }
            doc["updatedAt"] = json!(now);
            let mut generated = cache.generated.clone();
            for (key, entry) in doc["entries"].as_object_mut().unwrap() {
                let previous = &old["entries"][key];
                if entry["titleSource"] == "custom"
                    && previous["titleSource"] == "llm"
                    && let Some(title) = previous["title"].as_str()
                {
                    generated.insert(key.clone(), title.to_owned());
                } else if previous["titleSource"] == "custom"
                    && entry["titleLocked"] == false
                    && let Some(title) = generated.remove(key)
                {
                    entry["title"] = json!(title);
                    entry["titleSource"] = json!("llm");
                    entry["titleLocked"] = json!(true);
                }
            }
            let bytes = bounded(&mut doc)?;
            if let Some(version) = self.publish(before, &bytes)? {
                let doc = Arc::new(doc);
                cache.current = Some((Some(version), doc.clone()));
                generated.retain(|k, _| doc["entries"][k]["titleSource"] == "custom");
                cache.generated = generated;
                return Ok(doc);
            }
        }
        Err(CoreError::new(
            ErrorCode::Conflict,
            "session metadata changed",
        ))
    }

    fn publish(&self, before: Option<Stamp>, bytes: &[u8]) -> CoreResult<Option<Stamp>> {
        let dir = self.path.parent().unwrap();
        for path in [dir.parent().unwrap(), dir] {
            if let Err(e) = DirBuilder::new().mode(0o700).create(path)
                && e.kind() != io::ErrorKind::AlreadyExists
            {
                return Err(io_error(e));
            }
            let entry = OpenedEntry::walk(path, Path::new(""), true)?;
            if entry.metadata.uid() != effective_uid() {
                return Err(CoreError::forbidden("unsafe state directory"));
            }
            if path == dir {
                entry
                    .file
                    .set_permissions(Permissions::from_mode(0o700))
                    .map_err(io_error)?;
            }
        }
        let tmp = dir.join(format!(
            ".host-session-meta.{}.tmp",
            random_id().map_err(io_error)?
        ));
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&tmp)
            .map_err(io_error)?;
        let result = (|| -> io::Result<Option<Stamp>> {
            file.set_permissions(Permissions::from_mode(0o600))?;
            file.write_all(bytes)?;
            file.sync_all()?;
            let version = stamp(&tmp)?;
            if stamp(&self.path)? != before {
                return Ok(None);
            }
            fs::rename(&tmp, &self.path)?;
            Ok(version)
        })();
        if !matches!(result, Ok(Some(_))) {
            let _ = fs::remove_file(tmp);
        }
        result.map_err(io_error)
    }
}

fn bounded(doc: &mut Value) -> CoreResult<Vec<u8>> {
    let bytes = serde_json::to_vec(doc).map_err(|_| CoreError::internal("metadata encoding"))?;
    if bytes.len() <= LIMIT {
        return Ok(bytes);
    }
    let entries = doc["entries"].as_object_mut().unwrap();
    let mut archived: Vec<_> = entries
        .iter()
        .filter(|(_, e)| e["archived"] == true)
        .map(|(k, e)| {
            (
                e["archivedAt"]
                    .as_str()
                    .and_then(gateway_timestamp_nanos)
                    .or_else(|| e["updatedAt"].as_str().and_then(gateway_timestamp_nanos)),
                k.clone(),
            )
        })
        .collect();
    archived.sort_unstable();
    let mut size = bytes.len();
    for (_, key) in archived {
        let entry = entries.remove(&key).unwrap();
        // Exact encoded size of "key":value and its separating comma.
        size -= json!(key).to_string().len()
            + 1
            + entry.to_string().len()
            + usize::from(!entries.is_empty());
        if size <= LIMIT {
            return serde_json::to_vec(doc).map_err(|_| CoreError::internal("metadata encoding"));
        }
    }
    Err(CoreError::new(
        ErrorCode::Unavailable,
        "session metadata size limit reached",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_identity_and_exact_title_order() {
        for agent in ["claude", "codex", "antigravity"] {
            let row = json!({"id":"daemon:route","agentType":agent,"agentSessionID":" abc "});
            assert_eq!(conversation_key(&row), format!("{agent}:abc"));
        }
        let agy = json!({"id":"daemon:route","agentType":"agy","agentSessionID":"abc"});
        assert_eq!(conversation_key(&agy), "antigravity:abc");
        for row in [
            json!({"id":"tmux:dev","agentType":"shell","agentSessionID":"abc"}),
            json!({"id":"tmux:dev","agentType":"claude","agentSessionID":" "}),
            json!({"id":"tmux:dev"}),
        ] {
            assert_eq!(conversation_key(&row), "tmux:dev");
        }
        let custom = json!({"title":"Mine","titleSource":"custom"});
        let llm = json!({"title":"AI","titleSource":"llm","titleLocked":true});
        let rule = json!({"title":"Old","titleSource":"rule"});
        assert_eq!(
            resolve_title(&custom, Some("Native"), "Rule"),
            ("Mine", "custom")
        );
        assert_eq!(
            resolve_title(&llm, Some("Native"), "Rule"),
            ("Native", "native")
        );
        assert_eq!(resolve_title(&llm, None, "Rule"), ("AI", "llm"));
        assert_eq!(resolve_title(&rule, None, "Rule"), ("Rule", "rule"));
        assert_eq!(sanitize_title("   a\r\nb\0\t   "), "ab");
        assert_eq!(sanitize_title(&"会话".repeat(60)).chars().count(), 80);
    }

    #[test]
    fn saved_native_title_survives_an_unavailable_live_source() {
        let saved = json!({"title":"调研外部和本地网页无法打开问题","titleSource":"native","titleLocked":true});
        for live in [None, Some("  ")] {
            assert_eq!(
                resolve_title(&saved, live, "Rule"),
                ("调研外部和本地网页无法打开问题", "native")
            );
        }
        assert_eq!(
            resolve_title(&saved, Some("Updated"), "Rule"),
            ("Updated", "native")
        );
    }

    #[tokio::test]
    async fn private_atomic_publish_external_reload_and_concurrent_edits() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().canonicalize().unwrap();
        let store = HostSessionMetaV1::new(&home, "h");
        let dir = home.join(".moshi/state");
        fs::create_dir_all(&dir).unwrap();
        fs::set_permissions(&dir, Permissions::from_mode(0o755)).unwrap();
        let doc = store.update(|items,now| {
            items["codex:x"] = json!({"title":"Generated","titleSource":"llm","titleLocked":true,"updatedAt":now});
        }).await.unwrap();
        let file = home.join(PATH);
        let first = file.metadata().unwrap();
        assert_eq!(dir.metadata().unwrap().mode() & 0o777, 0o700);
        assert_eq!(first.mode() & 0o777, 0o600);
        assert_eq!(doc["v"], 1);
        assert_eq!(doc["hostId"], "h");
        assert_eq!(
            serde_json::from_slice::<Value>(&fs::read(&file).unwrap()).unwrap(),
            *doc
        );
        let mut replacement = (*doc).clone();
        replacement["entries"]["codex:x"]["progress"] = json!("Merged from Desktop");
        let staging = dir.join("desktop.json");
        fs::write(&staging, replacement.to_string()).unwrap();
        fs::File::open(&staging)
            .unwrap()
            .set_modified(first.modified().unwrap())
            .unwrap();
        fs::rename(&staging, &file).unwrap();
        assert_ne!(first.ino(), file.metadata().unwrap().ino());
        assert_eq!(*store.snapshot().await.unwrap(), replacement);
        let (a, b) = tokio::join!(
            store.update(|items, now| {
                items["codex:x"]["readEventId"] = json!("e1");
                items["codex:x"]["updatedAt"] = json!(now);
            }),
            store.update(|items, now| {
                items["codex:x"]["archived"] = json!(true);
                items["codex:x"]["archivedAt"] = json!(now);
            })
        );
        a.unwrap();
        b.unwrap();
        let reloaded = HostSessionMetaV1::new(&home, "h").snapshot().await.unwrap();
        let entry = &reloaded["entries"]["codex:x"];
        assert_eq!(entry["readEventId"], "e1");
        assert_eq!(entry["archived"], true);
        assert_eq!(entry["progress"], "Merged from Desktop");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        assert!(
            HostSessionMetaV1::new(&home, "other")
                .snapshot()
                .await
                .is_err()
        );
        fs::write(&file, "{broken").unwrap();
        assert!(store.update(|_, _| {}).await.is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), "{broken");
    }

    #[tokio::test]
    async fn size_limit_only_evicts_oldest_archives_and_preserves_last_good_file() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().canonicalize().unwrap();
        let store = HostSessionMetaV1::new(&home, "h");
        let doc = store.update(|items,now| {
            items["claude:old"] = json!({"archived":true,"archivedAt":"2026-01-01T07:59:59+08:00","updatedAt":now,"summary":"a".repeat(2048)});
            items["claude:new"] = json!({"archived":true,"archivedAt":"2026-01-01T00:00:00Z","updatedAt":now});
            items["codex:live"] = json!({"archived":false,"summary":"x".repeat(LIMIT-1000),"updatedAt":now});
        }).await.unwrap();
        assert!(doc["entries"]["claude:old"].is_null());
        assert!(doc["entries"]["claude:new"].is_object());
        assert!(doc["entries"]["codex:live"].is_object());
        let file = home.join(PATH);
        let bytes = fs::read(&file).unwrap();
        assert!(bytes.len() <= LIMIT);
        assert!(
            store
                .update(|items, _| items["codex:live"]["summary"] = json!("x".repeat(LIMIT)))
                .await
                .is_err()
        );
        assert_eq!(fs::read(&file).unwrap(), bytes);
    }
}
