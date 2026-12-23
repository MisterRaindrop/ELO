use std::{
    fs,
    io::{Read, Write},
};

use elo_knowledge::{
    rawfiles::{self, RawRecord, RecordSource},
    store::{self, CursorRow, DocumentFilter, RawStore, RecordIndexRow, SessionFilter},
};
use flate2::{Compression, read::GzDecoder, write::GzEncoder};
use tempfile::tempdir;

const ID: &str = "legacy/claude/3f0c9a52-8a1e-4c55-9d0b-1f2e3d4c5b6a";
const SOURCE: &str = "/legacy/.claude/projects/-repo/session.jsonl";

fn decode(bytes: &[u8]) -> Vec<u8> {
    let mut output = Vec::new();
    GzDecoder::new(bytes).read_to_end(&mut output).unwrap();
    output
}

#[test]
fn opens_the_original_node_sqlite_database_and_streams_its_gzip() {
    let dir = tempdir().unwrap();
    let index = dir.path().join("index.sqlite");
    fs::write(
        &index,
        decode(include_bytes!("fixtures/legacy-index.sqlite.gz")),
    )
    .unwrap();
    let mut database = RawStore::open(&index).unwrap();
    let db = database.connection();
    assert_eq!(
        db.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
            .unwrap(),
        3
    );
    assert_eq!(
        store::get_meta(db, "fixture").unwrap().as_deref(),
        Some("created-by-legacy-node-store")
    );
    let session = store::session(db, ID, Some("legacy"), None)
        .unwrap()
        .unwrap();
    assert_eq!(session.raw_members, 2);
    assert_eq!(session.record_count, 2);
    let gzip = dir.path().join(session.raw_path);
    fs::create_dir_all(gzip.parent().unwrap()).unwrap();
    fs::write(&gzip, include_bytes!("fixtures/legacy-transcript.jsonl.gz")).unwrap();
    let expected: Vec<RawRecord> =
        serde_json::from_str(include_str!("fixtures/legacy-records.json")).unwrap();
    assert_eq!(
        rawfiles::iter_records(&gzip, Some(session.raw_bytes))
            .unwrap()
            .collect::<elo_knowledge::Result<Vec<_>>>()
            .unwrap(),
        expected
    );
    let cursor = store::cursor(db, "legacy", SOURCE).unwrap().unwrap();
    assert!(cursor.context_json.as_deref().unwrap().contains("call-1"));
    let (docs, total) = store::documents(
        db,
        &DocumentFilter {
            owned_only: true,
            host_id: Some("legacy".into()),
            ..DocumentFilter::default()
        },
        Some(ID),
        None,
    )
    .unwrap();
    assert_eq!(total, 1);
    assert_eq!(docs[0].row.name, "handoff.md");
    assert_eq!(
        docs[0].session_title.as_deref(),
        Some("Legacy build result")
    );
    let filter = SessionFilter::default();
    for (term, index) in [
        ("编译成功", 0),
        ("编译", 0),
        ("CARGO", 0),
        ("🦀", 0),
        ("cargo 🦀", 0),
        ("100%", 1),
        ("\"quoted", 1),
        ("%", 1),
    ] {
        let hits =
            store::search(db, term, &filter).unwrap_or_else(|error| panic!("{term}: {error}"));
        assert!(
            hits.iter().any(|hit| hit.record_index == Some(index)),
            "{term}: {hits:?}"
        );
    }
    let hit = store::search(db, "legacy build", &filter).unwrap();
    assert!(hit[0].in_summary);
    assert!(hit[0].snippet.contains("【"));
    assert!(
        store::search(
            db,
            "cargo",
            &SessionFilter {
                host_id: Some("other".into()),
                ..filter.clone()
            }
        )
        .unwrap()
        .is_empty()
    );
    assert!(
        store::search(
            db,
            "cargo",
            &SessionFilter {
                min_raw_at: Some(session.started_at.unwrap() + 1),
                ..filter
            }
        )
        .unwrap()
        .is_empty()
    );

    // The downgrade trigger invalidates parser state when the old writer changes its offset.
    db.execute("UPDATE cursors SET offset=12 WHERE path=?1", [SOURCE])
        .unwrap();
    assert!(
        store::cursor(db, "legacy", SOURCE)
            .unwrap()
            .unwrap()
            .context_json
            .is_none()
    );
    database
        .transaction(|tx| {
            store::save_cursor(tx, &cursor)?;
            store::delete_records(tx, ID)?;
            Ok(())
        })
        .unwrap();
    assert!(
        store::search(database.connection(), "编译", &SessionFilter::default())
            .unwrap()
            .is_empty()
    );
    assert!(
        store::cursor(database.connection(), "legacy", SOURCE)
            .unwrap()
            .unwrap()
            .context_json
            .is_some()
    );
}

#[test]
fn upgrades_pre_v2_schema_and_preserves_ownership_and_pending_flags() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("index.sqlite");
    let db = rusqlite::Connection::open(&path).unwrap();
    let legacy = include_str!("../src/schema.sql")
        .replace("  needs_draft INTEGER NOT NULL DEFAULT 0,\n", "")
        .replace("  source_host_id TEXT,\n", "")
        .replace("  origin TEXT NOT NULL DEFAULT 'collected',\n", "");
    db.execute_batch(&legacy).unwrap();
    db.execute("INSERT INTO sessions(id,host_id,agent,agent_session_id,raw_path,needs_summary,summary_failures)
        VALUES('id','legacy','claude','id','raw/id',1,24)",[]).unwrap();
    db.execute("INSERT INTO documents(id,session_id,name,rel_path,source_path,size,created_at,updated_at)
        VALUES('one','id','x','docs/x','/x',10,1,1),('two','id','y','docs/y',NULL,10,2,2),('three',NULL,'z','docs/z',NULL,10,3,3)",[]).unwrap();
    drop(db);
    for _ in 0..2 {
        let store = RawStore::open(&path).unwrap();
        let db = store.connection();
        let session = store::session(db, "id", None, None).unwrap().unwrap();
        assert_eq!(session.summary_failures, 0);
        assert_eq!(session.draft_failures, 0);
        assert!(!session.needs_draft);
        let (rows, total) = store::documents(db, &DocumentFilter::default(), None, None).unwrap();
        assert_eq!(total, 3);
        assert_eq!(rows[0].row.origin, "saved");
        assert_eq!(rows[0].host_id, None);
        assert_eq!(rows[1].row.origin, "saved");
        assert_eq!(rows[1].row.source_host_id.as_deref(), Some("legacy"));
        assert_eq!(rows[2].row.origin, "collected");
    }
}

#[test]
fn rolls_back_the_cursor_fts_and_records_together() {
    let mut db = RawStore::open(":memory:").unwrap();
    db.connection().execute("INSERT INTO sessions(id,host_id,agent,agent_session_id,raw_path) VALUES('s','home','codex','s','raw/s')",[]).unwrap();
    let cursor = CursorRow {
        host_id: "home".into(),
        path: "transcript".into(),
        agent: "codex".into(),
        kind: "main".into(),
        offset: 128,
        line: 1,
        max_line: 1,
        ..CursorRow::default()
    };
    let row = RecordIndexRow {
        session_id: "s",
        idx: 0,
        ts: 1000,
        role: "user",
        src_path: "transcript",
        src_line: 1,
        part: 0,
        hash: "demo",
        text: "searchable text",
    };
    let failure = db.transaction(|tx| {
        store::insert_record(tx, &row)?;
        store::save_cursor(tx, &cursor)?;
        Err::<(), _>(elo_knowledge::Error::Invalid("rollback probe".into()))
    });
    assert!(failure.is_err());
    assert!(
        store::cursor(db.connection(), "home", "transcript")
            .unwrap()
            .is_none()
    );
    assert!(
        store::search(db.connection(), "searchable", &SessionFilter::default())
            .unwrap()
            .is_empty()
    );
    db.transaction(|tx| {
        store::insert_record(tx, &row)?;
        store::save_cursor(tx, &cursor)?;
        Ok(())
    })
    .unwrap();
    assert_eq!(
        store::cursor(db.connection(), "home", "transcript")
            .unwrap()
            .unwrap()
            .offset,
        128
    );
    assert_eq!(
        store::search(db.connection(), "searchable", &SessionFilter::default())
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn gzip_ignores_and_repairs_a_torn_member_then_compacts() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("session.jsonl.gz");
    let record = |line| RawRecord {
        ts: line as i64,
        role: "user".into(),
        text: "编译成功 repeated text 🦀 ".repeat(100),
        source: RecordSource {
            path: "file".into(),
            line,
        },
        ..RawRecord::default()
    };
    let first = record(1);
    let second = record(2);
    let third = record(3);
    let size1 = rawfiles::append_records(&path, 0, [&first]).unwrap();
    let committed = rawfiles::append_records(&path, size1, [&second]).unwrap();
    let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
    file.write_all(&[0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00])
        .unwrap();
    file.sync_all().unwrap();
    drop(file);
    let read = |bytes| {
        rawfiles::iter_records(&path, bytes)
            .unwrap()
            .collect::<elo_knowledge::Result<Vec<_>>>()
    };
    assert_eq!(
        read(Some(committed)).unwrap(),
        [first.clone(), second.clone()]
    );
    assert!(read(None).is_err());
    let recovered = rawfiles::append_records(&path, committed, [&third]).unwrap();
    assert_eq!(
        read(Some(recovered)).unwrap(),
        [first.clone(), second.clone(), third.clone()]
    );
    let compacted = rawfiles::compact(&path, recovered).unwrap();
    assert!(compacted < recovered);
    assert_eq!(read(Some(recovered)).unwrap(), [first, second, third]);
}

#[test]
fn streaming_skips_oversized_and_invalid_lines_without_losing_following_records() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("session.gz");
    let sample: Vec<RawRecord> =
        serde_json::from_str(include_str!("fixtures/legacy-records.json")).unwrap();
    let mut gzip = GzEncoder::new(fs::File::create(&path).unwrap(), Compression::default());
    for _ in 0..2048 {
        gzip.write_all(b"xxxxxxxx").unwrap();
    }
    gzip.write_all(b"\nnot json\n").unwrap();
    serde_json::to_writer(&mut gzip, &sample[0]).unwrap();
    gzip.write_all(b"\n").unwrap();
    serde_json::to_writer(&mut gzip, &sample[1]).unwrap();
    gzip.finish().unwrap();
    let read = rawfiles::iter_records_with_limit(&path, None, 512)
        .unwrap()
        .collect::<elo_knowledge::Result<Vec<_>>>()
        .unwrap();
    assert_eq!(read, sample);
}

#[test]
fn fts_long_and_short_terms_rank_and_use_literal_wildcards() {
    let mut db = RawStore::open(":memory:").unwrap();
    db.connection().execute("INSERT INTO sessions(id,host_id,agent,agent_session_id,raw_path) VALUES('s','home','codex','s','raw/s')",[]).unwrap();
    db.transaction(|tx| {
        for (idx, text) in [
            "compile compile compile 编译 🦀 100%",
            "compile compilation 编译 🔧",
            "code injection attempts",
            "foo_bar",
        ]
        .iter()
        .enumerate()
        {
            store::insert_record(
                tx,
                &RecordIndexRow {
                    session_id: "s",
                    idx: idx as u64,
                    ts: 1000,
                    role: "user",
                    src_path: "source",
                    src_line: idx as u64 + 1,
                    part: 0,
                    hash: text,
                    text,
                },
            )?;
        }
        Ok(())
    })
    .unwrap();
    let db = db.connection();
    let hits = |query| {
        store::search(db, query, &SessionFilter::default())
            .unwrap()
            .into_iter()
            .map(|hit| hit.record_index.unwrap())
            .collect::<Vec<_>>()
    };
    assert_eq!(hits("compile"), [0, 1]);
    assert_eq!(hits("compile 编译 🦀"), [0]);
    assert_eq!(hits("%"), [0]);
    assert_eq!(hits("_"), [3]);
    assert!(hits("\" OR *").is_empty());
}
