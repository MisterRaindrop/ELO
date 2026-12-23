use std::fs::OpenOptions;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use rusqlite::{Connection, TransactionBehavior};

pub const SCHEMA_VERSION: u32 = 2;
const LEGACY_SCHEMA: &str = include_str!("schema.sql");
const EXTENSION_SCHEMA: &str = include_str!("schema_extensions.sql");

pub struct AutopilotDatabase {
    connection: Mutex<Connection>,
}

impl AutopilotDatabase {
    pub fn open(path: impl AsRef<Path>) -> CoreResult<Self> {
        let path = path.as_ref();
        if path == Path::new(":memory:") {
            return Self::in_memory();
        }
        if let Some(parent) = path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
        {
            std::fs::create_dir_all(parent).map_err(io_error)?;
        }
        let mut file = OpenOptions::new();
        file.create(true).append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            file.mode(0o600);
        }
        file.open(path).map_err(io_error)?;
        Self::initialize(Connection::open(path).map_err(db_error)?, true)
    }

    pub fn in_memory() -> CoreResult<Self> {
        Self::initialize(Connection::open_in_memory().map_err(db_error)?, false)
    }

    fn initialize(mut connection: Connection, on_disk: bool) -> CoreResult<Self> {
        connection
            .busy_timeout(Duration::from_secs(5))
            .map_err(db_error)?;
        connection
            .execute_batch("PRAGMA foreign_keys = ON")
            .map_err(db_error)?;
        // Check the version before changing the journal mode of a future database.
        check_version(&connection)?;
        if on_disk {
            connection
                .execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL")
                .map_err(db_error)?;
        }
        let tx = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let current = check_version(&tx)?;
        if current < 1 {
            tx.execute_batch(LEGACY_SCHEMA).map_err(db_error)?;
        }
        if current < 2 {
            if !has_run_column(&tx, "verify_commands_json")? {
                tx.execute_batch("ALTER TABLE autopilot_runs ADD COLUMN verify_commands_json TEXT")
                    .map_err(db_error)?;
            }
            if !has_run_column(&tx, "cross_review_enabled")? {
                tx.execute_batch(
                    "ALTER TABLE autopilot_runs ADD COLUMN cross_review_enabled INTEGER
                     CHECK (cross_review_enabled IS NULL OR cross_review_enabled IN (0, 1))",
                )
                .map_err(db_error)?;
            }
            tx.pragma_update(None, "user_version", SCHEMA_VERSION)
                .map_err(db_error)?;
        }

        // The dedicated TS database still recognizes user_version 2. Keep our
        // additive schema independently versioned so either runtime can open it.
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS autopilot_rust_migrations (version INTEGER PRIMARY KEY)",
        )
        .map_err(db_error)?;
        let extension: u32 = tx
            .query_row(
                "SELECT COALESCE(MAX(version), 0) FROM autopilot_rust_migrations",
                [],
                |row| row.get(0),
            )
            .map_err(db_error)?;
        match extension {
            0 => tx.execute_batch(EXTENSION_SCHEMA).map_err(db_error)?,
            1 => (),
            _ => {
                return Err(CoreError::new(
                    ErrorCode::DatabaseError,
                    format!("Autopilot extension schema version {extension} requires a newer ELO."),
                ));
            }
        }
        tx.commit().map_err(db_error)?;
        Ok(Self {
            connection: Mutex::new(connection),
        })
    }

    pub fn integrity_check(&self) -> CoreResult<()> {
        check_integrity(&*self.connection()?)
    }

    pub fn backup(&self, path: impl AsRef<Path>) -> CoreResult<()> {
        let path = path.as_ref();
        // Reserve a new destination with private permissions. A backup never
        // overwrites an existing database, including the source itself.
        let mut file = OpenOptions::new();
        file.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            file.mode(0o600);
        }
        file.open(path).map_err(io_error)?;
        let result = (|| {
            let source = self.connection()?;
            source
                .backup(rusqlite::MAIN_DB, path, None)
                .map_err(db_error)?;
            let backup = Connection::open(path).map_err(db_error)?;
            check_integrity(&backup)
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(path);
        }
        result
    }

    pub(crate) fn connection(&self) -> CoreResult<MutexGuard<'_, Connection>> {
        self.connection
            .lock()
            .map_err(|_| CoreError::internal("Autopilot database lock poisoned"))
    }
}

fn check_version(connection: &Connection) -> CoreResult<u32> {
    let current = connection
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .map_err(db_error)?;
    if current > SCHEMA_VERSION {
        return Err(CoreError::new(
            ErrorCode::DatabaseError,
            format!("ELO Autopilot database version {current} requires a newer version of ELO."),
        ));
    }
    Ok(current)
}

fn has_run_column(connection: &Connection, name: &str) -> CoreResult<bool> {
    connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('autopilot_runs') WHERE name = ?1)",
            [name],
            |row| row.get(0),
        )
        .map_err(db_error)
}

fn check_integrity(connection: &Connection) -> CoreResult<()> {
    let result: String = connection
        .query_row("PRAGMA integrity_check", [], |row| row.get(0))
        .map_err(db_error)?;
    if result != "ok" {
        return Err(CoreError::new(ErrorCode::DatabaseError, result));
    }
    if connection
        .prepare("PRAGMA foreign_key_check")
        .map_err(db_error)?
        .exists([])
        .map_err(db_error)?
    {
        return Err(CoreError::new(
            ErrorCode::DatabaseError,
            "Autopilot database has invalid foreign keys",
        ));
    }
    Ok(())
}

pub(crate) fn db_error(error: rusqlite::Error) -> CoreError {
    let code = match error.sqlite_error_code() {
        Some(rusqlite::ErrorCode::ConstraintViolation) => ErrorCode::Conflict,
        Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked) => {
            return CoreError::retryable(ErrorCode::DatabaseError, error.to_string());
        }
        _ => ErrorCode::DatabaseError,
    };
    CoreError::new(code, error.to_string())
}

pub(crate) fn io_error(error: std::io::Error) -> CoreError {
    CoreError::new(ErrorCode::IoError, error.to_string())
}
