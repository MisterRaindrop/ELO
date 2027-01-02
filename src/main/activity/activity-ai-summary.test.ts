import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_ACTIVITY_AI_SUMMARY_SETTINGS, normalizeActivityAiSummarySettings } from "../../shared/activity";
import { DEEPSEEK_DEFAULT_PLUGIN_MODEL, defaultPluginModelSettings } from "../../shared/plugins/plugin-model-settings";
import { CoreDatabase } from "../core/database";
import { createMobileInboxPreviewHandler } from "../mobile/mobile-inbox-preview";
import { ActivityInboxService } from "./ActivityInboxService";
import { ActivityAiSummaryService, ActivityAiSummarySettingsStore, resolveActivityAiSummaryTarget } from "./activity-ai-summary";
import { ActivityPreviewReader } from "./activity-preview";

describe("ActivityAiSummarySettingsStore", () => {
  it("normalizes saved values, restores them from the Core settings KV, and tolerates damaged JSON", () => {
    const database = new CoreDatabase(":memory:");
    try {
      const store = new ActivityAiSummarySettingsStore(database);
      expect(store.get()).toEqual(DEFAULT_ACTIVITY_AI_SUMMARY_SETTINGS);
      const settings = store.save({
        enabled: true, provider: "openai", models: { deepseek: " ", openai: " gpt-example ", custom: 42 },
      });
      expect(settings).toEqual({ enabled: true, provider: "openai", models: { deepseek: "", openai: "gpt-example", custom: "" } });
      expect(new ActivityAiSummarySettingsStore(database).get()).toEqual(settings);
      expect(store.save({ enabled: "true", provider: "invalid", models: { openai: "o".repeat(250) } })).toEqual({
        enabled: false, provider: "follow-default", models: { deepseek: "", openai: "o".repeat(200), custom: "" },
      });
      database.db.prepare("UPDATE settings SET value = ? WHERE key = ?").run("{", "activity.ai-summary");
      expect(store.get()).toEqual(DEFAULT_ACTIVITY_AI_SUMMARY_SETTINGS);
    } finally {
      database.close();
    }
  });
});

describe("resolveActivityAiSummaryTarget", () => {
  const available = { deepseek: true, openai: true, custom: true };
  const plugin = {
    ...defaultPluginModelSettings, provider: "openai" as const,
    models: { deepseek: "", openai: " saved-openai ", custom: " custom-model " },
  };

  it("follows the active provider's saved model regardless of the inbox override", () => {
    const settings = normalizeActivityAiSummarySettings({ models: { openai: "override" } });
    expect(resolveActivityAiSummaryTarget(settings, plugin, available)).toEqual({
      ready: true, provider: "openai", providerLabel: "OpenAI", model: "saved-openai",
    });
    expect(resolveActivityAiSummaryTarget(settings, defaultPluginModelSettings, available)).toEqual({
      ready: true, provider: "deepseek", providerLabel: "DeepSeek", model: DEEPSEEK_DEFAULT_PLUGIN_MODEL,
    });
  });

  it("uses the explicit model or falls back to the selected provider's saved or default model", () => {
    const deepseek = normalizeActivityAiSummarySettings({ provider: "deepseek", models: { deepseek: " override " } });
    const openai = normalizeActivityAiSummarySettings({ provider: "openai" });
    expect(resolveActivityAiSummaryTarget(deepseek, plugin, available)).toMatchObject({ ready: true, provider: "deepseek", model: "override" });
    expect(resolveActivityAiSummaryTarget(
      normalizeActivityAiSummarySettings({ provider: "deepseek" }), plugin, available,
    )).toMatchObject({ ready: true, provider: "deepseek", model: DEEPSEEK_DEFAULT_PLUGIN_MODEL });
    expect(resolveActivityAiSummaryTarget(openai, plugin, available)).toMatchObject({ ready: true, model: "saved-openai" });
    expect(resolveActivityAiSummaryTarget(openai, defaultPluginModelSettings, available)).toMatchObject({ ready: false, reason: expect.stringContaining("模型名") });
    expect(resolveActivityAiSummaryTarget(
      normalizeActivityAiSummarySettings({ provider: "openai", models: { openai: "bad model" } }), plugin, available,
    )).toMatchObject({ ready: false, reason: expect.stringContaining("空格") });
    expect(resolveActivityAiSummaryTarget(deepseek, plugin, { ...available, deepseek: false })).toMatchObject({
      ready: false, reason: "尚未配置 DeepSeek API 密钥",
    });
  });

  it("requires a key, a model, and a valid custom base URL", () => {
    const settings = normalizeActivityAiSummarySettings({ provider: "custom" });
    const custom = { ...plugin, customBaseUrl: " http://127.0.0.1:8888/v1/chat/completions/ " };
    expect(resolveActivityAiSummaryTarget(settings, custom, {})).toMatchObject({ ready: false, reason: expect.stringContaining("API 密钥") });
    expect(resolveActivityAiSummaryTarget(settings, defaultPluginModelSettings, available)).toMatchObject({ ready: false, reason: expect.stringContaining("模型名") });
    expect(resolveActivityAiSummaryTarget(settings, plugin, available)).toMatchObject({ ready: false, reason: expect.stringContaining("基础地址") });
    expect(resolveActivityAiSummaryTarget(settings, { ...custom, customBaseUrl: "http://example.com/v1" }, available)).toMatchObject({
      ready: false, reason: expect.stringContaining("https://"),
    });
    expect(resolveActivityAiSummaryTarget(settings, custom, available)).toEqual({
      ready: true, provider: "custom", providerLabel: "其他（OpenAI 兼容）", model: "custom-model",
    });
  });
});

const testKey = "test-credential-82ee588522";
const input = { sessionId: "session-a", eventId: "turn-1", events: [], fallbackText: "已修复重试逻辑", language: "zh-CN" as const };
const answer = { title: "修复重试逻辑", summary: "已修复重试逻辑，等待验收。", progress: "3/4" };

function completion(value: unknown): Response {
  return completionText(JSON.stringify(value));
}

function completionText(content: string): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }));
}

function fixture(overrides: Partial<ConstructorParameters<typeof ActivityAiSummaryService>[0]> = {}) {
  let settings = normalizeActivityAiSummarySettings({ enabled: true });
  const settingsStore = {
    get: vi.fn(() => settings),
    save: vi.fn((input: unknown) => settings = normalizeActivityAiSummarySettings(input)),
  };
  const apiKey = vi.fn(async (_secretId: string) => testKey as string | null);
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => completion(answer));
  const service = new ActivityAiSummaryService({
    settingsStore, pluginModelSettings: () => defaultPluginModelSettings, apiKey, fetchImpl, ...overrides,
  });
  return { service, settingsStore, apiKey, fetchImpl };
}

function requestBody(init: RequestInit | undefined) {
  return JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> } & Record<string, unknown>;
}

describe("ActivityAiSummaryService", () => {
  it("imports a Core summary for one conversation and event, reuses it after restart, and refreshes on a new turn", async () => {
    const dir = await mkdtemp(join(tmpdir(), "elo-core-summary-"));
    try {
      const cacheFile = join(dir, "cache.json");
      const { service, apiKey, fetchImpl } = fixture({ cacheFile });
      const current = { ...input, conversationId: "native" };
      const updatedAt = "2026-12-29T10:00:00Z";
      const remote = { title: "Core title", summary: "Core result from previous work", progress: "2/4" };
      await service.importHostSummary(current, {
        ...remote, titleSource: "llm", summarySource: "llm", summaryLanguage: "en", contentHash: "remote-hash", updatedAt,
      });
      expect(service.peekCached(input)).toEqual(remote);
      await expect(service.cachedHostSummary(input)).resolves.toEqual(remote);
      await expect(service.cachedHostSummary({ ...input, eventId: "unseen" })).resolves.toBeUndefined();
      expect(service.peekTitle(current)).toBe(remote.title);
      expect(service.hostSummary(current)).toMatchObject({ contentHash: "remote-hash", summaryLanguage: "en", updatedAt });
      await expect(service.summarize(current)).resolves.toEqual(remote);
      await expect(service.summarize(input)).resolves.toEqual(remote);
      await expect(service.summarize({ ...current, eventId: undefined })).resolves.toEqual(remote);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(apiKey).not.toHaveBeenCalled();
      const restarted = fixture({ cacheFile });
      await expect(restarted.service.summarize(current)).resolves.toEqual(remote);
      expect(restarted.fetchImpl).not.toHaveBeenCalled();
      expect(restarted.service.peekCached({ ...current, conversationId: "different" })).toBeUndefined();
      await restarted.service.importHostSummary({ ...current, eventId: "turn-2" }, {
        ...remote, titleSource: "llm", summarySource: "llm", summaryLanguage: "en", contentHash: "remote-hash", updatedAt,
      });
      await restarted.service.summarize({ ...current, eventId: "turn-2" });
      expect(restarted.fetchImpl).toHaveBeenCalledOnce();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("strips attachment blocks from direct auto-title requests before sending the prompt", async () => {
    const { service, fetchImpl } = fixture();
    await service.summarize({ ...input, events: [
      { kind: "user", text: "检查日志\n<elo_attachments>\n- private.zip (file): /private/path\n</elo_attachments>" },
      { kind: "assistant", text: "处理完成 /home/me/.moshi/attachments/b/private.zip" },
    ] });
    const prompt = requestBody(fetchImpl.mock.calls[0][1]).messages[1].content;
    expect(prompt).toContain("检查日志");
    expect(prompt).not.toMatch(/elo_attachments|private/u);
  });

  it("reads the enabled setting safely without resolving the provider", () => {
    const { service, settingsStore, apiKey } = fixture();
    expect(service.isEnabled()).toBe(true);
    settingsStore.save({ enabled: false });
    expect(service.isEnabled()).toBe(false);
    settingsStore.get.mockImplementationOnce(() => { throw new Error("Settings unavailable"); });
    expect(service.isEnabled()).toBe(false);
    expect(apiKey).not.toHaveBeenCalled();
  });

  it("peeks the exact event across session and conversation keys and scopes latest summaries", async () => {
    const { service, apiKey, fetchImpl } = fixture();
    const latest = { summary: "Ready for review" };
    const sameTurn = { title: "Updated retry logic", summary: "Initial retry fix" };
    const bare = { title: "Standalone turn" };
    const { sessionId, language, eventId } = input;
    const scope = { sessionId, language };
    const ref = { ...scope, eventId };
    await service.summarize({ ...input, conversationId: "conv-1" });
    fetchImpl.mockResolvedValueOnce(completion(sameTurn));
    await service.summarize({ ...input, conversationId: "conv-2" });
    fetchImpl.mockResolvedValueOnce(completion({ title: "Should not overwrite title", ...latest }));
    await service.summarize({ ...input, conversationId: "conv-2", eventId: "turn-2" });
    await service.summarize({ ...input, sessionId: `${sessionId}-other`, conversationId: "conv-2", eventId: "other-event" });
    await service.summarize({ ...input, language: "en", conversationId: "conv-2", eventId: "other-event" });
    apiKey.mockClear();
    fetchImpl.mockClear();

    expect(service.peekCached(ref)).toEqual(sameTurn);
    expect(service.peekCached({ ...ref, conversationId: " conv-1 " })).toEqual(answer);
    expect(service.peekCached({ ...ref, conversationId: "unknown" })).toBeUndefined();
    expect(service.peekCached({ ...scope, eventId: "other-event" })).toBeUndefined();
    expect(service.peekCached({ ...ref, language: undefined })).toBeUndefined();
    expect(service.peekCached(scope)).toEqual({ title: sameTurn.title, ...latest });
    expect(service.peekTitle({ ...scope, conversationId: "conv-2" })).toBe(sameTurn.title);
    expect(service.peekTitle({ ...scope, conversationId: "conv-1" })).toBe(answer.title);
    expect(service.peekTitle(scope)).toBe(sameTurn.title);
    expect(service.peekCached({ ...scope, conversationId: "conv-1" })).toEqual(answer);
    expect(apiKey).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();

    fetchImpl.mockResolvedValueOnce(completion(bare));
    await service.summarize(input);
    const cached = service.peekCached(ref)!;
    expect(cached).toEqual(bare);
    cached.title = "Local mutation";
    expect(service.peekCached(ref)).toEqual(bare);
  });

  it("serves a persisted desktop summary on the first Inbox request and reuses it for phone previews", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-activity-summary-"));
    const cacheFile = join(directory, "summaries.json");
    try {
      const desktop = fixture({ cacheFile });
      const hostId = "mac";
      const { sessionId, language } = input;
      const at = "2026-12-12T08:00:00.000Z";
      const events = [{ kind: "assistant", text: "Ready for review" }];
      const read = async () => ({ available: true, identity: "desktop-record", events });
      const desktopPreview = new ActivityPreviewReader(read, { aiSummary: desktop.service });
      const request = { hostId, sessionId, eventId: `f:${at}`, useAiSummary: true };
      const generated = await desktopPreview.preview(request, language);
      expect(generated).toMatchObject({ ...answer, summarySource: "llm" });
      const mobile = fixture({ cacheFile });
      const inbox = new ActivityInboxService({
        dataDirectory: directory,
        sources: () => ({
          language, botRows: [],
          hosts: [{
            host: { id: hostId, displayName: "Mac", address: "localhost", sshPort: 22, username: "",
              authKind: "ssh-agent", preferredTransport: "ssh", createdAt: at, updatedAt: at },
            runtimeState: "online",
            sessions: [{ id: sessionId, hostId, remoteSessionId: sessionId, provider: "tmux",
              agentType: "claude", runtimeState: "failed", lastActivityAt: at }],
          }],
        }),
        publish: vi.fn(), isAiSummaryEnabled: () => mobile.service.isEnabled(),
        loadCachedSummaries: () => mobile.service.loadCachedSummaries(),
        peekAiSummary: (ref) => mobile.service.peekCached(ref),
      });
      const results = await inbox.snapshot();
      expect(results.items[0]).toMatchObject({ summaryTitle: answer.title, summaryText: answer.summary, summarySource: "llm" });
      const mobilePreview = createMobileInboxPreviewHandler({
        activityPreview: new ActivityPreviewReader(read, { aiSummary: mobile.service }), getLanguage: () => language,
      });
      await expect(mobilePreview(request)).resolves.toEqual(generated);
      expect(mobile.apiKey).not.toHaveBeenCalled();
      expect(mobile.fetchImpl).not.toHaveBeenCalled();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("reports live readiness, saves normalized settings, and skips disabled or unconfigured requests", async () => {
    const { service, settingsStore, apiKey, fetchImpl } = fixture();
    apiKey.mockImplementation(async (id) => id === "deepseek" ? ` ${testKey} ` : id === "openai" ? "  " : null);
    expect(await service.getSnapshot()).toMatchObject({
      availableProviders: { deepseek: true, openai: false, custom: false },
      resolved: { ready: true, provider: "deepseek" },
    });
    expect(apiKey.mock.calls).toEqual([["deepseek"], ["openai"], ["openai-compatible"]]);
    const disabled = await service.saveSettings({ enabled: false, models: { deepseek: " custom-deepseek " } });
    expect(disabled.settings.models.deepseek).toBe("custom-deepseek");
    expect(JSON.stringify(disabled)).not.toContain(testKey);
    apiKey.mockClear();
    await expect(service.summarize(input)).resolves.toBeUndefined();
    expect(apiKey).not.toHaveBeenCalled();
    settingsStore.save({ enabled: true, provider: "openai", models: { openai: "openai-model" } });
    await expect(service.summarize(input)).resolves.toBeUndefined();
    expect(apiKey.mock.calls).toEqual([["openai"]]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("caches by session and event, persists across instances, and rolls forward from the last generated summary", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-activity-summary-"));
    const cacheFile = join(directory, "summaries.json");
    try {
      const { service, fetchImpl } = fixture({ cacheFile });
      await expect(service.summarize(input)).resolves.toEqual(answer);
      await expect(service.summarize({ ...input, fallbackText: "同一轮更新末尾" })).resolves.toEqual(answer);
      expect(fetchImpl).toHaveBeenCalledTimes(1);

      const second = { ...answer, summary: "验收完成，准备合并。" };
      fetchImpl.mockResolvedValueOnce(completion(second));
      await expect(service.summarize({ ...input, eventId: "turn-2" })).resolves.toEqual(second);
      expect(requestBody(fetchImpl.mock.calls[1][1]).messages[1].content).toContain(answer.summary);
      await expect(service.summarize({ ...input, sessionId: "session-b" })).resolves.toEqual(answer);
      expect(requestBody(fetchImpl.mock.calls[2][1]).messages[1].content).not.toContain(answer.summary);
      expect(fetchImpl).toHaveBeenCalledTimes(3);

      const restarted = fixture({ cacheFile });
      await expect(restarted.service.summarize(input)).resolves.toEqual(answer);
      expect(restarted.fetchImpl).not.toHaveBeenCalled();
      await restarted.service.summarize({ ...input, eventId: "turn-3" });
      const prompt = requestBody(restarted.fetchImpl.mock.calls[0][1]).messages[1].content;
      expect(prompt).toContain(second.summary);
      expect(prompt).not.toContain(answer.summary);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("uses the hash of the fallback when the event ID is absent", async () => {
    const { service, fetchImpl } = fixture();
    const fallback = { ...input, eventId: undefined };
    await service.summarize(fallback);
    await service.summarize(fallback);
    await service.summarize({ ...fallback, fallbackText: "现在已全部通过" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("isolates both the cached event and the previous summary by requested language", async () => {
    const { service, fetchImpl } = fixture();
    const events = [
      { kind: "user", text: "修复重试逻辑" },
      { kind: "user", text: "运行单测" },
      { kind: "tool", name: "run_tests" },
      { kind: "assistant", text: "单测通过" },
    ];
    const en = { title: "Fix request retries", summary: "Tests passed." };
    const zh = service.summarize({ ...input, events });
    const englishInput = { ...input, events, language: undefined };
    const english = service.summarize(englishInput);
    expect(english).not.toBe(zh);
    expect(service.summarize(englishInput)).toBe(english);
    fetchImpl.mockResolvedValueOnce(completion(answer)).mockResolvedValueOnce(completion(en));
    await expect(zh).resolves.toEqual(answer);
    await expect(english).resolves.toEqual(en);
    await expect(service.summarize({ ...input, events })).resolves.toEqual(answer);
    await expect(service.summarize(englishInput)).resolves.toEqual(en);
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    const chinese = requestBody(fetchImpl.mock.calls[0][1]).messages.map(({ content }) => content);
    expect(chinese[0]).toContain("用简体中文");
    for (const label of ["最初请求：", "最新请求：", "近期工具：", "最近回复："]) expect(chinese[1]).toContain(label);
    const englishMessages = requestBody(fetchImpl.mock.calls[1][1]).messages.map(({ content }) => content);
    expect(englishMessages[0]).toContain("in English");
    for (const label of ["Initial request: ", "Latest request: ", "Recent tools: ", "Latest reply: "]) expect(englishMessages[1]).toContain(label);
    expect(englishMessages[1]).not.toContain("上次摘要：");
    expect(englishMessages[1]).not.toContain(answer.summary);
    await service.summarize({ ...englishInput, eventId: "turn-2" });
    const englishFollowUp = requestBody(fetchImpl.mock.calls[2][1]).messages[1].content;
    expect(englishFollowUp).toContain(`Fixed task title: ${en.title}`);
    expect(englishFollowUp).toContain(`Previous summary: ${en.summary}`);
  });

  it("evicts the least recently used entry only after the cache write succeeds", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-activity-summary-lru-"));
    const cacheFile = join(directory, "summaries.json");
    try {
      const key = `${input.language}\u0000${input.sessionId}\u0000`;
      const entries = Array.from({ length: 300 }, (_, index) => [
        `${key}${index}`, { value: answer, generation: index + 1 },
      ]);
      await writeFile(cacheFile, JSON.stringify(entries));
      const { service, fetchImpl } = fixture({ cacheFile });
      await service.summarize({ ...input, eventId: "0" });
      expect(fetchImpl).not.toHaveBeenCalled();
      await rm(cacheFile);
      await mkdir(cacheFile);
      await expect(service.summarize({ ...input, eventId: "new" })).resolves.toBeUndefined();
      await expect(service.summarize({ ...input, eventId: "1" })).resolves.toEqual(answer);
      await expect(service.summarize({ ...input, eventId: "0" })).resolves.toEqual(answer);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      await rm(cacheFile, { recursive: true });
      await expect(service.summarize({ ...input, eventId: "new" })).resolves.toEqual(answer);
      const saved = new Map<string, unknown>(JSON.parse(await readFile(cacheFile, "utf8")));
      expect(saved.size).toBe(300);
      expect(saved.has(`${key}0`)).toBe(true);
      expect(saved.has(`${key}1`)).toBe(true);
      expect(saved.has(`${key}2`)).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("deduplicates the same in-flight event and queues requests beyond the default limit", async () => {
    const { service, fetchImpl } = fixture();
    const pending: Array<(response: Response) => void> = [];
    fetchImpl.mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
    const a = service.summarize(input);
    const duplicate = service.summarize(input);
    const b = service.summarize({ ...input, eventId: "turn-2" });
    const c = service.summarize({ ...input, eventId: "turn-3" });
    const d = service.summarize({ ...input, eventId: "turn-4" });
    const e = service.summarize({ ...input, eventId: "turn-5" });
    expect(a).toBe(duplicate);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(4));
    pending.shift()!(completion(answer));
    await expect(a).resolves.toEqual(answer);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(5));
    pending.splice(0).forEach((resolve) => resolve(completion(answer)));
    await expect(Promise.all([b, c, d, e])).resolves.toEqual([answer, answer, answer, answer]);
  });

  it("skips queued and duplicate requests when summaries are disabled", async () => {
    const { service, settingsStore, fetchImpl } = fixture({ concurrency: 1 });
    let respond: (value: Response) => void = () => {};
    fetchImpl.mockImplementationOnce(() => new Promise((resolve) => { respond = resolve; }));
    const sent = service.summarize(input);
    const queued = service.summarize({ ...input, eventId: "turn-2" });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    settingsStore.save({ enabled: false });
    await expect(service.summarize(input)).resolves.toBeUndefined();
    respond(completion(answer));
    await expect(sent).resolves.toEqual(answer);
    await expect(queued).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("redacts complete credentials before clipping, includes holistic context, and accepts fenced JSON", async () => {
    const { service, fetchImpl } = fixture();
    fetchImpl.mockResolvedValueOnce(completionText("```json\n" + JSON.stringify(answer) + "\n```"));
    await expect(service.summarize({
      ...input,
      headEvents: [
        { id: "h1", kind: "user", text: "先检查重试逻辑\n" + "字".repeat(235) + "\nOPENAI_API_KEY=sk-proj-synthetic-secret-1234" },
        { id: "h2", kind: "assistant", text: "早期已定位重试死循环根因。" },
      ],
      events: [
        { id: "e1", kind: "user", text: "继续" },
        { id: "e2", kind: "user", text: "顺便检查超时配置" },
        { id: "e3", kind: "user", text: `补充验收结果\n"密钥": "synthetic-json-secret"\n${testKey}` },
        { id: "e4", kind: "tool", name: "run_tests", text: "discard-tool-output" },
        { id: "e5", kind: "tool", name: "run_tests", text: "discard-tool-output-2" },
        { id: "e6", kind: "tool", name: "Bearer example-tool-secret" },
        { id: "e7", kind: "assistant", text: "开头总结已完成修复" + "字".repeat(1300) + "\n服务器密码：\nexample-assistant-pass\n验收还差一步" },
      ],
    })).resolves.toEqual(answer);
    const [url, init] = fetchImpl.mock.calls[0];
    const body = requestBody(init);
    expect(url).toBe("https://api.deepseek.com/chat/completions");
    expect(init?.headers).toMatchObject({ authorization: `Bearer ${testKey}` });
    expect(body).toMatchObject({ max_tokens: 360, response_format: { type: "json_object" } });
    expect(body.messages.map(({ content }) => content).join("\n").length).toBeLessThanOrEqual(3_800);
    const prompt = body.messages[1].content;
    for (const visible of ["先检查重试逻辑", "顺便检查超时配置", "补充验收结果", "早期已定位重试死循环根因", "run_tests", "开头总结已完成修复", "验收还差一步"]) {
      expect(prompt).toContain(visible);
    }
    expect(prompt).not.toContain("继续");
    for (const hidden of [testKey, "sk-proj", "synthetic-json-secret", "example-tool-secret", "discard-tool-output",
      "example-assistant-pass"]) expect(prompt).not.toContain(hidden);
  });

  it("sanitizes each output field before clipping or caching it", async () => {
    const { service, fetchImpl } = fixture();
    fetchImpl.mockResolvedValueOnce(completion({
      title: "好\u0000的任务" + "字".repeat(40),
      summary: "总结 " + "字".repeat(240),
      progress: "阶段" + "字".repeat(32),
    }));
    const clipped = await service.summarize(input);
    expect(clipped?.title).toHaveLength(36);
    expect(clipped?.title).toMatch(/^好的任务.*…$/u);
    expect(clipped?.summary).toHaveLength(220);
    expect(clipped?.progress).toHaveLength(32);

    fetchImpl.mockResolvedValueOnce(completion({ title: "任务标题", summary: "抱歉，我无法提供摘要。", progress: " 待审 Diff " }));
    await expect(service.summarize({ ...input, sessionId: "session-sanitize", eventId: "turn-2" })).resolves.toEqual({ progress: "待审 Diff" });
    fetchImpl.mockResolvedValueOnce(completion({
      title: "字".repeat(45) + testKey, summary: "token: example-credential", progress: "N/A",
    }));
    await expect(service.summarize({ ...input, eventId: "turn-3" })).resolves.toBeUndefined();
  });

  it("uses the normalized compatible endpoint, retries rejected token and JSON fields, and caches learned shapes", async () => {
    const { service, settingsStore, fetchImpl, apiKey } = fixture({
      pluginModelSettings: () => ({ ...defaultPluginModelSettings, customBaseUrl: " http://localhost:1234/v1/chat/completions/ " }),
    });
    settingsStore.save({ enabled: true, provider: "custom", models: { custom: "my-model" } });
    fetchImpl
      .mockResolvedValueOnce(new Response("max_tokens is unsupported, use max_completion_tokens", { status: 400 }))
      .mockResolvedValueOnce(new Response("response_format unsupported", { status: 422 }));
    await expect(service.summarize(input)).resolves.toEqual(answer);
    expect(apiKey.mock.calls).toEqual([["openai-compatible"]]);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(Array(3).fill("http://localhost:1234/v1/chat/completions"));
    const [initial, tokenRetry, jsonRetry] = fetchImpl.mock.calls.map(([, init]) => requestBody(init));
    expect(initial).toMatchObject({ model: "my-model", max_tokens: 360, response_format: { type: "json_object" } });
    expect(tokenRetry).toMatchObject({ max_completion_tokens: 360, response_format: { type: "json_object" } });
    expect(tokenRetry).not.toHaveProperty("max_tokens");
    expect(jsonRetry).not.toHaveProperty("response_format");
    expect(jsonRetry.messages[0].content).toContain("只输出一个 JSON 对象");

    // Subsequent requests reuse the learned shape immediately without wasting retries.
    await expect(service.summarize({ ...input, eventId: "turn-2" })).resolves.toEqual(answer);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    const learnedReq = requestBody(fetchImpl.mock.calls[3][1]);
    expect(learnedReq).toMatchObject({ max_completion_tokens: 360 });
    expect(learnedReq).not.toHaveProperty("max_tokens");
    expect(learnedReq).not.toHaveProperty("response_format");
  });

  it("starts OpenAI requests with max_completion_tokens", async () => {
    const { service, settingsStore, fetchImpl } = fixture();
    settingsStore.save({ enabled: true, provider: "openai", models: { openai: "my-openai-model" } });
    await expect(service.summarize(input)).resolves.toEqual(answer);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://api.openai.com/v1/chat/completions");
    expect(requestBody(init)).toMatchObject({ model: "my-openai-model", max_completion_tokens: 360 });
    expect(requestBody(init)).not.toHaveProperty("max_tokens");
  });

  it.each([401, 429, 500])("falls back on HTTP %s without caching the failure", async (status) => {
    const { service, fetchImpl } = fixture();
    fetchImpl.mockResolvedValueOnce(new Response("failed", { status }));
    await expect(service.summarize(input)).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await expect(service.summarize(input)).resolves.toEqual(answer);
  });

  it("falls back on network failure and invalid JSON from either layer", async () => {
    const { service, fetchImpl } = fixture();
    fetchImpl
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce(new Response("{"))
      .mockResolvedValueOnce(completionText("{invalid JSON}"));
    for (let attempt = 0; attempt < 3; attempt++) await expect(service.summarize(input)).resolves.toBeUndefined();
    await expect(service.summarize(input)).resolves.toEqual(answer);
  });

  it("times out even if fetch ignores cancellation and releases the request slot", async () => {
    vi.useFakeTimers();
    try {
      const { service, fetchImpl } = fixture({ timeoutMs: 10, concurrency: 1 });
      fetchImpl.mockImplementationOnce(() => new Promise(() => {}));
      const timedOut = service.summarize(input);
      const queued = service.summarize({ ...input, eventId: "turn-2" });
      await vi.advanceTimersByTimeAsync(0);
      const signal = fetchImpl.mock.calls[0][1]?.signal;
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(10);
      expect(signal?.aborted).toBe(true);
      await expect(timedOut).resolves.toBeUndefined();
      await expect(queued).resolves.toEqual(answer);
    } finally {
      vi.useRealTimers();
    }
  });

  it("revalidates provider, endpoint, and API key after acquiring a queued slot", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const keys: Record<string, string> = { deepseek: "sk-deepseek-old", openai: "sk-openai-new" };
    const { service, settingsStore, fetchImpl } = fixture({
      concurrency: 1,
      apiKey: vi.fn(async (id: string) => keys[id] ?? null),
    });
    fetchImpl.mockImplementationOnce(async () => {
      await firstGate;
      return completion(answer);
    });

    const first = service.summarize({ ...input, eventId: "turn-1" });
    const queued = service.summarize({ ...input, eventId: "turn-2" });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));

    // Switch provider while turn-2 is waiting for the concurrency slot.
    settingsStore.save({ enabled: true, provider: "openai", models: { openai: "gpt-4o-mini" } });
    releaseFirst();

    await expect(first).resolves.toEqual(answer);
    await expect(queued).resolves.toEqual(answer);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [secondUrl, secondInit] = fetchImpl.mock.calls[1];
    expect(secondUrl).toBe("https://api.openai.com/v1/chat/completions");
    expect((secondInit?.headers as Record<string, string>).authorization).toBe("Bearer sk-openai-new");
  });

  it("scopes cache and previous summary carry-forward to the transcript conversationId", async () => {
    const { service, fetchImpl } = fixture();
    await expect(service.summarize({ ...input, conversationId: "conv-1", eventId: "turn-1" })).resolves.toEqual(answer);
    await expect(service.summarize({ ...input, conversationId: "conv-2", eventId: "turn-1" })).resolves.toEqual(answer);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const secondPrompt = requestBody(fetchImpl.mock.calls[1][1]).messages[1].content;
    expect(secondPrompt).not.toContain("上次摘要：");
  });

  it("excludes injected Codex AGENTS.md and environment_context user rows from prompts", async () => {
    const { service, fetchImpl } = fixture();
    await expect(service.summarize({
      sessionId: "s-codex",
      eventId: "turn-1",
      fallbackText: "Done.",
      events: [
        { kind: "user", text: "<environment_context>\n<cwd>/srv/app</cwd>\n</environment_context>" },
        { kind: "user", text: "# AGENTS.md instructions for /srv/app\n\nFollow rules." },
        { kind: "user", text: "修复支付回调验签失败" },
        { kind: "assistant", text: "已修复验签逻辑并通过单测。" },
      ],
    })).resolves.toEqual(answer);
    const prompt = requestBody(fetchImpl.mock.calls[0][1]).messages[1].content;
    expect(prompt).toContain("修复支付回调验签失败");
    expect(prompt).not.toContain("AGENTS.md");
    expect(prompt).not.toContain("<environment_context>");
  });

  it("locks the initial conversation title across turns and unlocks for a new conversationId", async () => {
    const { service, fetchImpl } = fixture();
    fetchImpl
      .mockResolvedValueOnce(completion({ title: "重构收件箱摘要策略", summary: "已完成初始排查，准备修改标题锁定逻辑。", progress: "1/3" }))
      .mockResolvedValueOnce(completion({ title: "漂移的新标题", summary: "已完成标题锁定与上下文补全，单测全部通过。", progress: "3/3" }))
      .mockResolvedValueOnce(completion({ title: "全新会话任务标题", summary: "新会话已启动并完成初始分析。", progress: "" }));

    const turn1 = await service.summarize({ ...input, conversationId: "conv-a", eventId: "turn-1" });
    const turn2 = await service.summarize({ ...input, conversationId: "conv-a", eventId: "turn-2" });
    const newConv = await service.summarize({ ...input, conversationId: "conv-b", eventId: "turn-1" });

    expect(turn1?.title).toBe("重构收件箱摘要策略");
    expect(turn2).toEqual({
      title: "重构收件箱摘要策略",
      summary: "已完成标题锁定与上下文补全，单测全部通过。",
      progress: "3/3",
    });
    expect(requestBody(fetchImpl.mock.calls[1][1]).messages[0].content).toContain("不要更改标题");
    expect(requestBody(fetchImpl.mock.calls[1][1]).messages[1].content).toContain("固定任务标题：重构收件箱摘要策略");
    expect(newConv?.title).toBe("全新会话任务标题");
  });

  it("preserves valid long model IDs up to 200 characters without truncating to 120", () => {
    const longModel = `org/${"m".repeat(170)}`;
    const { settingsStore } = fixture();
    const saved = settingsStore.save({ enabled: true, provider: "custom", models: { custom: longModel } });
    expect(saved.models.custom).toBe(longModel);
  });
});
