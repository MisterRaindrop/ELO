//! Read-only inspection of the database's main schema.

use rusqlite::{Connection, Result};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SchemaObject {
    pub kind: String,
    pub name: String,
    pub table: String,
    /// SQLite leaves this NULL for indexes backing a PRIMARY KEY or UNIQUE constraint.
    pub sql: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Column {
    pub position: i32,
    pub name: String,
    pub declared_type: String,
    pub not_null: bool,
    pub default_sql: Option<String>,
    /// Zero for non-key columns, otherwise the one-based position in the primary key.
    pub primary_key_position: i32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Index {
    pub name: String,
    pub unique: bool,
    pub origin: String,
    pub partial: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IndexColumn {
    pub position: i32,
    /// -1 denotes the rowid. -2 denotes an expression.
    pub column_id: i32,
    pub name: Option<String>,
    pub descending: bool,
    pub collation: String,
    pub is_key: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForeignKeyViolation {
    pub table: String,
    /// Absent for a WITHOUT ROWID table.
    pub rowid: Option<i64>,
    pub parent: String,
    pub foreign_key_id: i32,
}

pub fn user_version(db: &Connection) -> Result<i32> {
    db.pragma_query_value(None, "user_version", |row| row.get(0))
}

pub fn objects(db: &Connection) -> Result<Vec<SchemaObject>> {
    let mut stmt =
        db.prepare("SELECT type, name, tbl_name, sql FROM main.sqlite_schema ORDER BY type, name")?;
    stmt.query_map([], |row| {
        Ok(SchemaObject {
            kind: row.get(0)?,
            name: row.get(1)?,
            table: row.get(2)?,
            sql: row.get(3)?,
        })
    })?
    .collect()
}

pub fn tables(db: &Connection) -> Result<Vec<String>> {
    let mut stmt =
        db.prepare("SELECT name FROM main.sqlite_schema WHERE type = 'table' ORDER BY name")?;
    stmt.query_map([], |row| row.get(0))?.collect()
}

pub fn table_exists(db: &Connection, table: &str) -> Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?)",
        [table],
        |row| row.get(0),
    )
}

pub fn columns(db: &Connection, table: &str) -> Result<Vec<Column>> {
    let mut stmt = db.prepare(
        r#"SELECT cid, name, type, "notnull", dflt_value, pk
           FROM pragma_table_info(?, 'main') ORDER BY cid"#,
    )?;
    stmt.query_map([table], |row| {
        Ok(Column {
            position: row.get(0)?,
            name: row.get(1)?,
            declared_type: row.get(2)?,
            not_null: row.get(3)?,
            default_sql: row.get(4)?,
            primary_key_position: row.get(5)?,
        })
    })?
    .collect()
}

pub fn column_exists(db: &Connection, table: &str, column: &str) -> Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?, 'main') WHERE name = ?)",
        [table, column],
        |row| row.get(0),
    )
}

pub fn indexes(db: &Connection, table: &str) -> Result<Vec<Index>> {
    let mut stmt = db.prepare(
        r#"SELECT name, "unique", origin, partial FROM pragma_index_list(?, 'main') ORDER BY name"#,
    )?;
    stmt.query_map([table], |row| {
        Ok(Index {
            name: row.get(0)?,
            unique: row.get(1)?,
            origin: row.get(2)?,
            partial: row.get(3)?,
        })
    })?
    .collect()
}

pub fn index_columns(db: &Connection, index: &str) -> Result<Vec<IndexColumn>> {
    let mut stmt = db.prepare(
        "SELECT seqno, cid, name, desc, coll, key FROM pragma_index_xinfo(?, 'main') ORDER BY seqno",
    )?;
    stmt.query_map([index], |row| {
        Ok(IndexColumn {
            position: row.get(0)?,
            column_id: row.get(1)?,
            name: row.get(2)?,
            descending: row.get(3)?,
            collation: row.get(4)?,
            is_key: row.get(5)?,
        })
    })?
    .collect()
}

pub fn triggers(db: &Connection, table: Option<&str>) -> Result<Vec<SchemaObject>> {
    let mut stmt = db.prepare(
        "SELECT name, tbl_name, sql FROM main.sqlite_schema
         WHERE type = 'trigger' AND (?1 IS NULL OR tbl_name = ?1) ORDER BY name",
    )?;
    stmt.query_map([table], |row| {
        Ok(SchemaObject {
            kind: "trigger".into(),
            name: row.get(0)?,
            table: row.get(1)?,
            sql: row.get(2)?,
        })
    })?
    .collect()
}

/// Returns SQLite's diagnostics. A healthy database returns the single string `ok`.
pub fn integrity_check(db: &Connection) -> Result<Vec<String>> {
    let mut stmt = db.prepare("PRAGMA main.integrity_check")?;
    stmt.query_map([], |row| row.get(0))?.collect()
}

/// A database with valid foreign keys returns no rows.
pub fn foreign_key_check(db: &Connection) -> Result<Vec<ForeignKeyViolation>> {
    let mut stmt = db.prepare("PRAGMA main.foreign_key_check")?;
    stmt.query_map([], |row| {
        Ok(ForeignKeyViolation {
            table: row.get(0)?,
            rowid: row.get(1)?,
            parent: row.get(2)?,
            foreign_key_id: row.get(3)?,
        })
    })?
    .collect()
}
