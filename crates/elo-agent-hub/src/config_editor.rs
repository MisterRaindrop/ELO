//! Span-based MCP edits preserve unrelated settings and formatting.

use std::{
    fs,
    ops::Range,
    path::{Path, PathBuf},
    sync::LazyLock,
};

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{
    files::{self, TEXT_LIMIT},
    shim,
    toml::TomlDocument,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentClient {
    Claude,
    Codex,
    Agy,
    Gemini,
    Cursor,
    #[serde(rename = "opencode")]
    OpenCode,
}

impl AgentClient {
    pub const ALL: [Self; 6] = [
        Self::Claude,
        Self::Codex,
        Self::Agy,
        Self::Gemini,
        Self::Cursor,
        Self::OpenCode,
    ];
    // Keep the desktop IPC surface aligned with AGENT_HUB_CLIENTS. The standalone
    // config editor also supports other formats through ALL.
    pub const DESKTOP: [Self; 3] = [Self::Claude, Self::Codex, Self::Agy];
    pub const INSTRUCTIONS: [Self; 3] = Self::DESKTOP;

    pub fn id(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Agy => "agy",
            Self::Gemini => "gemini",
            Self::Cursor => "cursor",
            Self::OpenCode => "opencode",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Claude => "Claude Code",
            Self::Codex => "Codex",
            Self::Agy => "Antigravity",
            Self::Gemini => "Gemini CLI",
            Self::Cursor => "Cursor",
            Self::OpenCode => "OpenCode",
        }
    }

    pub fn from_id(id: &str) -> CoreResult<Self> {
        Self::ALL
            .into_iter()
            .find(|client| client.id() == id)
            .ok_or_else(|| CoreError::invalid_argument("Unknown Agent Hub client"))
    }

    pub fn relative_config(self) -> &'static str {
        match self {
            Self::Claude => ".claude.json",
            Self::Codex => ".codex/config.toml",
            Self::Agy => ".gemini/config/mcp_config.json",
            Self::Gemini => ".gemini/settings.json",
            Self::Cursor => ".cursor/mcp.json",
            Self::OpenCode => ".config/opencode/opencode.json",
        }
    }

    pub fn local_config(self, home: &Path) -> PathBuf {
        if self == Self::OpenCode {
            let base = home.join(".config/opencode");
            let config = base.join("opencode.jsonc");
            if files::metadata(&config).is_ok_and(|m| m.is_some()) {
                return config;
            }
        }
        home.join(self.relative_config())
    }

    pub fn instruction_file(self) -> CoreResult<&'static str> {
        match self {
            Self::Claude => Ok("CLAUDE.md"),
            Self::Codex => Ok("AGENTS.md"),
            Self::Agy => Ok("GEMINI.md"),
            _ => Err(CoreError::invalid_argument(
                "Global instructions are supported for Claude, Codex and Antigravity",
            )),
        }
    }

    fn json_key(self) -> &'static str {
        if self == Self::OpenCode {
            "mcp"
        } else {
            "mcpServers"
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManagedMcpEntry {
    pub command: String,
    pub profile: String,
}

impl ManagedMcpEntry {
    pub fn new(command: impl Into<String>, profile: impl Into<String>) -> CoreResult<Self> {
        let entry = Self {
            command: command.into(),
            profile: profile.into(),
        };
        entry.validate()?;
        Ok(entry)
    }

    fn validate(&self) -> CoreResult<()> {
        if !shim::is_absolute_command(&self.command) {
            return Err(files::malformed("absolute MCP command path"));
        }
        shim::validate_profile(&self.profile)
    }

    pub fn args(&self) -> [&str; 2] {
        ["--profile", &self.profile]
    }

    fn json(&self, client: AgentClient) -> Value {
        match client {
            AgentClient::OpenCode => {
                json!({"type":"local","command":[&self.command,"--profile",&self.profile],"enabled":true})
            }
            AgentClient::Claude => {
                json!({"type":"stdio","command":self.command,"args":self.args()})
            }
            _ => json!({"command":self.command,"args":self.args()}),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum McpConfigState {
    Installed,
    Outdated,
    OtherProfile,
    Conflict,
    NotInstalled,
    CliMissing,
    ParseError,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpConfigInspection {
    pub state: McpConfigState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detected_profile: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub existing_summary: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl McpConfigInspection {
    pub(crate) fn new(state: McpConfigState) -> Self {
        Self {
            state,
            detected_profile: None,
            existing_summary: None,
            detail: None,
        }
    }

    pub(crate) fn error(error: CoreError) -> Self {
        Self {
            detail: Some(error.message),
            ..Self::new(McpConfigState::ParseError)
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum McpEdit {
    Upsert { force: bool },
    Remove,
}

pub fn inspect_config(
    client: AgentClient,
    raw: Option<&str>,
    expected: &ManagedMcpEntry,
    hosted_url: Option<&str>,
) -> McpConfigInspection {
    if raw.is_none() {
        return McpConfigInspection::new(McpConfigState::NotInstalled);
    }
    read_config(client, raw)
        .and_then(|view| view.inspect(client, expected, hosted_url))
        .unwrap_or_else(McpConfigInspection::error)
}

pub fn edit_config(
    client: AgentClient,
    raw: Option<&str>,
    expected: &ManagedMcpEntry,
    hosted_url: Option<&str>,
    edit: McpEdit,
) -> CoreResult<Option<String>> {
    expected.validate()?;
    let view = read_config(client, raw)?;
    let inspection = view.inspect(client, expected, hosted_url)?;
    let install = matches!(edit, McpEdit::Upsert { .. });
    match inspection.state {
        McpConfigState::OtherProfile | McpConfigState::Conflict
            if edit != (McpEdit::Upsert { force: true }) =>
        {
            let reason = if inspection.state == McpConfigState::OtherProfile {
                "other_profile"
            } else {
                "conflict"
            };
            return Err(CoreError::new(ErrorCode::Conflict, reason));
        }
        McpConfigState::Installed if install => return Ok(None),
        McpConfigState::NotInstalled if !install => return Ok(None),
        _ => {}
    }
    let text = match view {
        Config::Toml(document) => document.edit(raw.unwrap_or(""), expected, install),
        Config::Json(document) => document.edit(raw.unwrap_or(""), client, expected, install),
    }?;
    let wanted = if install {
        McpConfigState::Installed
    } else {
        McpConfigState::NotInstalled
    };
    if inspect_config(client, Some(&text), expected, hosted_url).state != wanted {
        return Err(files::malformed("generated MCP configuration"));
    }
    Ok(Some(text))
}

pub fn inspect_file(
    client: AgentClient,
    path: &Path,
    expected: &ManagedMcpEntry,
    hosted_url: Option<&str>,
) -> McpConfigInspection {
    let read = || {
        let physical = files::physical_path(path)?;
        let file = files::snapshot(&physical, TEXT_LIMIT)?;
        Ok(inspect_config(
            client,
            files::optional_text(&file)?,
            expected,
            hosted_url,
        ))
    };
    read().unwrap_or_else(McpConfigInspection::error)
}

pub fn edit_file(
    client: AgentClient,
    path: &Path,
    expected: &ManagedMcpEntry,
    hosted_url: Option<&str>,
    edit: McpEdit,
) -> CoreResult<bool> {
    let target = files::physical_path(path)?;
    files::sync_lock(&target, || {
        for _ in 0..3 {
            if files::physical_path(path)? != target {
                return Err(files::changed("MCP config path"));
            }
            let before = files::snapshot(&target, TEXT_LIMIT)?;
            let Some(next) = edit_config(
                client,
                files::optional_text(&before)?,
                expected,
                hosted_url,
                edit,
            )?
            else {
                return Ok(false);
            };
            fs::create_dir_all(
                target
                    .parent()
                    .ok_or_else(|| files::malformed("MCP config path"))?,
            )
            .map_err(files::io_error)?;
            if files::physical_path(path)? != target {
                return Err(files::changed("MCP config path"));
            }
            match files::replace(
                &target,
                before.as_ref(),
                next.as_bytes(),
                0o600,
                true,
                true,
                TEXT_LIMIT,
            ) {
                Err(error) if error.retryable => continue,
                result => return result.map(|()| true),
            }
        }
        Err(files::changed("MCP config"))
    })
}

fn inspect_entry(
    client: AgentClient,
    value: Option<&Value>,
    expected: &ManagedMcpEntry,
    hosted_url: Option<&str>,
) -> McpConfigInspection {
    use McpConfigState::*;
    let Some(value) = value else {
        return McpConfigInspection::new(NotInstalled);
    };
    let (command, args) = if client == AgentClient::OpenCode {
        let command = value["command"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        (
            command.first().and_then(Value::as_str),
            command.get(1..).filter(|_| value["type"] == "local"),
        )
    } else {
        let stdio = value.get("type").is_none_or(|kind| kind == "stdio");
        (
            value["command"].as_str().filter(|_| stdio),
            value["args"].as_array().map(Vec::as_slice),
        )
    };
    if value.get("url").is_none()
        && let Some(command) = command.filter(|command| shim::is_absolute_command(command))
        && (command == expected.command
            || matches!(
                command.rsplit(['/', '\\']).next(),
                Some("moshi-mcp-stdio" | "moshi-mcp-stdio.cmd" | "moshi-mcp-stdio.exe")
            ))
        && let Some([flag, profile]) = args
        && flag == "--profile"
        && let Some(profile) = profile
            .as_str()
            .filter(|profile| shim::validate_profile(profile).is_ok())
    {
        if profile != expected.profile {
            return McpConfigInspection {
                detected_profile: Some(profile.to_owned()),
                ..McpConfigInspection::new(OtherProfile)
            };
        }
        let enabled =
            client != AgentClient::OpenCode || value.get("enabled").is_none_or(|v| v == true);
        return McpConfigInspection::new(if command == expected.command && enabled {
            Installed
        } else {
            Outdated
        });
    }
    if value["url"]
        .as_str()
        .is_some_and(|url| Some(url) == hosted_url && hosted_loopback(url))
        && value.get("command").is_none()
        && value.get("type").is_none_or(|kind| kind == "http")
        && value[if client == AgentClient::Codex {
            "http_headers"
        } else {
            "headers"
        }]["Authorization"]
            .as_str()
            .and_then(|auth| auth.strip_prefix("Bearer "))
            .is_some_and(|token| !token.is_empty() && !token.chars().any(char::is_whitespace))
    {
        return McpConfigInspection::new(Outdated);
    }
    McpConfigInspection {
        existing_summary: Some("Existing custom moshi MCP entry"),
        ..McpConfigInspection::new(Conflict)
    }
}

fn hosted_loopback(url: &str) -> bool {
    url.strip_prefix("http://127.0.0.1:")
        .and_then(|url| url.strip_suffix("/mcp"))
        .and_then(|port| port.parse::<u16>().ok())
        .is_some_and(|port| port != 0)
}

enum Config {
    Json(JsonDocument),
    Toml(TomlDocument),
}

impl Config {
    fn inspect(
        &self,
        client: AgentClient,
        expected: &ManagedMcpEntry,
        hosted_url: Option<&str>,
    ) -> CoreResult<McpConfigInspection> {
        let entry = match self {
            Self::Json(doc) => doc.entry.as_ref(),
            Self::Toml(doc) => doc.entry.as_ref(),
        };
        Ok(inspect_entry(client, entry, expected, hosted_url))
    }
}

fn read_config(client: AgentClient, text: Option<&str>) -> CoreResult<Config> {
    if client == AgentClient::Codex {
        TomlDocument::parse(text.unwrap_or("")).map(Config::Toml)
    } else {
        JsonDocument::parse(text, client).map(Config::Json)
    }
}

#[derive(Debug)]
struct Property {
    key: String,
    start: usize,
    value: Range<usize>,
    comma: Option<usize>,
}

struct Object {
    open: usize,
    close: usize,
    properties: Vec<Property>,
}

fn json_error() -> CoreError {
    files::malformed("JSON MCP configuration")
}

static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#""(?:\\(?s:.)|[^"\\])*"|[{}\[\]:,]|[^ \t\r\n{}\[\]:,]+"#).unwrap()
});

// The original and validated JSON have identical byte offsets, including JSONC trivia.
impl Object {
    fn parse(raw: &str, open: usize) -> CoreResult<Self> {
        if raw.as_bytes().get(open) != Some(&b'{') {
            return Err(json_error());
        }
        let mut tokens = TOKEN.find_iter(&raw[open + 1..]);
        let mut next = || tokens.next().ok_or_else(json_error);
        let mut properties = Vec::new();
        loop {
            let key = next()?;
            if key.as_str() == "}" {
                return Ok(Self {
                    open,
                    close: open + 1 + key.start(),
                    properties,
                });
            }
            let name = serde_json::from_str(key.as_str()).map_err(|_| json_error())?;
            next()?; // colon
            let first = next()?;
            let mut last = first;
            let mut depth = i32::from(matches!(first.as_str(), "{" | "["));
            while depth > 0 {
                last = next()?;
                match last.as_str() {
                    "{" | "[" => depth += 1,
                    "}" | "]" => depth -= 1,
                    _ => {}
                }
            }
            let delimiter = next()?;
            let start = open + 1 + key.start();
            let value = open + 1 + first.start()..open + 1 + last.end();
            let comma = (delimiter.as_str() == ",").then_some(open + 1 + delimiter.start());
            properties.push(Property {
                key: name,
                start,
                value,
                comma,
            });
            if comma.is_none() {
                return Ok(Self {
                    open,
                    close: open + 1 + delimiter.start(),
                    properties,
                });
            }
        }
    }

    fn unique(&self, key: &str) -> CoreResult<Option<&Property>> {
        let mut entries = self
            .properties
            .iter()
            .filter(|property| property.key == key);
        let entry = entries.next();
        if entries.next().is_some() {
            return Err(json_error());
        }
        Ok(entry)
    }
}

struct JsonDocument {
    root: Option<Object>,
    servers: Option<Object>,
    entry: Option<Value>,
}

impl JsonDocument {
    fn parse(raw: Option<&str>, client: AgentClient) -> CoreResult<Self> {
        // Match JavaScript trim() for blank CLI placeholders, including a BOM.
        let Some(raw) = raw.filter(|text| {
            !text
                .chars()
                .all(|c| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
        }) else {
            return Ok(Self {
                root: None,
                servers: None,
                entry: None,
            });
        };
        let bom = usize::from(raw.starts_with('\u{feff}')) * '\u{feff}'.len_utf8();
        let (normalized, spans) = if client == AgentClient::OpenCode {
            jsonc(&raw[bom..])?
        } else {
            let text = raw[bom..].to_owned();
            (text.clone(), text)
        };
        let value: Value = serde_json::from_str(&normalized).map_err(|_| json_error())?;
        if !value.is_object() {
            return Err(json_error());
        }
        let aligned = if bom == 0 {
            spans
        } else {
            format!("   {spans}")
        };
        let open = aligned.find('{').ok_or_else(json_error)?;
        let root = Object::parse(&aligned, open)?;
        let servers = root
            .unique(client.json_key())?
            .map(|property| Object::parse(&aligned, property.value.start))
            .transpose()?;
        if let Some(moshi) = servers
            .as_ref()
            .map(|object| object.unique("moshi"))
            .transpose()?
            .flatten()
            && aligned.as_bytes().get(moshi.value.start) == Some(&b'{')
        {
            let entry = Object::parse(&aligned, moshi.value.start)?;
            for key in ["type", "command", "args", "url", "enabled"] {
                entry.unique(key)?;
            }
            if let Some(headers) = entry.unique("headers")?
                && aligned.as_bytes().get(headers.value.start) == Some(&b'{')
            {
                Object::parse(&aligned, headers.value.start)?.unique("Authorization")?;
            }
        }
        let entry = value
            .get(client.json_key())
            .and_then(|servers| servers.get("moshi"))
            .cloned();
        Ok(Self {
            root: Some(root),
            servers,
            entry,
        })
    }

    fn edit(
        self,
        raw: &str,
        client: AgentClient,
        expected: &ManagedMcpEntry,
        install: bool,
    ) -> CoreResult<String> {
        let key = client.json_key();
        let entry = expected.json(client);
        let Some(root) = &self.root else {
            let value = json!({key: {"moshi": entry}});
            return Ok(format!(
                "{}\n",
                serde_json::to_string_pretty(&value).map_err(|_| json_error())?
            ));
        };
        let indent = root
            .properties
            .first()
            .map(|p| line_indent(raw, p.start))
            .filter(|indent| !indent.is_empty())
            .unwrap_or("  ");
        if let Some(servers) = &self.servers {
            if let Some(property) = servers.unique("moshi")? {
                if install {
                    let multiline = raw[property.value.clone()].contains('\n');
                    let value = format_json(
                        &entry,
                        multiline,
                        indent,
                        line_indent(raw, property.start),
                        newline(raw),
                    )?;
                    return Ok(splice(raw, property.value.clone(), &value));
                }
                if client != AgentClient::OpenCode {
                    let index = servers
                        .properties
                        .iter()
                        .position(|p| p.start == property.start)
                        .ok_or_else(json_error)?;
                    let previous = index.checked_sub(1).and_then(|i| servers.properties.get(i));
                    let next = servers.properties.get(index + 1);
                    let start = if next.is_none() {
                        previous.map_or(property.start, |p| p.value.end)
                    } else {
                        property.start
                    };
                    return Ok(splice(
                        raw,
                        start..next.map_or(property.value.end, |p| p.start),
                        "",
                    ));
                }
                let mut text = splice(raw, property.start..property.value.end, "");
                if let Some(comma) = property.comma {
                    let shifted = comma - (property.value.end - property.start);
                    text.remove(shifted);
                } else if let Some(comma) = servers.properties.iter().rev().find_map(|p| p.comma) {
                    text.remove(comma);
                }
                return Ok(text);
            }
            return insert_property(raw, servers, "moshi", &entry, indent);
        }
        insert_property(raw, root, key, &json!({"moshi":entry}), indent)
    }
}

fn insert_property(
    raw: &str,
    object: &Object,
    key: &str,
    value: &Value,
    indent: &str,
) -> CoreResult<String> {
    let last = object.properties.last();
    let end = last
        .map(|p| p.comma.map_or(p.value.end, |comma| comma + 1))
        .unwrap_or(object.open + 1);
    let multiline = raw[object.open..object.close].contains('\n');
    let padding = last.map(|p| line_indent(raw, p.start)).unwrap_or("");
    let padding = if last.is_none() {
        format!("{}{indent}", line_indent(raw, object.close))
    } else {
        padding.to_owned()
    };
    let eol = newline(raw);
    let comma = if last.is_some_and(|p| p.comma.is_none()) {
        ","
    } else {
        ""
    };
    let lead = if multiline {
        format!("{comma}{eol}{padding}")
    } else {
        comma.to_owned()
    };
    let body = format_json(value, multiline, indent, &padding, eol)?;
    let tail = if last.and_then(|p| p.comma).is_some() {
        ","
    } else {
        ""
    };
    Ok(splice(
        raw,
        end..end,
        &format!(
            "{lead}\"{key}\":{}{body}{tail}",
            if multiline { " " } else { "" }
        ),
    ))
}

fn format_json(
    value: &Value,
    multiline: bool,
    indent: &str,
    padding: &str,
    eol: &str,
) -> CoreResult<String> {
    if !multiline {
        return serde_json::to_string(value).map_err(|_| json_error());
    }
    let mut bytes = Vec::new();
    value
        .serialize(&mut serde_json::Serializer::with_formatter(
            &mut bytes,
            serde_json::ser::PrettyFormatter::with_indent(indent.as_bytes()),
        ))
        .map_err(|_| json_error())?;
    Ok(String::from_utf8(bytes)
        .map_err(|_| json_error())?
        .replace('\n', &format!("{eol}{padding}")))
}

fn jsonc(raw: &str) -> CoreResult<(String, String)> {
    let mut bytes = raw.as_bytes().to_vec();
    let mut offset = 0;
    let mut previous = None;
    let mut trailing_commas = Vec::new();
    while offset < bytes.len() {
        match bytes[offset] {
            b'"' => {
                offset += 1;
                while offset < bytes.len() && bytes[offset] != b'"' {
                    offset += if bytes[offset] == b'\\' { 2 } else { 1 };
                }
                if offset >= bytes.len() {
                    return Err(json_error());
                }
                previous = Some(offset);
            }
            b'/' if raw.as_bytes().get(offset + 1) == Some(&b'/') => {
                while offset < bytes.len() && !matches!(bytes[offset], b'\n' | b'\r') {
                    bytes[offset] = b' ';
                    offset += 1;
                }
                continue;
            }
            b'/' if raw.as_bytes().get(offset + 1) == Some(&b'*') => {
                let end = raw[offset + 2..].find("*/").ok_or_else(json_error)? + offset + 4;
                for byte in &mut bytes[offset..end] {
                    if !matches!(*byte, b'\n' | b'\r') {
                        *byte = b' ';
                    }
                }
                offset = end;
                continue;
            }
            b']' | b'}' => {
                if let Some(comma) = previous.filter(|&i| bytes[i] == b',') {
                    trailing_commas.push(comma);
                }
                previous = Some(offset);
            }
            b' ' | b'\n' | b'\r' | b'\t' => {}
            _ => previous = Some(offset),
        }
        offset += 1;
    }
    let spans = String::from_utf8(bytes.clone()).map_err(|_| json_error())?;
    for comma in trailing_commas {
        bytes[comma] = b' ';
    }
    Ok((String::from_utf8(bytes).map_err(|_| json_error())?, spans))
}

pub(crate) fn newline(raw: &str) -> &'static str {
    if raw
        .find('\n')
        .is_some_and(|i| i > 0 && raw.as_bytes()[i - 1] == b'\r')
    {
        "\r\n"
    } else {
        "\n"
    }
}

fn line_indent(raw: &str, offset: usize) -> &str {
    let start = raw[..offset].rfind('\n').map_or(0, |i| i + 1);
    let line = &raw[start..offset];
    &line[..line.len() - line.trim_start_matches([' ', '\t']).len()]
}

pub(crate) fn splice(raw: &str, range: Range<usize>, replacement: &str) -> String {
    format!("{}{replacement}{}", &raw[..range.start], &raw[range.end..])
}
