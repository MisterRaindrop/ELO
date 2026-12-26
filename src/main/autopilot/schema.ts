/**
 * Clean SQLite schema for Moshi Autopilot IDE (v0.9).
 *
 * Designed to be executed either inside a CoreDatabase migration (v29)
 * or directly against an in-memory DatabaseSync instance in unit tests.
 */
export const AUTOPILOT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS autopilot_forges (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('github', 'gitlab')),
  name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  auth_mode TEXT NOT NULL CHECK (auth_mode IN ('cli', 'token')),
  has_token INTEGER NOT NULL DEFAULT 0 CHECK (has_token IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS autopilot_projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  location_kind TEXT NOT NULL CHECK (location_kind IN ('local', 'ssh')),
  location_host_id TEXT,
  path TEXT NOT NULL,
  forge_json TEXT,
  isolation TEXT NOT NULL DEFAULT 'worktree' CHECK (isolation IN ('worktree', 'direct_lock')),
  base_branch TEXT,
  default_backend TEXT NOT NULL,
  default_model TEXT,
  default_effort TEXT CHECK (default_effort IS NULL OR default_effort IN ('auto', 'low', 'medium', 'high', 'xhigh', 'max')),
  verify_commands_json TEXT NOT NULL DEFAULT '[]',
  symlinks_json TEXT NOT NULL DEFAULT '[]',
  copy_ignored_json TEXT NOT NULL DEFAULT '[]',
  setup_commands_json TEXT NOT NULL DEFAULT '[]',
  preview_url TEXT,
  cross_review_enabled INTEGER NOT NULL DEFAULT 0 CHECK (cross_review_enabled IN (0, 1)),
  cross_review_backend TEXT,
  cross_review_spec TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (
    (location_kind = 'local' AND location_host_id IS NULL)
    OR (location_kind = 'ssh' AND location_host_id IS NOT NULL AND length(location_host_id) > 0)
  )
);

CREATE TABLE IF NOT EXISTS autopilot_loops (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES autopilot_projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  run_kind TEXT NOT NULL CHECK (run_kind IN ('audit', 'fix_ci', 'fix_experiment', 'fix_review', 'general')),
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('schedule', 'continuous', 'watcher')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  prompt TEXT NOT NULL,
  read_only INTEGER NOT NULL DEFAULT 0 CHECK (read_only IN (0, 1)),
  backend TEXT,
  model TEXT,
  effort TEXT CHECK (effort IS NULL OR effort IN ('auto', 'low', 'medium', 'high', 'xhigh', 'max')),
  interval_minutes INTEGER NOT NULL DEFAULT 15 CHECK (interval_minutes >= 1),
  daily_time TEXT,
  watcher_json TEXT,
  verify_commands_json TEXT,
  cross_review_enabled INTEGER CHECK (cross_review_enabled IS NULL OR cross_review_enabled IN (0, 1)),
  last_triggered_at TEXT,
  last_fingerprint TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS autopilot_loops_by_project
  ON autopilot_loops (project_id, created_at);

CREATE TABLE IF NOT EXISTS autopilot_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES autopilot_projects(id) ON DELETE CASCADE,
  loop_id TEXT REFERENCES autopilot_loops(id) ON DELETE SET NULL,
  task_id TEXT,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('audit', 'fix_ci', 'fix_experiment', 'fix_review', 'general')),
  trigger TEXT NOT NULL CHECK (trigger IN ('manual', 'schedule', 'continuous', 'watcher')),
  read_only INTEGER NOT NULL DEFAULT 0 CHECK (read_only IN (0, 1)),
  backend TEXT NOT NULL,
  model TEXT,
  effort TEXT CHECK (effort IS NULL OR effort IN ('auto', 'low', 'medium', 'high', 'xhigh', 'max')),
  state TEXT NOT NULL CHECK (state IN (
    'queued',
    'preparing',
    'running',
    'verifying',
    'cross_reviewing',
    'waiting_decision',
    'waiting_approval',
    'rate_limited',
    'paused',
    'inbox_ready',
    'silent_done',
    'merged',
    'pr_opened',
    'discarded',
    'failed',
    'cancelled'
  )),
  session_id TEXT,
  worktree_json TEXT,
  rounds INTEGER NOT NULL DEFAULT 0 CHECK (rounds >= 0),
  max_rounds INTEGER NOT NULL CHECK (max_rounds >= 1),
  verify_retries INTEGER NOT NULL DEFAULT 0 CHECK (verify_retries >= 0),
  max_verify_retries INTEGER NOT NULL CHECK (max_verify_retries >= 0),
  review_retries INTEGER NOT NULL DEFAULT 0 CHECK (review_retries >= 0),
  max_review_retries INTEGER NOT NULL CHECK (max_review_retries >= 0),
  verify_commands_json TEXT,
  cross_review_enabled INTEGER CHECK (cross_review_enabled IS NULL OR cross_review_enabled IN (0, 1)),
  summary TEXT,
  last_verification_json TEXT,
  last_cross_review_json TEXT,
  rate_limit_resets_at TEXT,
  failure TEXT,
  ship_url TEXT,
  fingerprint TEXT,
  unread INTEGER NOT NULL DEFAULT 0 CHECK (unread IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);

CREATE INDEX IF NOT EXISTS autopilot_runs_by_state
  ON autopilot_runs (state, updated_at DESC);

CREATE INDEX IF NOT EXISTS autopilot_runs_state_created
  ON autopilot_runs (state, created_at);

CREATE INDEX IF NOT EXISTS autopilot_runs_by_project
  ON autopilot_runs (project_id, created_at DESC);

CREATE INDEX IF NOT EXISTS autopilot_runs_by_task
  ON autopilot_runs (task_id, updated_at DESC)
  WHERE task_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS autopilot_runs_by_loop_finish
  ON autopilot_runs (loop_id, finished_at DESC)
  WHERE loop_id IS NOT NULL AND finished_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS autopilot_runs_by_fingerprint
  ON autopilot_runs (loop_id, fingerprint, created_at DESC)
  WHERE fingerprint IS NOT NULL;

CREATE TABLE IF NOT EXISTS autopilot_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  run_id TEXT NOT NULL REFERENCES autopilot_runs(id) ON DELETE CASCADE,
  at TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN (
    'state',
    'turn',
    'tool',
    'verify',
    'cross_review',
    'worker',
    'decision',
    'approval',
    'comment_batch',
    'browser',
    'rate_limit',
    'error',
    'ship'
  )),
  title TEXT NOT NULL,
  detail TEXT
);

CREATE INDEX IF NOT EXISTS autopilot_events_by_run
  ON autopilot_events (run_id, seq);

CREATE TABLE IF NOT EXISTS autopilot_findings (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES autopilot_runs(id) ON DELETE CASCADE,
  severity TEXT NOT NULL CHECK (severity IN ('high', 'medium', 'low')),
  title TEXT NOT NULL,
  file TEXT,
  line INTEGER,
  evidence TEXT NOT NULL,
  reproduced INTEGER NOT NULL DEFAULT 0 CHECK (reproduced IN (0, 1)),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS autopilot_findings_by_run
  ON autopilot_findings (run_id, created_at);

CREATE TABLE IF NOT EXISTS autopilot_decisions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES autopilot_runs(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  question TEXT NOT NULL,
  options_json TEXT NOT NULL DEFAULT '[]',
  allow_custom INTEGER NOT NULL DEFAULT 1 CHECK (allow_custom IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'cancelled')),
  answer TEXT,
  answered_by TEXT CHECK (answered_by IS NULL OR answered_by IN ('desktop', 'mobile')),
  created_at TEXT NOT NULL,
  answered_at TEXT
);

CREATE INDEX IF NOT EXISTS autopilot_decisions_by_run
  ON autopilot_decisions (run_id, created_at);

CREATE INDEX IF NOT EXISTS autopilot_decisions_by_status
  ON autopilot_decisions (status, created_at);

CREATE TABLE IF NOT EXISTS autopilot_approvals (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES autopilot_runs(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  detail TEXT NOT NULL,
  risk TEXT NOT NULL CHECK (risk IN ('low', 'high', 'hard_floor')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'approved', 'denied')),
  decided_by TEXT CHECK (decided_by IS NULL OR decided_by IN ('desktop', 'mobile', 'auto')),
  created_at TEXT NOT NULL,
  decided_at TEXT
);

CREATE INDEX IF NOT EXISTS autopilot_approvals_by_run
  ON autopilot_approvals (run_id, created_at);

CREATE INDEX IF NOT EXISTS autopilot_approvals_by_status
  ON autopilot_approvals (status, created_at);

CREATE TABLE IF NOT EXISTS autopilot_comments (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES autopilot_runs(id) ON DELETE CASCADE,
  file_path TEXT NOT NULL,
  line INTEGER NOT NULL CHECK (line >= 0),
  side TEXT NOT NULL CHECK (side IN ('old', 'new')),
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sent', 'resolved')),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS autopilot_comments_by_run
  ON autopilot_comments (run_id, created_at);

CREATE TABLE IF NOT EXISTS autopilot_subworkers (
  id TEXT PRIMARY KEY,
  parent_run_id TEXT NOT NULL REFERENCES autopilot_runs(id) ON DELETE CASCADE,
  backend TEXT NOT NULL,
  prompt TEXT NOT NULL,
  read_only INTEGER NOT NULL DEFAULT 0 CHECK (read_only IN (0, 1)),
  cwd TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('running', 'completed', 'failed', 'cancelled')),
  result TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE INDEX IF NOT EXISTS autopilot_subworkers_by_parent
  ON autopilot_subworkers (parent_run_id, created_at);

CREATE TABLE IF NOT EXISTS autopilot_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;
