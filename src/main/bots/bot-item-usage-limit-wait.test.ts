import { describe, expect, it } from "vitest";
import { CoreDatabase } from "../core/database";
import { BotItemStore, type BotItemContext } from "./BotItemStore";
import { BotItemUsageLimitWaits, moveItemsOnUsageLimits, usageLimitWaitText, type UsageLimitExecutions } from "./bot-item-usage-limit-wait";

const bot = { kind: "bot" as const, botId: "b1", conversationId: "c1" };
const owner = { kind: "owner" as const, device: "desktop" as const };

type Fake = { state: "running" | "waiting_user" | "done"; waitingFor?: "paused" | "question"; agent?: "claude" | "codex"; events: Array<{ kind: string; detail?: Record<string, unknown> }> };

function world() {
  const fakes = new Map<string, Fake>();
  const context: BotItemContext = {
    botName: () => "小助手",
    conversation: () => ({ kind: "direct", title: "小助手" }),
    execution: (id) => {
      const fake = fakes.get(id);
      return fake ? { goal: "g", state: fake.state, botId: "b1", ...(fake.waitingFor ? { waitingFor: fake.waitingFor } : {}) } : undefined;
    },
    task: () => undefined,
  };
  const store = new BotItemStore(new CoreDatabase(":memory:"), context, () => 1_000_000);
  const listeners = new Set<() => void>();
  const settings = { autoContinueAfterUsageLimit: true };
  const executions: UsageLimitExecutions & { onChange(listener: () => void): () => void } = {
    get: (id) => {
      const fake = fakes.get(id);
      return fake ? { id, state: fake.state, ...(fake.waitingFor ? { waitingFor: fake.waitingFor } : {}), agent: fake.agent ?? "claude" } : undefined;
    },
    events: (id) => fakes.get(id)?.events ?? [],
    settings: () => settings,
    onChange: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
  };
  const changed = () => listeners.forEach((listener) => listener());
  const limit = (id: string, resumeAt: string, agent: "claude" | "codex" = "claude") => {
    fakes.set(id, { state: "waiting_user", waitingFor: "paused", agent, events: [...(fakes.get(id)?.events ?? []), { kind: "usage_limited", detail: { resumeAt } }] });
  };
  return { store, fakes, executions, settings, changed, limit };
}

describe("usage-limit wait text", () => {
  it("names the soonest continue, says when Moshi does not continue, and waits for every live execution", () => {
    const at = new Date(2026, 10, 24, 14, 5).getTime();
    expect(usageLimitWaitText([{ agent: "claude", at, auto: true }, { agent: "codex", at: at + 60_000, auto: true }])).toBe("用量上限 · Claude 11-24 14:05 自动继续");
    expect(usageLimitWaitText([{ agent: "codex", at, auto: false }])).toBe("用量上限 · Codex 11-24 14:05 后可继续");
    expect(usageLimitWaitText([{ agent: "codex", at: Number.NaN, auto: true }])).toBe("用量上限 · Codex，等用量重置");
    expect(usageLimitWaitText([{ agent: "claude", at, auto: true }, null])).toBeNull();
    expect(usageLimitWaitText([])).toBeNull();
  });
});

describe("items wait while their executions wait on a usage limit", () => {
  it("goes Waiting (other, 用量上限) and back to In progress once the execution continues", () => {
    const w = world();
    w.fakes.set("e1", { state: "running", events: [] });
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "修 CI", status: "working", links: [{ kind: "execution", ref: "e1" }] }, bot);
    const waits = new BotItemUsageLimitWaits(w.store, w.executions);
    waits.start();
    expect(w.store.get(uid)?.status).toBe("working");

    w.limit("e1", new Date(2026, 10, 24, 14, 5).toISOString());
    w.changed();
    expect(w.store.get(uid)).toMatchObject({ status: "waiting", wait: { reason: "other", text: "用量上限 · Claude 11-24 14:05 自动继续" } });
    const event = w.store.show(uid).events.at(-1);
    expect(event).toMatchObject({ kind: "status", actor: { kind: "moshi", why: "usage_limit" }, data: { from: "working", to: "waiting", reason: "other" } });

    w.fakes.set("e1", { state: "running", events: [] });
    w.changed();
    expect(w.store.get(uid)?.status).toBe("working");
    expect(w.store.show(uid).events.at(-1)).toMatchObject({ actor: { kind: "moshi" }, data: { from: "waiting", to: "working", cause: "usage_limit_ended" } });
    waits.stop();
  });

  it("waits only when every live execution is stopped, and follows the soonest", () => {
    const w = world();
    w.fakes.set("e1", { state: "running", events: [] });
    w.fakes.set("e2", { state: "done", events: [] });
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "两路", status: "working", links: [{ kind: "execution", ref: "e1" }, { kind: "execution", ref: "e2" }, { kind: "execution", ref: "e3" }] }, bot);
    w.fakes.set("e3", { state: "running", events: [] });
    w.limit("e1", new Date(2026, 10, 24, 15, 0).toISOString());
    expect(moveItemsOnUsageLimits(w.store, w.executions)).toEqual([]);
    w.limit("e3", new Date(2026, 10, 24, 14, 0).toISOString(), "codex");
    expect(moveItemsOnUsageLimits(w.store, w.executions)).toEqual([uid]);
    expect(w.store.get(uid)?.wait?.text).toBe("用量上限 · Codex 11-24 14:00 自动继续");
    // Nothing changed: nothing written again.
    expect(moveItemsOnUsageLimits(w.store, w.executions)).toEqual([]);
  });

  it("leaves alone a task the user paused and a wait the Bot or the user set", () => {
    const w = world();
    w.fakes.set("e1", { state: "waiting_user", waitingFor: "paused", events: [{ kind: "usage_limited", detail: { resumeAt: "x" } }, { kind: "paused", detail: { by: "user" } }] });
    const paused = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "暂停的", status: "working", links: [{ kind: "execution", ref: "e1" }] }, bot);
    w.limit("e2", new Date(2026, 10, 24, 14, 0).toISOString());
    const waiting = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "等 CI", status: "working", links: [{ kind: "execution", ref: "e2" }] }, bot);
    w.store.set(waiting.uid, { status: "waiting", waitReason: "ci", note: "等 CI 跑完" }, bot);
    const yours = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "你的", status: "working", links: [{ kind: "execution", ref: "e2" }] }, bot);
    w.store.ownerStatus({ uids: [yours.uid], to: "needs_you" }, owner);
    moveItemsOnUsageLimits(w.store, w.executions);
    expect(w.store.get(paused.uid)?.status).toBe("working");
    expect(w.store.get(waiting.uid)?.wait).toMatchObject({ reason: "ci", text: "等 CI 跑完" });
    expect(w.store.get(yours.uid)?.status).toBe("needs_you");
  });

  it("brings back an item whose stopped execution was unlinked, and says when Moshi will not continue", () => {
    const w = world();
    w.settings.autoContinueAfterUsageLimit = false;
    w.limit("e1", new Date(2026, 10, 24, 14, 0).toISOString());
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "迁移", status: "working", links: [{ kind: "execution", ref: "e1" }] }, bot);
    moveItemsOnUsageLimits(w.store, w.executions);
    expect(w.store.get(uid)?.wait?.text).toBe("用量上限 · Claude 11-24 14:00 后可继续");
    w.fakes.delete("e1");
    moveItemsOnUsageLimits(w.store, w.executions);
    expect(w.store.get(uid)?.status).toBe("working");
  });
});
