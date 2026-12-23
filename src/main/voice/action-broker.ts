import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { TaskPriority, TaskStage } from "../../shared/contracts";
import { redactSecrets } from "../../shared/secret-policy";

export const actionSpecs = Object.freeze({
  create_task: Object.freeze({ level: "L2", targetKind: "board", neverAlwaysAllow: false, showTargetAgentMode: false }),
  update_task_stage: Object.freeze({ level: "L2", targetKind: "task", neverAlwaysAllow: false, showTargetAgentMode: false }),
  send_to_session: Object.freeze({ level: "L3", targetKind: "session", neverAlwaysAllow: true, showTargetAgentMode: true }),
  send_to_bot: Object.freeze({ level: "L3", targetKind: "bot", neverAlwaysAllow: true, showTargetAgentMode: true }),
  reply_bot_question: Object.freeze({ level: "L3", targetKind: "bot_question", neverAlwaysAllow: true, showTargetAgentMode: true }),
} as const);

type ActionName = keyof typeof actionSpecs;
type L3Action = { [K in ActionName]: (typeof actionSpecs)[K]["level"] extends "L3" ? K : never }[ActionName];

interface ActionParams {
  create_task: { title: string; description?: string; stage?: TaskStage; priority?: TaskPriority };
  update_task_stage: { stage: TaskStage };
  send_to_session: { text: string };
  send_to_bot: { text: string };
  reply_bot_question: { text: string };
}

export type ActionIntent = { [K in ActionName]: Readonly<{
  action: K;
  target: Readonly<{ kind: (typeof actionSpecs)[K]["targetKind"]; id: string }>;
  params: Readonly<ActionParams[K]>;
}> }[ActionName];

export interface ActionSourceAttribution {
  readonly source: string;
  readonly ref?: string;
  readonly tainted: boolean;
}

/** Constructed by the main process from the session and its external inputs. */
export interface ActionOrigin {
  readonly sessionId: string;
  readonly sourceAttribution: readonly ActionSourceAttribution[];
}

export type ActionProposal = ActionIntent & Readonly<{
  id: string;
  sessionId: string;
  paramsHash: string;
  targetVersion: string;
  targetDisplayName?: string;
  targetAgentMode?: string;
  level: "L2" | "L3";
  neverAlwaysAllow: boolean;
  sourceAttribution: readonly ActionSourceAttribution[];
  tainted: boolean;
  createdAt: number;
  expiresAt: number;
  idempotencyKey: string;
}>;

export type ActionApproval = Readonly<{
  proposalId: string;
  sessionId: string;
  paramsHash: string;
  source: "desktop" | "mobile";
  actorId: string;
  confirmationId: string;
  decision: "approve_once" | "always_allow";
}>;

interface ActionTargetState {
  readonly version: string;
  readonly displayName?: string;
  readonly agentMode?: string;
}

export type ActionExecutionResult = { status: "executed"; resultRef?: string }
  | { status: "rejected"; reason: "target_changed" | "permission_revoked" | "execution_rejected" }
  | { status: "unknown" };

const errorMessages = {
  invalid_proposal: "动作提案参数无效",
  action_disabled: "此动作尚未开放",
  proposal_missing: "没有找到要审批的动作提案",
  expired: "动作提案已过期，请重新发起",
  replayed: "此审批或提案已处理，请查询动作回执",
  params_changed: "动作参数与提案不一致，请重新发起",
  untrusted_approval: "动作缺少可信的用户审批",
  approval_once_required: "此动作只接受单次审批",
  target_changed: "动作目标已变更或不可用，请重新发起",
  permission_revoked: "审批权限已撤销，请重新确认",
  execution_rejected: "动作执行端拒绝了请求",
  execution_unknown: "动作执行结果未知，请查询回执",
} as const;

type ActionErrorCode = keyof typeof errorMessages;

export class ActionBrokerError extends Error {
  constructor(readonly code: ActionErrorCode) { super(errorMessages[code]); }
}

export interface ActionReceipt {
  readonly proposalId: string;
  readonly idempotencyKey: string;
  readonly status: "in_progress" | ActionExecutionResult["status"];
  readonly updatedAt: number;
  readonly reason?: ActionErrorCode;
  readonly message?: string;
  readonly resultRef?: string;
}

interface ActionBrokerOptions {
  /** Use the main process's local database. This broker owns its proposal, receipt and audit tables. */
  database: DatabaseSync;
  now?: () => number;
  ttlMs?: number;
  enabledL3Actions?: readonly L3Action[];
  /** Resolve membership, destination and the current version from authoritative state. */
  resolveTarget(intent: ActionIntent, sessionId: string): ActionTargetState | undefined | Promise<ActionTargetState | undefined>;
  /** Verify interactive confirmation bound to this proposal and current window/device permission. Safe to call twice. */
  verifyApproval(approval: ActionApproval, proposal: ActionProposal): boolean | Promise<boolean>;
  /** At the write boundary, enforce the expected target version and approval permission and honor the idempotency key. */
  execute(proposal: ActionProposal, approval: ActionApproval): ActionExecutionResult | Promise<ActionExecutionResult>;
}

type AuditPhase = "proposal_rejected" | "proposed" | "approval_rejected" | "approved" | "dispatching" | "finished";
const MAX_TTL_MS = 5 * 60_000;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ActionBrokerError("invalid_proposal");
  return value as Record<string, unknown>;
}

function validText(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length <= maxLength && value.trim().length > 0;
}

function identifier(value: unknown): value is string {
  return validText(value, 256) && !/[\s\u0000-\u001f\u007f]/u.test(value);
}

function validAgentMode(value: unknown): value is string {
  return validText(value, 120) && !/[\u0000-\u001f\u007f]/u.test(value) && redactSecrets(value) === value;
}

function keysWithin(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function snapshotIntent(input: unknown): ActionIntent {
  const { action, target, params } = object(input);
  const { kind, id } = object(target);
  const values = object(params);
  if (!identifier(id)) throw new ActionBrokerError("invalid_proposal");
  switch (action) {
    case "create_task": {
      const { title, description, stage, priority } = values;
      if (kind !== "board" || !keysWithin(values, ["title", "description", "stage", "priority"]) || !validText(title, 500)
        || (description !== undefined && (typeof description !== "string" || description.length > 16_000))
        || (stage !== undefined && !identifier(stage)) || (priority !== undefined && priority !== "low" && priority !== "medium" && priority !== "high")) break;
      return Object.freeze({ action, target: Object.freeze({ kind, id }), params: Object.freeze({ title,
        ...(description !== undefined && { description }), ...(stage !== undefined && { stage }), ...(priority !== undefined && { priority }) }) });
    }
    case "update_task_stage": {
      const { stage } = values;
      if (kind !== "task" || !keysWithin(values, ["stage"]) || !identifier(stage)) break;
      return Object.freeze({ action, target: Object.freeze({ kind, id }), params: Object.freeze({ stage }) });
    }
    case "send_to_session":
    case "send_to_bot":
    case "reply_bot_question": {
      if (kind !== actionSpecs[action].targetKind || !keysWithin(values, ["text"]) || !validText(values.text, 16_000)) break;
      const text = Object.freeze({ text: values.text });
      if (action === "send_to_session") return Object.freeze({ action, target: Object.freeze({ kind: "session", id }), params: text });
      if (action === "send_to_bot") return Object.freeze({ action, target: Object.freeze({ kind: "bot", id }), params: text });
      return Object.freeze({ action, target: Object.freeze({ kind: "bot_question", id }), params: text });
    }
  }
  throw new ActionBrokerError("invalid_proposal");
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function paramsHash(intent: ActionIntent): string {
  // snapshotIntent constructs the allowed keys in a fixed order.
  return hash(JSON.stringify(intent.params));
}

function snapshotOrigin(origin: ActionOrigin): ActionOrigin {
  const sessionId = origin.sessionId;
  if (!identifier(sessionId) || origin.sourceAttribution.length > 32) throw new ActionBrokerError("invalid_proposal");
  const sourceAttribution = Object.freeze(origin.sourceAttribution.map(({ source, ref, tainted }) => {
    if (!validText(source, 256) || (ref !== undefined && !validText(ref, 256)) || typeof tainted !== "boolean") {
      throw new ActionBrokerError("invalid_proposal");
    }
    return Object.freeze({ source: redactSecrets(source), ...(ref !== undefined && { ref: redactSecrets(ref) }), tainted });
  }));
  return Object.freeze({ sessionId, sourceAttribution });
}

function snapshotApproval(input: ActionApproval): ActionApproval | undefined {
  if (!input) return;
  const { proposalId, sessionId, paramsHash, source, actorId, confirmationId, decision } = input;
  if (!identifier(proposalId) || !identifier(sessionId) || !identifier(actorId) || !identifier(confirmationId)
    || typeof paramsHash !== "string" || !/^[a-f0-9]{64}$/u.test(paramsHash) || (source !== "desktop" && source !== "mobile")
    || (decision !== "approve_once" && decision !== "always_allow")) return;
  return Object.freeze({ proposalId, sessionId, paramsHash, source, actorId, confirmationId, decision });
}

export class ActionBroker {
  private readonly database: DatabaseSync;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly enabledL3Actions: ReadonlySet<L3Action>;

  constructor(private readonly options: ActionBrokerOptions) {
    this.database = options.database;
    this.now = options.now ?? Date.now;
    const ttlMs = options.ttlMs ?? MAX_TTL_MS;
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new Error("动作提案有效期无效");
    this.ttlMs = Math.min(ttlMs, MAX_TTL_MS);
    this.enabledL3Actions = new Set(options.enabledL3Actions);
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS voice_action_proposals (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE,
        proposal_json TEXT NOT NULL, approval_hash TEXT UNIQUE, receipt_json TEXT
      );
      CREATE TABLE IF NOT EXISTS voice_action_audit (
        seq INTEGER PRIMARY KEY, event_json TEXT NOT NULL
      );
    `);
  }

  /** Hand this capability to model tool adapters. The origin is bound by the main process. */
  proposerFor(origin: ActionOrigin): { propose(intent: ActionIntent): Promise<ActionProposal> } {
    const bound = snapshotOrigin(origin);
    return Object.freeze({ propose: (intent: ActionIntent) => this.propose(bound, intent) });
  }

  async propose(origin: ActionOrigin, request: ActionIntent): Promise<ActionProposal> {
    let proposal: ActionProposal;
    try {
      const caller = snapshotOrigin(origin);
      const intent = snapshotIntent(request);
      const spec = actionSpecs[intent.action];
      if (!this.isEnabled(intent.action)) throw new ActionBrokerError("action_disabled");
      const target = await this.currentTarget(intent, caller.sessionId);
      if (!target || !identifier(target.version) || (spec.showTargetAgentMode && !validAgentMode(target.agentMode))) {
        throw new ActionBrokerError("target_changed");
      }
      const createdAt = this.now();
      proposal = Object.freeze({ ...intent, ...caller, id: randomUUID(), idempotencyKey: randomUUID(),
        paramsHash: paramsHash(intent), targetVersion: target.version, level: spec.level, neverAlwaysAllow: spec.neverAlwaysAllow,
        ...(validText(target.displayName, 256) && { targetDisplayName: redactSecrets(target.displayName) }),
        ...(spec.showTargetAgentMode && { targetAgentMode: target.agentMode }),
        tainted: caller.sourceAttribution.some((source) => source.tainted), createdAt, expiresAt: createdAt + this.ttlMs });
    } catch (error) {
      const failure = error instanceof ActionBrokerError ? error : new ActionBrokerError("invalid_proposal");
      this.audit("proposal_rejected", { reason: failure.code, sessionId: origin?.sessionId });
      throw failure;
    }
    this.transaction(() => {
      this.database.prepare(`INSERT INTO voice_action_proposals (id, session_id, idempotency_key, proposal_json) VALUES (?, ?, ?, ?)`)
        .run(proposal.id, proposal.sessionId, proposal.idempotencyKey, JSON.stringify(proposal));
      this.audit("proposed", { proposal });
    });
    return proposal;
  }

  async approveAndExecute(input: ActionApproval): Promise<ActionReceipt> {
    const approval = snapshotApproval(input);
    if (!approval) return this.rejectApproval("untrusted_approval");
    const row = this.database.prepare("SELECT proposal_json, receipt_json, idempotency_key FROM voice_action_proposals WHERE id = ? AND session_id = ?")
      .get(approval.proposalId, approval.sessionId);
    if (!row || typeof row.proposal_json !== "string") return this.rejectApproval("proposal_missing", approval);
    if (row.receipt_json !== null) return this.rejectApproval("replayed", approval);

    const stored = row.proposal_json;
    const proposal = this.loadProposal(stored);
    if (!proposal || proposal.id !== approval.proposalId || proposal.sessionId !== approval.sessionId
      || proposal.idempotencyKey !== row.idempotency_key || proposal.paramsHash !== approval.paramsHash) {
      return this.rejectApproval("params_changed", approval);
    }
    if (!this.isEnabled(proposal.action)) return this.rejectApproval("action_disabled", approval, proposal);
    if (this.now() >= proposal.expiresAt) return this.rejectApproval("expired", approval, proposal);
    if (approval.decision !== "approve_once") return this.rejectApproval("approval_once_required", approval, proposal);
    if (!await this.isTrusted(approval, proposal)) return this.rejectApproval("untrusted_approval", approval, proposal);
    if (this.now() >= proposal.expiresAt) return this.rejectApproval("expired", approval, proposal);

    const claimed = this.transaction(() => {
      const result = this.database.prepare(`UPDATE OR IGNORE voice_action_proposals SET approval_hash = ?, receipt_json = ?
        WHERE id = ? AND proposal_json = ? AND receipt_json IS NULL`)
        .run(hash(approval.confirmationId), JSON.stringify(this.receipt(proposal, "in_progress")), proposal.id, stored);
      if (result.changes === 0) return false;
      this.audit("approved", { proposal, approval });
      return true;
    });
    if (!claimed) return this.rejectApproval("replayed", approval, proposal);

    const current = await this.currentTarget(proposal, proposal.sessionId);
    if (!current || current.version !== proposal.targetVersion
      || (proposal.level === "L3" && current.agentMode !== proposal.targetAgentMode)) {
      return this.finish(proposal, approval, "rejected", "target_changed");
    }
    if (!await this.isTrusted(approval, proposal)) return this.finish(proposal, approval, "rejected", "permission_revoked");
    if (this.now() >= proposal.expiresAt) return this.finish(proposal, approval, "rejected", "expired");

    this.audit("dispatching", { proposal, approval });
    let result: ActionExecutionResult;
    try { result = await this.options.execute(proposal, approval); } catch { result = { status: "unknown" }; }
    if (result?.status === "executed") return this.finish(proposal, approval, "executed", undefined, result.resultRef);
    if (result?.status === "rejected") {
      const reason = result.reason === "target_changed" || result.reason === "permission_revoked" ? result.reason : "execution_rejected";
      return this.finish(proposal, approval, "rejected", reason);
    }
    return this.finish(proposal, approval, "unknown", "execution_unknown");
  }

  /** Resolve sessionId through the trusted caller. A claimed receipt survives process restart. */
  getReceipt(sessionId: string, idempotencyKey: string): ActionReceipt | undefined {
    if (!identifier(sessionId) || !identifier(idempotencyKey)) return;
    const row = this.database.prepare("SELECT receipt_json FROM voice_action_proposals WHERE session_id = ? AND idempotency_key = ?")
      .get(sessionId, idempotencyKey);
    return typeof row?.receipt_json === "string" ? JSON.parse(row.receipt_json) as ActionReceipt : undefined;
  }

  private isEnabled(action: ActionName): boolean {
    return actionSpecs[action].level === "L2" || this.enabledL3Actions.has(action as L3Action);
  }

  private async currentTarget(intent: ActionIntent, sessionId: string): Promise<ActionTargetState | undefined> {
    try {
      const target = await this.options.resolveTarget(intent, sessionId);
      return target && { ...target };
    } catch { return; }
  }

  private async isTrusted(approval: ActionApproval, proposal: ActionProposal): Promise<boolean> {
    try { return await this.options.verifyApproval(approval, proposal) === true; } catch { return false; }
  }

  private loadProposal(json: string): ActionProposal | undefined {
    try {
      const stored = JSON.parse(json) as ActionProposal;
      const intent = snapshotIntent(stored);
      const spec = actionSpecs[intent.action];
      if (paramsHash(intent) !== stored.paramsHash || !identifier(stored.targetVersion) || !Number.isSafeInteger(stored.createdAt)
        || !Number.isSafeInteger(stored.expiresAt) || stored.expiresAt <= stored.createdAt || stored.expiresAt - stored.createdAt > MAX_TTL_MS
        || stored.level !== spec.level || stored.neverAlwaysAllow !== spec.neverAlwaysAllow
        || (spec.showTargetAgentMode && !validAgentMode(stored.targetAgentMode))) return;
      return Object.freeze({ ...stored, ...intent, ...snapshotOrigin(stored) });
    } catch { return; }
  }

  private receipt(proposal: ActionProposal, status: ActionReceipt["status"], reason?: ActionErrorCode, resultRef?: string): ActionReceipt {
    return { proposalId: proposal.id, idempotencyKey: proposal.idempotencyKey, updatedAt: this.now(), status,
      ...(reason && { reason, message: errorMessages[reason] }), ...(validText(resultRef, 256) && { resultRef: redactSecrets(resultRef) }) };
  }

  private finish(proposal: ActionProposal, approval: ActionApproval, status: ActionExecutionResult["status"], reason?: ActionErrorCode, resultRef?: string): ActionReceipt {
    const receipt = this.receipt(proposal, status, reason, resultRef);
    this.transaction(() => {
      this.database.prepare("UPDATE voice_action_proposals SET receipt_json = ? WHERE id = ?").run(JSON.stringify(receipt), proposal.id);
      this.audit("finished", { proposal, approval, receipt, reason });
    });
    return receipt;
  }

  private rejectApproval(reason: ActionErrorCode, approval?: ActionApproval, proposal?: ActionProposal): never {
    this.audit("approval_rejected", { reason, approval, proposal });
    throw new ActionBrokerError(reason);
  }

  private transaction<T>(run: () => T): T {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  private audit(phase: AuditPhase, event: {
    proposal?: ActionProposal; approval?: ActionApproval; receipt?: ActionReceipt; reason?: ActionErrorCode; sessionId?: string;
  }): void {
    const { proposal, approval, receipt, reason } = event;
    const sessionId = proposal?.sessionId ?? approval?.sessionId ?? event.sessionId;
    const entry = { phase, at: this.now(), reason,
      sessionId: identifier(sessionId) ? redactSecrets(sessionId) : undefined,
      proposalId: proposal?.id ?? (approval && redactSecrets(approval.proposalId)),
      ...(proposal && { action: proposal.action, target: { kind: proposal.target.kind, id: redactSecrets(proposal.target.id) },
        targetVersion: redactSecrets(proposal.targetVersion), targetAgentMode: proposal.targetAgentMode, paramsHash: proposal.paramsHash,
        tainted: proposal.tainted, sourceAttribution: proposal.sourceAttribution, expiresAt: proposal.expiresAt, idempotencyKey: proposal.idempotencyKey }),
      ...(approval && { approvalSource: approval.source, actorId: redactSecrets(approval.actorId),
        confirmationHash: hash(approval.confirmationId), decision: approval.decision }), receipt };
    this.database.prepare("INSERT INTO voice_action_audit (event_json) VALUES (?)").run(JSON.stringify(entry));
  }
}
