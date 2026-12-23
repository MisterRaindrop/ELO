import { randomUUID } from "node:crypto";
import {
  isRepoRuleSource, isRepoRuleTrigger, normalizeRepoSlug,
  type RepoRuleDraft, type RepoRuleEvent, type RepoRuleRecord,
} from "../../shared/repo-rules";
import type { CoreDatabase } from "../core/database";

type RuleRow = {
  id: string; bot_id: string; conversation_id: string; source: RepoRuleRecord["source"];
  host: string; repo: string; triggers_json: string; target_branch: string | null;
  auto_reply: number; enabled: number; last_checked_at: string | null; last_error: string | null;
  created_at: string; updated_at: string;
};

function ruleOf(row: RuleRow): RepoRuleRecord {
  return {
    id: row.id, botId: row.bot_id, conversationId: row.conversation_id, source: row.source,
    host: row.host, repo: row.repo, triggers: JSON.parse(row.triggers_json),
    targetBranch: row.target_branch ?? undefined, autoReply: row.auto_reply === 1, enabled: row.enabled === 1,
    lastCheckedAt: row.last_checked_at ?? undefined, lastError: row.last_error ?? undefined,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

/** A DNS hostname, optionally with a GitLab HTTPS port. Match URL.host's canonical port spelling. */
export function normalizeRepoRuleHost(raw: string, source: RepoRuleRecord["source"] = "github"): string {
  const [host, port, ...rest] = raw.trim().toLowerCase().split(":");
  if (!host || host.length > 253 || !host.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
    || rest.length || (port !== undefined && (source !== "gitlab" || !/^\d{1,5}$/u.test(port) || Number(port) < 1 || Number(port) > 65535))) {
    throw new Error("请填写有效的仓库主机名（例如 github.com），不要带协议或路径。");
  }
  const url = new URL(`https://${host}${port === undefined ? "" : `:${port}`}`);
  if (url.hostname !== host) throw new Error("仓库主机名无效。");
  return url.host;
}

/** Idempotent local schema, owned by this module so CoreDatabase and shared contracts stay unchanged. */
export class RepoRuleStore {
  constructor(private readonly core: CoreDatabase, private readonly now: () => number = Date.now) {
    core.db.exec(`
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
    `);
    // Keep the oldest still-pending handoff when several old head-scoped rows describe the same opening/request.
    this.core.transaction(() => {
      const legacy = core.db.prepare(`SELECT p.id, substr(p.dedupe_key, 1, instr(p.dedupe_key, ':')) || s.pr_number AS stable
        FROM repo_rule_pending_events p JOIN repo_rule_seen_events s ON s.rule_id = p.rule_id AND s.dedupe_key = p.dedupe_key
        WHERE p.dedupe_key IN ('opened:' || s.pr_number || ':' || s.head_sha, 'review_requested:' || s.pr_number || ':' || s.head_sha)
        ORDER BY p.seq`).all() as Array<{ id: string; stable: string }>;
      const move = core.db.prepare(`UPDATE OR IGNORE repo_rule_pending_events SET dedupe_key = ?, payload_json = json_set(payload_json, '$.dedupeKey', ?) WHERE id = ?`);
      for (const { id, stable } of legacy) {
        if (!move.run(stable, stable, id).changes) this.deletePending(id);
      }
    });
  }

  list(botId?: string): RepoRuleRecord[] {
    const rows = botId === undefined
      ? this.core.db.prepare("SELECT * FROM repo_watch_rules ORDER BY created_at, rowid").all()
      : this.core.db.prepare("SELECT * FROM repo_watch_rules WHERE bot_id = ? ORDER BY created_at, rowid").all(botId);
    return (rows as RuleRow[]).map(ruleOf);
  }

  get(id: string): RepoRuleRecord | undefined {
    const row = this.core.db.prepare("SELECT * FROM repo_watch_rules WHERE id = ?").get(id) as RuleRow | undefined;
    return row ? ruleOf(row) : undefined;
  }

  transaction<T>(work: () => T): T { return this.core.transaction(work); }

  save(draft: RepoRuleDraft): RepoRuleRecord {
    if (!isRepoRuleSource(draft.source)) throw new Error("不支持的仓库来源。");
    if (typeof draft.botId !== "string" || !draft.botId.trim()) throw new Error("缺少 Bot ID。");
    if (typeof draft.repo !== "string") throw new Error("请填写仓库路径。");
    const repo = normalizeRepoSlug(draft.repo);
    const parts = repo.split("/");
    if (repo.length > 500 || parts.length < 2 || (draft.source === "github" && parts.length !== 2)
      || !parts.every((part) => /^[\w.-]+$/u.test(part) && part !== "." && part !== ".." && !part.startsWith("-"))) {
      throw new Error("仓库路径应为 owner/repo，GitLab 也支持多层群组路径。");
    }
    if (!Array.isArray(draft.triggers) || !draft.triggers.length || !draft.triggers.every(isRepoRuleTrigger)) {
      throw new Error("请至少选择一个有效的触发条件。");
    }
    if (typeof draft.enabled !== "boolean" || (draft.autoReply !== undefined && typeof draft.autoReply !== "boolean")) {
      throw new Error("启用和自动回复必须为布尔值。");
    }
    if (draft.host !== undefined && typeof draft.host !== "string") throw new Error("仓库主机名无效。");
    const host = normalizeRepoRuleHost(draft.host?.trim() || (draft.source === "github" ? "github.com" : ""), draft.source);
    if (draft.targetBranch !== undefined && (typeof draft.targetBranch !== "string" || /[\r\n\x00]/u.test(draft.targetBranch) || draft.targetBranch.length > 255)) {
      throw new Error("目标分支无效。");
    }
    if (draft.conversationId !== undefined && typeof draft.conversationId !== "string") throw new Error("会话 ID 无效。");
    return this.core.transaction(() => {
      const previous = draft.id ? this.get(draft.id) : undefined;
      if (draft.id && !previous) throw new Error("仓库规则不存在。");
      if (previous && previous.botId !== draft.botId) throw new Error("不能修改其他 Bot 的仓库规则。");
      const id = previous?.id ?? randomUUID();
      const at = new Date(this.now()).toISOString();
      // A changed repository is a new watch. Old queued events must never reach the new target.
      const changedRepo = previous && (previous.source !== draft.source || previous.host !== host || previous.repo !== repo);
      const targetBranch = draft.targetBranch?.trim() || undefined;
      const conversationId = draft.conversationId?.trim() ?? previous?.conversationId ?? "";
      if (previous && (changedRepo || previous.targetBranch !== targetBranch || previous.conversationId !== conversationId || !draft.enabled)) {
        this.core.db.prepare("DELETE FROM repo_rule_pending_events WHERE rule_id = ?").run(id);
      } else if (previous && previous.triggers.some((trigger) => !draft.triggers.includes(trigger))) {
        this.core.db.prepare(`DELETE FROM repo_rule_pending_events WHERE rule_id = ?
          AND json_extract(payload_json, '$.trigger') NOT IN (SELECT value FROM json_each(?))`)
          .run(id, JSON.stringify(draft.triggers));
      }
      if (changedRepo) {
        this.core.db.prepare("DELETE FROM repo_rule_seen_events WHERE rule_id = ?").run(id);
      }
      this.core.db.prepare(`
        INSERT INTO repo_watch_rules (id, bot_id, conversation_id, source, host, repo, triggers_json,
          target_branch, auto_reply, enabled, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET conversation_id = excluded.conversation_id, source = excluded.source,
          host = excluded.host, repo = excluded.repo, triggers_json = excluded.triggers_json,
          target_branch = excluded.target_branch, auto_reply = excluded.auto_reply,
          enabled = excluded.enabled, updated_at = excluded.updated_at
      `).run(id, draft.botId, conversationId, draft.source, host, repo,
        JSON.stringify([...new Set(draft.triggers)]), targetBranch ?? null,
        (draft.autoReply ?? previous?.autoReply ?? false) ? 1 : 0, draft.enabled ? 1 : 0, previous?.createdAt ?? at, at);
      if (changedRepo) this.recordCheck(id, { at: null, error: null });
      return this.get(id)!;
    });
  }

  delete(id: string): void {
    this.core.db.prepare("DELETE FROM repo_watch_rules WHERE id = ?").run(id);
  }

  deleteByBot(botId: string): void {
    this.core.db.prepare("DELETE FROM repo_watch_rules WHERE bot_id = ?").run(botId);
  }

  recordCheck(id: string, { at, error }: { at: string | null; error?: string | null }): void {
    this.core.db.prepare("UPDATE repo_watch_rules SET last_checked_at = ?, last_error = ? WHERE id = ?")
      .run(at, error ?? null, id);
  }

  hasSeen(ruleId: string, dedupeKey: string): boolean {
    return this.core.db.prepare("SELECT 1 FROM repo_rule_seen_events WHERE rule_id = ? AND dedupe_key = ?").get(ruleId, dedupeKey) !== undefined;
  }

  /** Observation markers establish a durable baseline even when only head_updated is enabled. */
  hasSeenPr(ruleId: string, prNumber: number): boolean {
    return this.core.db.prepare("SELECT 1 FROM repo_rule_seen_events WHERE rule_id = ? AND pr_number = ? LIMIT 1").get(ruleId, prNumber) !== undefined;
  }

  markSeen(ruleId: string, dedupeKey: string, prNumber: number, headSha: string): void {
    this.core.db.prepare("INSERT OR IGNORE INTO repo_rule_seen_events (rule_id, dedupe_key, pr_number, head_sha) VALUES (?, ?, ?, ?)")
      .run(ruleId, dedupeKey, prNumber, headSha);
  }

  /** Queue + dedupe commit together: a crash can never leave a seen event without its pending work. */
  enqueuePending(event: RepoRuleEvent): void {
    this.core.transaction(() => {
      if (this.hasSeen(event.ruleId, event.dedupeKey)) return;
      this.core.db.prepare("INSERT INTO repo_rule_pending_events (id, rule_id, dedupe_key, payload_json) VALUES (?, ?, ?, ?)")
        .run(event.id, event.ruleId, event.dedupeKey, JSON.stringify({ ...event, payloadVersion: 2 }));
      this.markSeen(event.ruleId, event.dedupeKey, event.prNumber, event.headSha);
    });
  }

  /**
   * Non-destructive FIFO claim for the poller's single serialized consumer. No claimed flag can
   * strand work after a crash; only explicit acknowledgement (deletePending) removes a payload.
   * Disabling or retargeting a rule clears incompatible queued work in save().
   */
  claimPending(limit: number, ruleId?: string): RepoRuleEvent[] {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("待处理事件数量无效。");
    const rows = this.core.db.prepare(`SELECT p.payload_json FROM repo_rule_pending_events p
      JOIN repo_watch_rules r ON r.id = p.rule_id WHERE r.enabled = 1 AND (? IS NULL OR r.id = ?) ORDER BY p.seq LIMIT ?`)
      .all(ruleId ?? null, ruleId ?? null, limit) as Array<{ payload_json: string }>;
    return rows.map((row) => {
      const { payloadVersion, ...event } = JSON.parse(row.payload_json) as RepoRuleEvent & { payloadVersion?: number };
      // Older GitHub payloads could contain a foreign job's log or a summary in the log field.
      // Keep the pending failure and its metadata; the old excerpt has no verifiable provenance.
      if (!payloadVersion && event.source === "github") {
        for (const check of event.failedChecks ?? []) delete check.logExcerpt;
      }
      if (event.trigger !== "mention") delete event.author;
      return event;
    });
  }

  deletePending(id: string): boolean {
    return this.core.db.prepare("DELETE FROM repo_rule_pending_events WHERE id = ?").run(id).changes > 0;
  }

  /** Persist retry ordering across poller restarts so poison events cannot monopolize the budget. */
  retryPending(id: string): void {
    this.core.db.prepare(`UPDATE repo_rule_pending_events
      SET seq = (SELECT COALESCE(MAX(seq), 0) + 1 FROM repo_rule_pending_events) WHERE id = ?`).run(id);
  }
}
