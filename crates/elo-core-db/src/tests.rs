use std::fs;
use std::path::Path;

use rusqlite::ffi::{
    SQLITE_CONSTRAINT_CHECK, SQLITE_CONSTRAINT_FOREIGNKEY, SQLITE_CONSTRAINT_UNIQUE,
};
use rusqlite::{Connection, OptionalExtension, params};
use sha2::{Digest, Sha256};
use tempfile::tempdir;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use uuid::Uuid;

use crate::migrations;
use crate::repository::{Bot, Conversation, Execution, NewMessage, Schedule};
use crate::schema::{self, user_version};
use crate::{CoreDatabase, CoreDbError, LATEST_SCHEMA_VERSION, RepoRule};

const TIME: &str = "2026-11-01T00:00:00.000Z";
const LEGACY_SCHEMA: &str = include_str!("../tests/fixtures/legacy-schema-sha256.txt");

fn legacy_schema(label: &str) -> &str {
    LEGACY_SCHEMA
        .lines()
        .filter_map(|line| line.split_once(' '))
        .find_map(|(version, digest)| (version == label).then_some(digest))
        .unwrap_or_else(|| panic!("missing legacy catalog for {label}"))
}

fn catalog_digest(db: &Connection) -> String {
    let mut objects = schema::objects(db).unwrap();
    // The Rust hibernation feature has its own additive schema.
    objects.retain(|object| object.table != "hibernated_agent_sessions");
    digest_objects(&objects)
}

fn digest_objects(objects: &[schema::SchemaObject]) -> String {
    let rows: Vec<_> = objects
        .iter()
        .map(|object| (&object.kind, &object.name, &object.table, &object.sql))
        .collect();
    hex::encode(Sha256::digest(serde_json::to_vec(&rows).unwrap()))
}

fn apply_steps(db: &Connection, through: i32) {
    db.pragma_update(None, "foreign_keys", true).unwrap();
    for version in 1..=through {
        migrations::apply(db, version, true).unwrap();
    }
}

fn snapshot(path: &Path, through: i32) -> Connection {
    let db = Connection::open(path).unwrap();
    apply_steps(&db, through);
    db
}

fn scalar<T: rusqlite::types::FromSql>(db: &Connection, sql: &str) -> T {
    db.query_row(sql, [], |row| row.get(0)).unwrap()
}

fn assert_healthy(db: &Connection) {
    assert_healthy_at(db, LATEST_SCHEMA_VERSION);
}

fn assert_healthy_at(db: &Connection, version: i32) {
    assert_eq!(user_version(db).unwrap(), version);
    assert_eq!(schema::integrity_check(db).unwrap(), ["ok"]);
    assert!(schema::foreign_key_check(db).unwrap().is_empty());
}

fn assert_constraint(db: &Connection, sql: &str, code: i32) {
    let error = db.execute(sql, []).unwrap_err();
    assert_eq!(
        error.sqlite_error().map(|e| e.extended_code),
        Some(code),
        "{sql}: {error}"
    );
}

fn assert_legacy_catalog(db: &Connection, version: i32) {
    assert_eq!(
        catalog_digest(db),
        legacy_schema(&version.to_string()),
        "SQLite schema differs from TypeScript at version {version}",
    );
}

#[test]
fn each_numbered_migration_matches_legacy_catalog() {
    assert_eq!(LATEST_SCHEMA_VERSION, 45);
    let db = Connection::open_in_memory().unwrap();
    db.pragma_update(None, "foreign_keys", true).unwrap();
    for version in 1..=LATEST_SCHEMA_VERSION {
        migrations::apply(&db, version, true).unwrap();
        assert_eq!(user_version(&db).unwrap(), version);
        assert_legacy_catalog(&db, version);
    }
}

#[test]
fn fresh_database_and_schema_inspection() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("nested").join("moshi-core.sqlite");
    let core = CoreDatabase::open(&path).unwrap();
    let db = core.connection();
    assert_healthy(db);
    assert_legacy_catalog(db, LATEST_SCHEMA_VERSION);
    assert_eq!(core.migration_report().from_version, 0);
    assert_eq!(
        core.migration_report().applied,
        LATEST_SCHEMA_VERSION as usize
    );
    assert_eq!(core.migration_report().backup_path, None);
    assert_eq!(scalar::<String>(db, "PRAGMA journal_mode"), "wal");
    assert_eq!(scalar::<i64>(db, "PRAGMA synchronous"), 1);
    assert_eq!(scalar::<i64>(db, "PRAGMA temp_store"), 2);
    assert_eq!(scalar::<i64>(db, "PRAGMA cache_size"), -8192);
    assert_eq!(scalar::<i64>(db, "PRAGMA busy_timeout"), 5000);
    assert_eq!(scalar::<i64>(db, "PRAGMA foreign_keys"), 1);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o077, 0);
    }
    assert!(
        schema::tables(db)
            .unwrap()
            .iter()
            .any(|name| name == "bots")
    );
    let columns = schema::columns(db, "bots").unwrap();
    assert_eq!(
        columns
            .iter()
            .find(|column| column.name == "environment")
            .unwrap()
            .default_sql
            .as_deref(),
        Some("'本机'"),
    );
    assert!(schema::columns(db, "missing')").unwrap().is_empty());
    let indexes = schema::indexes(db, "conversations").unwrap();
    assert!(indexes.iter().any(|index| {
        index.name == "conversations_one_thread_per_task" && index.partial && index.unique
    }));
    let columns = schema::index_columns(db, "bot_item_events_by_item").unwrap();
    assert_eq!(columns[0].name.as_deref(), Some("item_uid"));
    assert!(schema::triggers(db, None).unwrap().is_empty());
    db.execute_batch("CREATE TRIGGER meta_insert AFTER INSERT ON meta BEGIN SELECT 1; END;")
        .unwrap();
    assert_eq!(
        schema::triggers(db, Some("meta")).unwrap()[0].name,
        "meta_insert"
    );
    assert!(schema::triggers(db, Some("bots")).unwrap().is_empty());

    let memory = CoreDatabase::open(":memory:").unwrap();
    assert_healthy(memory.connection());
    assert_eq!(
        scalar::<String>(memory.connection(), "PRAGMA journal_mode"),
        "memory"
    );
    assert_eq!(
        memory
            .repository()
            .setting("resumeWorkOnRestart")
            .unwrap()
            .as_deref(),
        Some("true")
    );
}

#[test]
fn version_tracks_local_and_external_writes_without_changing_on_reads() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("core.sqlite");
    let db = CoreDatabase::open(&path).unwrap();
    let initial = db.content_version().unwrap();
    db.repository().set_setting("local", "true").unwrap();
    let local = db.content_version().unwrap();
    assert_ne!(initial, local);
    db.repository().setting("local").unwrap();
    assert_eq!(db.content_version().unwrap(), local);
    let external = Connection::open(&path).unwrap();
    external
        .execute("UPDATE settings SET value='false' WHERE key='local'", [])
        .unwrap();
    assert_ne!(db.content_version().unwrap(), local);
}

#[test]
fn reopen_applies_zero_migrations_and_keeps_rows() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("core.sqlite");
    let before = CoreDatabase::open(&path).unwrap();
    before
        .repository()
        .set_meta("verbatim", "保持原样\r\n")
        .unwrap();
    before
        .repository()
        .set_setting("resumeWorkOnRestart", "false")
        .unwrap();
    let rules = before.repo_rules().unwrap();
    rules.insert(&rule()).unwrap();
    drop(before);

    let after = CoreDatabase::open(&path).unwrap();
    assert_eq!(after.migration_report().from_version, LATEST_SCHEMA_VERSION);
    assert_eq!(after.migration_report().applied, 0);
    assert_eq!(after.migration_report().backup_path, None);
    assert_eq!(
        after.repository().meta("verbatim").unwrap().as_deref(),
        Some("保持原样\r\n")
    );
    assert_eq!(
        after
            .repository()
            .setting("resumeWorkOnRestart")
            .unwrap()
            .as_deref(),
        Some("false")
    );
    assert_eq!(after.repo_rules().unwrap().get("r").unwrap(), Some(rule()));
    assert!(fs::read_dir(dir.path()).unwrap().all(|entry| {
        !entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .ends_with(".bak")
    }));
}

#[test]
fn upgrades_v1_without_rewriting_legacy_records() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("core.sqlite");
    let db = snapshot(&path, 1);
    db.execute_batch(
        "INSERT INTO meta VALUES ('old', 'retained');
         INSERT INTO bots (id, name, avatar, responsibility, created_at, updated_at)
              VALUES ('b', '审查', '🦊', '  review  ', 't0', 't1');
         INSERT INTO conversations (id, kind, name, created_at, updated_at) VALUES ('c', 'direct', '聊天', 't0', 't1');
         INSERT INTO conversation_members VALUES ('c', 'b', 0);
         INSERT INTO messages (seq, id, conversation_id, client_message_id, sender, text, meta_json, created_at)
              VALUES (42, 'm', 'c', 'client', 'me', '原文', '{\"old\": true}', 't0');",
    ).unwrap();
    drop(db);

    let core = CoreDatabase::open(&path).unwrap();
    let db = core.connection();
    assert_healthy(db);
    assert_legacy_catalog(db, LATEST_SCHEMA_VERSION);
    let repo = core.repository();
    assert_eq!(repo.meta("old").unwrap().as_deref(), Some("retained"));
    assert_eq!(repo.bot("b").unwrap().unwrap().responsibility, "  review  ");
    assert_eq!(repo.conversation_members("c").unwrap(), ["b"]);
    let message = repo.message("m").unwrap().unwrap();
    assert_eq!((message.seq, message.record.text.as_str()), (42, "原文"));
    assert_eq!(message.record.meta_json.as_deref(), Some("{\"old\": true}"));
    assert_eq!(message.record.reply_to_json, None);
    assert_eq!(
        scalar::<String>(db, "SELECT text FROM bot_souls WHERE bot_id = 'b'"),
        "  review  "
    );
    assert_eq!(
        repo.setting("resumeWorkOnRestart").unwrap().as_deref(),
        Some("false")
    );

    let backup_path = dir.path().join("core.sqlite.pre-migrate-v1.bak");
    assert_eq!(
        core.migration_report().backup_path.as_deref(),
        Some(backup_path.as_path())
    );
    let backup = Connection::open(backup_path).unwrap();
    assert_eq!(user_version(&backup).unwrap(), 1);
    assert_legacy_catalog(&backup, 1);
    assert_eq!(
        scalar::<String>(&backup, "SELECT text FROM messages"),
        "原文"
    );
}

#[test]
fn upgrades_both_v13_branches() {
    for mobile in [false, true] {
        let dir = tempdir().unwrap();
        let path = dir.path().join("core.sqlite");
        let base = if mobile { 12 } else { 13 };
        let db = snapshot(&path, base);
        seed_execution(&db);
        if mobile {
            // 0.7.2/0.7.3 shipped the receipt DDL from v16 at v13.
            db.execute_batch(
                "CREATE TABLE mobile_bot_creations (
                   operation_key TEXT PRIMARY KEY, draft_hash TEXT NOT NULL,
                   bot_id TEXT NOT NULL, conversation_id TEXT NOT NULL);
                 INSERT INTO mobile_bot_creations VALUES ('key', 'hash', 'b', 'c');
                 PRAGMA user_version = 13;",
            )
            .unwrap();
        } else {
            db.execute_batch(
                "UPDATE executions SET work_items_json = '[1]', current_work_item_id = 'wi'",
            )
            .unwrap();
        }
        drop(db);
        let core = CoreDatabase::open(&path).unwrap();
        let db = core.connection();
        assert_healthy(db);
        assert_eq!(core.migration_report().from_version, 13);
        assert_eq!(
            core.migration_report().applied,
            (LATEST_SCHEMA_VERSION - base) as usize
        );
        assert_eq!(
            core.migration_report().backup_path.as_deref(),
            Some(dir.path().join("core.sqlite.pre-migrate-v13.bak").as_path()),
        );
        let receipt = db
            .query_row(
                "SELECT operation_key FROM mobile_bot_creations",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .unwrap();
        assert_eq!(receipt.as_deref(), mobile.then_some("key"));
        assert_eq!(
            scalar::<Option<String>>(db, "SELECT work_items_json FROM executions").as_deref(),
            (!mobile).then_some("[1]")
        );
        assert_eq!(
            scalar::<String>(db, "SELECT workflow FROM executions"),
            "general"
        );
        assert_eq!(scalar::<i64>(db, "SELECT queue_order FROM executions"), 10);
        assert!(schema::table_exists(db, "bot_schedules").unwrap());
    }
}

fn seed_execution(db: &Connection) {
    db.execute_batch(
        "INSERT INTO executions
         (id, bot_id, conversation_id, host_id, target, goal, state, max_rounds, deadline_at, created_at, updated_at)
         VALUES ('e', 'b', 'c', 'h', 't', 'goal', 'done', 8, 't3', 't0', 't2');",
    ).unwrap();
}

#[test]
fn upgrades_task_links_and_marks_old_completions() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("core.sqlite");
    let db = snapshot(&path, 6);
    seed_execution(&db);
    db.execute_batch(
        "UPDATE executions SET task_id = 'board-1';
         INSERT INTO executions
           (id, bot_id, conversation_id, host_id, target, goal, state, max_rounds, deadline_at,
            created_at, updated_at, task_id, linked_task_ids_json)
         VALUES ('e2', 'b', 'c', 'h', 't', 'goal', 'done', 8, 't3', 't1', 't2', 'attached', '[\"board-1\",\"board-2\"]');",
    ).unwrap();
    drop(db);
    let core = CoreDatabase::open(&path).unwrap();
    let db = core.connection();
    assert_eq!(
        scalar::<String>(db, "SELECT execution_id FROM execution_events"),
        "e"
    );
    assert_eq!(
        scalar::<String>(
            db,
            "SELECT detail_json FROM execution_events WHERE kind = 'task_completed'"
        ),
        "{\"migrated\":true}"
    );
    let at: String = scalar(
        db,
        "SELECT at FROM execution_events WHERE kind = 'task_completed'",
    );
    assert!(OffsetDateTime::parse(&at, &Rfc3339).is_ok());
    assert_eq!(
        scalar::<Option<String>>(db, "SELECT task_id FROM executions WHERE id = 'e2'"),
        None
    );
    assert_eq!(
        core.repository()
            .task_execution_id("board-1")
            .unwrap()
            .as_deref(),
        Some("e2")
    );
    assert_eq!(
        core.repository()
            .task_execution_id("board-2")
            .unwrap()
            .as_deref(),
        Some("e2")
    );
    assert_healthy(db);
}

#[test]
fn v24_rebuild_keeps_events_sessions_owners_and_their_constraints() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("core.sqlite");
    let db = snapshot(&path, 23);
    seed_execution(&db);
    db.execute_batch(
        "INSERT INTO agent_runtime_events VALUES
             (4, 'r1', 'e', 'codex', 'reply', 't0', 'reply title', NULL, '{\"data\":1}'),
             (9, 'r2', 'e', 'tmux', 'end', 't1', NULL, 'done', NULL);
         INSERT INTO agent_sessions VALUES ('c', 'b', 'h', 't', 'claude', '/p', 'session', 't0', 't1', 't2');
         INSERT INTO agent_session_owners VALUES ('session', 'c', 'b', 'h', 't', 'claude', '/p', 't0');",
    ).unwrap();
    drop(db);
    let core = CoreDatabase::open(&path).unwrap();
    let db = core.connection();
    assert_healthy(db);
    assert_eq!(
        scalar::<String>(
            db,
            "SELECT group_concat(seq) FROM (SELECT seq FROM agent_runtime_events ORDER BY seq)"
        ),
        "4,9"
    );
    assert_eq!(
        scalar::<String>(
            db,
            "SELECT data_json FROM agent_runtime_events WHERE seq = 4"
        ),
        "{\"data\":1}"
    );
    assert_eq!(
        scalar::<String>(
            db,
            "SELECT in_terminal_since FROM agent_sessions WHERE native_session_id = 'session'"
        ),
        "t2"
    );
    assert_eq!(
        scalar::<String>(
            db,
            "SELECT provider FROM agent_session_owners WHERE native_session_id = 'session'"
        ),
        "claude"
    );
    db.execute_batch(
        "INSERT INTO agent_runtime_events (id, execution_id, source, type, at) VALUES ('r3', 'e', 'deepseek', 'start', 't3');
         INSERT INTO agent_sessions
             (conversation_id, bot_id, host_id, target_session_id, provider, cwd, native_session_id, created_at, updated_at)
             VALUES ('c', 'b', 'h', 't', 'deepseek', '/p', 'new-session', 't0', 't1');
         INSERT INTO agent_session_owners VALUES ('new-session', 'c', 'b', 'h', 't', 'deepseek', '/p', 't0');",
    ).unwrap();
    assert_eq!(
        scalar::<i64>(db, "SELECT seq FROM agent_runtime_events WHERE id = 'r3'"),
        10
    );
    assert!(db.execute_batch(
        "INSERT INTO agent_session_owners VALUES ('bad', 'c', 'b', 'h', 't', 'Bad Id', '/p', 't0')",
    ).is_err());
    assert!(
        schema::indexes(db, "agent_runtime_events")
            .unwrap()
            .iter()
            .any(|i| { i.name == "agent_runtime_events_by_execution" })
    );
    db.execute("DELETE FROM executions WHERE id = 'e'", [])
        .unwrap();
    assert_eq!(
        scalar::<i64>(db, "SELECT COUNT(*) FROM agent_runtime_events"),
        0
    );
}

#[test]
fn v30_seeds_souls_and_preserves_existing_memories_and_souls_on_replay() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("core.sqlite");
    let db = snapshot(&path, 29);
    db.execute_batch(
        "INSERT INTO bots (id, name, avatar, responsibility, created_at, updated_at, archived_at) VALUES
             ('b', '小助手', '', '逐字保留', 't0', 't1', 't2'),
             ('unassigned', '通用', '', ' 等待你分配职责 ', 't0', 't1', NULL),
             ('blank', '空白', '', '', 't0', 't1', NULL);
         INSERT INTO bot_memories VALUES ('memory', 'b', '项目用 npm', 'bot', NULL, 't0', 't1');",
    ).unwrap();
    db.execute(
        "INSERT INTO bots (id, name, avatar, responsibility, created_at, updated_at) VALUES ('long', 'Long', '', ?, 't0', 't1')",
        ["界".repeat(20_001)],
    ).unwrap();
    drop(db);

    let core = CoreDatabase::open(&path).unwrap();
    let db = core.connection();
    assert_healthy(db);
    assert_eq!(
        scalar::<String>(db, "SELECT text FROM bot_souls WHERE bot_id = 'b'"),
        "逐字保留"
    );
    assert_eq!(
        scalar::<String>(db, "SELECT updated_at FROM bot_souls WHERE bot_id = 'b'"),
        "t1"
    );
    assert_eq!(
        scalar::<i64>(db, "SELECT count(*) FROM bot_souls WHERE text = ''"),
        2
    );
    assert_eq!(
        scalar::<i64>(
            db,
            "SELECT length(text) FROM bot_souls WHERE bot_id = 'long'"
        ),
        20_000
    );
    assert_eq!(
        scalar::<String>(
            db,
            "SELECT text || ':' || topic FROM bot_memories WHERE id = 'memory'"
        ),
        "项目用 npm:"
    );

    db.execute_batch(
        "UPDATE bot_souls SET text = '我的自定义灵魂' WHERE bot_id = 'b';
         UPDATE bot_memories SET topic = '项目';
         PRAGMA user_version = 29;",
    )
    .unwrap();
    drop(core);
    let replay = CoreDatabase::open(&path).unwrap();
    assert_eq!(
        scalar::<String>(
            replay.connection(),
            "SELECT text FROM bot_souls WHERE bot_id = 'b'"
        ),
        "我的自定义灵魂"
    );
    assert_eq!(
        scalar::<String>(
            replay.connection(),
            "SELECT topic FROM bot_memories WHERE id = 'memory'"
        ),
        "项目"
    );
}

#[test]
fn upgrades_look_around_and_sharing_without_enabling_or_retargeting_bots() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("core.sqlite");
    let db = snapshot(&path, 32);
    db.execute_batch(
        "INSERT INTO bots (id, name, avatar, run_host_id, created_at, updated_at)
          VALUES ('b', '小助手', 'fox', 'build', 't0', 't1');
         INSERT INTO bot_souls (bot_id, text, updated_at) VALUES ('b', '# 小助手', 't1');
         INSERT INTO conversations (id, kind, name, created_at, updated_at) VALUES ('c', 'direct', 'chat', 't0', 't1');
         INSERT INTO bot_items (uid, number, owner_bot_id, conversation_id, title, status, last_activity_at, created_at, updated_at)
          VALUES ('i', 1, 'b', 'c', '发布', 'working', 1, 1, 1);",
    ).unwrap();
    drop(db);

    let core = CoreDatabase::open(&path).unwrap();
    let db = core.connection();
    assert_healthy(db);
    assert_eq!(
        scalar::<String>(db, "SELECT run_host_id FROM bots"),
        "build"
    );
    assert_eq!(
        scalar::<String>(db, "SELECT text FROM bot_souls"),
        "# 小助手"
    );
    assert_eq!(scalar::<String>(db, "SELECT title FROM bot_items"), "发布");
    for table in [
        "bot_look_around",
        "bot_look_around_runs",
        "bot_shared_from",
        "bot_exports",
        "bot_computers",
    ] {
        assert_eq!(
            scalar::<i64>(db, &format!("SELECT count(*) FROM {table}")),
            0
        );
    }
    db.execute_batch(
        "INSERT INTO bot_look_around (bot_id, setting_json, updated_at) VALUES ('b', '{\"on\":true}', 1000);
         INSERT INTO bot_computers VALUES ('b', 'moshi-core', 't2');
         PRAGMA user_version = 32;",
    ).unwrap();
    drop(core);
    let replay = CoreDatabase::open(&path).unwrap();
    assert_eq!(
        scalar::<String>(
            replay.connection(),
            "SELECT setting_json FROM bot_look_around"
        ),
        "{\"on\":true}"
    );
    assert_eq!(
        scalar::<String>(replay.connection(), "SELECT host_id FROM bot_computers"),
        "moshi-core"
    );
}

#[test]
fn v35_rebuild_preserves_access_requests_and_v36_defaults_thread_senders() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("core.sqlite");
    let db = snapshot(&path, 34);
    db.execute_batch(
        "INSERT INTO bot_access_requests
           (id, bot_id, source, host, login, place, excerpt, held_json, state, created_at)
         VALUES ('request', 'b', 'github', 'github.com', 'alice', 'repo', 'hello', '[1]', 'waiting', 1);",
    ).unwrap();
    drop(db);
    let core = CoreDatabase::open(&path).unwrap();
    let db = core.connection();
    assert_healthy(db);
    assert_eq!(
        scalar::<String>(db, "SELECT held_json FROM bot_access_requests"),
        "[1]"
    );
    db.execute_batch(
        "INSERT INTO bot_access_requests (id, bot_id, source, host, login, place, excerpt, state, created_at)
         VALUES ('slack', 'b', 'slack', 'slack.com', 'alice', 'repo', 'hello', 'waiting', 1);
         ALTER TABLE chat_threads DROP COLUMN senders_json;
         INSERT INTO chat_threads
           (id, source, connection_id, external_id, bot_id, conversation_id, place, title, reply_json, state, created_at, updated_at)
         VALUES ('thread', 'slack', 's', 'e', 'b', 'c', 'team', 'title', '{}', 'held', 2, 3);
         PRAGMA user_version = 35;",
    ).unwrap();
    drop(core);
    let replay = CoreDatabase::open(&path).unwrap();
    assert_eq!(
        scalar::<String>(replay.connection(), "SELECT senders_json FROM chat_threads"),
        "[]"
    );
    assert_healthy(replay.connection());
}

#[test]
fn v38_removes_only_generated_role_paragraph_and_preserves_crlf() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("core.sqlite");
    let db = snapshot(&path, 37);
    let role = "review";
    let generated = "# Bot\r\n\r\nreview\r\n\r\n## How I work\r\n\r\n- Keep this.\r\n";
    let renamed = "# Renamed\n\nreview\n\n## Never\n";
    let hand_written = "# Bot\n\nreview\n\n## My notes\n";
    let multiline = "# Bot\n\nreview\nthis\n\n## Never\n";
    for (id, name, role, soul) in [
        ("generated", "\u{feff}Bot\u{00a0}", role, generated),
        ("renamed", "Bot", role, renamed),
        ("written", "Bot", role, hand_written),
        ("multiline", "Bot", "review\nthis", multiline),
    ] {
        db.execute(
            "INSERT INTO bots (id, name, avatar, responsibility, created_at, updated_at) VALUES (?, ?, '', ?, 't0', 't1')",
            params![id, name, role],
        ).unwrap();
        db.execute(
            "INSERT INTO bot_souls (bot_id, text, updated_at) VALUES (?, ?, 't2')",
            params![id, soul],
        )
        .unwrap();
    }
    drop(db);
    let core = CoreDatabase::open(&path).unwrap();
    let db = core.connection();
    assert_eq!(
        scalar::<String>(db, "SELECT text FROM bot_souls WHERE bot_id = 'generated'"),
        "# Bot\r\n\r\n## How I work\r\n\r\n- Keep this.\r\n"
    );
    assert_eq!(
        scalar::<String>(
            db,
            "SELECT updated_at FROM bot_souls WHERE bot_id = 'generated'"
        ),
        "t2"
    );
    assert_eq!(
        scalar::<String>(db, "SELECT text FROM bot_souls WHERE bot_id = 'renamed'"),
        renamed
    );
    assert_eq!(
        scalar::<String>(db, "SELECT text FROM bot_souls WHERE bot_id = 'written'"),
        hand_written
    );
    assert_eq!(
        scalar::<String>(db, "SELECT text FROM bot_souls WHERE bot_id = 'multiline'"),
        multiline
    );
}

#[test]
fn v40_keeps_generic_hooks_calls_and_provider_secret_references_on_replay() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("core.sqlite");
    let db = snapshot(&path, 39);
    let hash = "a".repeat(64);
    db.execute(
        "INSERT INTO bot_webhooks (id, bot_id, name, secret_hash, secret_set_at, created_at)
         VALUES ('old', 'b', 'existing', ?, 123, 100)",
        [&hash],
    )
    .unwrap();
    db.execute_batch(
        "INSERT INTO bot_webhook_calls (id, hook_id, received_at, state, size, preview, headers_json)
          VALUES ('call', 'old', 124, 'woke', 2, '{}', '{}');
         INSERT INTO connector_settings VALUES ('global', '{\"pollMinutes\":3}');",
    ).unwrap();
    drop(db);

    let core = CoreDatabase::open(&path).unwrap();
    let db = core.connection();
    assert_healthy(db);
    assert_legacy_catalog(db, LATEST_SCHEMA_VERSION);
    assert_eq!(
        scalar::<String>(db, "SELECT kind FROM bot_webhooks WHERE id = 'old'"),
        "generic"
    );
    assert_eq!(
        scalar::<String>(db, "SELECT secret_hash FROM bot_webhooks WHERE id = 'old'"),
        hash
    );
    assert_eq!(
        scalar::<Option<String>>(db, "SELECT secret_ref FROM bot_webhooks WHERE id = 'old'"),
        None
    );
    assert_eq!(
        scalar::<String>(db, "SELECT hook_id FROM bot_webhook_calls"),
        "old"
    );
    assert_eq!(
        core.repository()
            .connector_setting("global")
            .unwrap()
            .as_deref(),
        Some("{\"pollMinutes\":3}")
    );
    db.execute_batch(
        "INSERT INTO bot_webhooks (id, bot_id, name, kind, secret_ref, secret_hash, secret_set_at, created_at)
           VALUES ('provider', 'b', 'provider', 'github', 'keychain://provider', NULL, 1, 1);
         INSERT INTO bot_webhook_deliveries VALUES ('provider', 'd1', 2);
         PRAGMA user_version = 39;",
    ).unwrap();
    drop(core);
    let replay = CoreDatabase::open(&path).unwrap();
    let db = replay.connection();
    assert_healthy(db);
    assert_eq!(
        scalar::<Option<String>>(
            db,
            "SELECT secret_hash FROM bot_webhooks WHERE id = 'provider'"
        ),
        None
    );
    assert_eq!(
        scalar::<String>(
            db,
            "SELECT secret_ref FROM bot_webhooks WHERE id = 'provider'"
        ),
        "keychain://provider"
    );
    assert_eq!(
        scalar::<String>(db, "SELECT delivery_id FROM bot_webhook_deliveries"),
        "d1"
    );
}

#[test]
fn v41_seeds_resume_by_profile_and_honors_explicit_choices() {
    for legacy in [
        "hosts.json",
        "tasks.json",
        "workbenches.json",
        "moshi-mcp.json",
    ] {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join(legacy), "{}").unwrap();
        let core = CoreDatabase::open(dir.path().join("core.sqlite")).unwrap();
        assert_eq!(
            core.repository()
                .setting("resumeWorkOnRestart")
                .unwrap()
                .as_deref(),
            Some("false")
        );
    }

    for (choice, expected) in [
        (None, "false"),
        (Some("true"), "true"),
        (Some("false"), "false"),
    ] {
        let dir = tempdir().unwrap();
        let path = dir.path().join("core.sqlite");
        let db = snapshot(&path, 40);
        if let Some(choice) = choice {
            db.execute(
                "INSERT INTO settings VALUES ('resumeWorkOnRestart', ?)",
                [choice],
            )
            .unwrap();
        }
        drop(db);
        let core = CoreDatabase::open(&path).unwrap();
        assert_eq!(
            core.repository()
                .setting("resumeWorkOnRestart")
                .unwrap()
                .as_deref(),
            Some(expected)
        );
        assert!(schema::column_exists(core.connection(), "bots", "rules_json").unwrap());
    }
}

#[test]
fn v43_preserves_legacy_rows_and_turn_audits_on_replay() {
    let db = Connection::open_in_memory().unwrap();
    apply_steps(&db, 42);
    seed_execution(&db);
    db.execute_batch(
        "UPDATE executions SET state = 'waiting_user', waiting_for = 'plan';
         INSERT INTO conversations (id, kind, name, created_at, updated_at)
             VALUES ('c', 'direct', 'chat', 't0', 't1');
         INSERT INTO messages (id, conversation_id, sender, text, created_at)
             VALUES ('m', 'c', 'me', 'hello', 't0');
         INSERT INTO bot_schedules (id, conversation_id, name, prompt, kind, created_at, updated_at)
             VALUES ('s', 'c', 'daily', 'run', 'daily', 't0', 't1');
         INSERT INTO agent_sessions (conversation_id, bot_id, host_id, target_session_id,
             provider, cwd, native_session_id, created_at, updated_at)
             VALUES ('c', 'b', 'h', 't', 'claude', '/p', 'session', 't0', 't1');",
    )
    .unwrap();

    migrations::apply(&db, 43, false).unwrap();
    assert_legacy_catalog(&db, 43);
    assert!(scalar::<bool>(
        &db,
        "SELECT mode = 'supervised' AND state = 'waiting_user' AND waiting_for = 'plan'
            AND run_kind = 'legacy_supervised' AND requires_user_decision = 0 FROM executions"
    ));
    assert!(scalar::<bool>(
        &db,
        "SELECT last_delivered_seq = 0 AND last_completed_seq = 0 AND context_boundary_seq = 0
            AND retention_generation = 1 AND preamble_revision IS NULL FROM agent_sessions"
    ));
    assert!(scalar::<bool>(
        &db,
        "SELECT reset_policy = 'conversation' AND breaker_state = 'closed'
            AND breaker_epoch = 0 AND active_lease_id IS NULL FROM bot_schedules"
    ));
    assert_eq!(
        scalar::<String>(&db, "SELECT session_slot FROM messages"),
        "workspace"
    );

    db.execute_batch(
        "INSERT INTO turn_runs (turn_id, execution_id, session_id, effective_provider,
             acceptance_state, status, started_at) VALUES
             ('t1', 'e', 'session', 'claude', 'completed', 'completed', 1),
             ('t2', 'e', 'session', 'claude', 'sent_unknown', 'unknown', 2);
         INSERT INTO turn_security_contexts (turn_id, session_id, principal_id, principal_kind,
             session_slot, source, bot_id, conversation_id, allowed_tools_json, readable_scopes_json, created_at)
             VALUES ('t1', 'session', 'p', 'owner', 'workspace', 'chat', 'b', 'c', '[]', '[]', 1);",
    ).unwrap();
    migrations::apply(&db, 43, false).unwrap();
    assert_legacy_catalog(&db, 43);
    assert_eq!(scalar::<i64>(&db, "SELECT count(*) FROM turn_runs"), 2);
    db.execute("DELETE FROM executions WHERE id = 'e'", [])
        .unwrap();
    assert_eq!(scalar::<i64>(&db, "SELECT count(*) FROM turn_runs"), 0);
    assert_eq!(
        scalar::<String>(&db, "SELECT turn_id FROM turn_security_contexts"),
        "t1"
    );
    assert_healthy_at(&db, 43);
}

#[test]
fn v43_leases_reserve_key_and_host_path_until_released() {
    let core = CoreDatabase::open_in_memory().unwrap();
    let db = core.connection();
    let lease = |id: &str, key: &str, host: &str, root: &str, state: &str| {
        db.execute(
            "INSERT INTO workspace_leases (lease_id, lease_key, owner_kind, owner_id, host_identity,
                repo_common_dir, source_cwd, checkout_root, git_admin_dir, lease_nonce, initial_branch,
                original_base_oid, comparison_base_oid, state, created_at, updated_at)
             VALUES (?, ?, 'conversation', 'c', ?, '/repo', '/src', ?, '/git', 'nonce', 'main',
                'base', 'base', ?, 1, 1)",
            params![id, key, host, root, state],
        )
    };
    lease("a", "key", "h", "/p", "quarantined").unwrap();
    assert!(lease("b", "key", "other", "/q", "active").is_err());
    assert!(lease("b", "other", "h", "/p", "provisioning").is_err());
    lease("c", "other", "other", "/p", "active").unwrap();
    db.execute(
        "UPDATE workspace_leases SET state = 'released' WHERE lease_id = 'a'",
        [],
    )
    .unwrap();
    lease("b", "key", "h", "/p", "provisioning").unwrap();
    assert_healthy(db);
}

#[test]
fn v44_replays_without_rewriting_items_budgets_or_waits() {
    let db = Connection::open_in_memory().unwrap();
    apply_steps(&db, 43);
    db.execute_batch(
        "INSERT INTO bot_items (uid, number, owner_bot_id, conversation_id, title, status,
            version, last_activity_at, created_at, updated_at)
         VALUES ('i', 1, 'b', 'c', 'existing', 'waiting', 7, 1, 1, 1);",
    )
    .unwrap();
    let previous = schema::objects(&db).unwrap();
    migrations::apply(&db, 44, false).unwrap();
    let current = schema::objects(&db).unwrap();
    // Numbered migrations alone must match Node SQLite without excluding any objects.
    assert_eq!(digest_objects(&current), legacy_schema("44"));
    assert!(previous.iter().all(|object| current.contains(object)));
    assert!(scalar::<bool>(
        &db,
        "SELECT title = 'existing' AND status = 'waiting' AND version = 7 FROM bot_items"
    ));

    db.execute_batch(
        "INSERT INTO bot_action_budgets (id, root_kind, root_id, updated_at) VALUES ('budget', 'item', 'i', 1);
         INSERT INTO channel_inbox (id, dedupe_key, source, external_key, actor_json, payload_json,
             state, received_at, updated_at) VALUES ('wake', 'key', 'event', 'event', '{}', '{}', 'accepted', 1, 1);
         INSERT INTO bot_waits (id, bot_id, conversation_id, item_uid, budget_id, trigger_kind,
             prompt, reply_place_json, state, created_at, updated_at)
             VALUES ('w1', 'b', 'c', 'i', 'budget', 'event', 'follow up', '{}', 'armed', 1, 1);",
    ).unwrap();
    assert_constraint(
        &db,
        "INSERT INTO bot_action_budgets (id, root_kind, root_id, updated_at) VALUES ('b2', 'item', 'i', 1)",
        SQLITE_CONSTRAINT_UNIQUE,
    );
    assert_constraint(
        &db,
        "DELETE FROM bot_action_budgets",
        SQLITE_CONSTRAINT_FOREIGNKEY,
    );
    let rearm =
        "INSERT INTO bot_waits (id, bot_id, conversation_id, item_uid, budget_id, trigger_kind,
        prompt, reply_place_json, state, created_at, updated_at)
        VALUES ('w2', 'b', 'c', 'i', 'budget', 'event', 'follow up', '{}', 'armed', 2, 2)";
    assert_constraint(&db, rearm, SQLITE_CONSTRAINT_UNIQUE);
    db.execute_batch(
        "UPDATE bot_waits SET state = 'fired', wake_delivery_id = 'wake';
         UPDATE bot_action_budgets SET used_turns = 3;",
    )
    .unwrap();
    db.execute(rearm, []).unwrap();
    assert_constraint(
        &db,
        "UPDATE bot_waits SET wake_delivery_id = 'wake' WHERE id = 'w2'",
        SQLITE_CONSTRAINT_UNIQUE,
    );

    db.pragma_update(None, "user_version", 43).unwrap();
    migrations::apply(&db, 44, false).unwrap();
    assert_eq!(schema::objects(&db).unwrap(), current);
    assert!(scalar::<bool>(
        &db,
        "SELECT max_turns = 20 AND used_turns = 3 AND max_fix_attempts = 2
             AND used_fix_attempts = 0 AND state = 'open' FROM bot_action_budgets"
    ));
    assert_eq!(scalar::<i64>(&db, "SELECT count(*) FROM bot_waits"), 2);
    assert!(scalar::<bool>(
        &db,
        "SELECT state = 'fired' AND wake_delivery_id = 'wake' FROM bot_waits WHERE id = 'w1'"
    ));
    db.execute("DELETE FROM channel_inbox", []).unwrap();
    assert!(scalar::<bool>(
        &db,
        "SELECT wake_delivery_id IS NULL FROM bot_waits WHERE id = 'w1'"
    ));
    db.execute("DELETE FROM bot_items", []).unwrap();
    assert_eq!(scalar::<i64>(&db, "SELECT count(*) FROM bot_waits"), 0);
    assert_healthy_at(&db, 44);
}

#[test]
fn v44_deduplicates_deliveries_and_scopes_receipts_to_the_platform() {
    let core = CoreDatabase::open_in_memory().unwrap();
    let db = core.connection();
    db.execute_batch(
        "INSERT INTO channel_inbox (id, dedupe_key, source, external_key, actor_json, payload_json,
             state, received_at, updated_at) VALUES ('in', 'key', 'webhook', 'e', '{}', '{}', 'received', 1, 1);
         INSERT INTO channel_outbox (id, operation_key, action_kind, target_snapshot_json,
             payload_json, content_sha256, state, created_at, updated_at)
             VALUES ('out', 'op', 'reply', '{}', '{}', 'hash', 'pending', 1, 1);
         INSERT INTO delivery_receipts (id, outbox_id, platform, external_message_id, outcome, recorded_at)
             VALUES ('r1', 'out', 'github', '1', 'confirmed', 1),
                    ('r2', 'out', 'gitlab', '1', 'confirmed', 1),
                    ('r3', 'out', 'github', NULL, 'unconfirmed', 1),
                    ('r4', 'out', 'github', NULL, 'unconfirmed', 1);",
    ).unwrap();
    for sql in [
        "INSERT INTO channel_inbox (id, dedupe_key, source, external_key, actor_json, payload_json,
            state, received_at, updated_at) VALUES ('in2', 'key', 'webhook', 'e', '{}', '{}', 'received', 1, 1)",
        "INSERT INTO channel_outbox (id, operation_key, action_kind, target_snapshot_json,
            payload_json, content_sha256, state, created_at, updated_at)
            VALUES ('out2', 'op', 'reply', '{}', '{}', 'hash', 'pending', 1, 1)",
        "UPDATE delivery_receipts SET platform = 'github' WHERE id = 'r2'",
    ] {
        assert_constraint(db, sql, SQLITE_CONSTRAINT_UNIQUE);
    }
    for sql in [
        "UPDATE channel_inbox SET state = 'pending'",
        "UPDATE channel_outbox SET action_kind = 'send'",
        "UPDATE delivery_receipts SET outcome = 'failed'",
    ] {
        assert_constraint(db, sql, SQLITE_CONSTRAINT_CHECK);
    }
    db.execute("DELETE FROM channel_outbox", []).unwrap();
    assert_eq!(
        scalar::<i64>(db, "SELECT count(*) FROM delivery_receipts"),
        0
    );
    assert_healthy(db);
}

#[test]
fn v44_keeps_tasks_and_workers_independent_of_item_lifetime() {
    let core = CoreDatabase::open_in_memory().unwrap();
    let db = core.connection();
    seed_execution(db);
    db.execute_batch(
        "INSERT INTO bot_items (uid, number, owner_bot_id, conversation_id, title, status,
             last_activity_at, created_at, updated_at) VALUES ('i', 1, 'b', 'c', 'work', 'working', 1, 1, 1);
         INSERT INTO bot_action_budgets (id, root_kind, root_id, updated_at) VALUES ('budget', 'task', 't', 1);
         INSERT INTO task_runs (task_run_id, execution_id, bot_id, conversation_id, session_id, item_uid,
             root_budget_id, state, created_at, updated_at)
             VALUES ('t', 'e', 'b', 'c', 's', 'i', 'budget', 'waiting_connector', 1, 1);
         INSERT INTO pending_connector_intents (offer_id, principal_id, bot_id, conversation_id, source_message_id,
             source_link_index, provider, instance_id, subject_key, requested_scopes_json, state, expires_at, created_at, updated_at)
             VALUES ('o', 'p', 'b', 'c', 'm', 0, 'gitlab', 'host', 'repo', '[]', 'pending', 2, 1, 1);
         INSERT INTO worker_jobs (job_id, operation_id, parent_turn_id, parent_conversation_id, bot_id, item_uid,
             budget_id, repo_cwd, prompt, state, created_at, updated_at)
             VALUES ('j', 'op', 'turn', 'c', 'b', 'i', 'budget', '/repo', 'run', 'requested', 1, 1);
         INSERT INTO worker_attempts (attempt_id, job_id, attempt_number, host_id, state, started_at)
             VALUES ('a', 'j', 1, 'h', 'failed', 1), ('b', 'j', 2, 'h', 'running', 2);",
    ).unwrap();
    for sql in [
        "UPDATE task_runs SET state = 'done'",
        "UPDATE task_runs SET verification_status = 'accepted'",
        "UPDATE task_runs SET review_status = 'failed'",
        "UPDATE task_runs SET settlement_state = 'pending'",
        "UPDATE pending_connector_intents SET provider = 'other'",
        "UPDATE pending_connector_intents SET state = 'accepted'",
        "UPDATE worker_jobs SET state = 'ready'",
        "UPDATE worker_attempts SET state = 'assigned'",
    ] {
        assert_constraint(db, sql, SQLITE_CONSTRAINT_CHECK);
    }
    assert_constraint(
        db,
        "UPDATE worker_jobs SET lease_id = 'missing'",
        SQLITE_CONSTRAINT_FOREIGNKEY,
    );
    assert_constraint(
        db,
        "UPDATE worker_attempts SET attempt_number = 1 WHERE attempt_id = 'b'",
        SQLITE_CONSTRAINT_UNIQUE,
    );
    db.execute("DELETE FROM bot_items", []).unwrap();
    assert!(scalar::<bool>(
        db,
        "SELECT item_uid IS NULL AND settlement_state = 'none' FROM task_runs"
    ));
    assert!(scalar::<bool>(
        db,
        "SELECT item_uid IS NULL AND host_id = 'moshi-core' FROM worker_jobs"
    ));
    db.execute_batch("DELETE FROM executions; DELETE FROM worker_jobs;")
        .unwrap();
    assert_eq!(scalar::<i64>(db, "SELECT count(*) FROM task_runs"), 0);
    assert_eq!(scalar::<i64>(db, "SELECT count(*) FROM worker_attempts"), 0);
    assert_healthy(db);
}

#[test]
fn migration_failure_restores_original_version_and_preserves_wal_snapshot() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("core.sqlite");
    let db = snapshot(&path, 23);
    db.pragma_update(None, "journal_mode", "WAL").unwrap();
    db.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
    db.execute_batch(
        "INSERT INTO meta VALUES ('keep', 'committed to WAL');
         CREATE TABLE bot_items (fixture TEXT NOT NULL);
         INSERT INTO bot_items VALUES ('conflict');",
    )
    .unwrap();
    let error = CoreDatabase::open(&path).unwrap_err();
    let expected_path = dir.path().join("core.sqlite.pre-migrate-v23.bak");
    match error {
        CoreDbError::Migration {
            from,
            version,
            backup_path,
            source,
        } => {
            assert_eq!((from, version), (23, 29));
            assert_eq!(backup_path, Some(expected_path.clone()));
            assert!(source.to_string().contains("bot_items already exists"));
        }
        error => panic!("unexpected error: {error}"),
    }

    assert_eq!(user_version(&db).unwrap(), 23);
    assert!(!schema::column_exists(&db, "conversations", "workspace_json").unwrap());
    assert!(!schema::table_exists(&db, "bot_memories").unwrap());
    assert_eq!(
        scalar::<String>(&db, "SELECT fixture FROM bot_items"),
        "conflict"
    );
    let backup = Connection::open(&expected_path).unwrap();
    assert_eq!(user_version(&backup).unwrap(), 23);
    assert_eq!(
        scalar::<String>(&backup, "SELECT value FROM meta"),
        "committed to WAL"
    );
    assert!(!schema::table_exists(&backup, "bot_memories").unwrap());
    assert_eq!(schema::integrity_check(&backup).unwrap(), ["ok"]);
    drop(backup);

    db.execute_batch("DROP TABLE bot_items; INSERT INTO meta VALUES ('retry', 'new snapshot');")
        .unwrap();
    let upgraded = CoreDatabase::open(&path).unwrap();
    assert_healthy(upgraded.connection());
    let backup = Connection::open(&expected_path).unwrap();
    assert_eq!(user_version(&backup).unwrap(), 23);
    assert_eq!(
        scalar::<String>(&backup, "SELECT value FROM meta WHERE key = 'retry'"),
        "new snapshot"
    );
}

#[test]
fn file_backed_upgrade_publishes_a_readable_pre_migration_backup() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("core.sqlite");
    let previous = LATEST_SCHEMA_VERSION - 1;
    let db = snapshot(&path, previous);
    db.execute("INSERT INTO meta VALUES ('keep', 'value')", [])
        .unwrap();
    drop(db);

    let upgraded = CoreDatabase::open(&path).unwrap();
    assert_eq!(upgraded.migration_report().applied, 1);
    assert_healthy(upgraded.connection());

    let backup_path = upgraded.migration_report().backup_path.as_ref().unwrap();
    let backup =
        Connection::open_with_flags(backup_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .unwrap();
    assert_eq!(user_version(&backup).unwrap(), previous);
    assert_eq!(
        scalar::<String>(&backup, "SELECT value FROM meta WHERE key = 'keep'"),
        "value"
    );
    assert_eq!(schema::integrity_check(&backup).unwrap(), ["ok"]);
}

#[test]
fn backup_failure_prevents_any_migration() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("core.sqlite");
    let db = snapshot(&path, 1);
    db.execute("INSERT INTO meta VALUES ('keep', 'value')", [])
        .unwrap();
    drop(db);

    let destination = dir.path().join("core.sqlite.pre-migrate-v1.bak");
    fs::create_dir(&destination).unwrap();
    let before = fs::read(&path).unwrap();
    assert!(matches!(
        CoreDatabase::open(&path),
        Err(CoreDbError::Backup { path, .. }) if path == destination
    ));
    assert_eq!(fs::read(&path).unwrap(), before);
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
}

#[test]
fn concurrent_upgrades_publish_one_backup() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("core.sqlite");
    let db = snapshot(&path, 1);
    db.pragma_update(None, "journal_mode", "WAL").unwrap();
    db.execute("INSERT INTO meta VALUES ('keep', 'value')", [])
        .unwrap();
    drop(db);

    let barrier = std::sync::Barrier::new(2);
    let mut applied = std::thread::scope(|scope| {
        let open = || {
            barrier.wait();
            let core = CoreDatabase::open(&path).unwrap();
            assert_eq!(
                core.repository().meta("keep").unwrap().as_deref(),
                Some("value")
            );
            core.migration_report().applied
        };
        let first = scope.spawn(open);
        let second = scope.spawn(open);
        [first.join().unwrap(), second.join().unwrap()]
    });
    applied.sort_unstable();
    assert_eq!(applied, [0, (LATEST_SCHEMA_VERSION - 1) as usize]);
    let backup = Connection::open(dir.path().join("core.sqlite.pre-migrate-v1.bak")).unwrap();
    assert_eq!(user_version(&backup).unwrap(), 1);
    assert_eq!(scalar::<String>(&backup, "SELECT value FROM meta"), "value");
}

#[test]
fn future_version_is_refused_without_writing_bytes() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("core.sqlite");
    let db = Connection::open(&path).unwrap();
    db.execute_batch(
        "PRAGMA journal_mode = DELETE;
         CREATE TABLE future_data (text TEXT);
         INSERT INTO future_data VALUES ('keep me');",
    )
    .unwrap();
    let future = LATEST_SCHEMA_VERSION + 1;
    db.pragma_update(None, "user_version", future).unwrap();
    drop(db);

    let before = fs::read(&path).unwrap();
    assert!(matches!(
        CoreDatabase::open(&path),
        Err(CoreDbError::UnsupportedFutureVersion { found, max_supported })
            if found == future && max_supported == LATEST_SCHEMA_VERSION
    ));
    assert_eq!(fs::read(&path).unwrap(), before);
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}

#[test]
fn future_version_committed_to_wal_is_also_refused() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("core.sqlite");
    let db = snapshot(&path, LATEST_SCHEMA_VERSION);
    db.pragma_update(None, "journal_mode", "WAL").unwrap();
    db.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
    db.pragma_update(None, "user_version", LATEST_SCHEMA_VERSION + 1)
        .unwrap();
    let wal = dir.path().join("core.sqlite-wal");
    let bytes = fs::read(&path).unwrap();
    let wal_bytes = fs::read(&wal).unwrap();
    assert!(matches!(
        CoreDatabase::open(&path),
        Err(CoreDbError::UnsupportedFutureVersion { .. })
    ));
    assert_eq!(fs::read(&path).unwrap(), bytes);
    assert_eq!(fs::read(&wal).unwrap(), wal_bytes);

    drop(db);
    let checkpointed = fs::read(&path).unwrap();
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    assert!(matches!(
        CoreDatabase::open(&path),
        Err(CoreDbError::UnsupportedFutureVersion { .. })
    ));
    assert_eq!(fs::read(&path).unwrap(), checkpointed);
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}

#[test]
fn active_wal_version_takes_precedence_over_the_checkpointed_header() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("core.sqlite");
    let db = snapshot(&path, LATEST_SCHEMA_VERSION);
    db.pragma_update(None, "journal_mode", "WAL").unwrap();
    db.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
    db.pragma_update(None, "user_version", LATEST_SCHEMA_VERSION + 1)
        .unwrap();
    db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)").unwrap();
    db.pragma_update(None, "user_version", LATEST_SCHEMA_VERSION)
        .unwrap();

    let core = CoreDatabase::open(&path).unwrap();
    assert_eq!(core.migration_report().applied, 0);
    assert_eq!(
        user_version(core.connection()).unwrap(),
        LATEST_SCHEMA_VERSION
    );
}

fn rule() -> RepoRule {
    RepoRule {
        id: "r".into(),
        bot_id: "b".into(),
        conversation_id: "c".into(),
        source: "github".into(),
        host: "github.com".into(),
        repo: "owner/project".into(),
        triggers_json: r#"["opened", "mention"]"#.into(),
        target_branch: None,
        auto_reply: false,
        enabled: true,
        last_checked_at: None,
        last_error: None,
        created_at: TIME.into(),
        updated_at: TIME.into(),
    }
}

#[test]
fn rule_lists_keep_creation_order_with_and_without_a_bot_filter() {
    let core = CoreDatabase::open_in_memory().unwrap();
    let rules = core.repo_rules().unwrap();
    for (id, bot, created) in [("z", "b", "2"), ("x", "a", "1"), ("y", "b", "2")] {
        rules
            .insert(&RepoRule {
                id: id.into(),
                bot_id: bot.into(),
                created_at: created.into(),
                ..rule()
            })
            .unwrap();
    }
    let ids = |bot| {
        rules
            .list(bot)
            .unwrap()
            .into_iter()
            .map(|rule| rule.id)
            .collect::<Vec<_>>()
    };
    assert_eq!(ids(Some("b")), ["z", "y"]);
    assert_eq!(ids(None), ["x", "z", "y"]);
    assert!(ids(Some("missing")).is_empty());
}

#[test]
fn repo_rule_initializer_matches_legacy_schema_and_preserves_oldest_pending_event() {
    let core = CoreDatabase::open_in_memory().unwrap();
    let db = core.connection();
    assert!(!schema::table_exists(db, "repo_watch_rules").unwrap());
    core.repo_rules().unwrap().insert(&rule()).unwrap();
    assert_eq!(catalog_digest(db), legacy_schema("repo_rules"));
    db.execute_batch(
        "INSERT INTO repo_rule_seen_events VALUES
            ('r', 'opened:42:first', 42, 'first'), ('r', 'opened:42:second', 42, 'second');
         INSERT INTO repo_rule_pending_events (id, rule_id, dedupe_key, payload_json) VALUES
            ('first', 'r', 'opened:42:first', '{\"trigger\":\"opened\",\"dedupeKey\":\"opened:42:first\"}'),
            ('second', 'r', 'opened:42:second', '{\"trigger\":\"opened\",\"dedupeKey\":\"opened:42:second\"}');",
    ).unwrap();

    for _ in 0..2 {
        let store = core.repo_rules().unwrap();
        assert_eq!(store.list(Some("b")).unwrap(), [rule()]);
        assert_eq!(
            scalar::<String>(
                db,
                "SELECT head_sha FROM repo_rule_seen_events WHERE dedupe_key = 'opened:42'"
            ),
            "first"
        );
        assert_eq!(
            scalar::<String>(
                db,
                "SELECT id FROM repo_rule_pending_events WHERE dedupe_key = 'opened:42'"
            ),
            "first"
        );
        assert_eq!(
            scalar::<String>(
                db,
                "SELECT json_extract(payload_json, '$.dedupeKey') FROM repo_rule_pending_events"
            ),
            "opened:42"
        );
        assert_eq!(
            scalar::<i64>(db, "SELECT count(*) FROM repo_rule_pending_events"),
            1
        );
    }
    let store = core.repo_rules().unwrap();
    let mut edited = rule();
    edited.triggers_json = r#"["mention"]"#.into();
    assert!(store.update(&edited).unwrap());
    assert_eq!(
        scalar::<i64>(db, "SELECT count(*) FROM repo_rule_pending_events"),
        0
    );
    assert_eq!(
        scalar::<i64>(db, "SELECT count(*) FROM repo_rule_seen_events"),
        3
    );
    assert!(store.delete("r").unwrap());
    assert_eq!(
        scalar::<i64>(db, "SELECT count(*) FROM repo_rule_seen_events"),
        0
    );
    assert_eq!(user_version(db).unwrap(), LATEST_SCHEMA_VERSION);
}

#[test]
fn repository_helpers_use_the_core_tables_and_preserve_existing_fields() {
    let mut core = CoreDatabase::open_in_memory().unwrap();
    let bot = Bot {
        id: "b".into(),
        name: "Bot".into(),
        avatar: "🦊".into(),
        avatar_kind: "emoji".into(),
        responsibility: "Review changes".into(),
        created_at: TIME.into(),
        updated_at: TIME.into(),
        archived_at: None,
    };
    let conversation = Conversation {
        id: "c".into(),
        kind: "direct".into(),
        name: "Review".into(),
        lead_bot_id: Some(bot.id.clone()),
        parent_id: None,
        task_id: None,
        created_at: TIME.into(),
        updated_at: TIME.into(),
        archived_at: None,
    };
    core.transaction(|tx| {
        let repo = crate::CoreRepository::new(tx);
        repo.put_bot(&bot)?;
        repo.put_conversation(&conversation)?;
        repo.put_conversation_member("c", "b", 0)?;
        let savepoint = tx.savepoint()?;
        let inner = crate::CoreRepository::new(&savepoint);
        inner.set_meta("rolled back", "yes")?;
        Ok(())
    })
    .unwrap();
    let repo = core.repository();
    assert_eq!(repo.bot("b").unwrap().unwrap(), bot);
    assert_eq!(repo.conversation("c").unwrap().unwrap(), conversation);
    assert_eq!(repo.conversation_members("c").unwrap(), ["b"]);
    assert_eq!(repo.meta("rolled back").unwrap(), None);
    let mut message = NewMessage {
        id: "m".into(),
        conversation_id: "c".into(),
        client_message_id: Some("client".into()),
        sender: "me".into(),
        sender_bot_id: None,
        text: "检查".into(),
        meta_json: Some("{ \"a\": 1 }".into()),
        reply_to_json: None,
        created_at: TIME.into(),
    };
    assert_eq!(repo.insert_message(&message).unwrap(), Some(1));
    assert_eq!(repo.insert_message(&message).unwrap(), None);
    message.id = format!("msg-{}", Uuid::new_v4());
    message.client_message_id = None;
    assert_eq!(repo.insert_message(&message).unwrap(), Some(2));
    assert_eq!(repo.messages_after("c", 1, 1).unwrap()[0].record, message);

    let execution = Execution {
        id: "e".into(),
        bot_id: "b".into(),
        conversation_id: "c".into(),
        host_id: "host".into(),
        target: "session".into(),
        goal: "Review".into(),
        state: "queued".into(),
        queue_order: 10,
        max_rounds: 8,
        deadline_at: TIME.into(),
        created_at: TIME.into(),
        updated_at: TIME.into(),
    };
    repo.insert_execution(&execution).unwrap();
    assert_eq!(repo.execution("e").unwrap().unwrap(), execution);
    assert!(
        repo.transition_execution("e", "queued", "running", TIME)
            .unwrap()
    );
    assert!(
        !repo
            .transition_execution("e", "queued", "finished", TIME)
            .unwrap()
    );
    repo.link_task("task", "e").unwrap();
    assert_eq!(
        repo.task_execution_id("task").unwrap().as_deref(),
        Some("e")
    );
    assert!(repo.unlink_task("task").unwrap());
    assert!(repo.link_task("missing", "nonexistent").is_err());

    let mut schedule = Schedule {
        id: "s".into(),
        conversation_id: "c".into(),
        name: "Schedule".into(),
        prompt: "Review".into(),
        kind: "daily".into(),
        local_time: Some("09:00".into()),
        time_zone: "Asia/Shanghai".into(),
        interval_minutes: None,
        enabled: true,
        next_run_at: None,
        created_at: TIME.into(),
        updated_at: TIME.into(),
    };
    repo.put_schedule(&schedule).unwrap();
    let db = core.connection();
    db.execute_batch("UPDATE bot_schedules SET retry_limit = 7, last_run_key = 'today'")
        .unwrap();
    schedule.name = "Rename".into();
    repo.put_schedule(&schedule).unwrap();
    assert_eq!(repo.schedule("s").unwrap().unwrap(), schedule);
    assert_eq!(
        scalar::<i64>(db, "SELECT retry_limit FROM bot_schedules"),
        7
    );
    assert_eq!(
        scalar::<String>(db, "SELECT last_run_key FROM bot_schedules"),
        "today"
    );
    repo.set_connector_setting("global", "{}").unwrap();
    repo.set_bot_connector_settings("b", "{\"forge\":true}", 123)
        .unwrap();
    assert_eq!(
        repo.connector_setting("global").unwrap().as_deref(),
        Some("{}")
    );
    assert_eq!(
        repo.bot_connector_settings("b").unwrap(),
        Some(("{\"forge\":true}".into(), 123))
    );
    assert_healthy(db);
}
