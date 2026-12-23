import type { DatabaseSync } from "node:sqlite";

/**
 * Chat connectors' tables: Slack apps, Discord bots and Linear workspaces (their tokens only as
 * Keychain references), each Bot's Linear settings, the threads linked to Bot chats, and marks for
 * messages already taken (Slack and Discord redeliver after a reconnect) and comments Moshi posted.
 * Access requests may now come from Slack, Discord and Linear too: SQLite can't change a CHECK, so that
 * table is rebuilt with every request kept. Each change looks first, so a database rolled back past this
 * version replays it.
 */
export function chatConnectorsMigration(db: DatabaseSync): void {
  const requests = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bot_access_requests'").get() as { sql: string } | undefined;
  if (requests && !requests.sql.includes("'slack'")) {
    db.exec(`
      CREATE TABLE bot_access_requests_next (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('github', 'gitlab', 'slack', 'discord', 'linear')),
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
      INSERT INTO bot_access_requests_next (id, bot_id, source, host, login, name, place, url, excerpt, held_json, state, created_at, decided_at)
        SELECT id, bot_id, source, host, login, name, place, url, excerpt, held_json, state, created_at, decided_at FROM bot_access_requests;
      DROP TABLE bot_access_requests;
      ALTER TABLE bot_access_requests_next RENAME TO bot_access_requests;
      CREATE INDEX IF NOT EXISTS bot_access_requests_by_bot ON bot_access_requests (bot_id, state, created_at);
    `);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS slack_apps (
      id TEXT PRIMARY KEY CHECK (length(id) <= 40),
      team_id TEXT NOT NULL CHECK (length(team_id) <= 40),
      team_name TEXT NOT NULL,
      bot_user_id TEXT NOT NULL,
      bot_name TEXT NOT NULL,
      bot_id TEXT,
      bot_token_ref TEXT NOT NULL,
      app_token_ref TEXT NOT NULL,
      owner_user_id TEXT,
      owner_name TEXT,
      added_at INTEGER NOT NULL,
      last_error TEXT
    );
    CREATE TABLE IF NOT EXISTS discord_bots (
      id TEXT PRIMARY KEY CHECK (length(id) <= 30),
      bot_user_id TEXT NOT NULL,
      username TEXT NOT NULL,
      bot_id TEXT,
      token_ref TEXT NOT NULL,
      owner_user_id TEXT,
      owner_name TEXT,
      message_content INTEGER NOT NULL DEFAULT 0,
      channels_json TEXT NOT NULL DEFAULT '[]',
      known_json TEXT NOT NULL DEFAULT '[]',
      added_at INTEGER NOT NULL,
      last_error TEXT
    );
    CREATE TABLE IF NOT EXISTS linear_accounts (
      id TEXT PRIMARY KEY CHECK (length(id) <= 100),
      name TEXT NOT NULL,
      url_key TEXT NOT NULL,
      viewer_json TEXT NOT NULL,
      directory_json TEXT NOT NULL DEFAULT '{}',
      token_ref TEXT NOT NULL,
      cursor INTEGER,
      last_poll_at INTEGER,
      last_error TEXT,
      added_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS bot_linear_settings (
      bot_id TEXT PRIMARY KEY,
      settings_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chat_threads (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL CHECK (source IN ('slack', 'discord', 'linear')),
      connection_id TEXT NOT NULL,
      external_id TEXT NOT NULL CHECK (length(external_id) <= 300),
      bot_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      place TEXT NOT NULL CHECK (length(place) <= 300),
      title TEXT NOT NULL CHECK (length(title) <= 300),
      url TEXT CHECK (url IS NULL OR length(url) <= 2000),
      reply_json TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('idle', 'working', 'failed', 'held')),
      turn_token TEXT,
      last_note TEXT,
      last_error TEXT,
      history_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (source, connection_id, external_id)
    );
    CREATE INDEX IF NOT EXISTS chat_threads_by_bot ON chat_threads (bot_id, updated_at);
    CREATE TABLE IF NOT EXISTS chat_marks (
      key TEXT PRIMARY KEY CHECK (length(key) <= 400),
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS chat_marks_by_at ON chat_marks (at);
  `);
}

/**
 * Each linked thread keeps who its latest turn acts for, so Resume asks Who can ask about them again.
 * Added only when missing, so a database rolled back past this version replays it.
 */
export function chatThreadSendersMigration(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(chat_threads)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "senders_json")) db.exec("ALTER TABLE chat_threads ADD COLUMN senders_json TEXT NOT NULL DEFAULT '[]'");
}
