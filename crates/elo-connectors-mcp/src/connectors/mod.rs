pub mod discord;
pub mod github;
pub mod gitlab;
pub mod jira;
pub mod lark;
pub mod linear;
pub mod poller;
pub mod slack;
pub mod store;
pub mod telegram;

mod http;

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    Github,
    Gitlab,
    Linear,
    Slack,
    Discord,
    Lark,
    Telegram,
    Jira,
    Generic,
}

/// Match the desktop connector prompt fence. The quoted text cannot close it.
fn fence_text(text: &str) -> String {
    let width = text.split(|ch| ch != '>').map(str::len).max().unwrap_or(0) + 1;
    let width = width.max(3);
    format!("{}\n{text}\n{}", "<".repeat(width), ">".repeat(width))
}
