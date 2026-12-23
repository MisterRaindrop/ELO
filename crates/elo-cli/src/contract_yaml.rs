//! Parser and validation for the restricted YAML used by version 1 project contracts.

use std::collections::BTreeMap;
use std::io::{self, Read};
use std::path::Path;
use std::sync::LazyLock;

use elo_protocol::contract::EloProjectContract;
use regex::Regex;
use serde_json::{Number, Value};
use url::Url;

use crate::fs_support::open_regular;
use crate::secret::{ENV_REFERENCE, contract_literal_holds_secret};

pub const FILE_NAME: &str = "elo.yaml";
const MAX_BYTES: usize = 256 * 1024;
const MAX_DEPTH: usize = 12;
const SECRET: &str = "Use an environment reference such as ${ENV_VAR} for credentials.";
pub(crate) const ROOT_GRANT: &str = "Sandbox grants cannot use the filesystem root.";

macro_rules! pattern {
    ($name:ident, $regex:literal) => {
        static $name: LazyLock<Regex> = LazyLock::new(|| Regex::new($regex).expect("valid regex"));
    };
}

pattern!(
    QUOTES_OR_COMMENT,
    r#""(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|(?P<comment>(?:^|\s)#.*$)"#
);
pattern!(QUOTES_OR_COMMA, r#""(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|,"#);
pattern!(
    MAPPING,
    r#"^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[A-Za-z0-9_.-]+):"#
);
pattern!(SINGLE_QUOTED, r"^'(?:[^']|'')*'$");
pattern!(
    UNSUPPORTED,
    r"^[!&*\[\]{}|>@%]|^(?:---|\.\.\.)(?:\s|$)|:\s|:$"
);
pattern!(DECIMAL, r"^[+-]?[0-9]+(?:\.[0-9]+)?$");
pattern!(AGENT_ID, r"(?i-u)^[a-z0-9][a-z0-9_.-]*$");
pattern!(ENV_NAME, r"^[A-Za-z_][A-Za-z0-9_]*$");
pattern!(ENV_ONLY, r"^\$\{[A-Za-z_][A-Za-z0-9_]*\}$");
pattern!(
    HEADER_VALUE,
    r"(?i-u)^(?:(?:Bearer|Basic) )?\$\{[A-Za-z_][A-Za-z0-9_]*\}$"
);
pattern!(HEADER_NAME, r"^[!#$%&'*+.^_`|~0-9A-Za-z-]+$");
pattern!(
    SENSITIVE_OPTION,
    r"(?i-u)^(?:--?)?[a-z0-9_.-]*(?:token|password|passwd|passphrase|secret|api[-_]?key|private[-_]?key|authorization|credential|cookie)$"
);
pattern!(DRIVE_ROOT, r"^[A-Za-z]:[\\/]+");
pattern!(
    UNC_ROOT,
    r"(?i)^[\\/]{2}(?:[?.][\\/]UNC[\\/])?[^\\/]+[\\/]+[^\\/]+"
);
pattern!(WINDOWS_RELATIVE, r"^[A-Za-z]:");
pattern!(HTTP_SCHEME, r"(?i-u)^https?://");

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct ContractError(String);

pub fn load(path: &Path) -> Result<EloProjectContract, ContractError> {
    let read = || -> io::Result<String> {
        let mut bytes = Vec::new();
        open_regular(path, true)?
            .take((MAX_BYTES + 1) as u64)
            .read_to_end(&mut bytes)?;
        if bytes.len() > MAX_BYTES {
            return Err(io::Error::other("The contract exceeds 256 KiB."));
        }
        String::from_utf8(bytes).map_err(|_| io::Error::other("The contract is not valid UTF-8."))
    };
    let source = read().map_err(|err| {
        let message = if err.kind() == io::ErrorKind::NotFound {
            "File not found. Run 'elo init' to create a contract.".to_owned()
        } else {
            err.to_string()
        };
        ContractError(format!("{}:1: {message}", path.display()))
    })?;
    parse(&source, path)
}

pub fn parse(source: &str, path: &Path) -> Result<EloProjectContract, ContractError> {
    let mut parser = Parser {
        path,
        lines: Vec::new(),
        index: 0,
    };
    let source = source.strip_prefix('\u{feff}').unwrap_or(source);
    for (index, raw) in source.split('\n').enumerate() {
        let text = QUOTES_OR_COMMENT
            .captures_iter(raw)
            .find_map(|part| part.name("comment"))
            .map_or(raw, |comment| &raw[..comment.start()])
            .trim_end();
        let trim = text.trim_start();
        if trim.is_empty() {
            continue;
        }
        let number = index + 1;
        if text.trim_start_matches(' ').starts_with('\t') {
            return Err(parser.fail(number, "Indent with spaces instead of tabs."));
        }
        parser.lines.push(Line {
            number,
            indent: text.len() - trim.len(),
            text: trim,
        });
    }

    let document = if let Some(first) = parser.lines.first() {
        if first.indent != 0 {
            return Err(parser.fail(
                first.number,
                "Start top-level fields at the beginning of the line.",
            ));
        }
        parser.block(0, "", 0)?
    } else {
        Node {
            line: 1,
            kind: Kind::Object(BTreeMap::new()),
        }
    };

    let mut validator = Validator {
        path,
        errors: Vec::new(),
    };
    validator.document(&document);
    if !validator.errors.is_empty() {
        return Err(ContractError(validator.errors.join("\n")));
    }
    serde_json::from_value(document.into_value()).map_err(|error| {
        ContractError(format!(
            "{}:1: Invalid project contract: {error}",
            path.display()
        ))
    })
}

#[derive(Clone, Copy)]
struct Line<'a> {
    number: usize,
    indent: usize,
    text: &'a str,
}

struct Node {
    line: usize,
    kind: Kind,
}

enum Kind {
    Object(Fields),
    List(Vec<Node>),
    Scalar(Value),
}

type Fields = BTreeMap<String, Node>;

impl Node {
    fn into_value(self) -> Value {
        match self.kind {
            Kind::Object(fields) => Value::Object(
                fields
                    .into_iter()
                    .map(|(key, node)| (key, node.into_value()))
                    .collect(),
            ),
            Kind::List(items) => Value::Array(items.into_iter().map(Node::into_value).collect()),
            Kind::Scalar(value) => value,
        }
    }

    fn text(&self) -> Option<&str> {
        match &self.kind {
            Kind::Scalar(Value::String(value)) => Some(value),
            _ => None,
        }
    }

    fn integer(&self) -> Option<u64> {
        match &self.kind {
            Kind::Scalar(Value::Number(value)) => value.as_u64(),
            _ => None,
        }
    }
}

struct Parser<'a> {
    path: &'a Path,
    lines: Vec<Line<'a>>,
    index: usize,
}

impl Parser<'_> {
    fn fail(&self, line: usize, message: &str) -> ContractError {
        ContractError(format!("{}:{line}: {message}", self.path.display()))
    }

    fn scalar(
        &self,
        raw: &str,
        line: usize,
        field: &str,
        collections: bool,
    ) -> Result<Node, ContractError> {
        let value = if raw.starts_with('"') {
            Value::String(
                serde_json::from_str::<String>(raw)
                    .map_err(|_| self.fail(line, "Use a valid JSON-style double-quoted string."))?,
            )
        } else if raw.starts_with('\'') {
            if !SINGLE_QUOTED.is_match(raw) {
                return Err(self.fail(
                    line,
                    "Close the single-quoted string and double any embedded apostrophes.",
                ));
            }
            Value::String(raw[1..raw.len() - 1].replace("''", "'"))
        } else if collections && raw == "{}" {
            return Ok(Node {
                line,
                kind: Kind::Object(BTreeMap::new()),
            });
        } else if collections && raw.starts_with('[') && raw.ends_with(']') {
            let content = &raw[1..raw.len() - 1];
            let mut start = 0;
            let mut items = Vec::new();
            for comma in QUOTES_OR_COMMA
                .find_iter(content)
                .filter(|part| part.as_str() == ",")
            {
                let item = content[start..comma.start()].trim();
                items.push(self.scalar(item, line, &index_field(field, items.len()), false)?);
                start = comma.end();
            }
            let last = content[start..].trim();
            if !last.is_empty() {
                items.push(self.scalar(last, line, &index_field(field, items.len()), false)?);
            }
            return Ok(Node {
                line,
                kind: Kind::List(items),
            });
        } else if UNSUPPORTED.is_match(raw) {
            return Err(self.fail(
                line,
                &format!("{field}: unsupported YAML syntax. Quote the value to use it as text."),
            ));
        } else if DECIMAL.is_match(raw) {
            let number = raw.parse::<f64>().expect("decimal checked by regex");
            if number >= 0.0 && number < u64::MAX as f64 && number.fract() == 0.0 {
                Value::Number(Number::from(number as u64))
            } else {
                Number::from_f64(number).map_or(Value::Null, Value::Number)
            }
        } else if raw.eq_ignore_ascii_case("true") || raw.eq_ignore_ascii_case("false") {
            Value::Bool(raw.eq_ignore_ascii_case("true"))
        } else if raw.is_empty() || raw == "~" || raw.eq_ignore_ascii_case("null") {
            Value::Null
        } else {
            Value::String(raw.to_owned())
        };
        Ok(Node {
            line,
            kind: Kind::Scalar(value),
        })
    }

    fn block(&mut self, indent: usize, field: &str, depth: usize) -> Result<Node, ContractError> {
        let first = self.lines[self.index];
        if depth > MAX_DEPTH {
            return Err(self.fail(first.number, "The contract is nested too deeply."));
        }
        let sequence = is_item(first.text);
        let mut items = Vec::new();
        let mut fields = BTreeMap::new();
        while let Some(line) = self
            .lines
            .get(self.index)
            .copied()
            .filter(|line| line.indent == indent)
        {
            self.index += 1;
            if is_item(line.text) != sequence {
                return Err(self.fail(
                    line.number,
                    "Keep list items and mapping keys in separate blocks.",
                ));
            }
            if sequence {
                let item = self.scalar(
                    line.text[1..].trim(),
                    line.number,
                    &index_field(field, items.len()),
                    false,
                )?;
                items.push(item);
                continue;
            }

            let entry = MAPPING
                .find(line.text)
                .filter(|key| {
                    line.text[key.end()..]
                        .chars()
                        .next()
                        .is_none_or(char::is_whitespace)
                })
                .ok_or_else(|| {
                    self.fail(
                        line.number,
                        "Expected a mapping entry such as name: My project.",
                    )
                })?;
            let raw_key = &line.text[..entry.end() - 1];
            let key = if raw_key.starts_with(['\'', '"']) {
                self.scalar(raw_key, line.number, field, false)?
                    .text()
                    .expect("quoted scalar is text")
                    .to_owned()
            } else {
                raw_key.to_owned()
            };
            let field = child_field(field, &key);
            if fields.contains_key(&key) {
                return Err(self.fail(line.number, &format!("Duplicate field {field}.")));
            }
            let raw = line.text[entry.end()..].trim();
            let next_indent = self
                .lines
                .get(self.index)
                .map(|next| next.indent)
                .filter(|next| *next > indent);
            let node = match (raw, next_indent) {
                ("", Some(nested)) => self.block(nested, &field, depth + 1)?,
                _ => self.scalar(raw, line.number, &field, true)?,
            };
            fields.insert(key, node);
        }
        if let Some(next) = self
            .lines
            .get(self.index)
            .filter(|line| line.indent > indent)
        {
            return Err(self.fail(
                next.number,
                "Unexpected indentation. Align entries in the same block.",
            ));
        }
        Ok(Node {
            line: first.number,
            kind: if sequence {
                Kind::List(items)
            } else {
                Kind::Object(fields)
            },
        })
    }
}

fn is_item(text: &str) -> bool {
    text.strip_prefix('-')
        .is_some_and(|rest| rest.chars().next().is_none_or(char::is_whitespace))
}

fn child_field(parent: &str, key: &str) -> String {
    if parent.is_empty() {
        key.to_owned()
    } else {
        format!("{parent}.{key}")
    }
}

fn index_field(parent: &str, index: usize) -> String {
    format!("{parent}[{index}]")
}

#[derive(Clone, Copy)]
enum TextRule {
    Text,
    Agent,
    RepoPath,
    SandboxGrant,
    EnvReference,
    HeaderReference,
    HttpUrl,
}

fn invalid_text(value: &str) -> Option<&'static str> {
    if value.trim().is_empty() {
        Some("Expected nonempty text.")
    } else if value.contains(['\0', '\r', '\n']) {
        Some("Expected a single line of text.")
    } else if contract_literal_holds_secret(value) {
        Some(SECRET)
    } else {
        None
    }
}

impl TextRule {
    fn issue(self, value: &str) -> Option<&'static str> {
        match self {
            Self::Agent => (!AGENT_ID.is_match(value)).then_some("Expected an agent ID."),
            Self::EnvReference => (!ENV_ONLY.is_match(value)).then_some(SECRET),
            Self::HeaderReference => (!HEADER_VALUE.is_match(value)).then_some(SECRET),
            other => invalid_text(value).or_else(|| match other {
                Self::RepoPath if value.starts_with(['\\', '/', '~']) || WINDOWS_RELATIVE.is_match(value)
                    || value.split(['\\', '/']).any(|segment| segment == "..") => {
                    Some("Use a repository-relative path without parent traversal.")
                }
                Self::SandboxGrant if is_filesystem_root(value) => Some(ROOT_GRANT),
                Self::HttpUrl if !valid_http_url(value) => Some("Use an HTTP(S) URL without credentials, a query string or a fragment. Supply credentials in headers via environment references."),
                _ => None,
            }),
        }
    }
}

/// Check absolute grants in either platform's path syntax.
pub fn is_filesystem_root(path: &str) -> bool {
    let unc = UNC_ROOT.find(path).map(|part| part.as_str());
    let drive = DRIVE_ROOT.find(path).map(|part| part.as_str());
    let windows =
        drive.is_some() || unc.is_some_and(|part| part.contains('\\')) || path.starts_with('\\');
    let separator = |ch| ch == '/' || (windows && ch == '\\');
    let prefix_len = drive.or(unc.filter(|_| windows)).map_or_else(
        || path.len() - path.trim_start_matches(separator).len(),
        str::len,
    );
    if prefix_len == 0 {
        return false;
    }
    let depth = path[prefix_len..]
        .split(separator)
        .fold(0usize, |depth, segment| match segment {
            ".." => depth.saturating_sub(1),
            "" | "." => depth,
            _ => depth + 1,
        });
    depth == 0
}

fn valid_http_url(value: &str) -> bool {
    HTTP_SCHEME.is_match(value)
        && !value.contains(|ch: char| ch.is_whitespace() || matches!(ch, '?' | '#' | '\\'))
        && Url::parse(&ENV_REFERENCE.replace_all(value, "env-reference"))
            .is_ok_and(|url| url.username().is_empty() && url.password().is_none())
}

struct Validator<'a> {
    path: &'a Path,
    errors: Vec<String>,
}

impl Validator<'_> {
    fn issue(&mut self, line: usize, field: &str, message: &str) {
        let field = if field.is_empty() {
            "(document)"
        } else {
            field
        };
        self.errors.push(format!(
            "{}:{line}: {field}: {message}",
            self.path.display()
        ));
    }

    fn mapping<'a>(
        &mut self,
        node: &'a Node,
        field: &str,
        keys: Option<&[&str]>,
    ) -> Option<&'a Fields> {
        let Kind::Object(fields) = &node.kind else {
            self.issue(node.line, field, "Expected a mapping.");
            return None;
        };
        if let Some(keys) = keys {
            for (key, value) in fields {
                if !keys.contains(&key.as_str()) {
                    self.issue(value.line, &child_field(field, key), "Unknown field.");
                }
            }
        }
        Some(fields)
    }

    fn assert_text(&mut self, node: &Node, field: &str, rule: TextRule) {
        let issue = node
            .text()
            .map_or(Some("Expected text."), |value| rule.issue(value));
        if let Some(issue) = issue {
            self.issue(node.line, field, issue);
        }
    }

    fn text_list<'a>(&mut self, node: &'a Node, field: &str, rule: TextRule) -> Option<&'a [Node]> {
        let Kind::List(items) = &node.kind else {
            self.issue(node.line, field, "Expected a list.");
            return None;
        };
        for (index, item) in items.iter().enumerate() {
            self.assert_text(item, &index_field(field, index), rule);
        }
        Some(items)
    }

    fn required_text(
        &mut self,
        fields: &Fields,
        line: usize,
        parent: &str,
        key: &str,
        rule: TextRule,
    ) {
        let field = child_field(parent, key);
        if let Some(node) = fields.get(key) {
            self.assert_text(node, &field, rule);
        } else {
            self.issue(line, &field, "Expected text.");
        }
    }

    fn document(&mut self, node: &Node) {
        let Some(fields) = self.mapping(
            node,
            "",
            Some(&[
                "version",
                "name",
                "description",
                "workspace",
                "agents",
                "verify",
                "sandbox",
                "mcp",
            ]),
        ) else {
            return;
        };
        let version = fields.get("version");
        if version.and_then(Node::integer) != Some(1) {
            self.issue(
                version.map_or(node.line, |version| version.line),
                "version",
                "Expected version 1.",
            );
        }
        self.required_text(fields, node.line, "", "name", TextRule::Text);
        for (key, node) in fields {
            match key.as_str() {
                "description" => self.assert_text(node, key, TextRule::Text),
                "workspace" => self.workspace(node),
                "agents" => self.agents(node),
                "verify" => self.verify(node),
                "sandbox" => self.sandbox(node),
                "mcp" => self.mcp(node),
                _ => {}
            }
        }
    }

    fn workspace(&mut self, node: &Node) {
        if let Some(fields) = self.mapping(
            node,
            "workspace",
            Some(&["setupCommands", "worktreeCopyFiles", "defaultBranch"]),
        ) {
            if let Some(value) = fields.get("setupCommands") {
                self.text_list(value, "workspace.setupCommands", TextRule::Text);
            }
            if let Some(value) = fields.get("worktreeCopyFiles") {
                self.text_list(value, "workspace.worktreeCopyFiles", TextRule::RepoPath);
            }
            if let Some(value) = fields.get("defaultBranch") {
                self.assert_text(value, "workspace.defaultBranch", TextRule::Text);
            }
        }
    }

    fn agents(&mut self, node: &Node) {
        let Some(fields) = self.mapping(node, "agents", Some(&["default", "allowed", "custom"]))
        else {
            return;
        };
        if let Some(value) = fields.get("custom") {
            self.text_list(value, "agents.custom", TextRule::Agent);
        }
        let allowed = fields
            .get("allowed")
            .and_then(|value| self.text_list(value, "agents.allowed", TextRule::Agent));
        if let Some(default) = fields.get("default") {
            self.assert_text(default, "agents.default", TextRule::Agent);
            if let (Some(allowed), Some(preferred)) = (allowed, default.text()) {
                if !allowed.iter().any(|agent| agent.text() == Some(preferred)) {
                    self.issue(
                        default.line,
                        "agents.default",
                        "Include the default agent in agents.allowed.",
                    );
                }
            }
        }
    }

    fn verify(&mut self, node: &Node) {
        if let Some(fields) = self.mapping(node, "verify", Some(&["commands", "timeoutSeconds"])) {
            if let Some(value) = fields.get("commands") {
                self.text_list(value, "verify.commands", TextRule::Text);
            }
            if let Some(value) = fields.get("timeoutSeconds") {
                if !matches!(value.integer(), Some(1..=86_400)) {
                    self.issue(
                        value.line,
                        "verify.timeoutSeconds",
                        "Expected an integer from 1 to 86400.",
                    );
                }
            }
        }
    }

    fn sandbox(&mut self, node: &Node) {
        let path_fields = ["additionalReadPaths", "additionalWritePaths"];
        if let Some(fields) = self.mapping(
            node,
            "sandbox",
            Some(&["mode", "network", path_fields[0], path_fields[1]]),
        ) {
            for (key, accepted) in [
                ("mode", &["off", "read-only", "workspace-write"][..]),
                ("network", &["none", "loopback", "full"][..]),
            ] {
                if let Some(value) = fields.get(key) {
                    if !value.text().is_some_and(|value| accepted.contains(&value)) {
                        self.issue(
                            value.line,
                            &child_field("sandbox", key),
                            &format!("Expected one of {}.", accepted.join(", ")),
                        );
                    }
                }
            }
            for key in path_fields {
                if let Some(value) = fields.get(key) {
                    self.text_list(value, &child_field("sandbox", key), TextRule::SandboxGrant);
                }
            }
        }
    }

    fn mcp(&mut self, node: &Node) {
        let Some(fields) = self.mapping(node, "mcp", Some(&["servers"])) else {
            return;
        };
        let Some(servers) = fields.get("servers") else {
            self.issue(node.line, "mcp.servers", "Expected a mapping.");
            return;
        };
        if let Some(servers) = self.mapping(servers, "mcp.servers", None) {
            for (name, server) in servers {
                let field = child_field("mcp.servers", name);
                if !AGENT_ID.is_match(name) {
                    self.issue(server.line, &field, "Expected an MCP server ID.");
                }
                self.server(server, &field);
            }
        }
    }

    fn server(&mut self, server: &Node, field: &str) {
        let Some(fields) = self.mapping(server, field, None) else {
            return;
        };
        let transport = fields.get("transport");
        match transport.and_then(Node::text) {
            Some("stdio") => {
                self.mapping(
                    server,
                    field,
                    Some(&["transport", "command", "args", "env"]),
                );
                self.required_text(fields, server.line, field, "command", TextRule::Text);
                if let Some(node) = fields.get("args") {
                    self.server_args(node, &child_field(field, "args"));
                }
                if let Some(node) = fields.get("env") {
                    self.references(
                        node,
                        &child_field(field, "env"),
                        &ENV_NAME,
                        TextRule::EnvReference,
                    );
                }
            }
            Some("http") => {
                self.mapping(server, field, Some(&["transport", "url", "headers"]));
                self.required_text(fields, server.line, field, "url", TextRule::HttpUrl);
                if let Some(node) = fields.get("headers") {
                    self.references(
                        node,
                        &child_field(field, "headers"),
                        &HEADER_NAME,
                        TextRule::HeaderReference,
                    );
                }
            }
            _ => self.issue(
                transport.map_or(server.line, |value| value.line),
                &child_field(field, "transport"),
                "Expected stdio or http.",
            ),
        }
    }

    fn server_args(&mut self, node: &Node, field: &str) {
        let Some(args) = self.text_list(node, field, TextRule::Text) else {
            return;
        };
        for (index, arg) in args.iter().enumerate() {
            let Some(arg_text) = arg.text() else {
                continue;
            };
            let (option, inline) = arg_text
                .split_once('=')
                .map_or((arg_text, None), |(key, value)| (key, Some(value)));
            if !SENSITIVE_OPTION.is_match(option) || (inline.is_none() && !option.starts_with('-'))
            {
                continue;
            }
            let next = args.get(index + 1);
            let value = inline.or_else(|| next.and_then(Node::text));
            if !value.is_some_and(|value| ENV_ONLY.is_match(value)) {
                let (index, line) = match (inline, next) {
                    (None, Some(next)) => (index + 1, next.line),
                    _ => (index, arg.line),
                };
                self.issue(line, &index_field(field, index), SECRET);
            }
        }
    }

    fn references(&mut self, node: &Node, field: &str, names: &Regex, rule: TextRule) {
        if let Some(fields) = self.mapping(node, field, None) {
            for (key, value) in fields {
                let field = child_field(field, key);
                if !names.is_match(key) {
                    self.issue(value.line, &field, "Invalid field name.");
                }
                self.assert_text(value, &field, rule);
            }
        }
    }
}

pub fn default_contract(name: &str) -> String {
    let name = if invalid_text(name).is_none() {
        name
    } else {
        "My project"
    };
    let name = serde_json::to_string(name).expect("serializing a string");
    format!(
        concat!(
            "# Commit this file to share project settings across checkouts.\n",
            "version: 1\nname: {}\n",
            "# description: A short description of the project\n\n",
            "workspace:\n  # defaultBranch: main\n  setupCommands: []\n  worktreeCopyFiles: []\n\n",
            "agents:\n  # default: codex\n  # allowed: [codex, claude, gemini, opencode]\n  custom: []\n\n",
            "verify:\n  # Add your typecheck, test or lint commands to this list.\n  commands: []\n  timeoutSeconds: 600\n\n",
            "# Headless checks use the host environment.\nsandbox:\n  mode: off\n  network: full\n\n",
            "mcp:\n  # Use ${{ENV_VAR}} for all stdio env and HTTP header values.\n  servers: {{}}\n",
        ),
        name
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use elo_protocol::contract::ContractMcpServer;
    use std::fs;

    const HEADER: &str = "version: 1\nname: Demo\n";
    const PATH: &str = "elo.yaml";

    fn parse_contract(source: &str) -> Result<EloProjectContract, ContractError> {
        parse(source, Path::new(PATH))
    }

    #[test]
    fn accepts_the_supported_yaml_subset() {
        let source = [
            "\u{feff}# Project settings",
            "version: +01.0 # revision",
            r#"name: "Demo #1""#,
            "description: 'It''s a demo'",
            "workspace:",
            "  defaultBranch: main",
            "  setupCommands:",
            r#"    - "echo ready: yes""#,
            "  worktreeCopyFiles: [config/local.env, .gitignore,]",
            "agents:",
            "  default: codex",
            r#"  allowed: [codex, "example.custom"]"#,
            "verify:",
            "  commands: ['echo alpha, beta', \"echo \\\"quoted\\\" # escaped\", raw#tag]",
            "  timeoutSeconds: 86400",
            "sandbox:",
            "  mode: off",
            "  network: full",
            "mcp:",
            "  servers:",
            "    'stdio.example':",
            "      transport: stdio",
            "      command: node",
            "      args: [server.js, --token, ${MCP_TOKEN}, --api-key=${OTHER}]",
            "      env:",
            "        MCP_TOKEN: ${MCP_TOKEN}",
            "    http-example:",
            "      transport: http",
            "      url: https://${MCP_HOST}:7070/mcp",
            r#"      "headers":"#,
            r#"        Authorization: "Bearer ${MCP_TOKEN}""#,
            "        'X-Credential': 'Basic ${OTHER}'",
        ]
        .join("\r\n");
        let contract = parse_contract(&source).unwrap();
        assert_eq!(contract.version, 1);
        assert_eq!(contract.name, "Demo #1");
        assert_eq!(contract.description.as_deref(), Some("It's a demo"));
        let workspace = contract.workspace.unwrap();
        assert_eq!(&workspace.setup_commands.unwrap(), &["echo ready: yes"]);
        assert_eq!(
            &workspace.worktree_copy_files.unwrap(),
            &["config/local.env", ".gitignore"]
        );
        let verify = contract.verify.unwrap();
        assert_eq!(verify.timeout_seconds, Some(86_400));
        assert_eq!(
            &verify.commands.unwrap(),
            &["echo alpha, beta", "echo \"quoted\" # escaped", "raw#tag"]
        );
        let servers = contract.mcp.unwrap().servers;
        let ContractMcpServer::Stdio { args, env, .. } = &servers["stdio.example"] else {
            panic!()
        };
        assert_eq!(args.as_ref().unwrap().len(), 4);
        assert_eq!(
            env.as_ref().unwrap()["MCP_TOKEN"],
            ENV_REFERENCE.find(&source).unwrap().as_str()
        );
        assert!(
            matches!(&servers["http-example"], ContractMcpServer::Http { headers: Some(headers), .. } if headers.len() == 2)
        );
    }

    #[test]
    fn scaffold_round_trips_and_uses_a_fallback_name() {
        let name = r#"Demo #1: "quoted""#;
        let scaffold = default_contract(name);
        let contract = parse_contract(&scaffold).unwrap();
        assert_eq!(contract.name, name);
        assert_eq!(contract.verify.unwrap().commands, Some(vec![]));
        assert!(scaffold.contains("Use ${ENV_VAR}"));
        assert_eq!(
            parse_contract(&default_contract("token=private-value"))
                .unwrap()
                .name,
            "My project"
        );
    }

    #[test]
    fn reports_source_locations_on_invalid_fields_and_syntax() {
        for (source, expected) in [
            ("version: 2\nname: Demo\n", "1: version:"),
            ("name: Demo\n", "1: version:"),
            (" version: 1\nname: Demo\n", "1: Start top-level"),
            ("version: 1\nname: null\n", "2: name:"),
            (
                "version: 1\nname: \"bad\\q\"\n",
                "2: Use a valid JSON-style",
            ),
            ("version: 1\nname: 'bad\n", "2: Close the single-quoted"),
            (
                "version: 1\nname: \"bad\\nname\"\n",
                "2: name: Expected a single line",
            ),
        ] {
            let error = parse_contract(source).unwrap_err().to_string();
            assert!(error.contains(&format!("{PATH}:{expected}")), "{error}");
        }
        for (suffix, expected) in [
            (
                "verify:\n  timeoutSeconds: 0\n",
                "4: verify.timeoutSeconds:",
            ),
            (
                "verify:\n  timeoutSeconds: 1.25\n",
                "4: verify.timeoutSeconds:",
            ),
            (
                "verify:\n  timeoutSeconds: 86401\n",
                "4: verify.timeoutSeconds:",
            ),
            (
                "workspace:\n  setupComands: []\n",
                "4: workspace.setupComands: Unknown field.",
            ),
            ("workspace:\n\tsetupCommands: []\n", "4: Indent with spaces"),
            ("'name': Duplicate\n", "3: Duplicate field name."),
            (
                "workspace: &anchor\n",
                "3: workspace: unsupported YAML syntax.",
            ),
            (
                "workspace: {key: value}\n",
                "3: workspace: unsupported YAML syntax.",
            ),
            (
                "description: >\n",
                "3: description: unsupported YAML syntax.",
            ),
            ("name:Duplicate\n", "3: Expected a mapping entry"),
            ("verify:\n  commands:\n    - 7\n", "5: verify.commands[0]:"),
            (
                "verify:\n  commands: [first,,last]\n",
                "4: verify.commands[1]:",
            ),
            (
                "verify:\n  commands: [[nested]]\n",
                "4: verify.commands[0]: unsupported",
            ),
            (
                "verify:\n  commands:\n     - yes\n     key: value\n",
                "6: Keep list items",
            ),
            (
                "verify:\n  commands: []\n    - yes\n",
                "5: Unexpected indentation",
            ),
            (
                "agents:\n  default: Codex\n  allowed: [codex]\n",
                "4: agents.default: Include",
            ),
            (
                "agents:\n  custom: [\"bad name\"]\n",
                "4: agents.custom[0]: Expected an agent ID",
            ),
            (
                "mcp:\n  servers:\n    bad:\n      transport: webhook\n",
                "6: mcp.servers.bad.transport:",
            ),
            (
                "mcp:\n  servers:\n    bad:\n      transport: stdio\n      command: node\n      headers: {}\n",
                "8: mcp.servers.bad.headers: Unknown field",
            ),
        ] {
            let error = parse_contract(&format!("{HEADER}{suffix}"))
                .unwrap_err()
                .to_string();
            assert!(error.contains(&format!("{PATH}:{expected}")), "{error}");
        }

        let nested = (0..=14)
            .map(|depth| format!("{}nest:\n", " ".repeat(depth)))
            .collect::<String>();
        assert!(
            parse_contract(&nested)
                .unwrap_err()
                .to_string()
                .contains("nested too deeply")
        );
    }

    #[test]
    fn rejects_repository_escape_and_absolute_root_grants_across_platforms() {
        for path in [
            "..",
            "../hidden",
            r"src\..\secret",
            "/tmp/demo",
            r"\server\demo",
            "C:relative",
            "~/project",
        ] {
            let source = format!(
                "{HEADER}workspace:\n  worktreeCopyFiles: [{}]\n",
                serde_json::to_string(path).unwrap()
            );
            let error = parse_contract(&source).unwrap_err().to_string();
            assert!(
                error.contains("workspace.worktreeCopyFiles[0]: Use a repository-relative path"),
                "{error}"
            );
        }

        for path in [
            "/",
            "/..",
            "/dir/..",
            "////",
            "C:/",
            r"C:\",
            r"C:\dir\..",
            r"\\server\share",
            r"\\?\UNC\server\share\",
            r"\\?\C:\",
        ] {
            let source = format!(
                "{HEADER}sandbox:\n  additionalReadPaths: [{}]\n",
                serde_json::to_string(path).unwrap()
            );
            let error = parse_contract(&source).unwrap_err().to_string();
            assert!(error.contains("4: sandbox.additionalReadPaths[0]: Sandbox grants cannot use the filesystem root."), "{path:?}: {error}");
        }
        for path in [
            "/tmp",
            "C:/tmp",
            r"\\server\share\folder",
            "relative",
            "../sibling",
        ] {
            assert!(!is_filesystem_root(path), "{path:?}");
        }
    }

    #[test]
    fn refuses_literals_in_contract_text_and_each_mcp_credential_input() {
        let literal = "sample-hidden-value";
        let github_token = ["ghp_", "12345678901234567890"].concat();
        let pem_header = ["-----BEGIN ", "PRIVATE KEY-----"].concat();
        for (suffix, field) in [
            (
                format!("description: 'password is {literal}'\n"),
                "description",
            ),
            (
                format!("description: '服务器密码：{literal}'\n"),
                "description",
            ),
            (
                "description: 'echo DB_PASS=this-value'\n".into(),
                "description",
            ),
            (
                format!("description: '{github_token}'\n"),
                "description",
            ),
            (
                format!("description: '{pem_header}'\n"),
                "description",
            ),
            (
                format!("verify:\n  commands: [curl https://example.invalid/?%74oken={literal}]\n"),
                "verify.commands[0]",
            ),
            (
                format!(
                    "mcp:\n  servers:\n    ex:\n      transport: stdio\n      command: node\n      env:\n        AUTH: {literal}\n"
                ),
                "mcp.servers.ex.env.AUTH",
            ),
            (
                format!(
                    "mcp:\n  servers:\n    ex:\n      transport: stdio\n      command: node\n      args: [--credential,{literal}]\n"
                ),
                "mcp.servers.ex.args[1]",
            ),
            (
                format!(
                    "mcp:\n  servers:\n    ex:\n      transport: stdio\n      command: node\n      args: [--private-key={literal}]\n"
                ),
                "mcp.servers.ex.args[0]",
            ),
            (
                format!(
                    "mcp:\n  servers:\n    ex:\n      transport: http\n      url: https://example.invalid/\n      headers:\n        Authorization: 'Basic {literal}'\n"
                ),
                "mcp.servers.ex.headers.Authorization",
            ),
        ] {
            let error = parse_contract(&format!("{HEADER}{suffix}"))
                .unwrap_err()
                .to_string();
            assert!(
                error.contains(&format!("{field}: Use an environment reference")),
                "{error}"
            );
            assert!(!error.contains(literal), "{error}");
        }

        let source = |url| {
            format!("{HEADER}mcp:\n  servers:\n    ex:\n      transport: http\n      url: {url}\n")
        };
        for url in [
            "ssh://example.invalid",
            "https://example.invalid/index#fragment",
            "https://example.invalid/?mode=demo",
            "https://name:word@example.invalid/",
        ] {
            let error = parse_contract(&source(url)).unwrap_err().to_string();
            assert!(error.contains("mcp.servers.ex.url:"), "{error}");
        }
    }

    #[test]
    fn loads_only_regular_size_limited_utf8_files() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join(FILE_NAME);
        assert!(
            load(&path)
                .unwrap_err()
                .to_string()
                .contains("Run 'elo init'")
        );
        assert!(
            load(tmp.path())
                .unwrap_err()
                .to_string()
                .contains("Expected a regular file")
        );
        fs::write(&path, vec![b' '; MAX_BYTES + 1]).unwrap();
        assert!(
            load(&path)
                .unwrap_err()
                .to_string()
                .contains("exceeds 256 KiB")
        );
        fs::write(&path, [0xff]).unwrap();
        assert!(
            load(&path)
                .unwrap_err()
                .to_string()
                .contains("not valid UTF-8")
        );
    }
}
