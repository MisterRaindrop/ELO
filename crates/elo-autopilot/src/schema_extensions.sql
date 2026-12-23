CREATE TABLE autopilot_workspaces (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES autopilot_projects(id) ON DELETE CASCADE,
  settings_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE autopilot_tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES autopilot_projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'running', 'completed', 'cancelled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE autopilot_iterations (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES autopilot_runs(id) ON DELETE CASCADE,
  number INTEGER NOT NULL CHECK (number > 0),
  phase TEXT NOT NULL CHECK (phase IN ('planning', 'executing', 'verifying', 'design-review',
    'awaiting-approval', 'completed', 'failed', 'cancelled', 'paused')),
  prompt TEXT NOT NULL,
  summary TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (run_id, number)
);

CREATE TABLE autopilot_verification_runs (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES autopilot_runs(id) ON DELETE CASCADE,
  iteration_id TEXT REFERENCES autopilot_iterations(id) ON DELETE SET NULL,
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  passed INTEGER NOT NULL CHECK (passed IN (0, 1)),
  checks_json TEXT NOT NULL,
  at TEXT NOT NULL,
  UNIQUE (run_id, attempt)
);

CREATE TABLE autopilot_artifacts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES autopilot_runs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  path TEXT,
  data_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE autopilot_review_notes (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES autopilot_runs(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  capture_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE autopilot_control_tokens (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES autopilot_runs(id) ON DELETE CASCADE,
  worker_id TEXT REFERENCES autopilot_subworkers(id) ON DELETE CASCADE,
  digest TEXT NOT NULL UNIQUE,
  audience TEXT NOT NULL,
  depth INTEGER NOT NULL CHECK (depth >= 0),
  read_only INTEGER NOT NULL CHECK (read_only IN (0, 1)),
  can_approve INTEGER NOT NULL CHECK (can_approve IN (0, 1)),
  expires_at TEXT,
  created_at TEXT NOT NULL
);

-- Preserve the interrupted phase and the next follow-up across process restarts.
CREATE TABLE autopilot_run_checkpoints (
  id TEXT PRIMARY KEY REFERENCES autopilot_runs(id) ON DELETE CASCADE,
  resolve_backend INTEGER NOT NULL DEFAULT 0 CHECK (resolve_backend IN (0, 1)),
  prompt TEXT,
  worktree_setup_pending INTEGER NOT NULL DEFAULT 0 CHECK (worktree_setup_pending IN (0, 1))
);

CREATE INDEX autopilot_workspaces_by_project ON autopilot_workspaces(project_id);
CREATE INDEX autopilot_tasks_by_project ON autopilot_tasks(project_id);
CREATE INDEX autopilot_artifacts_by_run ON autopilot_artifacts(run_id, created_at);
CREATE INDEX autopilot_review_notes_by_run ON autopilot_review_notes(run_id, created_at);
CREATE INDEX autopilot_tokens_by_run ON autopilot_control_tokens(run_id, audience);
CREATE TRIGGER autopilot_verify_iteration_insert
BEFORE INSERT ON autopilot_verification_runs
WHEN NEW.iteration_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM autopilot_iterations WHERE id = NEW.iteration_id AND run_id = NEW.run_id
)
BEGIN SELECT RAISE(ABORT, 'Verification iteration belongs to a different run'); END;

CREATE TRIGGER autopilot_verify_iteration_update
BEFORE UPDATE OF iteration_id, run_id ON autopilot_verification_runs
WHEN NEW.iteration_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM autopilot_iterations WHERE id = NEW.iteration_id AND run_id = NEW.run_id
)
BEGIN SELECT RAISE(ABORT, 'Verification iteration belongs to a different run'); END;

CREATE TRIGGER autopilot_token_worker_insert
BEFORE INSERT ON autopilot_control_tokens
WHEN NEW.worker_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM autopilot_subworkers WHERE id = NEW.worker_id AND parent_run_id = NEW.run_id
)
BEGIN SELECT RAISE(ABORT, 'Token worker belongs to a different run'); END;

CREATE TRIGGER autopilot_token_worker_update
BEFORE UPDATE OF worker_id, run_id ON autopilot_control_tokens
WHEN NEW.worker_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM autopilot_subworkers WHERE id = NEW.worker_id AND parent_run_id = NEW.run_id
)
BEGIN SELECT RAISE(ABORT, 'Token worker belongs to a different run'); END;

INSERT INTO autopilot_rust_migrations(version) VALUES (1);
