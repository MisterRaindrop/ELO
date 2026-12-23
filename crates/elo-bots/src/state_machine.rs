use elo_protocol::error::CoreResult;
use serde::{Deserialize, Serialize};

use crate::conflict;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionState {
    Queued,
    Understanding,
    WaitingUser,
    Running,
    WaitingApproval,
    Reconnecting,
    Verifying,
    #[serde(alias = "completed")]
    Done,
    Failed,
    Cancelled,
}

impl ExecutionState {
    pub fn terminal(self) -> bool {
        matches!(self, Self::Done | Self::Failed | Self::Cancelled)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WaitReason {
    Plan,
    Question,
    Choice,
    #[serde(rename = "paused", alias = "pause")]
    Pause,
    Acceptance,
    Verification,
    Assignment,
    Review,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionMode {
    Chat,
    #[default]
    Supervised,
}

pub fn can_transition(from: ExecutionState, to: ExecutionState) -> bool {
    use ExecutionState::*;
    match from {
        Queued => matches!(
            to,
            Understanding | Running | WaitingUser | Failed | Cancelled
        ),
        Understanding => matches!(
            to,
            WaitingUser | WaitingApproval | Reconnecting | Failed | Cancelled
        ),
        WaitingUser => matches!(
            to,
            Queued | Running | Understanding | WaitingUser | Verifying | Failed | Cancelled
        ),
        Running => matches!(
            to,
            WaitingApproval | WaitingUser | Reconnecting | Verifying | Done | Failed | Cancelled
        ),
        WaitingApproval => matches!(
            to,
            Running | Understanding | Reconnecting | Failed | Cancelled
        ),
        Reconnecting => matches!(
            to,
            Running | Understanding | WaitingApproval | Verifying | Failed | Cancelled
        ),
        Verifying => matches!(
            to,
            Done | Running | WaitingUser | Reconnecting | Failed | Cancelled
        ),
        Done | Failed | Cancelled => false,
    }
}

pub fn assert_transition(from: ExecutionState, to: ExecutionState) -> CoreResult<()> {
    if can_transition(from, to) {
        Ok(())
    } else {
        Err(conflict(format!(
            "Invalid execution transition: {from:?} → {to:?}"
        )))
    }
}

pub fn validate_transition(
    from: ExecutionState,
    to: ExecutionState,
    mode: ExecutionMode,
    waiting_for: Option<WaitReason>,
) -> CoreResult<()> {
    assert_transition(from, to)?;
    if (to == ExecutionState::WaitingUser) != waiting_for.is_some() {
        return Err(conflict("A user wait must have a wait reason"));
    }
    if from == ExecutionState::Running && to == ExecutionState::Done && mode != ExecutionMode::Chat
    {
        return Err(conflict(
            "Supervised work must finish verification before completion",
        ));
    }
    Ok(())
}
