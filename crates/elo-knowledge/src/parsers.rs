//! Line-oriented readers for the Claude Code and Codex transcript formats.

use std::collections::VecDeque;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use time::{Date, OffsetDateTime, format_description};

use crate::{rawfiles::RawRecord, re};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentKind {
    Claude,
    Codex,
}

impl AgentKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
        }
    }
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ParseContext {
    pub last_ts: i64,
    pub tool_names: VecDeque<(String, String)>,
}

impl ParseContext {
    pub fn restore(saved: Option<&str>, fallback: i64) -> Self {
        // Read entries individually so a malformed historical pair does not discard valid context.
        let value: Value = saved
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default();
        let mut context = Self {
            last_ts: value["lastTs"].as_f64().map_or(fallback, |ts| ts as i64),
            ..Self::default()
        };
        if let Some(pairs) = value["toolNames"].as_array() {
            for pair in &pairs[pairs.len().saturating_sub(256)..] {
                if let Some(name) = pair[1].as_str() {
                    context.remember(pair[0].as_str(), name);
                }
            }
        }
        context
    }

    fn remember(&mut self, id: Option<&str>, name: &str) {
        let Some(id) = id.filter(|id| !id.is_empty()) else {
            return;
        };
        if let Some((_, existing)) = self.tool_names.iter_mut().find(|(key, _)| key == id) {
            *existing = name.to_owned();
            return;
        }
        self.tool_names.push_back((id.to_owned(), name.to_owned()));
        if self.tool_names.len() > 256 {
            self.tool_names.pop_front();
        }
    }

    fn tool(&self, id: Option<&str>) -> Option<String> {
        let id = id?;
        self.tool_names
            .iter()
            .find(|(key, _)| key == id)
            .map(|(_, name)| name.clone())
    }

    fn timestamp(&mut self, value: &Value) -> i64 {
        let parsed = if let Some(number) = value.as_f64() {
            Some(if number < 1e12 {
                number * 1000.0
            } else {
                number
            } as i64)
        } else {
            value.as_str().and_then(parse_date)
        };
        if let Some(parsed) = parsed {
            self.last_ts = parsed;
        }
        self.last_ts
    }
}

pub fn parse_date(text: &str) -> Option<i64> {
    let date = OffsetDateTime::parse(text, &format_description::well_known::Rfc3339)
        .ok()
        .or_else(|| {
            Date::parse(
                text,
                &format_description::parse_borrowed::<2>("[year]-[month]-[day]").ok()?,
            )
            .ok()
            .map(|date| date.midnight().assume_utc())
        })?;
    i64::try_from(date.unix_timestamp_nanos() / 1_000_000).ok()
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct SessionMeta {
    pub agent_session_id: Option<String>,
    pub cwd: Option<String>,
    pub git_branch: Option<String>,
    pub remote_url: Option<String>,
    pub title: Option<String>,
    pub title_is_custom: bool,
    pub parent_session_id: Option<String>,
    pub skip: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WrittenFile {
    pub path: String,
    pub content: Option<String>,
    pub ts: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedRecord {
    pub record: RawRecord,
    pub part: u64,
    pub long: bool,
}

#[derive(Debug, Default, Clone)]
pub struct LineResult {
    pub records: Vec<ParsedRecord>,
    pub meta: Option<SessionMeta>,
    pub writes: Vec<WrittenFile>,
}

impl LineResult {
    fn record(&mut self, parser_record: RawRecord, long: bool) {
        self.records.push(ParsedRecord {
            record: parser_record,
            part: self.records.len() as u64,
            long,
        });
    }
}

pub fn line_is_dropped(agent: AgentKind, line: &str) -> bool {
    match agent {
        AgentKind::Claude => {
            re!(r#"^\{"type":"(?:api-request[\w-]*|file-history-[\w-]*|attachment|queue-operation|last-prompt|atis-latch|mode|permission-mode|frame-link|pr-link|session-owner|cost-state|tools-used|artifact-[\w-]+|isolation-latch)""#).is_match(line)
                || re!(r#"^\{"parentUuid":(?:null|"[^"]*"),"isSidechain":(?:true|false),"attachment":\{"#).is_match(line)
        }
        AgentKind::Codex => re!(r#"^\{"timestamp":"[^"]*",(?:"ordinal":\d+,)?"type":"(?:event_msg|world_state|token_usage_record|compacted|realtime_item)"|^\{"timestamp":"[^"]*",(?:"ordinal":\d+,)?"type":"response_item","payload":\{"type":"(?:reasoning|additional_tools|compaction|configuration_update)""#).is_match(line),
    }
}

pub fn parse_line(
    agent: AgentKind,
    line: &str,
    line_number: u64,
    context: &mut ParseContext,
) -> LineResult {
    if line_is_dropped(agent, line) {
        return LineResult::default();
    }
    let Ok(value) = serde_json::from_str::<Value>(line) else {
        return LineResult::default();
    };
    let mut result = match agent {
        AgentKind::Claude => claude(&value, context),
        AgentKind::Codex => codex(&value, context),
    };
    for item in &mut result.records {
        item.record.source.line = line_number;
    }
    result
}

fn string(value: &Value) -> Option<String> {
    value.as_str().map(str::to_owned)
}

fn make_record(role: &str, ts: i64, text: String) -> RawRecord {
    RawRecord {
        role: role.into(),
        ts,
        text,
        ..RawRecord::default()
    }
}

fn is_harness(cwd: Option<&str>) -> bool {
    cwd.is_some_and(|cwd| re!(r"(?:^|[/\\])moshi-kb-cli-").is_match(cwd))
}

fn blocks(content: &Value) -> impl Iterator<Item = &Value> {
    content.as_array().into_iter().flatten()
}

fn block_text(content: &Value, text_types: &[&str], image_type: &str, tool_refs: bool) -> String {
    if let Some(text) = content.as_str() {
        return text.to_owned();
    }
    blocks(content)
        .filter_map(|block| {
            let kind = block["type"].as_str()?;
            if text_types.contains(&kind) {
                string(&block["text"])
            } else if kind == image_type {
                Some("[图片]".into())
            } else if tool_refs && kind == "tool_reference" {
                block["tool_name"]
                    .as_str()
                    .map(|name| format!("[工具 {name}]"))
            } else {
                None
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn exit_code(text: &str) -> Option<i64> {
    re!(r"(?m)^(?:Exit code:?\s*|Process exited with code |exit status )(-?\d+)")
        .captures(crate::prefix(text, 400))?[1]
        .parse()
        .ok()
}

fn claude(value: &Value, ctx: &mut ParseContext) -> LineResult {
    let mut result = LineResult::default();
    let mut meta = SessionMeta {
        cwd: string(&value["cwd"]),
        ..SessionMeta::default()
    };
    let kind = value["type"].as_str().unwrap_or("");
    if is_harness(meta.cwd.as_deref()) {
        meta.skip = true;
        result.meta = Some(meta);
        return result;
    }
    if matches!(kind, "ai-title" | "custom-title") {
        meta.title_is_custom = kind == "custom-title";
        meta.title = value[if meta.title_is_custom {
            "customTitle"
        } else {
            "aiTitle"
        }]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
        if meta.title.is_some() {
            result.meta = Some(meta);
        }
        return result;
    }
    if !matches!(kind, "user" | "assistant") {
        return result;
    }
    meta.agent_session_id = string(&value["sessionId"]);
    meta.git_branch = string(&value["gitBranch"]).filter(|s| !s.is_empty());
    result.meta = Some(meta);
    let ts = ctx.timestamp(&value["timestamp"]);
    if [
        "isMeta",
        "isCompactSummary",
        "isVisibleInTranscriptOnly",
        "isApiErrorMessage",
    ]
    .iter()
    .any(|key| value[key].as_bool() == Some(true))
    {
        return result;
    }
    let content = &value["message"]["content"];
    if kind == "user" {
        let text = block_text(content, &["text"], "image", false);
        let text = text.trim();
        if !text.is_empty() && !text.starts_with("<local-command-caveat>") {
            let system = re!(r"^<(?:task-notification|command-name|command-message|local-command-stdout|local-command-stderr|system-reminder|bash-input|bash-stdout|bash-stderr|user-memory-input)\b").is_match(text);
            result.record(
                make_record(if system { "system" } else { "user" }, ts, text.into()),
                system,
            );
        }
        for block in blocks(content).filter(|block| block["type"] == "tool_result") {
            let text = block_text(&block["content"], &["text"], "image", true);
            let mut record = make_record("tool_result", ts, text);
            record.call_id = string(&block["tool_use_id"]);
            record.tool = ctx.tool(record.call_id.as_deref());
            if block["is_error"] == true {
                record.is_error = Some(true);
                record.exit_code = exit_code(&record.text);
            } else if record.tool.as_deref() == Some("Bash")
                && value["toolUseResult"]["interrupted"] == false
            {
                record.exit_code = Some(0);
            }
            result.record(record, true);
        }
    } else if let Some(text) = content.as_str() {
        if !text.trim().is_empty() {
            result.record(make_record("assistant", ts, text.into()), false);
        }
    } else {
        for block in blocks(content) {
            match block["type"].as_str() {
                Some("text") => {
                    if let Some(text) = string(&block["text"]).filter(|s| !s.trim().is_empty()) {
                        result.record(make_record("assistant", ts, text), false);
                    }
                }
                Some("tool_use") => claude_tool(block, ts, ctx, &mut result),
                _ => {}
            }
        }
    }
    result
}

fn claude_tool(block: &Value, ts: i64, ctx: &mut ParseContext, result: &mut LineResult) {
    let name = block["name"].as_str().unwrap_or("tool");
    let input = &block["input"];
    let mut record = make_record("tool_call", ts, String::new());
    record.call_id = string(&block["id"]);
    record.tool = Some(name.into());
    ctx.remember(record.call_id.as_deref(), name);
    record.path = string(&input["file_path"])
        .or_else(|| string(&input["notebook_path"]))
        .or_else(|| string(&input["path"]));
    record.command = string(&input["command"]);
    record.text = match name {
        "Write" => string(&input["content"]).unwrap_or_default(),
        "Edit" => format!(
            "{}\n→\n{}",
            input["old_string"].as_str().unwrap_or(""),
            input["new_string"].as_str().unwrap_or("")
        ),
        "MultiEdit" | "NotebookEdit" => input.to_string(),
        _ if record.command.is_some() => string(&input["description"]).unwrap_or_default(),
        "Agent" | "Task" => ["description", "prompt"]
            .iter()
            .filter_map(|key| input[key].as_str())
            .collect::<Vec<_>>()
            .join("\n"),
        _ if input.as_object().is_some_and(|object| !object.is_empty()) => input.to_string(),
        _ => String::new(),
    };
    if let Some(path) = record
        .path
        .as_ref()
        .filter(|_| matches!(name, "Write" | "Edit" | "MultiEdit" | "NotebookEdit"))
    {
        result.writes.push(WrittenFile {
            path: path.clone(),
            content: (name == "Write").then(|| record.text.clone()),
            ts,
        });
    }
    result.record(record, true);
}

fn codex(value: &Value, ctx: &mut ParseContext) -> LineResult {
    let mut result = LineResult::default();
    let payload = &value["payload"];
    match value["type"].as_str() {
        Some("session_meta") => {
            ctx.timestamp(if value["timestamp"].is_null() {
                &payload["timestamp"]
            } else {
                &value["timestamp"]
            });
            let source = &payload["source"]["subagent"];
            let cwd = string(&payload["cwd"]);
            let skip = is_harness(cwd.as_deref())
                || source == "guardian"
                || source["other"] == "guardian"
                || source.get("guardian").is_some();
            result.meta = Some(SessionMeta {
                agent_session_id: string(&payload["id"]),
                cwd,
                skip,
                git_branch: string(&payload["git"]["branch"]).filter(|s| !s.is_empty()),
                remote_url: string(&payload["git"]["repository_url"]).filter(|s| !s.is_empty()),
                parent_session_id: (!source.is_null())
                    .then(|| {
                        string(&payload["parent_thread_id"])
                            .or_else(|| string(&source["thread_spawn"]["parent_thread_id"]))
                    })
                    .flatten(),
                ..SessionMeta::default()
            });
        }
        Some("turn_context") => {
            if let Some(cwd) = string(&payload["cwd"]) {
                result.meta = Some(SessionMeta {
                    skip: is_harness(Some(&cwd)),
                    cwd: Some(cwd),
                    ..SessionMeta::default()
                });
            }
        }
        Some("response_item") => {
            let ts = ctx.timestamp(&value["timestamp"]);
            match payload["type"].as_str().unwrap_or("") {
                "message" => {
                    let text = block_text(
                        &payload["content"],
                        &["input_text", "output_text", "text"],
                        "input_image",
                        false,
                    );
                    let text = text.trim();
                    let role = payload["role"].as_str().unwrap_or("");
                    if !text.is_empty() && (role == "assistant" || (role == "user" && !re!(r"^(?:<environment_context>|<user_instructions>|<permissions instructions>|<collaboration_mode>|<apps_instructions>|<skills_instructions>|<plugins_instructions>|<INSTRUCTIONS>|# AGENTS\.md instructions|<heartbeat\b)").is_match(text))) {
                        let system = role == "user" && re!(r"^<[a-z_][\w-]*[\s>]").is_match(text);
                        result.record(make_record(if system { "system" } else { role }, ts, text.into()), system);
                    }
                }
                kind @ ("function_call" | "custom_tool_call" | "local_shell_call") => {
                    codex_tool(payload, kind, ts, ctx, &mut result)
                }
                "function_call_output" | "custom_tool_call_output" | "local_shell_call_output" => {
                    let output = &payload["output"];
                    let mut text = match output {
                        Value::Object(_) => string(&output["content"])
                            .or_else(|| string(&output["output"]))
                            .unwrap_or_else(|| output.to_string()),
                        _ => block_text(
                            output,
                            &["input_text", "output_text", "text"],
                            "input_image",
                            false,
                        ),
                    };
                    let mut code = output["metadata"]["exit_code"].as_i64();
                    if text.starts_with('{')
                        && let Ok(wrapped) = serde_json::from_str::<Value>(&text)
                        && let Some(body) = string(&wrapped["output"])
                    {
                        text = body;
                        code = wrapped["metadata"]["exit_code"].as_i64().or(code);
                    }
                    let mut record = make_record("tool_result", ts, text);
                    record.call_id = string(&payload["call_id"]);
                    record.tool = ctx.tool(record.call_id.as_deref());
                    record.exit_code = code.or_else(|| exit_code(&record.text));
                    record.is_error = record
                        .exit_code
                        .map(|code| code != 0)
                        .unwrap_or_else(|| record.text.starts_with("Script failed"))
                        .then_some(true);
                    result.record(record, true);
                }
                _ => {}
            }
        }
        _ => {}
    }
    result
}

fn codex_tool(
    payload: &Value,
    kind: &str,
    ts: i64,
    ctx: &mut ParseContext,
    result: &mut LineResult,
) {
    let name = payload["name"]
        .as_str()
        .unwrap_or(if kind == "local_shell_call" {
            "local_shell"
        } else {
            "tool"
        });
    let mut record = make_record("tool_call", ts, String::new());
    record.call_id = string(&payload["call_id"]).or_else(|| string(&payload["id"]));
    record.tool = Some(name.into());
    ctx.remember(record.call_id.as_deref(), name);
    match kind {
        "local_shell_call" => record.command = shell_command(&payload["action"]["command"]),
        "function_call" => {
            let raw = payload["arguments"].as_str().unwrap_or("");
            let args: Value = serde_json::from_str(raw).unwrap_or_default();
            if matches!(
                name,
                "shell"
                    | "container.exec"
                    | "exec_command"
                    | "local_shell"
                    | "shell_command"
                    | "unified_exec"
            ) || args.get("cmd").is_some()
                || args["command"].is_array()
            {
                record.command = shell_command(&args["command"]).or_else(|| string(&args["cmd"]));
            }
            if record.command.is_none() {
                record.text = raw.into();
            }
            record.path = string(&args["path"]).or_else(|| string(&args["file_path"]));
            if let Some(patch) = args["input"]
                .as_str()
                .or_else(|| args["patch"].as_str())
                .filter(|_| name == "apply_patch")
            {
                record.path = collect_patch(patch, ts, &mut result.writes).or(record.path);
            }
        }
        _ => {
            let input = payload["input"].as_str().unwrap_or("");
            record.text = input.into();
            if input.contains("*** Begin Patch") {
                let unquoted;
                let patch = if input.contains("*** Begin Patch\n") {
                    input
                } else {
                    unquoted = input
                        .replace(r"\n", "\n")
                        .replace(r#"\""#, "\"")
                        .replace(r"\\", "\\");
                    &unquoted
                };
                record.path = collect_patch(patch, ts, &mut result.writes);
            }
            let commands = re!(r#"exec_command\(\s*\{\s*"?cmd"?\s*:\s*("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)"#)
                .captures_iter(input).take(20).map(|m| {
                    let literal = &m[1];
                    serde_json::from_str::<String>(literal).unwrap_or_else(|_| literal[1..literal.len()-1].into())
                }).collect::<Vec<_>>();
            if !commands.is_empty() {
                record.command = Some(commands.join("\n"));
            }
        }
    }
    result.record(record, true);
}

fn shell_command(value: &Value) -> Option<String> {
    if let Some(command) = string(value) {
        return Some(command);
    }
    let parts = value
        .as_array()?
        .iter()
        .map(Value::as_str)
        .collect::<Option<Vec<_>>>()?;
    let wrapped = parts.len() >= 3
        && re!(r"(?:^|/)(?:ba|z|da)?sh$").is_match(parts[0])
        && re!(r"^-\w*c$").is_match(parts[1]);
    Some(parts[if wrapped { 2 } else { 0 }..].join(" "))
}

fn collect_patch(patch: &str, ts: i64, writes: &mut Vec<WrittenFile>) -> Option<String> {
    let mut lines = patch.lines().peekable();
    let mut first = None;
    while let Some(line) = lines.next() {
        let Some(header) = re!(r"^\*\*\* (Add|Update|Delete) File: (.+)$").captures(line) else {
            continue;
        };
        let path = header[2]
            .trim()
            .trim_end_matches(['"', '\'', ',', ';', ')'])
            .to_owned();
        first.get_or_insert_with(|| path.clone());
        if &header[1] == "Delete" {
            continue;
        }
        let content = (&header[1] == "Add").then(|| {
            let mut body = String::new();
            while lines.peek().is_some_and(|line| !line.starts_with("*** ")) {
                if let Some(line) = lines.next().and_then(|line| line.strip_prefix('+')) {
                    body.push_str(line);
                    body.push('\n');
                }
            }
            body
        });
        writes.push(WrittenFile { path, content, ts });
    }
    first
}

pub fn clip_middle(text: &str, limit: usize, keep: usize, original: usize) -> String {
    if text.len() <= limit {
        return text.into();
    }
    let mut head = text.floor_char_boundary(keep.min(text.len()));
    let mut tail = text.ceil_char_boundary(text.len().saturating_sub(keep));
    if let Some(open) = text[..head].rfind("[已")
        && head - open < 40
        && !text[open..head].contains(']')
        && text[head..].contains(']')
    {
        head = open;
    }
    if let Some(open) = text[..tail].rfind("[已")
        && tail - open < 40
        && !text[open..tail].contains(']')
        && let Some(close) = text[tail..].find(']').filter(|&i| i < 40)
    {
        tail += close + 1;
    }
    let omitted = original
        .max(text.len())
        .saturating_sub(head + text.len() - tail);
    format!(
        "{}\n…[省略 {omitted} 字节]…\n{}",
        &text[..head],
        &text[tail..]
    )
}
