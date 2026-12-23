//! TOML 1.0 reader for editing whole statements in the mcp_servers.moshi subtree.
//! Unowned values are parsed for validation and are never serialized back to disk.

use std::{collections::BTreeMap, ops::Range, sync::LazyLock};

use elo_protocol::error::{CoreError, CoreResult};
use regex::Regex;
use serde_json::Value;

use crate::{
    config_editor::{ManagedMcpEntry, newline},
    files::malformed,
};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Explicit,
    Implicit,
    Dotted,
    Array,
}

struct Table {
    kind: Kind,
    fields: BTreeMap<String, Node>,
}
enum Node {
    Table(Table),
    Value(Value),
}

impl Table {
    fn new(kind: Kind) -> Self {
        Self {
            kind,
            fields: BTreeMap::new(),
        }
    }

    fn value(&self) -> Value {
        if self.kind == Kind::Array {
            return Value::Array(Vec::new());
        }
        Value::Object(
            self.fields
                .iter()
                .map(|(key, value)| (key.clone(), value.value()))
                .collect(),
        )
    }

    fn assign(&mut self, path: &[String], value: Value) -> Option<()> {
        let (key, parents) = path.split_last()?;
        let mut parent = self;
        for part in parents {
            let node = parent
                .fields
                .entry(part.clone())
                .or_insert_with(|| Node::Table(Self::new(Kind::Dotted)));
            parent = node.as_table()?;
            if parent.kind != Kind::Dotted {
                return None;
            }
        }
        match parent.fields.entry(key.clone()) {
            std::collections::btree_map::Entry::Vacant(entry) => {
                entry.insert(Node::Value(value));
                Some(())
            }
            std::collections::btree_map::Entry::Occupied(_) => None,
        }
    }

    fn open(&mut self, path: &[String], array: bool) -> Option<()> {
        let (key, parents) = path.split_last()?;
        let mut parent = self;
        for part in parents {
            let node = parent
                .fields
                .entry(part.clone())
                .or_insert_with(|| Node::Table(Self::new(Kind::Implicit)));
            parent = node.as_table()?;
        }
        let kind = if array { Kind::Array } else { Kind::Explicit };
        let node = parent.fields.entry(key.clone());
        match node {
            std::collections::btree_map::Entry::Vacant(entry) => {
                entry.insert(Node::Table(Self::new(kind)));
            }
            std::collections::btree_map::Entry::Occupied(mut entry) => {
                let table = entry.get_mut().as_table()?;
                match (array, table.kind) {
                    (true, Kind::Array) => *table = Self::new(Kind::Array),
                    (false, Kind::Implicit) => table.kind = Kind::Explicit,
                    _ => return None,
                }
            }
        }
        Some(())
    }

    fn at(&mut self, path: &[String]) -> Option<&mut Table> {
        let mut parent = self;
        for part in path {
            parent = parent.fields.get_mut(part)?.as_table()?;
        }
        Some(parent)
    }
}

impl Node {
    fn as_table(&mut self) -> Option<&mut Table> {
        match self {
            Self::Table(table) => Some(table),
            Self::Value(_) => None,
        }
    }

    fn value(&self) -> Value {
        match self {
            Self::Table(table) => table.value(),
            Self::Value(value) => value.clone(),
        }
    }
}

struct Statement {
    range: Range<usize>,
    header: Option<usize>,
}

pub(crate) struct TomlDocument {
    pub entry: Option<Value>,
    owned: Vec<Statement>,
}

impl TomlDocument {
    pub fn parse(raw: &str) -> CoreResult<Self> {
        let bom = raw.strip_prefix('\u{feff}').map_or(0, |_| 3);
        let mut input = Reader { raw, at: bom };
        let mut root = Table::new(Kind::Explicit);
        let mut scope = Vec::new();
        let mut owned = Vec::new();
        input.trivia()?;
        while input.at < raw.len() {
            let start = input.at;
            let header = input.take("[");
            let path;
            if header {
                let array = input.take("[");
                scope = input.key()?;
                input.expect(if array { "]]" } else { "]" })?;
                root.open(&scope, array).ok_or_else(|| input.error())?;
                path = scope.clone();
            } else {
                let key = input.key()?;
                input.expect("=")?;
                input.space();
                let value = input.value(0)?;
                root.at(&scope)
                    .and_then(|table| table.assign(&key, value))
                    .ok_or_else(|| input.error())?;
                path = scope.iter().cloned().chain(key).collect();
            }
            input.space();
            let comment_start = input.at;
            let comment = input.comment()?;
            if input.at < raw.len() && !input.eol() {
                return Err(input.error());
            }
            if matches!(path.as_slice(), [servers, moshi, ..] if servers == "mcp_servers" && moshi == "moshi")
            {
                let line_start = raw[..start].rfind('\n').map_or(bom, |i| i + 1);
                let range = if comment {
                    start..comment_start
                } else {
                    line_start..input.at
                };
                owned.push(Statement {
                    range,
                    header: header.then_some(line_start),
                });
            }
            input.trivia()?;
        }
        let entry = match root.fields.get("mcp_servers") {
            None => None,
            Some(Node::Table(servers)) if servers.kind != Kind::Array => {
                servers.fields.get("moshi").map(Node::value)
            }
            _ => return Err(malformed("Codex mcp_servers table layout")),
        };
        Ok(Self { entry, owned })
    }

    pub fn edit(self, raw: &str, entry: &ManagedMcpEntry, install: bool) -> CoreResult<String> {
        let offset = self.owned.iter().find_map(|s| s.header);
        let mut text = String::new();
        let mut start = 0;
        let mut insert = None;
        for statement in self.owned {
            text.push_str(&raw[start..statement.range.start]);
            if statement.header == offset && offset.is_some() && insert.is_none() {
                insert = Some(text.len() - (statement.range.start - offset.unwrap_or_default()));
            }
            start = statement.range.end;
        }
        text.push_str(&raw[start..]);
        if install {
            let eol = newline(raw);
            let string = |value: &str| -> CoreResult<String> {
                Ok(serde_json::to_string(value)
                    .map_err(|_| malformed("TOML MCP string"))?
                    .replace('\u{7f}', "\\u007f"))
            };
            let section = format!(
                "[mcp_servers.moshi]{eol}command = {}{eol}args = [\"--profile\", {}]{eol}",
                string(&entry.command)?,
                string(&entry.profile)?
            );
            if let Some(offset) = insert {
                text.insert_str(offset, &section);
            } else {
                if !text.is_empty() && text != "\u{feff}" && !text.ends_with('\n') {
                    text.push_str(eol);
                }
                text.push_str(&section);
            }
        }
        Ok(text)
    }
}

struct Reader<'a> {
    raw: &'a str,
    at: usize,
}

static KEY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]+").unwrap());
static SCALAR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:)?[^ \t\r\n,#\]}]+").unwrap()
});
static DECIMAL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^[+-]?(?:0|[1-9](?:_?[0-9])*)(?:\.[0-9](?:_?[0-9])*)?(?:[eE][+-]?[0-9](?:_?[0-9])*)?$",
    )
    .unwrap()
});
static RADIX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^0(?:x[0-9a-fA-F](?:_?[0-9a-fA-F])*|o[0-7](?:_?[0-7])*|b[01](?:_?[01])*)$")
        .unwrap()
});
static DATE_TIME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:([0-9]{4})-([0-9]{2})-([0-9]{2})(?:[Tt ](?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]+)?(?:[Zz]|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])?)?|(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]+)?)$").unwrap()
});

fn valid_scalar(token: &str) -> bool {
    if matches!(token, "inf" | "+inf" | "-inf" | "nan" | "+nan" | "-nan") {
        return true;
    }
    if DECIMAL.is_match(token) {
        return token.contains(['.', 'E', 'e']) || token.replace('_', "").parse::<i64>().is_ok();
    }
    if RADIX.is_match(token) {
        let base = match token.as_bytes()[1] {
            b'x' => 16,
            b'o' => 8,
            _ => 2,
        };
        return i64::from_str_radix(&token[2..].replace('_', ""), base).is_ok();
    }
    DATE_TIME.captures(token).is_some_and(|match_| {
        if match_.get(1).is_none() {
            return true;
        }
        let year = match_[1].parse().unwrap_or_default();
        let month = match_[2]
            .parse::<u8>()
            .ok()
            .and_then(|m| time::Month::try_from(m).ok());
        let day = match_[3].parse().unwrap_or_default();
        month.is_some_and(|month| time::Date::from_calendar_date(year, month, day).is_ok())
    })
}

impl<'a> Reader<'a> {
    fn error(&self) -> CoreError {
        malformed(&format!("TOML config at byte {}", self.at + 1))
    }

    fn rest(&self) -> &'a str {
        &self.raw[self.at..]
    }

    fn take(&mut self, text: &str) -> bool {
        if !self.rest().starts_with(text) {
            return false;
        }
        self.at += text.len();
        true
    }

    fn expect(&mut self, text: &str) -> CoreResult<()> {
        if self.take(text) {
            Ok(())
        } else {
            Err(self.error())
        }
    }

    fn next(&mut self) -> Option<char> {
        let value = self.rest().chars().next()?;
        self.at += value.len_utf8();
        Some(value)
    }

    fn matched(&mut self, regex: &Regex) -> Option<&'a str> {
        let value = regex.find(self.rest())?.as_str();
        self.at += value.len();
        Some(value)
    }

    fn space(&mut self) {
        self.at = self.raw.len() - self.rest().trim_start_matches([' ', '\t']).len();
    }

    fn eol(&mut self) -> bool {
        self.take("\r\n") || self.take("\n")
    }

    fn comment(&mut self) -> CoreResult<bool> {
        if !self.take("#") {
            return Ok(false);
        }
        let end = self.rest().find(['\r', '\n']).unwrap_or(self.rest().len());
        if self.rest()[..end].chars().any(invalid_character) {
            return Err(self.error());
        }
        self.at += end;
        Ok(true)
    }

    fn trivia(&mut self) -> CoreResult<()> {
        loop {
            self.space();
            self.comment()?;
            if !self.eol() {
                return Ok(());
            }
        }
    }

    fn key(&mut self) -> CoreResult<Vec<String>> {
        let mut path = Vec::new();
        loop {
            self.space();
            let part = match self.rest().as_bytes().first() {
                Some(b'"') => self.string("\"", false)?,
                Some(b'\'') => self.string("'", false)?,
                _ => self.matched(&KEY).ok_or_else(|| self.error())?.to_owned(),
            };
            path.push(part);
            if path.len() > 64 {
                return Err(self.error());
            }
            self.space();
            if !self.take(".") {
                return Ok(path);
            }
        }
    }

    fn value(&mut self, depth: usize) -> CoreResult<Value> {
        if depth > 64 {
            return Err(self.error());
        }
        match self.rest().as_bytes().first() {
            Some(b'"') => self.string("\"", true).map(Value::String),
            Some(b'\'') => self.string("'", true).map(Value::String),
            Some(b'[') => {
                self.at += 1;
                let mut items = Vec::new();
                self.trivia()?;
                while !self.take("]") {
                    items.push(self.value(depth + 1)?);
                    self.trivia()?;
                    if !self.take(",") {
                        self.expect("]")?;
                        break;
                    }
                    self.trivia()?;
                }
                Ok(Value::Array(items))
            }
            Some(b'{') => {
                self.at += 1;
                self.space();
                let mut table = Table::new(Kind::Explicit);
                if self.take("}") {
                    return Ok(table.value());
                }
                loop {
                    let key = self.key()?;
                    self.expect("=")?;
                    self.space();
                    let value = self.value(depth + 1)?;
                    table.assign(&key, value).ok_or_else(|| self.error())?;
                    self.space();
                    if !self.take(",") {
                        break;
                    }
                }
                self.expect("}")?;
                Ok(table.value())
            }
            _ => match self.matched(&SCALAR) {
                Some("true") => Ok(Value::Bool(true)),
                Some("false") => Ok(Value::Bool(false)),
                Some(token) if valid_scalar(token) => Ok(Value::Null),
                _ => Err(self.error()),
            },
        }
    }

    fn string(&mut self, quote: &str, allow_multiline: bool) -> CoreResult<String> {
        self.expect(quote)?;
        let pair = if quote == "'" { "''" } else { "\"\"" };
        let multiline = allow_multiline && self.take(pair);
        if multiline {
            self.eol();
        }
        let mut text = String::new();
        while !self.rest().is_empty() {
            if self.take(quote) {
                if !multiline {
                    return Ok(text);
                }
                if self.take(pair) {
                    for _ in 0..2 {
                        if self.take(quote) {
                            text.push_str(quote);
                        }
                    }
                    return Ok(text);
                }
                text.push_str(quote);
            } else if multiline && self.eol() {
                text.push('\n');
            } else if quote == "\"" && self.take("\\") {
                let start = self.at;
                if multiline {
                    self.space();
                    if self.eol() {
                        loop {
                            self.space();
                            if !self.eol() {
                                break;
                            }
                        }
                        continue;
                    }
                    self.at = start;
                }
                text.push(self.escape()?);
            } else {
                let ch = self.next().ok_or_else(|| self.error())?;
                if invalid_character(ch) {
                    return Err(self.error());
                }
                text.push(ch);
            }
        }
        Err(self.error())
    }

    fn escape(&mut self) -> CoreResult<char> {
        let ch = match self.next() {
            Some(ch @ ('"' | '\\')) => ch,
            Some('b') => '\u{8}',
            Some('t') => '\t',
            Some('n') => '\n',
            Some('f') => '\u{c}',
            Some('r') => '\r',
            Some(ch @ ('u' | 'U')) => {
                let count = if ch == 'u' { 4 } else { 8 };
                let digits = self.rest().get(..count).ok_or_else(|| self.error())?;
                if !digits.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return Err(self.error());
                }
                self.at += count;
                u32::from_str_radix(digits, 16)
                    .ok()
                    .and_then(char::from_u32)
                    .ok_or_else(|| self.error())?
            }
            _ => return Err(self.error()),
        };
        Ok(ch)
    }
}

fn invalid_character(ch: char) -> bool {
    (ch < ' ' && ch != '\t') || ch == '\u{7f}'
}
