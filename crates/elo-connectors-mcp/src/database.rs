use std::{
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use rusqlite::Connection;

#[derive(Clone)]
pub(crate) struct Database(Arc<Mutex<Connection>>, Arc<tokio::sync::Semaphore>);

impl Database {
    pub(crate) fn open(path: &Path) -> CoreResult<Self> {
        Self::new(Connection::open(path).map_err(db_error)?)
    }

    pub(crate) fn in_memory() -> CoreResult<Self> {
        Self::new(Connection::open_in_memory().map_err(db_error)?)
    }

    fn new(conn: Connection) -> CoreResult<Self> {
        conn.busy_timeout(Duration::from_secs(5))
            .map_err(db_error)?;
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .map_err(db_error)?;
        Ok(Self(
            Arc::new(Mutex::new(conn)),
            Arc::new(tokio::sync::Semaphore::new(1)),
        ))
    }

    pub(crate) fn init(&self, schema: &str) -> CoreResult<()> {
        self.initialize(schema, |_| Ok(()))
    }

    pub(crate) fn initialize(
        &self,
        schema: &str,
        migrate: impl FnOnce(&Connection) -> CoreResult<()>,
    ) -> CoreResult<()> {
        let mut conn = self
            .0
            .lock()
            .map_err(|_| CoreError::internal("Database lock failed"))?;
        transaction(&mut conn, |conn| {
            conn.execute_batch(schema).map_err(db_error)?;
            migrate(conn)
        })
    }

    pub(crate) async fn run<T: Send + 'static>(
        &self,
        operation: impl FnOnce(&mut Connection) -> CoreResult<T> + Send + 'static,
    ) -> CoreResult<T> {
        // Wait on the async side. A cancelled RPC cannot release this slot
        // until its SQLite operation has really left the blocking pool.
        let slot = self
            .1
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| CoreError::internal("Database is closed"))?;
        let conn = self.0.clone();
        tokio::task::spawn_blocking(move || {
            let _slot = slot;
            let mut conn = conn
                .lock()
                .map_err(|_| CoreError::internal("Database lock failed"))?;
            operation(&mut conn)
        })
        .await
        .map_err(|_| CoreError::internal("Database task failed"))?
    }
}

pub(crate) fn transaction<T>(
    conn: &mut Connection,
    write: impl FnOnce(&Connection) -> CoreResult<T>,
) -> CoreResult<T> {
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(db_error)?;
    let value = write(&tx)?;
    tx.commit().map_err(db_error)?;
    Ok(value)
}

pub(crate) fn db_error(error: rusqlite::Error) -> CoreError {
    match error.sqlite_error_code() {
        Some(rusqlite::ErrorCode::ConstraintViolation) => {
            CoreError::new(ErrorCode::Conflict, "Database constraint violated")
        }
        Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked) => {
            CoreError::retryable(ErrorCode::DatabaseError, "Database is busy")
        }
        _ => CoreError::new(ErrorCode::DatabaseError, "Database operation failed"),
    }
}
