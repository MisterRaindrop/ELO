import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentBackendRegistry } from "../../../src/main/agents/agent-backend";
import { BotRepository } from "../../../src/main/bots/BotRepository";
import { CoreDatabase } from "../../../src/main/core/database";
import { BotSupervisor } from "../../../src/main/executions/BotSupervisor";
import { ExecutionStore, StaleExecutionError } from "../../../src/main/executions/ExecutionStore";
import { assertTransition, canTransition } from "../../../src/main/executions/state-machine";
import { coreHostId, terminalExecutionStates, type ExecutionMode, type ExecutionState } from "../../../src/shared/execution-contracts";

const terminal = ["done", "failed", "cancelled"] as const;
const activeEdges = {
  queued: ["understanding", "running", "waiting_user"],
  understanding: ["waiting_user", "waiting_approval", "reconnecting"],
  waiting_user: ["queued", "running", "understanding", "waiting_user", "verifying"],
  running: ["waiting_approval", "waiting_user", "reconnecting", "verifying", "done"],
  waiting_approval: ["running", "understanding", "waiting_user", "reconnecting"],
  reconnecting: ["running", "understanding", "waiting_user", "waiting_approval", "verifying"],
  verifying: ["done", "running", "waiting_user", "reconnecting"],
} satisfies Record<Exclude<ExecutionState, (typeof terminal)[number]>, ExecutionState[]>;

const states = [...Object.keys(activeEdges), ...terminal] as ExecutionState[];
function allowedByModel(from: ExecutionState, to: ExecutionState): boolean {
  if (from === "done" || from === "failed" || from === "cancelled") return false;
  return to === "failed" || to === "cancelled" || (activeEdges[from] as ExecutionState[]).includes(to);
}

describe("execution transition graph", () => {
  it("recognizes the published terminal states", () => {
    expect(terminalExecutionStates).toEqual(terminal);
  });

  it.each(states)("checks every destination from %s", (from) => {
    for (const to of states) {
      const expected = allowedByModel(from, to);
      expect(canTransition(from, to), `${from} → ${to}`).toBe(expected);
      const attempt = () => assertTransition(from, to);
      if (expected) expect(attempt).not.toThrow();
      else expect(attempt).toThrow(`Invalid execution transition: ${from} → ${to}`);
    }
  });

  it("matches the model across generated sequences of attempted transitions", () => {
    const state = fc.constantFrom(...states);
    fc.assert(fc.property(state, fc.array(state, { minLength: 1, maxLength: 40 }), (start, attempts) => {
      let model = start;
      let actual = start;
      for (const next of attempts) {
        const expected = allowedByModel(model, next);
        const permitted = canTransition(actual, next);
        expect(permitted, `${actual} → ${next}`).toBe(expected);
        if (expected) model = next;
        if (permitted) actual = next;
        expect(actual).toBe(model);
      }
    }), {
      seed: Number(process.env.FC_SEED ?? 0x1a02),
      numRuns: Number(process.env.FC_NUM_RUNS ?? 100),
    });
  });
});

it("[P0] leaves a hard-floor native request pending in Auto despite an allowing classifier", async () => {
  const { core, dir, store, now } = fixture();
  const bots = new BotRepository(core);
  bots.initialize(null);
  const conversationId = bots.snapshot().conversations[0].id;
  bots.setConversationOptions(conversationId, { approvalLevel: "auto" });
  const unexpected = () => { throw new Error("Unexpected external call in the approval fixture"); };
  const reviewAction = vi.fn(async () => ({ allow: true, reason: "The classifier would allow the command" }));
  let approved: unknown;
  const supervisor = new BotSupervisor({
    store, bots, now: () => now().getTime(), hosts: { host: () => undefined, session: () => undefined },
    terminal: {
      panes: async () => [], resolveTarget: unexpected, isTerminalId: unexpected,
      capture: unexpected, sendText: unexpected, startAgent: unexpected, sendApprovalKey: unexpected,
      sendChoiceKeys: unexpected, readPayload: unexpected, stateKey: unexpected,
      markIdle: unexpected, markState: unexpected, setBorder: unexpected, restoreBorder: unexpected,
    },
    checks: { runCheck: unexpected },
    brain: {
      proposePlan: unexpected, decide: unexpected, chat: unexpected, leadReply: unexpected,
      directReply: unexpected, assignSessions: unexpected, judgeResult: unexpected, reviewAction,
    },
    agentBackends: new AgentBackendRegistry([{
      id: "codex", label: "Scripted Agent", availability: async () => ({ ok: true }),
      capabilities: { enforcesReadOnly: true, resume: true, approvals: true, questions: true, locations: ["local"] },
      run: async (input) => {
        const command = "git -C project --no-pager push";
        approved = await input.approve!({ title: "Command approval", detail: command, riskDetail: command, input: { command }, autoReviewed: true }, input.signal!);
        return { sessionId: "approval-test", text: "Task complete" };
      },
    }]),
  });
  try {
    const [execution] = supervisor.createExecutions({
      conversationId, mode: "chat", clientMessageId: "l1-hard-floor", goal: "Publish changes",
      targets: [{ hostId: coreHostId, sessionId: "approval-test", transport: "native", provider: "codex", cwd: dir }],
    });
    await vi.waitFor(async () => {
      await supervisor.tick();
      expect(store.get(execution.id)?.state).toBe("waiting_approval");
      expect(bots.messages(conversationId, { limit: 30 })
        .some(({ meta }) => meta?.kind === "approval" && meta.executionId === execution.id)).toBe(true);
    });
    const pending = store.pendingApproval(execution.id)!;
    expect(pending.risk).toBe("hard_floor");
    expect(store.get(execution.id)?.state).toBe("waiting_approval");
    expect(reviewAction).not.toHaveBeenCalled();
    await expect(supervisor.decideApproval(pending.id, true, "bot:classifier")).rejects.toThrow("必须由用户审批");
    expect(store.pendingApproval(execution.id)?.id).toBe(pending.id);
    expect(approved).toBeUndefined();
    await supervisor.decideApproval(pending.id, false);
    await vi.waitFor(() => expect(approved).toBe(false));
  } finally {
    await supervisor.stop();
  }
});

const databases: CoreDatabase[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "moshi-l1-execution-"));
  dirs.push(dir);
  const path = join(dir, "core.sqlite");
  let time = Date.parse("2026-01-01T00:00:00Z");
  const now = () => new Date(time);
  const connect = () => {
    const core = new CoreDatabase(path);
    databases.push(core);
    return { core, store: new ExecutionStore(core, now) };
  };
  const { core, store } = connect();
  const create = () => store.create({ botId: "bot", conversationId: "chat", hostId: coreHostId, target: "agent", goal: "check" });
  return { dir, core, store, create, connect, now, advance: (ms: number) => { time += ms; } };
}

describe("ExecutionStore transition persistence", () => {
  it("allows one CAS writer from the same snapshot across two SQLite connections", async () => {
    const { store, create, connect } = fixture();
    const { id } = create();
    const peer = connect().store;
    const firstSnapshot = store.get(id)!;
    const secondSnapshot = peer.get(id)!;
    const racing = [
      Promise.resolve().then(() => store.transition(id, "running", { lastReply: "first" }, { writer: "first" }, firstSnapshot.state)),
      Promise.resolve().then(() => peer.transition(id, "running", { lastReply: "second" }, { writer: "second" }, [secondSnapshot.state, "waiting_user"])),
    ];
    const results = await Promise.allSettled(racing);
    const winners = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
    const losers = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0]).toBeInstanceOf(StaleExecutionError);
    expect(losers[0]).toMatchObject({ executionId: id, state: "running" });
    expect(connect().store.get(id)).toEqual(winners[0]);
    expect(peer.events(id).filter(({ kind }) => kind === "state")).toEqual([
      { kind: "state", at: expect.any(String), detail: { from: "queued", to: "running", writer: winners[0].lastReply } },
    ]);
  });

  it("rejects illegal transitions without changing the record or persisting an event", () => {
    const { store, create, connect } = fixture();
    const execution = create();
    const before = store.events(execution.id);
    const notify = vi.fn();
    store.onChange(notify);
    expect(() => store.transition(execution.id, "done", { lastReply: "illegal" }, { attempt: true }, "queued"))
      .toThrow("Invalid execution transition: queued → done");
    const reader = connect().store;
    expect(reader.get(execution.id)).toEqual(execution);
    expect(reader.events(execution.id)).toEqual(before);
    expect(notify).not.toHaveBeenCalled();
  });

  it("rolls back the state and patch when the state event insert fails", () => {
    const { core, store, create, connect } = fixture();
    const execution = create();
    const before = store.events(execution.id);
    core.db.exec(`
      CREATE TRIGGER reject_state_event BEFORE INSERT ON execution_events
      WHEN NEW.kind = 'state'
      BEGIN SELECT RAISE(ABORT, 'injected state event failure'); END;
    `);
    expect(() => store.transition(execution.id, "running", { lastReply: "partial" }, { attempt: true }, "queued"))
      .toThrow("injected state event failure");
    const reader = connect().store;
    expect(reader.get(execution.id)).toEqual(execution);
    expect(reader.events(execution.id)).toEqual(before);

    core.db.exec("DROP TRIGGER reject_state_event");
    store.transition(execution.id, "running", { lastReply: "retry" }, undefined, "queued");
    expect(reader.get(execution.id)).toMatchObject({ state: "running", lastReply: "retry" });
    expect(reader.events(execution.id).slice(before.length)).toEqual([
      { kind: "state", at: expect.any(String), detail: { from: "queued", to: "running" } },
    ]);
  });

  it("adds time waiting for the user or approval once and keeps active time in the budget", () => {
    const { store, create, advance, connect } = fixture();
    const { id, deadlineAt } = create();
    const deadline = Date.parse(deadlineAt);
    store.transition(id, "running", {}, undefined, "queued");
    advance(3_000);
    store.transition(id, "waiting_user", { waitingFor: "question" }, undefined, "running");
    advance(6_000);
    store.transition(id, "waiting_user", { question: "still waiting" }, undefined, "waiting_user");
    expect(store.get(id)?.deadlineAt).toBe(deadlineAt);
    advance(4_000);
    const peer = connect().store;
    expect(peer.transition(id, "running", { waitingFor: null }, undefined, "waiting_user").deadlineAt)
      .toBe(new Date(deadline + 10_000).toISOString());

    advance(2_000);
    store.transition(id, "waiting_approval", {}, undefined, "running");
    advance(7_000);
    const resumed = peer.transition(id, "running", {}, undefined, "waiting_approval");
    expect(resumed.deadlineAt).toBe(new Date(deadline + 17_000).toISOString());
    advance(3_000);
    expect(store.transition(id, "verifying", {}, undefined, "running").deadlineAt).toBe(resumed.deadlineAt);
  });

  it("clamps a backwards clock and honors an explicit replacement deadline", () => {
    const { store, create, advance } = fixture();
    const { id, deadlineAt } = create();
    store.transition(id, "waiting_user", {}, undefined, "queued");
    advance(-2_000);
    expect(store.transition(id, "running", {}, undefined, "waiting_user").deadlineAt).toBe(deadlineAt);
    store.transition(id, "waiting_approval", {}, undefined, "running");
    advance(1_000);
    const replacement = new Date(Date.parse(deadlineAt) + 60_000).toISOString();
    expect(store.transition(id, "running", { deadlineAt: replacement }, undefined, "waiting_approval").deadlineAt).toBe(replacement);
  });
});

describe("BotSupervisor completion paths", () => {
  it.each(["chat", "supervised"] satisfies ExecutionMode[])("completes %s through its own state sequence", async (mode) => {
    const { core, dir, store, now } = fixture();
    const bots = new BotRepository(core);
    bots.initialize(null);
    const conversationId = bots.snapshot().conversations[0].id;
    bots.setConversationOptions(conversationId, { approvalLevel: "auto" });
    store.saveSettings({ ...store.settings(), crossReview: false });
    const unexpected = () => { throw new Error("Unexpected external call in the native execution fixture"); };
    const proposePlan = vi.fn(async () => ({ plan: "Run an acceptance check", acceptance: [{ command: "true" }], firstInstruction: "Finish the task" }));
    const decide = vi.fn(async () => ({ action: "claim_done" as const, message: "Task complete", instruction: "" }));
    const supervisor = new BotSupervisor({
      store, bots, now: () => now().getTime(),
      hosts: { host: () => undefined, session: () => undefined },
      terminal: {
        panes: async () => [], resolveTarget: unexpected, isTerminalId: unexpected,
        capture: unexpected, sendText: unexpected, startAgent: unexpected, sendApprovalKey: unexpected,
        sendChoiceKeys: unexpected, readPayload: unexpected, stateKey: unexpected,
        markIdle: unexpected, markState: unexpected, setBorder: unexpected, restoreBorder: unexpected,
      },
      checks: { runCheck: unexpected },
      brain: {
        proposePlan, decide, chat: unexpected, leadReply: unexpected, directReply: unexpected,
        assignSessions: unexpected, judgeResult: unexpected, reviewAction: unexpected,
      },
      agentBackends: new AgentBackendRegistry([{
        id: "codex", label: "Scripted Agent", availability: async () => ({ ok: true }),
        capabilities: { enforcesReadOnly: true, resume: true, approvals: true, questions: true, locations: ["local"] },
        run: async () => ({ sessionId: "scripted-session", text: "Task complete" }),
      }]),
    });

    try {
      const [execution] = supervisor.createExecutions({
        conversationId, mode, clientMessageId: `l1-${mode}`, goal: "Inspect the test project",
        targets: [{ hostId: coreHostId, sessionId: `target-${mode}`, transport: "native", provider: "codex", cwd: dir }],
      });
      const waitForState = (state: ExecutionState) => vi.waitFor(async () => {
        await supervisor.tick();
        await supervisor.idle();
        expect(store.get(execution.id)?.state).toBe(state);
      }, { timeout: 5_000 });

      if (mode === "supervised") {
        await waitForState("waiting_user");
        expect(store.get(execution.id)?.waitingFor).toBe("plan");
        await supervisor.confirmPlan(execution.id);
      }
      await waitForState("done");
      const events = store.events(execution.id).filter(({ kind }) => kind === "state").map(({ detail }) => detail?.to);
      const finished = store.get(execution.id)!;

      if (mode === "chat") {
        expect(events).toEqual(["running", "done"]);
        expect(finished.verification).toBeUndefined();
        expect(proposePlan).not.toHaveBeenCalled();
        expect(decide).not.toHaveBeenCalled();
      } else {
        expect(events).toEqual(["understanding", "waiting_user", "running", "verifying", "done"]);
        expect(finished.verification).toMatchObject({ passed: true, checks: [{ command: "true", exitCode: 0 }] });
        expect(proposePlan).toHaveBeenCalledOnce();
        expect(decide).toHaveBeenCalledOnce();
      }
      expect(finished.finishedAt).toBe(now().toISOString());
    } finally {
      await supervisor.stop();
    }
  });
});
