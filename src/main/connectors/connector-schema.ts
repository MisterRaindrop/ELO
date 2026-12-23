/**
 * Bot connectors' tables: global settings, each Bot's connector settings and Who can ask, access
 * requests, webhooks (only a hash of each secret) with their recent calls, what Moshi has seen on each
 * linked PR or MR, GitHub orgs, GitLab hosts (the token itself is in the Keychain) and the comments
 * Moshi posted, so its own replies never wake a Bot again. Tables are created only when missing, so a
 * database rolled back past this version replays it.
 */
export const connectorsMigration = `
  CREATE TABLE IF NOT EXISTS connector_settings (
    key TEXT PRIMARY KEY CHECK (length(key) <= 64),
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS bot_connector_settings (
    bot_id TEXT PRIMARY KEY,
    settings_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS bot_access_policies (
    bot_id TEXT PRIMARY KEY,
    policy_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS bot_access_requests (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('github', 'gitlab')),
    host TEXT NOT NULL CHECK (length(host) <= 255),
    login TEXT NOT NULL CHECK (length(login) <= 255),
    name TEXT CHECK (name IS NULL OR length(name) <= 255),
    place TEXT NOT NULL CHECK (length(place) <= 500),
    url TEXT CHECK (url IS NULL OR length(url) <= 2000),
    excerpt TEXT NOT NULL CHECK (length(excerpt) <= 1000),
    held_json TEXT NOT NULL DEFAULT '[]',
    state TEXT NOT NULL CHECK (state IN ('waiting', 'granted', 'declined')),
    created_at INTEGER NOT NULL,
    decided_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS bot_access_requests_by_bot ON bot_access_requests (bot_id, state, created_at);
  CREATE TABLE IF NOT EXISTS bot_webhooks (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
    enabled INTEGER NOT NULL DEFAULT 1,
    filters_json TEXT NOT NULL DEFAULT '{}',
    secret_hash TEXT NOT NULL CHECK (length(secret_hash) = 64),
    secret_set_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    last_call_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS bot_webhooks_by_bot ON bot_webhooks (bot_id, created_at);
  CREATE TABLE IF NOT EXISTS bot_webhook_calls (
    id TEXT PRIMARY KEY,
    hook_id TEXT NOT NULL REFERENCES bot_webhooks(id) ON DELETE CASCADE,
    received_at INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('woke', 'ignored', 'refused', 'limited')),
    reason TEXT,
    subject TEXT,
    content_type TEXT,
    size INTEGER NOT NULL,
    sample INTEGER NOT NULL DEFAULT 0,
    preview TEXT NOT NULL,
    headers_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS bot_webhook_calls_by_hook ON bot_webhook_calls (hook_id, received_at);
  CREATE TABLE IF NOT EXISTS forge_watches (
    ref TEXT PRIMARY KEY,
    source TEXT NOT NULL CHECK (source IN ('github', 'gitlab')),
    state_json TEXT NOT NULL,
    finished INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS github_orgs (
    host TEXT NOT NULL,
    login TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('found', 'added')),
    account TEXT,
    added_at INTEGER NOT NULL,
    PRIMARY KEY (host, login)
  );
  CREATE TABLE IF NOT EXISTS gitlab_hosts (
    base_url TEXT PRIMARY KEY,
    username TEXT,
    token_ref TEXT NOT NULL,
    added_at INTEGER NOT NULL,
    last_error TEXT
  );
  CREATE TABLE IF NOT EXISTS forge_posted (
    source TEXT NOT NULL CHECK (source IN ('github', 'gitlab')),
    comment_id TEXT NOT NULL,
    ref TEXT NOT NULL,
    posted_at INTEGER NOT NULL,
    PRIMARY KEY (source, comment_id)
  );
  `;

/** Existing hooks remain generic with their hashes intact. Safe to replay after schema rollback. */
export function providerWebhooksMigration(db: import("node:sqlite").DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(bot_webhooks)").all() as Array<{ name: string; notnull: number }>;
  if (!columns.some((column) => column.name === "kind")) {
    db.exec("ALTER TABLE bot_webhooks ADD COLUMN kind TEXT NOT NULL DEFAULT 'generic' CHECK (kind IN ('generic', 'github', 'gitlab'))");
  }
  if (!columns.some((column) => column.name === "secret_ref")) db.exec("ALTER TABLE bot_webhooks ADD COLUMN secret_ref TEXT");
  if (columns.some((column) => column.name === "secret_hash" && column.notnull === 1)) {
    // Make the hash nullable without rebuilding the table or disturbing its calls' foreign keys.
    db.exec(`
      ALTER TABLE bot_webhooks ADD COLUMN saved_secret_hash TEXT CHECK (saved_secret_hash IS NULL OR length(saved_secret_hash) = 64);
      UPDATE bot_webhooks SET saved_secret_hash = secret_hash;
      ALTER TABLE bot_webhooks DROP COLUMN secret_hash;
      ALTER TABLE bot_webhooks RENAME COLUMN saved_secret_hash TO secret_hash;
    `);
  }
  db.exec(`CREATE TABLE IF NOT EXISTS bot_webhook_deliveries (
    hook_id TEXT NOT NULL REFERENCES bot_webhooks(id) ON DELETE CASCADE,
    delivery_id TEXT NOT NULL CHECK (length(delivery_id) BETWEEN 1 AND 1024),
    received_at INTEGER NOT NULL,
    PRIMARY KEY (hook_id, delivery_id)
  )`);
}
