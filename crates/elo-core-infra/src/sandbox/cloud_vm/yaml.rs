//! Parse the mapping, scalar, and scalar-list subset used by elo.yaml environments.

use std::sync::LazyLock;

use elo_protocol::error::{CoreError, CoreResult};
use regex::Regex;
use serde_json::{Map, Value};

pub(super) struct EnvironmentFields {
    pub environments: Option<Value>,
    pub hibernation: Option<Value>,
}

pub(super) fn environment_fields(source: &str) -> CoreResult<EnvironmentFields> {
    if source.len() > 256 * 1024 {
        return Err(CoreError::invalid_argument("elo.yaml exceeds 256 KiB"));
    }
    let lines: Vec<_> = source
        .trim_start_matches('\u{feff}')
        .lines()
        .enumerate()
        .filter_map(|(index, raw)| {
            let raw = strip_comment(raw).trim_end();
            let content = raw.trim_start_matches(' ');
            (!content.is_empty()).then_some(Line {
                index: index + 1,
                indent: raw.len() - content.len(),
                content,
            })
        })
        .collect();
    let mut fields = EnvironmentFields {
        environments: None,
        hibernation: None,
    };
    let mut version = None;
    let mut name = None;
    let mut cursor = 0;
    while let Some(&line) = lines.get(cursor) {
        if line.indent != 0 {
            return Err(line.error("Expected a top-level field"));
        }
        let (key, raw) = line.entry()?;
        cursor += 1;
        let target = match key.as_str() {
            "version" => &mut version,
            "name" => &mut name,
            "environments" => &mut fields.environments,
            "hibernation" => &mut fields.hibernation,
            _ => {
                // The existing project-contract loaders own all other fields.
                while lines.get(cursor).is_some_and(|line| line.indent > 0) {
                    cursor += 1;
                }
                continue;
            }
        };
        if target.is_some() {
            return Err(line.error("Duplicate project settings field"));
        }
        *target = Some(value(raw, line, &lines, &mut cursor, 0)?);
    }
    if version.as_ref().and_then(Value::as_u64) != Some(1)
        || !name
            .as_ref()
            .and_then(Value::as_str)
            .is_some_and(|name| !name.trim().is_empty() && !name.contains(['\0', '\r', '\n']))
    {
        return Err(CoreError::invalid_argument(
            "elo.yaml requires version 1 and a project name",
        ));
    }
    Ok(fields)
}

#[derive(Clone, Copy)]
struct Line<'a> {
    index: usize,
    indent: usize,
    content: &'a str,
}

impl<'a> Line<'a> {
    fn entry(self) -> CoreResult<(String, &'a str)> {
        static MAPPING: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r#"^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[A-Za-z0-9_.-]+):(?:\s|$)"#).unwrap()
        });
        let captures = MAPPING
            .captures(self.content)
            .ok_or_else(|| self.error("Expected a mapping entry"))?;
        let key = &captures[1];
        let key = if key.starts_with(['"', '\'']) {
            quoted(key).ok_or_else(|| self.error("Invalid quoted mapping key"))?
        } else {
            key.to_owned()
        };
        let end = captures.get(0).expect("matched mapping").end();
        Ok((key, self.content[end..].trim()))
    }

    fn error(self, reason: &str) -> CoreError {
        CoreError::invalid_argument(format!("elo.yaml:{}: {reason}", self.index))
    }

    fn item(self) -> Option<&'a str> {
        if self.content == "-" {
            return Some("");
        }
        self.content.strip_prefix("- ").map(str::trim)
    }
}

fn value(
    raw: &str,
    line: Line<'_>,
    lines: &[Line<'_>],
    cursor: &mut usize,
    depth: usize,
) -> CoreResult<Value> {
    if depth > 12 {
        return Err(line.error("Environment settings are nested too deeply"));
    }
    if raw.is_empty()
        && let Some(child) = lines
            .get(*cursor)
            .filter(|child| child.indent > line.indent)
    {
        let indent = child.indent;
        if child.item().is_some() {
            let mut items = Vec::new();
            while let Some(&child) = lines.get(*cursor).filter(|child| child.indent == indent) {
                let item = child
                    .item()
                    .ok_or_else(|| child.error("Expected a scalar list item"))?;
                items.push(scalar(item, child, false)?);
                *cursor += 1;
            }
            return Ok(items.into());
        }

        let mut map = Map::new();
        while let Some(&child) = lines.get(*cursor).filter(|child| child.indent == indent) {
            let (key, raw) = child.entry()?;
            *cursor += 1;
            if map.contains_key(&key) {
                return Err(child.error("Duplicate environment settings field"));
            }
            map.insert(key, value(raw, child, lines, cursor, depth + 1)?);
        }
        if lines.get(*cursor).is_some_and(|line| line.indent > indent) {
            return Err(lines[*cursor].error("Unexpected indentation"));
        }
        return Ok(map.into());
    }
    scalar(raw, line, true)
}

fn quoted(raw: &str) -> Option<String> {
    if raw.starts_with('"') {
        return serde_json::from_str(raw).ok();
    }
    static SINGLE: LazyLock<Regex> = LazyLock::new(|| Regex::new("^'(?:[^']|'')*'$").unwrap());
    SINGLE
        .is_match(raw)
        .then(|| raw[1..raw.len() - 1].replace("''", "'"))
}

fn scalar(raw: &str, line: Line<'_>, allow_collection: bool) -> CoreResult<Value> {
    if raw.starts_with(['"', '\'']) {
        return quoted(raw)
            .map(Value::String)
            .ok_or_else(|| line.error("Invalid quoted value"));
    }
    if allow_collection {
        if raw == "{}" {
            return Ok(Map::new().into());
        }
        if let Some(items) = raw.strip_prefix('[').and_then(|raw| raw.strip_suffix(']')) {
            let mut start = 0;
            let mut entries = Vec::new();
            for token in tokens()
                .find_iter(items)
                .filter(|token| token.as_str() == ",")
            {
                entries.push(scalar(items[start..token.start()].trim(), line, false)?);
                start = token.end();
            }
            if !items[start..].trim().is_empty() {
                entries.push(scalar(items[start..].trim(), line, false)?);
            }
            return Ok(entries.into());
        }
    }
    if raw.eq_ignore_ascii_case("true") {
        return Ok(true.into());
    }
    if raw.eq_ignore_ascii_case("false") {
        return Ok(false.into());
    }
    if let Ok(number) = raw.parse::<i64>() {
        return Ok(number.into());
    }
    static NUMBER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[+-]?\d+\.\d+$").unwrap());
    if NUMBER.is_match(raw) {
        let number = raw
            .parse::<f64>()
            .map_err(|_| line.error("Invalid number"))?;
        if number.fract() == 0.0 && number >= i64::MIN as f64 && number < i64::MAX as f64 {
            return Ok((number as i64).into());
        }
        return Ok(number.into());
    }
    if raw.is_empty()
        || raw.eq_ignore_ascii_case("null")
        || raw == "~"
        || raw.starts_with(['!', '&', '*', '[', ']', '{', '}', '|', '>', '@', '%', '\t'])
        || raw.ends_with(':')
        || raw.contains(": ")
        || raw.contains(":\t")
    {
        return Err(line.error("Unsupported environment settings value"));
    }
    Ok(raw.into())
}

fn tokens() -> &'static Regex {
    static TOKENS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#""(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|(?:^|\s)#.*$|,"#).unwrap());
    &TOKENS
}

fn strip_comment(raw: &str) -> &str {
    let comment = tokens()
        .find_iter(raw)
        .find(|token| token.as_str().trim_start().starts_with('#'));
    comment.map_or(raw, |comment| &raw[..comment.start()])
}
