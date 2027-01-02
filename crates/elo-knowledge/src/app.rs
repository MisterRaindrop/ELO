//! What the Knowledge Base takes from the desktop app: the person's settings, the model they
//! chose, files on other computers, and the small values the app stores for the plugin.

use std::sync::Arc;

use async_trait::async_trait;
use elo_protocol::{
    error::{CoreError, CoreResult, ErrorCode},
    traits::{
        CommandOutput, CommandRequest, RemoteCommandRunnerApi, RemoteEntry, RemoteReadResult,
        ShellServicesApi,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{
    Error, Result, coded,
    collection::{CollectionHost, WrittenFileReader},
    knowledge::{KnowledgeModel, ModelRequest},
    redactor::{Redactor, RedactorOptions},
};

const PLUGIN_KEY: &str = "moshi.knowledge";
const CALL_TIMEOUT_MS: u32 = 5 * 60_000;
const GIB: f64 = 1024.0 * 1024.0 * 1024.0;

pub(crate) const DRAFT_RULES: &str = "knowledge.draftRules";
pub(crate) const DRAFT_STATS: &str = "knowledge.draftStats";
pub(crate) const PUSH_STATUS: &str = "knowledge.pushStatus";
pub(crate) const LAST_INFERENCE: &str = "knowledge.lastInference";
pub(crate) const DRAFTED_SESSIONS: &str = "experience.draftedSessions";
pub(crate) const MAX_DRAFTED: usize = 3000;
/// The Node engine keeps these in the app's plugin storage, this engine in `meta`. Each engine
/// takes over what the other one changed, so switching between them loses nothing.
pub(crate) const SHARED_KEYS: [&str; 5] = [
    DRAFT_RULES,
    DRAFT_STATS,
    PUSH_STATUS,
    LAST_INFERENCE,
    DRAFTED_SESSIONS,
];

/// The plugin's settings as its manifest declares them.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct AppSettings {
    pub collect_hosts: Vec<String>,
    pub collect_since_days: f64,
    pub raw_disk_cap_gb: f64,
    pub knowledge_remote: String,
    pub redact_contacts: bool,
    pub redact_always: Vec<String>,
    pub redact_never: Vec<String>,
    pub search_include_pending: bool,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            collect_hosts: Vec::new(),
            collect_since_days: 0.0,
            raw_disk_cap_gb: 20.0,
            knowledge_remote: String::new(),
            redact_contacts: true,
            redact_always: Vec::new(),
            redact_never: Vec::new(),
            search_include_pending: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppHost {
    pub host_id: String,
    pub name: String,
    pub kind: String,
    pub connected: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppConfig {
    pub settings: AppSettings,
    pub hosts: Vec<AppHost>,
    #[serde(default)]
    pub utc_offset_minutes: i32,
    /// Never written with the rest of the configuration.
    #[serde(default, skip_serializing)]
    pub redact_key: Option<String>,
}

impl AppConfig {
    pub fn redactor(&self, key: &str) -> Redactor {
        Redactor::new(
            key,
            RedactorOptions {
                contacts: self.settings.redact_contacts,
                redact_always: self.settings.redact_always.clone(),
                redact_never: self.settings.redact_never.clone(),
            },
        )
    }

    /// Every computer the app knows, those to collect from first and in the order they were chosen.
    fn hosts(&self) -> Vec<CollectionHost> {
        let host = |host: &AppHost, collect| CollectionHost {
            id: host.host_id.clone(),
            label: host.name.clone(),
            local: host.kind == "local",
            connected: host.connected,
            collect,
            ..CollectionHost::default()
        };
        let mut hosts: Vec<CollectionHost> = Vec::new();
        for id in &self.settings.collect_hosts {
            if hosts.iter().any(|host| &host.id == id) {
                continue;
            }
            hosts.push(match self.hosts.iter().find(|known| &known.host_id == id) {
                Some(known) => host(known, true),
                None => CollectionHost {
                    id: id.clone(),
                    missing: true,
                    ..CollectionHost::default()
                },
            });
        }
        for known in &self.hosts {
            if !hosts.iter().any(|host| host.id == known.host_id) {
                hosts.push(host(known, false));
            }
        }
        hosts
    }
}

/// The settings a running request reads. A change replaces the whole value.
#[derive(Debug, Clone)]
pub(crate) struct Live {
    pub hosts: Vec<CollectionHost>,
    pub collect_since_days: u32,
    pub disk_cap_bytes: u64,
    pub report_utc_offset: time::UtcOffset,
}

impl From<&AppConfig> for Live {
    fn from(config: &AppConfig) -> Self {
        let settings = &config.settings;
        Self {
            hosts: config.hosts(),
            // Casting saturates, so a negative or absent number means no limit.
            collect_since_days: settings.collect_since_days as u32,
            disk_cap_bytes: (settings.raw_disk_cap_gb.max(0.0) * GIB) as u64,
            report_utc_offset: time::UtcOffset::from_whole_seconds(
                config.utc_offset_minutes.saturating_mul(60),
            )
            .unwrap_or(time::UtcOffset::UTC),
        }
    }
}

impl Live {
    pub fn label<'a>(&'a self, id: &'a str) -> &'a str {
        self.hosts
            .iter()
            .find(|host| host.id == id && !host.label.is_empty())
            .map_or(id, |host| &host.label)
    }
}

/// Calls the app under the knowledge plugin's own permissions, limits and model budget.
#[derive(Clone)]
pub(crate) struct App(pub Arc<dyn ShellServicesApi>);

impl App {
    pub async fn call(&self, method: &str, params: Value) -> Result<Value> {
        let outcome = self
            .0
            .plugin_host_call(PLUGIN_KEY, method, params, CALL_TIMEOUT_MS)
            .await?;
        if outcome["ok"] == true {
            return Ok(outcome["value"].clone());
        }
        let message = outcome["error"]
            .as_str()
            .unwrap_or("The app could not complete the request")
            .to_owned();
        Err(match outcome["code"].as_str().unwrap_or("") {
            "rate_limited" => coded("rate_limited", message),
            "unavailable" => Error::Unavailable(message),
            "invalid_params" | "too_large" => Error::Invalid(message),
            code => Error::Core(CoreError::new(
                match code {
                    "cancelled" => ErrorCode::Cancelled,
                    "timeout" => ErrorCode::Timeout,
                    "capability_denied" | "not_permitted" => ErrorCode::Forbidden,
                    _ => ErrorCode::Internal,
                },
                message,
            )),
        })
    }
}

#[async_trait]
impl KnowledgeModel for App {
    async fn complete(&self, request: ModelRequest) -> Result<String> {
        let answer = self
            .call("model.complete", serde_json::to_value(&request)?)
            .await
            .map_err(|error| match error {
                // The app answers this when no usable model is set, which retrying cannot fix.
                Error::Unavailable(message) => coded("config_error", message),
                error => error,
            })?;
        answer
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| Error::Invalid("The model returned no text".into()))
    }

    async fn status(&self) -> Result<Value> {
        self.call("model.status", json!({})).await
    }
}

#[async_trait]
impl WrittenFileReader for App {
    async fn read_written_file(
        &self,
        host: &str,
        transcript: &str,
        path: &str,
    ) -> Result<Option<String>> {
        let file = self
            .call(
                "remote.readWrittenFile",
                json!({"hostId": host, "transcriptPath": transcript, "path": path}),
            )
            .await?;
        Ok(file["data"].as_str().map(str::to_owned))
    }
}

/// Transcripts on other computers, over the connections the app already holds.
#[async_trait]
impl RemoteCommandRunnerApi for App {
    async fn exec_command(&self, _: CommandRequest) -> CoreResult<CommandOutput> {
        Err(CoreError::forbidden(
            "The Knowledge Base only reads files on other computers",
        ))
    }

    async fn list_directory(
        &self,
        host_id: &str,
        path: &str,
        recursive: bool,
        since_mtime_ms: Option<i64>,
        limit: Option<usize>,
    ) -> CoreResult<(Vec<RemoteEntry>, bool)> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Listed {
            path: String,
            size: u64,
            mtime_ms: f64,
            inode: Option<f64>,
            kind: String,
        }
        let mut params = json!({"hostId": host_id, "path": path, "recursive": recursive});
        if let Some(since) = since_mtime_ms {
            params["sinceMtimeMs"] = json!(since);
        }
        if let Some(limit) = limit {
            params["limit"] = json!(limit.clamp(1, 20_000));
        }
        let mut answer = self.remote("remote.list", params).await?;
        let listed: Vec<Listed> = serde_json::from_value(answer["entries"].take())
            .map_err(|error| CoreError::internal(error.to_string()))?;
        let entries = listed
            .into_iter()
            .map(|entry| RemoteEntry {
                path: entry.path,
                size: entry.size,
                mtime_ms: entry.mtime_ms as i64,
                inode: entry.inode.map(|inode| inode as u64),
                is_dir: entry.kind != "file",
            })
            .collect();
        Ok((entries, answer["truncated"] == true))
    }

    async fn read_file_chunk(
        &self,
        host_id: &str,
        path: &str,
        offset: u64,
        max_bytes: usize,
    ) -> CoreResult<RemoteReadResult> {
        let mut answer = self
            .remote(
                "remote.readFile",
                json!({"hostId": host_id, "path": path, "offset": offset, "maxBytes": max_bytes}),
            )
            .await?;
        // Some file systems report fractions of a millisecond.
        answer["mtimeMs"] = json!(answer["mtimeMs"].as_f64().unwrap_or(0.0) as i64);
        // A number too large for the app to hold exactly can also be too large for an integer here.
        answer["inode"] = json!(answer["inode"].as_f64().map(|inode| inode as u64));
        let mut read: RemoteReadResult = serde_json::from_value(answer)
            .map_err(|error| CoreError::internal(error.to_string()))?;
        keep_length(&mut read);
        Ok(read)
    }
}

/// The app answers bytes that are no text with replacement characters, which take another number of
/// bytes. Collection counts positions in the file, so the text gets the length of what was read.
fn keep_length(read: &mut RemoteReadResult) {
    const MARK: char = '\u{fffd}';
    let marks = read.data.matches(MARK).count() as u64;
    if marks == 0 || read.data.len() as u64 == read.bytes_read {
        return;
    }
    if marks == 1 && read.eof && read.data.ends_with(MARK) {
        // The first bytes of a character still being written. They wait for the next pass.
        read.data.truncate(read.data.len() - MARK.len_utf8());
        read.bytes_read = read.data.len() as u64;
        read.eof = read.bytes_read == 0;
        return;
    }
    let text = read.data.len() as u64 - marks * MARK.len_utf8() as u64;
    let Some(extra) = read.bytes_read.checked_sub(text + marks) else {
        return;
    };
    let first = "?".repeat(extra as usize + 1);
    read.data = read.data.replacen(MARK, &first, 1).replace(MARK, "?");
}

impl App {
    async fn remote(&self, method: &str, params: Value) -> CoreResult<Value> {
        self.call(method, params)
            .await
            .map_err(|error| match error {
                Error::Core(error) => error,
                Error::Unavailable(message) => {
                    CoreError::retryable(ErrorCode::Unavailable, message)
                }
                error => CoreError::internal(error.to_string()),
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kept(data: &str, bytes_read: u64, eof: bool) -> (String, u64, bool) {
        let mut read = RemoteReadResult {
            data: data.into(),
            bytes_read,
            size: 100,
            mtime_ms: 0,
            inode: None,
            eof,
        };
        keep_length(&mut read);
        (read.data, read.bytes_read, read.eof)
    }

    #[test]
    fn text_from_the_app_keeps_the_length_of_the_bytes_it_was_read_from() {
        assert_eq!(kept("ok\n", 3, true), ("ok\n".into(), 3, true));
        // A replacement character that is really in the file.
        assert_eq!(kept("a\u{fffd}b", 5, false).0, "a\u{fffd}b");
        // One bad byte, then three bad bytes as two characters.
        assert_eq!(kept("a\u{fffd}b\n", 4, false).0, "a?b\n");
        assert_eq!(kept("a\u{fffd}b\u{fffd}c", 6, false).0, "a??b?c");
        // Half a character at the end waits, and alone it ends the pass.
        assert_eq!(kept("a\n\u{fffd}", 4, true), ("a\n".into(), 2, false));
        assert_eq!(kept("\u{fffd}", 2, true), (String::new(), 0, true));
    }
}
