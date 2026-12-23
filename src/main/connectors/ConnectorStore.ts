// Bot connectors in the Core database: global settings, each Bot's connector settings and Who can
// ask, access requests, webhooks and their recent calls, what was seen on linked PRs and MRs, GitHub
// orgs, GitLab hosts and the comments Moshi posted. No secret is kept here: a webhook's secret only as
// its SHA-256 for generic hooks, a Keychain reference for provider hooks and GitLab tokens.
import type { CoreDatabase } from "../core/database";
import {
  BOT_ACCESS_MAX_PEOPLE,
  BOT_FORGE_RULES,
  DEFAULT_CONNECTOR_SETTINGS,
  WEBHOOK_LIMITS,
  defaultBotAccessPolicy,
  defaultBotConnectorSettings,
  forgeHost,
  forgeLogin,
  isAccessSource,
  type AccessSource,
  type BotAccessPerson,
  type BotAccessPolicy,
  type BotAccessRequest,
  type BotAccessRequestState,
  type BotConnectorSettings,
  type BotWebhookCall,
  type ConnectorGlobalSettings,
  type ForgeSource,
  type GitHubOrgView,
  type WebhookCallState,
  type WebhookKind,
} from "../../shared/bot-connectors";
import type { WebhookFilters } from "../../shared/webhook-matcher";

export interface StoredWebhook {
  id: string;
  botId: string;
  name: string;
  enabled: boolean;
  filters: WebhookFilters;
  kind: WebhookKind;
  secretHash: string | null;
  secretRef: string | null;
  secretSetAt: number;
  createdAt: number;
  lastCallAt: number | null;
}

/** What Moshi wakes a Bot with once a request is granted: the item and the note it would have had. */
export interface HeldWake {
  conversationId: string;
  itemUid: string | null;
  note: string;
  /**
   * Where a reply goes back, when the Bot may post one. A chat connector's `ref` is its linked thread's id
   * and `to` is where this very message's answer goes (one DM can hold several threads).
   */
  replyTo?: { source: AccessSource; ref: string; place: string; to?: Record<string, string> };
  /** A chat connector's sender, kept so Who can ask is asked about them again when it runs and before its reply goes out. */
  asker?: { kind: AccessSource; host: string; login: string; name?: string };
}

export interface StoredAccessRequest extends Omit<BotAccessRequest, "botName" | "held"> {
  held: HeldWake[];
}

export interface GitLabHostRow {
  baseUrl: string;
  username: string | null;
  tokenRef: string;
  addedAt: number;
  lastError: string | null;
}

const HELD_MAX = 10;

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

/** A stored or sent policy with only known values; anything unreadable falls back to the default. */
export function normalizePolicy(botId: string, value: unknown): BotAccessPolicy {
  const fallback = defaultBotAccessPolicy(botId);
  const input = record(value);
  const rule = (key: AccessSource) => (BOT_FORGE_RULES as readonly unknown[]).includes(input[key]) ? input[key] as BotAccessPolicy["github"] : fallback[key];
  const people = Array.isArray(input.people) ? input.people.flatMap((entry: unknown): BotAccessPerson[] => {
    const person = record(entry);
    const source = isAccessSource(person.source) ? person.source : null;
    const host = forgeHost(person.host);
    const login = forgeLogin(person.login);
    if (!source || !host || !login) return [];
    const name = typeof person.name === "string" && person.name.trim() ? person.name.trim().slice(0, 100) : undefined;
    return [{ source, host, login, ...(name ? { name } : {}), addedAt: typeof person.addedAt === "number" ? person.addedAt : 0 }];
  }).slice(0, BOT_ACCESS_MAX_PEOPLE) : [];
  return {
    botId,
    bots: input.bots === "off" ? "off" : input.bots === "allow" ? "allow" : fallback.bots,
    webhooks: input.webhooks === "off" ? "off" : input.webhooks === "allow" ? "allow" : fallback.webhooks,
    github: rule("github"),
    gitlab: rule("gitlab"),
    slack: rule("slack"),
    discord: rule("discord"),
    linear: rule("linear"),
    people,
  };
}

export function normalizeBotSettings(botId: string, value: unknown): BotConnectorSettings {
  const fallback = defaultBotConnectorSettings(botId);
  const input = record(value);
  const github = record(input.github);
  const gitlab = record(input.gitlab);
  const account = record(github.account);
  const host = typeof account.host === "string" ? account.host.trim().toLowerCase() : "";
  const user = typeof account.user === "string" ? account.user.trim() : "";
  const orgs = Array.isArray(github.orgs) ? github.orgs.filter((entry): entry is string => typeof entry === "string" && /^[a-z0-9.-]+(?::\d+)?\/[\w.-]{1,100}$/iu.test(entry)).slice(0, 50) : [];
  return {
    botId,
    github: {
      account: /^[a-z0-9.-]+(?::\d+)?$/u.test(host) && /^[\w.-]{1,100}$/u.test(user) ? { host, user } : null,
      replies: github.replies === true ? true : github.replies === false ? false : fallback.github.replies,
      orgs: [...new Set(orgs.map((entry) => entry.toLowerCase()))],
    },
    gitlab: { replies: gitlab.replies === true },
  };
}

export function normalizeGlobalSettings(value: unknown): ConnectorGlobalSettings {
  const input = record(value);
  const webhooks = record(input.webhooks);
  const port = typeof webhooks.port === "number" && Number.isInteger(webhooks.port) && webhooks.port >= 1024 && webhooks.port <= 65535 ? webhooks.port : DEFAULT_CONNECTOR_SETTINGS.webhooks.port;
  const minutes = typeof input.pollMinutes === "number" && Number.isFinite(input.pollMinutes) ? Math.round(input.pollMinutes) : DEFAULT_CONNECTOR_SETTINGS.pollMinutes;
  return {
    webhooks: { enabled: webhooks.enabled === true, lan: webhooks.lan === true, port },
    forgeEvents: input.forgeEvents === false ? false : DEFAULT_CONNECTOR_SETTINGS.forgeEvents,
    pollMinutes: Math.min(60, Math.max(1, minutes)),
  };
}

type HookRow = { id: string; bot_id: string; name: string; enabled: number; filters_json: string; kind: WebhookKind; secret_hash: string | null; secret_ref: string | null; secret_set_at: number; created_at: number; last_call_at: number | null };
type CallRow = { id: string; hook_id: string; received_at: number; state: WebhookCallState; reason: string | null; subject: string | null; content_type: string | null; size: number; sample: number; preview: string; headers_json: string };
type RequestRow = { id: string; bot_id: string; source: AccessSource; host: string; login: string; name: string | null; place: string; url: string | null; excerpt: string; held_json: string; state: BotAccessRequestState; created_at: number; decided_at: number | null };

function hookOf(row: HookRow): StoredWebhook {
  return {
    id: row.id, botId: row.bot_id, name: row.name, enabled: row.enabled === 1, filters: parseJson<WebhookFilters>(row.filters_json, {}),
    kind: row.kind, secretRef: row.secret_ref, secretHash: row.secret_hash, secretSetAt: row.secret_set_at, createdAt: row.created_at, lastCallAt: row.last_call_at,
  };
}

function callOf(row: CallRow): BotWebhookCall {
  return {
    id: row.id, hookId: row.hook_id, receivedAt: row.received_at, state: row.state, reason: row.reason, subject: row.subject,
    contentType: row.content_type, size: row.size, sample: row.sample === 1, preview: row.preview, headers: parseJson<Record<string, string>>(row.headers_json, {}),
  };
}

function requestOf(row: RequestRow): StoredAccessRequest {
  return {
    id: row.id, botId: row.bot_id, source: row.source, host: row.host, login: row.login, name: row.name, place: row.place, url: row.url,
    excerpt: row.excerpt, held: parseJson<HeldWake[]>(row.held_json, []), state: row.state, createdAt: row.created_at, decidedAt: row.decided_at,
  };
}

export class ConnectorStore {
  constructor(private readonly core: CoreDatabase, private readonly now: () => number = () => Date.now()) {}

  /** Runs `work` atomically. */
  transaction<T>(work: () => T): T {
    return this.core.transaction(work);
  }

  // ---- Global settings ---------------------------------------------------------------------

  settings(): ConnectorGlobalSettings {
    const row = this.core.db.prepare("SELECT value FROM connector_settings WHERE key = 'global'").get() as { value: string } | undefined;
    return normalizeGlobalSettings(parseJson(row?.value, {}));
  }

  saveSettings(next: ConnectorGlobalSettings): ConnectorGlobalSettings {
    const settings = normalizeGlobalSettings(next);
    this.core.db.prepare("INSERT INTO connector_settings (key, value) VALUES ('global', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(JSON.stringify(settings));
    return settings;
  }

  // ---- Per Bot -----------------------------------------------------------------------------

  botSettings(botId: string): BotConnectorSettings {
    const row = this.core.db.prepare("SELECT settings_json FROM bot_connector_settings WHERE bot_id = ?").get(botId) as { settings_json: string } | undefined;
    return normalizeBotSettings(botId, parseJson(row?.settings_json, {}));
  }

  saveBotSettings(settings: BotConnectorSettings): BotConnectorSettings {
    const next = normalizeBotSettings(settings.botId, settings);
    this.core.db.prepare(`INSERT INTO bot_connector_settings (bot_id, settings_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT (bot_id) DO UPDATE SET settings_json = excluded.settings_json, updated_at = excluded.updated_at`).run(next.botId, JSON.stringify(next), this.now());
    return next;
  }

  policy(botId: string): BotAccessPolicy {
    const row = this.core.db.prepare("SELECT policy_json FROM bot_access_policies WHERE bot_id = ?").get(botId) as { policy_json: string } | undefined;
    return normalizePolicy(botId, parseJson(row?.policy_json, {}));
  }

  savePolicy(policy: BotAccessPolicy): BotAccessPolicy {
    const next = normalizePolicy(policy.botId, policy);
    this.core.db.prepare(`INSERT INTO bot_access_policies (bot_id, policy_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT (bot_id) DO UPDATE SET policy_json = excluded.policy_json, updated_at = excluded.updated_at`).run(next.botId, JSON.stringify(next), this.now());
    return next;
  }

  // ---- Access requests ---------------------------------------------------------------------

  requests(options: { botId?: string; states?: readonly BotAccessRequestState[]; limit?: number } = {}): StoredAccessRequest[] {
    const states = JSON.stringify(options.states ?? ["waiting", "granted", "declined"]);
    // Pending requests stay actionable until answered; the history cap must not hide older waits.
    const waitingOnly = options.states?.length === 1 && options.states[0] === "waiting";
    const limit = waitingOnly && options.limit === undefined ? -1 : Math.min(options.limit ?? 50, 200);
    const rows = this.core.db.prepare(`SELECT * FROM bot_access_requests WHERE (? IS NULL OR bot_id = ?) AND state IN (SELECT value FROM json_each(?))
      ORDER BY created_at DESC LIMIT ?`).all(options.botId ?? null, options.botId ?? null, states, limit) as unknown as RequestRow[];
    return rows.map(requestOf);
  }

  request(id: string): StoredAccessRequest | undefined {
    const row = this.core.db.prepare("SELECT * FROM bot_access_requests WHERE id = ?").get(id) as RequestRow | undefined;
    return row ? requestOf(row) : undefined;
  }

  /** The person's latest request to this Bot, any state. */
  latestRequest(botId: string, source: AccessSource, host: string, login: string): StoredAccessRequest | undefined {
    const row = this.core.db.prepare(`SELECT * FROM bot_access_requests WHERE bot_id = ? AND source = ? AND lower(host) = lower(?) AND lower(login) = lower(?)
      ORDER BY created_at DESC LIMIT 1`).get(botId, source, host, login) as RequestRow | undefined;
    return row ? requestOf(row) : undefined;
  }

  insertRequest(request: Omit<StoredAccessRequest, "state" | "decidedAt">): StoredAccessRequest {
    this.core.db.prepare(`INSERT INTO bot_access_requests (id, bot_id, source, host, login, name, place, url, excerpt, held_json, state, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?)`).run(
      request.id, request.botId, request.source, request.host, request.login, request.name, request.place.slice(0, 500), request.url?.slice(0, 2000) ?? null,
      request.excerpt.slice(0, 1000), JSON.stringify(request.held.slice(-HELD_MAX)), request.createdAt,
    );
    return this.request(request.id)!;
  }

  /** Holds one more wake on a waiting request; the oldest goes once ten are held. */
  holdOnRequest(id: string, wake: HeldWake): void {
    const request = this.request(id);
    if (!request || request.state !== "waiting") return;
    this.core.db.prepare("UPDATE bot_access_requests SET held_json = ? WHERE id = ?").run(JSON.stringify([...request.held, wake].slice(-HELD_MAX)), id);
  }

  /**
   * Answers a waiting request; false when it was already answered. A decline drops what it held; a grant
   * keeps it until each message has been handed on (`setHeld` then keeps only what wasn't).
   */
  decideRequest(id: string, state: "granted" | "declined"): boolean {
    const result = this.core.db.prepare("UPDATE bot_access_requests SET state = ?, decided_at = ?, held_json = CASE WHEN ? = 'declined' THEN '[]' ELSE held_json END WHERE id = ? AND state = 'waiting'")
      .run(state, this.now(), state, id);
    return Number(result.changes) > 0;
  }

  /** What a granted request still holds: the messages that couldn't be handed on yet. */
  setHeld(id: string, held: readonly HeldWake[]): void {
    this.core.db.prepare("UPDATE bot_access_requests SET held_json = ? WHERE id = ? AND state = 'granted'").run(JSON.stringify(held.slice(-HELD_MAX)), id);
  }

  // ---- Webhooks ----------------------------------------------------------------------------

  hooks(botId?: string): StoredWebhook[] {
    const rows = (botId === undefined
      ? this.core.db.prepare("SELECT * FROM bot_webhooks ORDER BY created_at").all()
      : this.core.db.prepare("SELECT * FROM bot_webhooks WHERE bot_id = ? ORDER BY created_at").all(botId)) as unknown as HookRow[];
    return rows.map(hookOf);
  }

  hook(id: string): StoredWebhook | undefined {
    const row = this.core.db.prepare("SELECT * FROM bot_webhooks WHERE id = ?").get(id) as HookRow | undefined;
    return row ? hookOf(row) : undefined;
  }

  insertHook(hook: Omit<StoredWebhook, "lastCallAt">): StoredWebhook {
    this.core.db.prepare(`INSERT INTO bot_webhooks (id, bot_id, name, enabled, filters_json, kind, secret_hash, secret_ref, secret_set_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(hook.id, hook.botId, hook.name, hook.enabled ? 1 : 0, JSON.stringify(hook.filters), hook.kind, hook.secretHash, hook.secretRef, hook.secretSetAt, hook.createdAt);
    return this.hook(hook.id)!;
  }

  updateHook(id: string, changes: { name?: string; enabled?: boolean; filters?: WebhookFilters; secretHash?: string | null; secretRef?: string | null; secretSetAt?: number }): StoredWebhook | undefined {
    const hook = this.hook(id);
    if (!hook) return undefined;
    const next = { ...hook, ...changes };
    this.core.db.prepare("UPDATE bot_webhooks SET name = ?, enabled = ?, filters_json = ?, secret_hash = ?, secret_ref = ?, secret_set_at = ? WHERE id = ?")
      .run(next.name, next.enabled ? 1 : 0, JSON.stringify(next.filters), next.secretHash, next.secretRef, next.secretSetAt, id);
    return this.hook(id);
  }

  /** Atomically marks a verified GitHub delivery; only the newest callsKept ids survive per hook. */
  takeWebhookDelivery(hookId: string, deliveryId: string): boolean {
    return this.core.transaction(() => {
      const result = this.core.db.prepare("INSERT OR IGNORE INTO bot_webhook_deliveries (hook_id, delivery_id, received_at) VALUES (?, ?, ?)").run(hookId, deliveryId, this.now());
      this.core.db.prepare(`DELETE FROM bot_webhook_deliveries WHERE hook_id = ? AND rowid NOT IN (
        SELECT rowid FROM bot_webhook_deliveries WHERE hook_id = ? ORDER BY received_at DESC, rowid DESC LIMIT ?)`)
        .run(hookId, hookId, WEBHOOK_LIMITS.callsKept);
      return Number(result.changes) > 0;
    });
  }

  /** The synchronous handler and dedupe check share a write lock; only accepted work spends the id. */
  processWebhookDelivery<T>(hookId: string, deliveryId: string, work: () => { accepted: boolean; value: T }): T | undefined {
    return this.core.transaction(() => {
      if (this.core.db.prepare("SELECT 1 FROM bot_webhook_deliveries WHERE hook_id = ? AND delivery_id = ?").get(hookId, deliveryId)) return undefined;
      const result = work();
      if (result.accepted) this.takeWebhookDelivery(hookId, deliveryId);
      return result.value;
    });
  }

  deleteHook(id: string): boolean {
    return Number(this.core.db.prepare("DELETE FROM bot_webhooks WHERE id = ?").run(id).changes) > 0;
  }

  /** Keeps a call and prunes the hook's to the newest few. */
  insertCall(call: BotWebhookCall): void {
    this.core.transaction(() => {
      this.core.db.prepare(`INSERT INTO bot_webhook_calls (id, hook_id, received_at, state, reason, subject, content_type, size, sample, preview, headers_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        call.id, call.hookId, call.receivedAt, call.state, call.reason, call.subject, call.contentType, call.size, call.sample ? 1 : 0,
        call.preview.slice(0, WEBHOOK_LIMITS.previewChars), JSON.stringify(call.headers),
      );
      this.core.db.prepare("UPDATE bot_webhooks SET last_call_at = ? WHERE id = ?").run(call.receivedAt, call.hookId);
      this.core.db.prepare(`DELETE FROM bot_webhook_calls WHERE hook_id = ? AND id NOT IN (
        SELECT id FROM bot_webhook_calls WHERE hook_id = ? ORDER BY received_at DESC, rowid DESC LIMIT ?)`).run(call.hookId, call.hookId, WEBHOOK_LIMITS.callsKept);
    });
  }

  calls(hookId: string, limit: number = WEBHOOK_LIMITS.callsKept): BotWebhookCall[] {
    return (this.core.db.prepare("SELECT * FROM bot_webhook_calls WHERE hook_id = ? ORDER BY received_at DESC, rowid DESC LIMIT ?")
      .all(hookId, Math.min(limit, WEBHOOK_LIMITS.callsKept)) as unknown as CallRow[]).map(callOf);
  }

  // ---- Forge watches -----------------------------------------------------------------------

  watch<T>(ref: string): { state: T; finished: boolean } | undefined {
    const row = this.core.db.prepare("SELECT state_json, finished FROM forge_watches WHERE ref = ?").get(ref) as { state_json: string; finished: number } | undefined;
    return row ? { state: parseJson<T>(row.state_json, {} as T), finished: row.finished === 1 } : undefined;
  }

  saveWatch(ref: string, source: ForgeSource, state: unknown, finished: boolean): void {
    this.core.db.prepare(`INSERT INTO forge_watches (ref, source, state_json, finished, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (ref) DO UPDATE SET state_json = excluded.state_json, finished = excluded.finished, updated_at = excluded.updated_at`)
      .run(ref, source, JSON.stringify(state), finished ? 1 : 0, this.now());
  }

  notePosted(source: ForgeSource, ref: string, commentId: string): void {
    this.core.db.prepare("INSERT OR IGNORE INTO forge_posted (source, comment_id, ref, posted_at) VALUES (?, ?, ?, ?)").run(source, commentId, ref, this.now());
  }

  wasPosted(source: ForgeSource, commentId: string): boolean {
    return this.core.db.prepare("SELECT 1 FROM forge_posted WHERE source = ? AND comment_id = ?").get(source, commentId) !== undefined;
  }

  // ---- GitHub orgs and GitLab hosts --------------------------------------------------------

  orgs(): GitHubOrgView[] {
    return (this.core.db.prepare("SELECT host, login, source, account FROM github_orgs ORDER BY host, lower(login)").all() as unknown as GitHubOrgView[])
      .map((row) => ({ host: row.host, login: row.login, source: row.source, account: row.account ?? null }));
  }

  /** A typed org stays typed; a found one is refreshed. */
  saveOrg(org: GitHubOrgView): void {
    this.core.db.prepare(`INSERT INTO github_orgs (host, login, source, account, added_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (host, login) DO UPDATE SET account = COALESCE(excluded.account, account),
        source = CASE WHEN source = 'added' THEN 'added' ELSE excluded.source END`).run(org.host, org.login, org.source, org.account, this.now());
  }

  removeOrg(host: string, login: string): void {
    this.core.db.prepare("DELETE FROM github_orgs WHERE host = ? AND lower(login) = lower(?)").run(host, login);
  }

  /** Found orgs that Refresh no longer finds go; typed ones stay. */
  pruneFoundOrgs(keep: ReadonlySet<string>): void {
    for (const org of this.orgs()) if (org.source === "found" && !keep.has(`${org.host}/${org.login.toLowerCase()}`)) this.removeOrg(org.host, org.login);
  }

  gitlabHosts(): GitLabHostRow[] {
    return (this.core.db.prepare("SELECT * FROM gitlab_hosts ORDER BY base_url").all() as Array<{ base_url: string; username: string | null; token_ref: string; added_at: number; last_error: string | null }>)
      .map((row) => ({ baseUrl: row.base_url, username: row.username, tokenRef: row.token_ref, addedAt: row.added_at, lastError: row.last_error }));
  }

  saveGitlabHost(row: Omit<GitLabHostRow, "addedAt" | "lastError">): void {
    this.core.db.prepare(`INSERT INTO gitlab_hosts (base_url, username, token_ref, added_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (base_url) DO UPDATE SET username = excluded.username, token_ref = excluded.token_ref, last_error = NULL`).run(row.baseUrl, row.username, row.tokenRef, this.now());
  }

  setGitlabError(baseUrl: string, error: string | null): void {
    this.core.db.prepare("UPDATE gitlab_hosts SET last_error = ? WHERE base_url = ?").run(error?.slice(0, 500) ?? null, baseUrl);
  }

  removeGitlabHost(baseUrl: string): GitLabHostRow | undefined {
    const row = this.gitlabHosts().find((entry) => entry.baseUrl === baseUrl);
    this.core.db.prepare("DELETE FROM gitlab_hosts WHERE base_url = ?").run(baseUrl);
    return row;
  }
}
