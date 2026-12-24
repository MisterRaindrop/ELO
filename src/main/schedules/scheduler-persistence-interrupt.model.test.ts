import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { coreHostId } from "../../shared/execution-contracts";
import { AgentBackendRegistry } from "../agents/agent-backend";
import { BotRepository } from "../bots/BotRepository";
import { CoreDatabase } from "../core/database";
import { BotSupervisor, type SupervisorOptions } from "../executions/BotSupervisor";
import { ExecutionStore, StaleExecutionError, type StoredExecution } from "../executions/ExecutionStore";
import { BotScheduleStore } from "./BotScheduleStore";
import { BotScheduler } from "./BotScheduler";

type Cut = "beforeLaunch" | "afterLaunch" | "uninterrupted";
type Outcome = "done" | "failed" | "cancelled";
type Model = { day: number; outcomes: Outcome[] };
const epoch = Date.UTC(2026, 9, 20, 8, 59);
const minute = 60_000;
const dateKey = (day: number) => new Date(epoch + day * 86400000).toISOString().slice(0, 10);

function fixture(core: CoreDatabase) {
  let time = epoch;
  const clock = () => new Date(time);
  const bots = new BotRepository(core, clock);
  const { conversation } = bots.createBot({
    name: "Reviewer",
    avatar: "R",
    avatarKind: "monogram",
    responsibility: "审核",
    environment: "本机",
  });
  const { id } = new BotScheduleStore(core, clock).save({
    conversationId: conversation.id,
    name: "Review",
    prompt: "Review changes",
    kind: "daily",
    localTime: "09:00",
    timeZone: "UTC",
    retryLimit: 0,
  });
  const executions = new ExecutionStore(core, clock);
  const supervisor = new BotSupervisor({
    bots,
    store: executions,
    hosts: { host: () => undefined, session: () => undefined },
    terminal: {} as SupervisorOptions["terminal"],
    brain: {} as SupervisorOptions["brain"],
    checks: {} as SupervisorOptions["checks"],
    agentBackends: new AgentBackendRegistry([
      {
        id: "codex",
        label: "test",
        capabilities: { locations: ["local"], resume: true, approvals: true, questions: true, enforcesReadOnly: true },
        availability: async () => ({ ok: true }),
        run: async () => {
          throw new Error("Unexpected automatic launch");
        },
      },
    ]),
  });
  // Drive the native worker manually while retaining production batch deduplication and cancel.
  supervisor.tick = async () => {};
  const launches: string[] = [];
  const live = new Set<string>();
  const ids = new Map<number, string>();
  let cut: Cut = "uninterrupted";
  let store = new BotScheduleStore(core, clock);
  function launch(execution: StoredExecution) {
    launches.push(execution.id);
    live.add(execution.id);
    const controller = new AbortController();
    controller.signal.addEventListener("abort", () => live.delete(execution.id));
    supervisor["nativeControllers"].set(execution.id, controller);
    executions.transition(execution.id, "running");
  }

  // Only the scheduler dies. The external worker can outlive the lost dispatch acknowledgement.
  const adapter: ConstructorParameters<typeof BotScheduler>[2] = {
    createExecutions: () => {
      throw new Error("Expected workspace dispatch");
    },
    async createWorkspaceExecutions(input) {
      const batch = supervisor.createExecutions({
        ...input,
        targets: [
          {
            hostId: coreHostId,
            transport: "native",
            provider: "codex",
            cwd: "/workspace",
            sessionId: input.sessionId ?? "",
          },
        ],
      });
      for (const execution of batch) {
        if (execution.state === "queued" && cut !== "beforeLaunch") launch(execution);
      }
      // Drop the continuation entirely. A rejected dispatch would be an ordinary retryable failure.
      if (cut !== "uninterrupted") return new Promise<StoredExecution[]>(() => {});
      return batch;
    },
  };
  function restart() {
    store = new BotScheduleStore(core, clock);
    return new BotScheduler(store, new BotRepository(core, clock), adapter, clock, new ExecutionStore(core, clock));
  }
  let scheduler = restart();
  const run = (day: number) => store.run(id, dateKey(day));
  function verify(model: Model) {
    expect(launches).toEqual([...ids.values()]);
    expect(launches).toHaveLength(model.day + 1);
    expect(live).toEqual(new Set(model.outcomes[model.day] ? [] : [ids.get(model.day)]));
    for (const [day, executionId] of ids) {
      const outcome = model.outcomes[day];
      expect(executions.get(executionId)?.state).toBe(outcome ?? "running");
      expect(run(day)).toMatchObject({
        executionIds: [executionId],
        attempt: 1,
        state: outcome === "cancelled" ? "skipped" : outcome === "done" ? "succeeded" : (outcome ?? "dispatched"),
      });
    }
  }
  return {
    verify,
    async fire(day: number, point: Cut) {
      time = epoch + day * 86400000;
      await scheduler.tick();
      expect(run(day)).toBeUndefined();
      expect(launches).toHaveLength(day);
      time += minute;
      cut = point;
      const tick = scheduler.tick();
      expect(scheduler.tick()).toBe(tick);
      const message = bots.findMessageByClientId(conversation.id, `schedule:${id}:${dateKey(day)}`);
      const batch = executions.byBatch(`msg:${message?.id}`);
      expect(batch).toHaveLength(1);
      const execution = batch[0]!;
      ids.set(day, execution.id);
      expect(launches).toHaveLength(point === "beforeLaunch" ? day : day + 1);
      if (point !== "uninterrupted") {
        expect(run(day)).toMatchObject({ state: "running", executionIds: [] });
        expect(executions.get(execution.id)?.state).toBe(point === "beforeLaunch" ? "queued" : "running");
        scheduler.stop();
        cut = "uninterrupted";
        scheduler = restart();
        await scheduler.tick();
      } else await tick;
      await scheduler.tick();
    },
    async step(day: number, action: Action) {
      time += minute;
      const executionId = ids.get(day)!;
      const before = executions.get(executionId);
      const receipt = run(day);
      if (action === "restart") scheduler = restart();
      else if (action === "cancelled") await supervisor.cancel(executionId);
      else if (action !== "tick") {
        live.delete(executionId);
        try {
          executions.transition(executionId, action, {}, undefined, "running");
        } catch (error) {
          if (!(error instanceof StaleExecutionError)) throw error;
        }
      }
      await scheduler.tick();
      if (before?.finishedAt) {
        expect(executions.get(executionId)).toEqual(before);
        expect(run(day)).toEqual(receipt);
      }
    },
  };
}

type Real = ReturnType<typeof fixture>;
type Action = Outcome | "restart" | "tick";
function command(action: Action | Cut): fc.AsyncCommand<Model, Real> {
  return {
    check: (model) =>
      action === "beforeLaunch" || action === "afterLaunch" || action === "uninterrupted"
        ? !!model.outcomes[model.day] && model.day < 2
        : true,
    async run(model, real) {
      if (action === "beforeLaunch" || action === "afterLaunch" || action === "uninterrupted") {
        model.day++;
        await real.fire(model.day, action);
      } else {
        if (action !== "restart" && action !== "tick") model.outcomes[model.day] ??= action;
        await real.step(model.day, action);
      }
      real.verify(model);
    },
    toString: () => action,
  };
}

async function scenario(point: Cut, commands: Iterable<fc.AsyncCommand<Model, Real>>) {
  const core = new CoreDatabase(":memory:");
  try {
    const real = fixture(core);
    const model: Model = { day: 0, outcomes: [] };
    await real.fire(0, point);
    real.verify(model);
    await fc.asyncModelRun(() => ({ model, real }), commands);
  } finally {
    core.close();
  }
}

describe("scheduler persistence interruption", () => {
  it.each(["beforeLaunch", "afterLaunch"] as const)(
    "recovers %s and stops the worker despite late receipts",
    async (point) => {
      await scenario(point, [
        command("restart"),
        command("cancelled"),
        command("done"),
        command("restart"),
        command("failed"),
      ]);
    },
  );

  it("isolates consecutive fires across recovery and conflicting receipts", async () => {
    await scenario("uninterrupted", [
      command("done"),
      command("failed"),
      command("beforeLaunch"),
      command("failed"),
      command("restart"),
      command("done"),
      command("afterLaunch"),
      command("cancelled"),
      command("done"),
    ]);
  });

  it("preserves one launch and the first terminal receipt per UTC fire", async () => {
    const cuts = fc.constantFrom<Cut>("beforeLaunch", "afterLaunch", "uninterrupted");
    const actions = fc.constantFrom<Action>("tick", "restart", "cancelled", "done", "failed");
    const commands = fc.commands([actions.map(command), cuts.map(command)], { maxCommands: 20 });
    await fc.assert(fc.asyncProperty(cuts, commands, scenario), {
      seed: Number(process.env.FC_SEED ?? 18492011),
      numRuns: Number(process.env.FC_NUM_RUNS ?? 30),
    });
  }, 30000);
});
