import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyAttachment } from "../../../shared/attachments";
import { dailyChatApiEndpoint } from "../daily-chat-models";
import { describe, expect, it, vi } from "vitest";
import { INLINE_AI_PROVIDER_META } from "../../../shared/code-editor-settings";
import type { DailyChatAdapterTurn, DailyChatAdapterUpdate, DailyChatTranscriptEntry } from "../../../shared/daily-chat";
import type { PluginModelSettings } from "../../../shared/plugins/plugin-model-settings";
import { ApiDailyChatAdapter, type ApiDailyChatAdapterOptions } from "./api-adapter";

const BASE = "https://api.example.test/v1";
const GEMINI_BASE = INLINE_AI_PROVIDER_META.gemini.defaultBaseUrl;
const KEY = "keychain-key-that-must-stay-private";
const IMAGE = { name: "paste.png", mimeType: "image/png", data: "iVBORw0KGgo=" };
const encoder = new TextEncoder();

function frame(delta: { content?: string; reasoning_content?: string }, finish_reason?: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\r\n\r\n`;
}

function turn(fields: Partial<DailyChatAdapterTurn> = {}): DailyChatAdapterTurn {
  return { chatId: "chat", turnId: "live", clientMessageId: "live-message", attempt: 1, text: "Current question", history: [], ...fields };
}

function historyTurn(index: number, text = `question ${index}`, answer = `reply ${index}`): DailyChatTranscriptEntry[] {
  const fields = { turnId: `turn-${index}`, clientMessageId: `message-${index}`, attempt: 1, at: "2026-12-04T10:00:00.000Z" };
  return [
    { ...fields, kind: "user", state: "accepted", text },
    { ...fields, kind: "assistant", state: "completed", events: [
      { id: `reasoning-${index}`, kind: "thinking", text: `private reasoning ${index}` },
      { id: `reply-${index}`, kind: "assistant", text: answer },
    ] },
  ];
}

function geminiFrame(data: unknown): string {
  return `data: ${JSON.stringify(data)}\r\n\r\n`;
}

function setup(provider: ApiDailyChatAdapterOptions["binding"]["provider"] = "custom") {
  const settings: PluginModelSettings = {
    provider: "openai", models: { deepseek: "", openai: "", custom: "different-current-default" },
    customBaseUrl: `  ${BASE}/chat/completions///  `,
  };
  const getSettings = vi.fn(() => settings);
  const apiKey = vi.fn(async (_secretId: string): Promise<string | null> => KEY);
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response(frame({ content: "ok" }) + "data: [DONE]\n\n"));
  const env: NodeJS.ProcessEnv = { OPENAI_COMPATIBLE_API_KEY: " env-key ", GEMINI_API_KEY: " gemini/key+ " };
  const base = provider === "gemini" ? GEMINI_BASE : provider === "custom" ? BASE : dailyChatApiEndpoint(provider, settings)!.baseUrl;
  const options: ApiDailyChatAdapterOptions = {
    binding: {
      kind: "api", provider, model: provider === "gemini" ? "gemini/custom" : "bound-model", endpointHost: new URL(base).host,
      endpointFingerprint: createHash("sha256").update(base).digest("hex").slice(0, 16),
    },
    settings: getSettings, apiKey, env, fetchImpl,
  };
  return { adapter: new ApiDailyChatAdapter(options), settings, getSettings, apiKey, fetchImpl, env };
}

describe("ApiDailyChatAdapter", () => {
  it.each(["openai", "deepseek", "custom", "gemini"] as const)("sends the correct current media and prior metadata to %s", async (provider) => {
    const dir = await mkdtemp(join(tmpdir(), "daily-api-test-"));
    try {
      const { adapter, fetchImpl } = setup(provider);
      if (provider === "gemini") fetchImpl.mockResolvedValueOnce(new Response(geminiFrame({
        candidates: [{ content: { parts: [{ text: "Answer" }] }, finishReason: "STOP" }],
      })));
      const attachments = await Promise.all(["notes.md", "clip.mp4", "sound.wav", "paper.pdf"].map(async (name) => {
        const hostPath = join(dir, name);
        const data = "content:" + name;
        await writeFile(hostPath, data);
        return { ...classifyAttachment(name, false), id: name, name, hostPath, sizeBytes: data.length };
      }));
      const [user, answer] = historyTurn(1);
      if (user.kind !== "user") throw new Error("Unexpected test data");
      const history = [{ ...user, attachments }, answer];
      expect(await adapter.sendTurn(turn({ attachments, history, images: [IMAGE] }), vi.fn())).toEqual({ state: "completed" });
      const body = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body));
      const [old, , current] = body.contents ?? body.messages;
      expect(JSON.stringify(old)).toContain("clip.mp4");
      expect(JSON.stringify(old)).not.toMatch(/inlineData|content:notes|attached_file/u);
      expect(JSON.stringify(body)).not.toContain(dir);
      const [prompt, image, ...media] = current.parts ?? current.content;
      expect(prompt.text).toContain("Current question");
      expect(prompt.text).toContain("content:notes.md");
      if (provider === "gemini") {
        expect(image).toEqual({ inlineData: { mimeType: IMAGE.mimeType, data: IMAGE.data } });
        expect(media).toEqual(attachments.slice(1).map(({ name, mimeType }) => ({
          inlineData: { mimeType, data: Buffer.from("content:" + name).toString("base64") },
        })));
      } else {
        expect(image).toEqual({ type: "image_url", image_url: { url: `data:${IMAGE.mimeType};base64,${IMAGE.data}` } });
        expect(media).toEqual([]);
        expect(prompt.text).toContain("Metadata only");
        expect(prompt.text).not.toMatch(/content:clip|content:sound|content:paper/u);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("counts attachment summaries in the prior exchange budget", async () => {
    const { adapter, fetchImpl } = setup();
    const [user, answer] = historyTurn(1, "x".repeat(119_990), "a");
    if (user.kind !== "user") throw new Error("Unexpected test data");
    user.attachments = [{ id: "old", name: "old.pdf", category: "pdf", kind: "document", hostPath: "/old", sizeBytes: 100 }];
    await adapter.sendTurn(turn({ history: [user, answer] }), vi.fn());
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body)).messages).toEqual([{ role: "user", content: "Current question" }]);
  });

  it.each([
    { provider: "custom", language: "en", instruction: "Reply in the user's language." },
    { provider: "gemini", language: "en", instruction: "Reply in the user's language." },
    { provider: "custom", language: "zh-CN", instruction: "请使用用户的语言回复。" },
    { provider: "gemini", language: "zh-CN", instruction: "请使用用户的语言回复。" },
  ] as const)("uses a $language system instruction for $provider", async ({ provider, language, instruction }) => {
    const { adapter, fetchImpl } = setup(provider);
    if (provider === "gemini") fetchImpl.mockResolvedValueOnce(new Response(geminiFrame({
      candidates: [{ content: { parts: [{ text: "Answer" }] }, finishReason: "STOP" }],
    })));
    expect(await adapter.sendTurn({ ...turn(), language }, vi.fn())).toEqual({ state: "completed" });
    const body = String(fetchImpl.mock.calls[0][1]?.body);
    const parsed = JSON.parse(body);
    const system = provider === "gemini" ? parsed.systemInstruction.parts[0].text : parsed.messages[0].content;
    expect(system).toContain(instruction);
    if (language === "en") expect(body).not.toMatch(/\p{Script=Han}/u);
  });
  it("sends Gemini chat history and images to streamGenerateContent and streams thoughts separately", async () => {
    const { adapter, apiKey, fetchImpl } = setup("gemini");
    apiKey.mockResolvedValueOnce(null);
    const first = { candidates: [{ content: { parts: [{ text: "思考", thought: true }, { text: "你" }] } }] };
    const multiline = JSON.stringify(first, null, 2).split("\n").map((line) => `data: ${line}`).join("\r\n");
    fetchImpl.mockResolvedValueOnce(new Response(`${multiline}\r\n\r\n` + geminiFrame({
      candidates: [{ content: { parts: [{ text: "好" }, { text: "。" }] }, finishReason: "STOP" }],
    })));
    const [user, reply] = historyTurn(1);
    if (user.kind !== "user") throw new Error("Unexpected test data");
    const emit = vi.fn();
    expect(await adapter.sendTurn(turn({ images: [IMAGE], history: [{ ...user, images: [IMAGE] }, reply] }), emit))
      .toEqual({ state: "completed" });
    expect(apiKey).toHaveBeenCalledExactlyOnceWith("gemini");
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      `${GEMINI_BASE}/models/gemini%2Fcustom:streamGenerateContent?alt=sse&key=gemini%2Fkey%2B`,
      expect.objectContaining({ redirect: "error", headers: { "content-type": "application/json" } }),
    );
    const image = { inlineData: { mimeType: IMAGE.mimeType, data: IMAGE.data } };
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({ contents: [
      { role: "user", parts: [{ text: "question 1" }, image] },
      { role: "model", parts: [{ text: "reply 1" }] },
      { role: "user", parts: [{ text: "Current question" }, image] },
    ] });
    expect(emit.mock.calls).toEqual([
      [{ kind: "events", upsert: [
        { id: "live:thinking", kind: "thinking", text: "思考", model: "gemini/custom" },
        { id: "live:assistant", kind: "assistant", text: "你", model: "gemini/custom" },
      ] }],
      [{ kind: "events", upsert: [{ id: "live:assistant", kind: "assistant", text: "你好。", model: "gemini/custom" }] }],
    ]);
  });

  it("accepts a clean Gemini EOF with an answer and rejects safety, errors and truncated frames", async () => {
    const { adapter, fetchImpl } = setup("gemini");
    const answer = geminiFrame({ candidates: [{ content: { parts: [{ text: "Answer" }] } }] });
    fetchImpl.mockResolvedValueOnce(new Response(answer));
    expect(await adapter.sendTurn(turn(), vi.fn())).toEqual({ state: "completed" });
    const failedFrames = [
      answer + geminiFrame({ candidates: [{ finishReason: "SAFETY" }] }),
      answer + geminiFrame({ candidates: [{ finishReason: "MAX_TOKENS" }] }),
      answer + geminiFrame({ error: { message: `secret ${KEY}` } }),
      answer + 'data: {"candidates":',
      geminiFrame({ promptFeedback: { blockReason: "SAFETY" } }),
      geminiFrame({ candidates: [{ content: { parts: [{ text: "Only thinking", thought: true }] } }] }),
    ];
    for (const frame of failedFrames) {
      fetchImpl.mockResolvedValueOnce(new Response(frame));
      const result = await adapter.sendTurn(turn(), vi.fn());
      expect(result.state).toBe("failed");
      expect(JSON.stringify(result)).not.toContain(KEY);
    }
  });

  it("posts to the bound endpoint with redirects disabled and streams stable assistant and thinking upserts", async () => {
    const { adapter, fetchImpl, apiKey, getSettings } = setup();
    const payload = encoder.encode(frame({ reasoning_content: "先想", content: "你" }) + frame({ content: "好" }) + frame({}, "stop"));
    const split = payload.indexOf(encoder.encode("你")[0]) + 1;
    fetchImpl.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload.slice(0, split));
        controller.enqueue(payload.slice(split));
        controller.close();
      },
    })));
    const updates: DailyChatAdapterUpdate[] = [];
    expect(await adapter.sendTurn(turn({ images: [IMAGE] }), (update) => updates.push(update))).toEqual({ state: "completed" });
    expect(getSettings).toHaveBeenCalledOnce();
    expect(apiKey).toHaveBeenCalledExactlyOnceWith("openai-compatible");
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(`${BASE}/chat/completions`, expect.objectContaining({
      method: "POST", redirect: "error", signal: expect.any(AbortSignal), headers: expect.objectContaining({ authorization: `Bearer ${KEY}` }),
    }));
    const body = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body));
    expect(body).toEqual({ model: "bound-model", stream: true, messages: [{ role: "user", content: [
      { type: "text", text: "Current question" }, { type: "image_url", image_url: { url: `data:image/png;base64,${IMAGE.data}` } },
    ] }] });
    expect(updates).toEqual([
      { kind: "events", upsert: [
        { id: "live:thinking", kind: "thinking", text: "先想", model: "bound-model" },
        { id: "live:assistant", kind: "assistant", text: "你", model: "bound-model" },
      ] },
      { kind: "events", upsert: [{ id: "live:assistant", kind: "assistant", text: "你好", model: "bound-model" }] },
    ]);
  });

  it("normalizes the endpoint once and falls back to the provider's environment key", async () => {
    const { adapter, apiKey, settings, fetchImpl } = setup();
    apiKey.mockImplementationOnce(async () => {
      settings.customBaseUrl = "https://changed.example.test/v1";
      throw new Error("Unavailable keychain");
    });
    expect(await adapter.sendTurn(turn(), vi.fn())).toEqual({ state: "completed" });
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(`${BASE}/chat/completions`, expect.objectContaining({
      headers: expect.objectContaining({ authorization: "Bearer env-key" }),
    }));
  });

  it("blocks changed or invalid base URLs before reading secrets or sending any context", async () => {
    const { adapter, settings, apiKey, fetchImpl } = setup();
    for (const changed of ["https://second.example.test/v1", `${BASE}?key=sensitive`]) {
      settings.customBaseUrl = changed;
      expect(await adapter.sendTurn(turn({ history: historyTurn(1) }), vi.fn())).toEqual({
        state: "failed", error: "API 地址已变更，为防止对话内容发送到新端点已暂停发送，请新建对话继续。",
      });
    }
    expect(apiKey).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("keeps only 40 prior exchanges, merges retry events, and does not duplicate the current turn", async () => {
    const { adapter, fetchImpl } = setup();
    const firstTry = historyTurn(42);
    const [user, answer] = firstTry;
    if (user.kind !== "user" || answer.kind !== "assistant") throw new Error("Unexpected test data");
    const history: DailyChatTranscriptEntry[] = [
      ...Array.from({ length: 42 }, (_, index) => historyTurn(index)).flat(),
      { ...user, images: [IMAGE] }, answer,
      { ...answer, attempt: 2, events: [{ id: "reply-42", kind: "assistant", text: "short" }] },
      { ...answer, attempt: 2, events: [{ id: "reply-42", kind: "assistant", text: "latest retry" }] },
      ...historyTurn(43),
    ];
    await adapter.sendTurn(turn({ turnId: "turn-43", clientMessageId: "message-43", history }), vi.fn());
    const { messages } = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body));
    expect(messages).toHaveLength(81);
    expect(messages.slice(0, 2)).toEqual([{ role: "user", content: "question 3" }, { role: "assistant", content: "reply 3" }]);
    expect(messages.slice(-3)).toEqual([
      { role: "user", content: [{ type: "text", text: "question 42" }, { type: "image_url", image_url: { url: `data:image/png;base64,${IMAGE.data}` } }] },
      { role: "assistant", content: "latest retry" }, { role: "user", content: "Current question" },
    ]);
    expect(JSON.stringify(messages)).not.toContain("private reasoning");
  });

  it("enforces the character and image budget without splitting a prior exchange or dropping the current message", async () => {
    const { adapter, fetchImpl } = setup();
    const current = "c".repeat(150_000);
    const history = [...historyTurn(0), ...historyTurn(1, "x".repeat(60_000)), ...historyTurn(2, "y".repeat(60_000))];
    const latest = history[4];
    if (latest.kind !== "user") throw new Error("Unexpected test data");
    history[4] = { ...latest, images: [IMAGE] };
    await adapter.sendTurn(turn({ text: current, history }), vi.fn());
    const { messages } = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body));
    expect(messages.map((message: { role: string }) => message.role)).toEqual(["user", "assistant", "user"]);
    expect(messages[0].content[0].text).toBe(latest.text);
    expect(messages[1].content).toBe("reply 2");
    expect(messages[2].content).toBe(current);
  });

  it("stops the selected turn immediately and preserves the reply already emitted", async () => {
    const { adapter, fetchImpl } = setup();
    const cancel = vi.fn();
    fetchImpl.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(encoder.encode(frame({ content: "Partial reply" }))); }, cancel,
    })));
    const updates: DailyChatAdapterUpdate[] = [];
    let firstDelta!: () => void;
    const emitted = new Promise<void>((resolve) => { firstDelta = resolve; });
    const running = adapter.sendTurn(turn(), (event) => { updates.push(event); firstDelta(); });
    await emitted;
    expect(adapter.isRunning()).toBe(true);
    const another = adapter.sendTurn(turn({ turnId: "other" }), vi.fn());
    await adapter.stopTurn("live");
    expect(await running).toEqual({ state: "stopped" });
    expect(await another).toEqual({ state: "completed" });
    expect(updates).toMatchObject([{ kind: "events", upsert: [{ id: "live:assistant", text: "Partial reply" }] }]);
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(fetchImpl.mock.calls[1][1]?.signal?.aborted).toBe(false);
    expect(adapter.isRunning()).toBe(false);
  });

  it("closes a turn blocked on Keychain even when the dependency cannot be cancelled", async () => {
    const { adapter, apiKey, fetchImpl } = setup();
    let releaseKey!: (key: string) => void;
    apiKey.mockImplementationOnce(() => new Promise((resolve) => { releaseKey = resolve; }));
    const running = adapter.sendTurn(turn(), vi.fn());
    await adapter.close();
    expect(await running).toEqual({ state: "stopped" });
    expect(adapter.isRunning()).toBe(false);
    expect(await adapter.sendTurn(turn(), vi.fn())).toEqual({ state: "stopped" });
    releaseKey(KEY);
    await Promise.resolve();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("discards exceptions, response bodies and SSE errors that contain credentials or private URLs", async () => {
    const { adapter, fetchImpl } = setup();
    const sensitive = `Authorization: Bearer ${KEY} https://api.example.test/v1?token=private-query`;
    fetchImpl.mockRejectedValueOnce(new Error(sensitive));
    fetchImpl.mockResolvedValueOnce(new Response(sensitive, { status: 401, statusText: "private-query" }));
    fetchImpl.mockResolvedValueOnce(new Response(`data: ${JSON.stringify({ error: { message: sensitive } })}\n\n`));
    for (let i = 0; i < 3; i++) {
      const result = await adapter.sendTurn(turn(), vi.fn());
      expect(result.state).toBe("failed");
      expect(JSON.stringify(result)).not.toMatch(/Authorization|Bearer|keychain-key|api\.example|private-query/u);
    }
  });

  it("retains streamed text and reports a premature EOF without a completion marker", async () => {
    const { adapter, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(new Response(frame({ content: "Partial response" })));
    const emit = vi.fn();
    expect(await adapter.sendTurn(turn(), emit)).toMatchObject({ state: "failed" });
    expect(emit).toHaveBeenCalledExactlyOnceWith({ kind: "events", upsert: [
      { id: "live:assistant", kind: "assistant", text: "Partial response", model: "bound-model" },
    ] });
  });
});
