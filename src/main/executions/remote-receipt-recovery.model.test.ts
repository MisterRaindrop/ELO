import { randomUUID } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { TerminalSnapshot } from "../../daemon/protocol/terminal-snapshot";
import { AgentBackendRegistry, TurnAcceptanceUnknownError } from "../agents/agent-backend";
import { BotRuntimeLogger } from "../bots/runtime/runtime-logger";
import { BotRuntimeSwitches } from "../bots/runtime/runtime-switches";
import { TurnRunStore } from "../bots/runtime/turn-run-store";
import { CoreDatabase } from "../core/database";
import { openDaemonPty, type DaemonPtyClient } from "../terminal/daemon-pty";
import { BotSupervisor, RuntimeBotRepository, type SupervisorOptions } from "./BotSupervisor";
import { ExecutionStore } from "./ExecutionStore";

type Stream = Parameters<DaemonPtyClient["attach"]>[1];
const snapshot = (snapshotAnsi: string): TerminalSnapshot => ({
  snapshotAnsi,
  scrollbackAnsi: "",
  rehydrateSequences: "",
  cwd: "/srv",
  modes: { bracketedPaste: false, mouseTracking: false, applicationCursor: false, alternateScreen: false },
  cols: 80,
  rows: 24,
  scrollbackLines: 0,
});

function client(root: string, log: string, marker: string, interrupt = false) {
  const core = new CoreDatabase(join(root, "client.db"));
  const store = new ExecutionStore(core);
  const bots = new RuntimeBotRepository(core);
  bots.initialize(null);
  const turnRuns = new TurnRunStore(core);
  const host = {
    id: "remote",
    displayName: "remote",
    address: "remote.invalid",
    sshPort: 22,
    username: "tester",
    authKind: "ssh-agent" as const,
    preferredTransport: "ssh" as const,
    createdAt: "",
    updatedAt: "",
  };
  const agentBackends = new AgentBackendRegistry([
    {
      id: "codex",
      label: "Codex",
      capabilities: {
        enforcesReadOnly: true,
        resume: true,
        approvals: true,
        questions: true,
        locations: ["local", "ssh"],
      },
      availability: async () => ({ ok: true }),
      async run(input) {
        // No deduplication here. Every dispatch commits an externally observable effect.
        appendFileSync(
          log,
          (input.location.kind === "ssh" && input.prompt.includes(marker) ? marker : "unexpected") + "\n",
        );
        if (interrupt) await supervisor.stop();
        throw new TurnAcceptanceUnknownError("lost after commit");
      },
    },
  ]);
  const supervisor: BotSupervisor = new BotSupervisor({
    store,
    bots,
    agentBackends,
    directAgentChat: true,
    runtime: {
      db: core.db,
      logger: new BotRuntimeLogger(),
      switches: new BotRuntimeSwitches(core),
      ownerEpoch: () => 12,
      turnRuns,
    },
    hosts: { host: (id) => (id === host.id ? host : undefined), session: () => undefined },
    terminal: {} as SupervisorOptions["terminal"],
    checks: {} as SupervisorOptions["checks"],
    brain: {} as SupervisorOptions["brain"],
    mcp: { grant: () => ({ url: "http://localhost", token: "test", revoke: () => undefined }) },
  });
  return {
    supervisor,
    store,
    turnRuns,
    core,
    conversationId: bots.snapshot().conversations[0].id,
    async close() {
      await supervisor.stop();
      core.close();
    },
  };
}

type Model = { generation: number; screen: string };
async function scenario(root: string, interrupt: boolean) {
  const marker = randomUUID();
  const log = join(root, "effects");
  let current = client(root, log, marker, interrupt);
  const streams: Stream[] = [];
  const clientPty: DaemonPtyClient = {
    supportsBinaryWrite: () => true,
    notify: vi.fn(() => true),
    request: vi.fn(async () => ({ resized: true })) as DaemonPtyClient["request"],
    attach: async (_, handlers) => {
      streams.push(handlers);
      return { info: {} as never, snapshot: snapshot("screen-" + streams.length), detach: async () => undefined };
    },
  };
  // Retain listeners across reconnects so a broken fence really would corrupt this view.
  let screen = "";
  const exits: number[] = [];
  async function connect() {
    const pty = await openDaemonPty(clientPty, "d0000000001", 80, 24);
    pty.onData((data, meta) => {
      screen = meta?.reset ? data : screen + data;
    });
    pty.onExit((event) => exits.push(event.exitCode));
    return pty;
  }
  let active = await connect();
  async function reconnect() {
    streams.at(-1)!.onDisconnect?.();
    active = await connect();
  }
  async function tick() {
    await current.supervisor.tick();
    await current.supervisor.idle();
  }
  async function restart() {
    await current.close();
    current = client(root, log, marker);
    await tick();
  }
  try {
    const { id } = current.supervisor.createExecutions({
      mode: "chat",
      conversationId: current.conversationId,
      goal: marker,
      clientMessageId: marker,
      targets: [
        {
          hostId: "remote",
          sessionId: "workspace",
          transport: "native",
          provider: "codex",
          cwd: root,
          label: "remote",
        },
      ],
    })[0];
    await tick();
    if (interrupt) {
      expect(current.store.get(id)?.runtime.pendingInstruction).toBe(marker);
      expect(current.turnRuns.listByExecution(id)).toMatchObject([
        { status: "pending", acceptanceState: "sent_unknown" },
      ]);
      await restart();
    }
    function verify(model: Model) {
      expect(readFileSync(log, "utf8")).toBe(marker + "\n");
      expect(current.store.get(id)).toMatchObject({ state: "waiting_user", waitingFor: "paused" });
      expect(current.store.get(id)?.runtime.pendingInstruction).toBeUndefined();
      expect(current.turnRuns.listByExecution(id)).toMatchObject([
        { status: "unknown", acceptanceState: "sent_unknown" },
      ]);
      expect(current.store.events(id)).toContainEqual(
        expect.objectContaining({ kind: "paused", detail: expect.objectContaining({ by: "TURN_ACCEPTANCE_UNKNOWN" }) }),
      );
      expect(screen).toBe(model.screen);
      expect(exits).toHaveLength(model.generation - 1);
    }
    verify({ generation: 1, screen: "screen-1" });
    await reconnect();
    return {
      verify,
      restart,
      tick,
      reconnect,
      streams,
      async close() {
        active.kill();
        await current.close();
      },
    };
  } catch (error) {
    active.kill();
    await current.close();
    throw error;
  }
}

type Real = Awaited<ReturnType<typeof scenario>>;
type Action = "restart" | "retry" | "reconnect" | "live" | "data" | "snapshot" | "exit" | "disconnect";
function command(action: Action, index: number): fc.AsyncCommand<Model, Real> {
  return {
    check: () => true,
    toString: () => action + "(" + index + ")",
    async run(model, real) {
      const old = real.streams[index % (model.generation - 1)];
      switch (action) {
        case "restart":
          await real.restart();
          break;
        case "retry":
          await real.tick();
          break;
        case "reconnect":
          await real.reconnect();
          model.generation++;
          model.screen = "screen-" + model.generation;
          break;
        case "live":
          real.streams.at(-1)!.onData("live-" + index);
          model.screen += "live-" + index;
          break;
        case "data":
          old.onData("old-" + index);
          break;
        case "snapshot":
          old.onSnapshot?.(snapshot("old-" + index));
          break;
        case "exit":
          old.onExit?.(1, null);
          break;
        case "disconnect":
          old.onDisconnect?.();
          break;
      }
      real.verify(model);
    },
  };
}
async function replay(commands: Iterable<fc.AsyncCommand<Model, Real>>, interrupt = false) {
  const root = mkdtempSync(join(tmpdir(), "receipt-"));
  try {
    const real = await scenario(root, interrupt);
    try {
      await fc.asyncModelRun(() => ({ model: { generation: 2, screen: "screen-2" }, real }), commands);
    } finally {
      await real.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
describe("remote receipt recovery", () => {
  it.each([true, false])("fences old frames after lost receipt (interrupted=%s)", async (interrupt) => {
    await replay(
      (["restart", "retry", "live", "snapshot", "data", "exit", "disconnect", "live"] as const).map((action, i) =>
        command(action, i),
      ),
      interrupt,
    );
  });
  it("preserves a single effect under reordered retries and reconnects", async () => {
    const actions = fc.constantFrom<Action>(
      "restart",
      "retry",
      "live",
      "reconnect",
      "snapshot",
      "data",
      "exit",
      "disconnect",
    );
    const sequences = fc.commands([fc.tuple(actions, fc.nat(100)).map(([action, index]) => command(action, index))], {
      maxCommands: 16,
    });
    await fc.assert(fc.asyncProperty(sequences, fc.boolean(), replay), {
      seed: Number(process.env.FC_SEED ?? 20261224),
      numRuns: Number(process.env.FC_NUM_RUNS ?? 25),
    });
  }, 60000);
});
