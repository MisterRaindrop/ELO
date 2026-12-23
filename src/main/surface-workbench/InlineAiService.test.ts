import { afterEach, describe, expect, it, vi } from "vitest";
import { INLINE_AI_PROVIDERS } from "../../shared/code-editor-settings";
import { setAiHttpClient, setMainHttpClient } from "../network/http-client";
import { InlineAiService } from "./InlineAiService";
import type { InlineAiRunRequest } from "../../shared/surface-workbench";

afterEach(() => {
  setAiHttpClient(null);
  setMainHttpClient(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const runRequest: InlineAiRunRequest = {
  provider: "openai", model: "test-model", baseUrl: "https://provider.example/v1", requestId: "stream-test", mode: "edit",
  instruction: "Edit", filePath: "/repo/a.ts", language: "typescript",
  startLine: 1, endLine: 1, selectedCode: "old();",
};

describe("Inline AI request lifetime", () => {
  it.each(["cancel", "dispose", "replace"] as const)("honors %s while the Keychain read is pending", async (action) => {
    let resolveKey!: (key: string) => void;
    const get = vi.fn().mockImplementationOnce(() => new Promise<string>(resolve => { resolveKey = resolve; })).mockResolvedValue("key");
    const emit = vi.fn();
    const ai = new InlineAiService({ get, set: vi.fn(), clear: vi.fn() }, emit);
    const fetch = vi.fn(async () => new Response('data: {"choices":[{"delta":{"content":"new();"}}]}\n\ndata: [DONE]\n\n'));
    setAiHttpClient({ fetch, proxySession: () => null });
    try {
      const first = ai.run(runRequest);
      if (action === "dispose") ai.dispose();
      else if (action === "cancel") ai.cancel(runRequest.requestId);
      else await ai.run(runRequest);
      resolveKey("old-key");
      expect(await first).toEqual({ started: false });
      if (action === "replace") {
        await vi.waitFor(() => expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: "ai-done", editedCode: "new();" })));
        expect(fetch).toHaveBeenCalledOnce();
      } else {
        expect(fetch).not.toHaveBeenCalled();
        expect(emit).not.toHaveBeenCalled();
      }
    } finally { ai.dispose(); }
  });

  it.each(INLINE_AI_PROVIDERS)("cancels %s's reader after its terminal SSE event without waiting for EOF", async provider => {
    const cancel = vi.fn();
    const terminal = provider === "claude" ? '{"type":"message_stop"}' : "[DONE]";
    const chunk = { type: "content_block_delta", delta: { text: "```ts\nnew();\n```" },
      choices: [{ delta: { content: "```ts\nnew();\n```" } }], candidates: [{ content: { parts: [{ text: "```ts\nnew();\n```" }] } }] };
    const body = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\r\n\r\ndata: ${terminal}\r\n\r\n`));
    }, cancel });
    setAiHttpClient({ fetch: async () => new Response(body), proxySession: () => null });
    const emit = vi.fn(), ai = service(emit);
    try {
      await ai.run({ ...runRequest, provider });
      await vi.waitFor(() => expect(emit).toHaveBeenCalledWith({ type: "ai-done", requestId: runRequest.requestId, fullText: "```ts\nnew();\n```", editedCode: "new();" }));
      expect(cancel).toHaveBeenCalledOnce();
    } finally { ai.dispose(); }
  });

  it.each(INLINE_AI_PROVIDERS)("reports %s stream errors instead of offering a partial edit", async provider => {
    const chunk = { type: "content_block_delta", delta: { text: "partial" }, choices: [{ delta: { content: "partial" } }], candidates: [{ content: { parts: [{ text: "partial" }] } }] };
    setAiHttpClient({ fetch: async () => new Response(`data: ${JSON.stringify(chunk)}\n\ndata: {"type":"error","error":{"message":"Upstream overloaded"}}\n\n`), proxySession: () => null });
    const emit = vi.fn(), ai = service(emit);
    try {
      await ai.run({ ...runRequest, provider });
      await vi.waitFor(() => expect(emit).toHaveBeenCalledWith({ type: "ai-error", requestId: runRequest.requestId, error: "Upstream overloaded" }));
      expect(emit.mock.calls.some(([event]) => event.type === "ai-done")).toBe(false);
    } finally { ai.dispose(); }
  });

  it.each(["cancel", "timeout"] as const)("releases a stalled response body on %s", async action => {
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    setAiHttpClient({ fetch: async () => new Response(body), proxySession: () => null });
    const emit = vi.fn(), ai = service(emit);
    try {
      await ai.run(runRequest);
      await Promise.resolve();
      if (action === "cancel") ai.cancel(runRequest.requestId);
      else deadline.abort(new DOMException("Generation timed out", "TimeoutError"));
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
      if (action === "timeout") {
        await vi.waitFor(() => expect(emit).toHaveBeenCalledWith({ type: "ai-error", requestId: runRequest.requestId, error: "Generation timed out" }));
      }
      expect(emit.mock.calls.some(([event]) => event.type === "ai-done")).toBe(false);
    } finally { ai.dispose(); }
  });

  it.each([
    ["openai", '{"choices":[{"finish_reason":"length"}]}', "length"],
    ["claude", '{"type":"message_delta","delta":{"stop_reason":"max_tokens"}}', "max_tokens"],
    ["gemini", '{"candidates":[{"finishReason":"MAX_TOKENS"}]}', "MAX_TOKENS"],
    ["custom", '{"choices":[{"delta":{"content":"partial"}}]}', "ended before"],
  ] as const)("rejects truncated %s output", async (provider, data, reason) => {
    setAiHttpClient({ fetch: async () => new Response(`data: ${data}\n\n`), proxySession: () => null });
    const emit = vi.fn(), ai = service(emit);
    try {
      await ai.run({ ...runRequest, provider });
      await vi.waitFor(() => expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: "ai-error", error: expect.stringContaining(reason) })));
      expect(emit.mock.calls.some(([event]) => event.type === "ai-done")).toBe(false);
    } finally { ai.dispose(); }
  });

  it.each(INLINE_AI_PROVIDERS)("bounds %s commit generation and response body reads with a deadline", async provider => {
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    let signal: AbortSignal | null | undefined;
    setAiHttpClient({ fetch: async (_url, init) => {
      signal = init?.signal;
      return new Response(new ReadableStream({ start(controller) {
        signal?.addEventListener("abort", () => controller.error(signal?.reason), { once: true });
      } }));
    }, proxySession: () => null });
    const ai = service();
    try {
      const result = ai.generateCommitMessage({ provider, model: "test", baseUrl: "https://provider.example/v1", diffText: "+test" });
      const rejected = expect(result).rejects.toThrow("Generation timed out");
      await vi.waitFor(() => expect(signal).toBe(deadline.signal));
      deadline.abort(new DOMException("Generation timed out", "TimeoutError"));
      await rejected;
    } finally { ai.dispose(); }
  });
});

function service(emit = vi.fn()) {
  return new InlineAiService({
    get: async () => "test-api-key",
    set: async () => undefined,
    clear: async () => undefined,
  }, emit);
}

describe("Inline AI proxy routing", () => {
  it.each(INLINE_AI_PROVIDERS)("uses the AI client for every %s operation with a separate App client", async (provider) => {
    const appFetch = vi.fn(async (): Promise<Response> => { throw new Error("App proxy used for AI"); });
    const nodeFetch = vi.fn(async (): Promise<Response> => { throw new Error("Node fetch bypassed proxy settings"); });
    const aiFetch = vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      if (body.stream || url.includes(":streamGenerateContent")) {
        return new Response(`data: ${JSON.stringify({
          type: "content_block_delta", delta: { text: "OK" },
          choices: [{ delta: { content: "OK" } }],
          candidates: [{ content: { parts: [{ text: "OK" }] } }],
        })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      }
      return Response.json({
        data: [{ id: "test-model" }], models: [{ name: "models/test-model" }],
        choices: [{ message: { content: "feat: test" } }],
        content: [{ text: "feat: test" }],
        candidates: [{ content: { parts: [{ text: "feat: test" }] } }],
      });
    });
    setMainHttpClient({ fetch: appFetch, proxySession: () => null });
    setAiHttpClient({ fetch: aiFetch, proxySession: () => null });
    vi.stubGlobal("fetch", nodeFetch);

    const emit = vi.fn();
    const ai = service(emit);
    const request = { provider, model: "test-model", baseUrl: "https://provider.example/v1" };
    try {
      expect(await ai.testConnection(request)).toMatchObject({ ok: true, model: "test-model" });
      expect(await ai.listModels(request)).toEqual({ models: ["test-model"] });
      expect(await ai.generateCommitMessage({ ...request, diffText: "+test" })).toBe("feat: test");
      expect(await ai.run({
        ...request, requestId: "proxy-test", mode: "ask", instruction: "Explain",
        filePath: "/project/test.ts", language: "typescript", startLine: 1, endLine: 1,
        selectedCode: "const value = 1;",
      })).toEqual({ started: true });
      await vi.waitFor(() => expect(emit).toHaveBeenCalledWith({
        type: "ai-done", requestId: "proxy-test", fullText: "OK",
      }));
      expect(aiFetch).toHaveBeenCalledTimes(4);
      expect(appFetch).not.toHaveBeenCalled();
      expect(nodeFetch).not.toHaveBeenCalled();
    } finally {
      ai.dispose();
    }
  });

  it("uses the App client fallback when no dedicated AI client is installed", async () => {
    const appFetch = vi.fn(async () => Response.json({ data: [{ id: "fallback-model" }] }));
    setMainHttpClient({ fetch: appFetch, proxySession: () => null });
    const ai = service();
    try {
      expect(await ai.listModels({ provider: "openai" })).toEqual({ models: ["fallback-model"] });
      expect(appFetch).toHaveBeenCalledOnce();
    } finally {
      ai.dispose();
    }
  });
});
