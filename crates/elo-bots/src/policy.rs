use serde::{Deserialize, Serialize};

use crate::{
    auto_mode::{AutoDecision, AutoMode},
    prompt_language::Language,
    read_only::read_only_tool_verdict,
    risk::{Risk, classify_argv, classify_risk},
};

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalLevel {
    #[default]
    Readonly,
    Ask,
    Auto,
    Full,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LeadLevel {
    Readonly,
    #[default]
    Auto,
    Full,
}

pub fn lead_may_approve(level: LeadLevel, risk: Risk) -> bool {
    risk != Risk::HardFloor
        && (level == LeadLevel::Full || level == LeadLevel::Auto && risk == Risk::Low)
}

pub fn lead_may_dispatch(level: LeadLevel) -> bool {
    matches!(level, LeadLevel::Auto | LeadLevel::Full)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Permission {
    Allow,
    Deny,
    AskUser,
    Classify,
}

pub fn evaluate_permission(
    level: ApprovalLevel,
    auto: &AutoMode,
    tool: &str,
    input: &serde_json::Value,
    cwd: &std::path::Path,
    shell_command: Option<&str>,
) -> Permission {
    let is_shell = matches!(tool, "Bash" | "exec_command");
    let reported_shell = match tool {
        "Bash" => input.get("command").and_then(serde_json::Value::as_str),
        "exec_command" => input.get("cmd").and_then(serde_json::Value::as_str),
        _ => None,
    };
    let command = is_shell
        .then_some(shell_command)
        .flatten()
        .or(reported_shell);
    if matches!(level, ApprovalLevel::Readonly | ApprovalLevel::Unknown) {
        let allowed = if let Some(command) = command {
            crate::read_only::command_is_read_only(command)
                && input
                    .get("run_in_background")
                    .and_then(serde_json::Value::as_bool)
                    != Some(true)
        } else {
            read_only_tool_verdict(tool, input, Language::English).allowed
        };
        return if allowed {
            Permission::Allow
        } else {
            Permission::Deny
        };
    }
    if is_shell {
        let cwd_text = cwd.to_string_lossy();
        let risk = if let Some(command) = command {
            classify_risk(command, &cwd_text)
        } else if tool == "exec_command" {
            let argv = input
                .get("cmd")
                .and_then(serde_json::Value::as_array)
                .and_then(|args| {
                    args.iter()
                        .map(|arg| arg.as_str().map(str::to_owned))
                        .collect::<Option<Vec<_>>>()
                });
            let Some(argv) = argv else {
                return Permission::AskUser;
            };
            classify_argv(&argv, &cwd_text)
        } else {
            Risk::HardFloor
        };
        if risk == Risk::HardFloor {
            return Permission::AskUser;
        }
        if command.is_none() && level == ApprovalLevel::Auto {
            return Permission::Classify;
        }
    }
    match level {
        ApprovalLevel::Auto => match auto.decide(tool, input, cwd, command) {
            AutoDecision::Allow => Permission::Allow,
            AutoDecision::AskUser => Permission::AskUser,
            AutoDecision::Classify => Permission::Classify,
        },
        ApprovalLevel::Full => Permission::Allow,
        _ => Permission::AskUser,
    }
}
