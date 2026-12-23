import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActionBroker, actionSpecs, type ActionApproval, type ActionIntent, type ActionProposal } from "./action-broker";

type BrokerOptions = ConstructorParameters<typeof ActionBroker>[0];

const origin = { sessionId: "voice-1", sourceAttribution: [{ source: "terminal", ref: "pane-1", tainted: true }] };
const create = { action: "create_task", target: { kind: "board", id: "board-1" }, params: { title: "检查测试结果", priority: "medium" } } as const;
const move = { action: "update_task_stage", target: { kind: "task", id: "task-1" }, params: { stage: "verify" } } as const;
const send = { action: "send_to_session", target: { kind: "session", id: "agent-1" }, params: { text: "请检查测试结果" } } as const;

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function setup(database = new DatabaseSync(":memory:"), enabledL3Actions?: BrokerOptions["enabledL3Actions"]) {
  cleanups.push(() => database.close());
  let at = 1_000;
  const state = { version: "version-1", displayName: "目标名称", agentMode: "read-only", authorized: true };
  const confirmations = new Map<string, ActionApproval>();
  const resolveTarget = vi.fn<BrokerOptions["resolveTarget"]>(() => state);
  const verifyApproval = vi.fn<BrokerOptions["verifyApproval"]>((approval, proposal) => {
    const known = confirmations.get(approval.confirmationId);
    return state.authorized && known?.proposalId === proposal.id && known.sessionId === proposal.sessionId
      && known.paramsHash === proposal.paramsHash && known.actorId === approval.actorId && known.source === approval.source;
  });
  const execute = vi.fn<BrokerOptions["execute"]>(() => ({ status: "executed", resultRef: "task-2" }));
  const options: BrokerOptions = { database, resolveTarget, verifyApproval, execute, now: () => at, ttlMs: 100, enabledL3Actions };
  const broker = new ActionBroker(options);
  const approvalFor = (proposal: ActionProposal, source: ActionApproval["source"] = "desktop", confirmationId = `confirmation-${confirmations.size + 1}`) => {
    const approval: ActionApproval = { proposalId: proposal.id, sessionId: proposal.sessionId, paramsHash: proposal.paramsHash,
      source, actorId: source === "desktop" ? "window-1" : "device-1", decision: "approve_once", confirmationId };
    confirmations.set(confirmationId, approval);
    return approval;
  };
  return { broker, database, options, state, resolveTarget, verifyApproval, execute, approvalFor, advance: (ms: number) => { at += ms; } };
}

function auditEntries(database: DatabaseSync): Array<Record<string, unknown>> {
  return database.prepare("SELECT event_json FROM voice_action_audit ORDER BY seq").all().map((row) => JSON.parse(String(row.event_json)));
}

describe("ActionBroker", () => {
  it("binds the model capability to proposal only and freezes parameters, origin and target version", async () => {
    const { broker, execute, resolveTarget, verifyApproval } = setup();
    const caller = { ...origin, sourceAttribution: [{ ...origin.sourceAttribution[0] }] };
    const model = broker.proposerFor(caller);
    caller.sessionId = "spoofed-session";
    caller.sourceAttribution[0].tainted = false;
    const target: { kind: "board"; id: string } = { ...create.target };
    const request = { ...create, target, params: { ...create.params, title: "原提案" },
      sourceAttribution: [], tainted: false, targetVersion: "model-version", approved: true };
    const pending = model.propose(request);
    request.target.id = "other-board";
    request.params.title = "被更改的标题";
    const proposal = await pending;

    expect(Object.keys(model)).toEqual(["propose"]);
    expect(proposal).toMatchObject({ action: "create_task", level: "L2", target: create.target, targetVersion: "version-1",
      params: { title: "原提案" }, paramsHash: expect.stringMatching(/^[a-f0-9]{64}$/), sessionId: origin.sessionId,
      sourceAttribution: origin.sourceAttribution, tainted: true, createdAt: 1_000, expiresAt: 1_100, idempotencyKey: expect.any(String) });
    expect(Object.isFrozen(proposal)).toBe(true);
    expect(Object.isFrozen(proposal.target)).toBe(true);
    expect(Object.isFrozen(proposal.params)).toBe(true);
    expect(Object.isFrozen(proposal.sourceAttribution[0])).toBe(true);
    expect(resolveTarget).toHaveBeenCalledTimes(1);
    expect(verifyApproval).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(broker.getReceipt(proposal.sessionId, proposal.idempotencyKey)).toBeUndefined();
  });

  it("rejects model-forged approval, cross-session use and unverified mobile devices", async () => {
    const { broker, approvalFor, verifyApproval, execute } = setup();
    const proposal = await broker.propose(origin, move);
    const valid = approvalFor(proposal, "mobile");
    await expect(broker.approveAndExecute({ ...valid, source: "model" } as unknown as ActionApproval)).rejects.toMatchObject({ code: "untrusted_approval" });
    await expect(broker.approveAndExecute({ ...valid, confirmationId: "invented" })).rejects.toMatchObject({ code: "untrusted_approval" });
    await expect(broker.approveAndExecute({ ...valid, actorId: "unknown-device" })).rejects.toMatchObject({ code: "untrusted_approval" });
    await expect(broker.approveAndExecute({ ...valid, sessionId: "voice-2" })).rejects.toMatchObject({ code: "proposal_missing" });
    expect(verifyApproval).toHaveBeenCalledTimes(2);
    expect(execute).not.toHaveBeenCalled();

    expect(await broker.approveAndExecute(valid)).toMatchObject({ status: "executed" });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("rejects expired proposals before verification and expiry while verification is pending", async () => {
    const { broker, approvalFor, advance, verifyApproval, execute } = setup();
    const first = await broker.propose(origin, create);
    advance(100);
    await expect(broker.approveAndExecute(approvalFor(first))).rejects.toMatchObject({ code: "expired" });
    expect(verifyApproval).not.toHaveBeenCalled();

    const second = await broker.propose(origin, move);
    verifyApproval.mockImplementationOnce(async () => { advance(100); return true; });
    await expect(broker.approveAndExecute(approvalFor(second))).rejects.toMatchObject({ code: "expired" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects an altered approval hash and stored parameter tampering before dispatch", async () => {
    const { broker, database, approvalFor, verifyApproval, execute } = setup();
    const proposal = await broker.propose(origin, move);
    const approval = approvalFor(proposal);
    await expect(broker.approveAndExecute({ ...approval, paramsHash: "0".repeat(64) })).rejects.toMatchObject({ code: "params_changed" });
    database.prepare("UPDATE voice_action_proposals SET proposal_json = ? WHERE id = ?")
      .run(JSON.stringify({ ...proposal, params: { stage: "done" } }), proposal.id);
    await expect(broker.approveAndExecute(approval)).rejects.toMatchObject({ code: "params_changed" });
    expect(verifyApproval).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("hashes the same parameters consistently and rejects unsupported action parameters", async () => {
    const { broker, resolveTarget, execute } = setup();
    const first = await broker.propose(origin, create);
    const second = await broker.propose(origin, { ...create, params: { priority: "medium", title: create.params.title } });
    expect(first.paramsHash).toBe(second.paramsHash);
    expect(first.idempotencyKey).not.toBe(second.idempotencyKey);
    const unsupported = { ...move, params: { stage: "verify", text: "额外的参数" } };
    await expect(broker.propose(origin, unsupported)).rejects.toMatchObject({ code: "invalid_proposal" });
    const swappedTarget = { ...create, target: { kind: "task", id: "task-1" } };
    await expect(broker.propose(origin, swappedTarget as ActionIntent)).rejects.toMatchObject({ code: "invalid_proposal" });
    expect(resolveTarget).toHaveBeenCalledTimes(2);
    expect(execute).not.toHaveBeenCalled();
  });

  it("refuses a changed or missing target and retains the rejection receipt", async () => {
    const { broker, approvalFor, state, execute, resolveTarget } = setup();
    const changed = await broker.propose(origin, move);
    state.version = "version-2";
    const approval = approvalFor(changed);
    const rejected = await broker.approveAndExecute(approval);
    expect(rejected).toMatchObject({ status: "rejected", reason: "target_changed" });
    expect(broker.getReceipt(changed.sessionId, changed.idempotencyKey)).toEqual(rejected);
    await expect(broker.approveAndExecute(approval)).rejects.toMatchObject({ code: "replayed" });

    const missing = await broker.propose(origin, create);
    resolveTarget.mockResolvedValueOnce(undefined);
    expect(await broker.approveAndExecute(approvalFor(missing))).toMatchObject({ status: "rejected", reason: "target_changed" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("rechecks device permission and expiration after target revalidation", async () => {
    const { broker, approvalFor, state, resolveTarget, execute, advance } = setup();
    const mobile = await broker.propose(origin, move);
    resolveTarget.mockImplementationOnce(async () => { state.authorized = false; return state; });
    expect(await broker.approveAndExecute(approvalFor(mobile, "mobile"))).toMatchObject({ status: "rejected", reason: "permission_revoked" });

    state.authorized = true;
    const expiring = await broker.propose(origin, create);
    resolveTarget.mockImplementationOnce(async () => { advance(100); return state; });
    expect(await broker.approveAndExecute(approvalFor(expiring))).toMatchObject({ status: "rejected", reason: "expired" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("passes the reviewed version and durable idempotency key to the write boundary", async () => {
    const { broker, approvalFor, state, verifyApproval, execute } = setup();
    const proposal = await broker.propose(origin, move);
    const approval = approvalFor(proposal);
    verifyApproval.mockImplementationOnce(() => true).mockImplementationOnce(() => { state.version = "version-2"; return true; });
    const write = vi.fn();
    execute.mockImplementationOnce((action) => {
      if (action.targetVersion !== state.version) return { status: "rejected", reason: "target_changed" };
      write();
      return { status: "executed" };
    });
    expect(await broker.approveAndExecute(approval)).toMatchObject({ status: "rejected", reason: "target_changed" });
    expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ targetVersion: "version-1", idempotencyKey: proposal.idempotencyKey }), approval);
    expect(write).not.toHaveBeenCalled();
  });

  it("allows one concurrent claim and only queries the receipt after an approval replay", async () => {
    const { broker, approvalFor, execute } = setup();
    const proposal = await broker.propose(origin, create);
    const first = approvalFor(proposal);
    const second = approvalFor(proposal, "mobile");
    let started!: () => void;
    const dispatched = new Promise<void>((resolve) => { started = resolve; });
    let complete!: (value: Awaited<ReturnType<BrokerOptions["execute"]>>) => void;
    execute.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; started(); }));
    const attempts = Promise.allSettled([broker.approveAndExecute(first), broker.approveAndExecute(second)]);
    await dispatched;
    expect(broker.getReceipt(proposal.sessionId, proposal.idempotencyKey)).toMatchObject({ status: "in_progress" });
    expect(broker.getReceipt("voice-2", proposal.idempotencyKey)).toBeUndefined();
    complete({ status: "executed", resultRef: "task-2" });
    const results = await attempts;
    expect(results.filter((result) => result.status === "fulfilled")).toEqual([{ status: "fulfilled", value: broker.getReceipt(proposal.sessionId, proposal.idempotencyKey) }]);
    expect(results.filter((result) => result.status === "rejected")).toEqual([{ status: "rejected", reason: expect.objectContaining({ code: "replayed" }) }]);
    await expect(broker.approveAndExecute(first)).rejects.toMatchObject({ code: "replayed" });
    expect(broker.getReceipt(proposal.sessionId, proposal.idempotencyKey)).toMatchObject({ status: "executed", resultRef: "task-2" });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("rejects a reused confirmation even when presented for a different proposal", async () => {
    const { broker, approvalFor, execute } = setup();
    const first = await broker.propose(origin, create);
    const second = await broker.propose(origin, move);
    const approval = approvalFor(first);
    await broker.approveAndExecute(approval);
    await expect(broker.approveAndExecute(approvalFor(second, "mobile", approval.confirmationId))).rejects.toMatchObject({ code: "replayed" });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(await broker.approveAndExecute(approvalFor(second))).toMatchObject({ status: "executed" });
  });

  it("records uncertain outcomes and refuses to redispatch after a server restart", async () => {
    const directory = mkdtempSync(join(tmpdir(), "moshi-action-broker-"));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const path = join(directory, "actions.sqlite");
    const { broker, approvalFor, options, execute } = setup(new DatabaseSync(path));
    const proposal = await broker.propose(origin, create);
    const approval = approvalFor(proposal);
    execute.mockImplementationOnce(async () => { throw new Error("写入后响应超时 token=internal-test-value"); });
    const unknown = await broker.approveAndExecute(approval);
    expect(unknown).toMatchObject({ status: "unknown", reason: "execution_unknown" });

    const reopened = new DatabaseSync(path);
    cleanups.push(() => reopened.close());
    const restarted = new ActionBroker({ ...options, database: reopened });
    expect(restarted.getReceipt(proposal.sessionId, proposal.idempotencyKey)).toEqual(unknown);
    await expect(restarted.approveAndExecute(approval)).rejects.toMatchObject({ code: "replayed" });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(auditEntries(reopened).map(({ phase }) => phase)).toEqual(["proposed", "approved", "dispatching", "finished", "approval_rejected"]);
    expect(JSON.stringify(auditEntries(reopened))).not.toContain("internal-test-value");
  });

  it("audits trusted sources, target and outcome without raw action text or confirmation tokens", async () => {
    const { broker, database, approvalFor } = setup();
    const proposal = await broker.propose({ ...origin, sourceAttribution: [{ source: "terminal", tainted: true, ref: "token=hidden-reference" }] }, create);
    const approval = approvalFor(proposal, "mobile");
    await broker.approveAndExecute(approval);
    const entries = auditEntries(database);
    expect(entries).toEqual([
      expect.objectContaining({ phase: "proposed", action: create.action, target: create.target, paramsHash: proposal.paramsHash,
        targetVersion: proposal.targetVersion, sessionId: origin.sessionId, expiresAt: proposal.expiresAt, idempotencyKey: proposal.idempotencyKey,
        tainted: true, sourceAttribution: [{ source: "terminal", ref: "token=[credential omitted]", tainted: true }] }),
      expect.objectContaining({ phase: "approved", approvalSource: "mobile", actorId: "device-1" }),
      expect.objectContaining({ phase: "dispatching" }),
      expect.objectContaining({ phase: "finished", receipt: expect.objectContaining({ status: "executed", resultRef: "task-2" }) }),
    ]);
    const audit = JSON.stringify(entries);
    for (const value of [create.params.title, approval.confirmationId, "hidden-reference"]) expect(audit).not.toContain(value);
  });

  it("gates L3 actions and exposes target Agent mode with single-use approval", async () => {
    const disabled = setup();
    await expect(disabled.broker.propose(origin, send)).rejects.toMatchObject({ code: "action_disabled" });
    expect(disabled.resolveTarget).not.toHaveBeenCalled();

    const { broker, approvalFor, state, execute, verifyApproval } = setup(undefined, ["send_to_session", "send_to_bot", "reply_bot_question"]);
    const l3: ActionIntent[] = [send,
      { action: "send_to_bot", target: { kind: "bot", id: "bot-1" }, params: { text: "请检查测试结果" } },
      { action: "reply_bot_question", target: { kind: "bot_question", id: "question-1" }, params: { text: "继续检查" } },
    ];
    for (const intent of l3) {
      const proposal = await broker.propose(origin, intent);
      expect(actionSpecs[intent.action]).toMatchObject({ level: "L3", neverAlwaysAllow: true, showTargetAgentMode: true });
      expect(proposal).toMatchObject({ level: "L3", neverAlwaysAllow: true, targetDisplayName: state.displayName, targetAgentMode: "read-only" });
      const approval = approvalFor(proposal);
      await expect(broker.approveAndExecute({ ...approval, decision: "always_allow" })).rejects.toMatchObject({ code: "approval_once_required" });
    }
    expect(execute).not.toHaveBeenCalled();
    expect(verifyApproval).not.toHaveBeenCalled();
    const changed = await broker.propose(origin, send);
    state.agentMode = "full";
    expect(await broker.approveAndExecute(approvalFor(changed))).toMatchObject({ status: "rejected", reason: "target_changed" });
    expect(execute).not.toHaveBeenCalled();
    const current = await broker.propose(origin, send);
    expect(await broker.approveAndExecute(approvalFor(current))).toMatchObject({ status: "executed" });
  });
});
