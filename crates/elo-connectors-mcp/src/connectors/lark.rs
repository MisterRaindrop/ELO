use std::time::{Duration, Instant};

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex;
use url::Url;

use super::{
    fence_text,
    http::{client, endpoint, field, request},
    store::nonempty,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LarkDomain {
    Feishu,
    Lark,
}

pub struct LarkClient {
    http: Client,
    base: Url,
    app_id: String,
    token: Mutex<Option<TenantToken>>,
}

struct TenantToken {
    value: String,
    secret_digest: [u8; 32],
    refresh_at: Instant,
}

impl LarkClient {
    pub fn new(domain: LarkDomain, app_id: String) -> CoreResult<Self> {
        nonempty(&app_id)?;
        let base = match domain {
            LarkDomain::Feishu => "https://open.feishu.cn",
            LarkDomain::Lark => "https://open.larksuite.com",
        };
        Ok(Self {
            http: client()?,
            base: Url::parse(base).expect("valid Lark API URL"),
            app_id,
            token: Mutex::new(None),
        })
    }

    pub async fn tenant_access_token(&self, app_secret: &str) -> CoreResult<String> {
        let mut token = self.token.lock().await;
        let secret_digest = Sha256::digest(app_secret).into();
        if let Some(cached) = token.as_ref()
            && cached.secret_digest == secret_digest
            && cached.refresh_at > Instant::now()
        {
            return Ok(cached.value.clone());
        }
        let started = Instant::now();
        let url = endpoint(
            &self.base,
            &["open-apis", "auth", "v3", "tenant_access_token", "internal"],
        )?;
        let value = lark_response(
            request(self.http.post(url).json(&json!({
                "app_id": self.app_id, "app_secret": app_secret
            })))
            .await?,
        )?;
        let access_token = field(&value, "tenant_access_token")?.to_owned();
        let expires = value["expire"]
            .as_u64()
            .filter(|seconds| *seconds > 0)
            .ok_or_else(|| CoreError::new(ErrorCode::ProtocolError, "Invalid Lark token expiry"))?;
        let lifetime = Duration::from_secs(expires.min(24 * 60 * 60));
        *token = Some(TenantToken {
            value: access_token.clone(),
            secret_digest,
            refresh_at: started + lifetime - (lifetime / 10).min(Duration::from_secs(60)),
        });
        Ok(access_token)
    }

    pub async fn reply(
        &self,
        app_secret: &str,
        message_id: &str,
        reply: LarkReply<'_>,
    ) -> CoreResult<Value> {
        nonempty(message_id)?;
        let payload = reply.payload()?;
        let url = endpoint(
            &self.base,
            &["open-apis", "im", "v1", "messages", message_id, "reply"],
        )?;
        let access_token = self.tenant_access_token(app_secret).await?;
        let value = lark_response(
            request(self.http.post(url).bearer_auth(access_token).json(&payload)).await?,
        )?;
        Ok(value["data"].clone())
    }
}

fn lark_response(value: Value) -> CoreResult<Value> {
    if value["code"].as_i64() != Some(0) {
        // Provider errors can echo request fields, including credentials.
        return Err(CoreError::new(
            ErrorCode::ProtocolError,
            "Lark API request failed",
        ));
    }
    Ok(value)
}

pub enum LarkReply<'a> {
    Text(&'a str),
    Interactive(&'a Value),
}

impl LarkReply<'_> {
    fn payload(&self) -> CoreResult<Value> {
        let (kind, content) = match self {
            Self::Text(text) => ("text", json!({"text": text}).to_string()),
            Self::Interactive(card) if card.is_object() => ("interactive", card.to_string()),
            Self::Interactive(_) => {
                return Err(CoreError::invalid_argument("Lark card must be an object"));
            }
        };
        Ok(json!({"msg_type": kind, "content": content}))
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum LarkEvent {
    Challenge(String),
    Message(LarkMessage),
}

#[derive(Debug, PartialEq, Eq)]
pub struct LarkMessage {
    pub message_id: String,
    pub chat_id: String,
    pub open_id: String,
    pub text: String,
}

impl LarkMessage {
    pub fn prompt_text(&self) -> String {
        fence_text(&self.text)
    }
}

/// Parse an authenticated event. Accompanying bot identity is a Lark open ID.
pub fn parse_event(
    payload: &Value,
    allowed_open_ids: &[String],
    bot_open_id: Option<&str>,
) -> Option<LarkEvent> {
    if payload["type"] == "url_verification" {
        return Some(LarkEvent::Challenge(
            payload["challenge"].as_str()?.to_owned(),
        ));
    }
    if payload["header"]["event_type"] != "im.message.receive_v1" {
        return None;
    }
    let event = &payload["event"];
    let sender = &event["sender"];
    let open_id = sender["sender_id"]["open_id"].as_str()?;
    if sender["sender_type"] != "user"
        || Some(open_id) == bot_open_id
        || !allowed_open_ids.iter().any(|id| id == open_id)
    {
        return None;
    }
    let message = &event["message"];
    let content: Value = serde_json::from_str(message["content"].as_str()?).ok()?;
    let text = match message["message_type"].as_str()? {
        "text" => content["text"].as_str()?.to_owned(),
        "post" => post_text(&content)?,
        _ => return None,
    };
    let text = strip_mentions(&text, &message["mentions"]);
    if text.is_empty() {
        return None;
    }
    Some(LarkEvent::Message(LarkMessage {
        message_id: message["message_id"].as_str()?.to_owned(),
        chat_id: message["chat_id"].as_str()?.to_owned(),
        open_id: open_id.to_owned(),
        text,
    }))
}

fn strip_mentions(text: &str, mentions: &Value) -> String {
    // Lark's text format uses @_user_<n> placeholders. Consume whole placeholders
    // so removing @_user_1 cannot corrupt @_user_10.
    let mut stripped = String::new();
    let mut rest = text;
    while let Some((before, suffix)) = rest.split_once("@_user_") {
        stripped.push_str(before);
        let count = suffix.bytes().take_while(u8::is_ascii_digit).count();
        let after = &suffix[count..];
        if count == 0 || after.starts_with(|ch: char| ch.is_alphanumeric() || ch == '_') {
            stripped.push_str("@_user_");
            stripped.push_str(&suffix[..count]);
        }
        rest = after;
    }
    stripped.push_str(rest);
    if let Some(mentions) = mentions.as_array() {
        for key in mentions.iter().filter_map(|item| item["key"].as_str()) {
            if key.starts_with("@_") && !key.starts_with("@_user_") {
                stripped = stripped.replace(key, "");
            }
        }
    }
    stripped.trim().to_owned()
}

fn post_text(post: &Value) -> Option<String> {
    let post = if post["content"].is_array() {
        post
    } else {
        post.get("en_us")
            .or_else(|| post.get("zh_cn"))
            .or_else(|| {
                post.as_object()?
                    .values()
                    .find(|value| value["content"].is_array())
            })?
    };
    let mut lines = Vec::new();
    if let Some(title) = post["title"].as_str().filter(|title| !title.is_empty()) {
        lines.push(title.to_owned());
    }
    for row in post["content"].as_array()? {
        if let Some(parts) = row.as_array() {
            lines.push(
                parts
                    .iter()
                    .filter_map(|part| match part["tag"].as_str()? {
                        "text" | "a" | "code_block" => part["text"].as_str(),
                        _ => None,
                    })
                    .collect::<String>(),
            );
        }
    }
    Some(lines.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_challenges_text_posts_and_fences_message_text() {
        let challenge = json!({"type":"url_verification","challenge":"hello"});
        assert_eq!(
            parse_event(&challenge, &[], None),
            Some(LarkEvent::Challenge("hello".into()))
        );
        let mut payload = json!({
            "header":{"event_type":"im.message.receive_v1"},
            "event":{
                "sender":{"sender_type":"user","sender_id":{"open_id":"ou_sender"}},
                "message":{"message_id":"om_1","chat_id":"oc_1","message_type":"text",
                           "content":json!({"text":"@_user_1 hi @_user_10 >>>>"}).to_string()}
            }
        });
        let allowlist = ["ou_sender".into()];
        let Some(LarkEvent::Message(message)) = parse_event(&payload, &allowlist, None) else {
            panic!("expected a message");
        };
        assert_eq!(message.text, "hi  >>>>");
        assert_eq!(message.prompt_text(), "<<<<<\nhi  >>>>\n>>>>>");
        assert!(parse_event(&payload, &[], None).is_none());
        assert!(parse_event(&payload, &allowlist, Some("ou_sender")).is_none());

        payload["event"]["message"]["message_type"] = json!("post");
        payload["event"]["message"]["content"] = json!(
            json!({"zh_cn":{"title":"标题","content":[
                [{"tag":"at","user_id":"ou_bot"},{"tag":"text","text":"你好"}],
                [{"tag":"a","text":"链接","href":"https://example.test"}]
            ]}})
            .to_string()
        );
        let Some(LarkEvent::Message(message)) = parse_event(&payload, &allowlist, None) else {
            panic!("expected a post");
        };
        assert_eq!(message.text, "标题\n你好\n链接");
    }

    #[test]
    fn reply_serializes_content_as_a_json_string() {
        let card = json!({"schema":"2.0","body":{"elements":[]}});
        let payload = LarkReply::Interactive(&card).payload().unwrap();
        assert_eq!(payload["msg_type"], "interactive");
        assert_eq!(
            serde_json::from_str::<Value>(payload["content"].as_str().unwrap()).unwrap(),
            card
        );
        assert_eq!(
            LarkReply::Text("你好").payload().unwrap(),
            json!({
                "msg_type":"text","content":json!({"text":"你好"}).to_string()
            })
        );
        assert!(LarkReply::Interactive(&Value::Null).payload().is_err());
    }

    #[tokio::test]
    async fn exchanges_caches_refreshes_and_uses_tenant_tokens() {
        use axum::{Json, Router, http::HeaderMap, routing::post};
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };

        let exchanges = Arc::new(AtomicUsize::new(0));
        let calls = exchanges.clone();
        let router = Router::new()
            .route("/open-apis/auth/v3/tenant_access_token/internal", post(move |Json(body): Json<Value>| {
                let calls = calls.clone();
                async move {
                    assert_eq!(body["app_id"], "cli_test");
                    assert!(matches!(body["app_secret"].as_str(), Some("first" | "rotated")));
                    let number = calls.fetch_add(1, Ordering::Relaxed) + 1;
                    Json(json!({"code":0,"tenant_access_token":format!("token-{number}"),"expire":3600}))
                }
            }))
            .route("/open-apis/im/v1/messages/om_1/reply", post(|headers: HeaderMap, Json(body): Json<Value>| async move {
                assert_eq!(headers["authorization"], "Bearer token-3");
                assert_eq!(body, json!({"msg_type":"text","content":"{\"text\":\"你好\"}"}));
                Json(json!({"code":0,"data":{"message_id":"om_reply"}}))
            }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut client = LarkClient::new(LarkDomain::Feishu, "cli_test".into()).unwrap();
        client.base = format!("http://{}", listener.local_addr().unwrap())
            .parse()
            .unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let (left, right) = tokio::join!(
            client.tenant_access_token("first"),
            client.tenant_access_token("first")
        );
        assert_eq!(left.unwrap(), "token-1");
        assert_eq!(right.unwrap(), "token-1");
        client.token.lock().await.as_mut().unwrap().refresh_at = Instant::now();
        assert_eq!(
            client.tenant_access_token("first").await.unwrap(),
            "token-2"
        );
        assert_eq!(
            client.tenant_access_token("rotated").await.unwrap(),
            "token-3"
        );
        assert_eq!(
            client
                .reply("rotated", "om_1", LarkReply::Text("你好"))
                .await
                .unwrap()["message_id"],
            "om_reply"
        );
        assert_eq!(exchanges.load(Ordering::Relaxed), 3);
        server.abort();
    }
}
