import type { BotMessageRecord } from "../../../shared/bot-contracts";
import type { CoreDatabase } from "../../core/database";
import { type PrincipalKind, ScopeDeniedThisTurnError } from "./turn-security-context";

export interface BotMessageSearchInput {
  conversationId: string;
  query: string;
  principalKind: PrincipalKind | "member" | "external_untrusted" | "connector";
  turnId?: string;
  sessionSlot?: string;
  botId?: string;
  sender?: BotMessageRecord["sender"];
  beforeTimestamp?: string | number;
  limit?: number;
}

export interface BotMessageSearchHit extends Pick<BotMessageRecord, "id" | "conversationId" | "sender" | "createdAt"> {
  sessionSlot: string;
  senderBotId: string | null;
  snippet: string;
}

const snippetLimit = 400;

export class BotMessageSearch {
  constructor(private readonly core: CoreDatabase) {}

  /** Principal, conversation and slot must come from the caller's trusted turn context. */
  search(input: BotMessageSearchInput): BotMessageSearchHit[] {
    if (input.principalKind !== "owner") {
      throw new ScopeDeniedThisTurnError(input.turnId ?? "unknown", "search_messages");
    }
    const { conversationId, sessionSlot = "workspace", botId, sender, beforeTimestamp, limit = 20 } = input;
    const query = input.query.trim();
    if (!query || query.includes("\0")) return [];
    const pattern = `%${query.replace(/[\\%_]/gu, (char) => `\\${char}`)}%`;
    const before = typeof beforeTimestamp === "number" ? new Date(beforeTimestamp).toISOString() : beforeTimestamp;
    const count = Number.isFinite(limit) ? Math.min(50, Math.max(1, Math.trunc(limit))) : 20;

    // SQLite counts code points. Reserve up to two UTF-16 units per character before the match.
    const prefix = Math.max(0, Math.floor((snippetLimit - query.length) / 2));
    const hits = this.core.db.prepare(`
      SELECT id, conversation_id AS conversationId, session_slot AS sessionSlot, sender,
        sender_bot_id AS senderBotId, created_at AS createdAt,
        substr(text, max(1, instr(lower(text), lower(?)) - ?), ?) AS snippet
      FROM messages
      WHERE conversation_id = ? AND session_slot = ?
        AND (? IS NULL OR sender_bot_id = ?) AND (? IS NULL OR sender = ?)
        AND (? IS NULL OR created_at < ?) AND text LIKE ? ESCAPE '\\'
      ORDER BY created_at DESC, seq DESC LIMIT ?
    `).all(query, prefix, snippetLimit, conversationId, sessionSlot, botId ?? null, botId ?? null,
      sender ?? null, sender ?? null, before ?? null, before ?? null, pattern, count) as unknown as BotMessageSearchHit[];
    for (const hit of hits) {
      if (hit.snippet.length > snippetLimit) {
        hit.snippet = hit.snippet.slice(0, snippetLimit).replace(/[\uD800-\uDBFF]$/u, "");
      }
    }
    return hits;
  }
}
