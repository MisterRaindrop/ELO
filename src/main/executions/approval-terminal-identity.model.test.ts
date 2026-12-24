import fc from "fast-check";
import { expect, it } from "vitest";
import type { HostRecord, SessionRecord } from "../../shared/contracts";
import type { PaneHookState } from "../../shared/hook-contracts";
import { BotRepository } from "../bots/BotRepository";
import { CoreDatabase } from "../core/database";
import type { AgentTerminal } from "./AgentTerminal";
import { BotSupervisor } from "./BotSupervisor";
import { ExecutionStore } from "./ExecutionStore";

const session = {
  id: "s",
  hostId: "h",
  provider: "moshi",
  remoteSessionId: "daemon",
  runtimeState: "idle",
} satisfies SessionRecord;
const agentSession = { agent: "codex", sessionId: "bd3d8348-3362-4ee0-802e-ec44cfe628a3" } as const;
const lineageId = "original-terminal";
const paneId = "d0123456789";
const unexpected = (): never => {
  throw new Error("Unexpected external operation");
};

function fixture() {
  const core = new CoreDatabase(":memory:");
  const bots = new BotRepository(core);
  bots.initialize(null);
  const conversation = bots.snapshot().conversations[0];
  bots.setConversationOptions(conversation.id, { approvalLevel: "auto" });
  const store = new ExecutionStore(core);
  const { id } = store.create({
    botId: conversation.memberIds[0],
    conversationId: conversation.id,
    hostId: session.hostId,
    sessionId: session.id,
    target: paneId,
    goal: "Review command",
  });
  store.transition(id, "running", { paneId, agent: "codex" });
  store.event(id, "takeover", {
    paneId,
    panePid: 5000,
    sessionName: "daemon",
    daemonLineageId: lineageId,
    daemonGeneration: 0,
    agentSessionId: agentSession.sessionId,
  });

  // Keep even the PID and hook counter reusable. Only the restore claim distinguishes processes.
  let generation = 0;
  let connected = true;
  let beforeWrite: (() => void) | undefined;
  const received: string[][] = [[]];
  const replace = () => {
    generation++;
    received.push([]);
    connected = true;
  };
  let seq = 7;
  const terminal: AgentTerminal = {
    panes: async () => {
      if (!connected) return [];
      const pane: PaneHookState = {
        paneId,
        panePid: 5000,
        sessionName: "daemon",
        windowIndex: 0,
        paneIndex: 0,
        active: true,
        windowActive: true,
        currentPath: "/work",
        currentCommand: "codex",
        agent: "codex",
        state: "waiting_permission",
        event: "PermissionRequest",
        seq,
        permissionSeq: seq,
        daemon: {
          lineageId,
          generation,
          agentSession,
          ...(generation ? { resume: { state: "resumed", ...agentSession } } : {}),
        },
      };
      return [pane];
    },
    capture: async () => "Would you like to run the following command?\n› 1. Yes, proceed (y)",
    readPayload: async () => ({ tool_name: "Bash", tool_input: { command: "curl https://x" } }),
    sendApprovalKey: async (_host, target, key, permission, working, identity) => {
      beforeWrite?.();
      beforeWrite = undefined;
      // Model the daemon's atomic compare-and-write. An omitted identity is unguarded.
      if (
        !connected ||
        target !== paneId ||
        permission !== String(seq) ||
        working !== undefined ||
        (identity && (identity.generation !== generation || identity.lineageId !== lineageId))
      )
        return "stale";
      received[generation].push(key);
      return "sent";
    },
    isTerminalId: (value) => value === paneId,
    resolveTarget: (panes) => panes[0],
    stateKey: () => paneId,
    sendText: unexpected,
    startAgent: unexpected,
    sendChoiceKeys: unexpected,
    markIdle: unexpected,
    markState: unexpected,
    setBorder: async () => ({ windowStatus: "", paneFormat: "" }),
    restoreBorder: async () => undefined,
  };
  const supervisor = new BotSupervisor({
    store,
    bots,
    terminal,
    hosts: { host: () => ({ id: "h", displayName: "dev" }) as HostRecord, session: () => session },
    checks: { runCheck: unexpected },
    brain: {
      proposePlan: unexpected,
      decide: unexpected,
      chat: unexpected,
      leadReply: unexpected,
      directReply: unexpected,
      assignSessions: unexpected,
      judgeResult: unexpected,
      reviewAction: unexpected,
    },
  });
  async function cycle() {
    await supervisor.tick();
    await supervisor.idle();
  }
  async function request() {
    // Simulate a submitted turn after takeover or recovery. The supervisor creates the card from hooks.
    store.update(id, { pendingInstruction: null, awaitingSeq: seq - 1 });
    await cycle();
    const card = store.pendingApproval(id);
    expect(card).toMatchObject({ paneSeq: seq });
    return card!.id;
  }
  return {
    supervisor,
    store,
    id,
    received,
    request,
    cycle,
    replace,
    disconnect() {
      connected = false;
    },
    race(fault: () => void) {
      beforeWrite = fault;
    },
    advance() {
      seq++;
    },
    async close() {
      await supervisor.stop();
      core.close();
    },
  };
}

type System = ReturnType<typeof fixture>;
interface Model {
  active: string;
  expired: string[];
  inputs: string[][];
}

async function restart(model: Model, real: System, race: boolean, approve: boolean) {
  const old = model.active;
  const reconnect = () => {
    real.disconnect();
    real.replace();
  };
  if (race) real.race(reconnect);
  else reconnect();
  model.inputs.push([]);
  await real.supervisor.decideApproval(old, approve);
  expect(real.received).toEqual(model.inputs);
  expect(real.store.approval(old)).toMatchObject({ decision: "denied", decidedBy: "daemon:restarted" });
  model.expired.push(old);
  await real.cycle();
  expect(
    real.store
      .events(real.id)
      .filter((event) => event.kind === "daemon_rebound")
      .at(-1)?.detail,
  ).toMatchObject({ daemonGeneration: model.expired.length, agentSessionId: agentSession.sessionId });
  model.active = await real.request();
  expect(model.active).not.toBe(old);
}

async function replay(model: Model, real: System, index: number, approve: boolean) {
  const stale = model.expired[index % model.expired.length];
  await real.supervisor.decideApproval(stale, approve);
  expect(real.store.approval(stale)?.decision).toBe("denied");
  expect(real.store.pendingApproval(real.id)?.id).toBe(model.active);
  expect(real.received).toEqual(model.inputs);
}

async function answer(model: Model, real: System, approve: boolean) {
  const click = () => real.supervisor.decideApproval(model.active, approve);
  await Promise.all([click(), click()]);
  await real.supervisor.idle();
  model.inputs[model.inputs.length - 1].push(approve ? "y" : "Escape");
  expect(real.received).toEqual(model.inputs);
  expect(real.store.approval(model.active)?.decision).toBe(approve ? "approved" : "denied");
}

async function scenario(run: (model: Model, real: System) => Promise<void>) {
  const real = fixture();
  try {
    const active = await real.request();
    await run({ active, expired: [], inputs: [[]] }, real);
  } finally {
    await real.close();
  }
}

it("expires a late click after disconnect and accepts only the rebound request", async () => {
  await scenario(async (model, real) => {
    await restart(model, real, false, true);
    await replay(model, real, 0, true);
    await answer(model, real, true);
  });
});

it("expires a click while the daemon is absent and keeps it expired after recovery", async () => {
  await scenario(async (model, real) => {
    real.disconnect();
    await real.supervisor.decideApproval(model.active, true);
    expect(real.store.approval(model.active)).toMatchObject({ decision: "denied", decidedBy: "daemon:restarted" });
    model.expired.push(model.active);
    real.replace();
    model.inputs.push([]);
    await real.cycle();
    model.active = await real.request();
    await replay(model, real, 0, true);
    await answer(model, real, false);
  });
});

it("rejects a superseding prompt between capture and write on the same PTY", async () => {
  await scenario(async (model, real) => {
    real.race(real.advance);
    await expect(real.supervisor.decideApproval(model.active, true)).rejects.toThrow(
      /approval prompt changed|审批提示已经变化/i,
    );
    expect(real.received).toEqual([[]]);
  });
});

it("binds approval inputs to the current daemon generation under reordered clicks", async () => {
  const actions = fc.commands(
    [
      fc.tuple(fc.boolean(), fc.boolean()).map(([race, approve]) => ({
        check: () => true,
        run: (model: Model, real: System) => restart(model, real, race, approve),
        toString: () => `restart(race=${race}, approve=${approve})`,
      })),
      fc.tuple(fc.nat(), fc.boolean()).map(([index, approve]) => ({
        check: () => true,
        run: (model: Model, real: System) => replay(model, real, index, approve),
        toString: () => `replay(${index}, ${approve})`,
      })),
    ],
    { maxCommands: 10 },
  );
  await fc.assert(
    fc.asyncProperty(actions, fc.boolean(), async (commands, approve) => {
      await scenario(async (model, real) => {
        // Even an empty shrunk trace must exercise the read/write race and a live positive control.
        await restart(model, real, true, true);
        await fc.asyncModelRun(() => ({ model, real }), commands);
        await answer(model, real, approve);
      });
    }),
    { seed: Number(process.env.FC_SEED ?? 0x1a02), numRuns: Number(process.env.FC_NUM_RUNS ?? 20) },
  );
});
