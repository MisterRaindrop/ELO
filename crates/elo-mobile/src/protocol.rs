use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const MOBILE_PROTOCOL: u32 = 1;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairRequest {
    pub code: String,
    pub name: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairResponse {
    pub token: String,
    pub device_id: String,
    pub name: String,
    pub protocol: u32,
    /// Unix seconds (stored with millisecond precision).
    pub expires_at: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relay_access_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mac_fingerprint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandRequest {
    pub command: String,
    #[serde(default)]
    pub input: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    /// Opt in to a response containing only the command result.
    #[serde(default)]
    pub result_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStamp {
    #[serde(rename = "instanceID")]
    pub instance_id: String,
    pub revision: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceResponse {
    pub workspace: Value,
    pub sync: SyncStamp,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommandResponse {
    pub result: Value,
    #[serde(flatten)]
    pub workspace: Option<WorkspaceResponse>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PushKind {
    Workspace,
    Inbox,
    Bot,
    DailyChat,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushEvent {
    #[serde(rename = "type")]
    pub kind: PushKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ts: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DirectEndpoint {
    pub url: String,
    pub fingerprint: String,
    pub kind: DirectKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DirectKind {
    Lan,
    Tailscale,
}

/// Applies to successful API payloads; the pairing response is serialized separately.
pub fn public_result(mut value: Value) -> Value {
    match &mut value {
        Value::Object(fields) => {
            fields.retain(|key, _| {
                !matches!(
                    key.as_str(),
                    "authRef"
                        | "privateKeyPath"
                        | "password"
                        | "privateKeyPassphrase"
                        | "apiKey"
                        | "secret"
                        | "token"
                        | "serverSecret"
                        | "relayAccessToken"
                )
            });
            for item in fields.values_mut() {
                *item = public_result(std::mem::take(item));
            }
        }
        Value::Array(items) => {
            for item in items {
                *item = public_result(std::mem::take(item));
            }
        }
        _ => {}
    }
    value
}
