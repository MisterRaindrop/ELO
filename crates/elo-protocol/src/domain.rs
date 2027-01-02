use std::collections::BTreeMap;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Domain identifiers used for dual-track Settings routing between legacy Electron Main
/// and the native Rust `elo-core` engine.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema, TS,
)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum DomainId {
    Knowledge,
    Worktrees,
    CliUpdate,
    Search,
    UsageStats,
    AgentHub,
    TerminalDelivery,
    CoreDb,
    Bots,
    ConnectorsMcp,
    Autopilot,
    Agents,
    Mobile,
    VoiceControl,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum EngineTarget {
    Rust,
    LegacyNode,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DomainRoutingConfig {
    #[serde(default)]
    pub domains: BTreeMap<DomainId, EngineTarget>,
}

impl DomainRoutingConfig {
    pub fn target_for(&self, domain: DomainId) -> EngineTarget {
        self.domains
            .get(&domain)
            .copied()
            .unwrap_or(EngineTarget::LegacyNode)
    }
}
