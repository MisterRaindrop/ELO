import { afterEach, describe, expect, it, vi } from "vitest";
import { setMainHttpClient } from "../network/http-client";
import { LatestReleaseService } from "./latest-release";
import type { AgentCliReleaseSource } from "./types";

const HOUR = 60 * 60_000;
const CLAUDE: AgentCliReleaseSource = { kind: "claude" };
const NPM: AgentCliReleaseSource = { kind: "npm", package: "@google/gemini-cli" };
const GITHUB: AgentCliReleaseSource = { kind: "github", repo: "openai/codex", tagPrefix: "rust-v" };
const CURSOR: AgentCliReleaseSource = { kind: "acp-registry", id: "cursor" };
const OTHER_ACP: AgentCliReleaseSource = { kind: "acp-registry", id: "other" };

function setup() {
  let clock = 0;
  const fetchFn = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
  const service = new LatestReleaseService({ fetchFn, now: () => clock });
  return { fetchFn, service, advance: (ms: number) => { clock += ms; } };
}

function deferredResponse() {
  let resolve!: (response: Response) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Response>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.restoreAllMocks();
  setMainHttpClient(null);
});

describe("LatestReleaseService", () => {
  it("requests Claude, scoped npm and GitHub from the defined endpoints", async () => {
    const { service, fetchFn } = setup();
    const timeout = vi.spyOn(AbortSignal, "timeout");
    fetchFn
      .mockResolvedValueOnce(new Response("2.1.42\n"))
      .mockResolvedValueOnce(Response.json({ version: "0.19.2" }))
      .mockResolvedValueOnce(Response.json({ tag_name: "rust-v0.126.0" }));
    await expect(service.getLatest(CLAUDE)).resolves.toEqual({ version: "2.1.42", stale: false });
    await expect(service.getLatest(NPM)).resolves.toEqual({ version: "0.19.2", stale: false });
    await expect(service.getLatest(GITHUB)).resolves.toEqual({ version: "0.126.0", stale: false });
    expect(fetchFn).toHaveBeenNthCalledWith(1,
      "https://storage.googleapis.com/claude-code-dist-86c565f3-f756-42ad-8dfa-d59b1c096819/claude-code-releases/latest",
      expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(fetchFn).toHaveBeenNthCalledWith(2,
      "https://registry.npmjs.org/%40google%2Fgemini-cli/latest", expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(fetchFn).toHaveBeenNthCalledWith(3,
      "https://api.github.com/repos/openai/codex/releases/latest",
      expect.objectContaining({ headers: { Accept: "application/vnd.github+json" } }));
    expect(timeout.mock.calls).toEqual([[10_000], [10_000], [10_000]]);
  });

  it("uses the current app HTTP client when no override is supplied", async () => {
    const service = new LatestReleaseService();
    const fetch = vi.fn(async () => Response.json({ version: "1.2.3" }));
    setMainHttpClient({ fetch, proxySession: () => null });
    await expect(service.getLatest(NPM)).resolves.toEqual({ version: "1.2.3", stale: false });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("exposes timeout failures as stale results", async () => {
    const { service, fetchFn } = setup();
    const timeout = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    fetchFn.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    }));
    const result = service.getLatest(NPM);
    timeout.abort(new DOMException("Timeout", "TimeoutError"));
    await expect(result).resolves.toEqual({ version: null, stale: true });
  });

  it.each([
    [CLAUDE, () => new Response("release: 1.2.3")],
    [NPM, () => Response.json({ version: "1.02.3" })],
    [NPM, () => new Response("not JSON")],
    [GITHUB, () => Response.json({ tag_name: "v0.126.0" })],
    [GITHUB, () => Response.json({ tag_name: "rust-v0.126.0.1" })],
    [CURSOR, () => Response.json({ agents: [{ id: "cursor", version: "release 2026.02.03" }] })],
    [CURSOR, () => Response.json({ agents: null })],
  ] as const)("rejects malformed releases from $0.kind", async (source, response) => {
    const { service, fetchFn } = setup();
    fetchFn.mockResolvedValueOnce(response());
    await expect(service.getLatest(source)).resolves.toEqual({ version: null, stale: true });
  });

  it("merges concurrent requests by key and expires successful entries independently", async () => {
    const { service, fetchFn, advance } = setup();
    const initial = deferredResponse();
    fetchFn.mockReturnValueOnce(initial.promise)
      .mockResolvedValueOnce(Response.json({ tag_name: "rust-v0.126.0" }))
      .mockResolvedValueOnce(Response.json({ version: "0.20.0" }));
    const reads = [service.getLatest(NPM), service.getLatest(NPM, { bypassCooldown: true })];
    expect(fetchFn).toHaveBeenCalledOnce();
    initial.resolve(Response.json({ version: "0.19.9" }));
    expect(await Promise.all(reads)).toEqual(Array(2).fill({ version: "0.19.9", stale: false }));
    advance(10);
    await service.getLatest(GITHUB);
    advance(HOUR - 11);
    await expect(service.getLatest(NPM, { bypassCooldown: true })).resolves.toEqual({ version: "0.19.9", stale: false });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    advance(1);
    await expect(service.getLatest(NPM)).resolves.toEqual({ version: "0.20.0", stale: false });
    await expect(service.getLatest(GITHUB)).resolves.toEqual({ version: "0.126.0", stale: false });
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it("keeps the last known release through HTTP failure, then retries after one hour", async () => {
    const { service, fetchFn, advance } = setup();
    fetchFn.mockResolvedValueOnce(Response.json({ version: "1.2.3" }))
      .mockResolvedValueOnce(new Response("", { status: 503 }))
      .mockResolvedValueOnce(Response.json({ version: "1.2.4" }));
    await service.getLatest(NPM);
    advance(HOUR);
    await expect(service.getLatest(NPM)).resolves.toEqual({ version: "1.2.3", stale: true });
    advance(HOUR - 1);
    await expect(service.getLatest(NPM)).resolves.toEqual({ version: "1.2.3", stale: true });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    advance(1);
    await expect(service.getLatest(NPM)).resolves.toEqual({ version: "1.2.4", stale: false });
  });

  it("clears cooldown on a proxy change, and bypasses it on demand", async () => {
    const { service, fetchFn } = setup();
    fetchFn.mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("bad proxy"))
      .mockResolvedValueOnce(Response.json({ version: "1.2.4" }));
    await expect(service.getLatest(NPM)).resolves.toEqual({ version: null, stale: true });
    await service.getLatest(NPM);
    expect(fetchFn).toHaveBeenCalledOnce();
    service.onProxyChanged();
    await expect(service.getLatest(NPM)).resolves.toEqual({ version: null, stale: true });
    await expect(service.getLatest(NPM, { bypassCooldown: true })).resolves.toEqual({ version: "1.2.4", stale: false });
    service.onProxyChanged();
    await expect(service.getLatest(NPM)).resolves.toEqual({ version: "1.2.4", stale: false });
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it("lets a failed request from the previous proxy settle without starting a new cooldown", async () => {
    const { service, fetchFn } = setup();
    const pending = deferredResponse();
    fetchFn.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(Response.json({ version: "1.2.4" }));
    const oldRoute = service.getLatest(NPM);
    service.onProxyChanged();
    pending.reject(new Error("old route failed"));
    await expect(oldRoute).resolves.toEqual({ version: null, stale: true });
    await expect(service.getLatest(NPM)).resolves.toEqual({ version: "1.2.4", stale: false });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("shares ACP requests and cooldown across IDs, including failures and a missing entry", async () => {
    const { service, fetchFn, advance } = setup();
    fetchFn.mockResolvedValueOnce(Response.json({ agents: [
      { id: "cursor", version: "2026.02.03" }, { id: "other", version: "1.3.4" },
    ] })).mockRejectedValueOnce(new Error("CDN unreachable"))
      .mockResolvedValueOnce(Response.json({ agents: [{ id: "other", version: "1.3.5" }] }));
    await expect(Promise.all([service.getLatest(CURSOR), service.getLatest(OTHER_ACP)])).resolves.toEqual([
      { version: "2026.02.03", stale: false }, { version: "1.3.4", stale: false },
    ]);
    expect(fetchFn).toHaveBeenCalledOnce();
    expect(fetchFn).toHaveBeenCalledWith("https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json", expect.any(Object));
    advance(HOUR);
    await expect(service.getLatest(CURSOR)).resolves.toEqual({ version: "2026.02.03", stale: true });
    await expect(service.getLatest(OTHER_ACP)).resolves.toEqual({ version: "1.3.4", stale: true });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    service.onProxyChanged();
    await expect(service.getLatest(CURSOR)).resolves.toEqual({ version: "2026.02.03", stale: true });
    await expect(service.getLatest(OTHER_ACP)).resolves.toEqual({ version: "1.3.5", stale: false });
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });
});
