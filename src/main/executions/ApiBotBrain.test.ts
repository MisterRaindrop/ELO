import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultPluginModelSettings, DEEPSEEK_DEFAULT_PLUGIN_MODEL, type PluginModelSettings } from "../../shared/plugins/plugin-model-settings";
import { ApiBotBrain } from "./ApiBotBrain";
import { BrainError, decisionPrompt, directPrompt, planPrompt, type AutoModeRules, type BrainContext } from "./BotBrain";

const context: BrainContext = { botName: "测试", responsibility: "开发", goal: "修复", target: "test", acceptance: [], history: [], provider: "deepseek" };
const chat = { botName: "测试", responsibility: "开发", recent: [{ from: "用户", text: "你好" }] };
const schema = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } };
const settings = (): PluginModelSettings => ({ ...defaultPluginModelSettings, models: { deepseek: "", openai: "", custom: "local-model" }, customBaseUrl: " http://127.0.0.1:1234/v1/chat/completions/ " });
const response = (answer: unknown, status = 200) => new Response(status === 200 ? JSON.stringify({ choices: [{ message: { content: typeof answer === "string" ? answer : JSON.stringify(answer) } }] }) : String(answer), { status });
function fixture(fetchImpl = vi.fn<typeof fetch>(async () => response({ ok: true })), overrides: Partial<ConstructorParameters<typeof ApiBotBrain>[0]> = {}) {
  const apiKey = vi.fn(async () => "private-test-key");
  const brain = new ApiBotBrain({ settings, apiKey, fetchImpl, ...overrides });
  const body = (index = 0) => JSON.parse(fetchImpl.mock.calls[index][1]!.body as string);
  return { brain, apiKey, fetchImpl, body };
}
afterEach(() => vi.restoreAllMocks());

describe("API Bot provider selection", () => {
  it.each([
    ["deepseek", "https://api.deepseek.com/chat/completions", "deepseek", DEEPSEEK_DEFAULT_PLUGIN_MODEL],
    ["openai", "https://api.openai.com/v1/chat/completions", "openai", "gpt-4o-mini"],
    ["custom", "http://127.0.0.1:1234/v1/chat/completions", "openai-compatible", "local-model"],
  ] as const)("selects %s independently of settings.provider", async (provider, endpoint, secret, model) => {
    const { brain, apiKey, fetchImpl, body } = fixture();
    expect(await brain.structured({ provider, prompt: "test", schema })).toEqual({ ok: true });
    expect(fetchImpl.mock.calls[0][0]).toBe(endpoint);
    expect(apiKey).toHaveBeenCalledWith(secret);
    expect(body()).toMatchObject({ model, response_format: { type: "json_object" }, max_tokens: 8192 });
  });

  it("prefers per-call models, then the requested provider's configured model", async () => {
    const { brain, body } = fixture(undefined, { settings: () => ({ ...settings(), models: { deepseek: "ds", openai: "oa", custom: "local" } }) });
    await brain.structured({ provider: "openai", prompt: "", schema });
    await brain.structured({ provider: "custom", model: "override", prompt: "", schema });
    expect(body(0).model).toBe("oa");
    expect(body(1).model).toBe("override");
  });

  it("rejects CLI providers, missing custom fields and missing keys before fetching", async () => {
    const { brain, fetchImpl } = fixture(undefined, { apiKey: async () => null });
    await expect(brain.structured({ provider: "codex", prompt: "", schema })).rejects.toThrow("仅支持");
    await expect(brain.structured({ provider: "openai", prompt: "", schema })).rejects.toThrow("密钥");
    const missing = fixture(undefined, { settings: () => ({ ...settings(), customBaseUrl: "", models: { ...settings().models, custom: "" } }) });
    await expect(missing.brain.structured({ provider: "custom", prompt: "", schema })).rejects.toThrow("基础地址");
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(missing.fetchImpl).not.toHaveBeenCalled();
  });
});

describe("API compatibility and JSON output", () => {
  it.each([false, true])("retries both rejected fields in either order (format first: %s), and learns per model", async (formatFirst) => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response(formatFirst ? "unsupported response_format" : "unsupported max_tokens; use max_completion_tokens", 400))
      .mockResolvedValueOnce(response(formatFirst ? "unsupported max_tokens" : "unsupported response_format", 422))
      .mockImplementation(async () => response('```json\n{"ok":true}\n```'));
    const { brain, body } = fixture(fetchImpl);
    await expect(brain.structured({ provider: "custom", prompt: "", schema })).resolves.toEqual({ ok: true });
    expect(body(2)).toHaveProperty("max_completion_tokens", 8192);
    expect(body(2)).not.toHaveProperty("response_format");
    expect(body(2).messages[0].content).toContain("JSON Schema");
    await brain.structured({ provider: "custom", prompt: "", schema });
    expect(body(3)).toEqual(body(2));
    await brain.structured({ provider: "custom", model: "other", prompt: "", schema });
    expect(body(4)).toHaveProperty("response_format");
    expect(body(4)).toHaveProperty("max_tokens");
  });

  it("bounds retries and never retries authentication or server failures", async () => {
    const { brain, fetchImpl } = fixture(vi.fn<typeof fetch>(async () => response("unsupported response_format", 400)));
    await expect(brain.structured({ prompt: "", schema })).rejects.toThrow("HTTP 400");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const unauthorized = fixture(vi.fn<typeof fetch>(async () => response("private-test-key", 401)));
    await expect(unauthorized.brain.structured({ prompt: "", schema })).rejects.toThrow("拒绝了密钥");
    expect(unauthorized.fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each(["not json", '{"ok":"wrong type"}', "null"])("rejects invalid structured output: %s", async (answer) => {
    const { brain } = fixture(vi.fn<typeof fetch>(async () => response(answer)));
    await expect(brain.structured({ prompt: "", schema })).rejects.toThrow(/JSON/u);
  });

  it("uses plain text chat and embeds only readable supported images", async () => {
    const dir = await mkdtemp(join(tmpdir(), "api-brain-image-"));
    try {
      const image = join(dir, "test.PNG");
      await writeFile(image, Buffer.from([1, 2, 3]));
      const { brain, body } = fixture(vi.fn<typeof fetch>(async () => response("  你好  ")));
      expect(await brain.chat({ ...chat, provider: "openai", images: [join(dir, "gone.png"), image, join(dir, "file.txt")] })).toBe("你好");
      expect(body()).not.toHaveProperty("response_format");
      expect(body().messages[1].content[0].text).toContain("直接用纯文本回复");
      expect(body().messages[1].content[0].text).not.toContain("直接输出符合 schema 的 JSON");
      expect(body().messages[1].content).toEqual([
        { type: "text", text: expect.stringContaining("你好") },
        { type: "image_url", image_url: { url: "data:image/png;base64,AQID" } },
      ]);
      await brain.chat({ ...chat, images: [join(dir, "gone.png")] });
      expect(typeof body(1).messages[1].content).toBe("string");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("shares prompts, work-item normalization and notebook writes", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ plan: " plan ", acceptance: [{ command: " test ", description: " checks " }], firstInstruction: " go ", workItems: [{ title: " item ", instruction: " read ", acceptance: [], dependsOn: [1] }] }))
      .mockResolvedValueOnce(response({ action: "claim_done", message: "条件不足", instruction: "", options: [] }))
      .mockResolvedValueOnce(response({ reply: " 收到 ", work: " read ", workspace: " /repo ", readOnly: true, memory: [{ op: "add", id: "", text: "记忆" }] }));
    const { brain, body } = fixture(fetchImpl);
    expect(await brain.proposePlan(context, "feedback")).toMatchObject({ plan: "plan", firstInstruction: "go", acceptance: [{ command: "test", description: "checks" }], workItems: [{ title: "item", instruction: "read", acceptancePolicy: "read_only" }] });
    expect(body(0).messages[1].content).toBe(planPrompt(context, "feedback"));
    const event = { kind: "turn_end" as const, text: "done" };
    expect(await brain.decide(context, event)).toMatchObject({ outcome: "insufficient_environment" });
    expect(body(1).messages[1].content).toBe(decisionPrompt(context, event));
    const save = vi.fn();
    const input = { ...chat, provider: "openai" as const, workspace: "", memory: { notes: [], omitted: 0, save } };
    expect(await brain.directReply(input)).toEqual({ reply: "收到", work: "read", workspace: "/repo", readOnly: true });
    expect(body(2).messages[1].content).toBe(directPrompt(input));
    expect(save).toHaveBeenCalledWith([{ op: "add", id: "", text: "记忆" }]);
  });

  it("supports lead replies, assignments, judgement, action review and chat memory", async () => {
    class TestBrain extends ApiBotBrain {
      protected reviewRules(): Promise<AutoModeRules> { return Promise.resolve({ environment: [], allow: [], soft_deny: ["rule"], hard_deny: [] }); }
    }
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ reply: " hi ", workspace: "", dispatch: [{ member: " @a ", task: " do ", after: [], readOnly: true }] }))
      .mockResolvedValueOnce(response({ assignments: [{ session: 1, member: "@a", reason: " fit " }] }))
      .mockResolvedValueOnce(response({ done: true, reason: " yes " }))
      .mockResolvedValueOnce(response({ allow: false, rule: " rule ", reason: " no " }))
      .mockResolvedValueOnce(response({ reply: "ok", memory: [{ op: "add", id: "", text: "记住" }] }));
    const brain = new TestBrain({ settings, apiKey: async () => "key", fetchImpl });
    expect(await brain.leadReply({ ...chat, members: [] })).toMatchObject({ reply: "hi", dispatch: [{ member: "a", task: "do", readOnly: true }] });
    expect(await brain.assignSessions({ ...chat, goal: "g", sessions: [], members: [] })).toEqual({ assignments: [{ session: 1, member: "a", reason: "fit" }] });
    expect(await brain.judgeResult({ ...chat, member: "a", task: "t", result: "r" })).toEqual({ done: true, reason: "yes" });
    expect(await brain.reviewAction({ botName: "b", task: "t", action: "x", cwd: "/tmp" })).toEqual({ allow: false, rule: "rule", reason: "no" });
    const save = vi.fn();
    expect(await brain.chat({ ...chat, memory: { notes: [], omitted: 0, save } })).toBe("ok");
    expect(save).toHaveBeenCalledOnce();
  });
});

describe("API lifecycle and secret-safe errors", () => {
  it("aborts hung fetches on timeout, including implementations ignoring the signal", async () => {
    const { brain, fetchImpl } = fixture(vi.fn<typeof fetch>(() => new Promise(() => {})), { timeoutMs: 20 });
    await expect(brain.chat(chat)).rejects.toThrow("及时回应");
    expect(fetchImpl.mock.calls[0][1]!.signal!.aborted).toBe(true);
  });

  it("dispose aborts all concurrent calls and refuses future calls", async () => {
    const { brain, fetchImpl } = fixture(vi.fn<typeof fetch>(() => new Promise(() => {})));
    const calls = [brain.chat(chat), brain.structured({ prompt: "", schema })];
    const results = Promise.allSettled(calls);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    brain.dispose();
    expect((await results).every((result) => result.status === "rejected" && result.reason.message.includes("取消"))).toBe(true);
    expect(fetchImpl.mock.calls.every((call) => call[1]!.signal!.aborted)).toBe(true);
    await expect(brain.chat(chat)).rejects.toThrow("取消");
  });

  it("covers setup and slow response body reads, and never sends a cancelled setup", async () => {
    let resolveKey!: (key: string) => void;
    const { brain, fetchImpl } = fixture(undefined, { apiKey: () => new Promise((resolve) => { resolveKey = resolve; }) });
    const call = brain.chat(chat);
    const result = expect(call).rejects.toThrow("取消");
    brain.dispose();
    await result;
    resolveKey("secret");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchImpl).not.toHaveBeenCalled();
    const body = fixture(vi.fn<typeof fetch>(async () => ({ ok: true, text: () => new Promise(() => {}) }) as Response), { timeoutMs: 20 });
    await expect(body.brain.chat(chat)).rejects.toThrow("及时回应");
  });

  it("never leaks key-bearing server, fetch, body, settings or keychain exceptions", async () => {
    const secret = "private-test-key";
    const fixtures = [
      fixture(vi.fn<typeof fetch>(async () => response(secret, 500))),
      fixture(vi.fn<typeof fetch>(async () => { throw new BrainError(secret); })),
      fixture(vi.fn<typeof fetch>(async () => ({ ok: true, text: async () => { throw new BrainError(secret); } }) as unknown as Response)),
      fixture(undefined, { settings: () => { throw new BrainError(secret); } }),
      fixture(undefined, { apiKey: async () => { throw new BrainError(secret); } }),
    ];
    for (const { brain } of fixtures) {
      const error = await brain.chat(chat).catch((value: Error) => value);
      expect(error).toBeInstanceOf(BrainError);
      expect((error as Error).message).not.toContain(secret);
    }
  });
});

describe("API Bot language", () => {
  it.each(["en", "zh-CN"] as const)("uses %s for plain chat, JSON system prompts, and runtime errors", async (language) => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response("Hi"))
      .mockResolvedValueOnce(response({ ok: true }))
      .mockResolvedValueOnce(response("unauthorized", 401));
    const { brain, body } = fixture(fetchImpl, { language });
    await expect(brain.chat({ botName: "Helper", responsibility: "Review", recent: [{ from: "User", text: "Hi" }] })).resolves.toBe("Hi");
    await expect(brain.structured({ prompt: "Check this.", schema })).resolves.toEqual({ ok: true });
    await expect(brain.structured({ prompt: "Retry.", schema })).rejects.toThrow(
      language === "en" ? "rejected the API key" : "拒绝了密钥",
    );
    expect(body(0).messages[0].content).toContain(language === "en" ? "in English" : "用中文");
    expect(body(1).messages[0].content).toContain(language === "en" ? "conforms to the schema" : "符合以下 JSON Schema");
    if (language === "en") expect(JSON.stringify([body(0).messages, body(1).messages])).not.toMatch(/\p{Script=Han}/u);
  });

  it("allows the request language to override the transport default", async () => {
    const { brain, body } = fixture(vi.fn<typeof fetch>(async () => response("Hi")), { language: "zh-CN" });
    await brain.chat({ botName: "Helper", responsibility: "Review", recent: [], language: "en" });
    expect(JSON.stringify(body().messages)).not.toMatch(/\p{Script=Han}/u);
  });
});
