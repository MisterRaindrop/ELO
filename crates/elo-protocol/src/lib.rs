//! Frozen shared protocol contracts, domain identifiers, project contract schemas,
//! and cross-crate dependency-inversion traits for the ELO Rust workspace.

pub mod contract;
pub mod domain;
pub mod error;
pub mod rpc;
pub mod snapshot;
pub mod traits;

pub const ELO_CORE_PROTOCOL_VERSION: u32 = 1;
pub const PROJECT_CONTRACT_FILENAME: &str = "elo.yaml";

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contract::{ContractMcp, ContractMcpServer, EloProjectContract, SandboxMode};
    use crate::domain::{DomainId, DomainRoutingConfig, EngineTarget};
    use crate::error::{CoreError, ErrorCode};
    use crate::snapshot::RevisionedSnapshot;
    use std::collections::BTreeMap;

    #[test]
    fn domain_routing_defaults_to_legacy_node() {
        let mut cfg = DomainRoutingConfig::default();
        assert_eq!(
            cfg.target_for(DomainId::Knowledge),
            EngineTarget::LegacyNode
        );
        cfg.domains.insert(DomainId::Knowledge, EngineTarget::Rust);
        assert_eq!(cfg.target_for(DomainId::Knowledge), EngineTarget::Rust);
    }

    #[test]
    fn project_contract_roundtrips_json() {
        let mut servers = BTreeMap::new();
        servers.insert(
            "local-mcp".to_string(),
            ContractMcpServer::Stdio {
                command: "elo".to_string(),
                args: Some(vec!["mcp".to_string()]),
                env: None,
            },
        );
        let contract = EloProjectContract {
            version: 1,
            name: "ELO".to_string(),
            description: Some("Agentic dev env".to_string()),
            workspace: None,
            agents: None,
            verify: None,
            sandbox: Some(contract::ContractSandbox {
                mode: Some(SandboxMode::WorkspaceWrite),
                network: None,
                additional_read_paths: None,
                additional_write_paths: None,
            }),
            mcp: Some(ContractMcp { servers }),
        };
        let json = serde_json::to_string(&contract).expect("serialize contract");
        let parsed: EloProjectContract = serde_json::from_str(&json).expect("deserialize contract");
        assert_eq!(parsed, contract);
    }

    #[test]
    fn core_error_and_snapshot_serialize_camel_case() {
        let err = CoreError::new(ErrorCode::Forbidden, "denied");
        let v = serde_json::to_value(&err).expect("serialize err");
        assert_eq!(v["code"], "FORBIDDEN");
        assert_eq!(v["retryable"], false);

        let snap = RevisionedSnapshot {
            revision: 42,
            generated_at_ms: 1_700_000_000_000,
            payload: "ok",
        };
        let sv = serde_json::to_value(&snap).expect("serialize snap");
        assert_eq!(sv["revision"], 42);
        assert_eq!(sv["generatedAtMs"], 1_700_000_000_000_i64);
    }
}
