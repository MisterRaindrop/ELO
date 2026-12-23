use std::path::Path;
use std::time::Duration;

pub use elo_protocol::contract::EloProjectContract;
use elo_protocol::contract::{DEFAULT_VERIFICATION_TIMEOUT_SECONDS, SandboxMode};
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::traits::RemoteCommandRunnerApi;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio::io::AsyncReadExt;

use crate::db::io_error;
use crate::process::request;

const MAX_CONFIG_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum Language {
    #[serde(rename = "en")]
    #[default]
    En,
    #[serde(rename = "zh-CN")]
    ZhCn,
}

impl Language {
    pub fn text<'a>(self, en: &'a str, zh: &'a str) -> &'a str {
        match self {
            Self::En => en,
            Self::ZhCn => zh,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Location {
    #[default]
    Local,
    Ssh {
        #[serde(rename = "hostId")]
        host_id: String,
    },
}

impl Location {
    pub fn host_id(&self) -> &str {
        match self {
            Self::Local => "local",
            Self::Ssh { host_id } => host_id,
        }
    }

    pub fn is_local(&self) -> bool {
        matches!(self, Self::Local)
    }

    pub(crate) fn from_project(project: &Value) -> CoreResult<Self> {
        serde_json::from_value(project["location"].clone())
            .map_err(|e| CoreError::invalid_argument(format!("Invalid project location: {e}")))
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Isolation {
    #[default]
    Worktree,
    DirectLock,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct WorkspaceSettings {
    pub isolation: Option<Isolation>,
    pub base_branch: Option<String>,
    pub preview_url: Option<String>,
    pub symlinks: Option<Vec<String>>,
    pub copy_ignored: Option<Vec<String>>,
    pub copy_files: Option<Vec<String>>,
    pub setup_commands: Option<Vec<String>>,
    pub verify_commands: Option<Vec<String>>,
    pub verify_timeout_seconds: Option<u32>,
    pub default_backend: Option<String>,
    pub cross_review: Option<CrossReviewSettings>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CrossReviewSettings {
    pub enabled: Option<bool>,
    pub reviewer_backend: Option<String>,
    pub spec: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConfig {
    pub path: String,
    pub location: Location,
    pub isolation: Isolation,
    pub base_branch: Option<String>,
    pub preview_url: Option<String>,
    pub symlinks: Vec<String>,
    pub copy_ignored: Vec<String>,
    pub copy_files: Vec<String>,
    pub setup_commands: Vec<String>,
    pub verify_commands: Vec<String>,
    pub verify_timeout_seconds: u32,
    pub default_backend: String,
    pub cross_review: CrossReviewSettings,
    pub contract: Option<EloProjectContract>,
}

impl WorkspaceConfig {
    /// Repository files provide defaults. Explicit SQLite workspace overrides
    /// can also clear vectors, unlike older project rows with implicit empty lists.
    pub fn merge(
        project: &Value,
        legacy: WorkspaceSettings,
        contract: Option<EloProjectContract>,
        saved: WorkspaceSettings,
    ) -> CoreResult<Self> {
        let mut persisted: WorkspaceSettings = serde_json::from_value(project.clone())
            .map_err(|e| CoreError::invalid_argument(format!("Invalid project settings: {e}")))?;
        let workspace = contract.as_ref().and_then(|c| c.workspace.as_ref());
        let verify = contract.as_ref().and_then(|c| c.verify.as_ref());
        let project_cross_review = CrossReviewSettings {
            enabled: project["crossReviewEnabled"]
                .as_bool()
                .filter(|enabled| *enabled),
            reviewer_backend: project["crossReviewBackend"].as_str().map(str::to_owned),
            spec: project["crossReviewSpec"].as_str().map(str::to_owned),
        };
        let saved_cross_review = saved.cross_review.unwrap_or_default();
        let legacy_cross_review = legacy.cross_review.unwrap_or_default();
        let timeout = saved
            .verify_timeout_seconds
            .or_else(|| verify.and_then(|v| v.timeout_seconds))
            .or(legacy.verify_timeout_seconds)
            .unwrap_or(DEFAULT_VERIFICATION_TIMEOUT_SECONDS);
        if timeout == 0 {
            return Err(CoreError::invalid_argument(
                "Verification timeout must be positive",
            ));
        }
        let nonempty_list = |v: Option<Vec<String>>| v.filter(|v| !v.is_empty());

        Ok(Self {
            path: crate::store::nonempty(&project["path"], "path")?.into(),
            location: Location::from_project(project)?,
            isolation: saved
                .isolation
                .or(persisted.isolation)
                .or(legacy.isolation)
                .unwrap_or_default(),
            base_branch: saved
                .base_branch
                .or(persisted.base_branch)
                .or_else(|| workspace.and_then(|w| w.default_branch.clone()))
                .or(legacy.base_branch),
            preview_url: saved
                .preview_url
                .or(persisted.preview_url)
                .or(legacy.preview_url),
            symlinks: saved
                .symlinks
                .or_else(|| nonempty_list(persisted.symlinks.take()))
                .or(legacy.symlinks)
                .unwrap_or_default(),
            copy_ignored: saved
                .copy_ignored
                .or_else(|| nonempty_list(persisted.copy_ignored.take()))
                .or(legacy.copy_ignored)
                .unwrap_or_default(),
            copy_files: saved
                .copy_files
                .or_else(|| workspace.and_then(|w| w.worktree_copy_files.clone()))
                .or(legacy.copy_files)
                .unwrap_or_default(),
            setup_commands: saved
                .setup_commands
                .or_else(|| nonempty_list(persisted.setup_commands.take()))
                .or_else(|| workspace.and_then(|w| w.setup_commands.clone()))
                .or(legacy.setup_commands)
                .unwrap_or_default(),
            verify_commands: saved
                .verify_commands
                .or_else(|| nonempty_list(persisted.verify_commands.take()))
                .or_else(|| verify.and_then(|v| v.commands.clone()))
                .or(legacy.verify_commands)
                .unwrap_or_default(),
            verify_timeout_seconds: timeout,
            default_backend: saved
                .default_backend
                .or_else(|| {
                    contract
                        .as_ref()
                        .and_then(|c| c.agents.as_ref()?.default.clone())
                })
                .or(persisted.default_backend)
                .or(legacy.default_backend)
                .unwrap_or_else(|| "codex".into()),
            cross_review: CrossReviewSettings {
                enabled: saved_cross_review
                    .enabled
                    .or(project_cross_review.enabled)
                    .or(legacy_cross_review.enabled),
                reviewer_backend: saved_cross_review
                    .reviewer_backend
                    .or(project_cross_review.reviewer_backend)
                    .or(legacy_cross_review.reviewer_backend),
                spec: saved_cross_review
                    .spec
                    .or(project_cross_review.spec)
                    .or(legacy_cross_review.spec),
            },
            contract,
        })
    }

    pub fn requires_read_only(&self) -> bool {
        self.contract
            .as_ref()
            .and_then(|c| c.sandbox.as_ref()?.mode)
            == Some(SandboxMode::ReadOnly)
    }

    pub async fn load(
        runner: &dyn RemoteCommandRunnerApi,
        project: &Value,
        saved: WorkspaceSettings,
    ) -> CoreResult<Self> {
        let location = Location::from_project(project)?;
        let path = crate::store::nonempty(&project["path"], "path")?;
        let contract = read_config(runner, &location, path, "elo.yaml")
            .await?
            .map(|source| parse_project_contract(&source))
            .transpose()?;
        let legacy = load_workspace_yaml(runner, &location, path)
            .await?
            .unwrap_or_default();
        Self::merge(project, legacy, contract, saved)
    }
}

pub async fn load_workspace_yaml(
    runner: &dyn RemoteCommandRunnerApi,
    location: &Location,
    path: &str,
) -> CoreResult<Option<WorkspaceSettings>> {
    read_config(runner, location, path, ".moshi/workspace.yaml")
        .await?
        .map(|source| parse_workspace_yaml(&source))
        .transpose()
}

pub fn parse_workspace_yaml(source: &str) -> CoreResult<WorkspaceSettings> {
    let mut value = parse_yaml(source)?;
    if let Some(enabled) = value
        .get_mut("crossReview")
        .and_then(|review| review.get_mut("enabled"))
        && let Some(text) = enabled.as_str()
    {
        match text.to_ascii_lowercase().as_str() {
            "true" | "yes" | "on" => *enabled = Value::Bool(true),
            "false" | "no" | "off" => *enabled = Value::Bool(false),
            _ => (),
        }
    }
    serde_json::from_value(value)
        .map_err(|err| CoreError::invalid_argument(format!("Invalid workspace.yaml: {err}")))
}

pub fn parse_project_contract(source: &str) -> CoreResult<EloProjectContract> {
    let contract: EloProjectContract = serde_json::from_value(parse_yaml(source)?)
        .map_err(|err| CoreError::invalid_argument(format!("Invalid elo.yaml: {err}")))?;
    if contract.version != 1 || contract.name.trim().is_empty() {
        return Err(CoreError::invalid_argument(
            "elo.yaml requires version 1 and a project name",
        ));
    }
    Ok(contract)
}

async fn read_config(
    runner: &dyn RemoteCommandRunnerApi,
    location: &Location,
    root: &str,
    filename: &str,
) -> CoreResult<Option<String>> {
    let bytes = if location.is_local() {
        let path = Path::new(root).join(filename);
        match tokio::fs::metadata(&path).await {
            Ok(metadata) if metadata.is_file() => (),
            Ok(_) => {
                return Err(CoreError::invalid_argument(format!(
                    "{filename} must be a regular file"
                )));
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(io_error(error)),
        }
        let mut bytes = Vec::new();
        tokio::fs::File::open(path)
            .await
            .map_err(io_error)?
            .take((MAX_CONFIG_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .await
            .map_err(io_error)?;
        bytes
    } else {
        let args = vec![
            "-c".into(),
            "if [ ! -e \"$1\" ]; then exit 44; fi; test -f \"$1\" && head -c \"$2\" \"$1\"".into(),
            "--".into(),
            format!("./{filename}"),
            (MAX_CONFIG_BYTES + 1).to_string(),
        ];
        let budget = Duration::from_secs(15);
        let output = tokio::time::timeout(
            budget,
            runner.exec_command(request(location, root, "sh", args, budget)),
        )
        .await
        .map_err(|_| {
            CoreError::new(ErrorCode::Timeout, format!("Reading {filename} timed out"))
        })??;
        if output.exit_code == Some(44) && !output.timed_out {
            return Ok(None);
        }
        crate::process::ensure_success(&output, &format!("Read {filename}"))?;
        output.stdout
    };
    if bytes.len() > MAX_CONFIG_BYTES {
        return Err(CoreError::invalid_argument(format!(
            "{filename} exceeds 256 KiB"
        )));
    }
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|_| CoreError::invalid_argument(format!("{filename} must contain UTF-8")))
}

// A bounded parser for the repository contract subset: mappings, scalar lists,
// comments, quoted text, and legacy workspace block strings.
fn parse_yaml(source: &str) -> CoreResult<Value> {
    if source.len() > MAX_CONFIG_BYTES {
        return Err(CoreError::invalid_argument(
            "Workspace configuration exceeds 256 KiB",
        ));
    }
    let source = source.trim_start_matches('\u{feff}');
    if source.trim_start().starts_with('{') {
        return serde_json::from_str(source)
            .map_err(|e| CoreError::invalid_argument(e.to_string()));
    }
    let lines: Vec<_> = source.lines().collect();
    let mut parser = Yaml { lines, index: 0 };
    let value = parser.mapping(0, 0)?;
    if parser.peek().is_some() {
        return Err(parser.error("Unexpected indentation"));
    }
    Ok(value)
}

struct Yaml<'a> {
    lines: Vec<&'a str>,
    index: usize,
}

impl<'a> Yaml<'a> {
    fn error(&self, message: &str) -> CoreError {
        CoreError::invalid_argument(format!(
            "Workspace configuration line {}: {message}",
            self.index + 1
        ))
    }

    fn peek(&mut self) -> Option<(usize, &'a str)> {
        while let Some(raw) = self.lines.get(self.index) {
            let text = without_comment(raw).trim_end();
            let trimmed = text.trim_start_matches(' ');
            if trimmed.is_empty() || matches!(trimmed, "---" | "...") {
                self.index += 1;
                continue;
            }
            return Some((text.len() - trimmed.len(), trimmed));
        }
        None
    }

    fn mapping(&mut self, indent: usize, depth: usize) -> CoreResult<Value> {
        if depth > 12 {
            return Err(self.error("Nesting exceeds 12 levels"));
        }
        let mut result = Map::new();
        while let Some((current, line)) = self.peek() {
            if current != indent {
                break;
            }
            let Some((key, raw)) = split_mapping(line) else {
                return Err(self.error("Expected a mapping field"));
            };
            let key = if key.starts_with(['\'', '"']) {
                scalar(key)?
                    .as_str()
                    .ok_or_else(|| self.error("Invalid field name"))?
                    .to_owned()
            } else {
                if key.is_empty()
                    || !key
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
                {
                    return Err(self.error("Invalid field name"));
                }
                key.to_owned()
            };
            if result.contains_key(&key) {
                return Err(self.error("Duplicate field"));
            }
            self.index += 1;
            let value = match raw.trim() {
                "" => self.child(indent, depth, &key)?,
                "|" | "|-" | "|+" | ">" | ">-" | ">+" => self.block_string(indent, raw.trim()),
                raw => scalar(raw)?,
            };
            result.insert(key, value);
        }
        Ok(Value::Object(result))
    }

    fn child(&mut self, parent: usize, depth: usize, key: &str) -> CoreResult<Value> {
        if let Some((indent, text)) = self.peek() {
            if list_item(text).is_some() && indent >= parent {
                let mut items = Vec::new();
                while let Some((same, text)) = self.peek() {
                    let Some(item) = list_item(text).filter(|_| same == indent) else {
                        break;
                    };
                    items.push(scalar(item)?);
                    self.index += 1;
                }
                return Ok(Value::Array(items));
            }
            if indent > parent {
                return self.mapping(indent, depth + 1);
            }
        }
        if matches!(
            key,
            "symlinks" | "copyIgnored" | "setupCommands" | "verifyCommands" | "copyFiles"
        ) {
            return Ok(Value::Array(Vec::new()));
        }
        Ok(Value::Object(Map::new()))
    }

    fn block_string(&mut self, parent: usize, style: &str) -> Value {
        let mut lines = Vec::new();
        let mut indent = None;
        while let Some(raw) = self.lines.get(self.index) {
            let trimmed = raw.trim_start_matches(' ');
            let current = raw.len() - trimmed.len();
            if !trimmed.is_empty() && current <= parent {
                break;
            }
            let cut = if trimmed.is_empty() {
                current
            } else {
                *indent.get_or_insert(current)
            };
            if current < cut {
                break;
            }
            lines.push(&raw[cut..]);
            self.index += 1;
        }
        if !style.ends_with('+') {
            while lines.last() == Some(&"") {
                lines.pop();
            }
        }
        let separator = if style.starts_with('>') { " " } else { "\n" };
        Value::String(lines.join(separator))
    }
}

fn list_item(text: &str) -> Option<&str> {
    text.strip_prefix("- ").map(str::trim)
}

fn split_mapping(line: &str) -> Option<(&str, &str)> {
    unquoted(line, ':')
        .find(|index| {
            line[*index + 1..].starts_with(char::is_whitespace) || *index + 1 == line.len()
        })
        .map(|index| (line[..index].trim(), &line[index + 1..]))
}

fn without_comment(line: &str) -> &str {
    let end = unquoted(line, '#')
        .find(|&index| index == 0 || line.as_bytes()[index - 1].is_ascii_whitespace());
    &line[..end.unwrap_or(line.len())]
}

fn unquoted(text: &str, sep: char) -> impl Iterator<Item = usize> + '_ {
    let mut quote = None;
    let mut escaped = false;
    let mut chars = text.char_indices().peekable();
    std::iter::from_fn(move || {
        while let Some((i, ch)) = chars.next() {
            if escaped {
                escaped = false;
            } else if quote == Some('"') && ch == '\\' {
                escaped = true;
            } else if quote == Some('\'')
                && ch == '\''
                && chars.peek().is_some_and(|(_, next)| *next == '\'')
            {
                chars.next();
            } else if quote == Some(ch) {
                quote = None;
            } else if quote.is_none() {
                if ch == sep {
                    return Some(i);
                }
                if matches!(ch, '"' | '\'') {
                    quote = Some(ch);
                }
            }
        }
        None
    })
}

fn scalar(raw: &str) -> CoreResult<Value> {
    let raw = raw.trim();
    let invalid = || CoreError::invalid_argument("Unsupported or invalid YAML scalar");
    if raw.starts_with('"') {
        return serde_json::from_str::<String>(raw)
            .map(Value::String)
            .map_err(|_| invalid());
    }
    if let Some(body) = raw.strip_prefix('\'') {
        let inner = body.strip_suffix('\'').ok_or_else(invalid)?;
        if inner.replace("''", "").contains('\'') {
            return Err(invalid());
        }
        return Ok(Value::String(inner.replace("''", "'")));
    }
    if let Some(body) = raw.strip_prefix('[') {
        let body = body.strip_suffix(']').ok_or_else(invalid)?;
        let mut items = Vec::new();
        let mut start = 0;
        for comma in unquoted(body, ',') {
            let item = body[start..comma].trim();
            if item.is_empty() || item.starts_with('[') {
                return Err(invalid());
            }
            items.push(scalar(item)?);
            start = comma + 1;
        }
        if !body[start..].trim().is_empty() {
            if body[start..].trim().starts_with('[') {
                return Err(invalid());
            }
            items.push(scalar(&body[start..])?);
        }
        return Ok(Value::Array(items));
    }
    if matches!(raw, "{}" | "true" | "false" | "null") || raw.parse::<u64>().is_ok() {
        return serde_json::from_str(raw).map_err(|_| invalid());
    }
    if raw.is_empty()
        || raw.starts_with(['!', '&', '*', '{', '}', '|', '>', '@', '%'])
        || split_mapping(raw).is_some()
    {
        return Err(invalid());
    }
    Ok(Value::String(raw.into()))
}
