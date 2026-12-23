//! Save an idle agent's harness metadata and build a provider-specific wake command.

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::hibernation_policy::{resume_selector, valid_resume_id};

pub use crate::hibernation_policy::{
    AgentState, HibernationDecision, HibernationEligibility, HibernationPolicy, KeepAliveReason,
    evaluate_hibernation_eligibility,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentHibernationSnapshot {
    pub session_id: String,
    pub workspace_id: String,
    pub agent_id: String,
    pub provider_session_id: String,
    pub cwd: String,
    pub launch_cmd: String,
    /// Reusable launch options from the harness, with the initial prompt and
    /// any previous session selector removed.
    pub launch_args: Vec<String>,
    pub account_id: Option<String>,
    pub state: Value,
    /// Unix milliseconds.
    pub hibernated_at: i64,
    /// Unix milliseconds.
    pub last_active_at: i64,
}

/// The presence of a snapshot marks a session as hibernated.
pub trait HibernationStore {
    fn save(&self, snapshot: &AgentHibernationSnapshot) -> CoreResult<()>;

    /// Prepare the wake plan before clearing the marker for the same snapshot.
    fn take<T>(
        &self,
        session_id: &str,
        prepare: impl FnOnce(AgentHibernationSnapshot) -> CoreResult<T>,
    ) -> CoreResult<Option<T>>;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WakeSession {
    pub snapshot: AgentHibernationSnapshot,
    /// Execute directly using the captured launch executable and cwd.
    pub resume_args: Vec<String>,
}

pub struct AgentHibernationManager<S> {
    store: S,
}

impl<S: HibernationStore> AgentHibernationManager<S> {
    pub fn new(store: S) -> Self {
        Self { store }
    }

    /// Call while holding the session lifecycle lock, before stopping its PTY.
    pub fn hibernate_session(
        &self,
        policy: &HibernationPolicy,
        eligibility: &HibernationEligibility<'_>,
        snapshot: &AgentHibernationSnapshot,
    ) -> CoreResult<HibernationDecision> {
        let decision = evaluate_hibernation_eligibility(policy, eligibility);
        if decision == HibernationDecision::Hibernate {
            if snapshot.agent_id != eligibility.agent_id
                || Some(snapshot.provider_session_id.as_str()) != eligibility.resume_session_id
            {
                return Err(CoreError::invalid_argument(
                    "Hibernation snapshot does not match the active agent",
                ));
            }
            validate_snapshot(snapshot)?;
            self.store.save(snapshot)?;
        }
        Ok(decision)
    }

    pub fn wake_session(&self, session_id: &str) -> CoreResult<Option<WakeSession>> {
        self.store.take(session_id, |snapshot| {
            let selector = validate_snapshot(&snapshot)?;
            let resume_session_id = snapshot.provider_session_id.clone();
            let mut resume_args = snapshot.launch_args.clone();
            if snapshot.agent_id == "codex" {
                resume_args.splice(..0, [selector.to_owned(), resume_session_id]);
            } else {
                resume_args.extend([selector.to_owned(), resume_session_id]);
            }
            Ok(WakeSession {
                snapshot,
                resume_args,
            })
        })
    }
}

fn validate_snapshot(snapshot: &AgentHibernationSnapshot) -> CoreResult<&'static str> {
    let selector = resume_selector(&snapshot.agent_id)
        .ok_or_else(|| CoreError::invalid_argument("Agent does not support hibernation"))?;
    if !valid_resume_id(&snapshot.provider_session_id)
        || [
            &snapshot.session_id,
            &snapshot.workspace_id,
            &snapshot.cwd,
            &snapshot.launch_cmd,
        ]
        .into_iter()
        .any(|value| value.trim().is_empty() || value.contains('\0'))
        || snapshot.launch_args.iter().any(|arg| arg.contains('\0'))
    {
        return Err(CoreError::invalid_argument("Invalid hibernation snapshot"));
    }
    Ok(selector)
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;

    #[derive(Default)]
    struct MemoryStore(RefCell<Option<AgentHibernationSnapshot>>);

    impl HibernationStore for MemoryStore {
        fn save(&self, snapshot: &AgentHibernationSnapshot) -> CoreResult<()> {
            self.0.replace(Some(snapshot.clone()));
            Ok(())
        }

        fn take<T>(
            &self,
            session_id: &str,
            prepare: impl FnOnce(AgentHibernationSnapshot) -> CoreResult<T>,
        ) -> CoreResult<Option<T>> {
            let mut stored = self.0.borrow_mut();
            let Some(snapshot) = stored
                .as_ref()
                .filter(|snapshot| snapshot.session_id == session_id)
            else {
                return Ok(None);
            };
            let wake = prepare(snapshot.clone())?;
            *stored = None;
            Ok(Some(wake))
        }
    }

    #[test]
    fn saves_and_wakes_each_supported_provider_with_exact_arguments() {
        let manager = AgentHibernationManager::new(MemoryStore::default());
        let enabled = HibernationPolicy {
            enabled: true,
            ..HibernationPolicy::default()
        };
        for (agent, executable, selector) in [
            ("claude", "/opt/bin/claude", "--resume"),
            ("codex", "codex", "resume"),
            ("gemini", "gemini", "--resume"),
            ("antigravity", "agy", "--conversation"),
            ("opencode", "opencode", "--session"),
            ("pi", "pi", "--session"),
            ("grok", "grok", "--resume"),
            ("devin", "devin", "--resume"),
            ("qwen-code", "qwen", "--resume"),
            ("kimi", "kimi", "--session"),
        ] {
            let snapshot = AgentHibernationSnapshot {
                session_id: "session".into(),
                workspace_id: "workspace".into(),
                agent_id: agent.into(),
                provider_session_id: "provider-id".into(),
                cwd: "/projects/worktree".into(),
                launch_cmd: executable.into(),
                launch_args: vec!["--model".into(), "model label".into()],
                account_id: Some("account-42".into()),
                state: serde_json::json!({"turns": [1, 2]}),
                hibernated_at: 1_800_001,
                last_active_at: 1,
            };
            let candidate = HibernationEligibility {
                agent_state: AgentState::Done,
                is_visible: false,
                agent_id: agent,
                resume_session_id: Some("provider-id"),
                mobile_attached: false,
                active_subagents: 0,
                has_pending_dispatch: false,
                last_done_at: Some(1),
                last_keystroke_at: None,
                last_output_at: None,
                now: 1_800_001,
            };
            assert_eq!(
                manager
                    .hibernate_session(&enabled, &candidate, &snapshot)
                    .unwrap(),
                HibernationDecision::Hibernate
            );
            let wake = manager.wake_session("session").unwrap().unwrap();
            assert_eq!(wake.snapshot, snapshot);
            let expected = if agent == "codex" {
                [selector, "provider-id", "--model", "model label"]
            } else {
                ["--model", "model label", selector, "provider-id"]
            };
            assert_eq!(wake.resume_args, expected);
            assert_eq!(manager.wake_session("session").unwrap(), None);
        }
    }
}

/// Adapt an `elo_core_db::HibernatedSessions` repository to the agent manager.
/// Use from a host that links both crates:
/// `AgentHibernationManager::new(elo_agents::sqlite_hibernation_store!(db.hibernated_sessions()))`.
#[macro_export]
macro_rules! sqlite_hibernation_store {
    ($repository:expr) => {{
        use ::elo_core_db::{HibernatedAgentSession, HibernatedSessions};
        use $crate::hibernation::{AgentHibernationSnapshot, HibernationStore};

        struct Store<'db>(HibernatedSessions<'db>);

        impl Store<'_> {
            fn row(snapshot: &AgentHibernationSnapshot) -> HibernatedAgentSession {
                HibernatedAgentSession {
                    session_id: snapshot.session_id.clone(),
                    workspace_id: snapshot.workspace_id.clone(),
                    agent_id: snapshot.agent_id.clone(),
                    provider_session_id: snapshot.provider_session_id.clone(),
                    cwd: snapshot.cwd.clone(),
                    launch_cmd: snapshot.launch_cmd.clone(),
                    launch_args_json: $crate::hibernation::snapshot_json::to_json(
                        &snapshot.launch_args,
                    ),
                    account_id: snapshot.account_id.clone(),
                    state_json: snapshot.state.to_string(),
                    hibernated_at: snapshot.hibernated_at,
                    last_active_at: snapshot.last_active_at,
                }
            }
        }

        impl HibernationStore for Store<'_> {
            fn save(&self, snapshot: &AgentHibernationSnapshot) -> $crate::CoreResult<()> {
                self.0
                    .put(&Self::row(snapshot))
                    .map_err($crate::hibernation::snapshot_json::db_error)
            }

            fn take<T>(
                &self,
                session_id: &str,
                prepare: impl FnOnce(AgentHibernationSnapshot) -> $crate::CoreResult<T>,
            ) -> $crate::CoreResult<Option<T>> {
                use $crate::hibernation::snapshot_json::{db_error, from_json};
                let Some(row) = self.0.get(session_id).map_err(db_error)? else {
                    return Ok(None);
                };
                let wake = prepare(AgentHibernationSnapshot {
                    session_id: row.session_id.clone(),
                    workspace_id: row.workspace_id.clone(),
                    agent_id: row.agent_id.clone(),
                    provider_session_id: row.provider_session_id.clone(),
                    cwd: row.cwd.clone(),
                    launch_cmd: row.launch_cmd.clone(),
                    launch_args: from_json(&row.launch_args_json)?,
                    account_id: row.account_id.clone(),
                    state: from_json(&row.state_json)?,
                    hibernated_at: row.hibernated_at,
                    last_active_at: row.last_active_at,
                })?;
                if !self.0.remove_if_unchanged(&row).map_err(db_error)? {
                    return Err($crate::hibernation::snapshot_json::wake_conflict());
                }
                Ok(Some(wake))
            }
        }

        Store($repository)
    }};
}

#[doc(hidden)]
pub mod snapshot_json {
    use super::*;

    pub fn to_json(args: &[String]) -> String {
        serde_json::to_string(args).expect("a list of strings can always be serialized")
    }

    pub fn from_json<T: serde::de::DeserializeOwned>(data: &str) -> CoreResult<T> {
        serde_json::from_str(data).map_err(db_error)
    }

    pub fn db_error(error: impl std::fmt::Display) -> CoreError {
        CoreError::new(
            ErrorCode::DatabaseError,
            format!("Invalid or unavailable hibernation snapshot: {error}"),
        )
    }

    pub fn wake_conflict() -> CoreError {
        CoreError::retryable(
            ErrorCode::Conflict,
            "Hibernation snapshot changed during wake",
        )
    }
}
