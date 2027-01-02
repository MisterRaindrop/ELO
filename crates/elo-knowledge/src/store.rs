//! SQLite index shared with the legacy collector.

use std::{collections::HashMap, path::Path, time::Duration};

use rusqlite::{
    Connection, OptionalExtension, Row, Transaction, TransactionBehavior, named_params, params,
    types::{FromSqlResult, ValueRef},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{Result, files};

/// The Node engine stores times as JavaScript numbers, so a file's modification time keeps its
/// fraction of a millisecond and SQLite returns a real from an INTEGER column.
pub(crate) fn whole_ms(value: ValueRef<'_>) -> FromSqlResult<i64> {
    match value {
        ValueRef::Real(value) => Ok(value as i64),
        value => value.as_i64(),
    }
}

trait Column: Sized {
    fn read(row: &Row<'_>, name: &str) -> rusqlite::Result<Self>;
}

impl Column for i64 {
    fn read(row: &Row<'_>, name: &str) -> rusqlite::Result<Self> {
        Ok(whole_ms(row.get_ref(name)?)?)
    }
}

impl Column for Option<i64> {
    fn read(row: &Row<'_>, name: &str) -> rusqlite::Result<Self> {
        match row.get_ref(name)? {
            ValueRef::Null => Ok(None),
            value => Ok(Some(whole_ms(value)?)),
        }
    }
}

macro_rules! plain_column {
    ($($ty:ty),*) => {$(
        impl Column for $ty {
            fn read(row: &Row<'_>, name: &str) -> rusqlite::Result<Self> {
                row.get(name)
            }
        }
    )*}
}
plain_column!(String, Option<String>, bool, u32, u64, Option<u64>);

macro_rules! row_type {
    ($name:ident { $($field:ident: $ty:ty),* $(,)? }) => {
        #[derive(Debug, Clone, Default, Serialize, Deserialize)]
        #[serde(rename_all = "camelCase")]
        pub struct $name { $(pub $field: $ty,)* }
        impl $name {
            fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
                Ok(Self { $($field: Column::read(row, stringify!($field))?,)* })
            }
        }
    }
}

row_type!(SessionRow {
    id: String, host_id: String, agent: String, agent_session_id: String,
    project: Option<String>, cwd: Option<String>, git_branch: Option<String>, remote_key: Option<String>,
    title: Option<String>, title_custom: bool, first_user: Option<String>,
    started_at: Option<i64>, ended_at: Option<i64>, last_activity: i64, ended: bool,
    needs_summary: bool, summary_failures: u32, needs_draft: bool, draft_failures: u32,
    raw_evicted: bool, evicted_before: bool, raw_path: String, raw_bytes: u64,
    raw_members: u64, record_count: u64, text_bytes: u64, doc_bytes: u64, updated_at: i64,
});

row_type!(CursorRow {
    host_id: String, path: String, agent: String, kind: String, session_id: Option<String>,
    subagent: Option<String>, offset: u64, line: u64, max_line: u64, mid_line: bool,
    tail: Option<String>, size: u64, mtime: i64, inode: Option<u64>, context_json: Option<String>, updated_at: i64,
});

row_type!(SummaryRow {
    session_id: String,
    title: String,
    did: String,
    outcome: String,
    problems: String,
    key_commands: String,
    created_at: i64,
});

row_type!(DocumentRow {
    id: String, session_id: Option<String>, source_host_id: Option<String>, origin: String, name: String,
    rel_path: String, source_path: Option<String>, size: u64, created_at: i64, updated_at: i64,
});

#[derive(Debug, Clone)]
pub struct RecordIndexRow<'a> {
    pub session_id: &'a str,
    pub idx: u64,
    pub ts: i64,
    pub role: &'a str,
    pub src_path: &'a str,
    pub src_line: u64,
    pub part: u64,
    pub hash: &'a str,
    pub text: &'a str,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SessionFilter {
    pub from: Option<i64>,
    pub to: Option<i64>,
    pub host_id: Option<String>,
    pub project: Option<String>,
    pub limit: Option<usize>,
    #[serde(skip)]
    pub min_raw_at: Option<i64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct DocumentFilter {
    pub origin: Option<String>,
    pub host_id: Option<String>,
    pub limit: Option<usize>,
    pub offset: usize,
    #[serde(skip)]
    pub owned_only: bool,
    #[serde(skip)]
    pub min_created_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RawSearchHit {
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub record_index: Option<u64>,
    pub ts: i64,
    pub snippet: String,
    pub in_summary: bool,
}

pub struct RawStore {
    connection: Connection,
}

impl RawStore {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let mut connection = Connection::open(path)?;
        connection.busy_timeout(Duration::from_secs(5))?;
        connection.execute_batch("PRAGMA auto_vacuum = INCREMENTAL; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;")?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute_batch(include_str!("schema.sql"))?;
        if !has_column(&tx, "cursors", "context_json")? {
            tx.execute_batch("ALTER TABLE cursors ADD COLUMN context_json TEXT")?;
        }
        tx.execute_batch("CREATE TRIGGER IF NOT EXISTS cursors_clear_context
            AFTER UPDATE OF offset, inode, tail ON cursors
            WHEN NEW.offset IS NOT OLD.offset OR NEW.inode IS NOT OLD.inode OR NEW.tail IS NOT OLD.tail
            BEGIN
              UPDATE cursors SET context_json = NULL WHERE host_id = NEW.host_id AND path = NEW.path;
            END")?;
        if !has_column(&tx, "sessions", "needs_draft")? {
            tx.execute_batch(
                "ALTER TABLE sessions ADD COLUMN needs_draft INTEGER NOT NULL DEFAULT 0",
            )?;
        }
        if !has_column(&tx, "sessions", "draft_failures")? {
            tx.execute_batch(
                "ALTER TABLE sessions ADD COLUMN draft_failures INTEGER NOT NULL DEFAULT 0",
            )?;
        }
        if !has_column(&tx, "documents", "origin")? {
            tx.execute_batch("ALTER TABLE documents ADD COLUMN origin TEXT NOT NULL DEFAULT 'collected';
                UPDATE documents SET origin = 'saved' WHERE session_id IS NULL OR source_path IS NULL;")?;
        }
        tx.execute_batch(
            "CREATE INDEX IF NOT EXISTS documents_updated ON documents (updated_at, id)",
        )?;
        let version: i64 = tx.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if version < 2 {
            tx.execute_batch("UPDATE sessions SET summary_failures = 0 WHERE needs_summary = 1 AND summary_failures >= 3")?;
        }
        if version < 3 {
            if !has_column(&tx, "documents", "source_host_id")? {
                tx.execute_batch("ALTER TABLE documents ADD COLUMN source_host_id TEXT")?;
            }
            tx.execute_batch("UPDATE documents SET source_host_id = (SELECT s.host_id FROM sessions s WHERE s.id = documents.session_id)
                WHERE session_id IS NOT NULL AND source_host_id IS NULL; PRAGMA user_version = 3;")?;
        }
        // Keep the collector's schema and user_version intact. Backfill from the
        // actual FTS rows once, leaving ambiguous legacy entries for repair on save.
        if !has_column(&tx, "summary_fts_rows", "fts_rowid")? {
            tx.execute_batch(
                "CREATE TABLE summary_fts_rows (session_id TEXT PRIMARY KEY, fts_rowid INTEGER) WITHOUT ROWID;
                 INSERT INTO summary_fts_rows(session_id,fts_rowid)
                 SELECT session_id,rowid FROM summaries_fts WHERE session_id IS NOT NULL
                 ON CONFLICT(session_id) DO UPDATE SET fts_rowid=NULL;",
            )?;
        }
        tx.commit()?;
        Ok(Self { connection })
    }

    pub fn connection(&self) -> &Connection {
        &self.connection
    }

    pub fn transaction<T>(
        &mut self,
        work: impl FnOnce(&Transaction<'_>) -> Result<T>,
    ) -> Result<T> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let value = work(&tx)?;
        tx.commit()?;
        Ok(value)
    }
}

fn has_column(db: &Connection, table: &str, column: &str) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2)",
        params![table, column],
        |r| r.get(0),
    )
}

pub fn get_meta(db: &Connection, key: &str) -> Result<Option<String>> {
    Ok(db
        .query_row("SELECT value FROM meta WHERE key=?1", [key], |r| r.get(0))
        .optional()?)
}

pub fn set_meta(db: &Connection, key: &str, value: &str) -> Result<()> {
    db.execute("INSERT INTO meta(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", params![key,value])?;
    Ok(())
}

pub fn cursor(db: &Connection, host: &str, path: &str) -> Result<Option<CursorRow>> {
    Ok(db
        .query_row(
            "SELECT * FROM cursors WHERE host_id=?1 AND path=?2",
            params![host, path],
            CursorRow::from_row,
        )
        .optional()?)
}

pub fn pending_cursors(db: &Connection, host: &str) -> Result<Vec<CursorRow>> {
    let mut stmt = db.prepare("SELECT * FROM cursors WHERE host_id=?1 AND kind!='skip' AND offset<size ORDER BY updated_at,path")?;
    Ok(stmt
        .query_map([host], CursorRow::from_row)?
        .collect::<rusqlite::Result<_>>()?)
}

pub fn save_cursor(db: &Transaction<'_>, row: &CursorRow) -> Result<()> {
    db.execute("INSERT INTO cursors(host_id,path,agent,kind,session_id,subagent,offset,line,max_line,mid_line,tail,size,mtime,inode,updated_at)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15)
        ON CONFLICT(host_id,path) DO UPDATE SET agent=excluded.agent,kind=excluded.kind,session_id=excluded.session_id,
        subagent=excluded.subagent,offset=excluded.offset,line=excluded.line,max_line=excluded.max_line,mid_line=excluded.mid_line,
        tail=excluded.tail,size=excluded.size,mtime=excluded.mtime,inode=excluded.inode,updated_at=excluded.updated_at",
        params![row.host_id,row.path,row.agent,row.kind,row.session_id,row.subagent,row.offset,row.line,row.max_line,
            row.mid_line,row.tail,row.size,row.mtime,row.inode.filter(|inode| *inode <= 9_007_199_254_740_991),row.updated_at])?;
    db.execute(
        "UPDATE cursors SET context_json=?1 WHERE host_id=?2 AND path=?3",
        params![row.context_json, row.host_id, row.path],
    )?;
    Ok(())
}

pub fn session(
    db: &Connection,
    id: &str,
    host: Option<&str>,
    min_raw_at: Option<i64>,
) -> Result<Option<SessionRow>> {
    Ok(db
        .query_row(
            "SELECT * FROM sessions WHERE id=?1 AND (?2 IS NULL OR host_id=?2)
        AND (?3 IS NULL OR COALESCE(started_at,last_activity)>=?3)",
            params![id, host, min_raw_at],
            SessionRow::from_row,
        )
        .optional()?)
}

pub fn list_sessions(db: &Connection, filter: &SessionFilter) -> Result<Vec<SessionRow>> {
    let sql = format!(
        "SELECT s.* FROM sessions s WHERE {SESSION_FILTER}
        AND (s.record_count>0 OR s.raw_evicted=1 OR s.id IN (SELECT session_id FROM summaries))
        ORDER BY COALESCE(s.ended_at,s.last_activity) DESC,s.id LIMIT :limit"
    );
    let mut stmt = db.prepare_cached(&sql)?;
    Ok(stmt.query_map(named_params! {
        ":from": filter.from, ":to": filter.to, ":host": filter.host_id,
        ":project": filter.project, ":min_raw": filter.min_raw_at, ":limit": limit(filter.limit,50,1000)
    }, SessionRow::from_row)?.collect::<rusqlite::Result<_>>()?)
}

const SESSION_FILTER: &str = "(:from IS NULL OR COALESCE(s.ended_at,s.last_activity)>=:from)
    AND (:to IS NULL OR COALESCE(s.started_at,s.last_activity)<=:to)
    AND (:host IS NULL OR s.host_id=:host) AND (:project IS NULL OR s.project=:project OR s.cwd=:project)
    AND (:min_raw IS NULL OR COALESCE(s.started_at,s.last_activity)>=:min_raw)";

pub fn insert_record(db: &Transaction<'_>, row: &RecordIndexRow<'_>) -> Result<()> {
    db.prepare_cached("INSERT INTO records(session_id,idx,ts,role,src_path,src_line,part,hash,text) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)")?
        .execute(params![row.session_id,row.idx,row.ts,row.role,row.src_path,row.src_line,row.part,row.hash,row.text])?;
    db.prepare_cached("INSERT INTO records_fts(rowid,text) VALUES(?1,?2)")?
        .execute(params![db.last_insert_rowid(), row.text])?;
    Ok(())
}

pub fn delete_records(db: &Transaction<'_>, session_id: &str) -> Result<()> {
    db.execute("INSERT INTO records_fts(records_fts,rowid,text) SELECT 'delete',id,text FROM records WHERE session_id=?1", [session_id])?;
    db.execute("DELETE FROM records WHERE session_id=?1", [session_id])?;
    Ok(())
}

pub fn summary(db: &Connection, id: &str) -> Result<Option<SummaryRow>> {
    Ok(db
        .query_row(
            "SELECT * FROM summaries WHERE session_id=?1",
            [id],
            SummaryRow::from_row,
        )
        .optional()?)
}

const DELETE_SUMMARY_FTS: &str = "DELETE FROM summaries_fts WHERE rowid=?1 AND session_id=?2";

pub fn save_summary(db: &Transaction<'_>, row: &SummaryRow, text: &str) -> Result<()> {
    // An older collector can insert or replace a summary without updating the
    // mapping. Distinguish that from a first insert and guard against rowid reuse.
    let previous = db
        .prepare_cached(
            "SELECT fts_rowid FROM summary_fts_rows WHERE session_id=?1
             UNION ALL SELECT NULL FROM summaries WHERE session_id=?1 LIMIT 1",
        )?
        .query_row([&row.session_id], |r| r.get::<_, Option<i64>>(0))
        .optional()?;
    if let Some(rowid) = previous {
        let mut delete = db.prepare_cached(DELETE_SUMMARY_FTS)?;
        if delete.execute(params![rowid, row.session_id])? == 0 {
            // Only stale, missing or ambiguous mappings need an unindexed lookup.
            let ids = db
                .prepare("SELECT rowid FROM summaries_fts WHERE session_id=?1")?
                .query_map([&row.session_id], |r| r.get::<_, i64>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            for id in ids {
                delete.execute(params![id, row.session_id])?;
            }
        }
    }
    db.execute("INSERT INTO summaries(session_id,title,did,outcome,problems,key_commands,created_at)
        VALUES(?1,?2,?3,?4,?5,?6,?7) ON CONFLICT(session_id) DO UPDATE SET title=excluded.title,did=excluded.did,
        outcome=excluded.outcome,problems=excluded.problems,key_commands=excluded.key_commands,created_at=excluded.created_at",
        params![row.session_id,row.title,row.did,row.outcome,row.problems,row.key_commands,row.created_at])?;
    // A fresh FTS row moves an updated summary into the short-query recent window.
    db.execute(
        "INSERT INTO summaries_fts(session_id,text) VALUES(?1,?2)",
        params![row.session_id, text],
    )?;
    db.execute(
        "INSERT INTO summary_fts_rows(session_id,fts_rowid) VALUES(?1,?2)
         ON CONFLICT(session_id) DO UPDATE SET fts_rowid=excluded.fts_rowid",
        params![row.session_id, db.last_insert_rowid()],
    )?;
    Ok(())
}

pub fn session_summary(
    db: &Connection,
    root: &Path,
    row: &SessionRow,
    filter: &DocumentFilter,
) -> Result<Value> {
    let mut rows = session_summaries(db, root, std::slice::from_ref(row), filter)?;
    Ok(rows.pop().expect("one summary per requested session"))
}

const DOCUMENT_SCOPE: &str = "(?1 IS NULL OR d.origin=?1)
    AND (?2 IS NULL OR COALESCE(d.source_host_id,s.host_id)=?2)
    AND (NOT ?3 OR COALESCE(d.source_host_id,s.host_id) IS NOT NULL)
    AND (?4 IS NULL OR d.created_at>=?4)";

pub(crate) fn session_summaries(
    db: &Connection,
    root: &Path,
    sessions: &[SessionRow],
    filter: &DocumentFilter,
) -> Result<Vec<Value>> {
    if sessions.is_empty() {
        return Ok(Vec::new());
    }
    let ids = serde_json::to_string(&sessions.iter().map(|row| &row.id).collect::<Vec<_>>())?;
    let mut stmt = db.prepare_cached(
        "SELECT * FROM summaries WHERE session_id IN (SELECT value FROM json_each(?1))",
    )?;
    let mut summaries = HashMap::new();
    for row in stmt.query_map([&ids], SummaryRow::from_row)? {
        let summary = row?;
        summaries.insert(summary.session_id.clone(), summary);
    }

    // Apply visibility before numbering documents. Offset and limit belong to each session.
    let sql = format!("SELECT session_id,id,name,rel_path,size FROM (
        SELECT d.session_id,d.id,d.name,d.rel_path,d.size,
               row_number() OVER (PARTITION BY d.session_id ORDER BY d.updated_at DESC,d.id DESC) AS pos
        FROM documents d LEFT JOIN sessions s ON s.id=d.session_id
        WHERE d.session_id IN (SELECT value FROM json_each(?5)) AND {DOCUMENT_SCOPE})
        WHERE pos>?6 AND (?7 IS NULL OR pos-?6<=?7) ORDER BY session_id,name,id");
    let mut stmt = db.prepare_cached(&sql)?;
    let mut rows = stmt.query(params![
        filter.origin,
        filter.host_id,
        filter.owned_only,
        filter.min_created_at,
        ids,
        filter.offset.min(i64::MAX as usize) as i64,
        filter.limit.map(|n| n.clamp(1, 1000) as i64)
    ])?;
    let mut documents: HashMap<String, Vec<Value>> = HashMap::new();
    while let Some(row) = rows.next()? {
        let path = files::inside(root, &row.get::<_, String>(3)?)?;
        documents.entry(row.get(0)?).or_default().push(json!({
            "id": row.get::<_, String>(1)?, "name": row.get::<_, String>(2)?,
            "path": path, "size": row.get::<_, u64>(4)?
        }));
    }
    Ok(sessions
        .iter()
        .map(|row| {
            session_json(
                row,
                summaries.get(&row.id),
                documents.remove(&row.id).unwrap_or_default(),
            )
        })
        .collect())
}

fn session_json(row: &SessionRow, summary: Option<&SummaryRow>, documents: Vec<Value>) -> Value {
    let title = summary
        .map(|s| s.title.as_str())
        .filter(|s| !s.is_empty())
        .or(row.title.as_deref())
        .or(row.first_user.as_deref())
        .unwrap_or(&row.agent_session_id);
    let mut result = json!({
        "id":row.id, "hostId":row.host_id, "agent":row.agent, "agentSessionId":row.agent_session_id,
        "project":row.project.as_ref().or(row.cwd.as_ref()), "cwd":row.cwd, "title":title,
        "startedAt":row.started_at.unwrap_or(row.last_activity), "endedAt":row.ended_at.unwrap_or(row.last_activity),
        "ended":row.ended,"rawEvicted":row.raw_evicted,"evictedBefore":row.evicted_before,"documents":documents
    });
    if let Some(summary) = summary {
        result["did"] = json!(parse_list(&summary.did));
        result["outcome"] = json!(summary.outcome);
        result["problems"] = json!(parse_list(&summary.problems));
        result["keyCommands"] = json!(parse_list(&summary.key_commands));
    }
    result
}

pub fn parse_list(value: &str) -> Vec<String> {
    serde_json::from_str::<Vec<Value>>(value)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|item| item.as_str().map(str::to_owned))
        .collect()
}

pub fn save_document(db: &Transaction<'_>, doc: &DocumentRow) -> Result<()> {
    db.execute("INSERT INTO documents(id,session_id,source_host_id,origin,name,rel_path,source_path,size,created_at,updated_at)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10) ON CONFLICT(id) DO UPDATE SET name=excluded.name,
        rel_path=excluded.rel_path,size=excluded.size,updated_at=excluded.updated_at", params![doc.id,doc.session_id,
        doc.source_host_id,doc.origin,doc.name,doc.rel_path,doc.source_path,doc.size,doc.created_at,doc.updated_at])?;
    if let Some(id) = &doc.session_id {
        refresh_document_bytes(db, id)?;
    }
    Ok(())
}

pub fn refresh_document_bytes(db: &Transaction<'_>, id: &str) -> Result<()> {
    db.execute("UPDATE sessions SET doc_bytes=(SELECT COALESCE(SUM(size),0) FROM documents WHERE session_id=?1) WHERE id=?1", [id])?;
    Ok(())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListedDocument {
    #[serde(flatten)]
    pub row: DocumentRow,
    pub session_title: Option<String>,
    pub host_id: Option<String>,
}

pub fn documents(
    db: &Connection,
    filter: &DocumentFilter,
    session_id: Option<&str>,
    id: Option<&str>,
) -> Result<(Vec<ListedDocument>, usize)> {
    const OWNER: &str = "COALESCE(d.source_host_id,s.host_id)";
    let from = format!("FROM documents d LEFT JOIN sessions s ON s.id=d.session_id LEFT JOIN summaries k ON k.session_id=s.id
        WHERE {DOCUMENT_SCOPE} AND (?5 IS NULL OR d.session_id=?5) AND (?6 IS NULL OR d.id=?6)");
    let total = db.query_row(
        &format!("SELECT count(*) {from}"),
        params![
            filter.origin,
            filter.host_id,
            filter.owned_only,
            filter.min_created_at,
            session_id,
            id
        ],
        |r| r.get(0),
    )?;
    let mut stmt = db.prepare(&format!("SELECT d.*, {OWNER} AS host_id, COALESCE(k.title,s.title,s.first_user,s.agent_session_id) AS session_title
        {from} ORDER BY d.updated_at DESC,d.id DESC LIMIT ?7 OFFSET ?8"))?;
    let rows = stmt
        .query_map(
            params![
                filter.origin,
                filter.host_id,
                filter.owned_only,
                filter.min_created_at,
                session_id,
                id,
                if session_id.is_some() && filter.limit.is_none() {
                    -1
                } else {
                    limit(filter.limit, 50, 1000)
                },
                filter.offset.min(i64::MAX as usize) as i64
            ],
            |r| {
                Ok(ListedDocument {
                    row: DocumentRow::from_row(r)?,
                    host_id: r.get("host_id")?,
                    session_title: r.get("session_title")?,
                })
            },
        )?
        .collect::<rusqlite::Result<_>>()?;
    Ok((rows, total))
}

fn limit(count: Option<usize>, fallback: usize, max: usize) -> i64 {
    count.unwrap_or(fallback).clamp(1, max) as i64
}

/// Trigram phrases use BM25. Short terms are escaped literal LIKE predicates over a bounded window.
pub fn search(db: &Connection, query: &str, filter: &SessionFilter) -> Result<Vec<RawSearchHit>> {
    let terms: Vec<_> = query
        .split_whitespace()
        .filter(|term| !term.contains('\0'))
        .take(12)
        .collect();
    if terms.is_empty() {
        return Ok(Vec::new());
    }
    let mut summaries = search_table(db, &terms, filter, true)?.into_iter();
    let mut records = search_table(db, &terms, filter, false)?.into_iter();
    let max = limit(filter.limit, 20, 200) as usize;
    let mut hits = Vec::with_capacity(max);
    while hits.len() < max {
        match (summaries.next(), records.next()) {
            (None, None) => break,
            (summary, record) => {
                hits.extend(summary);
                if hits.len() < max {
                    hits.extend(record);
                }
            }
        }
    }
    Ok(hits)
}

fn search_table(
    db: &Connection,
    terms: &[&str],
    filter: &SessionFilter,
    summary: bool,
) -> Result<Vec<RawSearchHit>> {
    let table = if summary {
        "summaries_fts"
    } else {
        "records_fts"
    };
    let (mut source, text, index, ts, window, order) = if summary {
        (
            table.to_owned(),
            "r.text",
            "NULL",
            "COALESCE(s.ended_at,s.last_activity)",
            2048,
            "r.rowid DESC",
        )
    } else {
        (
            "records".into(),
            "r.text",
            "r.idx",
            "r.ts",
            4096,
            "r.ts DESC,r.id DESC",
        )
    };
    let match_terms = terms
        .iter()
        .filter(|term| term.chars().count() >= 3)
        .map(|term| format!("\"{}\"", term.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" AND ");
    let use_fts = !match_terms.is_empty();
    let mut args: Vec<(&str, &dyn rusqlite::ToSql)> = vec![
        (":from", &filter.from),
        (":to", &filter.to),
        (":host", &filter.host_id),
        (":project", &filter.project),
        (":min_raw", &filter.min_raw_at),
    ];
    let max = limit(filter.limit, 20, 200);
    args.push((":limit", &max));
    let join = "JOIN sessions s ON s.id=r.session_id";
    let where_time = format!("{SESSION_FILTER} AND (:min_raw IS NULL OR {ts}>=:min_raw)");
    let mut clauses = Vec::new();
    let snippet;
    let ordering;
    let mut cte = String::new();
    if use_fts {
        source = if summary {
            format!("{table} r")
        } else {
            format!("{table} JOIN records r ON r.id={table}.rowid")
        };
        clauses.push(format!("{table} MATCH :match AND {where_time}"));
        args.push((":match", &match_terms));
        snippet = format!(
            "snippet({table}, {}, '【', '】', '…', 24)",
            usize::from(summary)
        );
        ordering = format!("bm25({table}), ts DESC");
    } else {
        cte = format!(
            "WITH recent AS MATERIALIZED (SELECT r.*, {ts} AS hit_ts FROM {source} r {join}
            WHERE {where_time} ORDER BY {order} LIMIT {window}) "
        );
        source = "recent r".into();
        snippet = text.into();
        ordering = "ts DESC".into();
    }
    let likes: Vec<_> = terms
        .iter()
        .filter(|term| term.chars().count() < 3)
        .map(|term| {
            format!(
                "%{}%",
                term.replace('\\', "\\\\")
                    .replace('%', "\\%")
                    .replace('_', "\\_")
            )
        })
        .collect();
    const LIKE_PARAMS: [&str; 12] = [
        ":l0", ":l1", ":l2", ":l3", ":l4", ":l5", ":l6", ":l7", ":l8", ":l9", ":l10", ":l11",
    ];
    for (name, pattern) in LIKE_PARAMS.into_iter().zip(&likes) {
        clauses.push(format!("{text} LIKE {name} ESCAPE '\\'"));
        args.push((name, pattern));
    }
    let (join, ts) = if use_fts {
        (join, ts)
    } else {
        ("", "r.hit_ts")
    };
    let sql = format!(
        "{cte}SELECT r.session_id,{index},{ts} AS ts,{snippet} FROM {source} {join}
        WHERE {} ORDER BY {ordering} LIMIT :limit",
        clauses.join(" AND ")
    );
    let mut stmt = db.prepare_cached(&sql)?;
    Ok(stmt
        .query_map(args.as_slice(), |r| {
            let text: String = r.get(3)?;
            let snippet = if use_fts {
                text
            } else {
                short_snippet(&text, terms[0])
            };
            Ok(RawSearchHit {
                session_id: r.get(0)?,
                record_index: r.get(1)?,
                ts: whole_ms(r.get_ref(2)?)?,
                snippet,
                in_summary: summary,
            })
        })?
        .collect::<rusqlite::Result<_>>()?)
}

/// The full-text index marks its hits; this does the same for terms too short for it.
fn short_snippet(text: &str, term: &str) -> String {
    const AROUND: usize = 40;
    let lower = |text: &str| text.to_lowercase();
    let wanted = lower(term);
    let hit = text.char_indices().find_map(|(at, _)| {
        let end = text[at..]
            .char_indices()
            .nth(term.chars().count())
            .map_or(text.len(), |(i, _)| at + i);
        (lower(&text[at..end]) == wanted).then_some((at, end))
    });
    let Some((at, end)) = hit else {
        return crate::prefix(text, 120).to_owned();
    };
    let before = text[..at]
        .char_indices()
        .rev()
        .scan(0, |units, (i, ch)| {
            *units += ch.len_utf16();
            (*units <= AROUND).then_some(i)
        })
        .last()
        .unwrap_or(at);
    let after = crate::prefix(&text[end..], AROUND);
    format!(
        "{}{}【{}】{after}{}",
        if before > 0 { "…" } else { "" },
        &text[before..at],
        &text[at..end],
        if end + after.len() < text.len() {
            "…"
        } else {
            ""
        }
    )
}

pub(crate) fn finalizable_sessions(db: &Connection, quiet_before: i64) -> Result<Vec<SessionRow>> {
    let mut stmt = db.prepare("SELECT * FROM sessions s WHERE ended=0 AND last_activity<?1 AND record_count>0
        AND NOT EXISTS(SELECT 1 FROM cursors WHERE session_id=s.id AND kind!='skip' AND offset<size) ORDER BY last_activity,id")?;
    Ok(stmt
        .query_map([quiet_before], SessionRow::from_row)?
        .collect::<rusqlite::Result<_>>()?)
}

pub(crate) fn queued_sessions(
    db: &Connection,
    since: i64,
    limit: usize,
    drafts: bool,
) -> Result<Vec<SessionRow>> {
    let (condition, order) = if drafts {
        (
            "needs_draft=1 AND draft_failures<3",
            "draft_failures,time ASC",
        )
    } else {
        (
            "ended=1 AND needs_summary=1 AND raw_evicted=0 AND summary_failures<3",
            "time DESC",
        )
    };
    let sql=format!("SELECT *,COALESCE(ended_at,last_activity) AS time FROM sessions WHERE {condition} AND COALESCE(ended_at,last_activity)>=?1
        ORDER BY {order},id LIMIT ?2");
    let mut stmt = db.prepare_cached(&sql)?;
    Ok(stmt
        .query_map(params![since, limit.min(1000) as i64], SessionRow::from_row)?
        .collect::<rusqlite::Result<_>>()?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_short_search_term_is_marked_like_a_long_one() {
        assert_eq!(short_snippet("检查头文件", "文件"), "检查头【文件】");
        assert_eq!(short_snippet("Run CI now", "ci"), "Run 【CI】 now");
        let long = format!("{}😀文件{}", "前".repeat(60), "后".repeat(60));
        assert_eq!(
            short_snippet(&long, "文件"),
            format!("…{}😀【文件】{}…", "前".repeat(38), "后".repeat(40))
        );
        assert_eq!(short_snippet("nothing here", "zz"), "nothing here");
    }

    #[test]
    fn summary_fts_migrates_in_place_and_refreshes_the_short_search_window() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("index.sqlite");
        let legacy = Connection::open(&path)?;
        legacy.execute_batch(include_str!("schema.sql"))?;
        legacy.execute_batch(
            "PRAGMA user_version=3;
             WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<5000)
             INSERT INTO sessions(id,host_id,agent,agent_session_id,raw_path)
                 SELECT 's'||i,'h','codex',i,'raw/'||i FROM n;
             INSERT INTO summaries SELECT id,'old','[]','','[]','[]',1 FROM sessions;
             INSERT INTO summaries_fts(rowid,session_id,text)
                 SELECT rowid+10,id,CASE WHEN id='s1' THEN 'oldneedle 短' ELSE 'other' END
                 FROM sessions;",
        )?;
        drop(legacy);
        let mut store = RawStore::open(&path)?;
        let filter = SessionFilter::default();
        assert!(search(store.connection(), "短", &filter)?.is_empty());
        assert_eq!(search(store.connection(), "oldneedle", &filter)?.len(), 1);
        let mut row = summary(store.connection(), "s1")?.unwrap();
        row.title = "new".into();
        store.transaction(|tx| {
            let old: i64 = tx.query_row(
                "SELECT fts_rowid FROM summary_fts_rows WHERE session_id='s1'",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(old, 11);
            save_summary(tx, &row, "newneedle 短")?;
            let delete = tx.prepare_cached(DELETE_SUMMARY_FTS)?;
            let steps = delete.get_status(rusqlite::StatementStatus::VmStep);
            assert!(
                (1..200).contains(&steps),
                "FTS delete used {steps} VM steps"
            );
            Ok(())
        })?;
        drop(store);
        let store = RawStore::open(&path)?;
        let db = store.connection();
        assert!(search(db, "oldneedle", &filter)?.is_empty());
        for term in ["newneedle", "短"] {
            let hits = search(db, term, &filter)?;
            assert_eq!(hits.len(), 1);
            assert_eq!(hits[0].session_id, "s1");
        }
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM summary_fts_rows m JOIN summaries_fts f
             ON f.rowid=m.fts_rowid AND f.session_id=m.session_id",
                [],
                |r| r.get::<_, usize>(0),
            )?,
            5000
        );
        Ok(())
    }

    #[test]
    fn summary_fts_repairs_legacy_writes_and_rolls_back_with_the_summary() -> Result<()> {
        let mut store = RawStore::open(":memory:")?;
        let row = SummaryRow {
            session_id: "a".into(),
            ..Default::default()
        };
        store.transaction(|tx| save_summary(tx, &row, "first"))?;
        // A legacy writer moved a, reusing its old FTS rowid for b.
        store.connection().execute_batch(
            "DELETE FROM summaries_fts WHERE rowid=1;
             INSERT INTO summaries VALUES('b','b','[]','','[]','[]',2);
             INSERT INTO summaries_fts(rowid,session_id,text) VALUES
                 (1,'b','keep'),(2,'a','legacy'),(3,'a','duplicate');",
        )?;
        let update = SummaryRow {
            title: "changed".into(),
            ..row
        };
        let rollback = store.transaction(|tx| {
            save_summary(tx, &update, "temporary")?;
            Err::<(), _>(crate::Error::Invalid("rollback".into()))
        });
        assert!(rollback.is_err());
        assert_eq!(summary(store.connection(), "a")?.unwrap().title, "");
        assert_eq!(
            store.connection().query_row(
                "SELECT fts_rowid FROM summary_fts_rows WHERE session_id='a'",
                [],
                |r| r.get::<_, i64>(0),
            )?,
            1
        );
        store.transaction(|tx| {
            save_summary(tx, &update, "final")?;
            assert_eq!(
                tx.query_row("SELECT text FROM summaries_fts WHERE rowid=1", [], |r| {
                    r.get::<_, String>(0)
                })?,
                "keep"
            );
            let b = summary(tx, "b")?.unwrap();
            save_summary(tx, &b, "second")?;
            Ok(())
        })?;
        let entries = store
            .connection()
            .prepare("SELECT text FROM summaries_fts ORDER BY rowid")?
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(entries, ["final", "second"]);
        Ok(())
    }

    #[test]
    fn summary_documents_are_filtered_before_pagination_in_each_session() {
        let store = RawStore::open(":memory:").unwrap();
        let db = store.connection();
        db.execute_batch("INSERT INTO sessions(id,host_id,agent,agent_session_id,raw_path,record_count,last_activity)
            VALUES ('a','h','codex','a','raw/a',1,1),('b','h','codex','b','raw/b',1,2);
            INSERT INTO documents(id,session_id,source_host_id,name,rel_path,size,created_at,updated_at) VALUES
            ('a1','a',NULL,'first','docs/a1',1,1,1),('a2','a',NULL,'second','docs/a2',1,1,2),
            ('a3','a','other','private','../invalid',1,1,3),
            ('b1','b',NULL,'first','docs/b1',1,1,1),('b2','b',NULL,'second','docs/b2',1,1,2)").unwrap();
        let rows = list_sessions(db, &SessionFilter::default()).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let summaries = session_summaries(
            db,
            dir.path(),
            &rows,
            &DocumentFilter {
                host_id: Some("h".into()),
                owned_only: true,
                limit: Some(1),
                offset: 1,
                ..DocumentFilter::default()
            },
        )
        .unwrap();
        assert_eq!(summaries.len(), 2);
        for (summary, id) in summaries.iter().zip(["b", "a"]) {
            assert_eq!(summary["id"], id);
            let docs = summary["documents"].as_array().unwrap();
            assert_eq!(docs.len(), 1);
            assert_eq!(docs[0]["id"], format!("{id}1"));
        }
    }
}
