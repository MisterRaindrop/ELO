use std::path::{Component, Path, PathBuf};

use elo_protocol::error::{CoreError, CoreResult};

use super::files::OpenedEntry;

pub const MAX_ARTIFACT_BYTES: usize = 32 * 1024;

pub fn validate_relative_path(path: &str) -> CoreResult<()> {
    if path.len() > 4096
        || path.contains(['\\', ':'])
        || path.chars().any(char::is_control)
        || path.split('/').any(|part| {
            part.is_empty()
                || part == "."
                || part == ".."
                || part.ends_with([' ', '.'])
                || windows_device_name(part)
        })
        || !Path::new(path)
            .components()
            .all(|part| matches!(part, Component::Normal(_)))
    {
        return Err(CoreError::forbidden("artifact path leaves its root"));
    }
    Ok(())
}

fn windows_device_name(part: &str) -> bool {
    let stem = part
        .split('.')
        .next()
        .unwrap()
        .trim_end()
        .to_ascii_uppercase();
    matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || ["COM", "LPT"].iter().any(|prefix| {
        stem.strip_prefix(prefix).is_some_and(|suffix| {
            matches!(
                suffix,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
    })
}

/// Read-only artifact store rooted in an app-owned directory.
pub struct ArtifactRoot(PathBuf);

impl ArtifactRoot {
    pub async fn new(root: impl AsRef<Path>) -> CoreResult<Self> {
        let root = tokio::fs::canonicalize(root)
            .await
            .map_err(|_| CoreError::not_found("artifact root"))?;
        if !tokio::fs::metadata(&root)
            .await
            .is_ok_and(|metadata| metadata.is_dir())
        {
            return Err(CoreError::invalid_argument(
                "artifact root must be a directory",
            ));
        }
        Ok(Self(root))
    }

    pub async fn read(&self, relative: &str) -> CoreResult<Vec<u8>> {
        use tokio::io::AsyncReadExt;

        validate_relative_path(relative)?;
        let entry = OpenedEntry::open(self.0.clone(), relative.into(), false).await?;
        let file = tokio::fs::File::from_std(entry.file);
        let mut bytes = Vec::new();
        file.take(MAX_ARTIFACT_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .await
            .map_err(|_| CoreError::not_found("artifact"))?;
        if bytes.len() > MAX_ARTIFACT_BYTES {
            return Err(CoreError::invalid_argument(
                "artifact exceeds the size limit",
            ));
        }
        Ok(bytes)
    }
}

pub(crate) fn validate_list(input: &serde_json::Value) -> CoreResult<()> {
    let session = input["sessionId"]
        .as_str()
        .ok_or_else(|| CoreError::invalid_argument("missing sessionId"))?;
    validate_relative_path(session)?;
    if session.contains('/') {
        return Err(CoreError::forbidden("invalid artifact session ID"));
    }
    for field in ["path", "filePath", "artifactPath"] {
        if let Some(path) = input.get(field) {
            validate_relative_path(
                path.as_str()
                    .ok_or_else(|| CoreError::invalid_argument("invalid artifact path"))?,
            )?;
        }
    }
    Ok(())
}

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

const MAX_ARTIFACTS: usize = 40;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptEntry {
    pub id: String,
    pub kind: String,
    pub text: String,
    pub name: Option<String>,
    #[serde(rename = "callID")]
    pub call_id: Option<String>,
    #[serde(default)]
    pub failed: bool,
    pub at: Option<String>,
}

#[async_trait]
pub trait TranscriptSource: Send + Sync {
    /// Returns events for the resolved session, in transcript order.
    async fn entries(&self, session_id: &str) -> CoreResult<Vec<TranscriptEntry>>;
}

pub struct ArtifactCatalog {
    source: std::sync::Arc<dyn TranscriptSource>,
}

impl ArtifactCatalog {
    pub fn new(source: std::sync::Arc<dyn TranscriptSource>) -> Self {
        Self { source }
    }

    pub async fn list(&self, input: &Value) -> CoreResult<Value> {
        validate_list(input)?;
        let session_id = input["sessionId"].as_str().unwrap();
        let entries = self.source.entries(session_id).await?;
        let failed_calls: std::collections::HashSet<_> = entries
            .iter()
            .filter(|entry| entry.kind == "result" && (entry.failed || failed_exit(&entry.text)))
            .filter_map(|entry| entry.call_id.as_deref())
            .collect();
        let mut artifacts = Vec::new();
        for entry in entries.iter().rev() {
            let extracted = match entry.kind.as_str() {
                "assistant" => message_artifacts(&entry.text),
                "tool"
                    if !entry.failed
                        && entry
                            .call_id
                            .as_deref()
                            .is_none_or(|id| !failed_calls.contains(id)) =>
                {
                    file_artifacts(entry)
                }
                _ => Vec::new(),
            };
            let created_at = entry
                .at
                .as_deref()
                .and_then(|date| OffsetDateTime::parse(date, &Rfc3339).ok())
                .map(|value| (value.unix_timestamp_nanos() / 1_000_000) as i64);
            for (index, item) in extracted.into_iter().enumerate().rev() {
                let locator = item
                    .file_path
                    .as_deref()
                    .map_or_else(|| json!(index), |path| json!(path));
                let signature = json!([session_id, entry.id, item.kind, locator]).to_string();
                let id = hex::encode(Sha256::digest(signature));
                artifacts.push(Artifact {
                    id,
                    message_id: &entry.id,
                    created_at,
                    item,
                });
                if artifacts.len() == MAX_ARTIFACTS {
                    return Ok(json!({"sessionId":session_id,"artifacts":artifacts}));
                }
            }
        }
        Ok(json!({"sessionId":session_id,"artifacts":artifacts}))
    }
}

fn failed_exit(text: &str) -> bool {
    let mut lines = text.lines().peekable();
    if lines
        .peek()
        .is_some_and(|line| line.starts_with("Chunk ID: "))
    {
        lines.next();
        if lines
            .peek()
            .is_some_and(|line| line.starts_with("Wall time: "))
        {
            lines.next();
        }
    }
    lines.next().is_some_and(|line| {
        line.strip_prefix("Process exited with code ")
            .or_else(|| line.strip_prefix("Exit code: "))
            .is_some_and(|code| {
                code.split_whitespace()
                    .next()
                    .and_then(|code| code.parse::<u32>().ok())
                    .is_some_and(|code| code > 0)
            })
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Artifact<'a> {
    id: String,
    message_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    created_at: Option<i64>,
    #[serde(flatten)]
    item: Extracted,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Extracted {
    kind: &'static str,
    title: String,
    subtitle: String,
    content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    language: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    file_path: Option<String>,
}

fn clip(text: &str) -> String {
    let end = text.floor_char_boundary(MAX_ARTIFACT_BYTES);
    text[..end].to_owned()
}

struct Fence<'a> {
    marker: char,
    length: usize,
    indent: usize,
    language: Option<&'a str>,
    start: usize,
}

fn message_artifacts(text: &str) -> Vec<Extracted> {
    let lines: Vec<_> = text.lines().collect();
    let mut result = Vec::new();
    let mut fence: Option<Fence<'_>> = None;
    let mut heading = None;
    let mut checklist = false;
    for (index, &line) in lines.iter().enumerate() {
        let part = line.trim_start_matches(' ');
        let indent = line.len() - part.len();
        let marker = part
            .chars()
            .next()
            .filter(|marker| matches!(marker, '`' | '~'));
        let length = marker.map_or(0, |marker| {
            part.chars().take_while(|value| *value == marker).count()
        });
        if let Some(active) = &fence {
            if indent <= 3
                && marker == Some(active.marker)
                && length >= active.length
                && part[length..].trim().is_empty()
            {
                let content = lines[active.start..index]
                    .iter()
                    .map(|line| {
                        let spaces = line.len() - line.trim_start_matches(' ').len();
                        &line[spaces.min(active.indent)..]
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                let mermaid = active
                    .language
                    .is_some_and(|language| language.eq_ignore_ascii_case("mermaid"));
                if !content.trim().is_empty() && (mermaid || index - active.start >= 6) {
                    let language = if mermaid {
                        Some("mermaid".to_owned())
                    } else {
                        active
                            .language
                            .map(|language| language.chars().take(64).collect())
                    };
                    result.push(Extracted {
                        kind: if mermaid { "mermaid" } else { "code" },
                        title: if mermaid {
                            "Mermaid diagram"
                        } else {
                            "Code block"
                        }
                        .to_owned(),
                        subtitle: if mermaid {
                            "Mermaid".to_owned()
                        } else {
                            language.clone().unwrap_or_else(|| "Plain text".to_owned())
                        },
                        content: clip(&content),
                        language,
                        file_path: None,
                    });
                }
                fence = None;
            }
            continue;
        }
        if let Some(marker) = marker
            && length >= 3
            && indent <= 3
            && (marker != '`' || !part[length..].contains('`'))
        {
            fence = Some(Fence {
                marker,
                length,
                indent,
                language: part[length..].split_whitespace().next(),
                start: index + 1,
            });
            continue;
        }
        if indent <= 3 && heading.is_none() {
            heading = ["# ", "## ", "#\t", "##\t"]
                .into_iter()
                .find_map(|prefix| part.strip_prefix(prefix))
                .map(|title| title.trim_end_matches('#').trim())
                .filter(|title| !title.is_empty());
        }
        checklist |= part
            .split_once(char::is_whitespace)
            .is_some_and(|(prefix, tail)| {
                let is_list = matches!(prefix, "-" | "+" | "*")
                    || prefix.strip_suffix(['.', ')']).is_some_and(|number| {
                        !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit())
                    });
                let tail = tail.trim_start();
                is_list
                    && ["[ ] ", "[x] ", "[X] "]
                        .iter()
                        .any(|marker| tail.starts_with(marker))
            });
    }
    if text.encode_utf16().count() >= 300 && (heading.is_some() || checklist) {
        result.push(Extracted {
            kind: "markdown",
            title: heading.unwrap_or("Checklist").chars().take(160).collect(),
            subtitle: "Assistant message".to_owned(),
            content: clip(text),
            language: None,
            file_path: None,
        });
    }
    result
}

const PATH_FIELDS: &[&str] = &[
    "file",
    "file_path",
    "filePath",
    "path",
    "AbsolutePath",
    "TargetFile",
    "target_file",
];

fn file_artifacts(entry: &TranscriptEntry) -> Vec<Extracted> {
    let name = entry
        .name
        .as_deref()
        .unwrap_or_default()
        .rsplit("__")
        .next()
        .unwrap_or_default();
    if name != "apply_patch"
        && !matches!(
            name.to_ascii_lowercase().replace('_', "").as_str(),
            "edit"
                | "write"
                | "multiedit"
                | "editfile"
                | "writefile"
                | "createfile"
                | "replacefilecontent"
                | "multireplacefilecontent"
                | "writetofile"
        )
    {
        return Vec::new();
    }
    let input = serde_json::from_str::<Value>(&entry.text).ok();
    let mut files: Vec<Extracted> = Vec::new();
    let mut add = |path: &str, content: &str| {
        if path.trim().is_empty() || path.chars().any(char::is_control) {
            return;
        }
        // Tool paths are metadata. Listing never opens a file at this path.
        let artifact = Extracted {
            kind: "file",
            title: path
                .rsplit('/')
                .find(|part| !part.is_empty())
                .unwrap_or(path)
                .to_owned(),
            subtitle: path.to_owned(),
            content: clip(content),
            language: None,
            file_path: Some(path.to_owned()),
        };
        if let Some(index) = files
            .iter()
            .position(|previous| previous.file_path.as_deref() == Some(path))
        {
            files[index] = artifact;
        } else if files.len() < MAX_ARTIFACTS {
            files.push(artifact);
        }
    };
    if name == "apply_patch" {
        let patch = input
            .as_ref()
            .and_then(|input| {
                input
                    .as_str()
                    .or_else(|| input["patch"].as_str())
                    .or_else(|| input["input"].as_str())
            })
            .unwrap_or(&entry.text);
        for line in patch.lines() {
            if let Some(path) = ["*** Add File: ", "*** Update File: ", "*** Move to: "]
                .into_iter()
                .find_map(|prefix| line.strip_prefix(prefix))
            {
                add(path, "");
            }
        }
    } else if let Some(input) = input.filter(Value::is_object) {
        for field in PATH_FIELDS {
            if let Some(path) = input[*field].as_str() {
                add(path, input["content"].as_str().unwrap_or_default());
            }
        }
        for field in ["files", "paths"] {
            for item in input[field].as_array().into_iter().flatten() {
                if let Some(path) = item.as_str() {
                    add(path, "");
                } else {
                    for field in PATH_FIELDS {
                        if let Some(path) = item[*field].as_str() {
                            add(path, "");
                        }
                    }
                }
            }
        }
    }
    files
}

#[cfg(test)]
mod catalog_tests {
    use super::*;

    struct Source;

    #[async_trait]
    impl TranscriptSource for Source {
        async fn entries(&self, session_id: &str) -> CoreResult<Vec<TranscriptEntry>> {
            assert_eq!(session_id, "session");
            Ok(serde_json::from_value(json!([
                {"id":"a","kind":"assistant","text":"```mermaid\nflowchart TD\na-->b\n```","at":"2026-01-01T00:00:00Z"},
                {"id":"b","kind":"tool","name":"apply_patch","callID":"failed","text":"*** Update File: skipped"},
                {"id":"c","kind":"result","callID":"failed","text":"Process exited with code 1"},
                {"id":"d","kind":"tool","name":"apply_patch","text":"*** Add File: src/new.txt"}
            ])).unwrap())
        }
    }

    #[tokio::test]
    async fn lists_diagrams_and_file_metadata_and_skips_failed_edits() {
        let catalog = ArtifactCatalog::new(std::sync::Arc::new(Source));
        let result = catalog.list(&json!({"sessionId":"session"})).await.unwrap();
        assert_eq!(result["artifacts"].as_array().unwrap().len(), 2);
        assert_eq!(result["artifacts"][0]["filePath"], "src/new.txt");
        assert_eq!(result["artifacts"][1]["language"], "mermaid");
        assert_eq!(result["artifacts"][1]["createdAt"], 1_767_225_600_000i64);
    }
}
