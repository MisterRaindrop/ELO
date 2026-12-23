use std::sync::{Arc, Mutex};

use elo_core_db::{CoreDatabase, CoreDbError, LATEST_SCHEMA_VERSION, schema};
use elo_protocol::domain::DomainId;
use elo_protocol::error::{CoreError, CoreResult};
use elo_protocol::rpc::{RpcRequest, RpcResponse};
use elo_protocol::traits::CoreModule;
use serde_json::{Value, json};

use crate::BoxFuture;

pub(crate) const RPC_METHODS: &[&str] = &[
    "core-db.health",
    "core-db.schema-version",
    "core-db.integrity-check",
    "core-db.tables",
];

pub(crate) struct CoreDbModule(pub Arc<Mutex<CoreDatabase>>);

impl CoreDbModule {
    fn query(&self, method: &str) -> CoreResult<Value> {
        let db = self
            .0
            .lock()
            .map_err(|_| CoreError::internal("Core database lock poisoned"))?;
        let conn = db.connection();
        let result = match method {
            "core-db.health" => schema::user_version(conn).map(
                |version| json!({"ok": version == LATEST_SCHEMA_VERSION, "schemaVersion": version}),
            ),
            "core-db.schema-version" => schema::user_version(conn).map(|version| json!(version)),
            "core-db.integrity-check" => schema::integrity_check(conn)
                .map(|messages| json!({"ok": messages == ["ok"], "messages": messages})),
            "core-db.tables" => schema::tables(conn).map(|tables| json!(tables)),
            _ => return Err(CoreError::not_found("Unknown Core database method")),
        };
        Ok(result.map_err(CoreDbError::from)?)
    }
}

// Match the boxed future ABI of CoreModule without changing the locked dependencies.
impl CoreModule for CoreDbModule {
    fn domain_id(&self) -> DomainId {
        DomainId::CoreDb
    }

    fn handle_rpc<'life0, 'async_trait>(
        &'life0 self,
        request: RpcRequest,
    ) -> BoxFuture<'async_trait, RpcResponse>
    where
        'life0: 'async_trait,
        Self: 'async_trait,
    {
        let module = Self(self.0.clone());
        Box::pin(async move {
            let result = tokio::task::spawn_blocking(move || module.query(&request.method))
                .await
                .map_err(|_| CoreError::internal("Core database task failed"))
                .and_then(|result| result);
            match result {
                Ok(result) => RpcResponse {
                    id: request.id,
                    ok: true,
                    result: Some(result),
                    error: None,
                },
                Err(error) => RpcResponse {
                    id: request.id,
                    ok: false,
                    result: None,
                    error: Some(error),
                },
            }
        })
    }
}
