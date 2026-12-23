// Chat connectors in the Core database: Slack apps, Discord bots and Linear workspaces (each token only
// as a Keychain reference), each Bot's Linear settings, the threads linked to Bot chats, and marks for
// messages already taken and comments Moshi posted.
import { randomUUID } from "node:crypto";
import {
  CHAT_LIMITS,
  defaultBotLinearSettings,
  type BotLinearSettings,
  type ChatSource,
  type ChatThreadState,
  type DiscordChannelView,
  type LinearPersonView,
  type LinearTeamView,
} from "../../shared/chat-connectors";
import type { CoreDatabase } from "../core/database";
import { redactSecrets } from "../workbench/git-actions/host-command";

/** Someone a turn acts for: a Slack team or discord.com or a Linear workspace, and their id there. */
export interface ChatSender {
  host: string;
  login: string;
  name?: string;
}

/** Text kept here is scrubbed first: nothing shaped like a credential reaches the window or the phone. */
function scrub(text: string | null, max: number): string | null {
  return text === null ? null : redactSecrets(text).slice(0, max);
}

export interface SlackAppRow {
  id: string;
  teamId: string;
  teamName: string;
  botUserId: string;
  botName: string;
  botId: string | null;
  botTokenRef: string;
  appTokenRef: string;
  ownerUserId: string | null;
  ownerName: string | null;
  addedAt: number;
  lastError: string | null;
}

export interface DiscordBotRow {
  id: string;
  botUserId: string;
  username: string;
  botId: string | null;
  tokenRef: string;
  ownerUserId: string | null;
  ownerName: string | null;
  messageContent: boolean;
  channels: string[];
  known: DiscordChannelView[];
  addedAt: number;
  lastError: string | null;
}

export interface LinearAccountRow {
  id: string;
  name: string;
  urlKey: string;
  viewer: LinearPersonView;
  teams: LinearTeamView[];
  people: LinearPersonView[];
  tokenRef: string;
  /** Events after this time are new (Linear's clock, epoch ms); null until the first read. */
  cursor: number | null;
  lastPollAt: number | null;
  lastError: string | null;
  addedAt: number;
}

/** One earlier turn of a thread, quoted to the Bot as material the next time. */
export interface ChatTurnMemory {
  who: string;
  text: string;
  reply: string | null;
}

export interface ChatThreadRow {
  id: string;
  source: ChatSource;
  connectionId: string;
  externalId: string;
  botId: string;
  conversationId: string;
  place: string;
  title: string;
  url: string | null;
  /** Where a reply goes: the source's own ids (a Slack channel and thread, a Discord channel, a Linear issue). */
  reply: Record<string, string>;
  state: ChatThreadState;
  /** The latest turn's token; a Resume button carries it, so an older one does nothing. */
  turnToken: string | null;
  /** The latest turn's note, for Resume. */
  lastNote: string | null;
  lastError: string | null;
  history: ChatTurnMemory[];
  /** Who the latest turn acts for. */
  senders: ChatSender[];
  createdAt: number;
  updatedAt: number;
}

function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function normalizeLinearSettings(botId: string, value: unknown): BotLinearSettings {
  const input = record(value);
  const id = (entry: unknown) => typeof entry === "string" && /^[\w-]{1,100}$/u.test(entry) ? entry : null;
  const teamIds = Array.isArray(input.teamIds) ? [...new Set(input.teamIds.map(id).filter((entry): entry is string => entry !== null))].slice(0, 50) : [];
  return { ...defaultBotLinearSettings(botId), accountId: id(input.accountId), userId: id(input.userId), teamIds, replies: input.replies === true };
}

type SlackRow = { id: string; team_id: string; team_name: string; bot_user_id: string; bot_name: string; bot_id: string | null; bot_token_ref: string; app_token_ref: string; owner_user_id: string | null; owner_name: string | null; added_at: number; last_error: string | null };
type DiscordRow = { id: string; bot_user_id: string; username: string; bot_id: string | null; token_ref: string; owner_user_id: string | null; owner_name: string | null; message_content: number; channels_json: string; known_json: string; added_at: number; last_error: string | null };
type LinearRow = { id: string; name: string; url_key: string; viewer_json: string; directory_json: string; token_ref: string; cursor: number | null; last_poll_at: number | null; last_error: string | null; added_at: number };
type ThreadRow = { id: string; source: ChatSource; connection_id: string; external_id: string; bot_id: string; conversation_id: string; place: string; title: string; url: string | null; reply_json: string; state: ChatThreadState; turn_token: string | null; last_note: string | null; last_error: string | null; history_json: string; senders_json: string; created_at: number; updated_at: number };

function slackOf(row: SlackRow): SlackAppRow {
  return {
    id: row.id, teamId: row.team_id, teamName: row.team_name, botUserId: row.bot_user_id, botName: row.bot_name, botId: row.bot_id,
    botTokenRef: row.bot_token_ref, appTokenRef: row.app_token_ref, ownerUserId: row.owner_user_id, ownerName: row.owner_name, addedAt: row.added_at, lastError: row.last_error,
  };
}

function discordOf(row: DiscordRow): DiscordBotRow {
  return {
    id: row.id, botUserId: row.bot_user_id, username: row.username, botId: row.bot_id, tokenRef: row.token_ref, ownerUserId: row.owner_user_id, ownerName: row.owner_name,
    messageContent: row.message_content === 1, channels: parseJson<string[]>(row.channels_json, []), known: parseJson<DiscordChannelView[]>(row.known_json, []), addedAt: row.added_at, lastError: row.last_error,
  };
}

function linearOf(row: LinearRow): LinearAccountRow {
  const directory = parseJson<{ teams?: LinearTeamView[]; people?: LinearPersonView[] }>(row.directory_json, {});
  return {
    id: row.id, name: row.name, urlKey: row.url_key, viewer: parseJson<LinearPersonView>(row.viewer_json, { id: "", name: "", displayName: "" }),
    teams: directory.teams ?? [], people: directory.people ?? [], tokenRef: row.token_ref, cursor: row.cursor, lastPollAt: row.last_poll_at, lastError: row.last_error, addedAt: row.added_at,
  };
}

function threadOf(row: ThreadRow): ChatThreadRow {
  return {
    id: row.id, source: row.source, connectionId: row.connection_id, externalId: row.external_id, botId: row.bot_id, conversationId: row.conversation_id,
    place: row.place, title: row.title, url: row.url, reply: parseJson<Record<string, string>>(row.reply_json, {}), state: row.state, turnToken: row.turn_token,
    lastNote: row.last_note, lastError: row.last_error, history: parseJson<ChatTurnMemory[]>(row.history_json, []), senders: parseJson<ChatSender[]>(row.senders_json, []),
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

/** Marks older than this are pruned: Slack and Discord redeliver within minutes, Linear reads after its cursor. */
const MARK_KEEP_MS = 14 * 24 * 60 * 60_000;

export class ChatConnectorStore {
  constructor(private readonly core: CoreDatabase, private readonly now: () => number = () => Date.now()) {}

  transaction<T>(work: () => T): T {
    return this.core.transaction(work);
  }

  // ---- Slack -------------------------------------------------------------------------------

  slackApps(): SlackAppRow[] {
    return (this.core.db.prepare("SELECT * FROM slack_apps ORDER BY added_at, id").all() as unknown as SlackRow[]).map(slackOf);
  }

  slackApp(id: string): SlackAppRow | undefined {
    const row = this.core.db.prepare("SELECT * FROM slack_apps WHERE id = ?").get(id) as SlackRow | undefined;
    return row ? slackOf(row) : undefined;
  }

  saveSlackApp(row: Omit<SlackAppRow, "addedAt" | "lastError" | "ownerUserId" | "ownerName">): SlackAppRow {
    this.core.db.prepare(`INSERT INTO slack_apps (id, team_id, team_name, bot_user_id, bot_name, bot_id, bot_token_ref, app_token_ref, added_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET team_id = excluded.team_id, team_name = excluded.team_name, bot_user_id = excluded.bot_user_id, bot_name = excluded.bot_name,
        bot_id = COALESCE(excluded.bot_id, bot_id), bot_token_ref = excluded.bot_token_ref, app_token_ref = excluded.app_token_ref, last_error = NULL`)
      .run(row.id, row.teamId, row.teamName.slice(0, 200), row.botUserId, row.botName.slice(0, 200), row.botId, row.botTokenRef, row.appTokenRef, this.now());
    return this.slackApp(row.id)!;
  }

  updateSlackApp(id: string, changes: Partial<Pick<SlackAppRow, "botId" | "ownerUserId" | "ownerName" | "lastError">>): SlackAppRow | undefined {
    const row = this.slackApp(id);
    if (!row) return undefined;
    const next = { ...row, ...changes };
    this.core.db.prepare("UPDATE slack_apps SET bot_id = ?, owner_user_id = ?, owner_name = ?, last_error = ? WHERE id = ?")
      .run(next.botId, next.ownerUserId, scrub(next.ownerName, 200), scrub(next.lastError, 500), id);
    return this.slackApp(id);
  }

  removeSlackApp(id: string): SlackAppRow | undefined {
    const row = this.slackApp(id);
    this.core.db.prepare("DELETE FROM slack_apps WHERE id = ?").run(id);
    return row;
  }

  // ---- Discord -----------------------------------------------------------------------------

  discordBots(): DiscordBotRow[] {
    return (this.core.db.prepare("SELECT * FROM discord_bots ORDER BY added_at, id").all() as unknown as DiscordRow[]).map(discordOf);
  }

  discordBot(id: string): DiscordBotRow | undefined {
    const row = this.core.db.prepare("SELECT * FROM discord_bots WHERE id = ?").get(id) as DiscordRow | undefined;
    return row ? discordOf(row) : undefined;
  }

  saveDiscordBot(row: Omit<DiscordBotRow, "addedAt" | "lastError" | "channels" | "known">): DiscordBotRow {
    this.core.db.prepare(`INSERT INTO discord_bots (id, bot_user_id, username, bot_id, token_ref, owner_user_id, owner_name, message_content, added_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET bot_user_id = excluded.bot_user_id, username = excluded.username, bot_id = COALESCE(excluded.bot_id, bot_id),
        token_ref = excluded.token_ref, owner_user_id = excluded.owner_user_id, owner_name = excluded.owner_name, message_content = excluded.message_content, last_error = NULL`)
      .run(row.id, row.botUserId, row.username.slice(0, 200), row.botId, row.tokenRef, row.ownerUserId, row.ownerName?.slice(0, 200) ?? null, row.messageContent ? 1 : 0, this.now());
    return this.discordBot(row.id)!;
  }

  updateDiscordBot(id: string, changes: Partial<Pick<DiscordBotRow, "botId" | "channels" | "known" | "lastError">>): DiscordBotRow | undefined {
    const row = this.discordBot(id);
    if (!row) return undefined;
    const next = { ...row, ...changes };
    this.core.db.prepare("UPDATE discord_bots SET bot_id = ?, channels_json = ?, known_json = ?, last_error = ? WHERE id = ?")
      .run(next.botId, JSON.stringify(next.channels.slice(0, CHAT_LIMITS.discordChannels)), JSON.stringify(next.known.slice(0, 500)), scrub(next.lastError, 500), id);
    return this.discordBot(id);
  }

  removeDiscordBot(id: string): DiscordBotRow | undefined {
    const row = this.discordBot(id);
    this.core.db.prepare("DELETE FROM discord_bots WHERE id = ?").run(id);
    return row;
  }

  // ---- Linear ------------------------------------------------------------------------------

  linearAccounts(): LinearAccountRow[] {
    return (this.core.db.prepare("SELECT * FROM linear_accounts ORDER BY added_at, id").all() as unknown as LinearRow[]).map(linearOf);
  }

  linearAccount(id: string): LinearAccountRow | undefined {
    const row = this.core.db.prepare("SELECT * FROM linear_accounts WHERE id = ?").get(id) as LinearRow | undefined;
    return row ? linearOf(row) : undefined;
  }

  saveLinearAccount(row: Pick<LinearAccountRow, "id" | "name" | "urlKey" | "viewer" | "teams" | "people" | "tokenRef">): LinearAccountRow {
    this.core.db.prepare(`INSERT INTO linear_accounts (id, name, url_key, viewer_json, directory_json, token_ref, added_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET name = excluded.name, url_key = excluded.url_key, viewer_json = excluded.viewer_json, directory_json = excluded.directory_json,
        token_ref = excluded.token_ref, last_error = NULL`)
      .run(row.id, row.name.slice(0, 200), row.urlKey, JSON.stringify(row.viewer), JSON.stringify({ teams: row.teams, people: row.people }), row.tokenRef, this.now());
    return this.linearAccount(row.id)!;
  }

  updateLinearAccount(id: string, changes: Partial<Pick<LinearAccountRow, "cursor" | "lastPollAt" | "lastError" | "teams" | "people">>): void {
    const row = this.linearAccount(id);
    if (!row) return;
    const next = { ...row, ...changes };
    this.core.db.prepare("UPDATE linear_accounts SET cursor = ?, last_poll_at = ?, last_error = ?, directory_json = ? WHERE id = ?")
      .run(next.cursor, next.lastPollAt, scrub(next.lastError, 500), JSON.stringify({ teams: next.teams, people: next.people }), id);
  }

  removeLinearAccount(id: string): LinearAccountRow | undefined {
    const row = this.linearAccount(id);
    this.core.db.prepare("DELETE FROM linear_accounts WHERE id = ?").run(id);
    return row;
  }

  linearSettings(botId: string): BotLinearSettings {
    const row = this.core.db.prepare("SELECT settings_json FROM bot_linear_settings WHERE bot_id = ?").get(botId) as { settings_json: string } | undefined;
    return normalizeLinearSettings(botId, parseJson(row?.settings_json, {}));
  }

  allLinearSettings(): BotLinearSettings[] {
    return (this.core.db.prepare("SELECT bot_id, settings_json FROM bot_linear_settings ORDER BY updated_at").all() as Array<{ bot_id: string; settings_json: string }>)
      .map((row) => normalizeLinearSettings(row.bot_id, parseJson(row.settings_json, {})));
  }

  saveLinearSettings(settings: BotLinearSettings): BotLinearSettings {
    const next = normalizeLinearSettings(settings.botId, settings);
    this.core.db.prepare(`INSERT INTO bot_linear_settings (bot_id, settings_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT (bot_id) DO UPDATE SET settings_json = excluded.settings_json, updated_at = excluded.updated_at`).run(next.botId, JSON.stringify(next), this.now());
    return next;
  }

  // ---- Linked threads ----------------------------------------------------------------------

  threads(options: { botId?: string; limit?: number } = {}): ChatThreadRow[] {
    const rows = this.core.db.prepare("SELECT * FROM chat_threads WHERE (? IS NULL OR bot_id = ?) ORDER BY updated_at DESC, id LIMIT ?")
      .all(options.botId ?? null, options.botId ?? null, Math.min(options.limit ?? CHAT_LIMITS.threadsListed, 500)) as unknown as ThreadRow[];
    return rows.map(threadOf);
  }

  thread(id: string): ChatThreadRow | undefined {
    const row = this.core.db.prepare("SELECT * FROM chat_threads WHERE id = ?").get(id) as ThreadRow | undefined;
    return row ? threadOf(row) : undefined;
  }

  threadFor(source: ChatSource, connectionId: string, externalId: string): ChatThreadRow | undefined {
    const row = this.core.db.prepare("SELECT * FROM chat_threads WHERE source = ? AND connection_id = ? AND external_id = ?").get(source, connectionId, externalId) as ThreadRow | undefined;
    return row ? threadOf(row) : undefined;
  }

  /** The thread's link, made on its first message; a later message keeps where it is and who it belongs to. */
  linkThread(input: Pick<ChatThreadRow, "source" | "connectionId" | "externalId" | "botId" | "conversationId" | "place" | "title" | "url" | "reply">): ChatThreadRow {
    const existing = this.threadFor(input.source, input.connectionId, input.externalId);
    if (existing && existing.botId === input.botId && existing.conversationId === input.conversationId) return existing;
    const now = this.now();
    if (existing) {
      // Another Bot answers there now (the connection was given to it): the link moves with it.
      this.core.db.prepare("UPDATE chat_threads SET bot_id = ?, conversation_id = ?, state = 'idle', turn_token = NULL, last_note = NULL, history_json = '[]', updated_at = ? WHERE id = ?")
        .run(input.botId, input.conversationId, now, existing.id);
      return this.thread(existing.id)!;
    }
    const id = `ct_${randomUUID()}`;
    this.core.db.prepare(`INSERT INTO chat_threads (id, source, connection_id, external_id, bot_id, conversation_id, place, title, url, reply_json, state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', ?, ?)`).run(
      id, input.source, input.connectionId, input.externalId.slice(0, 300), input.botId, input.conversationId, scrub(input.place, 300), scrub(input.title, 300) || "（无标题）",
      input.url?.slice(0, 2000) ?? null, JSON.stringify(input.reply), now, now,
    );
    return this.thread(id)!;
  }

  updateThread(id: string, changes: Partial<Pick<ChatThreadRow, "state" | "turnToken" | "lastNote" | "lastError" | "history" | "place" | "reply" | "senders">>): ChatThreadRow | undefined {
    const row = this.thread(id);
    if (!row) return undefined;
    const next = { ...row, ...changes };
    this.core.db.prepare(`UPDATE chat_threads SET state = ?, turn_token = ?, last_note = ?, last_error = ?, history_json = ?, place = ?, reply_json = ?, senders_json = ?, updated_at = ? WHERE id = ?`).run(
      next.state, next.turnToken, next.lastNote?.slice(0, 40_000) ?? null, scrub(next.lastError, 500),
      JSON.stringify(next.history.slice(-CHAT_LIMITS.historyTurns)), scrub(next.place, 300), JSON.stringify(next.reply), JSON.stringify(next.senders.slice(0, 10)), this.now(), id,
    );
    return this.thread(id);
  }

  /** The thread now goes on elsewhere (a Discord thread started once a held mention was allowed). */
  relinkThread(id: string, externalId: string, reply: Record<string, string>): ChatThreadRow | undefined {
    const row = this.thread(id);
    if (!row || this.threadFor(row.source, row.connectionId, externalId)) return row;
    this.core.db.prepare("UPDATE chat_threads SET external_id = ?, reply_json = ?, updated_at = ? WHERE id = ?").run(externalId.slice(0, 300), JSON.stringify(reply), this.now(), id);
    return this.thread(id);
  }

  removeThread(id: string): boolean {
    return Number(this.core.db.prepare("DELETE FROM chat_threads WHERE id = ?").run(id).changes) > 0;
  }

  removeThreadsOf(source: ChatSource, connectionId: string): void {
    this.core.db.prepare("DELETE FROM chat_threads WHERE source = ? AND connection_id = ?").run(source, connectionId);
  }

  // ---- Marks -------------------------------------------------------------------------------

  /** Marks `key` taken; false when it already was (a redelivered message, an event seen before). */
  mark(key: string): boolean {
    const result = this.core.db.prepare("INSERT OR IGNORE INTO chat_marks (key, at) VALUES (?, ?)").run(key.slice(0, 400), this.now());
    return Number(result.changes) > 0;
  }

  marked(key: string): boolean {
    return this.core.db.prepare("SELECT 1 FROM chat_marks WHERE key = ?").get(key.slice(0, 400)) !== undefined;
  }

  pruneMarks(): void {
    this.core.db.prepare("DELETE FROM chat_marks WHERE at < ?").run(this.now() - MARK_KEEP_MS);
  }
}
