import { afterEach, describe, expect, it, vi } from "vitest";
import { PluginModelCatalogService } from "./plugin-model-catalog";

const request = { provider: "deepseek" as const, refresh: true };
const response = (data: unknown) => new Response(JSON.stringify({ data }), { headers: { "content-type": "application/json" } });
function fixture(timeoutMs = 100) {
  let key: string | null = "stored-private-key";
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => response([
    { id: "deepseek-chat", name: "Chat", secret: key }, { id: "deepseek-reasoner" },
  ]));
  const apiKey = vi.fn(async () => key);
  const service = new PluginModelCatalogService({ apiKey, fetch, timeoutMs });
  return { service, fetch, apiKey, setKey: (value: string | null) => { key = value; } };
}
afterEach(() => vi.useRealTimers());

describe("PluginModelCatalogService", () => {
  it("notifies open pickers only for changed rows and retains a valid result after an empty refresh", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => response([{ id: "one" }]));
    const onUpdated = vi.fn();
    const service = new PluginModelCatalogService({ apiKey: async () => "private", fetch, onUpdated });
    const first = await service.get(request);
    await service.get(request);
    await service.get({ ...request, refresh: false });
    fetch.mockResolvedValueOnce(response([]));
    expect(await service.get(request)).toMatchObject({ models: first.models, status: "cached", reason: "bad-response" });
    expect(onUpdated).toHaveBeenCalledExactlyOnceWith("deepseek", "https://api.deepseek.com");
    fetch.mockResolvedValueOnce(response([{ id: "two" }]));
    expect((await service.get(request)).models[0].id).toBe("two");
    expect(onUpdated).toHaveBeenCalledTimes(2);
  });

  it("fetches in main with the stored key, returns only ids/labels, and reads cache without fetching", async () => {
    const { service, fetch, apiKey } = fixture();
    const result = await service.get(request);
    expect(result).toMatchObject({ status: "fetched", models: [{ id: "deepseek-chat", label: "Chat" }, { id: "deepseek-reasoner", label: "deepseek-reasoner" }] });
    expect(result.fetchedAt).toMatch(/^\d{4}-/u);
    expect(apiKey).toHaveBeenCalledWith("deepseek");
    expect(fetch).toHaveBeenCalledWith("https://api.deepseek.com/models", expect.objectContaining({ method: "GET", redirect: "error", headers: { authorization: "Bearer stored-private-key" }, signal: expect.any(AbortSignal) }));
    expect(JSON.stringify(result)).not.toContain("stored-private-key");
    expect(await service.get({ ...request, refresh: false })).toEqual({ ...result, status: "cached" });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("does not fetch until authorized, falls back for built-ins, and reports unavailable for custom", async () => {
    const { service, fetch, setKey } = fixture();
    expect(await service.get({ ...request, refresh: false })).toMatchObject({ status: "built-in-fallback", fetchedAt: null });
    expect(await service.get({ provider: "custom", customBaseUrl: "http://100.100.1.1:8000/v1", refresh: false })).toMatchObject({ status: "unavailable" });
    setKey(null);
    expect(await service.get(request)).toMatchObject({ status: "built-in-fallback", problem: "missing-key" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("invalidates on credential replacement or clearing, including changes outside the page", async () => {
    const { service, setKey, fetch } = fixture();
    await service.get(request);
    setKey("replacement-key");
    expect(await service.get({ ...request, refresh: false })).toMatchObject({ status: "built-in-fallback" });
    await service.get(request);
    expect(fetch).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ headers: { authorization: "Bearer replacement-key" } }));
    service.invalidateSecret("deepseek");
    expect(await service.get({ ...request, refresh: false })).toMatchObject({ status: "built-in-fallback" });
    setKey(null);
    expect(await service.get(request)).toMatchObject({ problem: "missing-key" });
  });

  it("normalizes endpoints, isolates providers, and invalidates changed endpoints without fetching", async () => {
    const { service, fetch } = fixture();
    const custom = { provider: "custom" as const, customBaseUrl: "http://100.100.1.1:8000/v1/chat/completions/", refresh: true };
    await service.get(custom);
    expect(fetch).toHaveBeenLastCalledWith("http://100.100.1.1:8000/v1/models", expect.anything());
    expect(await service.get({ ...custom, customBaseUrl: "http://100.100.1.1:8000/v1/", refresh: false })).toMatchObject({ status: "cached" });
    expect(await service.get({ ...request, refresh: false })).toMatchObject({ status: "built-in-fallback" });
    expect(await service.get({ ...custom, customBaseUrl: "http://192.168.1.2/v1", refresh: false })).toMatchObject({ status: "unavailable" });
    expect(await service.get({ ...custom, refresh: false })).toMatchObject({ status: "unavailable" });
    expect(fetch).toHaveBeenCalledOnce();
    expect(await service.get({ ...custom, customBaseUrl: "http://public.example/v1" })).toMatchObject({ problem: "invalid-endpoint" });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("keeps cached results and refresh time on failure without returning raw error text or mutating the request", async () => {
    const { service, fetch } = fixture();
    const first = await service.get(request);
    fetch.mockRejectedValueOnce(new Error("stored-private-key"));
    expect(await service.get(request)).toEqual({ ...first, status: "cached", problem: "request-failed", reason: "network-error" });
    fetch.mockResolvedValueOnce(response([{ id: "only-one" }]));
    expect(await service.get(request)).toMatchObject({ status: "fetched", models: [{ id: "only-one", label: "only-one" }] });
    expect(request).toEqual({ provider: "deepseek", refresh: true });
  });

  it("filters non-chat models, deduplicates and sanitizes fields, and caps list length", async () => {
    const { service, fetch } = fixture();
    const keyLikeId = `sk-${"test".repeat(4)}`;
    fetch.mockResolvedValueOnce(response([
      ...["text-embedding-3-small", "tts-1", "whisper-1", "dall-e-3", "gpt-image-1", "gpt-audio", "bad id", keyLikeId, "stored-private-key"].map((id) => ({ id })),
      { id: "one", name: "stored-<b>private</b>-key" }, { id: "one" }, { id: "two", name: "<b>Two</b>\n", token: "stored-private-key" },
      ...Array.from({ length: 600 }, (_, i) => ({ id: `chat-${i}` })),
    ]));
    const result = await service.get(request);
    expect(result.models).toHaveLength(500);
    expect(result.models.slice(0, 2)).toEqual([{ id: "one", label: "one" }, { id: "two", label: "Two" }]);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toMatch(/stored-private-key|<b>/u);
    expect(serialized).not.toContain(keyLikeId);
  });

  it.each([
    [new Response("redirect", { status: 302 }), "bad-response", 302],
    [new Response("secret", { status: 401 }), "unauthorized", 401],
    [new Response("{}"), "bad-response", undefined],
    [new Response("{broken"), "bad-response", undefined],
    [new Response("x", { headers: { "content-length": "1048577" } }), "bad-response", undefined],
    [new Response("x".repeat(1048577)), "bad-response", undefined],
  ] as const)("retains cache for rejected/oversized/malformed responses %#", async (bad, reason, httpStatus) => {
    const { service, fetch } = fixture();
    const first = await service.get(request);
    fetch.mockResolvedValueOnce(bad);
    expect(await service.get(request)).toEqual({
      ...first,
      status: "cached",
      problem: "request-failed",
      reason,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
    });
  });

  it("bounds the entire fetch and body read, even if the transport ignores abort", async () => {
    vi.useFakeTimers();
    const { service, fetch } = fixture(25);
    fetch.mockImplementationOnce(async () => new Response(new ReadableStream({ start() {} })));
    const pending = service.get(request);
    await vi.advanceTimersByTimeAsync(26);
    expect(await pending).toMatchObject({ status: "built-in-fallback", problem: "request-failed" });
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });

  it("discards in-flight results after key invalidation", async () => {
    const { service, fetch } = fixture();
    let finish!: (value: Response) => void;
    fetch.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const pending = service.get(request);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    service.invalidateSecret("deepseek");
    finish(response([{ id: "obsolete" }]));
    expect(await pending).toMatchObject({ status: "built-in-fallback" });
    expect(await service.get({ ...request, refresh: false })).toMatchObject({ status: "built-in-fallback" });
  });

  it("reports keychain-error instead of missing-key when reading Keychain throws", async () => {
    const { service, apiKey, fetch } = fixture();
    apiKey.mockRejectedValueOnce(new Error("User interaction is not allowed"));
    expect(await service.get(request)).toMatchObject({ status: "built-in-fallback", problem: "keychain-error" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not let a slow old Keychain read replace the cache for a newer endpoint", async () => {
    const { service, apiKey, fetch } = fixture();
    let finish!: (key: string) => void;
    apiKey.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const first = service.get({ provider: "custom", customBaseUrl: "http://192.168.1.1/v1", refresh: true });
    const second = { provider: "custom" as const, customBaseUrl: "http://192.168.1.2/v1", refresh: true };
    await service.get(second);
    finish("stored-private-key");
    await first;
    expect(fetch).toHaveBeenCalledOnce();
    expect(await service.get({ ...second, refresh: false })).toMatchObject({ status: "cached" });
  });
});
