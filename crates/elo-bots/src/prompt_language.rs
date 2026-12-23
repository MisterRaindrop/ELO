use serde::{Deserialize, Serialize};

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Language {
    #[default]
    #[serde(rename = "en")]
    English,
    #[serde(rename = "zh-CN")]
    SimplifiedChinese,
}

impl Language {
    pub fn text<'a>(self, english: &'a str, chinese: &'a str) -> &'a str {
        match self {
            Self::English => english,
            Self::SimplifiedChinese => chinese,
        }
    }

    pub fn reply_instruction(self) -> &'static str {
        self.text("Respond in English.", "请使用简体中文回答。")
    }
}

pub fn system_prompt(language: Language, role: &str, read_only: bool) -> String {
    let identity = language.text("You are an ELO Bot.", "你是 ELO 的 Bot。");
    let responsibility = language.text("Responsibility", "职责");
    let mut prompt = format!(
        "{identity}\n{responsibility}: {role}\n{}",
        language.reply_instruction()
    );
    if read_only {
        prompt.push('\n');
        prompt.push_str(language.text(
            "Read-only mode. Inspect files and report evidence. Do not change files, repository state, or external services.",
            "只读模式。请检查文件并报告证据，不要修改文件、仓库状态或外部服务。",
        ));
    }
    prompt
}

pub fn task_prompt(language: Language, goal: &str, acceptance: &[String]) -> String {
    let mut prompt = format!("{}:\n{goal}", language.text("Goal", "目标"));
    if !acceptance.is_empty() {
        prompt.push_str(&format!(
            "\n\n{}:\n",
            language.text("Acceptance checks", "验收检查")
        ));
        for check in acceptance {
            prompt.push_str(&format!("- {check}\n"));
        }
    }
    prompt
}
