//! Policy shared by the agent harness and the standalone PTY daemon.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct HibernationPolicy {
    pub enabled: bool,
    #[serde(deserialize_with = "deserialize_idle_minutes")]
    pub idle_minutes: u32,
}

impl Default for HibernationPolicy {
    fn default() -> Self {
        Self {
            enabled: false,
            idle_minutes: 30,
        }
    }
}

fn deserialize_idle_minutes<'de, D: serde::Deserializer<'de>>(de: D) -> Result<u32, D::Error> {
    Ok(u32::deserialize(de)?.clamp(1, 1440))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentState {
    Unknown,
    Working,
    WaitingForApproval,
    WaitingForInput,
    Done,
}

#[derive(Debug, Clone, Copy)]
pub struct HibernationEligibility<'a> {
    pub agent_state: AgentState,
    pub is_visible: bool,
    pub agent_id: &'a str,
    pub resume_session_id: Option<&'a str>,
    pub mobile_attached: bool,
    pub active_subagents: usize,
    pub has_pending_dispatch: bool,
    /// All timestamps are Unix milliseconds. Missing activity is ineligible.
    pub last_done_at: Option<i64>,
    pub last_keystroke_at: Option<i64>,
    pub last_output_at: Option<i64>,
    pub now: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum KeepAliveReason {
    Disabled,
    AgentNotDone,
    Visible,
    IdleThresholdNotReached,
    UnsupportedAgent,
    MissingResumeSession,
    MobileAttached,
    ActiveSubagents,
    PendingDispatch,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "decision", rename_all = "camelCase")]
pub enum HibernationDecision {
    Hibernate,
    KeepAlive { reason: KeepAliveReason },
}

pub(super) fn resume_selector(agent_id: &str) -> Option<&'static str> {
    Some(match agent_id {
        "codex" => "resume",
        "claude" | "gemini" | "grok" | "devin" | "qwen-code" => "--resume",
        "antigravity" => "--conversation",
        "opencode" | "pi" | "kimi" => "--session",
        _ => return None,
    })
}

pub(super) fn valid_resume_id(id: &str) -> bool {
    !id.is_empty()
        && !id.starts_with('-')
        && !id.chars().any(|ch| ch.is_whitespace() || ch.is_control())
}

pub fn evaluate_hibernation_eligibility(
    policy: &HibernationPolicy,
    session: &HibernationEligibility<'_>,
) -> HibernationDecision {
    use KeepAliveReason::*;
    let idle_ms = i64::from(policy.idle_minutes.clamp(1, 1440)) * 60_000;
    let last_active = [
        session.last_done_at,
        session.last_keystroke_at,
        session.last_output_at,
    ]
    .into_iter()
    .flatten()
    .max();
    let reason = if !policy.enabled {
        Disabled
    } else if session.agent_state != AgentState::Done {
        AgentNotDone
    } else if session.is_visible {
        Visible
    } else if session.last_done_at.is_none_or(|at| at < 0)
        || last_active.is_none_or(|at| session.now.saturating_sub(at) < idle_ms)
    {
        IdleThresholdNotReached
    } else if resume_selector(session.agent_id).is_none() {
        UnsupportedAgent
    } else if !session.resume_session_id.is_some_and(valid_resume_id) {
        MissingResumeSession
    } else if session.mobile_attached {
        MobileAttached
    } else if session.active_subagents != 0 {
        ActiveSubagents
    } else if session.has_pending_dispatch {
        PendingDispatch
    } else {
        return HibernationDecision::Hibernate;
    };
    HibernationDecision::KeepAlive { reason }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ready() -> HibernationEligibility<'static> {
        HibernationEligibility {
            agent_state: AgentState::Done,
            is_visible: false,
            agent_id: "codex",
            resume_session_id: Some("provider-id"),
            mobile_attached: false,
            active_subagents: 0,
            has_pending_dispatch: false,
            last_done_at: Some(200),
            last_keystroke_at: Some(100),
            last_output_at: Some(150),
            now: 1_800_200,
        }
    }

    #[test]
    fn policy_defaults_and_guard_reasons() {
        use KeepAliveReason::*;
        let ready = ready();
        let disabled = HibernationPolicy::default();
        assert_eq!(disabled.idle_minutes, 30);
        assert_eq!(
            evaluate_hibernation_eligibility(&disabled, &ready),
            HibernationDecision::KeepAlive { reason: Disabled }
        );
        let enabled = HibernationPolicy {
            enabled: true,
            ..disabled
        };
        assert_eq!(
            evaluate_hibernation_eligibility(&enabled, &ready),
            HibernationDecision::Hibernate
        );
        for (session, reason) in [
            (
                HibernationEligibility {
                    agent_state: AgentState::Working,
                    ..ready
                },
                AgentNotDone,
            ),
            (
                HibernationEligibility {
                    agent_state: AgentState::WaitingForApproval,
                    ..ready
                },
                AgentNotDone,
            ),
            (
                HibernationEligibility {
                    agent_state: AgentState::WaitingForInput,
                    ..ready
                },
                AgentNotDone,
            ),
            (
                HibernationEligibility {
                    is_visible: true,
                    ..ready
                },
                Visible,
            ),
            (
                HibernationEligibility {
                    last_done_at: Some(201),
                    ..ready
                },
                IdleThresholdNotReached,
            ),
            (
                HibernationEligibility {
                    last_keystroke_at: Some(201),
                    ..ready
                },
                IdleThresholdNotReached,
            ),
            (
                HibernationEligibility {
                    last_output_at: Some(201),
                    ..ready
                },
                IdleThresholdNotReached,
            ),
            (
                HibernationEligibility {
                    agent_id: "custom",
                    ..ready
                },
                UnsupportedAgent,
            ),
            (
                HibernationEligibility {
                    resume_session_id: None,
                    ..ready
                },
                MissingResumeSession,
            ),
            (
                HibernationEligibility {
                    resume_session_id: Some("--latest"),
                    ..ready
                },
                MissingResumeSession,
            ),
            (
                HibernationEligibility {
                    mobile_attached: true,
                    ..ready
                },
                MobileAttached,
            ),
            (
                HibernationEligibility {
                    active_subagents: 1,
                    ..ready
                },
                ActiveSubagents,
            ),
            (
                HibernationEligibility {
                    has_pending_dispatch: true,
                    ..ready
                },
                PendingDispatch,
            ),
        ] {
            assert_eq!(
                evaluate_hibernation_eligibility(&enabled, &session),
                HibernationDecision::KeepAlive { reason }
            );
        }
    }

    #[test]
    fn clamps_config_and_programmatic_idle_thresholds() {
        for (configured, effective) in [(0, 1), (u32::MAX, 1440)] {
            let policy: HibernationPolicy = serde_json::from_value(serde_json::json!({
                "enabled": true, "idleMinutes": configured
            }))
            .unwrap();
            assert_eq!(policy.idle_minutes, effective);
            let policy = HibernationPolicy {
                idle_minutes: configured,
                ..policy
            };
            let session = HibernationEligibility {
                now: 200 + i64::from(effective) * 60_000,
                ..ready()
            };
            assert_eq!(
                evaluate_hibernation_eligibility(&policy, &session),
                HibernationDecision::Hibernate
            );
            let session = HibernationEligibility {
                now: session.now - 1,
                ..session
            };
            assert_eq!(
                evaluate_hibernation_eligibility(&policy, &session),
                HibernationDecision::KeepAlive {
                    reason: KeepAliveReason::IdleThresholdNotReached
                }
            );
        }
    }
}
