//! REST providers for text and image conversations. Authentication comes from the supplied API key.

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::time::Duration;

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use reqwest::header::{ACCEPT, CONTENT_TYPE, HeaderValue};
use serde::Deserialize;
use serde_json::{Value, json};
use url::Url;

use crate::catalog::base_url;
use crate::model::{Image, MessageRole, protocol};
use crate::sse::{SseEvent, SseParser};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProviderKind {
    OpenaiResponses,
    #[serde(alias = "openai-compatible")]
    OpenaiChatCompletions,
    Anthropic,
    Gemini,
}

impl ProviderKind {
    pub fn id(self) -> &'static str {
        match self {
            Self::OpenaiResponses => "openai-responses",
            Self::OpenaiChatCompletions => "openai-chat-completions",
            Self::Anthropic => "anthropic",
            Self::Gemini => "gemini",
        }
    }

    fn default_base(self) -> &'static str {
        match self {
            Self::OpenaiResponses | Self::OpenaiChatCompletions => "https://api.openai.com/v1",
            Self::Anthropic => "https://api.anthropic.com/v1",
            Self::Gemini => "https://generativelanguage.googleapis.com/v1beta",
        }
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProviderConfig {
    pub provider: ProviderKind,
    pub base_url: Option<String>,
    pub api_key: Option<String>,
    pub model: String,
    pub max_tokens: Option<u32>,
}

#[derive(Debug, Clone)]
pub struct ProviderMessage<'a> {
    pub role: MessageRole,
    pub text: Cow<'a, str>,
    pub images: Cow<'a, [Image]>,
}

impl<'a> ProviderMessage<'a> {
    pub fn text(role: MessageRole, text: impl Into<Cow<'a, str>>) -> Self {
        Self {
            role,
            text: text.into(),
            images: Cow::Borrowed(&[]),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum ProviderEvent {
    Text(String),
    Reasoning(String),
    ToolCall {
        id: String,
        name: String,
        arguments: Value,
    },
}

#[derive(Clone)]
pub struct HttpProvider {
    client: reqwest::Client,
    config: ProviderConfig,
    base: Url,
    key: Option<HeaderValue>,
    #[cfg(test)]
    mock: Option<MockTransport>,
}

impl HttpProvider {
    pub fn new(config: ProviderConfig) -> CoreResult<Self> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(120))
            .build()
            .map_err(http_error)?;
        Self::with_client(client, config)
    }

    pub(crate) fn with_client(
        client: reqwest::Client,
        mut config: ProviderConfig,
    ) -> CoreResult<Self> {
        let model = config.model.trim();
        if model.is_empty()
            || model.len() > 1024
            || model.chars().any(char::is_control)
            || config.max_tokens == Some(0)
        {
            return Err(CoreError::invalid_argument(
                "Invalid model or maximum token count",
            ));
        }
        config.model = model.to_owned();
        let base = base_url(
            config
                .base_url
                .as_deref()
                .unwrap_or_else(|| config.provider.default_base()),
        )?;
        let raw_key = config.api_key.take();
        let key = raw_key
            .as_deref()
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(|key| {
                let header = match config.provider {
                    ProviderKind::OpenaiChatCompletions | ProviderKind::OpenaiResponses => {
                        format!("Bearer {key}")
                    }
                    _ => key.to_owned(),
                };
                let mut value = HeaderValue::from_str(&header)
                    .map_err(|_| CoreError::invalid_argument("Invalid API key"))?;
                value.set_sensitive(true);
                Ok(value)
            })
            .transpose()?;
        if key.is_none()
            && matches!(
                config.provider,
                ProviderKind::Gemini | ProviderKind::Anthropic
            )
        {
            return Err(CoreError::new(
                ErrorCode::Unauthorized,
                "Provider API key is required",
            ));
        }
        Ok(Self {
            client,
            config,
            base,
            key,
            #[cfg(test)]
            mock: None,
        })
    }

    #[cfg(test)]
    pub(crate) fn with_mock(mut self, mock: MockTransport) -> Self {
        self.mock = Some(mock);
        self
    }

    pub async fn stream(
        &self,
        messages: &[ProviderMessage<'_>],
        mut emit: impl FnMut(ProviderEvent) -> CoreResult<()>,
    ) -> CoreResult<()> {
        let mut response = self.send(messages, true).await?;
        let mime = response.content_type();
        if !mime.is_some_and(|value| {
            value
                .split(';')
                .next()
                .unwrap_or_default()
                .trim()
                .eq_ignore_ascii_case("text/event-stream")
        }) {
            return Err(protocol("Provider did not return an SSE stream"));
        }
        let mut parser = SseParser::default();
        let mut decoder = StreamDecoder::new(self.config.provider);
        while !decoder.done() {
            if !response
                .receive(|chunk| parser.push(chunk, |event| decoder.decode(event, &mut emit)))
                .await?
            {
                break;
            }
        }
        if !decoder.done() && (parser.has_partial_event() || !decoder.clean_eof()) {
            return Err(protocol("Provider stream ended before completion"));
        }
        decoder.flush(&mut emit)
    }

    /// The unary Gemini endpoint is useful for short responses such as titles.
    /// Other providers reuse the SSE path to collect their complete answer.
    pub async fn generate(&self, messages: &[ProviderMessage<'_>]) -> CoreResult<String> {
        let mut text = String::new();
        if self.config.provider == ProviderKind::Gemini {
            let mut response = self.send(messages, false).await?;
            let mut bytes = Vec::new();
            while response
                .receive(|chunk| {
                    if bytes.len() + chunk.len() > 16 * 1024 * 1024 {
                        return Err(protocol("Provider response exceeds 16 MiB"));
                    }
                    bytes.extend_from_slice(chunk);
                    Ok(())
                })
                .await?
            {}
            let data =
                serde_json::from_slice(&bytes).map_err(|_| protocol("Invalid Gemini response"))?;
            let mut decoder = StreamDecoder::new(ProviderKind::Gemini);
            decoder.gemini(&data, &mut |event| collect_text(&mut text, event))?;
            if !decoder.clean_eof() {
                return Err(protocol("Gemini returned no candidate result"));
            }
        } else {
            self.stream(messages, |event| collect_text(&mut text, event))
                .await?;
        }
        Ok(text)
    }

    async fn send(
        &self,
        messages: &[ProviderMessage<'_>],
        stream: bool,
    ) -> CoreResult<HttpResponse> {
        let (url, body) = self.request(messages, stream);
        let mut request = self.client.post(url).json(&body).header(
            ACCEPT,
            if stream {
                "text/event-stream"
            } else {
                "application/json"
            },
        );
        if let Some(key) = &self.key {
            let header = match self.config.provider {
                ProviderKind::Anthropic => "x-api-key",
                ProviderKind::Gemini => "x-goog-api-key",
                _ => "authorization",
            };
            request = request.header(header, key.clone());
        }
        if self.config.provider == ProviderKind::Anthropic {
            request = request.header("anthropic-version", "2023-06-01");
        }
        let request = request.build().map_err(http_error)?;
        let response = self.execute(request).await?;
        let status = response.status();
        if !status.is_success() {
            let message = format!("Provider returned HTTP {}", status.as_u16());
            return Err(match status.as_u16() {
                401 => CoreError::new(ErrorCode::Unauthorized, message),
                403 => CoreError::forbidden(message),
                408 | 504 => CoreError::retryable(ErrorCode::Timeout, message),
                429 | 500..=599 => CoreError::retryable(ErrorCode::Unavailable, message),
                _ => protocol(message),
            });
        }
        Ok(response)
    }

    async fn execute(&self, request: reqwest::Request) -> CoreResult<HttpResponse> {
        #[cfg(test)]
        if let Some(mock) = &self.mock {
            return mock(request).await.map(HttpResponse::Mock);
        }
        self.client
            .execute(request)
            .await
            .map(HttpResponse::Live)
            .map_err(http_error)
    }

    fn request(&self, messages: &[ProviderMessage<'_>], stream: bool) -> (Url, Value) {
        let model = &self.config.model;
        let max = self.config.max_tokens;
        let systems = messages
            .iter()
            .filter(|m| m.role == MessageRole::System)
            .map(|m| m.text.as_ref())
            .collect::<Vec<_>>()
            .join("\n\n");
        let conversation = || {
            messages
                .iter()
                .filter(|message| message.role != MessageRole::System)
        };
        let mut url = self.base.clone();
        let mut body;
        {
            let mut path = url.path_segments_mut().expect("HTTP URL has a path");
            path.pop_if_empty();
            match self.config.provider {
                ProviderKind::OpenaiChatCompletions => {
                    path.extend(["chat", "completions"]);
                    let messages: Vec<_> = messages.iter().map(openai_chat_message).collect();
                    body = json!({"model":model,"stream":stream,"messages":null});
                    body["messages"] = Value::Array(messages);
                    if let Some(max) = max {
                        body["max_completion_tokens"] = json!(max);
                    }
                }
                ProviderKind::OpenaiResponses => {
                    path.push("responses");
                    let messages: Vec<_> = conversation().map(openai_responses_message).collect();
                    body = json!({"model":model,"stream":stream,"store":false,"input":null});
                    body["input"] = Value::Array(messages);
                    if !systems.is_empty() {
                        body["instructions"] = json!(systems);
                    }
                    if let Some(max) = max {
                        body["max_output_tokens"] = json!(max);
                    }
                }
                ProviderKind::Anthropic => {
                    path.push("messages");
                    let messages: Vec<_> = conversation().map(anthropic_message).collect();
                    body = json!({"model":model,"stream":stream,"max_tokens":max.unwrap_or(4096),"messages":null});
                    body["messages"] = Value::Array(messages);
                    if !systems.is_empty() {
                        body["system"] = json!(systems);
                    }
                }
                ProviderKind::Gemini => {
                    let model = model.strip_prefix("models/").unwrap_or(model);
                    let method = if stream {
                        "streamGenerateContent"
                    } else {
                        "generateContent"
                    };
                    path.extend(["models", &format!("{model}:{method}")]);
                    let contents: Vec<_> = conversation().map(gemini_message).collect();
                    body = json!({"contents":null});
                    body["contents"] = Value::Array(contents);
                    if !systems.is_empty() {
                        body["systemInstruction"] = json!({"parts":[{"text":systems}]});
                    }
                    if let Some(max) = max {
                        body["generationConfig"] = json!({"maxOutputTokens":max});
                    }
                }
            }
        }
        if self.config.provider == ProviderKind::Gemini && stream {
            url.query_pairs_mut().append_pair("alt", "sse");
        }
        (url, body)
    }
}

enum HttpResponse {
    Live(reqwest::Response),
    #[cfg(test)]
    Mock(MockResponse),
}

impl HttpResponse {
    fn status(&self) -> reqwest::StatusCode {
        match self {
            Self::Live(response) => response.status(),
            #[cfg(test)]
            Self::Mock(response) => response.status,
        }
    }

    fn content_type(&self) -> Option<&str> {
        match self {
            Self::Live(response) => response.headers().get(CONTENT_TYPE)?.to_str().ok(),
            #[cfg(test)]
            Self::Mock(response) => Some(response.mime),
        }
    }

    async fn receive(
        &mut self,
        use_chunk: impl FnOnce(&[u8]) -> CoreResult<()>,
    ) -> CoreResult<bool> {
        match self {
            Self::Live(response) => {
                if let Some(chunk) = response.chunk().await.map_err(http_error)? {
                    use_chunk(&chunk)?;
                    return Ok(true);
                }
            }
            #[cfg(test)]
            Self::Mock(response) => {
                if let Some(chunk) = response.chunks.recv().await {
                    use_chunk(&chunk)?;
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }
}

#[cfg(test)]
pub(crate) type MockTransport = std::sync::Arc<
    dyn Fn(
            reqwest::Request,
        )
            -> std::pin::Pin<Box<dyn std::future::Future<Output = CoreResult<MockResponse>> + Send>>
        + Send
        + Sync,
>;

#[cfg(test)]
pub(crate) struct MockResponse {
    pub status: reqwest::StatusCode,
    pub mime: &'static str,
    pub chunks: tokio::sync::mpsc::Receiver<Vec<u8>>,
}

fn collect_text(text: &mut String, event: ProviderEvent) -> CoreResult<()> {
    if let ProviderEvent::Text(delta) = event {
        if text.len() + delta.len() > 16 * 1024 * 1024 {
            return Err(protocol("Provider text exceeds 16 MiB"));
        }
        text.push_str(&delta);
    }
    Ok(())
}

fn role(role: MessageRole) -> &'static str {
    match role {
        MessageRole::System => "system",
        MessageRole::User => "user",
        MessageRole::Assistant => "assistant",
    }
}

fn openai_chat_message(message: &ProviderMessage<'_>) -> Value {
    let content = if message.images.is_empty() {
        json!(message.text)
    } else {
        let mut content = Vec::new();
        if !message.text.is_empty() {
            content.push(json!({"type":"text","text":message.text}));
        }
        content.extend(message.images.iter().map(|img| json!({
            "type":"image_url","image_url":{"url":format!("data:{};base64,{}",img.mime_type,img.data)}
        })));
        json!(content)
    };
    json!({"role": role(message.role), "content": content})
}

fn openai_responses_message(message: &ProviderMessage<'_>) -> Value {
    let mut content = Vec::new();
    if !message.text.is_empty() {
        let kind = if message.role == MessageRole::Assistant {
            "output_text"
        } else {
            "input_text"
        };
        content.push(json!({"type":kind,"text":message.text}));
    }
    content.extend(message.images.iter().map(|img| json!({
        "type":"input_image","image_url":format!("data:{};base64,{}",img.mime_type,img.data),"detail":"auto"
    })));
    json!({"role":role(message.role),"content":content})
}

fn anthropic_message(message: &ProviderMessage<'_>) -> Value {
    let mut content = Vec::new();
    if !message.text.is_empty() {
        content.push(json!({"type":"text","text":message.text}));
    }
    content.extend(message.images.iter().map(|img| {
        json!({
            "type":"image","source":{"type":"base64","media_type":img.mime_type,"data":img.data}
        })
    }));
    json!({"role":role(message.role),"content":content})
}

fn gemini_message(message: &ProviderMessage<'_>) -> Value {
    let mut parts = Vec::new();
    if !message.text.is_empty() {
        parts.push(json!({"text":message.text}));
    }
    parts.extend(
        message
            .images
            .iter()
            .map(|img| json!({"inlineData":{"mimeType":img.mime_type,"data":img.data}})),
    );
    let role = if message.role == MessageRole::Assistant {
        "model"
    } else {
        "user"
    };
    json!({"role":role,"parts":parts})
}

fn http_error(err: reqwest::Error) -> CoreError {
    if err.is_timeout() {
        return CoreError::retryable(ErrorCode::Timeout, "Provider HTTP request timed out");
    }
    CoreError::retryable(
        ErrorCode::Unavailable,
        format!("Provider HTTP request failed: {}", err.without_url()),
    )
}

#[derive(Default)]
struct Tool {
    id: String,
    name: String,
    partial: String,
    arguments: Value,
}

pub struct StreamDecoder {
    provider: ProviderKind,
    tools: BTreeMap<u64, Tool>,
    done: bool,
    finish_seen: bool,
}

impl StreamDecoder {
    pub fn new(provider: ProviderKind) -> Self {
        Self {
            provider,
            tools: BTreeMap::new(),
            done: false,
            finish_seen: false,
        }
    }

    pub fn done(&self) -> bool {
        self.done
    }

    fn clean_eof(&self) -> bool {
        self.finish_seen
    }

    pub fn decode(
        &mut self,
        event: SseEvent<'_>,
        mut emit: impl FnMut(ProviderEvent) -> CoreResult<()>,
    ) -> CoreResult<()> {
        if self.done || event.data.trim().is_empty() {
            return Ok(());
        }
        if event.is_done() {
            self.done = true;
            return self.flush(&mut emit);
        }
        let value: Value =
            serde_json::from_str(&event.data).map_err(|_| protocol("Invalid provider SSE JSON"))?;
        if !value.is_object() {
            return Err(protocol("Provider SSE frame must be a JSON object"));
        }
        let kind = value["type"]
            .as_str()
            .or(event.event.as_deref())
            .unwrap_or_default();
        if kind == "error" || !value["error"].is_null() {
            return Err(provider_error(&value));
        }
        match self.provider {
            ProviderKind::OpenaiChatCompletions => self.openai_chat(&value, &mut emit),
            ProviderKind::OpenaiResponses => self.openai_responses(kind, &value, &mut emit),
            ProviderKind::Anthropic => self.anthropic(kind, &value, &mut emit),
            ProviderKind::Gemini => self.gemini(&value, &mut emit),
        }
    }

    fn openai_chat(&mut self, value: &Value, emit: &mut Emit<'_>) -> CoreResult<()> {
        let choice = &value["choices"][0];
        let delta = &choice["delta"];
        text(delta["content"].as_str(), false, emit)?;
        text(
            delta["reasoning_content"]
                .as_str()
                .or(delta["reasoning"].as_str()),
            true,
            emit,
        )?;
        for (offset, value) in array(&delta["tool_calls"]).iter().enumerate() {
            let index = value["index"].as_u64().unwrap_or(offset as u64);
            let tool = self.tools.entry(index).or_default();
            append(&mut tool.id, &value["id"]);
            append(&mut tool.name, &value["function"]["name"]);
            append(&mut tool.partial, &value["function"]["arguments"]);
        }
        if let Some(reason) = choice["finish_reason"].as_str() {
            if matches!(reason, "content_filter" | "error") {
                return Err(protocol(format!("Provider stopped generation: {reason}")));
            }
            self.finish_seen = true;
            self.flush(emit)?;
        }
        Ok(())
    }

    fn openai_responses(
        &mut self,
        kind: &str,
        value: &Value,
        emit: &mut Emit<'_>,
    ) -> CoreResult<()> {
        match kind {
            "response.output_text.delta" | "response.refusal.delta" => {
                text(value["delta"].as_str(), false, emit)?
            }
            "response.reasoning_summary_text.delta" | "response.reasoning_text.delta" => {
                text(value["delta"].as_str(), true, emit)?
            }
            "response.output_item.done" if value["item"]["type"] == "function_call" => {
                let item = &value["item"];
                emit_tool(
                    Tool {
                        id: string(&item["call_id"]),
                        name: string(&item["name"]),
                        partial: string(&item["arguments"]),
                        arguments: Value::Null,
                    },
                    emit,
                )?;
            }
            "response.completed" => self.done = true,
            "response.failed" | "response.incomplete" => {
                return Err(provider_error(&value["response"]));
            }
            _ => {}
        }
        Ok(())
    }

    fn anthropic(&mut self, kind: &str, value: &Value, emit: &mut Emit<'_>) -> CoreResult<()> {
        let index = value["index"].as_u64().unwrap_or_default();
        match kind {
            "content_block_start" => {
                let block = &value["content_block"];
                match block["type"].as_str() {
                    Some("tool_use") => {
                        self.tools.insert(
                            index,
                            Tool {
                                id: string(&block["id"]),
                                name: string(&block["name"]),
                                arguments: block["input"].clone(),
                                partial: String::new(),
                            },
                        );
                    }
                    Some("text") => text(block["text"].as_str(), false, emit)?,
                    Some("thinking") => text(block["thinking"].as_str(), true, emit)?,
                    _ => {}
                }
            }
            "content_block_delta" => {
                let delta = &value["delta"];
                match delta["type"].as_str() {
                    Some("text_delta") => text(delta["text"].as_str(), false, emit)?,
                    Some("thinking_delta") => text(delta["thinking"].as_str(), true, emit)?,
                    Some("input_json_delta") => {
                        if let Some(tool) = self.tools.get_mut(&index) {
                            append(&mut tool.partial, &delta["partial_json"]);
                        }
                    }
                    _ => {}
                }
            }
            "content_block_stop" => {
                if let Some(tool) = self.tools.remove(&index) {
                    emit_tool(tool, emit)?;
                }
            }
            "message_stop" => self.done = true,
            _ => {}
        }
        Ok(())
    }

    fn gemini(&mut self, value: &Value, emit: &mut Emit<'_>) -> CoreResult<()> {
        if let Some(block) = value["promptFeedback"]["blockReason"].as_str() {
            return Err(protocol(format!("Gemini blocked the prompt: {block}")));
        }
        let candidate = &value["candidates"][0];
        for part in array(&candidate["content"]["parts"]) {
            text(part["text"].as_str(), part["thought"] == true, emit)?;
            let function = &part["functionCall"];
            if let Some(name) = function["name"].as_str() {
                emit(ProviderEvent::ToolCall {
                    id: function["id"]
                        .as_str()
                        .map_or_else(crate::model::new_id, str::to_owned),
                    name: name.to_owned(),
                    arguments: function["args"].clone(),
                })?;
            }
        }
        if let Some(reason) = candidate["finishReason"].as_str()
            && reason != "FINISH_REASON_UNSPECIFIED"
        {
            if !matches!(reason, "STOP" | "MAX_TOKENS") {
                return Err(protocol(format!("Gemini stopped generation: {reason}")));
            }
            self.finish_seen = true;
            self.done = true;
        }
        Ok(())
    }

    fn flush(&mut self, emit: &mut Emit<'_>) -> CoreResult<()> {
        for (_, tool) in std::mem::take(&mut self.tools) {
            emit_tool(tool, emit)?;
        }
        Ok(())
    }
}

type Emit<'a> = dyn FnMut(ProviderEvent) -> CoreResult<()> + 'a;

fn emit_tool(tool: Tool, emit: &mut Emit<'_>) -> CoreResult<()> {
    let arguments = if tool.partial.is_empty() {
        tool.arguments
    } else {
        serde_json::from_str(&tool.partial)
            .map_err(|_| protocol("Invalid provider tool arguments"))?
    };
    emit(ProviderEvent::ToolCall {
        id: tool.id,
        name: tool.name,
        arguments,
    })
}

fn text(text: Option<&str>, reasoning: bool, emit: &mut Emit<'_>) -> CoreResult<()> {
    if let Some(text) = text.filter(|text| !text.is_empty()) {
        emit(if reasoning {
            ProviderEvent::Reasoning(text.to_owned())
        } else {
            ProviderEvent::Text(text.to_owned())
        })?;
    }
    Ok(())
}

fn string(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_owned()
}

fn append(output: &mut String, value: &Value) {
    if let Some(fragment) = value.as_str() {
        output.push_str(fragment);
    }
}

fn array(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

fn provider_error(value: &Value) -> CoreError {
    let error = &value["error"];
    let message = error["message"]
        .as_str()
        .or(value["message"].as_str())
        .or(value["incomplete_details"]["reason"].as_str())
        .unwrap_or("Provider reported a streaming failure");
    let message: String = message.chars().take(512).collect();
    if matches!(
        error["type"].as_str(),
        Some("overloaded_error" | "rate_limit_error" | "api_error")
    ) {
        CoreError::retryable(ErrorCode::Unavailable, message)
    } else {
        protocol(message)
    }
}
