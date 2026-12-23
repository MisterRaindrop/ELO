import { mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppSnapshot } from "../../shared/contracts";
import type { VoiceDiscussion, VoiceMessage, VoiceQueuedMessage } from "../../shared/voice";
import { VoiceService } from "./voice-service";
import { ProjectReader } from "./project-reader";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, rename: vi.fn(fs.rename) };
});
const queued: VoiceQueuedMessage = { id: "queued", text: "Synthetic request", createdAt: 1, status: "queued", settings: { backend: "codex", voice: "vivian", playback: "steady" } };
const reply: VoiceMessage = { id: "reply", text: "Synthetic answer", role: "assistant", origin: "text", timestamp: 2 };

describe("committed queue ownership", () => {
  let root: string; let service: VoiceService; let discussion: VoiceDiscussion;
  let services: VoiceService[]; let releases: Array<() => void>;
  const forbidden = vi.fn(async () => { throw new Error("Real execution forbidden"); });
  const open = () => {
    const result = new VoiceService({ dataDirectory: root, keychainService: "temporary-queue-test",
      snapshot: () => ({ hosts: [], tasks: [], stages: [], language: "zh-CN" }) as unknown as AppSnapshot,
      projects: new ProjectReader({ run: forbidden }), keychain: { getSecret: forbidden, setSecret: forbidden, deleteSecret: forbidden },
      environmentKey: () => "", fetch: forbidden,
      subscription: { account: forbidden, voices: forbidden, models: forbidden, login: forbidden, live: forbidden, chat: forbidden,
        text: forbidden, speak: forbidden, stop: forbidden, dispose: vi.fn() },
    });
    services.push(result); return result;
  };
  const disk = async (): Promise<VoiceDiscussion[]> => JSON.parse(await readFile(join(root, "voice-discussions.json"), "utf8"));
  async function holdRename() {
    let entered!: () => void; let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; }); releases.push(release);
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(rename).mockImplementationOnce(async (...args) => { entered(); await gate; await fs.rename(...args); });
    return { started, release };
  }
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "moshi-queue-ownership-")); services = []; releases = []; forbidden.mockClear();
    service = open(); discussion = await service.create();
    discussion = await service.save(discussion.id, [], "keep draft", [queued]);
  });
  afterEach(async () => {
    releases.forEach((release) => release()); services.forEach((value) => value.dispose());
    vi.mocked(rename).mockReset().mockImplementation((await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).rename);
    await rm(root, { recursive: true, force: true }); expect(forbidden).not.toHaveBeenCalled();
  });

  it("grants exactly one concurrent window and only after the running marker commits", async () => {
    const held = await holdRename(); let returned = false;
    const first = service.claimQueuedMessage(discussion.id, queued, "first").then((value) => { returned = true; return value; });
    await held.started;
    const second = service.claimQueuedMessage(discussion.id, queued, "second");
    expect(returned).toBe(false); expect((await disk())[0].queue?.[0].status).toBe("queued");
    held.release(); const claims = await Promise.all([first, second]);
    expect(claims.filter((value) => value.token)).toHaveLength(1);
    expect(claims[1].discussion.queue?.[0].status).toBe("running");
    expect((await disk())[0].queue?.[0].status).toBe("running");
    expect(JSON.stringify(await service.list())).not.toContain(claims[0].token!);
    await expect(service.finishQueuedMessage(claims[0].token!, "second", { kind: "completed", reply })).rejects.toThrow("凭证");
  });

  it("does not dispatch a queue ID that is already in saved history", async () => {
    await service.appendMessage(discussion.id, { id: queued.id, text: queued.text, role: "user", origin: "text", timestamp: queued.createdAt });
    await expect(service.claimQueuedMessage(discussion.id, queued, "first")).rejects.toThrow("不能重复派发");
  });

  it("coalesces concurrent completion retries and rejects changed outcomes", async () => {
    const claim = await service.claimQueuedMessage(discussion.id, queued, "first");
    const held = await holdRename();
    const first = service.finishQueuedMessage(claim.token!, "first", { kind: "completed", reply });
    await held.started;
    const second = service.finishQueuedMessage(claim.token!, "first", { kind: "completed", reply });
    await expect(service.finishQueuedMessage(claim.token!, "first", { kind: "failed", error: "cancel" })).rejects.toThrow("原结果");
    held.release(); const results = await Promise.all([first, second]);
    expect(results[0]).toEqual(results[1]); expect((await disk())[0].messages).toHaveLength(2);
  });

  it("does not grant a claim when its disk write fails", async () => {
    await mkdir(join(root, "voice-discussions.json.tmp"));
    await expect(service.claimQueuedMessage(discussion.id, queued, "first")).rejects.toThrow();
    expect((await service.list())[0].queue?.[0].status).toBe("queued");
    expect((await disk())[0].queue?.[0].status).toBe("queued");
    await rm(join(root, "voice-discussions.json.tmp"), { recursive: true });
    expect((await service.claimQueuedMessage(discussion.id, queued, "second")).token).toBeTruthy();
  });

  it("does not claim an edited head using stale text or settings", async () => {
    await service.save(discussion.id, [], "keep draft", [{ ...queued, text: "Edited request" }]);
    expect((await service.claimQueuedMessage(discussion.id, queued, "first")).token).toBeUndefined();
    expect((await disk())[0].queue?.[0]).toMatchObject({ text: "Edited request", status: "queued" });
  });

  it("protects an active item from ordinary saves but preserves draft, tail and phone history", async () => {
    const claimed = await service.claimQueuedMessage(discussion.id, queued, "first");
    const running = claimed.discussion.queue![0];
    for (const queue of [[], [{ ...running, status: "failed" }], [{ ...running, text: "Changed" }], [{ ...queued, id: "ahead" }, running]]) {
      await expect(service.save(discussion.id, [], "unwanted draft", queue, claimed.discussion)).rejects.toThrow("正在执行");
    }
    const next = { ...queued, id: "next", text: "Next" };
    await service.save(discussion.id, [], "new draft", [running, next], claimed.discussion);
    const phone: VoiceMessage = { id: "phone", text: "Phone history", timestamp: 3, role: "user", origin: "text" };
    await service.appendMessage(discussion.id, phone);
    const finished = await service.finishQueuedMessage(claimed.token!, "first", { kind: "completed", reply });
    expect(finished).toMatchObject({ draft: "new draft", queue: [next] });
    expect(finished.messages.map((item) => item.id)).toEqual(["phone", "queued", "reply"]);
    await expect(service.save(discussion.id, finished.messages, "new draft", [{ ...next, status: "running" }], finished)).rejects.toThrow("伪造");
  });

  it("retains a completed result across disk failure and retries persistence without dispatch", async () => {
    const claimed = await service.claimQueuedMessage(discussion.id, queued, "first");
    const before = await disk(); await mkdir(join(root, "voice-discussions.json.tmp"));
    await expect(service.finishQueuedMessage(claimed.token!, "first", { kind: "completed", reply })).rejects.toThrow();
    expect(await disk()).toEqual(before);
    expect((await service.claimQueuedMessage(discussion.id, queued, "second").catch(() => undefined))).toBeUndefined();
    await rm(join(root, "voice-discussions.json.tmp"), { recursive: true });
    await expect(service.finishQueuedMessage(claimed.token!, "first", { kind: "failed", error: "close" })).rejects.toThrow("原结果");
    const finished = await service.retryQueuedResult(discussion.id);
    expect(finished.messages.map((item) => item.id)).toEqual(["queued", "reply"]); expect(finished.queue).toEqual([]);
    expect(await service.finishQueuedMessage(claimed.token!, "first", { kind: "completed", reply })).toEqual(finished);
    expect((await disk())[0].messages).toHaveLength(2);
    await expect(service.finishQueuedMessage(claimed.token!, "first", { kind: "completed", reply: { ...reply, text: "Changed" } })).rejects.toThrow("结果已改变");
  });

  it("persists a failed request and only a deliberate retry can claim it again", async () => {
    const claimed = await service.claimQueuedMessage(discussion.id, queued, "first");
    const failed = await service.finishQueuedMessage(claimed.token!, "first", { kind: "failed", error: "Cancelled" });
    expect(failed.queue?.[0]).toMatchObject({ status: "failed", error: "Cancelled" });
    expect((await service.claimQueuedMessage(discussion.id, queued, "second")).token).toBeUndefined();
    await service.save(discussion.id, [], "keep draft", [queued], failed);
    expect((await service.claimQueuedMessage(discussion.id, queued, "second")).token).toBeTruthy();
  });

  it("recovers a process exit to uncertain failure instead of replaying it", async () => {
    await service.claimQueuedMessage(discussion.id, queued, "first");
    service.dispose(); const reopened = open(); const records = await reopened.list();
    expect(records[0].queue?.[0]).toMatchObject({ status: "failed", error: expect.stringContaining("可能已经执行") });
    expect(await disk()).toEqual(records);
    expect((await reopened.claimQueuedMessage(discussion.id, queued, "second")).token).toBeUndefined();
  });

  it("does not report recovery succeeded when recovery cannot commit", async () => {
    await service.claimQueuedMessage(discussion.id, queued, "first"); service.dispose();
    const before = await disk(); await mkdir(join(root, "voice-discussions.json.tmp"));
    await expect(open().list()).rejects.toThrow(); expect(await disk()).toEqual(before);
    await rm(join(root, "voice-discussions.json.tmp"), { recursive: true });
    expect((await open().list())[0].queue?.[0].status).toBe("failed");
  });

  it("releases a closing owner even when its claim commit is still pending", async () => {
    const held = await holdRename(); const claiming = service.claimQueuedMessage(discussion.id, queued, "closing");
    await held.started; const closing = service.releaseQueueOwner("closing"); held.release();
    const [claim] = await Promise.all([claiming, closing]);
    expect(claim.token).toBeUndefined(); expect((await disk())[0].queue?.[0].status).toBe("failed");
    await expect(service.claimQueuedMessage(discussion.id, queued, "closing")).rejects.toThrow("已关闭");
  });

  it("saves a known result when its window closes instead of discarding it", async () => {
    const claim = await service.claimQueuedMessage(discussion.id, queued, "closing");
    await mkdir(join(root, "voice-discussions.json.tmp"));
    await expect(service.finishQueuedMessage(claim.token!, "closing", { kind: "completed", reply })).rejects.toThrow();
    await rm(join(root, "voice-discussions.json.tmp"), { recursive: true });
    await service.releaseQueueOwner("closing");
    expect((await disk())[0]).toMatchObject({ queue: [], messages: [expect.objectContaining({ id: "queued" }), reply] });
  });

  it.each(["delete", "clear"] as const)("invalidates old claims after %s without resurrecting history", async (operation) => {
    const claim = await service.claimQueuedMessage(discussion.id, queued, "first");
    if (operation === "delete") await service.delete(discussion.id); else await service.clear();
    await expect(service.finishQueuedMessage(claim.token!, "first", { kind: "completed", reply })).rejects.toThrow("凭证");
    expect(await disk()).toEqual([]);
  });
});
