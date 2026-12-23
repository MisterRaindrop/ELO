import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppSnapshot } from "../../shared/contracts";
import type { VoiceDiscussion, VoiceMessage, VoiceQueuedMessage } from "../../shared/voice";
import { DiscussionQueueRunner, RunRegistry, type RunEntry } from "./discussion-runner";
import { ProjectReader } from "./project-reader";
import { VoiceService } from "./voice-service";

const kinds = ["chat", "queue", "mobile", "live"] as const;

function entry(runId: string, discussionId: string, kind: RunEntry["kind"]): RunEntry {
  return { runId, discussionId, kind, controller: new AbortController() };
}

function queued(id: string): VoiceQueuedMessage {
  return {
    id,
    text: `Question ${id}`,
    createdAt: 1,
    settings: { backend: "codex", voice: "vivian", playback: "steady" },
    status: "queued",
  };
}

function reply(id: string): VoiceMessage {
  return { id: `reply-${id}`, role: "assistant", text: `Answer ${id}`, origin: "text", timestamp: 2 };
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

describe("RunRegistry", () => {
  it.each(kinds)("admits only one run per discussion while %s is active", (kind) => {
    const registry = new RunRegistry();
    const run = entry("active", "discussion", kind);
    expect(registry.register(run)).toBe(true);
    for (const otherKind of kinds) {
      expect(registry.register(entry(otherKind, "discussion", otherKind))).toBe(false);
    }
    expect(registry.isBusy("discussion")).toBe(true);
    expect(registry.hasActiveLive("discussion")).toBe(kind === "live");
    expect(registry.register(entry("other", "other-discussion", "chat"))).toBe(true);
    expect(registry.activeCount()).toBe(2);

    registry.cancelFor("discussion");
    registry.cancelFor("missing");
    expect(run.controller.signal.aborted).toBe(true);
    expect(registry.register(entry("replacement", "discussion", "chat"))).toBe(false);
    registry.unregister("active");
    registry.unregister("active");
    expect(registry.isBusy("discussion")).toBe(false);
    expect(registry.hasActiveLive("discussion")).toBe(false);
    expect(registry.activeCount()).toBe(1);
    expect(registry.register(entry("replacement", "discussion", "chat"))).toBe(true);
  });

  it("rejects an aborted run and duplicate run IDs across discussions", () => {
    const registry = new RunRegistry();
    const aborted = entry("aborted", "one", "queue");
    aborted.controller.abort();
    expect(registry.register(aborted)).toBe(false);
    expect(registry.register(entry("same", "one", "chat"))).toBe(true);
    expect(registry.register(entry("same", "two", "live"))).toBe(false);
    expect(registry.isBusy("two")).toBe(false);
    expect(registry.activeCount()).toBe(1);
    registry.unregister("same");
    expect(registry.activeCount()).toBe(0);
  });
});

describe("DiscussionQueueRunner with VoiceService", () => {
  const forbidden = vi.fn(async () => { throw new Error("Unexpected external execution"); });
  const dispatch = vi.fn(async (_discussion: VoiceDiscussion, message: VoiceQueuedMessage, _signal: AbortSignal):
    Promise<VoiceMessage | undefined> => reply(message.id));
  let root: string;
  let obstruction: string;
  let service: VoiceService;
  let services: VoiceService[];
  let registry: RunRegistry;
  let runner: DiscussionQueueRunner;

  function openService(): VoiceService {
    const opened = new VoiceService({
      dataDirectory: root,
      keychainService: "discussion-runner-test",
      snapshot: () => ({ hosts: [], tasks: [], stages: [], language: "zh-CN" }) as unknown as AppSnapshot,
      projects: new ProjectReader({ run: forbidden }),
      keychain: { getSecret: forbidden, setSecret: forbidden, deleteSecret: forbidden },
      environmentKey: () => "",
      fetch: forbidden,
      subscription: {
        account: forbidden, voices: forbidden, models: forbidden, login: forbidden, live: forbidden,
        chat: forbidden, text: forbidden, speak: forbidden, stop: forbidden, dispose: vi.fn(),
      },
    });
    services.push(opened);
    return opened;
  }

  async function discussionWith(...queue: VoiceQueuedMessage[]): Promise<VoiceDiscussion> {
    const discussion = await service.create();
    return service.save(discussion.id, [], "preserved draft", queue);
  }

  async function fromDisk(id: string): Promise<VoiceDiscussion | undefined> {
    const records: VoiceDiscussion[] | { discussions: VoiceDiscussion[] } = JSON.parse(
      await readFile(join(root, "voice-discussions.json"), "utf8"),
    );
    return (Array.isArray(records) ? records : records.discussions).find((item) => item.id === id);
  }

  async function addPhoneMessage(id: string, key: string, text: string): Promise<void> {
    await service.addMobileQueue({ id, operationKey: key.repeat(64), backend: "codex", text });
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "moshi-discussion-runner-"));
    obstruction = join(root, "voice-discussions.json.tmp");
    services = [];
    forbidden.mockClear();
    dispatch.mockReset();
    dispatch.mockImplementation(async (_discussion, message) => reply(message.id));
    service = openService();
    registry = new RunRegistry();
    runner = new DiscussionQueueRunner({ store: service, registry, dispatch });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const opened of services) opened.dispose();
    await rm(root, { recursive: true, force: true });
    expect(forbidden).not.toHaveBeenCalled();
  });

  it("drains a phone queue in order with no desktop window, after durable claims", async () => {
    const { id } = await discussionWith();
    await addPhoneMessage(id, "a", "First phone message");
    await addPhoneMessage(id, "b", "Second phone message");
    const claim = vi.spyOn(service, "claimQueuedMessage");
    const items = (await fromDisk(id))!.queue!;
    dispatch.mockImplementation(async (discussion, message) => {
      expect(discussion.id).toBe(id);
      expect(discussion.queue?.[0]).toMatchObject({ id: message.id, status: "running" });
      expect((await fromDisk(id))?.queue?.[0]).toEqual({ ...message, status: "running" });
      return message.id === items[0].id ? reply(message.id) : undefined;
    });

    await runner.nudge(id);

    expect(claim.mock.calls).toEqual(items.map((message) => [id, message, "main-runner"]));
    expect(dispatch.mock.calls.map(([, message]) => message.text)).toEqual(["First phone message", "Second phone message"]);
    expect(await fromDisk(id)).toMatchObject({
      draft: "preserved draft",
      queue: [],
      messages: [
        { id: items[0].id, role: "user", text: items[0].text },
        reply(items[0].id),
        { id: items[1].id, role: "user", text: items[1].text },
      ],
    });
    expect(registry.activeCount()).toBe(0);
  });

  it("coalesces simultaneous nudges and a startup pump for the same discussion", async () => {
    const { id } = await discussionWith(queued("first"), queued("second"));
    const claim = vi.spyOn(service, "claimQueuedMessage");
    const entered = gate();
    const release = gate();
    dispatch.mockImplementationOnce(async (_discussion, message) => {
      entered.release();
      await release.promise;
      return reply(message.id);
    });

    const first = runner.nudge(id);
    const others = [runner.nudge(id), runner.nudge(id), runner.pumpAll()];
    try {
      await entered.promise;
      expect(others[0]).toBe(first);
      expect(claim).toHaveBeenCalledTimes(1);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(registry.isBusy(id)).toBe(true);
      expect(registry.register(entry("late-live", id, "live"))).toBe(false);
      await expect(service.reserveMobileTurn(id)).rejects.toThrow("等待完成");
    } finally {
      release.release();
      await Promise.all([first, ...others]);
    }
    expect(dispatch.mock.calls.map(([, item]) => item.id)).toEqual(["first", "second"]);
    expect(claim).toHaveBeenCalledTimes(2);
    expect(registry.activeCount()).toBe(0);
  });

  it("re-reads an empty snapshot when a nudge arrives during the list", async () => {
    const { id } = await discussionWith();
    const stale = await service.list();
    const entered = gate();
    const release = gate();
    vi.spyOn(service, "list").mockImplementationOnce(async () => {
      entered.release();
      await release.promise;
      return stale;
    });
    const first = runner.nudge(id);
    await entered.promise;
    try {
      await addPhoneMessage(id, "a", "Arrived during the scan");
      expect(runner.nudge(id)).toBe(first);
    } finally {
      release.release();
      await first;
    }
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(await fromDisk(id)).toMatchObject({ queue: [] });
  });

  it("pumps all discussions independently", async () => {
    const first = await discussionWith(queued("first"));
    const second = await discussionWith(queued("second"));
    const claim = vi.spyOn(service, "claimQueuedMessage");
    const list = vi.spyOn(service, "list");
    const waiting = gate();
    const release = gate();
    let started = 0;
    dispatch.mockImplementation(async (_discussion, message) => {
      if (++started === 2) waiting.release();
      await release.promise;
      return reply(message.id);
    });
    const all = runner.pumpAll();
    try {
      await waiting.promise;
      expect(registry.activeCount()).toBe(2);
      expect(list).toHaveBeenCalledTimes(1);
      expect(claim).toHaveBeenCalledTimes(2);
    } finally {
      release.release();
      await all;
    }
    expect(await fromDisk(first.id)).toMatchObject({ queue: [] });
    expect(await fromDisk(second.id)).toMatchObject({ queue: [] });
    expect(registry.activeCount()).toBe(0);
  });

  it("claims the new revision after a concurrent edit defeats a stale claim", async () => {
    const { id } = await discussionWith(queued("first"));
    const originalClaim = service.claimQueuedMessage.bind(service);
    const claim = vi.spyOn(service, "claimQueuedMessage").mockImplementationOnce(async (...args) => {
      await service.save(id, [], "new draft", [{ ...queued("first"), text: "Edited text" }]);
      return originalClaim(...args);
    });

    await runner.nudge(id);

    expect(claim).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id, draft: "new draft" }),
      expect.objectContaining({ text: "Edited text" }),
      expect.any(AbortSignal),
    );
    expect(await fromDisk(id)).toMatchObject({ messages: [{ text: "Edited text" }, reply("first")] });
  });

  it("retries a transient disk write failure with the identical token and outcome", async () => {
    const { id } = await discussionWith(queued("first"));
    dispatch.mockImplementationOnce(async (_discussion, message) => {
      await mkdir(obstruction);
      return reply(message.id);
    });
    const originalFinish = service.finishQueuedMessage.bind(service);
    const finish = vi.spyOn(service, "finishQueuedMessage").mockImplementationOnce(async (...args) => {
      try {
        return await originalFinish(...args);
      } finally {
        await rm(obstruction, { recursive: true });
      }
    });

    await runner.nudge(id);

    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(finish.mock.calls).toHaveLength(2);
    expect(finish.mock.calls[1]).toEqual(finish.mock.calls[0]);
    expect(await fromDisk(id)).toMatchObject({ queue: [], messages: [{ id: "first" }, reply("first")] });
  });

  it("retains a confirmed reply across repeated disk errors and resumes FIFO on a later pump", async () => {
    const { id } = await discussionWith(queued("first"), queued("second"));
    dispatch.mockImplementationOnce(async (_discussion, message) => {
      await mkdir(obstruction);
      return reply(message.id);
    });
    const claim = vi.spyOn(service, "claimQueuedMessage");
    const finish = vi.spyOn(service, "finishQueuedMessage");

    await expect(runner.nudge(id)).rejects.toThrow();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(finish.mock.calls).toHaveLength(2);
    expect(await fromDisk(id)).toMatchObject({ messages: [], queue: [{ status: "running" }, { status: "queued" }] });
    expect(registry.activeCount()).toBe(0);
    await rm(obstruction, { recursive: true });
    await runner.pumpAll();

    expect(claim.mock.calls.map(([, message]) => message.id)).toEqual(["first", "second"]);
    expect(dispatch.mock.calls.map(([, item]) => item.id)).toEqual(["first", "second"]);
    expect(finish.mock.calls[2]).toEqual(finish.mock.calls[0]);
    expect(await fromDisk(id)).toMatchObject({
      queue: [], messages: [{ id: "first" }, reply("first"), { id: "second" }, reply("second")],
    });
  });

  it("uses the finish receipt if the store committed but the response was lost", async () => {
    const { id } = await discussionWith(queued("first"));
    const originalFinish = service.finishQueuedMessage.bind(service);
    const finish = vi.spyOn(service, "finishQueuedMessage").mockImplementationOnce(async (...args) => {
      await originalFinish(...args);
      throw new Error("Response lost");
    });
    await runner.nudge(id);
    expect(finish.mock.calls).toHaveLength(2);
    expect(finish.mock.calls[1]).toEqual(finish.mock.calls[0]);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(await fromDisk(id)).toMatchObject({ queue: [], messages: [{ id: "first" }, reply("first")] });
  });

  it("never claims a running head or a failed head recovered after restart", async () => {
    const first = queued("first");
    const { id } = await discussionWith(first, queued("second"));
    await service.claimQueuedMessage(id, first, "previous-process");
    const claim = vi.spyOn(service, "claimQueuedMessage");
    await runner.pumpAll();
    expect(claim).not.toHaveBeenCalled();
    expect(await fromDisk(id)).toMatchObject({ queue: [{ status: "running" }, { status: "queued" }] });

    service.dispose();
    service = openService();
    runner = new DiscussionQueueRunner({ store: service, registry, dispatch });
    const reopenedClaim = vi.spyOn(service, "claimQueuedMessage");
    await runner.nudge(id);
    expect(reopenedClaim).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(await fromDisk(id)).toMatchObject({ queue: [{ status: "failed" }, { status: "queued" }] });

    const { items } = await service.mobileQueue({ id });
    await service.updateMobileQueue({ id, itemId: first.id, revision: items[0].revision, action: "retry", operationKey: "a".repeat(64) });
    await runner.nudge(id);
    expect(dispatch.mock.calls.map(([, item]) => item.id)).toEqual(["first", "second"]);
  });

  it("persists dispatch errors as a failed head and leaves later items queued", async () => {
    const { id } = await discussionWith(queued("first"), queued("second"));
    dispatch.mockRejectedValueOnce(new Error("Provider refused"));
    await runner.nudge(id);
    await runner.pumpAll();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(await fromDisk(id)).toMatchObject({
      messages: [],
      queue: [{ id: "first", status: "failed", error: "Provider refused" }, { id: "second", status: "queued" }],
    });
  });

  it.each(["live", "mobile", "chat"] as const)("defers phone claims during a %s run in that discussion", async (kind) => {
    const { id } = await discussionWith();
    await addPhoneMessage(id, "a", "Wait for admission");
    const other = await discussionWith(queued("other"));
    const active = entry("active", id, kind);
    registry.register(active);
    const claim = vi.spyOn(service, "claimQueuedMessage");

    await runner.pumpAll();
    expect(claim.mock.calls.map(([discussionId]) => discussionId)).toEqual([other.id]);
    expect(await fromDisk(id)).toMatchObject({ queue: [{ origin: "phone", status: "queued" }] });
    await runner.cancel(id);
    expect(active.controller.signal.aborted).toBe(false);

    registry.unregister(active.runId);
    await runner.nudge(id);
    expect(claim.mock.calls.map(([discussionId]) => discussionId)).toEqual([other.id, id]);
    expect(await fromDisk(id)).toMatchObject({ queue: [] });
  });

  it("yields without spinning when VoiceService denies an unchanged head", async () => {
    const { id } = await discussionWith();
    const release = await service.reserveMobileTurn(id);
    await addPhoneMessage(id, "a", "Blocked by an existing mobile reservation");
    const claim = vi.spyOn(service, "claimQueuedMessage");
    await runner.nudge(id);
    expect(claim).toHaveBeenCalledTimes(1);
    expect(dispatch).not.toHaveBeenCalled();
    release();
    await runner.nudge(id);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("cancels while claiming and settles the claim without dispatching", async () => {
    const { id } = await discussionWith(queued("first"), queued("second"));
    const entered = gate();
    const release = gate();
    const originalClaim = service.claimQueuedMessage.bind(service);
    vi.spyOn(service, "claimQueuedMessage").mockImplementationOnce(async (...args) => {
      entered.release();
      await release.promise;
      return originalClaim(...args);
    });
    const run = runner.nudge(id);
    await entered.promise;
    const cancelled = runner.cancel(id);
    release.release();
    await Promise.all([cancelled, run]);

    expect(dispatch).not.toHaveBeenCalled();
    expect(await fromDisk(id)).toMatchObject({ queue: [{ status: "failed" }, { status: "queued" }] });
    expect(registry.activeCount()).toBe(0);
    const other = await discussionWith(queued("other"));
    await runner.nudge(other.id);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("keeps admission through cancellation until the dispatch and finish have settled", async () => {
    const { id } = await discussionWith(queued("first"), queued("second"));
    const entered = gate();
    const release = gate();
    dispatch.mockImplementationOnce(async (_discussion, _message, signal) => {
      entered.release();
      await release.promise;
      signal.throwIfAborted();
      return undefined;
    });
    const run = runner.nudge(id);
    await entered.promise;
    const cancelled = runner.cancel(id);
    try {
      expect(dispatch.mock.calls[0][2].aborted).toBe(true);
      expect(registry.isBusy(id)).toBe(true);
      expect(registry.register(entry("chat", id, "chat"))).toBe(false);
    } finally {
      release.release();
      await Promise.all([cancelled, run]);
    }
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(await fromDisk(id)).toMatchObject({ queue: [{ status: "failed", error: expect.stringContaining("已停止") }, { status: "queued" }] });
    expect(registry.activeCount()).toBe(0);
  });

  it("aborts on dispose, persists any confirmed result and releases the owner once", async () => {
    const { id } = await discussionWith(queued("first"), queued("second"));
    const entered = gate();
    const release = gate();
    const releaseOwner = vi.spyOn(service, "releaseQueueOwner");
    dispatch.mockImplementationOnce(async (_discussion, message) => {
      entered.release();
      await release.promise;
      return reply(message.id);
    });
    const run = runner.nudge(id);
    await entered.promise;
    const closed = runner.dispose();
    try {
      expect(runner.dispose()).toBe(closed);
      expect(dispatch.mock.calls[0][2].aborted).toBe(true);
      expect(releaseOwner).not.toHaveBeenCalled();
    } finally {
      release.release();
      await Promise.all([closed, run]);
    }
    await runner.nudge(id);
    await runner.pumpAll();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(releaseOwner).toHaveBeenCalledExactlyOnceWith("main-runner");
    expect(await fromDisk(id)).toMatchObject({
      queue: [{ id: "second", status: "queued" }], messages: [{ id: "first" }, reply("first")],
    });
    expect(registry.activeCount()).toBe(0);
    await expect(service.claimQueuedMessage(id, queued("second"), "main-runner")).rejects.toThrow("已关闭");
  });

  it("lets owner release save an outcome retained by VoiceService after a disk failure", async () => {
    const { id } = await discussionWith(queued("first"));
    dispatch.mockImplementationOnce(async (_discussion, message) => {
      await mkdir(obstruction);
      return reply(message.id);
    });
    await expect(runner.nudge(id)).rejects.toThrow();
    await rm(obstruction, { recursive: true });
    await runner.dispose();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(await fromDisk(id)).toMatchObject({ messages: [{ id: "first" }, reply("first")], queue: [] });
  });

  it.each(["delete", "clear"] as const)("drops an uncommitted result after %s without recreating the discussion", async (operation) => {
    const { id } = await discussionWith(queued("first"));
    dispatch.mockImplementationOnce(async (_discussion, message) => {
      await mkdir(obstruction);
      return reply(message.id);
    });
    await expect(runner.nudge(id)).rejects.toThrow();
    await rm(obstruction, { recursive: true });
    if (operation === "delete") await service.delete(id);
    else await service.clear();
    const finish = vi.spyOn(service, "finishQueuedMessage");
    await runner.pumpAll();
    await runner.nudge(id);
    await runner.dispose();
    expect(finish).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(await fromDisk(id)).toBeUndefined();
  });
});
