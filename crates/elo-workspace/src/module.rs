//! CoreModule entry points. The core supplies the runner, local index and live
//! cleanup guard when it registers these domains.
//! Worktrees expose overview, list, reuse, plan-cleanup and remove. CLI updates
//! expose check and run. Search exposes query and index. Usage stats exposes report.

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use elo_protocol::domain::DomainId;
use elo_protocol::error::{CoreError, CoreResult};
use elo_protocol::rpc::{RpcRequest, RpcResponse};
use elo_protocol::traits::CoreModule;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use tokio::sync::Mutex;

use crate::cli_update::CliUpdater;
use crate::search::SearchService;
use crate::usage_stats::{UsageQuery, UsageStats, report_task_error};
use crate::worktrees::WorktreeRegistry;

pub struct WorktreesModule(pub WorktreeRegistry);
pub struct CliUpdateModule(pub CliUpdater);
pub struct SearchModule(pub SearchService);

pub struct UsageStatsModule {
    stats: Arc<Mutex<UsageStats>>,
}

impl UsageStatsModule {
    pub fn new(stats: UsageStats) -> Self {
        Self {
            stats: Arc::new(Mutex::new(stats)),
        }
    }
}

fn params<T: DeserializeOwned>(value: Value) -> CoreResult<T> {
    serde_json::from_value(value)
        .map_err(|_| CoreError::invalid_argument("Invalid workspace RPC parameters"))
}

fn encoded(value: impl Serialize) -> CoreResult<Value> {
    serde_json::to_value(value)
        .map_err(|_| CoreError::internal("Could not encode workspace RPC response"))
}

fn unknown() -> CoreError {
    CoreError::not_found("Unknown workspace RPC method")
}

fn response(id: String, domain: DomainId, result: CoreResult<Value>) -> RpcResponse {
    match result {
        Ok(result) => RpcResponse {
            id,
            ok: true,
            result: Some(result),
            error: None,
        },
        Err(error) => {
            tracing::debug!(?domain, code = ?error.code, "workspace RPC failed");
            RpcResponse {
                id,
                ok: false,
                result: None,
                error: Some(error),
            }
        }
    }
}

impl WorktreesModule {
    async fn dispatch(&self, method: &str, input: Value) -> CoreResult<Value> {
        match method {
            "worktrees.overview" | "worktrees:overview" => {
                encoded(self.0.overview(params(input)?).await?)
            }
            "worktrees.list" => {
                #[derive(serde::Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct ListRequest {
                    host_id: String,
                    repository: String,
                }
                let input: ListRequest = params(input)?;
                encoded(self.0.list(&input.host_id, &input.repository).await?)
            }
            "worktrees.reuse" => encoded(self.0.reuse(params(input)?).await?),
            "worktrees.plan-cleanup" => encoded(self.0.plan_cleanup(&params(input)?).await?),
            "worktrees.remove" => encoded(self.0.remove(params(input)?).await?),
            _ => Err(unknown()),
        }
    }
}

impl CliUpdateModule {
    async fn dispatch(&self, method: &str, input: Value) -> CoreResult<Value> {
        match method {
            "cli-update.check" => encoded(self.0.check(params(input)?).await?),
            "cli-update.run" => encoded(self.0.update(params(input)?).await?),
            _ => Err(unknown()),
        }
    }
}

impl SearchModule {
    async fn dispatch(&self, method: &str, input: Value) -> CoreResult<Value> {
        match method {
            "search.query" => encoded(self.0.search(params(input)?).await?),
            "search.index" => encoded(self.0.refresh_local(Duration::from_secs(20)).await?),
            _ => Err(unknown()),
        }
    }
}

impl UsageStatsModule {
    async fn dispatch(&self, method: &str, input: Value) -> CoreResult<Value> {
        match method {
            "usage-stats.report" => {
                let query: UsageQuery = if input.is_null() {
                    UsageQuery::default()
                } else {
                    params(input)?
                };
                let mut stats = self.stats.clone().lock_owned().await;
                let report = tokio::task::spawn_blocking(move || stats.report_cached(&query))
                    .await
                    .map_err(|_| report_task_error())??;
                encoded(report)
            }
            _ => Err(unknown()),
        }
    }
}

macro_rules! core_module {
    ($module:ty, $domain:ident) => {
        #[async_trait]
        impl CoreModule for $module {
            fn domain_id(&self) -> DomainId {
                DomainId::$domain
            }

            async fn handle_rpc(&self, request: RpcRequest) -> RpcResponse {
                let result = self.dispatch(&request.method, request.params).await;
                response(request.id, self.domain_id(), result)
            }
        }
    };
}

core_module!(WorktreesModule, Worktrees);
core_module!(CliUpdateModule, CliUpdate);
core_module!(SearchModule, Search);
core_module!(UsageStatsModule, UsageStats);
