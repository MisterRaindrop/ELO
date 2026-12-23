use std::fs;
use std::sync::{Arc, Barrier};
use std::time::{Duration, Instant};

use elo_core_runtime::sqlite::{
    AtomicStore, DatabaseError, Migration, SingleWriterDbHandle, open_and_migrate,
    restore_from_backup,
};
use rusqlite::Connection;

const V1: Migration = Migration::Sql(
    "CREATE TABLE records(value INTEGER NOT NULL); INSERT INTO records VALUES (41);",
);
const V2: Migration = Migration::Sql("ALTER TABLE records ADD COLUMN note TEXT;");
const FAIL_V3: Migration = Migration::Sql(
    "UPDATE records SET value = 99; CREATE TABLE rollback_me (n); SELECT * FROM missing;",
);

fn version(db: &Connection) -> i64 {
    db.pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap()
}

#[test]
fn writer_lease_survives_clones_and_serializes_threads() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("store.sqlite");
    let writer = SingleWriterDbHandle::open(tmp.path(), "store.sqlite", &[V1]).unwrap();
    let clone = writer.clone();
    drop(writer);
    let alias = tmp.path().join(".").join("store.sqlite");
    assert!(matches!(
        open_and_migrate(&alias, &[V1]),
        Err(DatabaseError::Busy(_))
    ));
    let second = open_and_migrate(&tmp.path().join("other.sqlite"), &[]).unwrap();
    assert_ne!(clone.path(), second.path());
    let start = Arc::new(Barrier::new(4));
    std::thread::scope(|scope| {
        for _ in 0..4 {
            let clone = clone.clone();
            let start = Arc::clone(&start);
            scope.spawn(move || {
                start.wait();
                for _ in 0..10 {
                    clone
                        .with_connection(|db| {
                            let transaction = db.transaction()?;
                            transaction.execute("UPDATE records SET value = value + 1", [])?;
                            transaction.commit()
                        })
                        .unwrap();
                }
            });
        }
    });
    drop(clone);

    let next = open_and_migrate(&path, &[V1]).unwrap();
    assert!(next.migration_backup().is_none());
    next.with_connection(|db| {
        assert_eq!(
            db.query_row("SELECT value FROM records", [], |row| row.get::<_, i64>(0))?,
            81
        );
        assert_eq!(
            db.pragma_query_value(None, "journal_mode", |row| row.get::<_, String>(0))?,
            "wal"
        );
        for (name, expected) in [
            ("busy_timeout", 5000),
            ("foreign_keys", 1),
            ("synchronous", 1),
        ] {
            assert_eq!(
                db.pragma_query_value(None, name, |row| row.get::<_, i64>(0))?,
                expected
            );
        }
        Ok(())
    })
    .unwrap();
}

#[test]
fn failed_step_rolls_back_and_snapshot_can_restore_previous_schema_and_wal_data() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("store.sqlite");
    let writer = open_and_migrate(&path, &[V1]).unwrap();
    // Keep another connection open so the existing WAL stays active after the writer closes.
    let reader = Connection::open(&path).unwrap();
    writer
        .with_connection(|db| db.execute("UPDATE records SET value = 42", []))
        .unwrap();
    drop(writer);

    let backup = match open_and_migrate(&path, &[V1, V2, FAIL_V3]) {
        Err(DatabaseError::Migration {
            version: 3, backup, ..
        }) => backup,
        Err(error) => panic!("expected migration 3 to fail, got {error:?}"),
        Ok(_) => panic!("expected migration 3 to fail, but it succeeded"),
    };
    {
        let snapshot = Connection::open(&backup).unwrap();
        assert_eq!(version(&snapshot), 1);
        assert_eq!(
            snapshot
                .query_row("SELECT value FROM records", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            42
        );
    }
    {
        let live = Connection::open(&path).unwrap();
        assert_eq!(version(&live), 2);
        assert_eq!(
            live.query_row("SELECT value FROM records", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            42
        );
        assert_eq!(
            live.query_row(
                "SELECT COUNT(*) FROM sqlite_schema WHERE name = 'rollback_me'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
    }
    restore_from_backup(&path, &backup).unwrap();
    assert_eq!(version(&reader), 1);
    let old = open_and_migrate(&path, &[V1]).unwrap();
    assert!(old.migration_backup().is_none());
}

#[test]
fn migration_cannot_commit_before_advancing_version() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("store.sqlite");
    let invalid = Migration::Sql("CREATE TABLE escaped (n); COMMIT;");
    assert!(matches!(
        open_and_migrate(&path, &[invalid]),
        Err(DatabaseError::Migration { version: 1, .. })
    ));
    let db = Connection::open(&path).unwrap();
    assert_eq!(version(&db), 0);
    assert_eq!(
        db.query_row(
            "SELECT COUNT(*) FROM sqlite_schema WHERE name = 'escaped'",
            [],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        0
    );
}

#[test]
fn schema_is_read_after_acquiring_the_migration_lock() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("store.sqlite");
    let db = open_and_migrate(&path, &[V1]).unwrap();
    drop(db);
    let guard = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(tmp.path().join("store.sqlite.migration.lock"))
        .unwrap();
    guard.lock().unwrap();
    let writer_guard = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(tmp.path().join("store.sqlite.writer.lock"))
        .unwrap();

    std::thread::scope(|scope| {
        let worker = scope.spawn(|| open_and_migrate(&path, &[V1, V2]));
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match writer_guard.try_lock() {
                Err(fs::TryLockError::WouldBlock) => break,
                Ok(()) => writer_guard.unlock().unwrap(),
                Err(error) => panic!("{error}"),
            }
            assert!(Instant::now() < deadline, "writer lease was never acquired");
            std::thread::sleep(Duration::from_millis(2));
        }
        let migrated = Connection::open(&path).unwrap();
        migrated.execute_batch("BEGIN IMMEDIATE; ALTER TABLE records ADD COLUMN note TEXT; PRAGMA user_version = 2; COMMIT;").unwrap();
        drop(guard);

        let db = worker.join().unwrap().unwrap();
        assert!(
            db.migration_backup().is_none(),
            "already-current schema needed no backup"
        );
        db.with_connection(|connection| {
            assert_eq!(version(connection), 2);
            Ok(())
        })
        .unwrap();
    });
}

#[test]
fn newer_schema_is_rejected_before_switching_to_wal() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("store.sqlite");
    let old = Connection::open(&path).unwrap();
    old.execute_batch("PRAGMA user_version = 9;").unwrap();
    drop(old);
    assert!(matches!(
        open_and_migrate(&path, &[V1]),
        Err(DatabaseError::FutureVersion {
            found: 9,
            supported: 1
        })
    ));
    let new = Connection::open(&path).unwrap();
    assert_eq!(
        new.pragma_query_value(None, "journal_mode", |row| row.get::<_, String>(0))
            .unwrap(),
        "delete"
    );
}

#[test]
fn multi_file_handoff_switches_generation_once_and_preserves_previous_readers() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("knowledge");
    let store = AtomicStore::open(&root).unwrap();
    assert!(store.current().unwrap().is_none());
    let first = store
        .publish(|staged| {
            let db = open_and_migrate(&staged.join("index.sqlite"), &[V1])?;
            db.with_connection(|db| db.execute("UPDATE records SET value = 1", []))?;
            fs::create_dir(staged.join("raw"))?;
            fs::write(staged.join("raw/a.jsonl.gz"), b"one")?;
            assert!(store.current()?.is_none());
            Ok(())
        })
        .unwrap();
    assert_eq!(store.current().unwrap().as_deref(), Some(first.as_path()));

    let failed = store.publish(|staged| {
        fs::write(staged.join("index.sqlite"), b"incomplete")?;
        Err(std::io::Error::other("stage failed").into())
    });
    assert!(failed.is_err());
    assert_eq!(store.current().unwrap().as_deref(), Some(first.as_path()));

    let second = store
        .publish(|staged| {
            let db = open_and_migrate(&staged.join("index.sqlite"), &[V1])?;
            db.with_connection(|db| db.execute("UPDATE records SET value = 2", []))?;
            fs::create_dir(staged.join("raw"))?;
            fs::write(staged.join("raw/b.jsonl.gz"), b"two")?;
            assert_eq!(store.current()?.as_deref(), Some(first.as_path()));
            assert!(matches!(
                store.publish(|_| Ok(())),
                Err(DatabaseError::Busy(_))
            ));
            Ok(())
        })
        .unwrap();
    assert_eq!(store.current().unwrap().as_deref(), Some(second.as_path()));
    for (generation, name, raw, index) in [(first, "a", b"one", 1), (second, "b", b"two", 2)] {
        assert_eq!(
            fs::read(generation.join(format!("raw/{name}.jsonl.gz"))).unwrap(),
            raw
        );
        let db = Connection::open(generation.join("index.sqlite")).unwrap();
        assert_eq!(
            db.query_row("SELECT value FROM records", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            index
        );
    }
}

#[test]
fn writer_lease_is_enforced_across_processes() {
    const PROBE_DB: &str = "ELO_SQLITE_WRITER_PROBE_PATH";
    const PROBE_EXPECT_BUSY: &str = "ELO_SQLITE_WRITER_PROBE_BUSY";
    if let Some(path) = std::env::var_os(PROBE_DB) {
        let result = open_and_migrate(std::path::Path::new(&path), &[V1]);
        if std::env::var_os(PROBE_EXPECT_BUSY).is_some() {
            assert!(matches!(result, Err(DatabaseError::Busy(_))));
        } else {
            result.unwrap();
        }
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("store.sqlite");
    let writer = open_and_migrate(&path, &[V1]).unwrap();
    let probe = |busy| {
        let mut child = std::process::Command::new(std::env::current_exe().unwrap());
        child.args(["--exact", "writer_lease_is_enforced_across_processes"]);
        child.env(PROBE_DB, &path).env_remove(PROBE_EXPECT_BUSY);
        if busy {
            child.env(PROBE_EXPECT_BUSY, "1");
        }
        let result = child.output().unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stdout)
        );
    };
    probe(true);
    drop(writer);
    probe(false);
}

#[test]
fn hard_link_alias_cannot_acquire_a_second_writer() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("store.sqlite");
    let writer = open_and_migrate(&path, &[V1]).unwrap();
    let alias = tmp.path().join("alias.sqlite");
    fs::hard_link(&path, &alias).unwrap();
    assert!(matches!(
        open_and_migrate(&alias, &[V1]),
        Err(DatabaseError::Io(error)) if error.kind() == std::io::ErrorKind::InvalidInput
    ));
    drop(writer);
}
