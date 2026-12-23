use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::Mutex;
use url::Url;

use super::{
    fence_text,
    http::{client, endpoint, request},
    store::PollStore,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TelegramMode {
    Polling,
    Webhook,
}

pub struct TelegramClient {
    http: Client,
    base: Url,
    polling: Mutex<()>,
}

impl TelegramClient {
    pub fn new() -> CoreResult<Self> {
        Ok(Self {
            http: client()?,
            base: Url::parse("https://api.telegram.org").expect("valid Telegram API URL"),
            polling: Mutex::new(()),
        })
    }

    async fn call(&self, token: &str, method: &str, body: Value) -> CoreResult<Value> {
        if token.is_empty()
            || !token
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b':' | b'_' | b'-'))
        {
            return Err(CoreError::invalid_argument("Invalid Telegram bot token"));
        }
        let url = endpoint(&self.base, &[&format!("bot{token}"), method])?;
        let value = request(self.http.post(url).json(&body)).await?;
        if value["ok"] != true || value.get("result").is_none() {
            return Err(CoreError::new(
                ErrorCode::ProtocolError,
                "Telegram Bot API request failed",
            ));
        }
        Ok(value["result"].clone())
    }

    pub async fn get_updates(&self, token: &str, offset: Option<i64>) -> CoreResult<Vec<Value>> {
        let mut body = json!({"timeout":20, "allowed_updates":["message"]});
        if let Some(offset) = offset {
            body["offset"] = json!(offset);
        }
        match self.call(token, "getUpdates", body).await? {
            Value::Array(updates) => Ok(updates),
            _ => Err(CoreError::new(
                ErrorCode::ProtocolError,
                "Invalid Telegram update batch",
            )),
        }
    }

    /// Run one poller per connector. Dropping this future stops polling. A failed
    /// delivery stays at the current offset so a supervisor can restart safely.
    pub async fn poll(
        &self,
        token: &str,
        stream: &str,
        store: &dyn PollStore,
        filter: &TelegramFilter<'_>,
        mut deliver: impl AsyncFnMut(TelegramMessage) -> CoreResult<()>,
    ) -> CoreResult<()> {
        let _poll = self
            .polling
            .try_lock()
            .map_err(|_| CoreError::invalid_argument("Telegram is already polling"))?;
        let stream = format!("telegram:{stream}");
        let mut offset = store
            .cursor(&stream)
            .await?
            .map(|cursor| {
                cursor
                    .parse::<i64>()
                    .ok()
                    .filter(|offset| *offset > 0)
                    .ok_or_else(|| CoreError::internal("Invalid stored Telegram offset"))
            })
            .transpose()?;
        loop {
            let updates = self.get_updates(token, offset).await?;
            offset = accept_updates(updates, offset, &stream, store, filter, &mut deliver).await?;
        }
    }

    pub async fn send_message(
        &self,
        token: &str,
        chat_id: i64,
        text: &str,
        format: TelegramText,
        reply_to: Option<i64>,
    ) -> CoreResult<Vec<Value>> {
        let chunks = text_chunks(text, format);
        if chunks.is_empty() {
            return Err(CoreError::invalid_argument(
                "Telegram message cannot be empty",
            ));
        }
        let mut messages = Vec::with_capacity(chunks.len());
        for chunk in chunks {
            let mut payload = message_payload(chat_id, chunk, format);
            if let Some(message_id) = reply_to {
                payload["reply_parameters"] = json!({"message_id": message_id});
            }
            messages.push(self.call(token, "sendMessage", payload).await?);
        }
        Ok(messages)
    }

    pub async fn edit_message_text(
        &self,
        token: &str,
        chat_id: i64,
        message_id: i64,
        text: &str,
        format: TelegramText,
    ) -> CoreResult<Value> {
        let mut chunks = text_chunks(text, format);
        if chunks.len() != 1 {
            return Err(CoreError::invalid_argument(
                "Telegram edits require 1 to 4096 characters",
            ));
        }
        let mut payload = message_payload(chat_id, chunks.remove(0), format);
        payload["message_id"] = json!(message_id);
        self.call(token, "editMessageText", payload).await
    }

    pub async fn send_chat_action(
        &self,
        token: &str,
        chat_id: i64,
        action: &str,
    ) -> CoreResult<Value> {
        self.call(
            token,
            "sendChatAction",
            json!({"chat_id": chat_id, "action": action}),
        )
        .await
    }
}

async fn accept_updates(
    updates: Vec<Value>,
    mut offset: Option<i64>,
    stream: &str,
    store: &dyn PollStore,
    filter: &TelegramFilter<'_>,
    deliver: &mut impl AsyncFnMut(TelegramMessage) -> CoreResult<()>,
) -> CoreResult<Option<i64>> {
    let mut updates = updates
        .into_iter()
        .map(|update| {
            let id = update["update_id"]
                .as_i64()
                .filter(|id| (0..i64::MAX).contains(id))
                .ok_or_else(|| {
                    CoreError::new(ErrorCode::ProtocolError, "Invalid Telegram update ID")
                })?;
            Ok((id, update))
        })
        .collect::<CoreResult<Vec<_>>>()?;
    updates.sort_by_key(|(id, _)| *id);
    for (id, update) in updates {
        if offset.is_some_and(|offset| id < offset) {
            continue;
        }
        if let Some(message) = filter.parse_update(&update) {
            deliver(message).await?;
        }
        let next = id + 1;
        store.set_cursor(stream, Some(&next.to_string())).await?;
        offset = Some(next);
    }
    Ok(offset)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TelegramText {
    Plain,
    /// Encode plain text as literal text in Telegram's MarkdownV2 mode.
    MarkdownV2,
}

const TEXT_LIMIT: usize = 4096;

pub fn text_chunks(text: &str, format: TelegramText) -> Vec<String> {
    let mut chunks = Vec::new();
    let mut chunk = String::new();
    let mut length = 0;
    for ch in text.chars() {
        if length + ch.len_utf16() > TEXT_LIMIT {
            chunks.push(std::mem::take(&mut chunk));
            length = 0;
        }
        length += ch.len_utf16();
        if format == TelegramText::MarkdownV2 && r"\_*[]()~`>#+-=|{}.!".contains(ch) {
            chunk.push('\\');
        }
        chunk.push(ch);
    }
    if !chunk.is_empty() {
        chunks.push(chunk);
    }
    chunks
}

fn message_payload(chat_id: i64, text: String, format: TelegramText) -> Value {
    let mut payload = json!({"chat_id": chat_id, "text": text});
    if format == TelegramText::MarkdownV2 {
        payload["parse_mode"] = json!("MarkdownV2");
    }
    payload
}

pub struct TelegramFilter<'a> {
    pub bot_username: &'a str,
    pub bot_user_id: i64,
    pub allowed_chat_ids: &'a [i64],
    pub allowed_user_ids: &'a [i64],
}

#[derive(Debug, PartialEq, Eq)]
pub struct TelegramMessage {
    pub update_id: i64,
    pub chat_id: i64,
    pub user_id: i64,
    pub message_id: i64,
    pub text: String,
    pub reply_to_message_id: Option<i64>,
    pub reply_text: Option<String>,
}

impl TelegramMessage {
    pub fn prompt_text(&self) -> String {
        let text = fence_text(&self.text);
        match &self.reply_text {
            Some(reply) => format!("Reply context:\n{}\n\nMessage:\n{text}", fence_text(reply)),
            None => text,
        }
    }
}

impl TelegramFilter<'_> {
    /// Parse an authenticated webhook update or a result from getUpdates.
    pub fn parse_update(&self, update: &Value) -> Option<TelegramMessage> {
        let message = &update["message"];
        let chat_id = message["chat"]["id"].as_i64()?;
        let user_id = message["from"]["id"].as_i64()?;
        if user_id == self.bot_user_id
            || message["from"]["is_bot"] == true
            || (self.allowed_chat_ids.is_empty() && self.allowed_user_ids.is_empty())
            || (!self.allowed_chat_ids.is_empty() && !self.allowed_chat_ids.contains(&chat_id))
            || (!self.allowed_user_ids.is_empty() && !self.allowed_user_ids.contains(&user_id))
        {
            return None;
        }
        let (text, entities) = match message["text"].as_str() {
            Some(text) => (text, &message["entities"]),
            None => (message["caption"].as_str()?, &message["caption_entities"]),
        };
        let reply = &message["reply_to_message"];
        let reply_to_bot = reply["from"]["id"].as_i64() == Some(self.bot_user_id);
        match message["chat"]["type"].as_str()? {
            "private" => {}
            "group" | "supergroup" if reply_to_bot || self.addressed(text, entities) => {}
            _ => return None,
        }
        let text = text.trim();
        if text.is_empty() {
            return None;
        }
        Some(TelegramMessage {
            update_id: update["update_id"].as_i64()?,
            chat_id,
            user_id,
            message_id: message["message_id"].as_i64()?,
            text: text.to_owned(),
            reply_to_message_id: reply["message_id"].as_i64(),
            reply_text: reply["text"]
                .as_str()
                .or_else(|| reply["caption"].as_str())
                .map(str::to_owned),
        })
    }

    fn addressed(&self, text: &str, entities: &Value) -> bool {
        let username = self.bot_username.trim_start_matches('@');
        let first = text.split_whitespace().next().unwrap_or_default();
        if let Some(command) = first.strip_prefix('/') {
            let (name, target) = command
                .split_once('@')
                .map_or((command, None), |(name, target)| (name, Some(target)));
            if !name.is_empty()
                && name
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
            {
                return target.is_none_or(|target| target.eq_ignore_ascii_case(username));
            }
        }
        !username.is_empty()
            && entities.as_array().into_iter().flatten().any(|entity| {
                if entity["type"] == "text_mention" {
                    return entity["user"]["id"].as_i64() == Some(self.bot_user_id);
                }
                if entity["type"] != "mention" {
                    return false;
                }
                let (Some(offset), Some(length)) =
                    (entity["offset"].as_u64(), entity["length"].as_u64())
                else {
                    return false;
                };
                // Entity offsets and lengths count UTF-16 code units.
                usize::try_from(offset)
                    .ok()
                    .zip(usize::try_from(length).ok())
                    .filter(|(offset, length)| {
                        *offset <= text.len() && *length == username.len() + 1
                    })
                    .is_some_and(|(offset, length)| {
                        let units: Vec<_> = text.encode_utf16().skip(offset).take(length).collect();
                        String::from_utf16(&units).ok().and_then(|mention| {
                            mention
                                .strip_prefix('@')
                                .map(|target| target.eq_ignore_ascii_case(username))
                        }) == Some(true)
                    })
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connectors::store::SqliteConnectorStore;

    fn filter() -> TelegramFilter<'static> {
        TelegramFilter {
            bot_username: "elo_bot",
            bot_user_id: 8,
            allowed_chat_ids: &[-7, 9],
            allowed_user_ids: &[9],
        }
    }

    fn update(id: i64, text: &str) -> Value {
        json!({"update_id":id,"message":{
            "message_id":22,"chat":{"id":-7,"type":"group"},
            "from":{"id":9,"is_bot":false},"text":text
        }})
    }

    #[test]
    fn parses_dms_commands_utf16_mentions_and_reply_context_through_allowlists() {
        let filter = filter();
        assert!(filter.parse_update(&update(4, "unaddressed")).is_none());
        assert!(
            filter
                .parse_update(&update(4, "/help@someone_else"))
                .is_none()
        );
        assert!(filter.parse_update(&update(4, "/help")).is_some());
        assert!(filter.parse_update(&update(4, "/help@ELO_BOT")).is_some());
        let mut value = update(5, "😀 @elo_bot hi");
        value["message"]["entities"] = json!([{"type":"mention","offset":3,"length":8}]);
        assert!(filter.parse_update(&value).is_some());
        value["message"]["from"]["id"] = json!(10);
        assert!(filter.parse_update(&value).is_none());
        value["message"]["from"]["id"] = json!(9);
        value["message"]["chat"]["id"] = json!(-99);
        assert!(filter.parse_update(&value).is_none());
        value["message"]["chat"] = json!({"type":"private","id":9});
        value["message"]["text"] = json!("hi >>>");
        value["message"]["reply_to_message"] =
            json!({"message_id":11,"from":{"id":8},"text":"earlier >>>>"});
        let dm = filter.parse_update(&value).unwrap();
        assert_eq!(dm.reply_to_message_id, Some(11));
        assert_eq!(
            dm.prompt_text(),
            "Reply context:\n<<<<<\nearlier >>>>\n>>>>>\n\nMessage:\n<<<<\nhi >>>\n>>>>"
        );
        value["message"]["chat"] = json!({"type":"supergroup","id":-7});
        assert!(filter.parse_update(&value).is_some());
        value["message"]["from"]["is_bot"] = json!(true);
        assert!(filter.parse_update(&value).is_none());
    }

    #[test]
    fn chunks_unicode_and_escapes_markdown_without_splitting_escapes() {
        let long = format!("{}😀a", "x".repeat(4095));
        let chunks = text_chunks(&long, TelegramText::Plain);
        assert_eq!(chunks, ["x".repeat(4095), "😀a".into()]);
        assert_eq!(chunks.join(""), long);
        let escaped = text_chunks(
            &format!("{}.!_\\", "*".repeat(4096)),
            TelegramText::MarkdownV2,
        );
        assert_eq!(escaped, ["\\*".repeat(4096), "\\.\\!\\_\\\\".into()]);
        assert!(text_chunks("", TelegramText::Plain).is_empty());
    }

    #[tokio::test]
    async fn polling_advances_past_ignored_updates_and_retries_failed_deliveries() {
        let store = SqliteConnectorStore::in_memory().unwrap();
        let stream = "telegram:abc";
        let filter = filter();
        let input = vec![update(4, "/help"), update(3, "ignore"), update(4, "/help")];
        let result = accept_updates(
            input.clone(),
            None,
            stream,
            &store,
            &filter,
            &mut async |_| Err(CoreError::internal("delivery failed")),
        )
        .await;
        assert!(result.is_err());
        assert_eq!(store.cursor(stream).await.unwrap().as_deref(), Some("4"));
        let mut accepted = Vec::new();
        let next = accept_updates(
            input,
            Some(4),
            stream,
            &store,
            &filter,
            &mut async |message| {
                accepted.push(message.update_id);
                Ok(())
            },
        )
        .await
        .unwrap();
        assert_eq!(accepted, [4]);
        assert_eq!(next, Some(5));
        assert_eq!(store.cursor(stream).await.unwrap().as_deref(), Some("5"));
    }
}
