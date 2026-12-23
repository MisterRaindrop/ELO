
      CREATE TABLE IF NOT EXISTS repo_watch_rules (
        id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('github', 'gitlab')), host TEXT NOT NULL, repo TEXT NOT NULL,
        triggers_json TEXT NOT NULL, target_branch TEXT, auto_reply INTEGER NOT NULL,
        enabled INTEGER NOT NULL, last_checked_at TEXT, last_error TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS repo_watch_rules_by_bot ON repo_watch_rules (bot_id, created_at);
      CREATE TABLE IF NOT EXISTS repo_rule_seen_events (
        rule_id TEXT NOT NULL REFERENCES repo_watch_rules(id) ON DELETE CASCADE,
        dedupe_key TEXT NOT NULL, pr_number INTEGER NOT NULL, head_sha TEXT NOT NULL,
        PRIMARY KEY (rule_id, dedupe_key)
      );
      CREATE INDEX IF NOT EXISTS repo_rule_seen_pr ON repo_rule_seen_events (rule_id, pr_number);
      CREATE TABLE IF NOT EXISTS repo_rule_pending_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
        rule_id TEXT NOT NULL REFERENCES repo_watch_rules(id) ON DELETE CASCADE,
        dedupe_key TEXT NOT NULL, payload_json TEXT NOT NULL,
        UNIQUE (rule_id, dedupe_key)
      );
      INSERT OR IGNORE INTO repo_rule_seen_events (rule_id, dedupe_key, pr_number, head_sha)
        SELECT rule_id, substr(dedupe_key, 1, instr(dedupe_key, ':')) || pr_number, pr_number, head_sha
        FROM repo_rule_seen_events
        WHERE dedupe_key IN ('opened:' || pr_number || ':' || head_sha, 'review_requested:' || pr_number || ':' || head_sha);
