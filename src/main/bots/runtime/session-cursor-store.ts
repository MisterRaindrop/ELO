import type { SQLInputValue } from "node:sqlite";
import type { CoreDatabase } from "../../core/database";
import type { AgentSessionKey } from "../../executions/ExecutionStore";
import type { PrincipalKind } from "./turn-security-context";

export interface AgentSessionCursor {
  lastDeliveredSeq: number;
  lastCompletedSeq: number;
  contextBoundarySeq: number;
  retentionGeneration: number;
  preambleRevision: string | null;
}

export interface ScopedHandoffInput {
  conversationId: string;
  sessionSlot: string;
  principalKind: PrincipalKind;
  /** Last excluded message, e.g. the /new command. */
  contextBoundarySeq: number;
  maxChars?: number;
  maxItemChars?: number;
}

export interface ScopedHandoffSummary {
  text: string;
  truncated: boolean;
  hasUntrustedContext: boolean;
}

const cursorColumns = `
  last_delivered_seq AS lastDeliveredSeq, last_completed_seq AS lastCompletedSeq,
  context_boundary_seq AS contextBoundarySeq, retention_generation AS retentionGeneration,
  preamble_revision AS preambleRevision`;
const sessionWhere = `
  conversation_id = ? AND bot_id = ? AND host_id = ? AND target_session_id = ? AND provider = ? AND cwd = ?`;

function sessionArgs(key: AgentSessionKey): string[] {
  return [key.conversationId, key.botId, key.hostId, key.targetSessionId, key.provider, key.cwd];
}

function checkSequence(seq: number): void {
  if (!Number.isSafeInteger(seq) || seq < 0) throw new RangeError("Expected a non-negative message sequence");
}

const externalSources = ["external", "forge", "github", "gitlab", "webhook", "slack", "discord", "linear", "feishu"];

function readMeta(json: string | null): Record<string, unknown> {
  if (!json) return {};
  try {
    const value = JSON.parse(json);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {
    // Unknown provenance must not silently enable automatic approval.
  }
  return { hasUntrustedContext: true };
}

function isMaterial(sender: string, text: string, meta: Record<string, unknown>): boolean {
  if (meta.hasUntrustedContext || meta.principalKind === "external") return true;
  for (const tag of [meta.source, meta.kind]) {
    if (typeof tag === "string" && externalSources.includes(tag.toLowerCase().split("_", 1)[0])) return true;
  }
  // Legacy connector messages predate structured provenance and were posted as system text.
  return sender === "system" && /^(?:\[Moshi 仓库规则|GitHub|GitLab|Slack ·|Discord ·|Linear ·|Webhook「|飞书 ·)/u.test(text);
}

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  // Keep a UTF-16 budget without leaving half a surrogate pair at the cut.
  const end = text.charCodeAt(limit - 1);
  return text.slice(0, end >= 0xd800 && end <= 0xdbff ? limit - 1 : limit);
}

/** ExecutionStore owns session binding. A cursor update must never create a new provider thread. */
export class AgentSessionCursorStore {
  constructor(private readonly core: CoreDatabase) {}

  getCursor(key: AgentSessionKey): AgentSessionCursor | undefined {
    return this.core.db.prepare(`SELECT ${cursorColumns} FROM agent_sessions WHERE ${sessionWhere}`)
      .get(...sessionArgs(key)) as unknown as AgentSessionCursor | undefined;
  }

  advanceDelivered(key: AgentSessionKey, seq: number): AgentSessionCursor {
    checkSequence(seq);
    return this.update(key, "last_delivered_seq = MAX(last_delivered_seq, ?)", seq);
  }

  advanceCompleted(key: AgentSessionKey, seq: number, preambleRevision?: string): AgentSessionCursor {
    checkSequence(seq);
    // A late completion may advance the success watermark, but never roll back a newer preamble.
    return this.update(key, `
      last_delivered_seq = MAX(last_delivered_seq, ?),
      last_completed_seq = MAX(last_completed_seq, ?),
      preamble_revision = CASE WHEN ? >= last_completed_seq AND ? > context_boundary_seq
        THEN COALESCE(?, preamble_revision) ELSE preamble_revision END
    `, seq, seq, seq, seq, preambleRevision ?? null);
  }

  advanceContextBoundary(key: AgentSessionKey, boundarySeq: number): AgentSessionCursor {
    checkSequence(boundarySeq);
    return this.update(key, `
      preamble_revision = CASE WHEN ? > context_boundary_seq THEN NULL ELSE preamble_revision END,
      context_boundary_seq = MAX(context_boundary_seq, ?)
    `, boundarySeq, boundarySeq);
  }

  advanceRetentionGeneration(key: AgentSessionKey, generation: number): AgentSessionCursor {
    if (!Number.isSafeInteger(generation) || generation < 1) throw new RangeError("Expected a positive retention generation");
    return this.update(key, "retention_generation = MAX(retention_generation, ?)", generation);
  }

  hasRetentionGap(conversationId: string, sessionSlot: string, lastDeliveredSeq: number, expectedRetentionGen: number): boolean {
    checkSequence(lastDeliveredSeq);
    // seq is global. Only the exact anchor in this slot proves it has survived retention.
    // target_session_id carries the slot for native workspace and channel sessions.
    const row = this.core.db.prepare(`
      SELECT EXISTS (
        SELECT 1 FROM agent_sessions WHERE conversation_id = ? AND target_session_id = ? AND retention_generation > ?
      ) OR (? > 0 AND NOT EXISTS (
        SELECT 1 FROM messages WHERE conversation_id = ? AND session_slot = ? AND seq = ?
      )) AS gap
    `).get(conversationId, sessionSlot, expectedRetentionGen, lastDeliveredSeq, conversationId, sessionSlot, lastDeliveredSeq);
    return row?.gap === 1;
  }

  buildScopedHandoffSummary({
    conversationId, sessionSlot, principalKind, contextBoundarySeq, maxChars = 12_000, maxItemChars = 1_500,
  }: ScopedHandoffInput): ScopedHandoffSummary {
    checkSequence(contextBoundarySeq);
    if (!Number.isSafeInteger(maxChars) || maxChars < 0 || !Number.isSafeInteger(maxItemChars) || maxItemChars < 0) {
      throw new RangeError("Expected non-negative character budgets");
    }
    if (sessionSlot === "workspace" && principalKind !== "owner") {
      return { text: "", truncated: false, hasUntrustedContext: true };
    }
    // Retention can remove the source message while later replies still incorporate its material.
    // After /new only inherit evidence tied to an input on the new side of the boundary.
    let hasUntrustedContext = principalKind !== "owner" || sessionSlot.startsWith("ext:") ||
      this.core.db.prepare(`
        SELECT 1 FROM turn_security_contexts c LEFT JOIN turn_runs t ON t.turn_id = c.turn_id
        WHERE c.conversation_id = ? AND c.session_slot = ? AND (? = 0 OR t.input_message_seq > ?)
          AND (c.has_untrusted_context <> 0 OR c.principal_kind = 'external'
               OR c.source IN (${externalSources.map(() => "?").join(", ")}))
        LIMIT 1
      `).get(conversationId, sessionSlot, contextBoundarySeq, contextBoundarySeq, ...externalSources) !== undefined;
    let remaining = maxChars;
    let truncated = false;
    const lines: string[] = [];
    // Keep the newest messages, then restore chronological order. Read enough for legacy source
    // markers even under a tiny budget, and never materialize an entire large tool output.
    const rows = this.core.db.prepare(`
      SELECT sender, substr(text, 1, ?) AS body, meta_json FROM messages
      WHERE conversation_id = ? AND session_slot = ? AND seq > ? ORDER BY seq DESC
    `).iterate(Math.max(32, Math.min(maxChars, maxItemChars) + 1), conversationId, sessionSlot, contextBoundarySeq);
    for (const row of rows) {
      const meta = readMeta(row.meta_json as string | null);
      if (row.sender === "system" && meta.kind === "turn_receipt") continue;
      const body = row.body as string;
      hasUntrustedContext ||= isMaterial(row.sender as string, body, meta);
      const separator = lines.length ? 1 : 0;
      const limit = Math.min(remaining - separator, maxItemChars);
      if (limit <= 0) {
        truncated = true;
        // Trust is sticky until /new, including when older material falls outside the text budget.
        if (hasUntrustedContext) break;
        continue;
      }
      const line = `[${row.sender}] ${body}`;
      const item = clip(line, limit);
      truncated ||= item.length < line.length;
      lines.push(item);
      remaining -= separator + item.length;
    }
    return { text: lines.reverse().join("\n"), truncated, hasUntrustedContext };
  }

  private update(key: AgentSessionKey, assignments: string, ...values: SQLInputValue[]): AgentSessionCursor {
    const row = this.core.db.prepare(`
      UPDATE agent_sessions SET ${assignments}, updated_at = ? WHERE ${sessionWhere} RETURNING ${cursorColumns}
    `).get(...values, new Date().toISOString(), ...sessionArgs(key));
    if (!row) throw new Error("Cannot update the cursor of an unbound agent session");
    return row as unknown as AgentSessionCursor;
  }
}
