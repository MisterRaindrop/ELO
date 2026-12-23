CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  agent_session_id TEXT NOT NULL,
  project TEXT,
  cwd TEXT,
  git_branch TEXT,
  remote_key TEXT,
  title TEXT,
  title_custom INTEGER NOT NULL DEFAULT 0,
  first_user TEXT,
  started_at INTEGER,
  ended_at INTEGER,
  last_activity INTEGER NOT NULL DEFAULT 0,
  ended INTEGER NOT NULL DEFAULT 0,
  needs_summary INTEGER NOT NULL DEFAULT 0,
  summary_failures INTEGER NOT NULL DEFAULT 0,
  needs_draft INTEGER NOT NULL DEFAULT 0,
  raw_evicted INTEGER NOT NULL DEFAULT 0,
  evicted_before INTEGER NOT NULL DEFAULT 0,
  raw_path TEXT NOT NULL,
  raw_bytes INTEGER NOT NULL DEFAULT 0,
  raw_members INTEGER NOT NULL DEFAULT 0,
  record_count INTEGER NOT NULL DEFAULT 0,
  text_bytes INTEGER NOT NULL DEFAULT 0,
  doc_bytes INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS sessions_raw_path ON sessions (raw_path COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS sessions_time ON sessions (ended_at);
CREATE INDEX IF NOT EXISTS sessions_host ON sessions (host_id, ended);
CREATE TABLE IF NOT EXISTS summaries (
  session_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  did TEXT NOT NULL,
  outcome TEXT NOT NULL,
  problems TEXT NOT NULL,
  key_commands TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS summaries_fts USING fts5 (session_id UNINDEXED, text, tokenize = "trigram");
CREATE TABLE IF NOT EXISTS cursors (
  host_id TEXT NOT NULL,
  path TEXT NOT NULL,
  agent TEXT NOT NULL,
  kind TEXT NOT NULL,
  session_id TEXT,
  subagent TEXT,
  offset INTEGER NOT NULL DEFAULT 0,
  line INTEGER NOT NULL DEFAULT 0,
  max_line INTEGER NOT NULL DEFAULT 0,
  mid_line INTEGER NOT NULL DEFAULT 0,
  tail TEXT,
  size INTEGER NOT NULL DEFAULT 0,
  mtime INTEGER NOT NULL DEFAULT 0,
  inode INTEGER,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (host_id, path)
);
CREATE INDEX IF NOT EXISTS cursors_session ON cursors (session_id);
CREATE TABLE IF NOT EXISTS records (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  role TEXT NOT NULL,
  src_path TEXT NOT NULL,
  src_line INTEGER NOT NULL,
  part INTEGER NOT NULL,
  hash TEXT NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS records_session ON records (session_id, idx);
CREATE INDEX IF NOT EXISTS records_source ON records (session_id, src_path, src_line, part);
CREATE INDEX IF NOT EXISTS records_time ON records (ts);
CREATE VIRTUAL TABLE IF NOT EXISTS records_fts USING fts5 (text, content = 'records', content_rowid = 'id', tokenize = "trigram");
CREATE TABLE IF NOT EXISTS writes (
  session_id TEXT NOT NULL,
  path TEXT NOT NULL,
  transcript_path TEXT NOT NULL,
  content TEXT,
  ts INTEGER NOT NULL,
  PRIMARY KEY (session_id, path)
);
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  source_host_id TEXT,
  origin TEXT NOT NULL DEFAULT 'collected',
  name TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  source_path TEXT,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS documents_session ON documents (session_id);
CREATE TABLE IF NOT EXISTS project_remotes (
  host_id TEXT NOT NULL,
  cwd TEXT NOT NULL,
  remote_key TEXT NOT NULL,
  PRIMARY KEY (host_id, cwd)
);
