use std::{path::PathBuf, sync::Arc, time::Duration};

use async_trait::async_trait;
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use serde_json::{Value, json};
use time::Date;

use crate::{Error, Result, module::run_blocking};

use super::{KnowledgeModel, ModelPurpose, ModelRequest};

const SCHEMA:&str="CREATE TABLE IF NOT EXISTS cli_attempts (
    plugin_key TEXT NOT NULL, purpose TEXT NOT NULL, account_key TEXT NOT NULL, local_date TEXT NOT NULL, used INTEGER NOT NULL,
    PRIMARY KEY (plugin_key, purpose, account_key, local_date)
) STRICT";

#[derive(Debug, Clone, Copy)]
pub struct CliBudgetLimits {
    pub summary: u32,
    pub experience: u32,
    pub skill: u32,
    pub report: u32,
}
impl Default for CliBudgetLimits {
    fn default() -> Self {
        Self {
            summary: ModelPurpose::Summary.default_cli_budget(),
            experience: ModelPurpose::Experience.default_cli_budget(),
            skill: ModelPurpose::Skill.default_cli_budget(),
            report: ModelPurpose::Report.default_cli_budget(),
        }
    }
}

#[derive(Debug, Serialize)]
pub struct ModelBudgetSnapshot {
    pub used: u32,
    pub limit: u32,
    pub remaining: u32,
}

/// Wrap a CLI fallback with the same atomic per-account, per-purpose daily budget
/// as the Electron host. An API backend or a host that meters its own CLI needs no wrapper.
#[derive(Clone)]
pub struct BudgetedCliModel {
    model: Arc<dyn KnowledgeModel>,
    database: PathBuf,
    account_key: String,
    limits: CliBudgetLimits,
    local_date: Arc<dyn Fn() -> Date + Send + Sync>,
}

impl BudgetedCliModel {
    pub fn new(
        model: Arc<dyn KnowledgeModel>,
        database: impl Into<PathBuf>,
        account_key: impl Into<String>,
        limits: CliBudgetLimits,
        local_date: impl Fn() -> Date + Send + Sync + 'static,
    ) -> Self {
        Self {
            model,
            database: database.into(),
            account_key: account_key.into(),
            limits,
            local_date: Arc::new(local_date),
        }
    }

    pub fn snapshot(&self, purpose: ModelPurpose) -> Result<ModelBudgetSnapshot> {
        let expected = self.limit(purpose);
        if !self.database.exists() {
            return Ok(ModelBudgetSnapshot {
                used: 0,
                limit: expected,
                remaining: expected,
            });
        }
        let db = Connection::open_with_flags(
            &self.database,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )?;
        db.busy_timeout(Duration::from_millis(250))?;
        let present: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='cli_attempts' AND type='table')",
            [],
            |row| row.get(0),
        )?;
        let used = if present {
            db.query_row("SELECT used FROM cli_attempts WHERE plugin_key='knowledge' AND purpose=?1 AND account_key=?2 AND local_date=?3",
                params![purpose.as_str(),self.account_key,self.day()],|row|row.get::<_,u32>(0)).optional()?.unwrap_or(0)
        } else {
            0
        };
        Ok(ModelBudgetSnapshot {
            used,
            limit: expected,
            remaining: expected.saturating_sub(used),
        })
    }

    fn limit(&self, purpose: ModelPurpose) -> u32 {
        match purpose {
            ModelPurpose::Summary => self.limits.summary,
            ModelPurpose::Experience => self.limits.experience,
            ModelPurpose::Skill => self.limits.skill,
            ModelPurpose::Report => self.limits.report,
        }
    }

    fn day(&self) -> String {
        let date = (self.local_date)();
        format!("{}-{}-{}", date.year(), u8::from(date.month()), date.day())
    }

    fn reserve(&self, purpose: ModelPurpose) -> Result<()> {
        let limit = self.limit(purpose);
        if limit == 0 {
            return Err(Error::BudgetExhausted);
        }
        if let Some(parent) = self
            .database
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
        {
            std::fs::create_dir_all(parent)?;
        }
        let db = Connection::open(&self.database)?;
        db.busy_timeout(Duration::from_millis(250))?;
        db.execute_batch(SCHEMA)?;
        if db.execute("INSERT INTO cli_attempts(plugin_key,purpose,account_key,local_date,used) VALUES('knowledge',?1,?2,?3,1)
            ON CONFLICT(plugin_key,purpose,account_key,local_date) DO UPDATE SET used=used+1 WHERE used<?4",
            params![purpose.as_str(),self.account_key,self.day(),limit])?==0 {
            return Err(Error::BudgetExhausted);
        }
        Ok(())
    }
}

#[async_trait]
impl KnowledgeModel for BudgetedCliModel {
    async fn complete(&self, request: ModelRequest) -> Result<String> {
        let budget = self.clone();
        run_blocking(move || budget.reserve(request.purpose)).await?;
        self.model.complete(request).await
    }

    async fn status(&self) -> Result<Value> {
        let mut status = self.model.status().await?;
        let budget = self.clone();
        let budgets = run_blocking(move || {
            let mut budgets = json!({});
            for purpose in [
                ModelPurpose::Summary,
                ModelPurpose::Experience,
                ModelPurpose::Skill,
                ModelPurpose::Report,
            ] {
                budgets[purpose.as_str()] = json!(budget.snapshot(purpose)?);
            }
            Ok(budgets)
        })
        .await?;
        if status.is_object() {
            let mut fallback = status
                .get("cliFallback")
                .filter(|fallback| fallback.is_object())
                .cloned()
                .unwrap_or(json!({}));
            fallback["budgets"] = budgets;
            status["cliFallback"] = fallback;
        }
        Ok(status)
    }
}
