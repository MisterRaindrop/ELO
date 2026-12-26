use std::borrow::Cow;
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use elo_protocol::error::{CoreError, CoreResult};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::harness::{Harness, TurnRun};
use crate::model::{
    MessageRole, Prompt, Thread, ThreadBackend, Turn, TurnItem, cancelled, new_id, protocol,
};
use crate::providers::{HttpProvider, ProviderConfig, ProviderEvent, ProviderMessage};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum Language {
    #[default]
    #[serde(rename = "en")]
    English,
    #[serde(rename = "zh-CN")]
    SimplifiedChinese,
}

impl Language {
    fn reply_instruction(self) -> &'static str {
        match self {
            Self::English => "Reply in the user's language. If it is unclear, reply in English.",
            Self::SimplifiedChinese => "请使用用户的语言回复。如果无法确定，请用简体中文回复。",
        }
    }

    fn image_title(self) -> &'static str {
        match self {
            Self::English => "Image conversation",
            Self::SimplifiedChinese => "图片对话",
        }
    }
}

#[derive(Default, Clone)]
pub struct DailyChat {
    harness: Harness,
    chats: Arc<Mutex<BTreeMap<String, Chat>>>,
    client: Option<Arc<dyn Fn() -> reqwest::Client + Send + Sync>>,
}

#[derive(Clone)]
struct Chat {
    provider: HttpProvider,
    language: Language,
    generate_title: bool,
}

impl DailyChat {
    pub fn new(harness: Harness) -> Self {
        Self {
            harness,
            chats: Arc::default(),
            client: None,
        }
    }

    pub(crate) fn with_client(
        factory: impl Fn() -> reqwest::Client + Send + Sync + 'static,
    ) -> Self {
        Self {
            client: Some(Arc::new(factory)),
            ..Self::default()
        }
    }

    pub fn harness(&self) -> &Harness {
        &self.harness
    }

    pub fn create(
        &self,
        config: ProviderConfig,
        language: Language,
        generate_title: bool,
        title: Option<String>,
    ) -> CoreResult<Thread> {
        let agent_id = config.provider.id().to_owned();
        self.create_bound(agent_id, config, language, generate_title, title)
    }

    pub fn create_bound(
        &self,
        agent_id: String,
        config: ProviderConfig,
        language: Language,
        generate_title: bool,
        title: Option<String>,
    ) -> CoreResult<Thread> {
        let provider = match &self.client {
            Some(factory) => HttpProvider::with_client(factory(), config)?,
            None => HttpProvider::new(config)?,
        };
        self.create_with_provider(agent_id, provider, language, generate_title, title)
    }

    pub(crate) fn create_with_provider(
        &self,
        agent_id: String,
        provider: HttpProvider,
        language: Language,
        generate_title: bool,
        title: Option<String>,
    ) -> CoreResult<Thread> {
        let mut chats = self.chats.lock().unwrap();
        let thread = self
            .harness
            .create_thread(ThreadBackend::DailyChat, agent_id, None, title)?;
        chats.insert(
            thread.id.clone(),
            Chat {
                provider,
                language,
                generate_title,
            },
        );
        Ok(thread)
    }

    pub fn thread(&self, id: &str) -> CoreResult<Thread> {
        let thread = self.harness.thread(id)?;
        if thread.backend != ThreadBackend::DailyChat {
            return Err(CoreError::not_found("Daily Chat thread not found"));
        }
        Ok(thread)
    }

    pub fn list(&self) -> Vec<Thread> {
        self.harness
            .threads()
            .into_iter()
            .filter(|thread| thread.backend == ThreadBackend::DailyChat)
            .collect()
    }

    pub fn send(&self, thread_id: &str, prompt: Prompt) -> CoreResult<Turn> {
        let (chat, turn, run) = {
            let chats = self.chats.lock().unwrap();
            let chat = chats
                .get(thread_id)
                .cloned()
                .ok_or_else(|| CoreError::not_found("Daily Chat thread is closed or missing"))?;
            let (turn, run) = self.harness.begin(thread_id, prompt.clone())?;
            (chat, turn, run)
        };
        let manager = self.clone();
        run.launch(manager.execute(chat, run.clone(), prompt));
        Ok(turn)
    }

    pub fn close(&self, id: &str) -> CoreResult<bool> {
        let mut chats = self.chats.lock().unwrap();
        let thread = self.thread(id)?;
        if chats.remove(id).is_none() {
            return Ok(false);
        }
        if let Some(turn_id) = thread.turn_ids.last() {
            self.harness.cancel(turn_id)?;
        }
        Ok(true)
    }

    pub(crate) fn shutdown(&self) {
        self.harness.shutdown();
        self.chats.lock().unwrap().clear();
    }

    async fn execute(self, chat: Chat, run: TurnRun, prompt: Prompt) -> CoreResult<()> {
        let history = self.harness.completed(&run.thread_id)?;
        let mut messages = vec![ProviderMessage::text(
            MessageRole::System,
            chat.language.reply_instruction(),
        )];
        for turn in &history {
            let (user, assistant) = exchange(turn);
            if let Some(user) = user
                && !assistant.trim().is_empty()
            {
                messages.extend([
                    user,
                    ProviderMessage::text(MessageRole::Assistant, assistant),
                ]);
            }
        }
        messages.push(ProviderMessage {
            role: MessageRole::User,
            text: Cow::Borrowed(&prompt.text),
            images: Cow::Borrowed(&prompt.images),
        });
        let mut reply_text = String::new();
        let mut reasoning_bytes = 0;
        let response_id = new_id();
        let reasoning_id = new_id();
        let stream = chat.provider.stream(&messages, |event| {
            match event {
                ProviderEvent::Text(text) => {
                    if reply_text.len() + text.len() > 16 * 1024 * 1024 {
                        return Err(protocol("Daily Chat response exceeds 16 MiB"));
                    }
                    reply_text.push_str(&text);
                    run.append_text(&response_id, &text, false);
                }
                ProviderEvent::Reasoning(text) => {
                    reasoning_bytes += text.len();
                    if reasoning_bytes > 16 * 1024 * 1024 {
                        return Err(protocol("Daily Chat reasoning exceeds 16 MiB"));
                    }
                    run.append_text(&reasoning_id, &text, true);
                }
                ProviderEvent::ToolCall {
                    id,
                    name,
                    arguments,
                } => {
                    run.put(TurnItem::ToolCall {
                        id: format!("provider:{id}"),
                        name,
                        arguments,
                    });
                }
            }
            Ok(())
        });
        tokio::select! {
            biased;
            () = run.cancelled() => return Err(cancelled()),
            result = stream => result?,
        }
        if self.harness.needs_title(&run.thread_id)? {
            let mut title = fallback_title(
                chat.language,
                &prompt.text,
                &reply_text,
                prompt.images.len(),
            );
            if chat.generate_title
                && (!reply_text.trim().is_empty() || !prompt.text.trim().is_empty())
            {
                let input = title_messages(
                    chat.language,
                    &prompt.text,
                    &reply_text,
                    prompt.images.len(),
                );
                let generate =
                    tokio::time::timeout(Duration::from_secs(10), chat.provider.generate(&input));
                let result = tokio::select! {
                    biased;
                    () = run.cancelled() => return Err(cancelled()),
                    result = generate => result,
                };
                if let Ok(Ok(text)) = result {
                    title = title_excerpt(&text).or(title);
                }
            }
            if let Some(title) = title {
                self.harness.set_first_title(&run.thread_id, title);
            }
        }
        Ok(())
    }
}

fn exchange(turn: &Turn) -> (Option<ProviderMessage<'_>>, Cow<'_, str>) {
    let mut user = None;
    let mut assistant = Cow::Borrowed("");
    for item in &turn.items {
        match item {
            TurnItem::Message {
                role: MessageRole::User,
                text,
                images,
                ..
            } if user.is_none() => {
                user = Some(ProviderMessage {
                    role: MessageRole::User,
                    text: Cow::Borrowed(text),
                    images: Cow::Borrowed(images),
                })
            }
            TurnItem::Message {
                role: MessageRole::Assistant,
                text,
                ..
            } => {
                if assistant.is_empty() {
                    assistant = Cow::Borrowed(text);
                } else {
                    assistant.to_mut().push('\n');
                    assistant.to_mut().push_str(text);
                }
            }
            _ => {}
        }
    }
    (user, assistant)
}

pub fn title_messages(
    language: Language,
    user: &str,
    assistant: &str,
    image_count: usize,
) -> [ProviderMessage<'static>; 2] {
    let instruction = match language {
        Language::English => {
            "Write a short title for the exchange. Use the user's language, then the assistant's language if there is no user text. Use English if unclear. Return only the title, without Markdown or quotes."
        }
        Language::SimplifiedChinese => {
            "为这轮对话写一个简短标题。使用用户的语言。没有用户文本时根据助手回复选择语言，无法判断时用简体中文。只输出标题，不加引号或 Markdown。"
        }
    };
    let shorten = |text: &str| text.chars().take(1_500).collect::<String>();
    [
        ProviderMessage::text(MessageRole::System, instruction),
        ProviderMessage::text(
            MessageRole::User,
            json!({
                "user":shorten(user), "assistant":shorten(assistant), "imageCount":image_count
            })
            .to_string(),
        ),
    ]
}

pub fn fallback_title(
    language: Language,
    user: &str,
    assistant: &str,
    image_count: usize,
) -> Option<String> {
    title_excerpt(user)
        .or_else(|| title_excerpt(assistant))
        .or_else(|| (image_count > 0).then(|| language.image_title().to_owned()))
}

fn title_excerpt(text: &str) -> Option<String> {
    let line = text
        .lines()
        .find(|line| !line.trim().is_empty())?
        .trim()
        .trim_matches(['#', '*', '`', '"', '\'', '“', '”', '「', '」'])
        .trim();
    let title: String = line
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(40)
        .collect();
    (!title.is_empty()).then(|| title.trim_end().to_owned())
}
