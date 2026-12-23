use std::{collections::HashSet, sync::LazyLock};

use elo_protocol::error::{CoreError, CoreResult};
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::{prompt_language::Language, require_text};

static FENCED_CODE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?ms)^[ \t]*(?:```|~~~).*?(?:^[ \t]*(?:```|~~~)[^\n]*|\z)").unwrap()
});
static INLINE_CODE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"`[^`\n]*`").unwrap());
static OPTION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?:\*\*)?(?:[0-9]{1,2}[.)、]|[A-Ha-h][.)、]|[(（](?:[0-9]{1,2}|[A-Ha-h])[)）]|[-*•]\s+\[\s?\])\s*(?:\*\*)?\s*(.+)$").unwrap()
});
static CUE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)请(?:选择|选)|选择(?:一个|一项|其中|哪)|选哪|哪一个|哪种|(?:你|您)(?:希望|想要)|哪个(?:方案|选项|方向)|which (?:one|option)|\bchoose\b|pick (?:one|an option)|select (?:one|an option)|how would you like|would you like me to").unwrap()
});
static MULTI: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)多选|选(?:择)?多个|一个或多个|select all that apply|one or more|choose any|pick any",
    )
    .unwrap()
});
static DESCRIPTION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[:：]|\s[-—–]\s").unwrap());

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChoiceOption {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChoiceRequest {
    pub id: String,
    pub header: String,
    pub question: String,
    pub options: Vec<ChoiceOption>,
    #[serde(default)]
    pub allow_other: bool,
    #[serde(default)]
    pub multi_select: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChoiceAnswer {
    #[serde(default)]
    pub selected: Vec<String>,
    #[serde(default)]
    pub other: Option<String>,
}

impl ChoiceRequest {
    pub fn validate(&self) -> CoreResult<()> {
        require_text(&self.id, "Choice ID", 200)?;
        require_text(&self.header, "Choice header", 200)?;
        require_text(&self.question, "Question", 2000)?;
        if !(2..=12).contains(&self.options.len()) {
            return Err(CoreError::invalid_argument(
                "A choice requires 2 to 12 options",
            ));
        }
        let mut labels = HashSet::new();
        for option in &self.options {
            require_text(&option.label, "Option", 200)?;
            if !labels.insert(option.label.trim()) {
                return Err(CoreError::invalid_argument("Choice options must be unique"));
            }
            if let Some(description) = &option.description {
                require_text(description, "Option description", 500)?;
            }
        }
        Ok(())
    }

    pub fn validate_answer(&self, answer: &ChoiceAnswer) -> CoreResult<()> {
        let mut selected = HashSet::new();
        for label in &answer.selected {
            if !selected.insert(label) || !self.options.iter().any(|option| &option.label == label)
            {
                return Err(CoreError::invalid_argument(
                    "Unknown or repeated choice option",
                ));
            }
        }
        if let Some(other) = &answer.other {
            if !self.allow_other {
                return Err(CoreError::invalid_argument(
                    "A custom answer is unavailable",
                ));
            }
            require_text(other, "Custom answer", 2000)?;
        }
        let count = selected.len() + usize::from(answer.other.is_some());
        if count == 0 || !self.multi_select && count != 1 {
            return Err(CoreError::invalid_argument(
                "Select a valid number of answers",
            ));
        }
        Ok(())
    }
}

pub fn authored_text(text: &str) -> String {
    let text = FENCED_CODE.replace_all(text, "\n");
    INLINE_CODE
        .replace_all(&text, " ")
        .lines()
        .filter(|line| !line.trim_start().starts_with('>'))
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn explicit_choice_request(text: &str, id: &str, language: Language) -> Option<ChoiceRequest> {
    let authored = authored_text(text);
    let lines: Vec<_> = authored.lines().collect();
    let mut current = Vec::new();
    let mut last = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        if let Some(matched) = OPTION.captures(line) {
            let body = matched[1].replace("**", "");
            let mut parts = DESCRIPTION.splitn(&body, 2);
            let label = truncate(parts.next().unwrap_or_default(), 200);
            let description = parts
                .next()
                .map(|text| truncate(text, 500))
                .filter(|text| !text.is_empty());
            current.push((index, ChoiceOption { label, description }));
        } else if !(line.starts_with("  ") && !line.trim().is_empty()) {
            if current.len() >= 2 {
                last = std::mem::take(&mut current);
            }
            current.clear();
        }
    }
    if current.len() >= 2 {
        last = current;
    }
    let start = last.first()?.0;
    let end = last.last()?.0;
    let before = lines[start.saturating_sub(4)..start].join("\n");
    let after = lines[end + 1..].join("\n");
    let context = format!("{before}\n{after}");
    if !(CUE.is_match(&context)
        || MULTI.is_match(&context)
        || before.trim_end().ends_with(['?', '？', ':', '：']) && context.contains(['?', '？']))
        || after.lines().filter(|line| !line.trim().is_empty()).count() > 3
    {
        return None;
    }
    let question = before
        .lines()
        .rev()
        .find(|line| !line.trim().is_empty())
        .or_else(|| after.lines().find(|line| !line.trim().is_empty()))
        .unwrap_or(language.text("Select an option.", "请选择一项。"));
    let request = ChoiceRequest {
        id: id.to_owned(),
        header: language
            .text("Your selection is required", "需要你选择")
            .to_owned(),
        question: truncate(question, 2000),
        options: last.into_iter().map(|(_, option)| option).collect(),
        allow_other: true,
        multi_select: MULTI.is_match(&context),
    };
    request.validate().ok()?;
    Some(request)
}

fn truncate(text: &str, max: usize) -> String {
    let mut remaining = max;
    text.trim()
        .chars()
        .take_while(|ch| {
            if ch.len_utf16() > remaining {
                return false;
            }
            remaining -= ch.len_utf16();
            true
        })
        .collect()
}
