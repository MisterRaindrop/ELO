use elo_protocol::error::{CoreError, CoreResult};
use rusqlite::{Connection, OptionalExtension, Row};
use time::OffsetDateTime;

use super::{SqliteBotStore, db_error, encode, json_cell, query_many};
use crate::{
    conflict, id, require_text,
    tasks::{TaskDraft, TaskRecord},
    timestamp,
};

fn task_row(row: &Row<'_>) -> rusqlite::Result<TaskRecord> {
    Ok(TaskRecord {
        id: row.get("id")?,
        draft: json_cell(row, "body_json")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
        revision: row.get("revision")?,
    })
}

fn task(db: &Connection, id: &str) -> CoreResult<Option<TaskRecord>> {
    db.query_row("SELECT * FROM elo_bot_tasks WHERE id=?1", [id], task_row)
        .optional()
        .map_err(db_error)
}

fn check_task(db: &Connection, id: &str, revision: u64) -> CoreResult<TaskRecord> {
    let current = task(db, id)?.ok_or_else(|| CoreError::not_found("Task not found"))?;
    if current.revision != revision {
        return Err(conflict("Task revision changed"));
    }
    Ok(current)
}

fn update(
    db: &Connection,
    current: TaskRecord,
    draft: TaskDraft,
    at: &str,
) -> CoreResult<TaskRecord> {
    db.query_row(
        "UPDATE elo_bot_tasks SET body_json=?2,stage=?3,updated_at=?4,revision=revision+1,
         position=CASE WHEN stage=?3 THEN position ELSE (SELECT COALESCE(MAX(position),0)+1 FROM elo_bot_tasks) END
         WHERE id=?1 RETURNING *", (&current.id, encode(&draft)?, &draft.stage, at), task_row,
    ).map_err(db_error)
}

pub(super) fn complete_linked_task(db: &Connection, id: &str, at: &str) -> CoreResult<bool> {
    let Some(current) = task(db, id)? else {
        return Ok(false);
    };
    if current.draft.completed {
        return Ok(false);
    }
    let mut draft = current.draft.clone();
    draft.completed = true;
    update(db, current, draft, at)?;
    Ok(true)
}

impl SqliteBotStore {
    pub(super) fn get_task(&self, id: &str) -> CoreResult<Option<TaskRecord>> {
        self.read(|db| task(db, id))
    }

    pub(super) fn list_tasks(&self) -> CoreResult<Vec<TaskRecord>> {
        self.read(|db| {
            query_many(
                db,
                "SELECT * FROM elo_bot_tasks ORDER BY position,rowid",
                [],
                task_row,
            )
        })
    }

    pub(super) fn create_task(
        &self,
        draft: TaskDraft,
        now: OffsetDateTime,
    ) -> CoreResult<TaskRecord> {
        draft.validate()?;
        let at = timestamp(now)?;
        let key = id("task");
        self.write(|tx| tx.query_row(
            "INSERT INTO elo_bot_tasks (id,body_json,stage,position,revision,created_at,updated_at)
             VALUES (?1,?2,?3,(SELECT COALESCE(MAX(position),0)+1 FROM elo_bot_tasks),1,?4,?4) RETURNING *",
            (&key, encode(&draft)?, &draft.stage, &at), task_row,
        ).map_err(db_error))
    }

    pub(super) fn update_task(
        &self,
        id: &str,
        revision: u64,
        draft: TaskDraft,
        now: OffsetDateTime,
    ) -> CoreResult<TaskRecord> {
        draft.validate()?;
        let at = timestamp(now)?;
        self.write(|tx| update(tx, check_task(tx, id, revision)?, draft, &at))
    }

    pub(super) fn move_task(
        &self,
        id: &str,
        revision: u64,
        stage: &str,
        before: Option<&str>,
        now: OffsetDateTime,
    ) -> CoreResult<TaskRecord> {
        require_text(stage, "Task stage", 200)?;
        let at = timestamp(now)?;
        self.write(|tx| {
            let current = check_task(tx, id, revision)?;
            if before == Some(id) {
                if current.draft.stage == stage {
                    return Ok(current);
                }
                return Err(CoreError::invalid_argument(
                    "Cannot move a task before itself in another stage",
                ));
            }
            let position: Option<i64> = before
                .map(|before| {
                    tx.query_row(
                        "SELECT position FROM elo_bot_tasks WHERE id=?1 AND stage=?2",
                        (before, stage),
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(db_error)?
                    .ok_or_else(|| {
                        CoreError::not_found("Destination task not found in the requested stage")
                    })
                })
                .transpose()?;
            let mut draft = current.draft.clone();
            draft.stage = stage.into();
            let result = update(tx, current, draft, &at)?;
            let target = if let Some(position) = position {
                position
            } else {
                tx.query_row(
                    "SELECT COALESCE(MAX(position),0)+1 FROM elo_bot_tasks",
                    [],
                    |row| row.get(0),
                )
                .map_err(db_error)?
            };
            tx.execute(
                "UPDATE elo_bot_tasks SET position=position+1 WHERE id<>?1 AND position>=?2",
                (id, target),
            )
            .map_err(db_error)?;
            tx.execute(
                "UPDATE elo_bot_tasks SET position=?2 WHERE id=?1",
                (id, target),
            )
            .map_err(db_error)?;
            Ok(result)
        })
    }

    pub(super) fn remove_task(&self, id: &str, revision: u64) -> CoreResult<bool> {
        self.write(|tx| {
            if task(tx, id)?.is_none() {
                return Ok(false);
            }
            check_task(tx, id, revision)?;
            tx.execute("DELETE FROM task_links WHERE task_id=?1", [id])
                .map_err(db_error)?;
            Ok(tx
                .execute("DELETE FROM elo_bot_tasks WHERE id=?1", [id])
                .map_err(db_error)?
                > 0)
        })
    }
}
