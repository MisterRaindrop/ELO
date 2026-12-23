use elo_protocol::error::{CoreError, CoreResult};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    prompt_language::Language,
    store::{ExecutionEvent, ExecutionRecord},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InspectionVerdict {
    Confirmed,
    Refuted,
    Unsure,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewVerdict {
    Approve,
    ChangesRequested,
    Unsure,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConclusionInspection {
    pub backend: String,
    pub verdict: InspectionVerdict,
    pub evidence: String,
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrossReview {
    pub backend: String,
    pub verdict: ReviewVerdict,
    pub findings: String,
    pub session_id: Option<String>,
}

pub struct ConclusionInspector;

impl ConclusionInspector {
    pub fn prompt(language: Language, goal: &str, claim: &str) -> String {
        let instructions = language.text(
            "Independently check the agent's conclusion against evidence. Inspect relevant files and use read-only tools. End with one JSON object containing verdict (confirmed, refuted, or unsure) and evidence.",
            "请依据证据独立核实 Agent 的结论。检查相关文件并使用只读工具。最后一行用 JSON 返回 verdict（confirmed、refuted 或 unsure）和 evidence。",
        );
        evidence_prompt(language, instructions, goal, claim)
    }

    pub fn parse(
        backend: &str,
        session_id: Option<String>,
        text: &str,
        language: Language,
    ) -> ConclusionInspection {
        let parsed = parse_verdict::<InspectionVerdict>(text, "evidence", language);
        let (verdict, evidence) =
            parsed.unwrap_or((InspectionVerdict::Unsure, unreadable(text, language)));
        ConclusionInspection {
            backend: backend.into(),
            verdict,
            evidence,
            session_id,
        }
    }
}

pub struct CrossReviewer;

impl CrossReviewer {
    pub fn prompt(
        language: Language,
        goal: &str,
        claim: &str,
        author: &str,
        spec: Option<&str>,
    ) -> String {
        let instructions = language.text(
            "Independently review the agent's changes. Inspect the diff, untracked files, scope, correctness and missing verification. End with one JSON object containing verdict (approve, changes_requested, or unsure) and findings with file locations.",
            "请独立审核 Agent 的改动。检查差异、未跟踪文件、范围、正确性和验证缺口。最后一行用 JSON 返回 verdict（approve、changes_requested 或 unsure）及带文件位置的 findings。",
        );
        let mut prompt = evidence_prompt(language, instructions, goal, claim);
        prompt.push_str(&format!(
            "\n{}: {author}",
            language.text("Author", "执行者")
        ));
        if let Some(spec) = spec {
            prompt.push_str(&format!(
                "\n{}:\n{spec}",
                language.text("Review specification", "审核规范")
            ));
        }
        prompt
    }

    pub fn parse(
        backend: &str,
        session_id: Option<String>,
        text: &str,
        language: Language,
    ) -> CrossReview {
        let parsed = parse_verdict::<ReviewVerdict>(text, "findings", language);
        let (verdict, findings) =
            parsed.unwrap_or((ReviewVerdict::Unsure, unreadable(text, language)));
        CrossReview {
            backend: backend.into(),
            verdict,
            findings,
            session_id,
        }
    }
}

fn evidence_prompt(language: Language, instructions: &str, goal: &str, claim: &str) -> String {
    format!(
        "{instructions}\n{}\n\n{}:\n{goal}\n\n{}:\n{claim}",
        language.reply_instruction(),
        language.text("Goal", "目标"),
        language.text("Agent conclusion", "Agent 的结论")
    )
}

fn parse_verdict<T: serde::de::DeserializeOwned>(
    text: &str,
    field: &str,
    language: Language,
) -> Option<(T, String)> {
    for line in text.lines().rev() {
        let Some((start, end)) = line.find('{').zip(line.rfind('}')) else {
            continue;
        };
        if start >= end {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(&line[start..=end]) else {
            continue;
        };
        let Some(verdict) = value
            .get("verdict")
            .and_then(|value| serde_json::from_value(value.clone()).ok())
        else {
            continue;
        };
        let explanation = value
            .get(field)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or(language.text("The reviewer provided no evidence.", "审核员未提供证据。"));
        return Some((verdict, explanation.chars().take(4000).collect()));
    }
    None
}

fn unreadable(text: &str, language: Language) -> String {
    let mut tail: Vec<_> = text.trim().chars().rev().take(500).collect();
    tail.reverse();
    let label = language.text(
        "The reviewer returned no readable verdict.",
        "审核员未返回可读的结论。",
    );
    format!("{label} {}", tail.into_iter().collect::<String>())
        .trim_end()
        .into()
}

#[derive(Debug, Default, Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReportFormat {
    #[default]
    Markdown,
    Json,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionReport {
    pub filename: String,
    pub mime_type: &'static str,
    pub content: String,
}

impl ExecutionReport {
    pub fn build(
        execution: &ExecutionRecord,
        events: &[ExecutionEvent],
        format: ReportFormat,
    ) -> CoreResult<Self> {
        let id = execution.draft.id.as_deref().unwrap_or("execution");
        let name: String = id
            .chars()
            .filter(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_'))
            .take(100)
            .collect();
        let name = if name.is_empty() { "execution" } else { &name };
        match format {
            ReportFormat::Json => Ok(Self {
                filename: format!("{name}.json"),
                mime_type: "application/json",
                content: serde_json::to_string_pretty(
                    &serde_json::json!({"execution": execution, "events": events}),
                )
                .map_err(|error| CoreError::internal(error.to_string()))?,
            }),
            ReportFormat::Markdown => {
                let language = execution.draft.language;
                let mut content = format!(
                    "# {}\n\n{}: {:?}\n\n## {}\n\n{}\n",
                    language.text("Execution report", "执行报告"),
                    language.text("State", "状态"),
                    execution.state,
                    language.text("Goal", "目标"),
                    execution.draft.goal
                );
                for (label, value) in [
                    (language.text("Plan", "计划"), execution.plan.as_deref()),
                    (
                        language.text("Conclusion", "结论"),
                        execution.last_reply.as_deref(),
                    ),
                    (
                        language.text("Failure", "失败原因"),
                        execution.failure.as_deref(),
                    ),
                ] {
                    if let Some(value) = value {
                        content.push_str(&format!("\n## {label}\n\n{value}\n"));
                    }
                }
                if let Some(result) = &execution.verification {
                    content.push_str(&format!(
                        "\n## {}\n\n    {}\n",
                        language.text("Verification", "验证"),
                        serde_json::to_string_pretty(result)
                            .map_err(|error| CoreError::internal(error.to_string()))?
                            .replace('\n', "\n    ")
                    ));
                }
                if !events.is_empty() {
                    content.push_str(&format!("\n## {}\n", language.text("Events", "事件")));
                    for event in events {
                        content.push_str(&format!("\n- {} {}", event.at, event.kind));
                    }
                    content.push('\n');
                }
                Ok(Self {
                    filename: format!("{name}.md"),
                    mime_type: "text/markdown; charset=utf-8",
                    content,
                })
            }
        }
    }
}
