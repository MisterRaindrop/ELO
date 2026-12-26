import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { call, createFakeHost, createFakeRaw, fakeSummary, result, type FakeHost, type FakeRaw } from "./knowledge/testing";
import { capPanelResponse, clipBytes, createKnowledgeWorker, type Dashboard, type JobState } from "./worker";
import { pluginEvent, pluginRequest, type PluginEnvelope, WORKER_METHODS } from "../../../src/shared/plugins/plugin-protocol";
import { runPluginWorker } from "../../../src/shared/plugins/worker-runtime";

let host: FakeHost;
let raw: FakeRaw;

beforeEach(async () => {
  host = await createFakeHost();
  raw = createFakeRaw();
});

afterEach(async () => {
  await host.cleanup();
});

async function finishedJob(worker: ReturnType<typeof createKnowledgeWorker>, jobId: string): Promise<JobState> {
  return vi.waitFor(async () => {
    const { jobs } = await worker.handlePanelRequest("jobs.list", {}) as { jobs: JobState[] };
    const job = jobs.find((item) => item.jobId === jobId);
    expect(job).toMatchObject({ running: false });
    return job!;
  });
}

describe("knowledge worker", () => {
  it("loads previews without opening summary details or documents for session lists and the feed", async () => {
    raw.listSessionPreviews = vi.fn(async () => [fakeSummary({ id: "session", title: "Preview" })]);
    const details = vi.spyOn(raw, "listSessions");
    const worker = createKnowledgeWorker(host, raw);
    try {
      expect(await worker.handlePanelRequest("sessions.list", {})).toMatchObject({
        sessions: [{ id: "session", title: "Preview", documents: [] }],
      });
      expect(raw.listSessionPreviews).toHaveBeenCalledWith(expect.objectContaining({ limit: 200 }));
      expect(await worker.handlePanelRequest("feed", {})).toMatchObject({ items: [{ id: "session", title: "Preview" }] });
      expect(raw.listSessionPreviews).toHaveBeenCalledTimes(2);
      expect(details).not.toHaveBeenCalled();
    } finally {
      await worker.dispose();
    }
  });

  it("reports exact raw counts and independent health when Git initialization fails", async () => {
    writeFileSync(join(host.dataDirPath, "knowledge"), "blocks git init");
    host.settingsValue.collectHosts = ["host-a", "host-missing"];
    host.hosts.list = async () => [{ hostId: "host-a", name: "Desk", kind: "local", connected: true }];
    host.model.status = async () => ({ ready: false, mode: "none", provider: "", model: "", reasonCode: "missing_key" });
    host.mcp = { status: async () => ({ running: true, configured: true, mayWrite: false, scope: "read-only" }) };
    raw.status = async () => ({
      sessionCount: 8_000, documentCount: 3_000, standaloneDocumentCount: 2_000, needingSummaryCount: 19,
      needingSummaryRecent7dCount: 12, unrecoverableSummaryCount: 3, needingDraftCount: 0,
      lastCollect: { startedAt: 12, finishedAt: 34, status: "partial", changedSessions: 3, bytesRead: 6, errorCount: 1, errors: ["内部诊断"] },
    });
    const worker = createKnowledgeWorker(host, raw);
    const data = await worker.handlePanelRequest("dashboard", {}) as Dashboard;
    expect(data).toMatchObject({
      assets: { sessions: 8_000, documents: 3_000, pending: 0 },
      knowledgeError: "repository_unavailable",
      collection: { value: {
        selected: [{ hostId: "host-a", name: "Desk" }, { hostId: "host-missing" }],
        online: [{ hostId: "host-a" }], invalid: [{ hostId: "host-missing" }],
        lastCollect: { finishedAt: 34, status: "partial", errorCount: 1 },
      } },
      model: { value: { reasonCode: "missing_key" }, backlog: 19, recentBacklog: 12 },
      mcp: { value: { running: true, mayWrite: false } },
      jobs: [],
    });
    expect(data.assets.experience).toBeUndefined();
    expect(JSON.stringify(data)).not.toContain("内部诊断");
    await worker.dispose();
  });

  it("returns immediately, tracks running jobs, and publishes progress and results", async () => {
    const post = vi.fn();
    host.panels = { post };
    const track = vi.fn();
    let finish!: (value: Awaited<ReturnType<NonNullable<FakeRaw["backfillSummaries"]>>>) => void;
    raw.backfillSummaries = vi.fn<NonNullable<FakeRaw["backfillSummaries"]>>(() => new Promise((resolve) => { finish = resolve; }));
    const worker = createKnowledgeWorker(host, raw, track);
    const job = await worker.handlePanelRequest("summaries.backfill", { sinceMs: 12, max: 5, resetFailures: true }) as JobState;
    expect(job).toEqual({ jobId: expect.any(String), kind: "summaries.backfill", running: true });
    expect(track).toHaveBeenCalled();
    expect(raw.backfillSummaries).toHaveBeenCalledWith({ sinceMs: 12, max: 5, resetFailures: true });
    expect(await worker.handlePanelRequest("dashboard", { section: "stats" })).toMatchObject({ jobs: [job] });
    finish({ attempted: 2, succeeded: 1, failed: 0, skipped: 1, stoppedReason: "budget_exhausted", errors: [] });
    expect(await finishedJob(worker, job.jobId)).toMatchObject({ result: { succeeded: 1, stoppedReason: "budget_exhausted" } });
    expect(post).toHaveBeenCalledWith("job.state", expect.objectContaining({ jobId: job.jobId, progress: { stage: "drafting", completed: 1, total: 2 } }));
    expect(post).toHaveBeenCalledWith("job.state", expect.objectContaining({ jobId: job.jobId, running: false }));
    await worker.dispose();
  });

  it("drains persisted drafts on startup and combines notices after a backfill", async () => {
    const queue = new Map<string, ReturnType<typeof fakeSummary>>();
    const addDraft = (id: string, command: string) => {
      const summary = fakeSummary({ id, title: command });
      raw.sessions.push(summary);
      raw.records.set(summary.id, [call(command), result("failure", 1), call(`${command} -j4`), result("ok")]);
      queue.set(id, summary);
      host.modelAnswers.push(JSON.stringify({ title: `Fix ${command}`, problem: command, steps: [`${command} -j4`], tags: [] }));
      return summary;
    };
    addDraft("host-a/claude/preexisting", "make");
    raw.listSessionsNeedingDraft = vi.fn(async (limit) => [...queue.values()].slice(0, limit));
    raw.markDraftHandled = vi.fn(async (id) => { queue.delete(id); });
    const worker = createKnowledgeWorker(host, raw);
    await vi.waitFor(() => expect(host.notificationsShown).toHaveLength(1));
    expect(queue.size).toBe(0);
    raw.backfillSummaries = async () => {
      raw.emitEnded(addDraft("host-a/claude/a", "ninja"));
      await Promise.resolve();
      raw.emitEnded(addDraft("host-a/claude/b", "cargo build"));
      return { attempted: 2, succeeded: 2, failed: 0, skipped: 0, errors: [] };
    };
    const job = await worker.handlePanelRequest("summaries.backfill", {}) as JobState;
    await finishedJob(worker, job.jobId);
    expect(queue.size).toBe(0);
    expect(host.notificationsShown).toHaveLength(2);
    expect(host.notificationsShown.at(-1)?.body).toContain("2 lessons to review");
    await worker.dispose();
  });

  it("pages UTF-8 documents within the response cap, lists standalone saves and deletes them", async () => {
    expect(clipBytes("汉🙂a", 6)).toBe("汉");
    expect(clipBytes("汉🙂a", 7)).toBe("汉🙂");
    const content = ("汉🙂" + "\u0001".repeat(20) + '"\\\n').repeat(180_000);
    raw.documents.set("standalone", { name: "handoff.md", content });
    raw.listDocuments = vi.fn<NonNullable<FakeRaw["listDocuments"]>>(async () => ({ total: 1, documents: [
      { id: "standalone", name: "handoff.md", path: "handoff.md", size: Buffer.byteLength(content),
        sessionId: null, sessionTitle: null, hostId: null, origin: "saved", createdAt: 1, updatedAt: 2 },
    ] }));
    raw.deleteDocument = vi.fn(async (id) => raw.documents.delete(id));
    const worker = createKnowledgeWorker(host, raw);
    expect(await worker.handlePanelRequest("documents.list", { limit: 10, offset: 2 })).toMatchObject({
      total: 1, documents: [{ id: "standalone", sessionId: null, origin: "saved", at: 2 }],
    });
    expect(raw.listDocuments).toHaveBeenCalledWith({ limit: 10, offset: 2 });
    let offset: number | null = 0;
    const pages: string[] = [];
    while (offset !== null) {
      const page = await worker.handlePanelRequest("document.get", { id: "standalone", offsetBytes: offset }) as {
        document: { content: string }; nextOffsetBytes: number | null;
      };
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(1024 * 1024);
      if (page.nextOffsetBytes !== null) expect(page.nextOffsetBytes).toBe(offset + Buffer.byteLength(page.document.content));
      pages.push(page.document.content);
      offset = page.nextOffsetBytes;
    }
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.join("")).toBe(content);
    await expect(worker.handlePanelRequest("document.get", { id: "standalone", offsetBytes: 1 })).rejects.toThrow("Invalid document read offset");
    expect(await worker.handlePanelRequest("document.delete", { id: "standalone" })).toEqual({ ok: true });
    await expect(worker.handlePanelRequest("document.get", { id: "standalone" })).rejects.toThrow("Document not found");
    await worker.dispose();
  });

  it("approves large unchanged drafts by revision and leaves conflicted drafts in the batch queue", async () => {
    const worker = createKnowledgeWorker(host, raw);
    for (const [title, body] of [["Large", "汉".repeat(30_000)], ["Changed", "b"], ["Reject", "c"]]) {
      expect(await worker.callMcpTool("kb_propose_entry", { title, body }, { label: "test" })).not.toHaveProperty("isError");
    }
    type Row = { id: string; title: string; revision: number };
    const list = async () => (await worker.handlePanelRequest("pending.list", {}) as { items: Row[] }).items;
    const rows = await list();
    const [large, changed, rejected] = ["Large", "Changed", "Reject"].map((title) => rows.find((row) => row.title === title)!);
    await worker.handlePanelRequest("pending.update", { id: changed.id, expectedRevision: changed.revision, edits: { keywords: ["build error"] } });
    const job = await worker.handlePanelRequest("pending.approveBatch", { items: [large, changed].map(({ id, revision }) => ({ id, expectedRevision: revision })) }) as JobState;
    expect(await finishedJob(worker, job.jobId)).toMatchObject({ result: {
      succeeded: [large.id], failed: [{ id: changed.id, errorCode: "conflict" }],
    } });
    expect((await list()).map((item) => item.id)).toEqual(expect.arrayContaining([changed.id, rejected.id]));
    const reject = await worker.handlePanelRequest("pending.rejectBatch", { ids: [rejected.id] }) as JobState;
    expect(await finishedJob(worker, reject.jobId)).toMatchObject({ result: { succeeded: [rejected.id], failed: [] } });
    const [remaining] = await list();
    expect(await worker.handlePanelRequest("pending.approve", { id: remaining.id, expectedRevision: remaining.revision }))
      .toMatchObject({ committed: true });
    expect(await list()).toEqual([]);
    await worker.dispose();
  });

  it("includes eligible draft search hits only when the plugin setting enables them", async () => {
    const summary = fakeSummary({ id: "host-a/claude/find", title: "Compile" });
    raw.sessions.push(summary);
    host.modelAnswers.push(JSON.stringify({ title: "Build failure workaround", problem: "Compiler fails", steps: ["make"], tags: [] }));
    const worker = createKnowledgeWorker(host, raw);
    await worker.handlePanelRequest("experience.fromSession", { sessionId: summary.id });
    await worker.callMcpTool("kb_propose_entry", { title: "Build failure from MCP", body: "External suggestion" }, { label: "test" });
    const search = () => worker.handlePanelRequest("search", { query: "Build failure", scope: "knowledge" });
    expect(await search()).toEqual({ knowledge: [], raw: [] });
    host.settingsValue.searchIncludePending = true;
    expect(await search()).toMatchObject({ knowledge: [{ title: "Build failure workaround", isPending: true, pendingId: expect.any(String) }] });
    expect((await search() as { knowledge: unknown[] }).knowledge).toHaveLength(1);
    await worker.dispose();
  });

  it("vetoes idle exit after collection returns while background drafting is still running", async () => {
    const summary = fakeSummary({ id: "h/claude/s1", title: "编译" });
    raw.sessions.push(summary);
    raw.records.set(summary.id, [call("make"), result("error", 2), call("make -j4"), result("ok")]);
    let answer!: (text: string) => void;
    const model = new Promise<string>((resolve) => { answer = resolve; });
    host.model.complete = vi.fn(() => model);
    const collect = raw.collect;
    raw.collect = async (options) => {
      raw.emitEnded(summary);
      return collect(options);
    };
    const close = vi.fn();
    const sent: PluginEnvelope[] = [];
    const exit = vi.fn();
    const runtime = runPluginWorker(
      (_bridge, track) => createKnowledgeWorker(host, Object.assign(raw, { close }), track),
      { send: (message) => sent.push(message), receive: () => undefined, exit },
    );
    await runtime.handleMessage(pluginEvent("init", { pluginId: "moshi.knowledge", dataDir: host.dataDirPath }));
    await runtime.handleMessage(pluginRequest(1, WORKER_METHODS.invokeCommand, { commandId: "collect.now" }));
    expect(sent.at(-1)).toMatchObject({ id: 1, result: { changedSessions: 0 } });
    await vi.waitFor(() => expect(host.model.complete).toHaveBeenCalledOnce());
    await runtime.handleMessage(pluginRequest(2, WORKER_METHODS.canIdleExit, {}));
    expect(sent.at(-1)).toMatchObject({ id: 2, result: { ok: false, retryAfterMs: 5000 } });
    const shutdown = runtime.handleMessage(pluginEvent("shutdown"));
    expect(close).not.toHaveBeenCalled();
    answer(JSON.stringify({ title: "编译要用 -j4", problem: "p", steps: ["make -j4"], tags: [] }));
    await shutdown;
    expect(host.notificationsShown[0]?.title).toContain("New lessons to review");
    expect(close).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("waits for the in-progress raw collection before closing", async () => {
    let finish!: () => void;
    const running = new Promise<void>((resolve) => { finish = resolve; });
    const close = vi.fn();
    const worker = createKnowledgeWorker(host, Object.assign(raw, { running, close }));
    const shutdown = worker.dispose();
    await Promise.resolve();
    expect(close).not.toHaveBeenCalled();
    finish();
    await shutdown;
    expect(close).toHaveBeenCalledOnce();
  });

  it("keeps raw-only MCP reads independent of the Git repository", async () => {
    const worker = createKnowledgeWorker(host, raw);
    const caller = { label: "test" };
    const id = "h/claude/s1";
    raw.sessions.push(fakeSummary({ id }));
    raw.documents.set("doc", { name: "doc.md", content: "test" });
    for (const [tool, args] of [
      ["kb_search", { query: "test", kind: "raw" }],
      ["kb_list_sessions", {}],
      ["kb_read_session", { id }],
      ["kb_get_document", { id: "doc" }],
    ] as const) {
      expect(await worker.callMcpTool(tool, args, caller)).not.toHaveProperty("isError");
    }
    const git = join(host.dataDirPath, "knowledge", ".git");
    expect(existsSync(git)).toBe(false);
    await worker.callMcpTool("kb_search", { query: "test" }, caller);
    expect(existsSync(git)).toBe(true);
  });

  it("forwards a remote caller and its signal to the host-bound document write", async () => {
    const worker = createKnowledgeWorker(host, raw);
    const controller = new AbortController();
    const save = vi.spyOn(raw, "saveDocument").mockResolvedValue({ id: "remote-handoff" });
    const identity = { label: "CLI", scope: "kb-remote", hostId: "host-a", macLabel: "Desk" } as const;
    const args = { name: "handoff.md", content: "test", hostId: "host-b" };
    const answer = await worker.callMcpTool("kb_save_document", args, identity, controller.signal);
    expect(answer.text).toContain("remote-handoff");
    expect(save).toHaveBeenCalledExactlyOnceWith({
      name: "handoff.md", content: "test", sessionId: undefined, sourceHostId: "host-a", allowedHostId: "host-a",
    }, controller.signal);
    expect(await worker.callMcpTool("kb_save_document", args, { ...identity, hostId: undefined }, controller.signal)).toEqual({
      isError: true, text: "Remote request denied because it has no trusted host identity",
    });
    controller.abort();
    expect(await worker.callMcpTool("kb_save_document", args, identity, controller.signal)).toEqual({ isError: true, text: "MCP call cancelled" });
    expect(save).toHaveBeenCalledOnce();
  });

  it("does not queue a proposal cancelled while the worker redacts it", async () => {
    const worker = createKnowledgeWorker(host, raw);
    const controller = new AbortController();
    const redact = raw.redact.bind(raw);
    const redactOnce = vi.spyOn(raw, "redact").mockImplementationOnce(async (value) => {
      controller.abort();
      return redact(value);
    });
    const identity = { label: "CLI", scope: "kb-remote", hostId: "host-a" } as const;
    const args = { title: "Draft", body: "Explicit text" };
    expect((await worker.callMcpTool("kb_propose_entry", args, identity, controller.signal)).isError).toBe(true);
    expect(redactOnce).toHaveBeenCalled();
    expect(await worker.handlePanelRequest("pending.list", {})).toMatchObject({ items: [] });
    expect((await worker.callMcpTool("kb_propose_entry", args, identity)).isError).toBeUndefined();
    expect(await worker.handlePanelRequest("pending.list", {})).toMatchObject({
      items: [{ title: "Draft", proposedBy: "remote:host-a" }],
    });
  });

  it("restores push status across workers and clears the error when the remote is removed", async () => {
    const bare = mkdtempSync(join(tmpdir(), "moshi-kb-bare-"));
    try {
      execFileSync("git", ["init", "--bare", "--quiet", bare]);
      host.settingsValue.knowledgeRemote = bare;
      const caller = { label: "test" };
      const worker = createKnowledgeWorker(host, raw);
      await worker.callMcpTool("kb_propose_entry", { title: "t", body: "b" }, caller);
      const first = await worker.handlePanelRequest("pending.list", {}) as { items: Array<{ id: string }> };
      expect(await worker.handlePanelRequest("pending.approve", { id: first.items[0].id })).toMatchObject({ pushed: true });
      const lastPushAt = (await worker.handlePanelRequest("overview", {}) as { lastPushAt: number }).lastPushAt;
      expect(lastPushAt).toBeGreaterThan(0);

      const again = createKnowledgeWorker(host, raw);
      expect(await again.handlePanelRequest("overview", {})).toMatchObject({ lastPushAt, lastPushError: null });
      host.settingsValue.knowledgeRemote = "invalid";
      await again.callMcpTool("kb_propose_entry", { title: "second", body: "another body" }, caller);
      const second = await again.handlePanelRequest("pending.list", {}) as { items: Array<{ id: string }> };
      const failure = await again.handlePanelRequest("pending.approve", { id: second.items[0].id }) as { pushError: string };
      expect(failure.pushError).toContain("Unrecognized repository URL");
      expect(await createKnowledgeWorker(host, raw).handlePanelRequest("overview", {}))
        .toMatchObject({ lastPushAt, lastPushError: failure.pushError });

      host.settingsValue.knowledgeRemote = "";
      expect(await again.handlePanelRequest("overview", {}))
        .toMatchObject({ remoteSet: false, lastPushAt, lastPushError: null });
      expect(await host.storage.get("knowledge.pushStatus")).toEqual({ lastPushAt, lastPushError: undefined });
      await again.dispose();
      expect(await createKnowledgeWorker(host, createFakeRaw()).handlePanelRequest("overview", {}))
        .toMatchObject({ remoteSet: false, lastPushAt, lastPushError: null });
      host.settingsValue.knowledgeRemote = bare;
      const retryWorker = createKnowledgeWorker(host, createFakeRaw());
      const retry = await retryWorker.handlePanelRequest("repo.retryPush", {}) as JobState;
      expect(await finishedJob(retryWorker, retry.jobId)).toMatchObject({ result: { pushed: true, pushError: null } });
      await retryWorker.dispose();
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });

  it("drafts experience when a session ends and shows it in the review tab", async () => {
    const worker = createKnowledgeWorker(host, raw);
    const summary = fakeSummary({ id: "h/claude/s1", title: "编译" });
    raw.sessions.push(summary);
    raw.records.set(summary.id, [call("make"), result("error", 2), call("make -j4"), result("ok")]);
    host.modelAnswers.push(JSON.stringify({ title: "编译要用 -j4", problem: "p", steps: ["make -j4"], tags: [] }));
    raw.emitEnded(summary);
    await vi.waitFor(async () => {
      const overview = (await worker.handlePanelRequest("overview", {})) as { pendingCount: number };
      expect(overview.pendingCount).toBe(1);
    }, { timeout: 10_000 });
    expect(host.notificationsShown[0].title).toContain("New lessons to review");
    expect(host.badgeValues.at(-1)).toBe(1);

    const list = (await worker.handlePanelRequest("pending.list", {})) as { items: { id: string }[] };
    const detail = (await worker.handlePanelRequest("pending.get", { id: list.items[0].id })) as { sources: { id: string; records: unknown[] }[] };
    expect(detail.sources[0].id).toBe("h/claude/s1");
    expect(detail.sources[0].records.length).toBe(4);

    await worker.handlePanelRequest("pending.update", { id: list.items[0].id, edits: { title: "改过的标题" } });
    const approved = (await worker.handlePanelRequest("pending.approve", { id: list.items[0].id })) as { path: string; committed: boolean };
    expect(approved.committed).toBe(true);
    const files = execFileSync("git", ["ls-files"], { cwd: join(host.dataDirPath, "knowledge"), encoding: "utf8" });
    expect(files).toContain(approved.path);
    const entries = (await worker.handlePanelRequest("knowledge.list", {})) as { entries: { title: string; body?: string }[] };
    expect(entries.entries[0]).toMatchObject({ title: "改过的标题" });
    expect(entries.entries[0].body).toBeUndefined();
    const feed = (await worker.handlePanelRequest("feed", {})) as { items: { type: string }[] };
    expect(feed.items.map((item) => item.type).sort()).toEqual(["experience", "session"]);
  });

  it("rejects from the panel", async () => {
    const worker = createKnowledgeWorker(host, raw);
    await worker.callMcpTool("kb_propose_entry", { title: "t", body: "b" }, { label: "x" });
    const list = (await worker.handlePanelRequest("pending.list", {})) as { items: { id: string }[] };
    await worker.handlePanelRequest("pending.reject", { id: list.items[0].id });
    expect(((await worker.handlePanelRequest("overview", {})) as { pendingCount: number }).pendingCount).toBe(0);
    const again = await worker.callMcpTool("kb_propose_entry", { title: "t", body: "b" }, { label: "x" });
    expect(again.text).toContain("previously rejected");
  });

  it("runs the manifest commands", async () => {
    const worker = createKnowledgeWorker(host, raw);
    await worker.invokeCommand("collect.now", { hostIds: ["host-a"] });
    expect(raw.collectCalls).toEqual([{ hostIds: ["host-a"] }]);
    expect(await worker.invokeCommand("review.open")).toEqual({ panel: "wiki", tab: "pending" });
    expect(((await worker.handlePanelRequest("overview", {})) as { openTab: string }).openTab).toBe("pending");
    expect(((await worker.handlePanelRequest("overview", {})) as { openTab: string | null }).openTab).toBeNull();
    const from = new Date(2026, 10, 18).getTime();
    raw.sessions.push(fakeSummary({ id: "h/claude/a", startedAt: from + 10, endedAt: from + 20 }));
    host.modelAnswers.push("## 概览\n\n好。");
    const report = (await worker.invokeCommand("report.generate", { from, to: from + 86_400_000 })) as { path: string };
    expect(report.path).toBe("reports/daily/2026/2026-11-18.md");
    expect(await worker.invokeCommand("skills.discover")).toEqual({ candidates: 0, added: 0 });
    await expect(worker.invokeCommand("nope")).rejects.toThrow("Unknown Knowledge Base command");
    await expect(worker.handlePanelRequest("constructor", {})).rejects.toThrow("Unknown Knowledge Base panel request");
  });

  it("keeps list answers small even with a full review queue", async () => {
    const worker = createKnowledgeWorker(host, raw);
    for (let index = 0; index < 60; index += 1) {
      await worker.callMcpTool("kb_propose_entry", { title: `草稿${index}`, body: `${index} ${"很长的正文".repeat(20_000)}` }, { label: "x" });
    }
    const list = await worker.handlePanelRequest("pending.list", {});
    expect(Buffer.byteLength(JSON.stringify(list))).toBeLessThan(60 * 1024);
  });

  it("validates panel inputs and caps answers at 1 MiB", async () => {
    const worker = createKnowledgeWorker(host, raw);
    await expect(worker.handlePanelRequest("knowledge.get", { id: 5 })).rejects.toThrow("parameter: id");
    await expect(worker.handlePanelRequest("knowledge.get", { id: "../x" })).rejects.toThrow();
    expect(() => capPanelResponse({ text: "x".repeat(2 * 1024 * 1024) })).toThrow("Result is too large");
    expect(capPanelResponse({ ok: true })).toEqual({ ok: true });
  });
});
