use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::sync::OnceLock;
use std::time::Duration;

use reqwest::{Client, Method, header};
use serde::de::{Deserialize, Deserializer, MapAccess, Visitor};
use serde_json::{Value, value::RawValue};

use crate::{Environment, with_newline};

#[derive(Clone, Copy, Debug)]
pub enum Action {
    Status,
    WorkerSpawn,
    WorkerWait,
    Ask,
    Verify,
    FindingAdd,
    Browser,
}

impl Action {
    fn path(self) -> &'static str {
        match self {
            Self::Status => "/v1/status",
            Self::WorkerSpawn => "/v1/worker/spawn",
            Self::WorkerWait => "/v1/worker/wait",
            Self::Ask => "/v1/ask",
            Self::Verify => "/v1/verify",
            Self::FindingAdd => "/v1/finding/add",
            Self::Browser => "/v1/browser",
        }
    }
}

#[derive(Debug)]
pub struct Request {
    pub action: Action,
    pub body: Option<Value>,
}

pub struct Response {
    pub result: Value,
    status_fields: Option<String>,
}

const MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
static CONTROL_CLIENT: OnceLock<Client> = OnceLock::new();

enum SendError {
    Transport(reqwest::Error),
    Oversized,
}
impl From<reqwest::Error> for SendError {
    fn from(error: reqwest::Error) -> Self {
        Self::Transport(error)
    }
}

fn append_chunk(body: &mut Vec<u8>, chunk: &[u8]) -> Result<(), SendError> {
    if chunk.len() > MAX_RESPONSE_BYTES - body.len() {
        return Err(SendError::Oversized);
    }
    body.extend_from_slice(chunk);
    Ok(())
}

pub async fn call(request: &Request, env: &Environment) -> Result<Response, String> {
    call_with(
        request,
        env,
        async |client: Client, request: reqwest::Request| {
            let mut response = client.execute(request).await?;
            let status = response.status();
            let length = response.content_length().unwrap_or_default();
            if length > MAX_RESPONSE_BYTES as u64 {
                return Err(SendError::Oversized);
            }
            let mut bytes = Vec::with_capacity(length as usize);
            while let Some(chunk) = response.chunk().await? {
                append_chunk(&mut bytes, &chunk)?;
            }
            let text = String::from_utf8(bytes)
                .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned());
            Ok((status, text))
        },
    )
    .await
}

async fn call_with<F>(request: &Request, env: &Environment, send: F) -> Result<Response, String>
where
    F: AsyncFnOnce(Client, reqwest::Request) -> Result<(reqwest::StatusCode, String), SendError>,
{
    let required = |key| {
        env.text(key)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                format!("{key} is not set. Run this CLI inside an ELO Autopilot session.")
            })
    };
    let base = required("MOSHI_API_URL")?.trim_end_matches('/');
    let token = required("MOSHI_RUN_TOKEN")?;
    // The server associates the run with the bearer grant. MOSHI_RUN_ID is informational.
    let target = format!("{base}{}", request.action.path());
    let transport_error = |err: reqwest::Error| {
        let mut message = format!("Failed to reach ELO ControlServer at {target}: {err}");
        let mut source = std::error::Error::source(&err);
        while let Some(cause) = source {
            write!(message, ": {cause}").expect("writing to a String");
            source = cause.source();
        }
        message
    };
    // Decisions, verification and worker waits can legitimately block indefinitely.
    let client = match CONTROL_CLIENT.get() {
        Some(client) => client.clone(),
        None => {
            let client = Client::builder()
                .no_proxy()
                .connect_timeout(Duration::from_secs(10))
                .pool_max_idle_per_host(4)
                .build()
                .map_err(&transport_error)?;
            CONTROL_CLIENT.get_or_init(|| client).clone()
        }
    };
    let method = if request.body.is_some() {
        Method::POST
    } else {
        Method::GET
    };
    let mut builder = client
        .request(method, &target)
        .bearer_auth(token)
        .header(header::ACCEPT, "application/json");
    if let Some(body) = &request.body {
        builder = builder
            .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
            .json(body);
    }
    let wire = builder.build().map_err(&transport_error)?;
    let (status, text) = send(client, wire).await.map_err(|error| match error {
        SendError::Transport(error) => transport_error(error),
        SendError::Oversized => "ControlServer response exceeds 8 MiB".to_string(),
    })?;
    decode(request.action, status, text)
}

fn decode(action: Action, status: reqwest::StatusCode, text: String) -> Result<Response, String> {
    let fields = serde_json::from_str::<BTreeMap<String, &RawValue>>(&text).ok();
    let field = |name| fields.as_ref().and_then(|fields| fields.get(name).copied());
    let error = field("error").and_then(|raw| serde_json::from_str::<String>(raw.get()).ok());
    if !status.is_success() {
        return Err(error
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| {
                if text.trim().is_empty() {
                    format!("HTTP {status}")
                } else {
                    text.trim().to_owned()
                }
            }));
    }
    if field("ok").is_some_and(|raw| raw.get() == "false") {
        return Err(error.unwrap_or_else(|| "ControlServer returned ok: false.".to_owned()));
    }
    if fields.is_none() {
        return Ok(Response {
            result: Value::String(text),
            status_fields: None,
        });
    }

    let raw = field("result").map_or(text.as_str(), RawValue::get);
    let status_fields = if matches!(action, Action::Status) && raw.trim_start().starts_with('{') {
        serde_json::from_str::<StatusFields>(raw)
            .ok()
            .map(|fields| fields.0)
    } else {
        None
    };
    let result = serde_json::from_str(raw)
        .map_err(|error| format!("Invalid ControlServer response: {error}"))?;
    Ok(Response {
        result,
        status_fields,
    })
}

// A status report uses the server's property order, including the ordering within nested JSON.
struct StatusFields(String);

impl<'de> Deserialize<'de> for StatusFields {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Fields;

        impl<'de> Visitor<'de> for Fields {
            type Value = StatusFields;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("a status object")
            }

            fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Self::Value, M::Error> {
                let mut output = String::from("ELO Autopilot Status:\n");
                while let Some((key, raw)) = map.next_entry::<String, &RawValue>()? {
                    let raw = raw.get();
                    let rendered = if raw.starts_with('"') {
                        serde_json::from_str::<String>(raw).map_err(serde::de::Error::custom)?
                    } else {
                        compact_json(raw)
                    };
                    writeln!(output, "  {key}: {rendered}").expect("writing to a String");
                }
                Ok(StatusFields(output))
            }
        }

        deserializer.deserialize_map(Fields)
    }
}

fn compact_json(raw: &str) -> String {
    let mut quoted = false;
    let mut escaped = false;
    raw.chars()
        .filter(|&ch| {
            if quoted {
                if escaped {
                    escaped = false;
                } else if ch == '\\' {
                    escaped = true;
                } else if ch == '"' {
                    quoted = false;
                }
                true
            } else {
                quoted = ch == '"';
                !matches!(ch, ' ' | '\n' | '\r' | '\t')
            }
        })
        .collect()
}

impl Response {
    pub fn human(&self, action: Action) -> String {
        let result = &self.result;
        if let Some(text) = result.as_str() {
            return with_newline(text.to_owned());
        }
        if !result.is_object() && !result.is_array() {
            return format!("{result}\n");
        }

        let get = |key, default: &str| {
            result
                .get(key)
                .filter(|value| !value.is_null())
                .map_or_else(|| default.to_owned(), js_string)
        };
        match action {
            Action::Status => self.status_fields.clone().unwrap_or_else(|| {
                let mut output = String::from("ELO Autopilot Status:\n");
                if let Some(items) = result.as_array() {
                    for (index, value) in items.iter().enumerate() {
                        let rendered = value
                            .as_str()
                            .map_or_else(|| value.to_string(), str::to_owned);
                        writeln!(output, "  {index}: {rendered}").expect("writing to a String");
                    }
                }
                output
            }),
            Action::WorkerSpawn => {
                let mut output = format!(
                    "Spawned worker {}\n  backend: {}\n  state: {}\n  readOnly: {}\n",
                    get("id", ""),
                    get("backend", "default"),
                    get("state", "running"),
                    get("readOnly", "false")
                );
                if result.get("cwd").is_some_and(truthy) {
                    writeln!(output, "  cwd: {}", js_string(&result["cwd"]))
                        .expect("writing to a String");
                }
                output
            }
            Action::WorkerWait => {
                let mut output = format!(
                    "Worker {} finished ({})\n",
                    get("id", ""),
                    get("state", "unknown")
                );
                if let Some(value) = result.get("result") {
                    writeln!(output, "Result:\n{}", js_string(value)).expect("writing to a String");
                }
                if let Some(error) = result.get("error") {
                    writeln!(output, "Error: {}", js_string(error)).expect("writing to a String");
                }
                output
            }
            Action::Ask => format!(
                "Decision {} answered:\n{}\n",
                get("decisionId", ""),
                get("answer", "")
            ),
            Action::Verify => verification_summary(result),
            Action::FindingAdd => {
                let mut output = format!(
                    "Recorded finding {}: [{}] {}",
                    get("id", ""),
                    get("severity", "medium").to_uppercase(),
                    get("title", "")
                );
                if let Some(file) = result.get("file") {
                    write!(output, " ({file}", file = js_string(file))
                        .expect("writing to a String");
                    if let Some(line) = result.get("line") {
                        write!(output, ":{}", js_string(line)).expect("writing to a String");
                    }
                    output.push(')');
                }
                if result.get("reproduced").is_some_and(truthy) {
                    output.push_str(" [reproduced]");
                }
                with_newline(output)
            }
            Action::Browser => with_newline(
                serde_json::to_string_pretty(result).expect("serializing a JSON value"),
            ),
        }
    }
}

pub(crate) fn verification_summary(result: &Value) -> String {
    let passed = if truthy(&result["passed"]) {
        "PASSED"
    } else {
        "FAILED"
    };
    let mut output = format!("Verification {passed}");
    if let Some(attempt) = result.get("attempt") {
        write!(output, " (attempt #{})", js_string(attempt)).expect("writing to a String");
    }
    output.push('\n');
    if let Some(checks) = result["checks"].as_array() {
        for check in checks
            .iter()
            .filter(|check| check.is_object() || check.is_array())
        {
            let exit = &check["exitCode"];
            let passed = exit.as_f64() == Some(0.0);
            let status = if passed {
                "PASS".to_owned()
            } else {
                format!(
                    "FAIL (exit {})",
                    if exit.is_null() {
                        "?".into()
                    } else {
                        js_string(exit)
                    }
                )
            };
            let command = check
                .get("command")
                .filter(|v| !v.is_null())
                .map_or_else(String::new, js_string);
            let duration = check
                .get("durationMs")
                .map_or_else(String::new, |ms| format!(" {}ms", js_string(ms)));
            writeln!(output, "  [{status}] {command}{duration}").expect("writing to a String");
            if let Some(text) = check["output"]
                .as_str()
                .map(str::trim)
                .filter(|text| !passed && !text.is_empty())
            {
                writeln!(output, "    {}", text.replace('\n', "\n    "))
                    .expect("writing to a String");
            }
        }
    }
    output
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64() != Some(0.0),
        Value::String(value) => !value.is_empty(),
        _ => true,
    }
}

fn js_string(value: &Value) -> String {
    match value {
        Value::String(value) => value.clone(),
        Value::Array(values) => values
            .iter()
            .map(|v| {
                if v.is_null() {
                    String::new()
                } else {
                    js_string(v)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
        _ => value.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::args;
    use reqwest::StatusCode;
    use serde_json::json;

    const BASE: &str = "http://127.0.0.1:40813";
    const TOKEN: &str = "fixture-run-token";

    fn environment() -> Environment {
        Environment::from_pairs([
            ("MOSHI_API_URL", format!(" {BASE}/// ")),
            ("MOSHI_RUN_TOKEN", format!(" {TOKEN} ")),
            ("MOSHI_RUN_ID", "an-informational-run-id".into()),
        ])
    }

    fn request(argv: &[&str]) -> Request {
        let argv: Vec<_> = argv.iter().map(|arg| (*arg).to_owned()).collect();
        let parsed = args::parse(&argv).unwrap();
        let args::Command::Control(request) = parsed.command else {
            panic!("expected a control request for {argv:?}");
        };
        request
    }

    #[tokio::test]
    async fn all_control_routes_round_trip_through_a_mock_http_transport() {
        let scenarios = [
            (
                &["status"][..],
                "/v1/status",
                None,
                json!({"runId": "server-run"}),
            ),
            (
                &[
                    "worker",
                    "spawn",
                    "--prompt",
                    "  run tests ",
                    "--backend=claude",
                    "--read-only",
                    "--worktree",
                ][..],
                "/v1/worker/spawn",
                Some(
                    json!({"prompt":"run tests", "backend":"claude", "readOnly":true, "worktree":true}),
                ),
                json!({"id": "w1"}),
            ),
            (
                &["worker", "spawn", "--prompt", "--json", "--backend= "][..],
                "/v1/worker/spawn",
                Some(json!({"prompt":"--json"})),
                json!({"id":"w2"}),
            ),
            (
                &["worker", "wait", " w1 ", "--timeout", "12.5006"][..],
                "/v1/worker/wait",
                Some(json!({"workerId":"w1", "timeoutMs":12501})),
                json!({"state":"completed"}),
            ),
            (
                &["worker", "wait", "--", "--json"][..],
                "/v1/worker/wait",
                Some(json!({"workerId":"--json"})),
                json!({"state":"failed"}),
            ),
            (
                &[
                    "ask",
                    "--title=t",
                    "--question=q",
                    "--option",
                    " one ",
                    "--option= ",
                    "--option=two",
                    "--no-custom",
                ][..],
                "/v1/ask",
                Some(
                    json!({"title":"t", "question":"q", "options":["one","two"], "allowCustom":false}),
                ),
                json!({"decisionId":"dec-1", "answer":"two"}),
            ),
            (
                &["ask", "--title=t", "--question=q"][..],
                "/v1/ask",
                Some(json!({"title":"t", "question":"q", "allowCustom":true})),
                json!({"decisionId":"dec-2", "answer":"custom"}),
            ),
            (
                &["verify"][..],
                "/v1/verify",
                Some(json!({})),
                json!({"passed":true}),
            ),
            (
                &[
                    "verify",
                    "--command",
                    " validate ",
                    "--command=",
                    "--command=echo done",
                ][..],
                "/v1/verify",
                Some(json!({"commands":["validate","echo done"]})),
                json!({"passed":false}),
            ),
            (
                &[
                    "finding",
                    "add",
                    "--title=t",
                    "--severity=HiGh",
                    "--evidence=e",
                    "--file= src/lib.rs ",
                    "--line=042",
                    "--reproduced",
                ][..],
                "/v1/finding/add",
                Some(
                    json!({"title":"t","severity":"high","evidence":"e","file":"src/lib.rs","line":42,"reproduced":true}),
                ),
                json!({"id":"f1"}),
            ),
            (
                &[
                    "finding",
                    "add",
                    "--title=t",
                    "--severity=low",
                    "--evidence=e",
                ][..],
                "/v1/finding/add",
                Some(json!({"title":"t","severity":"low","evidence":"e","reproduced":false})),
                json!({"id":"f2"}),
            ),
            (
                &["browser", "open", " https://example.invalid/ "][..],
                "/v1/browser",
                Some(json!({"action":"open","url":"https://example.invalid/"})),
                json!({"opened":true}),
            ),
            (
                &["browser", "inspect"][..],
                "/v1/browser",
                Some(json!({"action":"inspect"})),
                json!({"selector":"button.primary"}),
            ),
            (
                &["browser", "screenshot"][..],
                "/v1/browser",
                Some(json!({"action":"screenshot"})),
                json!({"screenshotDataUrl":"data:image/png;base64,aW1hZ2U="}),
            ),
        ];

        let env = environment();
        for (argv, path, expected_body, result) in scenarios {
            let response = call_with(&request(argv), &env, async |_, wire: reqwest::Request| {
                assert_eq!(wire.url().as_str(), format!("{BASE}{path}"), "{argv:?}");
                assert_eq!(
                    wire.headers()[header::AUTHORIZATION],
                    format!("Bearer {TOKEN}")
                );
                assert_eq!(wire.headers()[header::ACCEPT], "application/json");
                assert!(!wire.headers().contains_key("moshi-run-id"));
                if let Some(body) = expected_body {
                    assert_eq!(wire.method(), Method::POST);
                    assert_eq!(
                        wire.headers()[header::CONTENT_TYPE],
                        "application/json; charset=utf-8"
                    );
                    assert_eq!(
                        serde_json::from_slice::<Value>(wire.body().unwrap().as_bytes().unwrap())
                            .unwrap(),
                        body
                    );
                } else {
                    assert_eq!(wire.method(), Method::GET);
                    assert!(!wire.headers().contains_key(header::CONTENT_TYPE));
                    assert!(wire.body().is_none());
                }
                Ok((
                    StatusCode::OK,
                    json!({"ok":true,"result":result}).to_string(),
                ))
            })
            .await
            .unwrap();
            assert_eq!(response.result, result, "{argv:?}");
        }
    }

    #[tokio::test]
    async fn requires_credentials_before_sending_and_decodes_control_errors() {
        for (env, missing) in [
            (Environment::default(), "MOSHI_API_URL"),
            (
                Environment::from_pairs([("MOSHI_API_URL", BASE), ("MOSHI_RUN_TOKEN", " ")]),
                "MOSHI_RUN_TOKEN",
            ),
        ] {
            let result = call_with(&request(&["status"]), &env, async |_, _| {
                panic!("unexpected request")
            })
            .await;
            assert!(result.err().unwrap().contains(missing));
        }

        for (status, body, error) in [
            (
                403,
                r#"{"ok":false,"error":"Read-only run cannot spawn a write-capable sub-worker."}"#,
                "Read-only run cannot spawn a write-capable sub-worker.",
            ),
            (502, " bad gateway ", "bad gateway"),
            (503, "", "HTTP 503 Service Unavailable"),
            (200, r#"{"ok":false}"#, "ControlServer returned ok: false."),
            (200, r#"{"ok":false,"error":"cancelled"}"#, "cancelled"),
        ] {
            let result = call_with(&request(&["status"]), &environment(), async |_, _| {
                Ok((StatusCode::from_u16(status).unwrap(), body.to_owned()))
            })
            .await;
            assert_eq!(result.err().unwrap(), error);
        }
    }

    #[test]
    fn renders_status_values_and_preserves_text_replies() {
        for (body, expected) in [
            ("proxy ready\n", "proxy ready\n"),
            (r#"{"ok":true,"result":null}"#, "null\n"),
            (
                r#"{"ok":true,"result":{"worktree":{"path":"/work", "branch":"main"},"budget":4}}"#,
                "ELO Autopilot Status:\n  worktree: {\"path\":\"/work\",\"branch\":\"main\"}\n  budget: 4\n",
            ),
            (
                r#"{"runId":"run-1", "state":"running"}"#,
                "ELO Autopilot Status:\n  runId: run-1\n  state: running\n",
            ),
        ] {
            let response = decode(Action::Status, StatusCode::OK, body.to_owned()).unwrap();
            assert_eq!(response.human(Action::Status), expected);
        }
    }

    #[test]
    fn renders_results_of_completed_control_calls() {
        for (action, body, expected) in [
            (
                Action::WorkerSpawn,
                json!({"id":"w1","cwd":"/work"}),
                "Spawned worker w1\n  backend: default\n  state: running\n  readOnly: false\n  cwd: /work\n",
            ),
            (
                Action::WorkerWait,
                json!({"id":"w1","state":"failed","error":"worker exited"}),
                "Worker w1 finished (failed)\nError: worker exited\n",
            ),
            (
                Action::Ask,
                json!({"decisionId":"d1","answer":"Option 2"}),
                "Decision d1 answered:\nOption 2\n",
            ),
            (
                Action::Verify,
                json!({"passed":false,"attempt":3,"checks":[
                    {"command":"npm run typecheck","exitCode":2,"output":" first error\nsecond error ","durationMs":9},
                    {"command":"npx vitest run","exitCode":0,"output":"pass","durationMs":6}
                ]}),
                "Verification FAILED (attempt #3)\n  [FAIL (exit 2)] npm run typecheck 9ms\n    first error\n    second error\n  [PASS] npx vitest run 6ms\n",
            ),
            (
                Action::FindingAdd,
                json!({"id":"f1","title":"Finding","severity":"low","file":"src/lib.rs","line":42,"reproduced":true}),
                "Recorded finding f1: [LOW] Finding (src/lib.rs:42) [reproduced]\n",
            ),
            (
                Action::Browser,
                json!({"selector":"button.primary"}),
                "{\n  \"selector\": \"button.primary\"\n}\n",
            ),
        ] {
            let response = decode(
                action,
                StatusCode::OK,
                json!({"ok":true,"result":body}).to_string(),
            )
            .unwrap();
            assert_eq!(response.human(action), expected);
        }
    }
}

#[test]
fn chunked_control_body_cannot_exceed_the_limit() {
    let mut body = vec![0; MAX_RESPONSE_BYTES - 1];
    assert!(append_chunk(&mut body, b"a").is_ok());
    assert!(matches!(
        append_chunk(&mut body, b"b"),
        Err(SendError::Oversized)
    ));
    assert_eq!(body.len(), MAX_RESPONSE_BYTES);
}
