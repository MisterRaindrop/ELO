//! Evaluate idle PTYs with the same policy as ELO agent sessions.

#[path = "../../../elo-agents/src/hibernation_policy.rs"]
mod policy;

pub use policy::{
    AgentState, HibernationDecision, HibernationEligibility, HibernationPolicy, KeepAliveReason,
    evaluate_hibernation_eligibility,
};
