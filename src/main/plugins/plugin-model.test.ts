import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { duplexPair } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEEPSEEK_MODEL } from "../agents/deepseek";
import { PluginCallError } from "../../shared/plugins/plugin-protocol";
import { DEEPSEEK_DEFAULT_PLUGIN_MODEL, defaultPluginCliFallbackSettings, defaultPluginModelSettings, type PluginModelSettings } from "../../shared/plugins/plugin-model-settings";
import { PluginModel, pluginModelRequestBody, pluginModelTarget, rejectsMaxTokens, rejectsResponseFormat } from "./plugin-model";

// Obvious fakes; no real key is ever used here.
const FAKE_KEYS: Record<string, string> = { deepseek: "test-key-fake-deepseek-0000", openai: "test-key-fake-openai-1111", "openai-compatible": "test-key-fake-local-2222" };

interface Sent { url: string; headers: Record<string, string>; body: Record<string, any> }

function settings(patch: Partial<PluginModelSettings> & { model?: string } = {}): PluginModelSettings {
  const { model, ...rest } = patch;
  const provider = rest.provider ?? defaultPluginModelSettings.provider;
  return { ...defaultPluginModelSettings, ...rest, models: { ...defaultPluginModelSettings.models, ...rest.models, ...(model !== undefined ? { [provider]: model } : {}) } };
}

/** A PluginModel whose server answers each request with the next reply (the last one repeats). */
function model(value: PluginModelSettings, replies: Array<{ status?: number; body: unknown } | Error>, keys: Record<string, string | null> = FAKE_KEYS) {
  const sent: Sent[] = [];
  const keyReads: string[] = [];
  const fetchImpl = vi.fn(async (url: string, init: { headers: Record<string, string>; body: string }) => {
    sent.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const reply = replies[Math.min(sent.length - 1, replies.length - 1)];
    if (reply instanceof Error) throw reply;
    const status = reply.status ?? 200;
    return { ok: status >= 200 && status < 300, status, text: async () => typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body) };
  });
  const plugin = new PluginModel(() => value, async (secretId) => { keyReads.push(secretId); return keys[secretId] ?? null; }, fetchImpl);
  return { plugin, sent, keyReads, fetchImpl };
}

const answer = (content: unknown, extra: Record<string, unknown> = {}) => ({ body: { choices: [{ message: { content, ...extra }, finish_reason: "stop" }] } });
const request = { system: "写摘要", prompt: "对话……", json: true, maxOutputTokens: 1200 };

async function failure(promise: Promise<unknown>): Promise<PluginCallError> {
  const error = await promise.then(() => undefined, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(PluginCallError);
  return error as PluginCallError;
}

describe("plugin model target", () => {
  it("keeps DeepSeek's default model in step with the DeepSeek Agent", () => {
    expect(DEEPSEEK_DEFAULT_PLUGIN_MODEL).toBe(DEEPSEEK_MODEL.split("/").at(-1));
  });

  it("goes to DeepSeek with its default model and key by default, as before", () => {
    expect(pluginModelTarget(defaultPluginModelSettings)).toEqual({
      name: "DeepSeek", keyLabel: "DeepSeek API 密钥", endpoint: "https://api.deepseek.com/chat/completions", model: "deepseek-v4-pro", secretId: "deepseek", tokenField: "max_tokens", custom: false,
    });
    expect(pluginModelTarget(settings({ model: "deepseek-chat" })).model).toBe("deepseek-chat");
  });

  it("goes to OpenAI with the user's model and its own key slot", () => {
    expect(pluginModelTarget(settings({ provider: "openai", model: "gpt-4o-mini" }))).toEqual({
      name: "OpenAI", keyLabel: "OpenAI API 密钥", endpoint: "https://api.openai.com/v1/chat/completions", model: "gpt-4o-mini", secretId: "openai", tokenField: "max_completion_tokens", custom: false,
    });
  });

  it("goes to the compatible API's own base URL", () => {
    expect(pluginModelTarget(settings({ provider: "custom", model: "qwen2.5:7b", customBaseUrl: "http://127.0.0.1:11434/v1/" }))).toEqual({
      name: "OpenAI 兼容接口", keyLabel: "OpenAI 兼容接口的 API 密钥", endpoint: "http://127.0.0.1:11434/v1/chat/completions", model: "qwen2.5:7b", secretId: "openai-compatible", tokenField: "max_tokens", custom: true,
    });
  });

  it("refuses OpenAI and the compatible API until a model is set; there is no made-up default", () => {
    expect(() => pluginModelTarget(settings({ provider: "openai" }))).toThrow("还没有设置 OpenAI 的模型名（设置 → AI 提供商账户 → 插件用的模型）");
    expect(() => pluginModelTarget(settings({ provider: "custom", customBaseUrl: "https://llm.example.com/v1" }))).toThrow("还没有设置 OpenAI 兼容接口的模型名");
    expect(() => pluginModelTarget(settings({ provider: "custom", model: "m" }))).toThrow("还没有设置 OpenAI 兼容接口的基础地址");
    expect(() => pluginModelTarget(settings({ provider: "custom", model: "m", customBaseUrl: "http://llm.example.com/v1" }))).toThrow(/https/u);
  });
});

describe("request body", () => {
  it("names the output limit as the provider wants it and asks for JSON mode", () => {
    expect(pluginModelRequestBody("deepseek-v4-pro", request, { tokenField: "max_tokens", responseFormat: true })).toEqual({
      model: "deepseek-v4-pro",
      messages: [{ role: "system", content: "写摘要" }, { role: "user", content: "对话……" }],
      stream: false, max_tokens: 1200, response_format: { type: "json_object" },
    });
    const openai = pluginModelRequestBody("gpt-5-mini", request, { tokenField: "max_completion_tokens", responseFormat: true });
    expect(openai).toMatchObject({ max_completion_tokens: 1200 });
    expect(openai).not.toHaveProperty("max_tokens");
  });

  it("leaves out what was not asked for", () => {
    const body = pluginModelRequestBody("m", { system: "s", prompt: "p" }, { tokenField: "max_tokens", responseFormat: true });
    expect(body).not.toHaveProperty("max_tokens");
    expect(body).not.toHaveProperty("response_format");
    expect(body.messages).toEqual([{ role: "system", content: "s" }, { role: "user", content: "p" }]);
  });

  it("asks for JSON in the system message when the server has no JSON mode", () => {
    const body = pluginModelRequestBody("m", request, { tokenField: "max_tokens", responseFormat: false });
    expect(body).not.toHaveProperty("response_format");
    expect((body.messages as Array<{ content: string }>)[0].content).toBe("写摘要\n\n只输出一个 JSON 对象，不要输出其他文字。");
  });

  it("tells a refused max_tokens or response_format from other 400s", () => {
    const openaiMaxTokens = JSON.stringify({ error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.", param: "max_tokens", code: "unsupported_parameter" } });
    expect(rejectsMaxTokens(400, openaiMaxTokens)).toBe(true);
    expect(rejectsMaxTokens(422, '{"detail":[{"loc":["body","max_tokens"],"msg":"Extra inputs are not permitted"}]}')).toBe(true);
    expect(rejectsMaxTokens(400, "Invalid max_tokens value, the valid range of max_tokens is [1, 8192]")).toBe(false);
    expect(rejectsMaxTokens(500, openaiMaxTokens)).toBe(false);
    expect(rejectsResponseFormat(400, "'response_format.type' must be 'json_schema'")).toBe(true);
    expect(rejectsResponseFormat(400, "model not found")).toBe(false);
  });
});

describe("PluginModel.complete", () => {
  it("calls DeepSeek as before when nothing is set", async () => {
    const { plugin, sent, keyReads } = model(defaultPluginModelSettings, [answer('{"title":"t"}')]);
    expect(await plugin.complete(request)).toBe('{"title":"t"}');
    expect(keyReads).toEqual(["deepseek"]);
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe("https://api.deepseek.com/chat/completions");
    expect(sent[0].headers).toEqual({ "content-type": "application/json", authorization: "Bearer test-key-fake-deepseek-0000" });
    expect(sent[0].body).toMatchObject({ model: "deepseek-v4-pro", max_tokens: 1200, response_format: { type: "json_object" }, stream: false });
  });

  it("calls OpenAI with max_completion_tokens and the OpenAI key", async () => {
    const { plugin, sent, keyReads } = model(settings({ provider: "openai", model: "gpt-4o-mini" }), [answer("ok")]);
    expect(await plugin.complete(request)).toBe("ok");
    expect(keyReads).toEqual(["openai"]);
    expect(sent[0].url).toBe("https://api.openai.com/v1/chat/completions");
    expect(sent[0].headers.authorization).toBe("Bearer test-key-fake-openai-1111");
    expect(sent[0].body).toMatchObject({ model: "gpt-4o-mini", max_completion_tokens: 1200 });
    expect(sent[0].body).not.toHaveProperty("max_tokens");
  });

  it("refuses before any request while the model or the key is missing, naming the provider", async () => {
    const noModel = model(settings({ provider: "openai" }), [answer("x")]);
    const missingModel = await failure(noModel.plugin.complete(request));
    expect(missingModel.code).toBe("unavailable");
    expect(missingModel.message).toContain("还没有设置 OpenAI 的模型名");
    expect(noModel.keyReads).toEqual([]);
    expect(noModel.fetchImpl).not.toHaveBeenCalled();

    const noKey = model(settings({ provider: "openai", model: "gpt-4o-mini" }), [answer("x")], { deepseek: "test-key-fake-deepseek-0000" });
    const missingKey = await failure(noKey.plugin.complete(request));
    expect(missingKey.code).toBe("unavailable");
    expect(missingKey.message).toBe("还没有设置 OpenAI API 密钥（设置 → AI 提供商账户 → 插件用的模型）");
    expect(noKey.fetchImpl).not.toHaveBeenCalled();

    const deepseek = await failure(model(defaultPluginModelSettings, [answer("x")], {}).plugin.complete(request));
    expect(deepseek.message).toContain("还没有设置 DeepSeek API 密钥");
    const custom = await failure(model(settings({ provider: "custom", model: "m", customBaseUrl: "http://localhost:8000/v1" }), [answer("x")], {}).plugin.complete(request));
    expect(custom.message).toContain("还没有设置 OpenAI 兼容接口的 API 密钥");
  });

  it("surfaces a Keychain failure without revealing the underlying error", async () => {
    const plugin = new PluginModel(() => defaultPluginModelSettings, async () => { throw new Error("Keychain locked"); }, vi.fn());
    const error = await failure(plugin.complete(request));
    expect(error.message).toContain("读不到 DeepSeek API 密钥");
    expect(error.message).not.toContain("Keychain locked");
  });

  it("says so when the settings cannot be read", async () => {
    const plugin = new PluginModel(() => { throw new Error("database closed"); }, async () => "test-key-fake", vi.fn());
    expect((await failure(plugin.complete(request))).message).toBe("读不到插件用的模型设置");
  });

  it("switches to max_completion_tokens once when the server asks for it, and remembers", async () => {
    const refusal = { status: 400, body: { error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.", code: "unsupported_parameter" } } };
    const { plugin, sent } = model(settings({ provider: "custom", model: "gpt-5-mini", customBaseUrl: "https://gateway.example.com/openai/v1" }), [refusal, answer("first"), answer("second")]);
    expect(await plugin.complete(request)).toBe("first");
    expect(sent.map((entry) => [entry.body.max_tokens, entry.body.max_completion_tokens])).toEqual([[1200, undefined], [undefined, 1200]]);
    expect(await plugin.complete(request)).toBe("second");
    expect(sent).toHaveLength(3);
    expect(sent[2].body).toMatchObject({ max_completion_tokens: 1200, response_format: { type: "json_object" } });
  });

  it("drops response_format once when the server refuses it, asks in the prompt instead, and unwraps a fenced answer", async () => {
    const refusal = { status: 400, body: { object: "error", message: "response_format json_object is not supported" } };
    const { plugin, sent } = model(settings({ provider: "custom", model: "llama3", customBaseUrl: "http://192.168.1.20:8000/v1" }), [refusal, answer('```json\n{"a":1}\n```'), answer('{"b":2}')]);
    expect(await plugin.complete(request)).toBe('{"a":1}');
    expect(sent[0].body.response_format).toEqual({ type: "json_object" });
    expect(sent[1].body).not.toHaveProperty("response_format");
    expect(sent[1].body.messages[0].content).toContain("只输出一个 JSON 对象");
    expect(await plugin.complete(request)).toBe('{"b":2}');
    expect(sent).toHaveLength(3);
    expect(sent[2].body).not.toHaveProperty("response_format");
    // A call that does not ask for JSON is not changed by it.
    await plugin.complete({ system: "s", prompt: "p" });
    expect(sent[3].body.messages[0].content).toBe("s");
  });

  it("falls back for both refusals in one call and stops there", async () => {
    const { plugin, sent } = model(settings({ provider: "custom", model: "m", customBaseUrl: "http://127.0.0.1:1/v1" }), [
      { status: 400, body: "max_tokens is not supported, use max_completion_tokens" },
      { status: 400, body: "unknown field response_format" },
      { status: 400, body: "unknown field response_format" },
    ]);
    const error = await failure(plugin.complete(request));
    expect(error.message).toBe("OpenAI 兼容接口返回 400");
    expect(sent).toHaveLength(3);
    expect(sent[2].body).toMatchObject({ max_completion_tokens: 1200 });
    expect(sent[2].body).not.toHaveProperty("response_format");
  });

  it("does not keep a fallback whose retry was not answered either", async () => {
    // A gateway that echoes the request in its 400 for an unknown model.
    const echo = { status: 400, body: { error: { message: "model 'gtp-4o' not found", request: { response_format: { type: "json_object" } } } } };
    const { plugin, sent } = model(settings({ provider: "custom", model: "gtp-4o", customBaseUrl: "https://gateway.example.com/v1" }), [echo, echo, echo, { body: { error: "busy" } }, answer("{}")]);
    expect((await failure(plugin.complete(request))).message).toBe("OpenAI 兼容接口返回 400");
    expect(sent).toHaveLength(2);
    // Nor one whose retry came back 200 without a completion in it.
    expect((await failure(plugin.complete(request))).message).toBe("OpenAI 兼容接口的回答无法识别");
    expect(sent).toHaveLength(4);
    expect(await plugin.complete(request)).toBe("{}");
    expect(sent[4].body.response_format).toEqual({ type: "json_object" });
  });

  it("does not retry other 400s, nor a refusal of a field it did not send", async () => {
    const plain = model(settings({ provider: "openai", model: "gpt-4o-mini" }), [{ status: 400, body: { error: { message: "bad request" } } }]);
    expect((await failure(plain.plugin.complete(request))).message).toBe("OpenAI 返回 400");
    expect(plain.sent).toHaveLength(1);
    const noJson = model(defaultPluginModelSettings, [{ status: 400, body: "response_format is not supported" }]);
    await failure(noJson.plugin.complete({ system: "s", prompt: "p" }));
    expect(noJson.sent).toHaveLength(1);
  });

  it("maps HTTP failures to codes and Chinese messages naming the provider, without the key or the reply", async () => {
    const value = settings({ provider: "openai", model: "gpt-4o-mini" });
    const echo = "Incorrect API key provided: test-key-fake-openai-1111";
    const cases: Array<[number, string, string]> = [
      [401, "action_failed", "OpenAI 拒绝了密钥，请在设置里更新"],
      [403, "action_failed", "OpenAI 拒绝了密钥，请在设置里更新"],
      [404, "action_failed", "OpenAI 返回 404（检查模型名）"],
      [429, "rate_limited", "OpenAI 请求太频繁，稍后再试"],
      [503, "unavailable", "OpenAI 返回 503"],
    ];
    for (const [status, code, message] of cases) {
      const error = await failure(model(value, [{ status, body: { error: { message: echo } } }]).plugin.complete(request));
      expect([error.code, error.message]).toEqual([code, message]);
      expect(error.message).not.toContain("test-key-fake");
    }
    const custom = await failure(model(settings({ provider: "custom", model: "m", customBaseUrl: "http://localhost:1/v1" }), [{ status: 404, body: "" }]).plugin.complete(request));
    expect(custom.message).toBe("OpenAI 兼容接口返回 404（检查模型名和基础地址）");
  });

  it("reports a network error, a timeout and a cancel apart", async () => {
    const value = settings({ provider: "custom", model: "m", customBaseUrl: "http://127.0.0.1:9/v1" });
    const network = await failure(model(value, [new TypeError("fetch failed")]).plugin.complete(request));
    expect([network.code, network.message]).toEqual(["unavailable", "连不上 OpenAI 兼容接口：TypeError"]);

    const controller = new AbortController();
    controller.abort();
    const cancelled = await failure(model(value, [new DOMException("aborted", "AbortError")]).plugin.complete(request, controller.signal));
    expect([cancelled.code, cancelled.message]).toEqual(["cancelled", "已取消"]);

    // The time runs out while the answer is still arriving.
    const slow = new AbortController();
    const reading = new PluginModel(() => value, async () => "test-key-fake-local-2222", async () => ({ ok: true, status: 200, text: async () => { slow.abort(); throw new DOMException("aborted", "AbortError"); } }));
    const timeoutAfterHeaders = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => slow.signal);
    try {
      const timedOut = await failure(reading.complete(request));
      expect([timedOut.code, timedOut.message]).toEqual(["timeout", "OpenAI 兼容接口没有及时回应"]);
    } finally {
      timeoutAfterHeaders.mockRestore();
    }

    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort());
    try {
      const timedOut = await failure(model(value, [new DOMException("timed out", "TimeoutError")]).plugin.complete(request));
      expect([timedOut.code, timedOut.message]).toEqual(["timeout", "OpenAI 兼容接口没有及时回应"]);
    } finally {
      timeout.mockRestore();
    }
  });

  it("tells an empty answer cut by the output limit, a refusal and an unknown reply apart", async () => {
    const value = settings({ provider: "openai", model: "o4-mini" });
    const cut = await failure(model(value, [{ body: { choices: [{ message: { content: "" }, finish_reason: "length" }] } }]).plugin.complete(request));
    expect(cut.message).toBe("OpenAI 用完了输出长度上限，没有给出回答");
    const refused = await failure(model(value, [answer(null, { refusal: "I can't help with that." })]).plugin.complete(request));
    expect(refused.message).toBe("OpenAI 拒绝回答这个请求");
    const unknown = await failure(model(value, [{ body: "<html>gateway</html>" }]).plugin.complete(request));
    expect(unknown.message).toBe("OpenAI 的回答无法识别");
    // A cut answer that has text is still returned, as before.
    expect(await model(value, [{ body: { choices: [{ message: { content: "部分" }, finish_reason: "length" }] } }]).plugin.complete(request)).toBe("部分");
  });
});

describe("PluginModel readiness and CLI routing", () => {
  const cliFallback = { ...defaultPluginCliFallbackSettings, enabled: true, consented: true, accountId: "system" };

  it.each([
    [{ provider: "openai" }, "missing_model"],
    [{ model: "sk-credentials-must-stay-private" }, "invalid_model"],
    [{ provider: "custom", model: "m" }, "missing_base_url"],
    [{ provider: "custom", model: "m", customBaseUrl: "http://example.com/v1" }, "invalid_base_url"],
  ] as const)("validates %j locally with the same target checks as complete", async (patch, reasonCode) => {
    const readKey = vi.fn();
    const fetch = vi.fn();
    const plugin = new PluginModel(() => settings(patch), readKey, fetch);
    const status = await plugin.status("knowledge");
    expect(status).toMatchObject({ ready: false, mode: "none", reasonCode });
    expect(JSON.stringify(status)).not.toContain("sk-credentials");
    expect(readKey).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reports saved API config, absent keys, and read failures without returning a secret", async () => {
    const api = vi.fn<() => Promise<string | null>>().mockResolvedValueOnce("private-test-secret").mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("private-test-secret"));
    const fetch = vi.fn();
    const plugin = new PluginModel(() => defaultPluginModelSettings, api, fetch);
    const ready = await plugin.status();
    expect(ready).toMatchObject({ ready: true, mode: "api", provider: "deepseek", model: DEEPSEEK_DEFAULT_PLUGIN_MODEL, reasonCode: "ready", cliFallback: { enabled: false, consented: false } });
    expect(JSON.stringify(ready)).not.toContain("private-test-secret");
    await expect(plugin.status()).resolves.toMatchObject({ ready: false, reasonCode: "missing_key" });
    await expect(plugin.status()).resolves.toMatchObject({ ready: false, reasonCode: "keychain_error" });
    await expect(new PluginModel(() => { throw new Error("database"); }, api, fetch).status()).resolves.toMatchObject({ ready: false, reasonCode: "settings_error" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("passes the trusted plugin and purpose to the executor and reads budgets without completing", async () => {
    const fetch = vi.fn();
    const cli = {
      complete: vi.fn(async () => '{"ok":true}'),
      status: vi.fn(async () => ({
        available: true,
        cliFallback: { ...cliFallback, accountLabel: "Default", budgets: { report: { used: 4, limit: 5, remaining: 1 } } },
      })),
    };
    const plugin = new PluginModel(() => settings({ cliFallback }), async () => null, fetch, cli);
    const result = await plugin.status("knowledge");
    expect(result).toMatchObject({ ready: true, mode: "cli", reasonCode: "cli_ready", cliFallback: { budgets: { report: { remaining: 1 } } } });
    expect(cli.status).toHaveBeenCalledExactlyOnceWith(cliFallback, "knowledge");
    expect(cli.complete).not.toHaveBeenCalled();
    const report = { ...request, purpose: "report" as const };
    const signal = new AbortController().signal;
    await expect(plugin.complete(report, signal)).rejects.toMatchObject({ code: "unavailable" });
    await expect(plugin.complete(report, signal, { pluginKey: "knowledge" })).resolves.toBe('{"ok":true}');
    expect(cli.complete).toHaveBeenCalledExactlyOnceWith(cliFallback, report, "knowledge", signal);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reports CLI consent and availability only after confirming the primary key is absent", async () => {
    const fetch = vi.fn();
    const cli = { complete: vi.fn(), status: vi.fn(async () => ({ available: false, cliFallback: { ...cliFallback, budgets: {} } })) };
    let value = settings({ cliFallback: { ...cliFallback, consented: false } });
    const api = vi.fn<() => Promise<string | null>>().mockResolvedValue(null);
    const plugin = new PluginModel(() => value, api, fetch, cli);
    await expect(plugin.status("knowledge")).resolves.toMatchObject({ ready: false, reasonCode: "cli_not_consented" });
    await expect(plugin.complete(request, undefined, { pluginKey: "knowledge" })).rejects.toMatchObject({ code: "unavailable" });
    value = settings({ cliFallback });
    await expect(plugin.status("knowledge")).resolves.toMatchObject({ ready: false, reasonCode: "cli_unavailable" });
    api.mockRejectedValue(new Error("Keychain locked"));
    await expect(plugin.status("knowledge")).resolves.toMatchObject({ ready: false, reasonCode: "keychain_error" });
    await expect(plugin.complete(request, undefined, { pluginKey: "knowledge" })).rejects.toThrow("钥匙串");
    expect(cli.complete).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([401, 500, "network", "timeout"])("never falls back after a configured API key hits %s", async (failure) => {
    const cli = { status: vi.fn(), complete: vi.fn() };
    const timeout = failure === "timeout" ? vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(AbortSignal.abort()) : undefined;
    const fetch = vi.fn(async () => {
      if (typeof failure !== "number") throw new Error("network");
      return { ok: false, status: failure, text: async () => "" };
    });
    try {
      const plugin = new PluginModel(() => settings({ cliFallback }), async () => "fake-configured-key", fetch, cli);
      await expect(plugin.complete(request, undefined, { pluginKey: "knowledge" })).rejects.toBeInstanceOf(PluginCallError);
      expect(fetch).toHaveBeenCalledOnce();
      expect(cli.complete).not.toHaveBeenCalled();
    } finally {
      timeout?.mockRestore();
    }
  });

  it("never falls back to CLI when an API key is saved but model or custom base URL is missing", async () => {
    const cli = {
      status: vi.fn(async () => ({ available: true, cliFallback: { ...cliFallback, budgets: {} } })),
      complete: vi.fn(async () => "from-cli"),
    };
    const fetch = vi.fn();
    for (const [patch, reasonCode] of [
      [{ provider: "openai" as const, model: "", cliFallback }, "missing_model"],
      [{ provider: "custom" as const, model: "m", customBaseUrl: "", cliFallback }, "missing_base_url"],
    ] as const) {
      const plugin = new PluginModel(() => settings(patch), async () => "saved-api-key", fetch, cli);
      await expect(plugin.status("knowledge")).resolves.toMatchObject({ ready: false, mode: "none", reasonCode });
      await expect(plugin.complete(request, undefined, { pluginKey: "knowledge" })).rejects.toMatchObject({ code: "unavailable" });
    }
    expect(cli.complete).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("invalidates cached reasoning_effort rejections when the API key is replaced", async () => {
    let key = "key-first";
    const bodies: Array<Record<string, unknown>> = [];
    const fetch = vi.fn(async (_url: string, init?: { body?: string }) => {
      const body = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
      bodies.push(body);
      if (key === "key-first" && "reasoning_effort" in body) {
        return { ok: false, status: 400, text: async () => JSON.stringify({ error: { message: "Unsupported parameter: 'reasoning_effort'" } }) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: "ok" } }] }) };
    });
    const plugin = new PluginModel(() => settings({ provider: "openai", model: "o4-mini", reasoningEffort: "high" }), async () => key, fetch);
    await expect(plugin.complete(request)).resolves.toBe("ok");
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toHaveProperty("reasoning_effort", "high");
    expect(bodies[1]).not.toHaveProperty("reasoning_effort");

    // Replacing the API key resets the learned rejection cache for the same endpoint/model.
    key = "key-second";
    await expect(plugin.complete(request)).resolves.toBe("ok");
    expect(bodies).toHaveLength(3);
    expect(bodies[2]).toHaveProperty("reasoning_effort", "high");
  });
});

describe("PluginModel against a local OpenAI-compatible server", () => {
  let server: Server | undefined;
  afterEach(async () => {
    await new Promise<void>((resolve) => server ? server.close(() => resolve()) : resolve());
    server = undefined;
  });

  it("talks to an HTTP server that knows neither max_tokens nor JSON mode", async () => {
    const seen: Array<{ path: string; authorization?: string; body: Record<string, any> }> = [];
    const read = (incoming: IncomingMessage): Promise<string> => new Promise((resolve) => {
      let text = "";
      incoming.on("data", (chunk) => { text += chunk; });
      incoming.on("end", () => resolve(text));
    });
    server = createServer((incoming, outgoing) => {
      void read(incoming).then((text) => {
        const body = JSON.parse(text) as Record<string, any>;
        seen.push({ path: incoming.url ?? "", authorization: incoming.headers.authorization, body });
        const fail = (message: string): void => { outgoing.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message } })); };
        if (incoming.url !== "/v1/chat/completions") return void outgoing.writeHead(404).end();
        if ("max_tokens" in body) return fail("Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead.");
        if ("response_format" in body) return fail("response_format is not supported by this server");
        outgoing.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{ message: { role: "assistant", content: '```json\n{"title":"本机"}\n```' }, finish_reason: "stop" }] }));
      });
    });
    const localServer = server;
    let transport: ConstructorParameters<typeof PluginModel>[2] = (url, init) => fetch(url, init);
    try {
      await new Promise<void>((resolve, reject) => {
        localServer.once("error", reject);
        localServer.listen(0, "127.0.0.1", resolve);
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      // Sandboxed runners may forbid listening. Exercise the same HTTP client and server parsers over a duplex pair.
      transport = (url, init) => new Promise((resolve, reject) => {
        const [client, peer] = duplexPair();
        localServer.emit("connection", peer);
        const req = httpRequest(url, { ...init, headers: { ...init.headers, connection: "close" }, createConnection: () => client }, (res) => {
          const status = res.statusCode ?? 0;
          resolve({ ok: status >= 200 && status < 300, status, text: () => read(res) });
        });
        req.on("error", reject);
        req.on("close", () => { client.destroy(); peer.destroy(); });
        req.end(init.body);
      });
    }
    const port = (server.address() as AddressInfo | null)?.port ?? 80;
    const value = settings({ provider: "custom", model: "local-model", customBaseUrl: `http://127.0.0.1:${port}/v1/chat/completions` });
    const plugin = new PluginModel(() => value, async (secretId) => FAKE_KEYS[secretId] ?? null, transport);

    expect(await plugin.complete(request)).toBe('{"title":"本机"}');
    expect(seen.map((entry) => entry.path)).toEqual(["/v1/chat/completions", "/v1/chat/completions", "/v1/chat/completions"]);
    expect(seen.every((entry) => entry.authorization === "Bearer test-key-fake-local-2222")).toBe(true);
    expect(seen[2].body).toMatchObject({ model: "local-model", max_completion_tokens: 1200, stream: false });
    expect(seen[2].body).not.toHaveProperty("response_format");

    expect(await plugin.complete(request)).toBe('{"title":"本机"}');
    expect(seen).toHaveLength(4);
  });

  it("sends reasoning_effort when configured and falls back cleanly if the model rejects it", async () => {
    const { plugin, sent } = model(
      settings({ provider: "openai", model: "gpt-5-mini", reasoningEffort: "low" }),
      [
        { status: 400, body: { error: { message: "Unsupported parameter: 'reasoning_effort' is not supported with this model." } } },
        answer('{"title":"ok"}'),
        answer('{"title":"ok2"}'),
      ],
    );
    expect(await plugin.complete(request)).toBe('{"title":"ok"}');
    expect(sent[0].body).toMatchObject({ model: "gpt-5-mini", reasoning_effort: "low" });
    expect(sent[1].body).not.toHaveProperty("reasoning_effort");
    // Learned refusal skips reasoning_effort on subsequent calls for the same endpoint+model+effort.
    expect(await plugin.complete(request)).toBe('{"title":"ok2"}');
    expect(sent).toHaveLength(3);
    expect(sent[2].body).not.toHaveProperty("reasoning_effort");
  });
});
