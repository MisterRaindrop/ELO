//! Opening, backing up, and migrating a Core database.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::Duration;

use elo_protocol::error::{CoreError, ErrorCode};
use rusqlite::backup::{Backup, StepResult};
use rusqlite::{Connection, OpenFlags, Transaction, TransactionBehavior};
use thiserror::Error;

use crate::migrations::{self, LATEST_SCHEMA_VERSION};
use crate::repo_rules::RepoRuleStore;
use crate::repository::CoreRepository;
use crate::schema;

const BUSY_TIMEOUT: Duration = Duration::from_millis(5000);

const PROFILE_STORES: &[&str] = &[
    "hosts.json",
    "tasks.json",
    "board-stages.json",
    "connections.json",
    "connections-daemon.json",
    "workbenches.json",
    "skins.json",
    "plugins.json",
    "moshi-mcp.json",
];

#[derive(Debug, Error)]
pub enum CoreDbError {
    #[error(
        "database schema version {found} requires a newer ELO (maximum supported: {max_supported})"
    )]
    UnsupportedFutureVersion { found: i32, max_supported: i32 },

    #[error("invalid database schema version {0}")]
    InvalidSchemaVersion(i32),

    #[error("SQLite error: {0}")]
    Sqlite(#[from] rusqlite::Error),

    #[error("filesystem error at {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: io::Error,
    },

    #[error("could not create the pre-migration backup at {path}: {source}")]
    Backup {
        path: PathBuf,
        #[source]
        source: Box<CoreDbError>,
    },

    #[error(
        "schema migration {version} from on-disk version {from} failed (backup: {backup_path:?}): {source}"
    )]
    Migration {
        from: i32,
        version: i32,
        backup_path: Option<PathBuf>,
        #[source]
        source: rusqlite::Error,
    },

    #[error("expected SQLite journal mode {expected}, got {actual}")]
    JournalMode {
        expected: &'static str,
        actual: String,
    },
}

impl From<CoreDbError> for CoreError {
    fn from(error: CoreDbError) -> Self {
        let code = match error {
            CoreDbError::Io { .. } => ErrorCode::IoError,
            _ => ErrorCode::DatabaseError,
        };
        Self::new(code, error.to_string())
    }
}

pub type CoreDbResult<T> = Result<T, CoreDbError>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MigrationReport {
    /// The recorded version, including 13 for the iPhone branch.
    pub from_version: i32,
    pub to_version: i32,
    pub applied: usize,
    pub backup_path: Option<PathBuf>,
}

#[derive(Debug)]
pub struct CoreDatabase {
    db: Connection,
    migration: MigrationReport,
}

impl CoreDatabase {
    /// Opens a local database and upgrades it if needed. `:memory:` opens a private in-memory DB.
    pub fn open(path: impl AsRef<Path>) -> CoreDbResult<Self> {
        let path = path.as_ref();
        if path == Path::new(":memory:") {
            return Self::open_in_memory();
        }

        let existing = !create_if_missing(path)?;
        if existing {
            reject_checkpointed_future_version(path)?;
            let probe = open_read_only(path)?;
            checked_version(&probe)?;
        }
        let fresh = !existing
            && !PROFILE_STORES
                .iter()
                .any(|name| parent(path).join(name).exists());
        let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        Self::finish_open(db, Some(path), existing, fresh)
    }

    pub fn open_in_memory() -> CoreDbResult<Self> {
        Self::finish_open(Connection::open_in_memory()?, None, false, true)
    }

    fn finish_open(
        mut db: Connection,
        path: Option<&Path>,
        existing: bool,
        fresh: bool,
    ) -> CoreDbResult<Self> {
        db.busy_timeout(BUSY_TIMEOUT)?;
        let from = checked_version(&db)?;
        db.pragma_update(None, "foreign_keys", true)?;

        let migration = if from < LATEST_SCHEMA_VERSION {
            migrate(&mut db, path.filter(|_| existing), fresh)?
        } else {
            MigrationReport {
                from_version: from,
                to_version: from,
                applied: 0,
                backup_path: None,
            }
        };

        if path.is_some() {
            checked_version(&db)?;
            set_journal_mode(&db, "wal")?;
            db.pragma_update(None, "mmap_size", 32 * 1024 * 1024)?;
        }
        crate::hibernation::migrate(&db)?;
        // Connection-local tuning applies only after version checks, backups and migrations.
        db.execute_batch(
            "PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -8192;",
        )?;
        db.set_prepared_statement_cache_capacity(32);
        Ok(Self { db, migration })
    }

    /// Opaque change detector for the lifetime of this connection. SQLite's
    /// data_version excludes our own writes, total_changes excludes other writers.
    pub fn content_version(&self) -> CoreDbResult<(u64, i64)> {
        let version = self
            .db
            .query_row("PRAGMA data_version", [], |row| row.get(0))?;
        Ok((self.db.total_changes(), version))
    }

    pub fn connection(&self) -> &Connection {
        &self.db
    }

    pub fn connection_mut(&mut self) -> &mut Connection {
        &mut self.db
    }

    pub fn migration_report(&self) -> &MigrationReport {
        &self.migration
    }

    pub fn repository(&self) -> CoreRepository<'_> {
        CoreRepository::new(&self.db)
    }

    pub fn hibernated_sessions(&self) -> crate::HibernatedSessions<'_> {
        crate::HibernatedSessions::new(&self.db)
    }

    /// Uses the same unversioned initialization as the legacy connector bootstrap.
    pub fn repo_rules(&self) -> CoreDbResult<RepoRuleStore<'_>> {
        Ok(RepoRuleStore::open(&self.db)?)
    }

    /// Starts an IMMEDIATE transaction. Use `tx.savepoint()` for nested operations.
    pub fn transaction<T>(
        &mut self,
        work: impl FnOnce(&mut Transaction<'_>) -> CoreDbResult<T>,
    ) -> CoreDbResult<T> {
        let mut tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let result = work(&mut tx)?;
        tx.commit()?;
        Ok(result)
    }
}

fn checked_version(db: &Connection) -> CoreDbResult<i32> {
    let found = schema::user_version(db)?;
    if found > LATEST_SCHEMA_VERSION {
        return Err(CoreDbError::UnsupportedFutureVersion {
            found,
            max_supported: LATEST_SCHEMA_VERSION,
        });
    }
    if found < 0 {
        return Err(CoreDbError::InvalidSchemaVersion(found));
    }
    Ok(found)
}

fn reject_checkpointed_future_version(path: &Path) -> CoreDbResult<()> {
    // SQLite can create WAL sidecars even when opened read-only. Reject a checkpointed
    // future DB from its header first. If a journal exists, let SQLite read the version.
    let mut header = [0; 100];
    match File::open(path).and_then(|mut file| file.read_exact(&mut header)) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(()),
        Err(error) => return Err(io_at(path, error)),
    }
    if !header.starts_with(b"SQLite format 3\0") {
        return Ok(());
    }
    let found = i32::from_be_bytes([header[60], header[61], header[62], header[63]]);
    if found <= LATEST_SCHEMA_VERSION {
        return Ok(());
    }
    let resolved = path.canonicalize().map_err(|source| io_at(path, source))?;
    for suffix in ["-wal", "-journal"] {
        let journal = append_suffix(&resolved, suffix);
        if journal
            .try_exists()
            .map_err(|source| io_at(&journal, source))?
        {
            return Ok(());
        }
    }
    Err(CoreDbError::UnsupportedFutureVersion {
        found,
        max_supported: LATEST_SCHEMA_VERSION,
    })
}

fn migrate(
    db: &mut Connection,
    existing_path: Option<&Path>,
    fresh: bool,
) -> CoreDbResult<MigrationReport> {
    // Serialize backups and upgrades with other SQLite writers. Re-read the version under the
    // lock in case another connection already upgraded the file.
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let from = checked_version(&tx)?;
    let base = migrations::migration_base(&tx, from)?;
    let backup_path = match existing_path {
        Some(path) if base < LATEST_SCHEMA_VERSION => Some(backup_database(path, from)?),
        _ => None,
    };
    let migration_error = |version, source| CoreDbError::Migration {
        from,
        version,
        backup_path: backup_path.clone(),
        source,
    };
    // A failure anywhere in the chain rolls back the entire upgrade to the on-disk version.
    for version in base + 1..=LATEST_SCHEMA_VERSION {
        migrations::apply(&tx, version, fresh).map_err(|err| migration_error(version, err))?;
    }
    tx.commit()
        .map_err(|err| migration_error(LATEST_SCHEMA_VERSION, err))?;

    if base < LATEST_SCHEMA_VERSION {
        tracing::debug!(
            from_version = from,
            to_version = LATEST_SCHEMA_VERSION,
            "Core schema upgraded"
        );
    }
    Ok(MigrationReport {
        from_version: from,
        to_version: LATEST_SCHEMA_VERSION,
        applied: (LATEST_SCHEMA_VERSION - base) as usize,
        backup_path,
    })
}

fn backup_database(path: &Path, from: i32) -> CoreDbResult<PathBuf> {
    let destination = append_suffix(path, &format!(".pre-migrate-v{from}.bak"));
    write_backup(path, &destination).map_err(|source| CoreDbError::Backup {
        path: destination.clone(),
        source: Box::new(source),
    })?;
    Ok(destination)
}

fn write_backup(path: &Path, destination: &Path) -> CoreDbResult<()> {
    // A separate connection reads the last committed snapshot while the migration connection
    // holds the write reservation. The SQLite Backup API includes committed WAL pages.
    let source = open_read_only(path)?;
    let staging = tempfile::NamedTempFile::new_in(parent(destination))
        .map_err(|source| io_at(parent(destination), source))?
        .into_temp_path();
    let mut target = Connection::open_with_flags(&staging, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    target.busy_timeout(BUSY_TIMEOUT)?;
    match Backup::new(&source, &mut target)?.step(-1)? {
        StepResult::Done => {}
        StepResult::Busy => {
            return Err(rusqlite::Error::SqliteFailure(
                rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_BUSY),
                None,
            )
            .into());
        }
        StepResult::Locked => {
            return Err(rusqlite::Error::SqliteFailure(
                rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_LOCKED),
                None,
            )
            .into());
        }
        _ => unreachable!("stepping all pages completes the backup or reports contention"),
    }
    set_journal_mode(&target, "delete")?;
    target.close().map_err(|(_, error)| error)?;

    // Avoid attaching stale SQLite journals to the replacement backup file.
    for suffix in ["-journal", "-wal", "-shm"] {
        let sidecar = append_suffix(destination, suffix);
        if sidecar
            .try_exists()
            .map_err(|source| io_at(&sidecar, source))?
        {
            return Err(io_at(
                &sidecar,
                io::Error::new(io::ErrorKind::AlreadyExists, "backup has a SQLite sidecar"),
            ));
        }
    }
    // Persist the database bytes before publishing the backup under its final name.
    OpenOptions::new()
        .write(true)
        .open(&staging)
        .and_then(|file| file.sync_all())
        .map_err(|source| io_at(&staging, source))?;
    staging
        .persist(destination)
        .map_err(|error| io_at(destination, error.error))?;
    #[cfg(unix)]
    File::open(parent(destination))
        .and_then(|directory| directory.sync_all())
        .map_err(|source| io_at(parent(destination), source))?;
    Ok(())
}

fn open_read_only(path: &Path) -> CoreDbResult<Connection> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.busy_timeout(BUSY_TIMEOUT)?;
    Ok(db)
}

fn set_journal_mode(db: &Connection, expected: &'static str) -> CoreDbResult<()> {
    let current: String = db.pragma_query_value(None, "journal_mode", |row| row.get(0))?;
    if current == expected {
        return Ok(());
    }
    let actual: String =
        db.pragma_update_and_check(None, "journal_mode", expected, |row| row.get(0))?;
    if actual == expected {
        Ok(())
    } else {
        Err(CoreDbError::JournalMode { expected, actual })
    }
}

fn create_if_missing(path: &Path) -> CoreDbResult<bool> {
    if path.try_exists().map_err(|source| io_at(path, source))? {
        return Ok(false);
    }
    let directory = parent(path);
    fs::create_dir_all(directory).map_err(|source| io_at(directory, source))?;

    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    match options.open(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(false),
        Err(error) => Err(io_at(path, error)),
    }
}

fn parent(path: &Path) -> &Path {
    path.parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
}

fn append_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(suffix);
    name.into()
}

fn io_at(path: &Path, source: io::Error) -> CoreDbError {
    CoreDbError::Io {
        path: path.to_owned(),
        source,
    }
}
