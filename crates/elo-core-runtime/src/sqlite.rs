//! SQLite writer leases, ordered migrations, and generation-based multi-file handoff.

use std::fs;
#[cfg(windows)]
use std::fs::File;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rusqlite::backup::{Backup, StepResult};
use rusqlite::{Connection, OpenFlags, Transaction, TransactionBehavior, ffi};
use thiserror::Error;

use crate::files;

const BUSY_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Error)]
pub enum DatabaseError {
    #[error("database writer or store handoff already held: {0}")]
    Busy(PathBuf),
    #[error("database schema version {found} exceeds supported version {supported}")]
    FutureVersion { found: i64, supported: i64 },
    #[error("invalid schema version {0}")]
    InvalidVersion(i64),
    #[error("migration to version {version} failed (pre-migration snapshot: {}): {source}", backup.display())]
    Migration {
        version: i64,
        backup: PathBuf,
        #[source]
        source: rusqlite::Error,
    },
    #[error("database writer mutex poisoned")]
    Poisoned,
    #[error(transparent)]
    Io(#[from] io::Error),
    #[error(transparent)]
    Sqlite(#[from] rusqlite::Error),
}

pub type DatabaseResult<T> = Result<T, DatabaseError>;

/// Entries are append-only. Entry zero is the migration to user_version 1.
/// Each step may use DDL and DML on the supplied transaction's main database.
pub enum Migration {
    Sql(&'static str),
    Run(fn(&Transaction<'_>) -> rusqlite::Result<()>),
}

struct Writer {
    connection: Mutex<Connection>,
    _lease: files::ExclusiveLock,
}

/// Clones share the same connection and writer lease. Open a database once and
/// pass handles to its users. A competing open fails while any clone lives.
#[derive(Clone)]
pub struct SingleWriterDbHandle {
    writer: Arc<Writer>,
    path: PathBuf,
    migration_backup: Option<PathBuf>,
}

impl SingleWriterDbHandle {
    pub fn open(
        profile_dir: &Path,
        db_name: &str,
        migrations: &[Migration],
    ) -> DatabaseResult<Self> {
        let path = Path::new(db_name);
        let mut components = path.components();
        if !matches!(components.next(), Some(Component::Normal(_))) || components.next().is_some() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "database name must be a filename",
            )
            .into());
        }
        open_and_migrate(&profile_dir.join(path), migrations)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn migration_backup(&self) -> Option<&Path> {
        self.migration_backup.as_deref()
    }

    /// Run synchronous SQLite work under the connection mutex. Use a blocking
    /// worker when calling from an async request handler.
    pub fn with_connection<T>(
        &self,
        work: impl FnOnce(&mut Connection) -> rusqlite::Result<T>,
    ) -> DatabaseResult<T> {
        let mut connection = self
            .writer
            .connection
            .lock()
            .map_err(|_| DatabaseError::Poisoned)?;
        Ok(work(&mut connection)?)
    }

    /// Snapshot committed content into a new, standalone SQLite file.
    pub fn backup_to(&self, destination: &Path) -> DatabaseResult<()> {
        let connection = self
            .writer
            .connection
            .lock()
            .map_err(|_| DatabaseError::Poisoned)?;
        snapshot(&connection, destination)
    }
}

pub fn open_and_migrate(
    path: &Path,
    migrations: &[Migration],
) -> DatabaseResult<SingleWriterDbHandle> {
    let path = database_path(path)?;
    let writer = acquire_exclusive(&files::sidecar(&path, ".writer.lock"))?;
    let migration_lock = files::exclusive(&files::sidecar(&path, ".migration.lock"))?;

    let mut db = open_db(&path)?;
    let version: i64 = db.pragma_query_value(None, "user_version", |row| row.get(0))?;
    let supported = migrations.len() as i64;
    if version < 0 {
        return Err(DatabaseError::InvalidVersion(version));
    }
    if version > supported {
        return Err(DatabaseError::FutureVersion {
            found: version,
            supported,
        });
    }
    let migration_backup = if version < supported {
        let backup = files::sidecar(
            &path,
            &format!(".pre-v{version}-{}.sqlite", uuid::Uuid::new_v4()),
        );
        snapshot(&db, &backup)?;
        Some(backup)
    } else {
        None
    };

    // Switching to WAL can modify the file header. Do it only after we have
    // checked the version and backed up a database that requires migration.
    configure(&db)?;
    if let Some(backup) = &migration_backup {
        for (offset, migration) in migrations.iter().enumerate().skip(version as usize) {
            let version = offset as i64 + 1;
            migrate_step(&mut db, migration, version).map_err(|source| {
                DatabaseError::Migration {
                    version,
                    backup: backup.clone(),
                    source,
                }
            })?;
        }
    }
    drop(migration_lock);
    Ok(SingleWriterDbHandle {
        writer: Arc::new(Writer {
            connection: Mutex::new(db),
            _lease: writer,
        }),
        path,
        migration_backup,
    })
}

/// Restore the snapshot into the live SQLite database under the writer and
/// migration locks. SQLite coordinates the replacement with any WAL readers.
pub fn restore_from_backup(path: &Path, backup: &Path) -> DatabaseResult<()> {
    let path = database_path(path)?;
    let _writer = acquire_exclusive(&files::sidecar(&path, ".writer.lock"))?;
    let _migration = files::exclusive(&files::sidecar(&path, ".migration.lock"))?;
    if backup.canonicalize()? == path {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "backup and database are the same file",
        )
        .into());
    }

    let source = Connection::open_with_flags(backup, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    source.busy_timeout(BUSY_TIMEOUT)?;
    let mut destination = open_db(&path)?;
    copy_database(&source, &mut destination)
}

fn database_path(path: &Path) -> DatabaseResult<PathBuf> {
    let name = path.file_name().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "database path requires a filename",
        )
    })?;
    let parent = files::parent(path);
    fs::create_dir_all(parent)?;
    let path = parent.canonicalize()?.join(name);
    match path.canonicalize() {
        Ok(real) => {
            let entry = fs::metadata(&real)?;
            if !entry.is_file() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "database must be a regular file",
                )
                .into());
            }
            #[cfg(unix)]
            let multiple_links = {
                use std::os::unix::fs::MetadataExt;
                entry.nlink() != 1
            };
            #[cfg(windows)]
            let multiple_links = crate::windows::has_multiple_links(&File::open(&real)?)?;
            if multiple_links {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "database has multiple hard links",
                )
                .into());
            }
            Ok(real)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            if fs::symlink_metadata(&path).is_ok() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "database path has a dangling link",
                )
                .into());
            }
            Ok(path)
        }
        Err(error) => Err(error.into()),
    }
}

fn acquire_exclusive(path: &Path) -> DatabaseResult<files::ExclusiveLock> {
    match files::try_exclusive(path) {
        Ok(lock) => Ok(lock),
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
            Err(DatabaseError::Busy(path.to_owned()))
        }
        Err(error) => Err(error.into()),
    }
}

fn open_db(path: &Path) -> DatabaseResult<Connection> {
    match files::create_private(path) {
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error.into()),
    }
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    db.busy_timeout(BUSY_TIMEOUT)?;
    Ok(db)
}

fn configure(db: &Connection) -> DatabaseResult<()> {
    let journal: String = db.query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))?;
    if !journal.eq_ignore_ascii_case("wal") {
        return Err(io::Error::other("SQLite did not enter WAL mode").into());
    }
    db.pragma_update(None, "synchronous", "NORMAL")?;
    db.pragma_update(None, "foreign_keys", true)?;
    Ok(())
}

fn migrate_step(db: &mut Connection, step: &Migration, version: i64) -> rusqlite::Result<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    {
        let _scope = MigrationScope::new(&tx)?;
        match step {
            Migration::Sql(sql) => tx.execute_batch(sql)?,
            Migration::Run(run) => run(&tx)?,
        }
    }
    tx.pragma_update(None, "user_version", version)?;
    tx.commit()
}

struct MigrationScope<'a>(&'a Connection);

impl<'a> MigrationScope<'a> {
    fn new(db: &'a Connection) -> rusqlite::Result<Self> {
        db.flush_prepared_statement_cache();
        // SAFETY: db is borrowed for the hook lifetime. The callback has no state.
        let result = unsafe {
            ffi::sqlite3_set_authorizer(
                db.handle(),
                Some(authorize_migration),
                std::ptr::null_mut(),
            )
        };
        if result != ffi::SQLITE_OK {
            return Err(rusqlite::Error::SqliteFailure(
                ffi::Error::new(result),
                None,
            ));
        }
        Ok(Self(db))
    }
}

impl Drop for MigrationScope<'_> {
    fn drop(&mut self) {
        self.0.flush_prepared_statement_cache();
        // SAFETY: this clears our stateless callback on the same live connection.
        unsafe { ffi::sqlite3_set_authorizer(self.0.handle(), None, std::ptr::null_mut()) };
    }
}

unsafe extern "C" fn authorize_migration(
    _: *mut std::ffi::c_void,
    action: std::ffi::c_int,
    name: *const std::ffi::c_char,
    value: *const std::ffi::c_char,
    _: *const std::ffi::c_char,
    _: *const std::ffi::c_char,
) -> std::ffi::c_int {
    // SAFETY: SQLite supplies a NUL-terminated pragma name when it is non-null.
    let changes_version = action == ffi::SQLITE_PRAGMA
        && !name.is_null()
        && !value.is_null()
        && unsafe { std::ffi::CStr::from_ptr(name) }
            .to_bytes()
            .eq_ignore_ascii_case(b"user_version");
    if changes_version
        || matches!(
            action,
            ffi::SQLITE_TRANSACTION | ffi::SQLITE_ATTACH | ffi::SQLITE_DETACH
        )
    {
        ffi::SQLITE_DENY
    } else {
        ffi::SQLITE_OK
    }
}

fn copy_database(source: &Connection, destination: &mut Connection) -> DatabaseResult<()> {
    let backup = Backup::new(source, destination)?;
    let mut deadline = Instant::now() + BUSY_TIMEOUT;
    let mut smallest_remaining = i32::MAX;
    loop {
        match backup.step(256)? {
            StepResult::Done => return Ok(()),
            StepResult::Busy | StepResult::Locked => std::thread::sleep(Duration::from_millis(10)),
            StepResult::More => {
                let remaining = backup.progress().remaining;
                if remaining < smallest_remaining {
                    smallest_remaining = remaining;
                    deadline = Instant::now() + BUSY_TIMEOUT;
                }
            }
            _ => {}
        }
        if Instant::now() >= deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "SQLite backup stopped making progress",
            )
            .into());
        }
    }
}

fn snapshot(source: &Connection, destination: &Path) -> DatabaseResult<()> {
    // Publish exclusively, so an existing snapshot is preserved and readers
    // never observe a partly copied database.
    let temp = files::parent(destination).join(format!(".elo-backup-{}", uuid::Uuid::new_v4()));
    files::create_private(&temp)?;
    let result: DatabaseResult<()> = (|| {
        let mut copy = Connection::open_with_flags(&temp, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        copy_database(source, &mut copy)?;
        copy.pragma_update(None, "journal_mode", "DELETE")?;
        copy.close().map_err(|(_, error)| error)?;
        fs::OpenOptions::new().write(true).open(&temp)?.sync_all()?;
        fs::hard_link(&temp, destination)?;
        Ok(())
    })();
    let _ = fs::remove_file(temp);
    result?;
    files::sync_dir(files::parent(destination))?;
    Ok(())
}

/// Readers open one immutable generation. Publishers assemble all files in a
/// new generation and then switch CURRENT with a single atomic rename.
pub struct AtomicStore {
    root: PathBuf,
}

impl AtomicStore {
    pub fn open(root: &Path) -> DatabaseResult<Self> {
        fs::create_dir_all(files::parent(root))?;
        files::private_dir(root)?;
        Ok(Self {
            root: root.canonicalize()?,
        })
    }

    pub fn current(&self) -> DatabaseResult<Option<PathBuf>> {
        let marker = match files::read_private(&self.root.join("CURRENT"), 36) {
            Ok(marker) => marker,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        let id = uuid::Uuid::try_parse_ascii(&marker).map_err(|_| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid store generation pointer",
            )
        })?;
        let path = self.root.join(id.to_string());
        let entry = fs::symlink_metadata(&path)?;
        #[cfg(windows)]
        if crate::windows::is_reparse(&entry) {
            return Err(files::denied("store generation is a reparse point").into());
        }
        if !entry.is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "store generation is not a directory",
            )
            .into());
        }
        Ok(Some(path))
    }

    /// The builder receives a private staging directory on the destination
    /// volume. Finish all writes and close DB handles before returning. Previous
    /// generations remain usable for readers that already resolved CURRENT.
    pub fn publish(
        &self,
        build: impl FnOnce(&Path) -> DatabaseResult<()>,
    ) -> DatabaseResult<PathBuf> {
        let _lock = acquire_exclusive(&self.root.join("handoff.lock"))?;
        let id = uuid::Uuid::new_v4().to_string();
        let generation = self.root.join(&id);
        files::private_dir(&generation)?;
        let mut unpublished = Unpublished(Some(generation.clone()));
        build(&generation)?;
        sync_tree(&generation)?;
        files::sync_dir(&self.root)?;
        files::atomic_write(&self.root.join("CURRENT"), id.as_bytes())?;
        unpublished.0.take();
        files::sync_dir(&self.root)?;
        Ok(generation)
    }
}

struct Unpublished(Option<PathBuf>);

impl Drop for Unpublished {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = fs::remove_dir_all(path);
        }
    }
}

fn sync_tree(path: &Path) -> io::Result<()> {
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        let info = fs::symlink_metadata(entry.path())?;
        #[cfg(windows)]
        if crate::windows::is_reparse(&info) {
            return Err(files::denied("store generation contains a reparse point"));
        }
        if info.is_dir() {
            sync_tree(&entry.path())?;
        } else if info.is_file() {
            fs::OpenOptions::new()
                .write(true)
                .open(entry.path())?
                .sync_all()?;
        } else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "store generation contains a non-regular file",
            ));
        }
    }
    files::sync_dir(path)
}
