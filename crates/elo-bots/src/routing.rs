use std::{collections::BTreeSet, sync::LazyLock};

use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::{
    choice_request::authored_text,
    prompt_language::Language,
    state_machine::{ExecutionState, WaitReason},
};

pub const MAX_HANDOFF_HOPS: u8 = 4;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Member {
    pub id: String,
    pub name: String,
}

pub fn mentioned_bots<'a>(text: &str, members: &'a [Member]) -> Vec<&'a Member> {
    let mut remaining = authored_text(text);
    let mut sorted: Vec<_> = members
        .iter()
        .filter(|member| !member.name.trim().is_empty())
        .collect();
    sorted.sort_by_key(|member| std::cmp::Reverse(member.name.len()));
    let mut found = Vec::new();
    let mut seen = BTreeSet::new();
    for member in sorted {
        let mention = format!("@{}", member.name);
        let indices: Vec<_> = remaining
            .match_indices(&mention)
            .filter(|(start, _)| {
                let end = start + mention.len();
                let before = remaining[..*start].chars().next_back();
                let after = remaining[end..].chars().next();
                !before.is_some_and(token_char) && !after.is_some_and(token_char)
            })
            .map(|(index, _)| index)
            .collect();
        if let Some(&index) = indices.first()
            && seen.insert(&member.id)
        {
            found.push((index, member));
            for index in indices.into_iter().rev() {
                remaining.replace_range(index..index + mention.len(), &" ".repeat(mention.len()));
            }
        }
    }
    found.sort_by_key(|(index, _)| *index);
    found.into_iter().map(|(_, member)| member).collect()
}

fn token_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' || ch == '@'
}

pub fn distribute<T>(targets: impl IntoIterator<Item = T>, bot_ids: &[String]) -> Vec<(T, &str)> {
    targets
        .into_iter()
        .zip(bot_ids.iter().map(String::as_str).cycle())
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffTrace {
    pub conversation_id: String,
    pub chain_id: String,
    pub hop: u8,
    pub current_bot_id: String,
    pub visited: BTreeSet<String>,
}

impl HandoffTrace {
    pub fn start(conversation_id: &str, source_message_id: &str, sender_bot_id: &str) -> Self {
        Self {
            conversation_id: conversation_id.into(),
            chain_id: source_message_id.into(),
            hop: 0,
            current_bot_id: sender_bot_id.into(),
            visited: BTreeSet::from([sender_bot_id.to_owned()]),
        }
    }

    /// Carry the returned trace into the recipient's next turn.
    pub fn advance(&self, conversation_id: &str, from: &str, to: &str) -> Option<Self> {
        if self.conversation_id != conversation_id
            || self.hop >= MAX_HANDOFF_HOPS
            || self.current_bot_id != from
            || self.chain_id.is_empty()
            || self.visited.len() != usize::from(self.hop) + 1
            || !self.visited.contains(from)
            || self.visited.contains(to)
        {
            return None;
        }
        let mut next = self.clone();
        next.hop += 1;
        next.current_bot_id = to.into();
        next.visited.insert(to.to_owned());
        Some(next)
    }
}

pub fn route_group_reply(
    trace: &HandoffTrace,
    conversation_id: &str,
    sender: &str,
    text: &str,
    members: &[Member],
) -> Vec<(String, HandoffTrace)> {
    if !members.iter().any(|member| member.id == sender) {
        return Vec::new();
    }
    mentioned_bots(text, members)
        .into_iter()
        .filter_map(|bot| {
            trace
                .advance(conversation_id, sender, &bot.id)
                .map(|next| (bot.id.clone(), next))
        })
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryMode {
    Steer,
    Queue,
    Parallel,
}

#[derive(Debug, Clone)]
pub struct ActiveExecution {
    pub id: String,
    pub agent: String,
    pub state: ExecutionState,
    pub waiting_for: Option<WaitReason>,
}

#[derive(Debug, Clone)]
pub struct AvailableAgent {
    pub id: String,
    pub available: bool,
    pub enforces_read_only: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum MessageRoute {
    ReplyInteraction {
        execution_id: String,
    },
    ParallelDelegate {
        target_agent_id: String,
        read_only: bool,
    },
    UnavailableAgent {
        target_agent_id: String,
        message: &'static str,
    },
    Steer {
        execution_id: String,
        target_agent_id: String,
    },
    Queue {
        execution_id: String,
        target_agent_id: String,
    },
    Direct,
}

static RESEARCH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?i)调研|研究|调查|排查|检查|审核|审查|审阅|评审|对比|比较|分析|阅读|验证|\b(research|investigate|inspect|check|review|audit|analy[sz]e|explore|compare|read)\b"
).unwrap()
});
static WRITE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?i)(?:^|[，。；;、,:：\n]|并且|然后|之后|接着|顺便|同时|帮我|请|并|后|再|\b(?:and|then|also|please|now)\b)\s*(?:修复|修改|实现|重构|提交|部署|发布|删除|写入|编辑|安装|开发|(?:fix|modify|change|implement|refactor|commit|deploy|publish|delete|write|edit|install|build)\b)"
).unwrap()
});
static READ_ONLY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?i)只读|\bread[ -]only\b|(?:不要|别|无需|禁止|先不)\s*(?:修复|修改|写入|编辑|提交|删除)|\b(?:do not|don't|never|without)\s+(?:fix|modify|change|edit|write|commit|delete|touch)\b"
).unwrap()
});
static AGENT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?i)(?-u:\b)(claude(?:\s+code)?|codex|gpt|agy|antigravity|gemini|opencode|deepseek)(?-u:\b)"
).unwrap()
});
static DELEGATE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:让|用|请|叫|安排|派|交给|\b(?:ask|let|have|get|use))\s*$").unwrap()
});
static NEGATED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)不要|不用|无需|不必|禁止|\b(?:do not|don't|never)\b").unwrap()
});
static PARALLEL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?i)同时|并行|一起|顺便|另外|\b(?:also|parallel|concurrently|simultaneously|meanwhile|too)\b"
).unwrap()
});

pub fn is_read_only_research(text: &str) -> bool {
    READ_ONLY.is_match(text) || RESEARCH.is_match(text) && !WRITE.is_match(text)
}

pub fn is_write_request(text: &str) -> bool {
    WRITE.is_match(text) && !READ_ONLY.is_match(text)
}

pub struct RouteMessage<'a> {
    pub text: &'a str,
    pub delivery_mode: Option<DeliveryMode>,
    pub target_agent_id: Option<&'a str>,
    pub reply_to_execution_id: Option<&'a str>,
    /// Scope these records to the current conversation before routing.
    pub active_executions: &'a [ActiveExecution],
    pub available_agents: &'a [AvailableAgent],
    pub language: Language,
}

pub fn route_incoming(input: RouteMessage<'_>) -> MessageRoute {
    use DeliveryMode::*;
    let reply = input
        .active_executions
        .iter()
        .find(|execution| Some(execution.id.as_str()) == input.reply_to_execution_id);
    let accepts_reply = |execution: &&ActiveExecution| {
        execution.state == ExecutionState::WaitingApproval
            || execution.state == ExecutionState::WaitingUser
                && !matches!(
                    execution.waiting_for,
                    Some(WaitReason::Choice | WaitReason::Pause)
                )
    };
    if let Some(execution) = reply.filter(accepts_reply) {
        return MessageRoute::ReplyInteraction {
            execution_id: execution.id.clone(),
        };
    }
    if input.reply_to_execution_id.is_none()
        && !matches!(input.delivery_mode, Some(Queue | Parallel))
    {
        let mut waiting = input
            .active_executions
            .iter()
            .filter(accepts_reply)
            .filter(|execution| execution.state != ExecutionState::WaitingApproval);
        if let Some(execution) = waiting.next()
            && waiting.next().is_none()
        {
            return MessageRoute::ReplyInteraction {
                execution_id: execution.id.clone(),
            };
        }
    }
    let busy = |execution: &&ActiveExecution| !execution.state.terminal();
    let current = reply
        .filter(busy)
        .or_else(|| {
            input
                .active_executions
                .iter()
                .filter(busy)
                .find(|execution| Some(execution.agent.as_str()) == input.target_agent_id)
        })
        .or_else(|| input.active_executions.iter().find(busy));
    let parallel = if input.delivery_mode == Some(Parallel) {
        input.target_agent_id
    } else if input.delivery_mode != Some(Queue) {
        current.and_then(|execution| research_target(input.text, &execution.agent))
    } else {
        None
    };
    if let Some(agent) = parallel {
        let read_only = is_read_only_research(input.text);
        let available = input
            .available_agents
            .iter()
            .find(|entry| entry.id == agent);
        if available
            .is_none_or(|entry| !entry.available || (read_only && !entry.enforces_read_only))
        {
            return MessageRoute::UnavailableAgent {
                target_agent_id: agent.into(),
                message: input.language.text(
                    "The requested agent is unavailable for this task.",
                    "所选 Agent 无法执行此任务。",
                ),
            };
        }
        return MessageRoute::ParallelDelegate {
            target_agent_id: agent.into(),
            read_only,
        };
    }
    if let Some(execution) = current {
        if input.delivery_mode == Some(Steer) && execution.state == ExecutionState::Running {
            return MessageRoute::Steer {
                execution_id: execution.id.clone(),
                target_agent_id: execution.agent.clone(),
            };
        }
        return MessageRoute::Queue {
            execution_id: execution.id.clone(),
            target_agent_id: execution.agent.clone(),
        };
    }
    MessageRoute::Direct
}

fn research_target(text: &str, current: &str) -> Option<&'static str> {
    if !is_read_only_research(text) {
        return None;
    }
    AGENT.find_iter(text).find_map(|matched| {
        let name = matched.as_str();
        let alias = match name.to_ascii_lowercase().as_str() {
            "gpt" => "codex",
            "agy" => "antigravity",
            value if value.starts_with("claude") => "claude",
            value => match value {
                "codex" => "codex",
                "antigravity" => "antigravity",
                "gemini" => "gemini",
                "opencode" => "opencode",
                "deepseek" => "deepseek",
                _ => return None,
            },
        };
        let prefix = &text[..matched.start()];
        let suffix = &text[matched.end()..];
        if alias != current
            && !NEGATED.is_match(prefix)
            && !NEGATED.is_match(suffix)
            && (DELEGATE.is_match(prefix) || PARALLEL.is_match(text))
            && RESEARCH.is_match(suffix)
        {
            Some(alias)
        } else {
            None
        }
    })
}

/// Resolves a conversation and its members before exposing routing or queue operations.
pub struct ConversationCoordinator<'a> {
    store: &'a dyn crate::store::BotStoreApi,
    queue: &'a crate::queue::BotMessageQueue,
}

impl<'a> ConversationCoordinator<'a> {
    pub fn new(
        store: &'a dyn crate::store::BotStoreApi,
        queue: &'a crate::queue::BotMessageQueue,
    ) -> Self {
        Self { store, queue }
    }

    pub fn route(
        &self,
        conversation_id: &str,
        input: RouteMessage<'_>,
    ) -> elo_protocol::error::CoreResult<MessageRoute> {
        let room = self.conversation(conversation_id)?;
        let active = self
            .store
            .list_executions(Some(conversation_id))?
            .into_iter()
            .filter(|execution| {
                !execution.state.terminal() && room.draft.bot_ids.contains(&execution.draft.bot_id)
            })
            .filter_map(|execution| {
                let id = execution.draft.id?;
                Some(ActiveExecution {
                    id,
                    agent: execution
                        .draft
                        .agent
                        .unwrap_or_else(|| room.draft.brain_provider.clone()),
                    state: execution.state,
                    waiting_for: execution.waiting_for,
                })
            })
            .collect::<Vec<_>>();
        Ok(route_incoming(RouteMessage {
            active_executions: &active,
            ..input
        }))
    }

    pub fn enqueue(
        &self,
        input: crate::queue::EnqueueMessage,
    ) -> elo_protocol::error::CoreResult<crate::queue::QueuedMessage> {
        let room = self.conversation(&input.lane.conversation_id)?;
        if !room.draft.bot_ids.contains(&input.lane.bot_id) {
            return Err(elo_protocol::error::CoreError::forbidden(
                "Bot is not a conversation member",
            ));
        }
        self.queue.enqueue(input)
    }

    pub fn group_handoffs(
        &self,
        trace: &HandoffTrace,
        conversation_id: &str,
        sender: &str,
        text: &str,
    ) -> elo_protocol::error::CoreResult<Vec<(String, HandoffTrace)>> {
        let room = self.conversation(conversation_id)?;
        if room.draft.kind != crate::store::ConversationKind::Group {
            return Ok(Vec::new());
        }
        let members: Vec<_> = self
            .store
            .list_bots()?
            .into_iter()
            .filter_map(|bot| {
                let id = bot.draft.id?;
                room.draft.bot_ids.contains(&id).then_some(Member {
                    id,
                    name: bot.draft.name,
                })
            })
            .collect();
        Ok(route_group_reply(
            trace,
            conversation_id,
            sender,
            text,
            &members,
        ))
    }

    fn conversation(
        &self,
        id: &str,
    ) -> elo_protocol::error::CoreResult<crate::store::ConversationRecord> {
        self.store
            .get_conversation(id)?
            .ok_or_else(|| elo_protocol::error::CoreError::not_found("Conversation not found"))
    }
}
