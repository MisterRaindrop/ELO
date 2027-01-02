pub mod ephemeral;
pub mod stream_v2;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::io::{self, BufRead, Read, Write};
use std::time::{SystemTime, UNIX_EPOCH};
use subtle::ConstantTimeEq;

pub const VERSION: u32 = 1;
pub const TERMINAL_IDENTITY_CAPABILITY: &str = "terminal.identity.v1";
pub const INPUT_RECEIPT_CAPABILITY: &str = "terminal.input-receipt.v1";
#[cfg(any(target_os = "macos", target_os = "linux"))]
pub const HANDOVER_CAPABILITY: &str = "terminal.handover.v1";
pub const EPHEMERAL_PTY_CAPABILITY: &str = "ephemeral.pty.v1";
pub const SCREEN_CAPABILITY: &str = "terminal.authoritative-screen.v1";
pub const GUARDED_FOREGROUND_COMMAND_CAPABILITY: &str = "guarded-write.foreground-command.v1";
#[cfg(unix)]
pub const MCP_REVERSE_CAPABILITY: &str = "mcp.reverse.v1";
#[cfg(unix)]
pub const AGENT_RELAY_CAPABILITY: &str = "agent_relay_v1";
pub const CAPABILITIES: &[&str] = &[
    EPHEMERAL_PTY_CAPABILITY,
    TERMINAL_IDENTITY_CAPABILITY,
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    HANDOVER_CAPABILITY,
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    INPUT_RECEIPT_CAPABILITY,
    "binary-write",
    GUARDED_FOREGROUND_COMMAND_CAPABILITY,
    "terminal.program-status.v1",
    "history.owner-proof.v1",
    stream_v2::CAPABILITY,
    SCREEN_CAPABILITY,
    "terminal.pause-output.v1",
    #[cfg(unix)]
    MCP_REVERSE_CAPABILITY,
    #[cfg(unix)]
    AGENT_RELAY_CAPABILITY,
];
// Relay-only daemons omit all leading PTY host capabilities.
#[cfg(any(target_os = "macos", target_os = "linux"))]
pub const RELAY_CAPABILITIES: &[&str] = CAPABILITIES.split_at(4).1;
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub const RELAY_CAPABILITIES: &[&str] = CAPABILITIES.split_at(2).1;

pub(crate) const ASKPASS_ENDPOINT_ENV: &str = "MOSHI_EPHEMERAL_ASKPASS_SOCK";

pub(crate) fn private_askpass_env(name: &str) -> bool {
    name.eq_ignore_ascii_case("MOSHI_HUB_ASKPASS_SECRET")
        || name.eq_ignore_ascii_case(ASKPASS_ENDPOINT_ENV)
}
pub(crate) const MAX_LINE: usize = 16 * 1024 * 1024;
const MAX_HELLO_LINE: usize = 64 * 1024;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    pub pid: u32,
    pub started_at_ms: u64,
    pub launch_nonce: String,
    pub daemon_version: String,
    pub protocol_version: u32,
    pub capabilities: &'static [&'static str],
    pub engine: &'static str,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Lineage {
    pub lineage_id: String,
    pub generation: u64,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct TerminalIdentity {
    pub id: String,
    pub pid: u32,
    #[serde(flatten)]
    pub lineage: Lineage,
}

impl Lineage {
    /// A pending restore has a lineage but no process yet. An explicit
    /// positive PID belongs to a different incarnation.
    pub fn verify_pending(&self, payload: &Value) -> Result<()> {
        if ["expectedLineageId", "expectedGeneration", "expectedPid"]
            .iter()
            .any(|key| payload.get(*key).is_some())
            && (payload["expectedLineageId"].as_str() != Some(&self.lineage_id)
                || payload["expectedGeneration"].as_u64() != Some(self.generation)
                || payload
                    .get("expectedPid")
                    .is_some_and(|p| p.as_u64() != Some(0)))
        {
            return Err(Error::coded("Terminal identity changed", "ESTALE"));
        }
        Ok(())
    }
}

impl TerminalIdentity {
    pub fn matches(&self, payload: &Value) -> bool {
        payload["expectedLineageId"].as_str() == Some(&self.lineage.lineage_id)
            && payload["expectedGeneration"].as_u64() == Some(self.lineage.generation)
            && payload
                .get("expectedPid")
                .is_none_or(|p| p.as_u64() == Some(self.pid.into()))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Hello {
    #[serde(rename = "type")]
    pub kind: String,
    pub version: f64,
    pub token: String,
    pub client_id: String,
    pub role: String,
    #[serde(default)]
    pub capabilities: Vec<String>,
    pub connection_generation: Option<String>,
}

#[derive(Deserialize)]
pub struct Request {
    pub id: String,
    #[serde(rename = "type")]
    pub method: String,
    #[serde(default, deserialize_with = "present_payload")]
    pub payload: Option<Value>,
}

fn present_payload<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<Option<Value>, D::Error> {
    Value::deserialize(d).map(Some)
}

pub struct Error {
    message: String,
    pub(crate) code: Option<&'static str>,
}

pub type Result<T> = std::result::Result<T, Error>;

impl Error {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            code: None,
        }
    }

    pub fn coded(message: impl Into<String>, code: &'static str) -> Self {
        Self {
            message: message.into(),
            code: Some(code),
        }
    }

    pub fn missing(id: &str) -> Self {
        Self::coded(format!("No terminal {id}"), "ENOTERMINAL")
    }

    pub fn reply(self, id: &str) -> Value {
        let mut response = json!({"id": id, "ok": false, "error": self.message});
        if let Some(code) = self.code {
            response["code"] = json!(code);
        }
        response
    }
}

impl From<io::Error> for Error {
    fn from(error: io::Error) -> Self {
        let message = error.to_string();
        match error.raw_os_error() {
            Some(libc::EEXIST) => Self::coded(message, "EEXIST"),
            Some(libc::EACCES) => Self::coded(message, "EACCES"),
            Some(libc::EPERM) => Self::coded(message, "EPERM"),
            Some(libc::ENOENT) => Self::coded(message, "ENOENT"),
            _ => Self::new(message),
        }
    }
}

pub fn object<'a>(value: &'a Value, name: &str) -> Result<&'a Map<String, Value>> {
    value
        .as_object()
        .ok_or_else(|| Error::new(format!("{name}: expected an object")))
}

pub fn text<'a>(value: &'a Value, name: &str) -> Result<&'a str> {
    value
        .as_str()
        .ok_or_else(|| Error::new(format!("{name}: expected a string")))
}

pub fn integer(value: &Value, name: &str) -> Result<i64> {
    value
        .as_f64()
        .map(|n| n.floor() as i64)
        .ok_or_else(|| Error::new(format!("{name}: expected a number")))
}

pub fn strings(value: &Value) -> Option<Vec<&str>> {
    value.as_array()?.iter().map(Value::as_str).collect()
}

pub fn matches_options(
    options: &std::collections::BTreeMap<String, String>,
    expect: &Map<String, Value>,
) -> bool {
    expect
        .iter()
        .all(|(name, value)| options.get(name).map(String::as_str) == value.as_str())
}

pub fn string_map<'a>(
    value: &'a Value,
    name: &str,
    nullable: bool,
) -> Result<&'a Map<String, Value>> {
    let map = object(value, name)?;
    for (key, entry) in map {
        if !(entry.is_string() || nullable && entry.is_null()) {
            let suffix = if nullable { " or null" } else { "" };
            return Err(Error::new(format!(
                "{name}.{key}: expected a string{suffix}"
            )));
        }
    }
    Ok(map)
}

pub fn read_frame(reader: &mut impl BufRead) -> io::Result<Option<Value>> {
    read_frame_with_limit(reader, MAX_LINE)
}

pub fn read_hello(reader: &mut impl BufRead) -> io::Result<Option<Value>> {
    read_frame_with_limit(reader, MAX_HELLO_LINE)
}

pub fn token_matches(provided: &str, expected: &str) -> bool {
    provided.as_bytes().ct_eq(expected.as_bytes()).into()
}

fn read_frame_with_limit(reader: &mut impl BufRead, limit: usize) -> io::Result<Option<Value>> {
    loop {
        let mut line = Vec::new();
        if reader
            .take((limit + 2) as u64)
            .read_until(b'\n', &mut line)?
            == 0
        {
            return Ok(None);
        }
        if line.len() > limit + 1 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "NDJSON line too long",
            ));
        }
        if line.last() != Some(&b'\n') {
            return Ok(None);
        }
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        return serde_json::from_str(&String::from_utf8_lossy(&line))
            .map(Some)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error));
    }
}

pub(crate) fn encoded_len(value: &impl Serialize) -> serde_json::Result<usize> {
    #[derive(Default)]
    struct Count(usize);

    impl Write for Count {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.0 += bytes.len();
            Ok(bytes.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    let mut count = Count::default();
    serde_json::to_writer(&mut count, value)?;
    Ok(count.0)
}

pub fn encode(value: &Value) -> io::Result<Vec<u8>> {
    let mut line = serde_json::to_vec(value)?;
    if line.len() > MAX_LINE {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "NDJSON line too long",
        ));
    }
    line.push(b'\n');
    Ok(line)
}

pub fn send(writer: &mut impl Write, value: &Value) -> io::Result<()> {
    writer.write_all(&encode(value)?)
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn timestamp() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .expect("the current UTC date can be formatted")
}

pub fn named_id(id: &str, dot: bool) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-' || dot && c == b'.')
        && !id.bytes().all(|c| c == b'.')
}

#[test]
fn handover_capability_requires_native_leader_proof() {
    assert_eq!(
        CAPABILITIES.contains(&"terminal.handover.v1"),
        cfg!(any(target_os = "macos", target_os = "linux"))
    );
    assert!(!RELAY_CAPABILITIES.contains(&"terminal.handover.v1"));
}
