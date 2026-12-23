use elo_autopilot::db::SCHEMA_VERSION;
use elo_autopilot::store::Entity;
use elo_autopilot::{AutopilotDatabase, AutopilotStore};
use elo_protocol::error::ErrorCode;
use rusqlite::Connection;
use serde_json::json;

#[test]
fn opens_legacy_v1_without_losing_rows_and_backups_a_wal_database() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("legacy.sqlite");
    {
        let conn = Connection::open(&path).unwrap();
        let schema = include_str!("../src/schema.sql");
        let (previous, runs) = schema
            .split_once("CREATE TABLE IF NOT EXISTS autopilot_runs")
            .unwrap();
        let old_runs = runs.replacen("  verify_commands_json TEXT,\n  cross_review_enabled INTEGER CHECK (cross_review_enabled IS NULL OR cross_review_enabled IN (0, 1)),\n","",1);
        conn.execute_batch(&format!(
            "{previous}CREATE TABLE IF NOT EXISTS autopilot_runs{old_runs}"
        ))
        .unwrap();
        conn.execute_batch("
            PRAGMA user_version=1;
            INSERT INTO autopilot_projects (id,name,location_kind,path,default_backend,created_at,updated_at)
                VALUES ('legacy','Legacy project','local','/project','codex','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z');
            INSERT INTO autopilot_runs (id,project_id,title,goal,kind,trigger,backend,state,max_rounds,
                max_verify_retries,max_review_retries,created_at,updated_at)
                VALUES ('r','legacy','Audit','Check','audit','manual','codex','queued',20,4,2,
                    '2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z');
        ").unwrap();
    }
    let store = AutopilotStore::new(AutopilotDatabase::open(&path).unwrap());
    assert_eq!(store.require(Entity::Run, "r").unwrap()["goal"], "Check");
    let run = store
        .update(
            Entity::Run,
            "r",
            json!({"verifyCommands":["git status"],"crossReviewEnabled":false}),
        )
        .unwrap();
    assert_eq!(run["verifyCommands"], json!(["git status"]));
    assert_eq!(run["crossReviewEnabled"], false);
    store
        .create(
            Entity::Workspace,
            json!({"id":"workspace","projectId":"legacy","settings":{"verifyCommands":[]}}),
        )
        .unwrap();
    store.database().integrity_check().unwrap();
    let conn = Connection::open(&path).unwrap();
    assert_eq!(
        conn.pragma_query_value(None, "user_version", |r| r.get::<_, u32>(0))
            .unwrap(),
        SCHEMA_VERSION
    );
    assert_eq!(
        conn.pragma_query_value(None, "journal_mode", |r| r.get::<_, String>(0))
            .unwrap(),
        "wal"
    );
    let backup_path = dir.path().join("backup.sqlite");
    store.database().backup(&backup_path).unwrap();
    assert!(store.database().backup(&backup_path).is_err());
    let backup = AutopilotStore::new(AutopilotDatabase::open(&backup_path).unwrap());
    assert_eq!(backup.get(Entity::Run, "r").unwrap(), Some(run));
    assert_eq!(
        backup.require(Entity::Workspace, "workspace").unwrap()["settings"],
        json!({"verifyCommands":[]})
    );
}

#[test]
fn rejects_future_database_without_modifying_legacy_version() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("future.sqlite");
    let conn = Connection::open(&path).unwrap();
    conn.pragma_update(None, "user_version", SCHEMA_VERSION + 1)
        .unwrap();
    let error = AutopilotDatabase::open(&path).err().unwrap();
    assert_eq!(error.code, ErrorCode::DatabaseError);
    assert_eq!(
        conn.pragma_query_value(None, "user_version", |r| r.get::<_, u32>(0))
            .unwrap(),
        SCHEMA_VERSION + 1
    );
}

#[test]
fn full_crud_and_foreign_key_cascade() {
    let store = AutopilotStore::new(AutopilotDatabase::in_memory().unwrap());
    let project = store.create(Entity::Project,json!({
        "id":"p","name":"Project","location":{"kind":"ssh","hostId":"host"},"path":"/remote",
    })).unwrap();
    assert_eq!(project["location"], json!({"kind":"ssh","hostId":"host"}));
    assert_eq!(project["isolation"], "worktree");
    assert_eq!(project["verifyCommands"], json!([]));
    assert_eq!(
        store
            .save(Entity::Project, json!({"id":"p","name":"Renamed"}))
            .unwrap()["name"],
        "Renamed"
    );
    assert_eq!(
        store
            .create(
                Entity::Task,
                json!({"projectId":"missing","title":"Missing"})
            )
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    store.create(Entity::Run,json!({
        "id":"run","projectId":"p","title":"Run","goal":"Test","kind":"general","trigger":"manual","backend":"codex",
        "state":"queued","maxRounds":1,"maxVerifyRetries":0,"maxReviewRetries":0,
    })).unwrap();
    for (entity, owner, record, field, value) in [
        (
            Entity::Workspace,
            "p",
            json!({"projectId":"p","settings":{}}),
            "settings",
            json!({"verifyCommands":[]}),
        ),
        (
            Entity::Task,
            "p",
            json!({"projectId":"p","title":"Task"}),
            "state",
            json!("completed"),
        ),
        (
            Entity::Iteration,
            "run",
            json!({"runId":"run","number":1,"phase":"planning","prompt":"Test"}),
            "phase",
            json!("executing"),
        ),
        (
            Entity::Verification,
            "run",
            json!({"runId":"run","attempt":1,"passed":false,"checks":[]}),
            "passed",
            json!(true),
        ),
        (
            Entity::Artifact,
            "run",
            json!({"runId":"run","kind":"output","name":"Test log"}),
            "data",
            json!({"out":"passed"}),
        ),
        (
            Entity::ReviewNote,
            "run",
            json!({"runId":"run","body":"Review"}),
            "body",
            json!("Updated"),
        ),
        (
            Entity::Token,
            "run",
            json!({"runId":"run","digest":"digest","audience":"instance","depth":0,"readOnly":true,"canApprove":false}),
            "readOnly",
            json!(false),
        ),
        (
            Entity::Comment,
            "run",
            json!({"runId":"run","filePath":"src/lib.rs","line":1,"side":"new","body":"Review"}),
            "status",
            json!("sent"),
        ),
    ] {
        let created = store.create(entity, record).unwrap();
        let id = created["id"].as_str().unwrap();
        assert_eq!(
            store.list(entity, Some(owner)).unwrap(),
            vec![created.clone()]
        );
        let mut patch = json!({});
        patch[field] = value.clone();
        assert_eq!(store.update(entity, id, patch).unwrap()[field], value);
        assert_eq!(store.require(entity, id).unwrap()[field], value);
        assert!(store.delete(entity, id).unwrap());
        assert!(store.get(entity, id).unwrap().is_none());
    }
    store
        .create(
            Entity::Artifact,
            json!({"runId":"run","kind":"summary","name":"Summary"}),
        )
        .unwrap();
    store
        .create(Entity::Task, json!({"projectId":"p","title":"Task"}))
        .unwrap();
    assert!(store.delete(Entity::Project, "p").unwrap());
    assert!(store.get(Entity::Run, "run").unwrap().is_none());
    assert!(store.list(Entity::Task, None).unwrap().is_empty());
    assert!(store.list(Entity::Artifact, None).unwrap().is_empty());
    store.database().integrity_check().unwrap();
}
