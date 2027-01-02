use std::{
    collections::VecDeque,
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
};

use rusqlite::params;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    Error, Result, app, files,
    knowledge::{
        DraftRules, EntryKind, KnowledgeRepo, KnowledgeSearch, PendingStore, SearchHit,
        search_knowledge,
    },
    now_ms,
    parsers::clip_middle,
    rawfiles::{self, RawRecord},
    redactor::Redactor,
    store::{self, DocumentFilter, DocumentRow, RawStore, SessionFilter, SessionRow},
};

pub(crate) struct Engine {
    pub root: PathBuf,
    pub db: RawStore,
    pub repo: KnowledgeRepo,
    pub queue: PendingStore,
    pub redactor: Redactor,
    pub include_pending: bool,
    pub knowledge_remote: String,
}

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> Result<MutexGuard<'_, T>> {
    mutex
        .lock()
        .map_err(|_| Error::Unavailable("Knowledge state lock is poisoned".into()))
}

fn draft_stats(db: &rusqlite::Connection) -> Result<Value> {
    let saved = store::get_meta(db, app::DRAFT_STATS)?
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .unwrap_or_default();
    let count = |key: &str| saved[key].as_u64().unwrap_or(0);
    Ok(
        json!({"skippedBots":count("skippedBots"),"skippedNoise":count("skippedNoise"),
        "mergedDuplicates":count("mergedDuplicates"),"updatedAt":count("updatedAt")}),
    )
}

impl Engine {
    pub fn new(
        root: PathBuf,
        redactor: Redactor,
        include_pending: bool,
        knowledge_remote: String,
    ) -> Result<Self> {
        fs::create_dir_all(&root)?;
        let root = fs::canonicalize(root)?;
        let mut db = RawStore::open(files::inside(&root, "index.sqlite")?)?;
        remove_queued_files(&mut db, &root)?;
        let repo = KnowledgeRepo::new(files::inside(&root, "knowledge")?);
        let queue = PendingStore::new(files::inside(&root, "pending")?);
        Ok(Self {
            root,
            db,
            repo,
            queue,
            redactor,
            include_pending,
            knowledge_remote,
        })
    }

    pub fn knowledge_search(
        &mut self,
        query: &str,
        kind: Option<EntryKind>,
        project: Option<&str>,
        limit: usize,
        remote: bool,
        drafts: Option<bool>,
    ) -> Result<Vec<SearchHit>> {
        search_knowledge(
            &mut self.repo,
            &self.queue,
            &self.redactor,
            query,
            KnowledgeSearch {
                kind,
                project,
                limit,
                include_pending: drafts.unwrap_or(self.include_pending),
                include_mcp_pending: false,
                redact_saved: drafts.is_some(),
                remote,
            },
        )
    }

    pub fn rules(&self) -> Result<DraftRules> {
        let raw = store::get_meta(self.db.connection(), app::DRAFT_RULES)?
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default();
        Ok(DraftRules::normalized(&raw))
    }

    pub fn draft_stats(&self) -> Result<Value> {
        draft_stats(self.db.connection())
    }

    pub fn record_draft_stat(&mut self, field: &str) -> Result<()> {
        self.db.transaction(|tx| {
            let mut stats = draft_stats(tx)?;
            stats[field] = json!(stats[field].as_u64().unwrap_or(0).saturating_add(1));
            stats["updatedAt"] = json!(now_ms());
            store::set_meta(tx, app::DRAFT_STATS, &stats.to_string())
        })
    }

    /// Sessions already looked at, so one that ends again is not drafted twice.
    fn drafted(&self) -> Result<Vec<String>> {
        Ok(
            store::get_meta(self.db.connection(), app::DRAFTED_SESSIONS)?
                .map(|raw| store::parse_list(&raw))
                .unwrap_or_default(),
        )
    }

    pub fn was_drafted(&self, id: &str) -> Result<bool> {
        Ok(self.drafted()?.iter().any(|drafted| drafted == id))
    }

    pub fn remember_drafted(&mut self, id: &str) -> Result<()> {
        let mut drafted = self.drafted()?;
        if drafted.iter().any(|known| known == id) {
            return Ok(());
        }
        drafted.push(id.to_owned());
        drafted.drain(..drafted.len().saturating_sub(app::MAX_DRAFTED));
        store::set_meta(
            self.db.connection(),
            app::DRAFTED_SESSIONS,
            &json!(drafted).to_string(),
        )
    }

    pub fn summaries(
        &self,
        filter: &SessionFilter,
        documents: &DocumentFilter,
    ) -> Result<Vec<Value>> {
        let db = self.db.connection();
        let sessions = store::list_sessions(db, filter)?;
        store::session_summaries(db, &self.root, &sessions, documents)
    }

    pub fn excerpt(
        &self,
        row: &SessionRow,
        around: Option<usize>,
        budget: usize,
    ) -> Result<(Vec<RawRecord>, bool)> {
        if row.raw_bytes == 0 || row.raw_evicted {
            return Ok((Vec::new(), false));
        }
        let file = files::inside(&self.root, &row.raw_path)?;
        let budget = budget.clamp(200, 256_000);
        let size = |record: &RawRecord| {
            let units = |text: &String| text.encode_utf16().count();
            units(&record.text)
                + record.command.as_ref().map_or(0, units)
                + record.path.as_ref().map_or(0, units)
                + 40
        };
        let mut before = VecDeque::new();
        let mut after = VecDeque::new();
        let mut focus = None;
        let (mut before_size, mut after_size, mut before_count, mut has_more) =
            (0usize, 0usize, 0usize, false);
        for record in rawfiles::iter_records(&file, Some(row.raw_bytes))?
            .take(usize::try_from(row.record_count).unwrap_or(usize::MAX))
        {
            let record = record?;
            if focus.is_none() {
                focus = Some(record);
            } else if before_count < around.unwrap_or(0) {
                let previous = focus.replace(record).unwrap_or_default();
                before_size += size(&previous);
                before.push_back(previous);
                before_count += 1;
                while before_size > budget {
                    before_size -= before.pop_front().as_ref().map(&size).unwrap_or(0);
                }
            } else {
                after_size += size(&record);
                if after_size > budget {
                    has_more = true;
                    break;
                }
                after.push_back(record);
            }
        }
        let Some(mut focus) = focus else {
            return Ok((Vec::new(), false));
        };
        let clipped = size(&focus) > budget;
        if clipped {
            let keep = budget / 2 - 40;
            focus.text = clip_middle(&focus.text, budget - 80, keep, 0);
            if let Some(command) = &mut focus.command {
                *command = clip_middle(command, budget - 80, keep, 0);
            }
        }
        let mut used = size(&focus).min(budget);
        let mut selected = VecDeque::from([focus]);
        let mut prefer_after = around.is_none();
        let mut before_selected = 0usize;
        loop {
            let can_before = before
                .back()
                .is_some_and(|record| used + size(record) <= budget);
            let can_after = after
                .front()
                .is_some_and(|record| used + size(record) <= budget);
            if can_after && (prefer_after || !can_before) {
                if let Some(record) = after.pop_front() {
                    used += size(&record);
                    selected.push_back(record);
                }
            } else if can_before {
                if let Some(record) = before.pop_back() {
                    used += size(&record);
                    selected.push_front(record);
                    before_selected += 1;
                }
            } else {
                break;
            }
            if around.is_some() {
                prefer_after = !prefer_after;
            }
        }
        Ok((
            selected.into(),
            clipped || has_more || !after.is_empty() || before_count > before_selected,
        ))
    }

    pub fn get_document(
        &self,
        id: &str,
        filter: &DocumentFilter,
    ) -> Result<Option<(DocumentRow, String)>> {
        let Some(row) = store::documents(self.db.connection(), filter, None, Some(id))?
            .0
            .into_iter()
            .next()
            .map(|item| item.row)
        else {
            return Ok(None);
        };
        let path = files::inside(&self.root, &row.rel_path)?;
        let file = match File::open(path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        let mut content = String::new();
        let read = file.take(4_194_305).read_to_string(&mut content)?;
        if read > 4_194_304 {
            return Err(Error::Invalid(
                "Stored document exceeds the size limit".into(),
            ));
        }
        Ok(Some((row, content)))
    }

    pub fn list_documents(&self, filter: &DocumentFilter) -> Result<(Vec<Value>, usize)> {
        let (rows, total) = store::documents(self.db.connection(), filter, None, None)?;
        let docs=rows.into_iter().map(|doc| {
            let row=doc.row;
            let path=files::inside(&self.root,&row.rel_path)?;
            Ok(json!({"id":row.id,"name":row.name,"path":path,"size":row.size,"origin":row.origin,"sessionId":row.session_id,
                "sessionTitle":doc.session_title,"hostId":doc.host_id,"createdAt":row.created_at,"updatedAt":row.updated_at,"at":row.updated_at}))
        }).collect::<Result<_>>()?;
        Ok((docs, total))
    }

    pub fn save_document(
        &mut self,
        name: &str,
        content: &str,
        session_id: Option<&str>,
        owner: Option<&str>,
        min_raw: Option<i64>,
    ) -> Result<String> {
        let id = Uuid::new_v4().simple().to_string()[..16].to_owned();
        let content = self.redactor.redact(content);
        let name = safe_name(&self.redactor.redact(name));
        let mut written = None;
        let time = now_ms();
        let result = self.db.transaction(|tx| {
            let session = session_id
                .map(|id| store::session(tx, id, owner, min_raw))
                .transpose()?
                .flatten();
            if session_id.is_some() && session.is_none() {
                return Err(Error::NotFound("Session not found".into()));
            }
            let mut name = name;
            if let Some(session) = &session {
                let exists: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM documents WHERE session_id=?1 AND name=?2)",
                    params![session.id, name],
                    |r| r.get(0),
                )?;
                if exists {
                    name = format!("{}-{name}", &id[..6]);
                }
            }
            let relative = format!("docs/_saved/{id}/{name}");
            let file = files::inside(&self.root, &relative)?;
            files::write_text(&file, &content)?;
            written = Some(file);
            store::save_document(
                tx,
                &DocumentRow {
                    id: id.clone(),
                    session_id: session.as_ref().map(|row| row.id.clone()),
                    source_host_id: session
                        .map(|row| row.host_id)
                        .or_else(|| owner.map(str::to_owned)),
                    origin: "saved".into(),
                    name,
                    rel_path: relative,
                    source_path: None,
                    size: content.len() as u64,
                    created_at: time,
                    updated_at: time,
                },
            )
        });
        if result.is_err()
            && let Some(file) = written
        {
            let _ = files::remove(&file);
        }
        result?;
        Ok(id)
    }

    pub fn delete_document(&mut self, id: &str) -> Result<bool> {
        let removed = self.db.transaction(|tx| {
            let row = store::documents(tx, &DocumentFilter::default(), None, Some(id))?
                .0
                .into_iter()
                .next();
            let Some(doc) = row else {
                return Ok(false);
            };
            tx.execute("DELETE FROM documents WHERE id=?1", [id])?;
            if let Some(session) = doc.row.session_id {
                store::refresh_document_bytes(tx, &session)?;
            }
            queue_file_removal(tx, &doc.row.rel_path)?;
            Ok(true)
        })?;
        if removed {
            remove_queued_files(&mut self.db, &self.root)?;
        }
        Ok(removed)
    }

    pub fn raw_status(&self) -> Result<Value> {
        let db = self.db.connection();
        let count = |sql: &str| db.query_row(sql, [], |row| row.get::<_, i64>(0));
        let summary = "SELECT count(*) FROM sessions WHERE ended=1 AND needs_summary=1 AND raw_evicted=0 AND summary_failures<3";
        let recent = db.query_row(
            &format!("{summary} AND COALESCE(ended_at,last_activity)>=?1"),
            [now_ms() - 7 * 86_400_000],
            |row| row.get::<_, i64>(0),
        )?;
        Ok(json!({
            "sessionCount":count("SELECT count(*) FROM sessions")?,
            "documentCount":count("SELECT count(*) FROM documents")?,
            "standaloneDocumentCount":count("SELECT count(*) FROM documents WHERE session_id IS NULL")?,
            "needingSummaryCount":count(summary)?,"needingSummaryRecent7dCount":recent,
            "unrecoverableSummaryCount":count("SELECT count(*) FROM sessions WHERE needs_summary=1 AND raw_evicted=1")?,
            "needingDraftCount":count("SELECT count(*) FROM sessions WHERE needs_draft=1 AND draft_failures<3")?,
            "lastCollect":store::get_meta(db,"collect.last")?.and_then(|value|serde_json::from_str::<Value>(&value).ok())
        }))
    }
}

pub(crate) fn safe_name(value: &str) -> String {
    let value = value
        .chars()
        .map(|ch| {
            if ch.is_control() || "/\\:<>|\"?*".contains(ch) {
                '_'
            } else {
                ch
            }
        })
        .collect::<String>();
    let value = value.trim().trim_matches(['.', ' ']);
    let head = crate::prefix(value, 120).trim_end_matches(['.', ' ']);
    if head.is_empty() {
        "document".into()
    } else if crate::knowledge::reserved_name(head) {
        format!("_{head}")
    } else {
        head.into()
    }
}

const FILE_REMOVAL_PREFIX: &str = "raw.removeFile:";

pub(crate) fn queue_file_removal(tx: &rusqlite::Transaction<'_>, path: &str) -> Result<()> {
    store::set_meta(tx, &format!("{FILE_REMOVAL_PREFIX}{path}"), path)
}

pub(crate) fn remove_queued_files(db: &mut RawStore, root: &Path) -> Result<()> {
    let paths = {
        let mut stmt = db
            .connection()
            .prepare("SELECT value FROM meta WHERE key GLOB 'raw.removeFile:*'")?;
        stmt.query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    if paths.is_empty() {
        return Ok(());
    }
    // The index changes become durable before an unlink. A second writer cannot replace a file
    // between the retained-reference check and removing it.
    db.transaction(|tx| {
        for path in paths {
            let retained: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM sessions WHERE raw_path=?1 COLLATE NOCASE AND raw_bytes>0)
                OR EXISTS(SELECT 1 FROM documents WHERE rel_path=?1 COLLATE NOCASE)", [&path], |row| row.get(0))?;
            if !retained && let Err(error) = files::inside(root, &path).and_then(|file| files::remove(&file)) {
                tracing::warn!(%error, "Could not unlink evicted knowledge data");
                continue;
            }
            tx.execute("DELETE FROM meta WHERE key=?1", [format!("{FILE_REMOVAL_PREFIX}{path}")])?;
        }
        Ok(())
    })
}
