import { describe, expect, it } from "vitest";
import { ChatServiceError, chatRequest } from "./chat-http";

const origin = "https://example.test";
const url = `${origin}/messages`;
const service = "Test connector";

describe("chatRequest", () => {
  it("normalizes a timeout after headers arrive and releases the response reader", async () => {
    let response: Response | undefined;
    const fetcher: typeof fetch = async (_input, init) => {
      const signal = init!.signal!;
      response = new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"message":'));
          signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
        },
      }));
      return response;
    };

    const result = chatRequest({ fetch: fetcher, origin, service, timeoutMs: 25 }, url, {});
    await expect(result).rejects.toThrow(new ChatServiceError(`${service} 在 0.025 秒内没有响应。`));
    expect(response?.body?.locked).toBe(false);
  });

  it("normalizes a broken body stream without exposing the underlying error", async () => {
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.error(new TypeError("connection terminated")); },
    }));

    const result = chatRequest({ fetch: async () => response, origin, service }, url, {});
    await expect(result).rejects.toThrow(new ChatServiceError(`连不上 ${service}（网络断了，或者被代理挡住了？）。`));
    expect(response.body?.locked).toBe(false);
  });

  it("keeps the size-limit error and releases the reader after cancelling", async () => {
    const response = new Response("oversized");
    const result = chatRequest({ fetch: async () => response, origin, service, maxBytes: 4 }, url, {});
    await expect(result).rejects.toThrow(new ChatServiceError(`${service} 返回的内容太大。`));
    expect(response.body?.locked).toBe(false);
  });

  it("releases the reader after successfully parsing JSON", async () => {
    const response = Response.json({ id: 1 });
    await expect(chatRequest({ fetch: async () => response, origin, service }, url, {})).resolves.toMatchObject({
      status: 200, body: { id: 1 },
    });
    expect(response.body?.locked).toBe(false);
  });
});
