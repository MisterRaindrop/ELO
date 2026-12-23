import type { BotAccessDecision } from "../../../shared/bot-connectors";
import type { CoreDatabase } from "../../core/database";

export type PrincipalKind = "owner" | "teammate" | "automation" | "external";
type AskerKind = Extract<BotAccessDecision, { allowed: true }>["as"];

export function mapAskerToPrincipalKind(askerKind: AskerKind): PrincipalKind {
  switch (askerKind) {
    case "owner": return "owner";
    case "member": return "teammate";
    case "bot":
    case "webhook":
    case "repo": return "automation";
    case "anyone": return "external";
  }
}

export interface TurnSecurityContext {
  turnId: string;
  sessionId: string;
  generation: number;
  principalId: string;
  principalKind: PrincipalKind;
  bindingId?: string;
  sessionSlot: string;
  source: string;
  botId: string;
  conversationId: string;
  workspaceLeaseId?: string;
  hasUntrustedContext: boolean;
  readOnly: boolean;
  allowedTools: readonly string[];
  readableScopes: readonly string[];
  grantEpoch: number;
  createdAt: number;
}

export type CreateContextInput = Omit<TurnSecurityContext, "createdAt"> & { createdAt?: number };
type TokenBoundary = Pick<TurnSecurityContext, "principalId" | "sessionSlot" | "readOnly" | "grantEpoch">;

export function canReuseWarmToken(previous: TokenBoundary | null | undefined, next: TokenBoundary): boolean {
  return !!previous && previous.principalId === next.principalId && previous.sessionSlot === next.sessionSlot
    && previous.readOnly === next.readOnly && previous.grantEpoch === next.grantEpoch;
}

export function canAutoApproveBotMutation(
  context: Pick<TurnSecurityContext, "principalKind" | "hasUntrustedContext" | "readOnly">,
): boolean {
  return context.principalKind === "owner" && !context.hasUntrustedContext && !context.readOnly;
}

export class ScopeDeniedThisTurnError extends Error {
  readonly jsonRpcCode = -32001;
  readonly code = "SCOPE_DENIED_THIS_TURN";

  constructor(readonly turnId: string, readonly toolName: string) {
    super(`Tool ${toolName} is outside the scope of turn ${turnId}`);
    this.name = "ScopeDeniedThisTurnError";
  }
}

// An invalid grant (including a JSON string with a matching substring) grants nothing.
function readStringList(json: string): string[] {
  try {
    const value: unknown = JSON.parse(json);
    if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value;
  } catch {
    // Fail closed for malformed persisted data.
  }
  return [];
}

const contextColumns = `
  turn_id AS turnId, session_id AS sessionId, generation, principal_id AS principalId,
  principal_kind AS principalKind, binding_id AS bindingId, session_slot AS sessionSlot, source,
  bot_id AS botId, conversation_id AS conversationId, workspace_lease_id AS workspaceLeaseId,
  has_untrusted_context AS hasUntrustedContext, read_only AS readOnly, allowed_tools_json AS allowedTools,
  readable_scopes_json AS readableScopes, grant_epoch AS grantEpoch, created_at AS createdAt`;

type ContextRow = Omit<TurnSecurityContext,
  "bindingId" | "workspaceLeaseId" | "hasUntrustedContext" | "readOnly" | "allowedTools" | "readableScopes"
> & {
  bindingId: string | null;
  workspaceLeaseId: string | null;
  hasUntrustedContext: number;
  readOnly: number;
  allowedTools: string;
  readableScopes: string;
};

function toContext(row: ContextRow): TurnSecurityContext {
  return {
    ...row,
    bindingId: row.bindingId ?? undefined,
    workspaceLeaseId: row.workspaceLeaseId ?? undefined,
    hasUntrustedContext: row.hasUntrustedContext !== 0,
    readOnly: row.readOnly !== 0,
    allowedTools: readStringList(row.allowedTools),
    readableScopes: readStringList(row.readableScopes),
  };
}

/** Append-only audit records survive eviction and deletion of ephemeral sessions. */
export class TurnSecurityContextStore {
  constructor(private readonly core: CoreDatabase, private readonly now: () => number = Date.now) {}

  createContext(input: CreateContextInput): TurnSecurityContext {
    if (!input.principalId.trim() || !input.sessionSlot.trim()) throw new Error("A concrete principal and slot are required");
    const row = this.core.db.prepare(`
      INSERT INTO turn_security_contexts (
        turn_id, session_id, generation, principal_id, principal_kind, binding_id, session_slot, source,
        bot_id, conversation_id, workspace_lease_id, has_untrusted_context, read_only, allowed_tools_json,
        readable_scopes_json, grant_epoch, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      RETURNING ${contextColumns}
    `).get(input.turnId, input.sessionId, input.generation, input.principalId, input.principalKind,
      input.bindingId ?? null, input.sessionSlot, input.source, input.botId, input.conversationId,
      input.workspaceLeaseId ?? null, Number(input.hasUntrustedContext), Number(input.readOnly),
      JSON.stringify(input.allowedTools), JSON.stringify(input.readableScopes), input.grantEpoch, input.createdAt ?? this.now());
    return toContext(row as ContextRow);
  }

  getContext(turnId: string): TurnSecurityContext | undefined {
    const row = this.core.db.prepare(`SELECT ${contextColumns} FROM turn_security_contexts WHERE turn_id = ?`).get(turnId);
    return row && toContext(row as ContextRow);
  }

  listBySession(sessionId: string): TurnSecurityContext[] {
    const rows = this.core.db.prepare(`
      SELECT ${contextColumns} FROM turn_security_contexts WHERE session_id = ? ORDER BY created_at, rowid
    `).all(sessionId) as ContextRow[];
    return rows.map(toContext);
  }

  /** Read again after an approval response, even if the transport reused its token. */
  assertToolAllowed(turnId: string, toolName: string, expectedGrantEpoch?: number): TurnSecurityContext {
    const context = this.getContext(turnId);
    if (!context || (expectedGrantEpoch !== undefined && context.grantEpoch !== expectedGrantEpoch)
      || !context.allowedTools.includes(toolName)) {
      throw new ScopeDeniedThisTurnError(turnId, toolName);
    }
    return context;
  }
}
