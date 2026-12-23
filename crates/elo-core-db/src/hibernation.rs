//! Durable snapshots for agent sessions that can be resumed.

use rusqlite::{Connection, OptionalExtension, Result, Row, ToSql};

// Keep user_version in sync with the Electron profile database. Additive Rust-only
// tables can be initialized independently while both runtimes open the same profile.
pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS hibernated_agent_sessions (
            session_id TEXT PRIMARY KEY NOT NULL,
            workspace_id TEXT NOT NULL,
            agent_id TEXT NOT NULL,
            provider_session_id TEXT NOT NULL,
            cwd TEXT NOT NULL,
            launch_cmd TEXT NOT NULL,
            launch_args_json TEXT NOT NULL CHECK (json_valid(launch_args_json) AND json_type(launch_args_json) = 'array'),
            account_id TEXT,
            state_json TEXT NOT NULL CHECK (json_valid(state_json)),
            hibernated_at INTEGER NOT NULL,
            last_active_at INTEGER NOT NULL
        )",
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HibernatedAgentSession {
    pub session_id: String,
    pub workspace_id: String,
    pub agent_id: String,
    pub provider_session_id: String,
    pub cwd: String,
    pub launch_cmd: String,
    pub launch_args_json: String,
    pub account_id: Option<String>,
    pub state_json: String,
    /// Unix milliseconds.
    pub hibernated_at: i64,
    /// Unix milliseconds.
    pub last_active_at: i64,
}

const COLUMNS: &str = "session_id, workspace_id, agent_id, provider_session_id, cwd,
    launch_cmd, launch_args_json, account_id, state_json, hibernated_at, last_active_at";

impl HibernatedAgentSession {
    fn from_row(row: &Row<'_>) -> Result<Self> {
        Ok(Self {
            session_id: row.get(0)?,
            workspace_id: row.get(1)?,
            agent_id: row.get(2)?,
            provider_session_id: row.get(3)?,
            cwd: row.get(4)?,
            launch_cmd: row.get(5)?,
            launch_args_json: row.get(6)?,
            account_id: row.get(7)?,
            state_json: row.get(8)?,
            hibernated_at: row.get(9)?,
            last_active_at: row.get(10)?,
        })
    }

    fn params(&self) -> [&dyn ToSql; 11] {
        [
            &self.session_id,
            &self.workspace_id,
            &self.agent_id,
            &self.provider_session_id,
            &self.cwd,
            &self.launch_cmd,
            &self.launch_args_json,
            &self.account_id,
            &self.state_json,
            &self.hibernated_at,
            &self.last_active_at,
        ]
    }
}

pub struct HibernatedSessions<'db> {
    db: &'db Connection,
}

impl<'db> HibernatedSessions<'db> {
    pub fn new(db: &'db Connection) -> Self {
        Self { db }
    }

    pub fn get(&self, session_id: &str) -> Result<Option<HibernatedAgentSession>> {
        self.db
            .query_row(
                &format!("SELECT {COLUMNS} FROM hibernated_agent_sessions WHERE session_id = ?"),
                [session_id],
                HibernatedAgentSession::from_row,
            )
            .optional()
    }

    pub fn put(&self, session: &HibernatedAgentSession) -> Result<()> {
        self.db.execute(
            &format!("INSERT INTO hibernated_agent_sessions ({COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(session_id) DO UPDATE SET
                workspace_id = excluded.workspace_id, agent_id = excluded.agent_id,
                provider_session_id = excluded.provider_session_id, cwd = excluded.cwd,
                launch_cmd = excluded.launch_cmd, launch_args_json = excluded.launch_args_json,
                account_id = excluded.account_id, state_json = excluded.state_json,
                hibernated_at = excluded.hibernated_at, last_active_at = excluded.last_active_at"),
            &session.params()[..],
        )?;
        Ok(())
    }

    /// Consume the exact snapshot that was read and validated by the wake caller.
    pub fn remove_if_unchanged(&self, session: &HibernatedAgentSession) -> Result<bool> {
        let removed = self.db.execute(
            &format!("DELETE FROM hibernated_agent_sessions WHERE ({COLUMNS}) IS (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"),
            &session.params()[..],
        )?;
        Ok(removed != 0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{CoreDatabase, LATEST_SCHEMA_VERSION};

    #[test]
    fn migrates_existing_shared_schema_and_persists_crud_across_connections() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("core.sqlite");
        let db = CoreDatabase::open(&path).unwrap();
        // Simulate the last shared schema before this feature was installed.
        db.connection()
            .execute_batch("DROP TABLE hibernated_agent_sessions")
            .unwrap();
        drop(db);

        let db = CoreDatabase::open(&path).unwrap();
        assert_eq!(db.migration_report().from_version, LATEST_SCHEMA_VERSION);
        let store = db.hibernated_sessions();
        let snapshot = HibernatedAgentSession {
            session_id: "local-session".into(),
            workspace_id: "workspace".into(),
            agent_id: "codex".into(),
            provider_session_id: "provider-session".into(),
            cwd: "/worktrees/feature".into(),
            launch_cmd: "codex".into(),
            launch_args_json: r#"["--model","example"]"#.into(),
            account_id: None,
            state_json: r#"{"turns":2}"#.into(),
            hibernated_at: 100,
            last_active_at: 10,
        };
        assert_eq!(store.get(&snapshot.session_id).unwrap(), None);
        store.put(&snapshot).unwrap();
        drop(db);

        let db = CoreDatabase::open(path).unwrap();
        let store = db.hibernated_sessions();
        assert_eq!(
            store.get(&snapshot.session_id).unwrap(),
            Some(snapshot.clone())
        );
        let updated = HibernatedAgentSession {
            last_active_at: 12,
            ..snapshot.clone()
        };
        store.put(&updated).unwrap();
        assert!(!store.remove_if_unchanged(&snapshot).unwrap());
        assert_eq!(
            store.get(&snapshot.session_id).unwrap(),
            Some(updated.clone())
        );
        assert!(store.remove_if_unchanged(&updated).unwrap());
        assert!(!store.remove_if_unchanged(&updated).unwrap());
        assert_eq!(store.get(&snapshot.session_id).unwrap(), None);
    }
}
