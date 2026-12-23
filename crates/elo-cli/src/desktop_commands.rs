use std::{
    io::ErrorKind,
    path::{Path, PathBuf},
    time::Duration,
};

use reqwest::{Client, Method, StatusCode, header};
use serde_json::{Map, Value, json};
use url::{Host, Url, form_urlencoded};

use crate::{
    Environment, Output,
    args::{self, Flags, Spec},
    control_client, with_newline,
};

pub(crate) fn subcommands(name: &str) -> &'static [&'static str] {
    match name {
        "worktree" => &["list", "create", "remove"],
        "session" => &["list", "start", "stop", "delete"],
        "terminal" => &["list", "read", "send"],
        "browser" => &["list", "open", "inspect", "screenshot", "diagnostics"],
        "inbox" => &["list", "read", "unread", "settle", "unsettle", "archive"],
        "chat" => &["list", "read", "send", "stop"],
        _ => &[],
    }
}

pub(crate) fn expected_subcommands(name: &str) -> &'static str {
    match name {
        "worktree" => r#""list", "create", or "remove""#,
        "session" => r#""list", "start", "stop", or "delete""#,
        "terminal" => r#""list", "read", or "send""#,
        "browser" => r#""list", "open", "inspect", "screenshot", or "diagnostics""#,
        "inbox" => r#""list", "read", "unread", "settle", "unsettle", or "archive""#,
        "chat" => r#""list", "read", "send", or "stop""#,
        _ => unreachable!("desktop command group"),
    }
}

pub(crate) fn spec(name: &str, action: &str) -> Spec {
    let (options, switches): (&[_], &[_]) = match (name, action) {
        ("worktree", "list") => (&["host", "repo"], &[]),
        ("worktree", "create") => (&["host", "repo", "branch", "base", "target"], &[]),
        ("worktree", "remove") => (&["host", "repo", "path"], &["force"]),
        ("session" | "terminal", "list") => (&["host"], &[]),
        ("session", "start") => (
            &[
                "host", "cwd", "agent", "name", "model", "prompt", "branch", "task",
            ],
            &["worktree"],
        ),
        ("terminal", "read") => (&["lines"], &[]),
        ("terminal", "send") => (&["text"], &["no-submit"]),
        ("browser", "open" | "inspect" | "screenshot" | "diagnostics") => (&["id"], &[]),
        ("inbox", "list") => (&["bucket"], &["unread"]),
        ("inbox", _) => (&["host", "event"], &["all"]),
        ("chat", "read") => (&["limit"], &["daily"]),
        ("chat", "send") => (&["message", "prompt", "model"], &["daily"]),
        ("chat", _) => (&[], &["daily"]),
        _ => (&[], &[]),
    };
    Spec::desktop(options, switches)
}

pub(crate) fn help() -> String {
    args::HELP.replacen(
        "Global Options:",
        "\
Desktop commands:
  worktree list [--host <id>] [--repo <path>]
  worktree create --repo <path> --branch <name> [--host <id>] [--base <ref>] [--target <path>]
  worktree remove <worktreePath> --repo <path> [--host <id>] [--force]
  session list [--host <id>]
  session start --cwd <path> [--host <id>] [--agent <id>] [--name <name>] [--model <id>]
                [--prompt <text>] [--worktree] [--branch <name>] [--task <name>]
  session stop|delete <sessionId>
  terminal list [--host <id>]
  terminal read <sessionId> [--lines <n>]
  terminal send <sessionId> --text <text> [--no-submit]
  browser list
  browser open <url> [--id <id>]
  browser inspect|screenshot|diagnostics [--id <id>]
  inbox list [--bucket <bucket>] [--unread]
  inbox read|unread|settle|unsettle|archive <threadKey> [--host <id>] [--event <id>]
  inbox read|unread|settle|unsettle|archive --all
  chat list [--daily]
  chat read <chatId> [--limit <n>] [--daily]
  chat send [<chatId>] --message <text> [--model <id>] [--daily]
  chat stop <chatId> [--daily]

Desktop discovery:
  ELO_CONTROL_SOCKET / ELO_CONTROL_URL, then cli-control.json in the desktop user data directory.
  ELO_CONTROL_TOKEN overrides the discovered token.
  ELO_DATA_DIR overrides profile discovery using ELO_PROFILE or MOSHI_HUB_DEV_SLOT.

Global Options:",
        1,
    )
}

#[derive(Debug)]
pub struct DesktopRequest {
    group: String,
    action: String,
    path: String,
    body: Option<Value>,
}

impl DesktopRequest {
    fn new(group: &str, action: &str, path: String, body: Option<Value>) -> Self {
        Self {
            group: group.into(),
            action: action.into(),
            path,
            body,
        }
    }

    pub(crate) fn from_autopilot(request: control_client::Request) -> Self {
        let mut body = request.body.expect("browser Autopilot always has a body");
        let action = body
            .as_object_mut()
            .expect("browser body is an object")
            .remove("action")
            .expect("browser action");
        let action = action.as_str().expect("browser action is text");
        Self::new(
            "browser",
            action,
            format!("/v1/desktop/browser/{action}"),
            Some(body),
        )
    }

    fn autopilot(&self) -> Option<control_client::Request> {
        if self.group != "browser"
            || !matches!(self.action.as_str(), "open" | "inspect" | "screenshot")
        {
            return None;
        }
        let mut body = json!({"action":self.action});
        if let Some(url) = self.body.as_ref().and_then(|body| body.get("url")) {
            body["url"] = url.clone();
        }
        Some(control_client::Request {
            action: control_client::Action::Browser,
            body: Some(body),
        })
    }
}

pub(crate) fn build(
    group: &str,
    action: &str,
    flags: &Flags<'_>,
) -> Result<DesktopRequest, String> {
    let mut path = format!("/v1/desktop/{group}/{action}");
    if action == "list" {
        flags.extra(0)?;
        let parameters = [
            ("hostId", flags.option("host")),
            ("repoPath", flags.option("repo")),
            ("bucket", flags.option("bucket")),
            ("unreadOnly", flags.has("unread").then_some("true")),
            ("daily", flags.has("daily").then_some("true")),
        ];
        let query = form_urlencoded::Serializer::new(String::new())
            .extend_pairs(
                parameters
                    .into_iter()
                    .filter_map(|(key, value)| Some((key, value?))),
            )
            .finish();
        if !query.is_empty() {
            path.push('?');
            path.push_str(&query);
        }
        return Ok(DesktopRequest::new(group, action, path, None));
    }

    let argument = |name| format!("Missing required <{name}> argument for `elo {group} {action}`.");
    let first = flags
        .positionals
        .first()
        .map(|part| part.trim())
        .filter(|part| !part.is_empty());
    let mut body = match (group, action) {
        ("worktree", "create") => {
            flags.extra(0)?;
            json!({"repoPath":flags.require("repo")?, "branchName":flags.require("branch")?})
        }
        ("worktree", "remove") => {
            let repo = flags.require("repo")?;
            let worktree = flags
                .options
                .get("path")
                .copied()
                .or(first)
                .map(str::trim)
                .filter(|path| !path.is_empty())
                .ok_or_else(|| argument("worktreePath"))?;
            flags.extra(usize::from(!flags.options.contains_key("path")))?;
            json!({"repoPath":repo, "worktreePath":worktree})
        }
        ("session", "start") => {
            flags.extra(0)?;
            json!({"cwd":flags.require("cwd")?})
        }
        ("session", "stop" | "delete") | ("terminal", "read") => {
            json!({"sessionId":flags.positional(&argument("sessionId"))?})
        }
        ("terminal", "send") => {
            let session = first.ok_or_else(|| argument("sessionId"))?;
            let value = flags
                .options
                .get("text")
                .or_else(|| flags.positionals.get(1));
            let text = value
                .filter(|value| !value.is_empty())
                .ok_or("Missing required --text <text> option for `elo terminal send`.")?;
            flags.extra(if flags.options.contains_key("text") {
                1
            } else {
                2
            })?;
            json!({"sessionId":session, "text":text, "submit":!flags.has("no-submit")})
        }
        ("browser", "open") => {
            json!({"url":flags.positional("Missing required <url> argument for `moshi browser open`.")?})
        }
        ("browser", _) => {
            flags.extra(0)?;
            json!({})
        }
        ("inbox", _) => {
            if !flags.has("all") && first.is_none() {
                return Err(format!(
                    "Missing required <threadKey> argument (or --all) for `elo inbox {action}`."
                ));
            }
            flags.extra(usize::from(first.is_some()))?;
            path = "/v1/desktop/inbox/action".into();
            let mut body = json!({"action":action});
            if let Some(key) = first {
                body["threadKey"] = json!(key);
            }
            body
        }
        ("chat", "read" | "stop") => {
            json!({"chatId":flags.positional(&argument("chatId"))?})
        }
        ("chat", "send") => {
            if first.is_none() && !flags.has("daily") {
                return Err(
                    "Missing required <chatId> argument for `elo chat send` (or pass --daily)."
                        .into(),
                );
            }
            let option = flags
                .options
                .get("message")
                .or_else(|| flags.options.get("prompt"));
            let message = option
                .or_else(|| flags.positionals.get(1))
                .map(|value| value.trim())
                .filter(|value| !value.is_empty())
                .ok_or("Missing required --message <text> option for `elo chat send`.")?;
            flags.extra(if option.is_some() {
                usize::from(first.is_some())
            } else {
                2
            })?;
            let mut body = json!({"message":message});
            if let Some(chat) = first {
                body["chatId"] = json!(chat);
            }
            body
        }
        _ => unreachable!("validated desktop subcommand"),
    };
    let object = body.as_object_mut().expect("desktop request object");
    for (flag, key) in [
        ("host", "hostId"),
        ("base", "baseRef"),
        ("target", "targetPath"),
        ("branch", "branchName"),
        ("task", "taskName"),
        ("name", "name"),
        ("agent", "agent"),
        ("model", "model"),
        ("id", "id"),
        ("event", "eventId"),
    ] {
        insert(object, key, flags.option(flag).map(|value| json!(value)));
    }
    if group == "session" {
        insert(
            object,
            "prompt",
            flags.option("prompt").map(|value| json!(value)),
        );
    }
    for flag in ["force", "all", "daily"] {
        insert(object, flag, flags.has(flag).then_some(Value::Bool(true)));
    }
    insert(
        object,
        "checkout",
        flags.has("worktree").then(|| json!("worktree")),
    );
    for (flag, max) in [("lines", 2000), ("limit", 500)] {
        if let Some(raw) = flags.options.get(flag) {
            let raw = raw.trim();
            let value = raw
                .parse::<u32>()
                .ok()
                .filter(|value| {
                    (1..=max).contains(value) && raw.bytes().all(|byte| byte.is_ascii_digit())
                })
                .ok_or_else(|| format!("--{flag} must be an integer between 1 and {max}."))?;
            object.insert(flag.into(), json!(value));
        }
    }
    Ok(DesktopRequest::new(group, action, path, Some(body)))
}

fn insert(object: &mut Map<String, Value>, key: &str, value: Option<Value>) {
    if let Some(value) = value {
        object.insert(key.into(), value);
    }
}

enum Transport {
    Unix(PathBuf),
    Tcp(String),
}

struct Endpoint {
    transport: Transport,
    token: Option<String>,
}

fn env_text<'a>(env: &'a Environment, key: &str) -> Option<&'a str> {
    env.text(key)
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

pub(crate) fn has_autopilot(env: &Environment) -> bool {
    env_text(env, "MOSHI_API_URL").is_some() && env_text(env, "MOSHI_RUN_TOKEN").is_some()
}

fn profiles(env: &Environment) -> Vec<&str> {
    if let Some(profile) = env_text(env, "ELO_PROFILE") {
        return vec![match profile.to_ascii_lowercase().as_str() {
            "prod" | "production" | "default" => "moshi-hub",
            "dev" => "moshi-hub-dev",
            "dev2" => "moshi-hub-dev2",
            "v5" => "moshi-hub-v5",
            "local-voice" => "moshi-hub-local-voice",
            "focus-dev" | "focus" => "moshi-hub-focus-dev",
            "preview" => "moshi-hub-preview",
            "voice-test" => "moshi-hub-voice-test",
            _ => profile,
        }];
    }
    if let Some(slot) = env_text(env, "MOSHI_HUB_DEV_SLOT") {
        return vec![match slot {
            "2" => "moshi-hub-dev2",
            "5" => "moshi-hub-v5",
            "6" => "moshi-hub-local-voice",
            "focus" => "moshi-hub-focus-dev",
            _ => "moshi-hub-dev",
        }];
    }
    vec!["moshi-hub", "moshi-hub-dev"]
}

fn discovery_paths(env: &Environment, platform: &str, home: &Path) -> Vec<PathBuf> {
    if let Some(data) = env_text(env, "ELO_DATA_DIR") {
        return vec![Path::new(data).join("cli-control.json")];
    }
    let root = match platform {
        "macos" => home.join("Library").join("Application Support"),
        "windows" => env_text(env, "APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Roaming")),
        _ => env_text(env, "XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config")),
    };
    profiles(env)
        .into_iter()
        .map(|profile| root.join(profile).join("cli-control.json"))
        .collect()
}

fn read_discovery(path: &Path) -> Result<Option<Endpoint>, String> {
    let contents = match std::fs::read(path) {
        Ok(contents) => contents,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(format!(
                "Invalid desktop control discovery file at {}: {error}",
                path.display()
            ));
        }
    };
    let value: Value = serde_json::from_slice(&contents).map_err(|error| {
        format!(
            "Invalid desktop control discovery file at {}: {error}",
            path.display()
        )
    })?;
    if !value.is_object() {
        return Err(format!(
            "Invalid desktop control discovery file at {}.",
            path.display()
        ));
    }
    let field = |key| {
        value[key]
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
    };
    let transport = field("socketPath")
        .map(|socket| Transport::Unix(socket.into()))
        .or_else(|| field("url").map(|url| Transport::Tcp(url.trim_end_matches('/').into())))
        .ok_or_else(|| {
            format!(
                "Discovery file {} is missing both socketPath and url.",
                path.display()
            )
        })?;
    Ok(Some(Endpoint {
        transport,
        token: field("token").map(str::to_owned),
    }))
}

fn discover(env: &Environment, platform: &str, home: &Path) -> Result<Endpoint, String> {
    let token = env_text(env, "ELO_CONTROL_TOKEN").map(str::to_owned);
    let explicit = env_text(env, "ELO_CONTROL_SOCKET")
        .map(|socket| Transport::Unix(socket.into()))
        .or_else(|| {
            env_text(env, "ELO_CONTROL_URL")
                .map(|url| Transport::Tcp(url.trim_end_matches('/').into()))
        });
    let candidates = discovery_paths(env, platform, home);
    let find = || {
        for path in &candidates {
            if let Some(endpoint) = read_discovery(path)? {
                return Ok(Some(endpoint));
            }
        }
        Ok::<_, String>(None)
    };
    if let Some(transport) = explicit {
        let token = match token {
            Some(token) => Some(token),
            None => find()?.and_then(|endpoint| endpoint.token),
        };
        return Ok(Endpoint { transport, token });
    }
    if let Some(mut endpoint) = find()? {
        endpoint.token = token.or(endpoint.token);
        return Ok(endpoint);
    }
    let checked = candidates
        .iter()
        .map(|path| path.display().to_string())
        .collect::<Vec<_>>()
        .join(", ");
    Err(format!(
        "ELO desktop control server is not running (checked {checked}). Start the ELO desktop app or set ELO_CONTROL_SOCKET / ELO_CONTROL_URL."
    ))
}

fn loopback_tcp(url: &Url) -> bool {
    url.scheme() == "http"
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && match url.host() {
            Some(Host::Domain("localhost")) => true,
            Some(Host::Ipv4(ip)) => ip.is_loopback(),
            Some(Host::Ipv6(ip)) => ip.is_loopback(),
            _ => false,
        }
}

async fn send(endpoint: Endpoint, request: &DesktopRequest) -> Result<Value, String> {
    let client = Client::builder()
        .no_proxy()
        .http1_only()
        // Desktop discovery only supports local HTTP transports.
        .tls_built_in_root_certs(false)
        .resolve_to_addrs(
            "localhost",
            &[
                std::net::SocketAddr::from(([127, 0, 0, 1], 0)),
                std::net::SocketAddr::from((std::net::Ipv6Addr::LOCALHOST, 0)),
            ],
        )
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10));
    let (client, target, location, unix) = match endpoint.transport {
        Transport::Unix(socket) => {
            #[cfg(unix)]
            {
                (
                    client.unix_socket(socket.as_path()),
                    format!("http://localhost{}", request.path),
                    socket.display().to_string(),
                    true,
                )
            }
            #[cfg(not(unix))]
            return Err(format!(
                "Unix socket {} is unavailable on this platform. Set ELO_CONTROL_URL to a loopback HTTP address.",
                socket.display()
            ));
        }
        Transport::Tcp(base) => {
            let base = Url::parse(&base)
                .ok()
                .filter(|url| loopback_tcp(url) && url.query().is_none())
                .ok_or("ELO_CONTROL_URL must be a loopback HTTP URL.")?;
            let target = format!("{}{}", base.as_str().trim_end_matches('/'), request.path);
            (client, target.clone(), target, false)
        }
    };
    let failed =
        |message| format!("Failed to reach ELO DesktopControlServer at {location}: {message}");
    let transport_error = |error: reqwest::Error| {
        let mut message = error.to_string();
        let mut source = std::error::Error::source(&error);
        while let Some(cause) = source {
            message.push_str(&format!(": {cause}"));
            source = cause.source();
        }
        failed(message)
    };
    let client = client.build().map_err(transport_error)?;
    let method = if request.body.is_some() {
        Method::POST
    } else {
        Method::GET
    };
    let mut wire = client
        .request(method, &target)
        .header(header::ACCEPT, "application/json");
    if let Some(token) = endpoint.token {
        wire = wire.bearer_auth(token);
    }
    if let Some(payload) = &request.body {
        wire = wire
            .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
            .body(payload.to_string());
    }
    let response = wire.send().await.map_err(transport_error)?;
    let status = response.status();
    let response = response.text().await.map_err(transport_error)?;
    let parsed = parse_envelope(status, response);
    if unix { parsed.map_err(failed) } else { parsed }
}

fn parse_envelope(status: StatusCode, text: String) -> Result<Value, String> {
    let parsed = serde_json::from_str::<Value>(&text)
        .ok()
        .filter(Value::is_object);
    let error = parsed
        .as_ref()
        .and_then(|value| value.get("error"))
        .and_then(Value::as_str);
    if !status.is_success() {
        return Err(error
            .filter(|error| !error.trim().is_empty())
            .map(str::to_owned)
            .or_else(|| (!text.trim().is_empty()).then(|| text.trim().to_owned()))
            .unwrap_or_else(|| {
                format!(
                    "HTTP {} {}",
                    status.as_u16(),
                    status.canonical_reason().unwrap_or_default()
                )
            }));
    }
    if parsed.as_ref().is_some_and(|value| value["ok"] == false) {
        return Err(error
            .unwrap_or("DesktopControlServer returned ok: false.")
            .to_owned());
    }
    Ok(parsed.map_or(Value::String(text), |mut parsed| {
        parsed
            .as_object_mut()
            .and_then(|object| object.remove("result"))
            .unwrap_or(parsed)
    }))
}

pub(crate) async fn execute(
    request: DesktopRequest,
    env: &Environment,
    json: bool,
) -> Result<Output, String> {
    if has_autopilot(env)
        && let Some(request) = request.autopilot()
    {
        let response = control_client::call(&request, env).await?;
        return Ok(Output::result(0, json, &response.result, || {
            response.human(request.action)
        }));
    }
    let home = env
        .os("HOME")
        .map(PathBuf::from)
        .or_else(|| env.home())
        .unwrap_or_default();
    let endpoint = discover(env, std::env::consts::OS, &home)?;
    let result = send(endpoint, &request).await?;
    Ok(Output::result(0, json, &result, || {
        human(&request, &result)
    }))
}

fn display(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Object(_) => "[object Object]".into(),
        Value::Array(values) => values
            .iter()
            .map(|value| {
                if value.is_null() {
                    String::new()
                } else {
                    display(value)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        _ => value.to_string(),
    }
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::String(text) => !text.is_empty(),
        Value::Number(number) => number.as_f64() != Some(0.0),
        _ => true,
    }
}

fn human(request: &DesktopRequest, result: &Value) -> String {
    if let Some(text) = result.as_str() {
        return with_newline(text.to_owned());
    }
    if request.group == "terminal"
        && request.action == "read"
        && let Some(output) = result["output"].as_str()
    {
        return with_newline(output.to_owned());
    }
    if request.action == "list" {
        let (key, empty) = match request.group.as_str() {
            "worktree" => ("worktrees", "No worktrees found."),
            "session" => ("sessions", "No sessions found."),
            "terminal" => ("terminals", "No terminals found."),
            "browser" => ("tabs", "No open browser tabs."),
            "inbox" => ("items", "Inbox is empty."),
            "chat" => ("chats", "No chats found."),
            _ => unreachable!("desktop command group"),
        };
        if let Some(items) = result[key].as_array() {
            if items.is_empty() {
                return with_newline(empty.into());
            }
            let lines: Vec<_> = items
                .iter()
                .map(|item| {
                    let get = |key: &str, default: &str| {
                        item.get(key)
                            .filter(|value| !value.is_null())
                            .map_or_else(|| default.to_owned(), display)
                    };
                    match request.group.as_str() {
                        "worktree" => format!(
                            "{}  [{}]{}",
                            get("path", ""),
                            get("branch", "detached"),
                            if truthy(&item["isMain"]) {
                                " (main)"
                            } else {
                                ""
                            }
                        ),
                        "session" | "terminal" => format!(
                            "{}  [{}]  {}  {}",
                            get(if key == "sessions" { "id" } else { "sessionId" }, ""),
                            get("state", "unknown"),
                            get("name", ""),
                            get("cwd", "")
                        ),
                        "browser" => format!(
                            "{}  {}{}",
                            get("id", ""),
                            get("url", ""),
                            if truthy(&item["title"]) {
                                format!("  ({})", display(&item["title"]))
                            } else {
                                String::new()
                            }
                        ),
                        "inbox" => format!(
                            "[{}] {}  {}{}",
                            get("bucket", ""),
                            get("threadKey", ""),
                            get("title", ""),
                            if truthy(&item["unread"]) {
                                " (unread)"
                            } else {
                                ""
                            }
                        ),
                        "chat" => format!("{}  {}", get("id", ""), get("title", &get("name", ""))),
                        _ => unreachable!("desktop command group"),
                    }
                })
                .collect();
            return with_newline(lines.join("\n"));
        }
    }
    with_newline(serde_json::to_string_pretty(result).expect("serializing JSON value"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{
        io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
        net::TcpListener,
    };

    struct Scenario {
        argv: &'static [&'static str],
        path: &'static str,
        body: Option<Value>,
    }

    fn routes() -> Vec<Scenario> {
        let mut routes = vec![
            Scenario {
                argv: &[
                    "worktree",
                    "list",
                    "--host",
                    " host/a ",
                    "--repo=/path with space",
                ],
                path: "/v1/desktop/worktree/list?hostId=host%2Fa&repoPath=%2Fpath+with+space",
                body: None,
            },
            Scenario {
                argv: &[
                    "worktree",
                    "create",
                    "--repo=/repo",
                    "--branch",
                    "feat/one",
                    "--base=main",
                    "--target=/work",
                    "--host=host",
                ],
                path: "/v1/desktop/worktree/create",
                body: Some(
                    json!({"repoPath":"/repo","branchName":"feat/one","baseRef":"main","targetPath":"/work","hostId":"host"}),
                ),
            },
            Scenario {
                argv: &["worktree", "remove", "--repo=/repo", "/work", "--force"],
                path: "/v1/desktop/worktree/remove",
                body: Some(json!({"repoPath":"/repo","worktreePath":"/work","force":true})),
            },
            Scenario {
                argv: &["worktree", "remove", "--repo=/repo", "--path=/work"],
                path: "/v1/desktop/worktree/remove",
                body: Some(json!({"repoPath":"/repo","worktreePath":"/work"})),
            },
            Scenario {
                argv: &["session", "list", "--host", "host"],
                path: "/v1/desktop/session/list?hostId=host",
                body: None,
            },
            Scenario {
                argv: &[
                    "session",
                    "start",
                    "--cwd=/repo",
                    "--worktree",
                    "--branch=feat",
                    "--prompt= hi ",
                    "--task=task",
                    "--agent=agent",
                    "--name=name",
                    "--model=model",
                    "--host=host",
                ],
                path: "/v1/desktop/session/start",
                body: Some(
                    json!({"cwd":"/repo","checkout":"worktree","branchName":"feat","prompt":"hi","taskName":"task","agent":"agent","name":"name","model":"model","hostId":"host"}),
                ),
            },
            Scenario {
                argv: &["session", "stop", "s1"],
                path: "/v1/desktop/session/stop",
                body: Some(json!({"sessionId":"s1"})),
            },
            Scenario {
                argv: &["session", "delete", "s2"],
                path: "/v1/desktop/session/delete",
                body: Some(json!({"sessionId":"s2"})),
            },
            Scenario {
                argv: &["terminal", "list", "--host="],
                path: "/v1/desktop/terminal/list",
                body: None,
            },
            Scenario {
                argv: &["terminal", "read", "s1", "--lines", "00200"],
                path: "/v1/desktop/terminal/read",
                body: Some(json!({"sessionId":"s1","lines":200})),
            },
            Scenario {
                argv: &[
                    "terminal",
                    "send",
                    "s1",
                    "--no-submit",
                    "--text",
                    "  你好\n ",
                ],
                path: "/v1/desktop/terminal/send",
                body: Some(json!({"sessionId":"s1","text":"  你好\n ","submit":false})),
            },
            Scenario {
                argv: &["terminal", "send", "s1", "--", "--json"],
                path: "/v1/desktop/terminal/send",
                body: Some(json!({"sessionId":"s1","text":"--json","submit":true})),
            },
            Scenario {
                argv: &["browser", "list"],
                path: "/v1/desktop/browser/list",
                body: None,
            },
            Scenario {
                argv: &["browser", "open", " http://localhost:5173 ", "--id=tab"],
                path: "/v1/desktop/browser/open",
                body: Some(json!({"url":"http://localhost:5173","id":"tab"})),
            },
            Scenario {
                argv: &["browser", "inspect"],
                path: "/v1/desktop/browser/inspect",
                body: Some(json!({})),
            },
            Scenario {
                argv: &["browser", "screenshot", "--id=tab"],
                path: "/v1/desktop/browser/screenshot",
                body: Some(json!({"id":"tab"})),
            },
            Scenario {
                argv: &["browser", "diagnostics", "--id=tab"],
                path: "/v1/desktop/browser/diagnostics",
                body: Some(json!({"id":"tab"})),
            },
            Scenario {
                argv: &["inbox", "list", "--bucket=inbox", "--unread"],
                path: "/v1/desktop/inbox/list?bucket=inbox&unreadOnly=true",
                body: None,
            },
            Scenario {
                argv: &["chat", "list", "--daily"],
                path: "/v1/desktop/chat/list?daily=true",
                body: None,
            },
            Scenario {
                argv: &["chat", "read", "c1", "--limit=500", "--daily"],
                path: "/v1/desktop/chat/read",
                body: Some(json!({"chatId":"c1","daily":true,"limit":500})),
            },
            Scenario {
                argv: &[
                    "chat",
                    "send",
                    "--daily",
                    "--prompt",
                    " hello ",
                    "--model=m",
                ],
                path: "/v1/desktop/chat/send",
                body: Some(json!({"daily":true,"message":"hello","model":"m"})),
            },
            Scenario {
                argv: &["chat", "send", "c1", " message "],
                path: "/v1/desktop/chat/send",
                body: Some(json!({"chatId":"c1","message":"message"})),
            },
            Scenario {
                argv: &["chat", "stop", "c1", "--daily"],
                path: "/v1/desktop/chat/stop",
                body: Some(json!({"chatId":"c1","daily":true})),
            },
        ];
        for (argv, body) in [
            (
                &["inbox", "read", "session:1", "--host=h", "--event=e"][..],
                json!({"action":"read","threadKey":"session:1","hostId":"h","eventId":"e"}),
            ),
            (
                &["inbox", "unread", "session:1"][..],
                json!({"action":"unread","threadKey":"session:1"}),
            ),
            (
                &["inbox", "settle", "--all"][..],
                json!({"action":"settle","all":true}),
            ),
            (
                &["inbox", "unsettle", "session:1"][..],
                json!({"action":"unsettle","threadKey":"session:1"}),
            ),
            (
                &["inbox", "archive", "--all"][..],
                json!({"action":"archive","all":true}),
            ),
        ] {
            routes.push(Scenario {
                argv,
                path: "/v1/desktop/inbox/action",
                body: Some(body),
            });
        }
        routes
    }

    async fn serve_one<S: AsyncRead + AsyncWrite + Unpin>(
        stream: S,
        expected: &Scenario,
        token: &str,
        status: &str,
        response: &str,
    ) {
        let mut stream = BufReader::new(stream);
        let mut line = String::new();
        stream.read_line(&mut line).await.unwrap();
        let method = if expected.body.is_some() {
            "POST"
        } else {
            "GET"
        };
        assert_eq!(line, format!("{method} {} HTTP/1.1\r\n", expected.path));
        let mut headers = std::collections::HashMap::new();
        loop {
            line.clear();
            let count = stream.read_line(&mut line).await.unwrap();
            assert!(count > 0);
            if line == "\r\n" {
                break;
            }
            let (key, value) = line.split_once(':').unwrap();
            headers.insert(key.to_ascii_lowercase(), value.trim().to_owned());
        }
        assert_eq!(headers["authorization"], format!("Bearer {token}"));
        assert_eq!(headers["accept"], "application/json");
        if let Some(body) = &expected.body {
            assert_eq!(headers["content-type"], "application/json; charset=utf-8");
            let mut bytes = vec![0; headers["content-length"].parse().unwrap()];
            stream.read_exact(&mut bytes).await.unwrap();
            assert_eq!(&serde_json::from_slice::<Value>(&bytes).unwrap(), body);
        }
        // Use HTTP/1.1 chunked encoding on both transports.
        let wire = format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{response}\r\n0\r\n\r\n",
            response.len()
        );
        stream.write_all(wire.as_bytes()).await.unwrap();
        stream.flush().await.unwrap();
    }

    async fn invoke(args: &[&str], env: &Environment, json: bool) -> Output {
        let argv = json
            .then_some("--json")
            .into_iter()
            .chain(args.iter().copied())
            .map(str::to_owned)
            .collect::<Vec<_>>();
        crate::run(
            &argv,
            crate::Context {
                cwd: Path::new("."),
                env,
                skill_path: None,
            },
        )
        .await
    }

    const DESKTOP_RESPONSE: &str = r#"{"ok":true,"result":{"response":"桌面"}}"#;

    async fn round_trip_routes(env: &Environment, scenarios: &[Scenario]) {
        for scenario in scenarios {
            let output = invoke(scenario.argv, env, true).await;
            assert_eq!(output.code, 0, "{:?}: {output:?}", scenario.argv);
            assert!(output.stderr.is_empty());
            assert_eq!(
                serde_json::from_str::<Value>(&output.stdout).unwrap(),
                serde_json::from_str::<Value>(DESKTOP_RESPONSE).unwrap()
            );
        }
    }

    #[tokio::test]
    async fn every_desktop_subcommand_round_trips_over_loopback_tcp() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let env = Environment::from_pairs([
            (
                "ELO_CONTROL_URL",
                format!("http://{}/", listener.local_addr().unwrap()),
            ),
            ("ELO_CONTROL_TOKEN", "fixture".into()),
        ]);
        let scenarios = routes();
        let server = async {
            for scenario in &scenarios {
                let (stream, _) = listener.accept().await.unwrap();
                serve_one(stream, scenario, "fixture", "200 OK", DESKTOP_RESPONSE).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(15), async {
            tokio::join!(server, round_trip_routes(&env, &scenarios));
        })
        .await
        .unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn every_desktop_subcommand_round_trips_over_discovered_unix_socket() {
        let directory = tempfile::tempdir().unwrap();
        let socket = directory.path().join("control.sock");
        let listener = tokio::net::UnixListener::bind(&socket).unwrap();
        std::fs::write(
            directory.path().join("cli-control.json"),
            json!({"socketPath":socket,"url":"http://127.0.0.1:1","token":"fixture"}).to_string(),
        )
        .unwrap();
        let env = Environment::from_pairs([("ELO_DATA_DIR", directory.path().as_os_str())]);
        let scenarios = routes();
        let server = async {
            for scenario in &scenarios {
                let (stream, _) = listener.accept().await.unwrap();
                serve_one(stream, scenario, "fixture", "200 OK", DESKTOP_RESPONSE).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(15), async {
            tokio::join!(server, round_trip_routes(&env, &scenarios));
        })
        .await
        .unwrap();
    }

    #[test]
    fn discovery_respects_profile_slot_data_directory_and_explicit_precedence() {
        let home = tempfile::tempdir().unwrap();
        let dev2 = home
            .path()
            .join("Library/Application Support/moshi-hub-dev2");
        std::fs::create_dir_all(&dev2).unwrap();
        std::fs::write(
            dev2.join("cli-control.json"),
            r#"{"socketPath":"/tmp/dev2.sock","token":"discovered"}"#,
        )
        .unwrap();
        let resolve = |pairs: &[(&str, &str)]| {
            discover(
                &Environment::from_pairs(pairs.iter().copied()),
                "macos",
                home.path(),
            )
            .unwrap()
        };

        let slot = resolve(&[("MOSHI_HUB_DEV_SLOT", "2")]);
        assert!(
            matches!(slot.transport, Transport::Unix(path) if path == Path::new("/tmp/dev2.sock"))
        );
        let profile = resolve(&[
            ("MOSHI_HUB_DEV_SLOT", "5"),
            ("ELO_PROFILE", "DEV2"),
            ("ELO_CONTROL_TOKEN", " override "),
        ]);
        assert_eq!(profile.token.as_deref(), Some("override"));
        let socket = resolve(&[
            ("MOSHI_HUB_DEV_SLOT", "2"),
            ("ELO_CONTROL_URL", "http://localhost:1"),
            ("ELO_CONTROL_SOCKET", "/tmp/explicit.sock"),
        ]);
        assert!(
            matches!(socket.transport, Transport::Unix(path) if path == Path::new("/tmp/explicit.sock"))
        );
        assert_eq!(socket.token.as_deref(), Some("discovered"));
        let tcp = resolve(&[
            ("MOSHI_HUB_DEV_SLOT", "2"),
            ("ELO_CONTROL_URL", "http://localhost:9///"),
        ]);
        assert!(matches!(tcp.transport, Transport::Tcp(url) if url == "http://localhost:9"));
        assert_eq!(tcp.token.as_deref(), Some("discovered"));
        std::fs::write(home.path().join("cli-control.json"), "invalid").unwrap();
        let explicit_token = resolve(&[
            ("ELO_DATA_DIR", home.path().to_str().unwrap()),
            ("ELO_CONTROL_SOCKET", "/tmp/only.sock"),
            ("ELO_CONTROL_TOKEN", "explicit"),
        ]);
        assert_eq!(explicit_token.token.as_deref(), Some("explicit"));
        let bad = Environment::from_pairs([("ELO_DATA_DIR", home.path().as_os_str())]);
        assert!(
            discover(&bad, "macos", home.path())
                .err()
                .unwrap()
                .contains("Invalid desktop control discovery file")
        );
        let env = Environment::from_pairs([
            ("XDG_CONFIG_HOME", "/xdg"),
            ("APPDATA", "C:/AppData"),
            ("ELO_PROFILE", "focus-dev"),
        ]);
        assert_eq!(
            discovery_paths(&env, "linux", home.path()),
            [PathBuf::from("/xdg/moshi-hub-focus-dev/cli-control.json")]
        );
        assert_eq!(
            discovery_paths(&env, "windows", home.path()),
            [PathBuf::from(
                "C:/AppData/moshi-hub-focus-dev/cli-control.json"
            )]
        );
    }

    #[tokio::test]
    async fn browser_prefers_autopilot_for_its_three_actions_and_uses_desktop_for_diagnostics() {
        let autopilot = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let desktop = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let api = format!("http://{}", autopilot.local_addr().unwrap());
        let desktop_url = format!("http://{}", desktop.local_addr().unwrap());
        let env = Environment::from_pairs([
            ("MOSHI_API_URL", api.as_str()),
            ("MOSHI_RUN_TOKEN", "run"),
            ("ELO_CONTROL_URL", desktop_url.as_str()),
            ("ELO_CONTROL_TOKEN", "desktop"),
        ]);
        let partial = Environment::from_pairs([
            ("MOSHI_API_URL", api.as_str()),
            ("ELO_CONTROL_URL", desktop_url.as_str()),
            ("ELO_CONTROL_TOKEN", "desktop"),
        ]);
        let scenarios = [
            Scenario {
                argv: &["browser", "open", "https://example.test", "--id=ignored"],
                path: "/v1/browser",
                body: Some(json!({"action":"open","url":"https://example.test"})),
            },
            Scenario {
                argv: &["browser", "inspect"],
                path: "/v1/browser",
                body: Some(json!({"action":"inspect"})),
            },
            Scenario {
                argv: &["browser", "screenshot", "--id=ignored"],
                path: "/v1/browser",
                body: Some(json!({"action":"screenshot"})),
            },
            Scenario {
                argv: &["browser", "list"],
                path: "/v1/desktop/browser/list",
                body: None,
            },
            Scenario {
                argv: &["browser", "diagnostics", "--id=tab"],
                path: "/v1/desktop/browser/diagnostics",
                body: Some(json!({"id":"tab"})),
            },
            Scenario {
                argv: &["browser", "open", "https://example.test"],
                path: "/v1/desktop/browser/open",
                body: Some(json!({"url":"https://example.test"})),
            },
        ];
        let server = async {
            for scenario in &scenarios {
                let (listener, token) = if scenario.path == "/v1/browser" {
                    (&autopilot, "run")
                } else {
                    (&desktop, "desktop")
                };
                let (stream, _) = listener.accept().await.unwrap();
                serve_one(stream, scenario, token, "200 OK", DESKTOP_RESPONSE).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(15), async {
            tokio::join!(server, async {
                round_trip_routes(&env, &scenarios[..5]).await;
                round_trip_routes(&partial, &scenarios[5..]).await;
            });
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn usage_and_server_errors_keep_the_json_envelope() {
        let empty = Environment::default();
        for (args, message) in [
            (
                &["terminal", "read", "s", "--lines=2001"][..],
                "--lines must be an integer between 1 and 2000.",
            ),
            (
                &["chat", "send", "--daily"][..],
                "Missing required --message <text> option for `elo chat send`.",
            ),
            (
                &["worktree", "remove", "/work"][..],
                "Missing required option: --repo <value>",
            ),
        ] {
            let output = invoke(args, &empty, true).await;
            assert_eq!(output.code, 1);
            assert_eq!(
                serde_json::from_str::<Value>(&output.stdout).unwrap(),
                json!({"ok":false,"error":message})
            );
        }
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let env = Environment::from_pairs([
            (
                "ELO_CONTROL_URL",
                format!("http://{}", listener.local_addr().unwrap()),
            ),
            ("ELO_CONTROL_TOKEN", "fixture".into()),
        ]);
        let scenario = Scenario {
            argv: &["inbox", "list"],
            path: "/v1/desktop/inbox/list",
            body: None,
        };
        let (_, output) = tokio::join!(
            async {
                let (stream, _) = listener.accept().await.unwrap();
                serve_one(
                    stream,
                    &scenario,
                    "fixture",
                    "403 Forbidden",
                    r#"{"ok":false,"error":"permission denied"}"#,
                )
                .await;
            },
            invoke(scenario.argv, &env, true)
        );
        assert_eq!(output.code, 1);
        assert_eq!(
            serde_json::from_str::<Value>(&output.stdout).unwrap(),
            json!({"ok":false,"error":"permission denied"})
        );
    }
}
