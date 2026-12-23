import { CoreDatabase } from "../../../../main/core/database";
import { BotItemStore } from "../../../../main/bots/BotItemStore";
import { BotRepository } from "../../../../main/bots/BotRepository";
import { BotViews } from "../../../../main/bots/bot-views-service";
import { ExecutionStore } from "../../../../main/executions/ExecutionStore";
import { BotScheduleStore } from "../../../../main/schedules/BotScheduleStore";
import type { BoardStageRecord, HostSnapshot, TaskRecord } from "../../../../shared/contracts";
import type { BotChangedEvent } from "../../../../shared/bot-contracts";

/** A Bot's panel data served by Core's real stores in memory, as main serves it, for renderer tests. */
export function panelWorld(options: { repository?: BotRepository } = {}) {
  const repository = options.repository ?? new BotRepository(new CoreDatabase(":memory:"));
  const core = (repository as unknown as { core: CoreDatabase }).core;
  const executions = new ExecutionStore(core);
  const schedules = new BotScheduleStore(core);
  const items = new BotItemStore(core, { botName: () => null, conversation: () => ({ kind: "direct", title: null }), execution: () => undefined, task: () => undefined });
  const board: { tasks: TaskRecord[]; stages: BoardStageRecord[] } = { tasks: [], stages: [] };
  const hosts: HostSnapshot[] = [];
  const woken: Array<{ conversationId: string; botId: string; note: { from: string; text: string } }> = [];
  const views = new BotViews({
    core, bots: repository, executions, schedules, items, replying: () => [], hosts: () => hosts, board: () => board,
    wake: (conversationId, botId, note) => { woken.push({ conversationId, botId, note }); },
  });
  const handlers = views.handlers();
  const listeners = new Set<(event: BotChangedEvent) => void>();
  const calls: Array<{ channel: string; payload: unknown }> = [];
  const client = {
    invoke: <T,>(channel: string, payload?: unknown): Promise<T> => {
      calls.push({ channel, payload });
      const handler = handlers[channel];
      if (!handler) return Promise.reject(new Error(`no handler for ${channel}`));
      return Promise.resolve().then(() => handler(payload) as T);
    },
    onChanged: (listener: (event: BotChangedEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    core, repository, executions, schedules, items, board, hosts, views, handlers, client, calls, woken,
    emit: (conversationIds: string[] = []) => listeners.forEach((listener) => listener({ conversationIds })),
  };
}
