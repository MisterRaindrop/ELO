//! Repo-rule schema and record persistence. The legacy connector bootstrap owns this
//! initialization independently of the numbered Core migrations.

use rusqlite::{
    Connection, OptionalExtension, Result, Row, Transaction, TransactionBehavior, params,
    params_from_iter,
};

const SCHEMA: &str = include_str!("repo_rules.sql");
macro_rules! select_rules {
    ($clause:literal) => {
        concat!(
            "SELECT id, bot_id, conversation_id, source, host, repo, triggers_json, target_branch,
                    auto_reply, enabled, last_checked_at, last_error, created_at, updated_at
             FROM repo_watch_rules ",
            $clause
        )
    };
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RepoRule {
    pub id: String,
    pub bot_id: String,
    pub conversation_id: String,
    pub source: String,
    pub host: String,
    pub repo: String,
    pub triggers_json: String,
    pub target_branch: Option<String>,
    pub auto_reply: bool,
    pub enabled: bool,
    pub last_checked_at: Option<String>,
    pub last_error: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

pub struct RepoRuleStore<'db> {
    db: &'db Connection,
}

impl<'db> RepoRuleStore<'db> {
    /// Creates the legacy tables and upgrades old head-scoped event keys atomically.
    pub fn open(db: &'db Connection) -> Result<Self> {
        let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
        tx.execute_batch(SCHEMA)?;
        migrate_pending_events(&tx)?;
        tx.commit()?;
        Ok(Self { db })
    }

    pub fn get(&self, id: &str) -> Result<Option<RepoRule>> {
        self.db
            .prepare_cached(select_rules!("WHERE id = ?"))?
            .query_row([id], read_rule)
            .optional()
    }

    pub fn list(&self, bot_id: Option<&str>) -> Result<Vec<RepoRule>> {
        let sql = if bot_id.is_some() {
            select_rules!("WHERE bot_id = ? ORDER BY created_at, rowid")
        } else {
            select_rules!("ORDER BY created_at, rowid")
        };
        self.db
            .prepare_cached(sql)?
            .query_map(params_from_iter(bot_id), read_rule)?
            .collect()
    }

    pub fn insert(&self, rule: &RepoRule) -> Result<()> {
        self.db.execute(
            "INSERT INTO repo_watch_rules (id, bot_id, conversation_id, source, host, repo, triggers_json,
                 target_branch, auto_reply, enabled, last_checked_at, last_error, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![rule.id, rule.bot_id, rule.conversation_id, rule.source, rule.host, rule.repo,
                    rule.triggers_json, rule.target_branch, rule.auto_reply, rule.enabled,
                    rule.last_checked_at, rule.last_error, rule.created_at, rule.updated_at],
        )?;
        Ok(())
    }

    /// Updates a validated rule for its current owner and discards incompatible pending events.
    /// Returns false when there is no rule with this ID and owner.
    pub fn update(&self, rule: &RepoRule) -> Result<bool> {
        let tx = Transaction::new_unchecked(self.db, TransactionBehavior::Immediate)?;
        let Some(previous) = self
            .get(&rule.id)?
            .filter(|previous| previous.bot_id == rule.bot_id)
        else {
            return Ok(false);
        };
        let changed_repo = previous.source != rule.source
            || previous.host != rule.host
            || previous.repo != rule.repo;
        if changed_repo
            || previous.target_branch != rule.target_branch
            || previous.conversation_id != rule.conversation_id
            || !rule.enabled
        {
            tx.execute(
                "DELETE FROM repo_rule_pending_events WHERE rule_id = ?",
                [&rule.id],
            )?;
        } else if previous.triggers_json != rule.triggers_json {
            tx.execute(
                "DELETE FROM repo_rule_pending_events WHERE rule_id = ?1
                   AND EXISTS(SELECT value FROM json_each(?2) EXCEPT SELECT value FROM json_each(?3))
                   AND json_extract(payload_json, '$.trigger') NOT IN (SELECT value FROM json_each(?3))",
                params![rule.id, previous.triggers_json, rule.triggers_json],
            )?;
        }
        if changed_repo {
            tx.execute(
                "DELETE FROM repo_rule_seen_events WHERE rule_id = ?",
                [&rule.id],
            )?;
            self.record_check(&rule.id, None, None)?;
        }
        tx.execute(
            "UPDATE repo_watch_rules SET conversation_id = ?, source = ?, host = ?, repo = ?,
                 triggers_json = ?, target_branch = ?, auto_reply = ?, enabled = ?, updated_at = ?
             WHERE id = ?",
            params![
                rule.conversation_id,
                rule.source,
                rule.host,
                rule.repo,
                rule.triggers_json,
                rule.target_branch,
                rule.auto_reply,
                rule.enabled,
                rule.updated_at,
                rule.id
            ],
        )?;
        tx.commit()?;
        Ok(true)
    }

    pub fn record_check(&self, id: &str, at: Option<&str>, error: Option<&str>) -> Result<bool> {
        Ok(self.db.execute(
            "UPDATE repo_watch_rules SET last_checked_at = ?, last_error = ? WHERE id = ?",
            params![at, error, id],
        )? != 0)
    }

    pub fn delete(&self, id: &str) -> Result<bool> {
        Ok(self
            .db
            .execute("DELETE FROM repo_watch_rules WHERE id = ?", [id])?
            != 0)
    }
}

fn migrate_pending_events(db: &Connection) -> Result<()> {
    // Keep the first pending handoff when several old head-scoped keys collapse to one key.
    let mut select = db.prepare(
        "SELECT p.id, substr(p.dedupe_key, 1, instr(p.dedupe_key, ':')) || s.pr_number AS stable
         FROM repo_rule_pending_events p JOIN repo_rule_seen_events s ON s.rule_id = p.rule_id AND s.dedupe_key = p.dedupe_key
         WHERE p.dedupe_key IN ('opened:' || s.pr_number || ':' || s.head_sha, 'review_requested:' || s.pr_number || ':' || s.head_sha)
         ORDER BY p.seq",
    )?;
    let legacy = select
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<Result<Vec<_>>>()?;
    let mut move_event = db.prepare(
        "UPDATE OR IGNORE repo_rule_pending_events
         SET dedupe_key = ?1, payload_json = json_set(payload_json, '$.dedupeKey', ?1) WHERE id = ?2",
    )?;
    let mut delete = db.prepare("DELETE FROM repo_rule_pending_events WHERE id = ?")?;
    for (id, key) in legacy {
        if move_event.execute(params![key, id])? == 0 {
            delete.execute([id])?;
        }
    }
    Ok(())
}

fn read_rule(row: &Row<'_>) -> Result<RepoRule> {
    Ok(RepoRule {
        id: row.get(0)?,
        bot_id: row.get(1)?,
        conversation_id: row.get(2)?,
        source: row.get(3)?,
        host: row.get(4)?,
        repo: row.get(5)?,
        triggers_json: row.get(6)?,
        target_branch: row.get(7)?,
        auto_reply: row.get::<_, i64>(8)? == 1,
        enabled: row.get::<_, i64>(9)? == 1,
        last_checked_at: row.get(10)?,
        last_error: row.get(11)?,
        created_at: row.get(12)?,
        updated_at: row.get(13)?,
    })
}
