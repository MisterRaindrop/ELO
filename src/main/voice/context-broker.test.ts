import { afterEach, describe, expect, it, vi } from "vitest";
import { ContextBroker, contextToolSpecs, type ContextCandidate, type ContextPage, type ContextPrincipal } from "./context-broker";

const principal = { sessionId: "voice-1", discussionId: "discussion-1", projectId: "project-1", providerId: "codex" } satisfies ContextPrincipal;

function candidate(id: string, text: string, owner: Pick<ContextCandidate, "discussionId" | "projectId"> = principal) {
  return { id, discussionId: owner.discussionId, projectId: owner.projectId, read: vi.fn(() => ({ text })) };
}

afterEach(() => vi.useRealTimers());

describe("ContextBroker", () => {
  it("only exposes the four bounded read tools and defaults to the authenticated discussion", async () => {
    expect(Object.keys(contextToolSpecs)).toEqual(["current_workspace_context", "tasks_overview", "search_moshi_context", "read_moshi_ref"]);
    expect(Object.values(contextToolSpecs).every(({ readOnly, maxItems, timeoutMs }) => readOnly && maxItems > 0 && timeoutMs <= 2_000)).toBe(true);
    const audit = vi.fn();
    const hasConsent = vi.fn(() => false);
    const broker = new ContextBroker({ audit, hasConsent });
    const current = candidate("current", "当前讨论");
    const other = candidate("other", "其他讨论", { discussionId: "discussion-2", projectId: principal.projectId });
    const conflicting = candidate("conflicting", "其他项目", { ...principal, projectId: "project-2" });
    const query = vi.fn(() => [other, conflicting, current]);
    broker.register({ source: "discussion", scopes: ["discussion", "project"], queries: { current_workspace_context: query } });

    const forgedScope = { kind: "discussion", discussionId: "discussion-2" } as const;
    const result = await broker.query(principal, { tool: "current_workspace_context", scope: forgedScope });

    expect(query).toHaveBeenCalledWith({ tool: "current_workspace_context" }, expect.objectContaining({ scope: { kind: "discussion", discussionId: principal.discussionId } }));
    expect(result).toMatchObject({ source: ["discussion"], items: [{ ref: { source: "discussion", id: "current" }, text: "当前讨论" }],
      truncated: false, unavailableReason: null });
    expect(Number.isFinite(Date.parse(result.capturedAt))).toBe(true);
    expect(other.read).not.toHaveBeenCalled();
    expect(conflicting.read).not.toHaveBeenCalled();
    expect(hasConsent).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: principal.sessionId, providerId: "codex",
      tool: "current_workspace_context", scope: "discussion", scopeId: principal.discussionId, blockedCandidates: 2,
      itemCount: 1, unavailableReason: null }));
  });

  it("checks object scope for explicit task IDs and never reads unrequested records", async () => {
    const broker = new ContextBroker({ audit: vi.fn() });
    const own = candidate("task-1", "关联任务");
    const unrequested = candidate("task-2", "同讨论的其他任务");
    const foreign = candidate("task-3", "其他项目的任务", { projectId: "project-2" });
    broker.register({ source: "tasks", scopes: ["discussion"], queries: { tasks_overview: () => [foreign, unrequested, own] } });
    const result = await broker.query(principal, { tool: "tasks_overview", taskIds: ["task-1", "task-3"] });
    expect(result.items.map((item) => item.ref.id)).toEqual(["task-1"]);
    expect(foreign.read).not.toHaveBeenCalled();
    expect(unrequested.read).not.toHaveBeenCalled();
  });

  it("requires exact source, destination provider and project consent before querying across projects", async () => {
    const hasConsent = vi.fn<NonNullable<ConstructorParameters<typeof ContextBroker>[0]["hasConsent"]>>(({ principal: caller, source, scope }) =>
      caller.providerId === "codex" && source === "tasks" && scope.kind === "project" && scope.projectId === "project-2");
    const broker = new ContextBroker({ audit: vi.fn(), hasConsent });
    const own = candidate("own", "当前项目任务", { projectId: principal.projectId });
    const other = candidate("other", "另一个项目任务", { projectId: "project-2" });
    const tasksSearch = vi.fn(() => [own, other]);
    const sessionSearch = vi.fn(() => [other]);
    broker.register({ source: "tasks", scopes: ["project", "workspace"], queries: { search_moshi_context: tasksSearch } });
    broker.register({ source: "session", scopes: ["project", "workspace"], queries: { search_moshi_context: sessionSearch } });

    const request = { tool: "search_moshi_context", query: "  任务  ", scope: { kind: "project", projectId: "project-2" } } as const;
    const allowed = await broker.query(principal, request);
    expect(allowed).toMatchObject({ source: ["tasks"], items: [{ text: "另一个项目任务" }], unavailableReason: expect.stringContaining("授权范围") });
    expect(tasksSearch).toHaveBeenCalledExactlyOnceWith({ tool: "search_moshi_context", query: "任务" }, expect.objectContaining({ scope: request.scope }));
    expect(own.read).not.toHaveBeenCalled();
    expect(sessionSearch).not.toHaveBeenCalled();

    for (const result of [
      await broker.query({ ...principal, providerId: "gemini" }, request),
      await broker.query(principal, { ...request, scope: { kind: "project", projectId: "project-3" } }),
      await broker.query(principal, { ...request, scope: { kind: "workspace" } }),
    ]) expect(result).toMatchObject({ items: [], source: [], unavailableReason: expect.stringContaining("授权范围") });
    expect(tasksSearch).toHaveBeenCalledTimes(1);

    const currentProject = await broker.query(principal, { ...request, scope: { kind: "project" }, sources: ["tasks"] });
    expect(currentProject.items.map((item) => item.text)).toEqual(["当前项目任务"]);
  });

  it("requires independent workspace consent for daily-chat search and paged references", async () => {
    let allowDaily = false;
    const broker = new ContextBroker({ audit: vi.fn(), hasConsent: ({ principal: caller, source, scope }) =>
      allowDaily && caller.providerId === "codex" && source === "daily-chat" && scope.kind === "workspace" });
    const chat = { id: "chat-1", read: vi.fn(() => ({ text: "日常聊天", nextCursor: "before-2", capturedAt: "2026-12-01T12:00:00+08:00" })) };
    const search = vi.fn(() => [chat]);
    const read = vi.fn(() => [chat]);
    expect(() => broker.register({ source: "daily-chat", scopes: ["discussion"], queries: { read_moshi_ref: read } })).toThrow("注册无效");
    broker.registerDailyChat({ search_moshi_context: search, read_moshi_ref: read });
    const searchRequest = { tool: "search_moshi_context", query: "会议", scope: { kind: "workspace" }, sources: ["daily-chat"] } as const;
    const ref = { source: "daily-chat", id: "chat-1", cursor: "before-2" };
    const readRequest = { tool: "read_moshi_ref", scope: { kind: "workspace" }, ref } as const;
    expect((await broker.query(principal, searchRequest)).items).toEqual([]);
    expect((await broker.query(principal, readRequest)).items).toEqual([]);
    expect(search).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();

    allowDaily = true;
    expect((await broker.query(principal, { ...searchRequest, scope: { kind: "project" } })).items).toEqual([]);
    const first = await broker.query(principal, searchRequest);
    expect(first.items[0]).toMatchObject({ source: "daily-chat", capturedAt: "2026-12-01T04:00:00.000Z", nextRef: ref });
    expect((await broker.query(principal, readRequest)).items[0]?.text).toBe("日常聊天");
    expect(read).toHaveBeenCalledExactlyOnceWith({ tool: "read_moshi_ref", ref }, expect.objectContaining({ limit: 1 }));

    allowDaily = false;
    expect((await broker.query(principal, readRequest)).items).toEqual([]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("rejects out-of-scope and substituted direct references before opening content", async () => {
    const broker = new ContextBroker({ audit: vi.fn() });
    const foreign = candidate("ref-1", "范围外", { discussionId: "discussion-2", projectId: principal.projectId });
    const substitute = candidate("ref-2", "未指定的引用");
    broker.register({ source: "discussion", scopes: ["discussion"], queries: { read_moshi_ref: () => [foreign, substitute] } });
    const result = await broker.query(principal, { tool: "read_moshi_ref", ref: { source: "discussion", id: "ref-1" } });
    expect(result).toMatchObject({ items: [], unavailableReason: "授权范围内未找到相关内容" });
    expect(foreign.read).not.toHaveBeenCalled();
    expect(substitute.read).not.toHaveBeenCalled();
  });

  it("redacts shared and voice credential patterns before clipping and omits unsafe cursors from the result", async () => {
    const audit = vi.fn();
    const broker = new ContextBroker({ audit });
    const awsKey = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
    const gitlabToken = ["glpat", "-abcdefghijklmnopqrstuv"].join("");
    const pemBegin = ["-----BEGIN", " PRIVATE KEY-----"].join("");
    const pemEnd = ["-----END", " PRIVATE KEY-----"].join("");
    const secrets = ["sk-proj-abcdefghijklmnopqrstuv", "ghp_abcdefghijklmnopqrstuv", awsKey,
      gitlabToken, "abcdefghijklmnopqrstuvwxyz12", "private-material", "sftp-password", "fake-authorization"];
    const text = [`${secrets[0].slice(0, 9)}\u001b[31m${secrets[0].slice(9)}\u001b[0m`, secrets[1], secrets[2], secrets[3],
      `Bearer ${secrets[4]}`, `${pemBegin}\n${secrets[5]}\n${pemEnd}`,
      `ssh://test:${secrets[6]}@example.invalid`, `authorization: Bearer ${secrets[7]}`].join("\n");
    const record = { ...candidate("record-1", text), read: () => ({ text, nextCursor: secrets[1] }) };
    broker.register({ source: "terminal", scopes: ["discussion"], queries: { search_moshi_context: () => [record] } });
    const request = { tool: "search_moshi_context", query: "不进入审计的搜索原文" } as const;

    const result = await broker.query(principal, request);
    for (const secret of secrets) expect(JSON.stringify(result)).not.toContain(secret);
    expect(result.items[0]?.text).toContain("[private key omitted]");
    expect(result.items[0]?.nextRef).toBeUndefined();
    const clipped = await broker.query(principal, request, { maxChars: 8 });
    expect(clipped).toMatchObject({ truncated: true, items: [{ text: "[credent", truncated: true }] });
    expect(JSON.stringify(audit.mock.calls)).not.toContain(request.query);
    expect(JSON.stringify(audit.mock.calls)).not.toContain("[credential omitted]");
  });

  it("shares UTF-8 and character budgets across items and never splits a surrogate pair", async () => {
    const broker = new ContextBroker({ audit: vi.fn() });
    broker.register({ source: "tasks", scopes: ["discussion"], queries: {
      tasks_overview: () => [candidate("one", "中"), candidate("two", "🙂文"), candidate("three", "后续")],
    } });
    const bytes = await broker.query(principal, { tool: "tasks_overview" }, { maxBytes: 8 });
    expect(bytes.items.slice(0, 2).map((item) => item.text)).toEqual(["中", "🙂"]);
    expect(bytes.items.reduce((sum, item) => sum + Buffer.byteLength(item.text), 0)).toBe(7);
    expect(bytes.truncated).toBe(true);
    const chars = await broker.query(principal, { tool: "tasks_overview" }, { maxChars: 2 });
    expect(chars.items.map((item) => item.text)).toEqual(["中", "", "后"]);
    expect(chars.truncated).toBe(true);
  });

  it("returns the finished items on timeout, aborts slow readers and ignores late pages", async () => {
    vi.useFakeTimers();
    const audit = vi.fn();
    const broker = new ContextBroker({ audit });
    let publish!: (value: ContextPage) => void;
    const read = vi.fn((_signal: AbortSignal) => new Promise<ContextPage>((resolve) => { publish = resolve; }));
    broker.register({ source: "fast", scopes: ["discussion"], queries: { search_moshi_context: () => [candidate("fast", "已读取")] } });
    broker.register({ source: "slow", scopes: ["discussion"], queries: { search_moshi_context: () => [{ ...candidate("slow", ""), read }] } });
    const pending = broker.query(principal, { tool: "search_moshi_context", query: "任务" }, { timeoutMs: 500 });

    await vi.advanceTimersByTimeAsync(500);
    const result = await pending;
    expect(result).toMatchObject({ truncated: true, items: [{ source: "fast", text: "已读取" }], unavailableReason: expect.stringContaining("超时") });
    expect(read.mock.calls[0]?.[0].aborted).toBe(true);
    publish({ text: "迟到的正文" });
    await vi.advanceTimersByTimeAsync(0);
    expect(result.items).toHaveLength(1);
    expect(audit).toHaveBeenCalledTimes(1);
  });

  it("propagates caller cancellation even if a query never settles", async () => {
    const broker = new ContextBroker({ audit: vi.fn() });
    const abort = new AbortController();
    const search = vi.fn(() => new Promise<ContextCandidate[]>(() => {}));
    broker.register({ source: "slow", scopes: ["discussion"], queries: { search_moshi_context: search } });
    const request = { tool: "search_moshi_context", query: "任务" } as const;
    const pending = broker.query(principal, request, { signal: abort.signal });
    abort.abort();
    expect(await pending).toMatchObject({ items: [], unavailableReason: "上下文查询已取消" });
    expect((await broker.query(principal, request, { signal: abort.signal })).unavailableReason).toBe("上下文查询已取消");
    expect(search).toHaveBeenCalledTimes(1);
  });

  it("drops data if consent is revoked or the object moves during an asynchronous read", async () => {
    let allowed = true;
    const broker = new ContextBroker({ audit: vi.fn(), hasConsent: () => allowed });
    const record = candidate("record-1", "正文");
    broker.register({ source: "terminal", scopes: ["discussion", "workspace"], queries: { read_moshi_ref: () => [record] } });
    const request = { tool: "read_moshi_ref", ref: { source: "terminal", id: "record-1" } } as const;
    record.read.mockImplementationOnce(() => { allowed = false; return { text: "已撤销" }; });
    expect(await broker.query(principal, { ...request, scope: { kind: "workspace" } })).toMatchObject({ items: [], source: [], unavailableReason: expect.stringContaining("授权范围") });
    record.read.mockImplementationOnce(() => { record.projectId = "project-2"; return { text: "已移动" }; });
    expect(await broker.query(principal, request)).toMatchObject({ items: [], unavailableReason: "部分数据源读取失败" });
  });

  it("enforces the built-in item ceiling and rejects malformed tool inputs", async () => {
    const broker = new ContextBroker({ audit: vi.fn() });
    const rows = Array.from({ length: 25 }, (_, index) => candidate(`task-${index}`, "任务"));
    const overview = vi.fn(() => rows);
    broker.register({ source: "tasks", scopes: ["discussion"], queries: { tasks_overview: overview } });
    expect((await broker.query(principal, { tool: "tasks_overview", taskIds: rows.map(({ id }) => id) })).unavailableReason).toBe("上下文查询参数无效");
    expect(overview).not.toHaveBeenCalled();
    const result = await broker.query(principal, { tool: "tasks_overview", limit: 999 });
    expect(result.items).toHaveLength(12);
    expect(result.truncated).toBe(true);
    expect(rows[12].read).not.toHaveBeenCalled();
  });

  it("reports unavailable sources without returning raw adapter errors", async () => {
    const broker = new ContextBroker({ audit: vi.fn() });
    broker.register({ source: "terminal", scopes: ["discussion"], queries: { search_moshi_context: () => { throw new Error("secret=adapter-internal-value"); } } });
    const result = await broker.query(principal, { tool: "search_moshi_context", query: "任务" });
    expect(result).toMatchObject({ items: [], unavailableReason: "部分数据源读取失败" });
    expect(JSON.stringify(result)).not.toContain("adapter-internal-value");
  });
});
