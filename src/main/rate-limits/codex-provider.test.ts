import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evaluateQuotaForFailover } from "../provider-accounts/account-failover";
import { createDefaultRateLimitProviders } from "./RateLimitService";
import {
  createCodexRateLimitProvider,
  fetchCodexRateLimitsViaRpc,
  findLatestCodexRateLimits,
  parseCodexBackendUsageResponse,
  parseCodexRateLimitLine,
  parseCodexRpcRateLimits,
  readCodexAuthInfo,
  sanitizeCodexRpcError,
} from "./codex-provider";

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), resolveBinary: vi.fn() }));
vi.mock("node:child_process", async (load) => ({
  ...await load<typeof import("node:child_process")>(), spawn: mocks.spawn,
}));
vi.mock("./utils", async (load) => ({
  ...await load<typeof import("./utils")>(), resolveCliBinary: mocks.resolveBinary,
}));

const now = () => new Date("2026-02-01T00:00:00Z");
const binary = "fixture-codex";
let codexHome: string;
beforeEach(async () => {
  vi.resetAllMocks();
  mocks.resolveBinary.mockResolvedValue(binary);
  codexHome = await mkdtemp(join(tmpdir(), "moshi-codex-"));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  await rm(codexHome, { recursive: true, force: true });
});

function jwt(payload: unknown): string {
  return `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
}

async function writeAuth(data: unknown): Promise<void> {
  await writeFile(join(codexHome, "auth.json"), JSON.stringify(data));
}

async function writeRollout(name: string, content: string, mtime: string): Promise<void> {
  const path = join(codexHome, name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  const modified = new Date(mtime);
  await utimes(path, modified, modified);
}

class RpcProcess extends EventEmitter {
  stdin = Object.assign(new EventEmitter(), { write: vi.fn<(line: string) => void>(), end: vi.fn() });
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  exitCode: number | null = null;
  killed = false;
  kill = vi.fn((signal: string) => { if (signal === "SIGTERM") this.killed = true; });

  messages(): unknown[] {
    return this.stdin.write.mock.calls.map(([line]) => {
      expect(line.endsWith("\n")).toBe(true);
      return JSON.parse(line);
    });
  }

  output(stdout: string): void {
    this.stdout.emit("data", Buffer.from(stdout));
  }

  finish(): void {
    this.exitCode = 1;
    this.emit("close", 1);
  }
}

async function startRpc(signal?: AbortSignal) {
  const child = new RpcProcess();
  mocks.spawn.mockReturnValue(child);
  const env = { HOME: "fixture-home", PATH: "fixture-path", CODEX_HOME: "overridden" };
  const pending = fetchCodexRateLimitsViaRpc({ codexHome, env, signal });
  await vi.waitFor(() => expect(child.stdin.write).toHaveBeenCalledOnce());
  expect(mocks.resolveBinary).toHaveBeenCalledWith("codex", env);
  expect(mocks.spawn).toHaveBeenCalledExactlyOnceWith(binary, [
    "-c", "approval_policy=never", "-c", "features.plugins=false", "app-server",
  ], { stdio: ["pipe", "pipe", "pipe"], env: { ...env, CODEX_HOME: codexHome } });
  expect(child.messages()).toEqual([
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "moshi-hub", version: "1.0.0" } } },
  ]);
  return { child, pending };
}

describe("Codex app-server probe", () => {
  it("waits for the matching initialize response and parses split JSON-RPC quota records", async () => {
    const { child, pending } = await startRpc();
    child.output('\nconsole startup\n{"method":"notice"}\n{"id":77,"result":{}}\n{"jsonrpc":"2.0","id":');
    expect(child.stdin.write).toHaveBeenCalledOnce();
    child.output('1,"result":{}}\n');
    expect(child.messages().slice(1)).toEqual([
      { jsonrpc: "2.0", method: "initialized", params: {} },
      { jsonrpc: "2.0", id: 2, method: "account/rateLimits/read", params: {} },
    ]);
    child.output('{"id":2,"result":{"rateLimits":{"planType":"pro_lite","primary":{"usedPercent":32}}}}\n');
    expect(await pending).toMatchObject({ status: "ok", plan: "Prolite", windows: [{ id: "5h", usedPercent: 32 }] });
    expect(child.stdin.end).toHaveBeenCalledOnce();
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    child.finish();
  });

  it.each([1, 2])("classifies a signed-out error from RPC response %i", async (id) => {
    const { child, pending } = await startRpc();
    if (id === 2) child.output('{"id":1,"result":{}}\n');
    child.output(`{"id":${id},"error":{"message":"Unauthorized fixture-user@example.test"}}\n`);
    expect(await pending).toEqual({ status: "unauthenticated", windows: [], error: "Codex 登录已过期，请重新登录" });
    expect(child.stdin.write).toHaveBeenCalledTimes(id === 1 ? 1 : 3);
    child.finish();
  });

  it.each([
    [{ code: 401 }, "unauthenticated"],
    [{ message: "Signed out" }, "unauthenticated"],
    [{ message: "refresh_token_revoked" }, "unauthenticated"],
    [{ message: "Invalid refresh token" }, "unauthenticated"],
    [{ message: "Failed to refresh: connection to port 4010 timed out" }, "error"],
  ] as const)("distinguishes authentication errors from refresh transport failures (%j)", async (error, status) => {
    const { child, pending } = await startRpc();
    child.output(`${JSON.stringify({ id: 1, error })}\n`);
    expect(await pending).toMatchObject({ status, windows: [] });
    child.finish();
  });

  it.each([
    [false, undefined],
    [true, { status: "unauthenticated", windows: [], error: "Codex 登录已过期，请重新登录" }],
  ])("classifies premature exit according to stderr auth evidence (%s)", async (signedOut, result) => {
    const { child, pending } = await startRpc();
    child.stderr.emit("data", Buffer.from("x".repeat(16_001)));
    child.stderr.emit("data", Buffer.from(signedOut ? "Please sign in again" : "no usable response"));
    child.finish();
    expect(await pending).toEqual(result);
    expect(child.stdin.end).toHaveBeenCalledOnce();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("shuts down the child when a single unterminated output line exceeds the buffer limit", async () => {
    const { child, pending } = await startRpc();
    child.output("x".repeat(512 * 1024 + 1));
    expect(await pending).toEqual({ status: "error", windows: [], error: "Codex RPC 输出超出限制" });
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    child.finish();
  });

  it("rearms the deadline after initialize and kills an unresponsive child", async () => {
    vi.useFakeTimers();
    const { child, pending } = await startRpc();
    await vi.advanceTimersByTimeAsync(9_000);
    child.output('{"id":1,"result":{}}\n');
    await vi.advanceTimersByTimeAsync(9_999);
    expect(child.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ status: "error", windows: [], error: "Codex RPC 请求超时" });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(child.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
  });

  it("skips resolution when already canceled and cleans up an active child on abort", async () => {
    expect(await fetchCodexRateLimitsViaRpc({ codexHome, env: {}, signal: AbortSignal.abort() })).toBeUndefined();
    expect(mocks.resolveBinary).not.toHaveBeenCalled();
    const controller = new AbortController();
    const { child, pending } = await startRpc(controller.signal);
    controller.abort();
    expect(await pending).toBeUndefined();
    expect(child.stdin.end).toHaveBeenCalledOnce();
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    child.finish();
  });

  it("handles a broken write after initialize and a process launch error", async () => {
    const first = await startRpc();
    first.child.stdin.write.mockImplementationOnce(() => { throw new Error("pipe closed"); });
    first.child.output('{"id":1,"result":{}}\n');
    expect(await first.pending).toEqual({ status: "error", windows: [], error: "Codex RPC 写入失败" });
    first.child.finish();

    mocks.spawn.mockClear();
    const second = await startRpc();
    second.child.emit("error", new Error("missing executable"));
    expect(await second.pending).toBeUndefined();
    expect(second.child.stdin.end).toHaveBeenCalledOnce();
    second.child.finish();
  });
});

describe("Codex quota parsing", () => {
  it.each(["unauthenticated", "signedOut", "signed_out", "signed-out"])("honors an explicit %s RPC result", (status) => {
    expect(parseCodexRpcRateLimits({ status, rateLimits: { primary: { usedPercent: 35 } } }))
      .toEqual({ status: "unauthenticated", windows: [] });
  });

  it("combines reset-credit inventory with a spend cap and unlimited credits", () => {
    expect(parseCodexBackendUsageResponse({ irrelevant: true })).toBeUndefined();
    expect(parseCodexBackendUsageResponse({
      plan_type: "enterprise",
      rate_limit: { primary: { used_percent: "2" } },
      spend_control: { individual_limit: { remaining_percent: 22.7, reset_at: 1772323200 } },
      rate_limit_reset_credits: {
        total_earned_count: 8.9,
        credits: [
          null, { status: "AVAILABLE", expires_at: "2026-03-05T00:00:00Z" },
          { status: "available", expiresAt: "2026-03-02T00:00:00Z" },
          { status: "spent", expires_at: "2026-02-02T00:00:00Z" },
          { status: "available", expires_at: "invalid date" },
        ],
      },
      credits: { unlimited: true },
    })).toMatchObject({
      status: "ok", plan: "Enterprise",
      windows: [{ id: "monthly", group: "monthly", usedPercent: 77, resetsAt: "2026-03-01T00:00:00.000Z" }],
      resetCredits: { availableCount: 3, totalEarnedCount: 8, nextExpiresAt: "2026-03-02T00:00:00.000Z" },
      noteEn: "Reset credits: 3 available · Credits: Unlimited",
    });
  });

  it("deduplicates synonymous windows and handles nonstandard window durations in RPC buckets", () => {
    expect(parseCodexRpcRateLimits([])).toBeUndefined();
    expect(parseCodexRpcRateLimits({})).toBeUndefined();
    const parsed = parseCodexRpcRateLimits({
      rate_limits: {
        primary: { windowDurationMins: 301, usedPercent: 17 },
        secondary: { limit_window_seconds: 18_000, used_percent: 90 },
      },
      rate_limits_by_limit_id: {
        invalid: null,
        codex: { plan_type: "edu", primary: { used_percent: 29 } },
        "codex_long&quota": { primary: { window_minutes: 2_880, used_percent: 120 } },
        "codex_audio": {
          primary: { window_minutes: 120, used_percent: 20 },
          secondary: { window_minutes: 37, used_percent: -1 },
        },
      },
    });
    expect(parsed?.plan).toBe("Edu");
    expect(parsed?.windows.map(({ id, usedPercent }) => [id, usedPercent])).toEqual([
      ["5h", 17], ["codex_audio:2h", 20], ["codex_audio:37m", 0], ["codex_long-quota:2d", 100],
    ]);
    expect(parseCodexRpcRateLimits({
      rate_limits: { individual_limit: { remainingPercent: 50 }, credits: { hasCredits: true, balance: "3" } },
    })).toMatchObject({ windows: [{ id: "monthly", usedPercent: 50 }], noteEn: "Credit balance: 3" });
  });

  it("parses per-bucket rollout maps, and tolerates malformed and non-object JSON lines", () => {
    expect(parseCodexRateLimitLine('{"rate_limits":')).toBeUndefined();
    expect(parseCodexRateLimitLine('"rate_limits"')).toBeUndefined();
    expect(parseCodexRateLimitLine(JSON.stringify({
      timestamp: "2026-02-01T00:00:00Z",
      payload: { info: { rateLimitsByLimitId: {
        invalid: { primary: { usedPercent: "4" } },
        streaming: { limit_name: "Streaming", primary: { used_percent: 43, resets_in_seconds: 120 } },
      } } },
    }))).toMatchObject({
      limitId: "streaming", limitName: "Streaming", recordedAt: "2026-02-01T00:00:00.000Z",
      windows: [{ id: "streaming:5h", usedPercent: 43, resetsAt: "2026-02-01T00:02:00.000Z" }],
    });
  });

  it("redacts and truncates RPC diagnostics without splitting emoji", () => {
    expect(sanitizeCodexRpcError("\u001b[0m\u0000")).toBe("Codex RPC 返回错误");
    const cleaned = sanitizeCodexRpcError(`\x1b[32mfixture@example.test\x1b[0m ${"t".repeat(35)} ${"🧪".repeat(150)}`);
    expect(cleaned.startsWith("[email] [redacted] 🧪")).toBe(true);
    expect(cleaned.endsWith("…")).toBe(true);
    expect(Array.from(cleaned)).toHaveLength(120);
  });

  it("uses mtime for timestamp-free records and omits stale buckets and overly deep files", async () => {
    const rate = (id: string, used: number) => ({ limit_id: id, primary: { used_percent: used } });
    await writeRollout("sessions/rollout-main.jsonl", JSON.stringify({
      timestamp: "2026-02-01T00:00:00Z",
      rate_limits_by_limit_id: { b: rate("b", 11), codex: rate("codex", 21), a: rate("a", 31) },
    }), "2026-02-01T00:00:02Z");
    for (const fixture of [
      { name: "sessions/rollout-recent.jsonl", rate: rate("recent", 41), modified: "2026-01-31" },
      { name: "archived_sessions/rollout-stale.jsonl", rate: rate("stale", 51), modified: "2026-01-01" },
      { name: "sessions/1/2/3/4/5/6/rollout-too-deep.jsonl", rate: rate("nested", 61), modified: "2026-02-01" },
    ]) {
      await writeRollout(fixture.name, JSON.stringify({ rate_limits: fixture.rate }), fixture.modified);
    }
    await writeRollout("sessions/rollout-empty.jsonl", "", "2026-02-01T00:00:03Z");
    const result = await findLatestCodexRateLimits(codexHome);
    expect(result.foundFiles).toBe(4);
    expect(result.latest?.windows.map(({ id, usedPercent }) => [id, usedPercent])).toEqual([
      ["5h", 21], ["a:5h", 31], ["b:5h", 11], ["recent:5h", 41],
    ]);
  });
});

describe("Codex auth and fallback", () => {
  it("reads a top-level JWT plan with refresh-only auth and ignores invalid claim data", async () => {
    await writeAuth({ tokens: { id_token: jwt({ plan_type: "free" }), refresh_token: " fixture-refresh ", account_id: "fixture-account" } });
    expect(await readCodexAuthInfo(codexHome)).toEqual({ authenticated: true, plan: "Free" });
    for (const id_token of ["invalid", "header.@@@.signature", jwt([])]) {
      await writeAuth({ tokens: { id_token } });
      expect(await readCodexAuthInfo(codexHome)).toEqual({ authenticated: true });
    }
    await writeAuth([]);
    expect(await readCodexAuthInfo(codexHome)).toEqual({ authenticated: false });
  });

  it("reads only local rollout quota by default, even when Codex and OAuth credentials are present", async () => {
    await writeAuth({ plan_type: "team", tokens: { access_token: "fixture-access" } });
    await writeRollout("sessions/rollout-active.jsonl", JSON.stringify({
      timestamp: "2026-02-01T00:00:00Z",
      rate_limits: { primary: { used_percent: 48, resets_at: "2026-02-01T04:00:00Z" } },
    }), "2026-02-01T00:00:00Z");
    const fetchFn = vi.fn();
    vi.stubGlobal("fetch", fetchFn);
    const provider = createCodexRateLimitProvider({ now, env: () => ({ CODEX_HOME: codexHome }) });
    const snapshot = await provider.fetch();
    expect(snapshot).toMatchObject({ status: "ok", windows: [{ id: "5h", usedPercent: 48 }] });
    expect(snapshot).not.toHaveProperty("plan");
    expect(mocks.resolveBinary).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("uses the injected RPC probe and preserves RPC quota notes without local auth", async () => {
    const rpc = parseCodexRpcRateLimits({
      rateLimits: { planType: "pro", primary: { usedPercent: 33 }, credits: { unlimited: true } },
      rateLimitResetCredits: { availableCount: 2 },
    });
    const fetchFn = vi.fn();
    vi.stubGlobal("fetch", fetchFn);
    const readViaRpc = vi.fn().mockResolvedValue(rpc);
    const env = vi.fn(() => ({ CODEX_HOME: codexHome }));
    const provider = createCodexRateLimitProvider({ now, env, readViaRpc });
    expect(await provider.fetch({ accountId: "team" })).toMatchObject({
      status: "ok", plan: "Pro", windows: [{ id: "5h", usedPercent: 33 }],
      rateLimitResetCredits: { availableCount: 2, supportsConsume: false },
      note: "重置额度：2 次可用 · 扩展积分：无限", noteEn: "Reset credits: 2 available · Credits: Unlimited",
    });
    expect(env).toHaveBeenCalledExactlyOnceWith("team");
    expect(readViaRpc).toHaveBeenCalledExactlyOnceWith({ codexHome, env: { CODEX_HOME: codexHome }, signal: undefined });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("uses the installed app-server in ELO’s default provider set", async () => {
    const child = new RpcProcess();
    mocks.spawn.mockReturnValue(child);
    const providers = createDefaultRateLimitProviders({ now, env: () => ({ CODEX_HOME: codexHome }) });
    const pending = providers.find(({ id }) => id === "codex")!.fetch();
    await vi.waitFor(() => expect(child.stdin.write).toHaveBeenCalledOnce());
    child.output('{"id":1,"result":{}}\n');
    child.output('{"id":2,"result":{"rateLimits":{"primary":{"usedPercent":17}}}}\n');
    expect(await pending).toMatchObject({ status: "ok", windows: [{ id: "5h", usedPercent: 17 }] });
    expect(mocks.spawn).toHaveBeenCalledExactlyOnceWith(binary, expect.arrayContaining(["app-server"]),
      expect.objectContaining({ env: { CODEX_HOME: codexHome } }));
  });

  it("exposes known and unknown credit counts even when the account has no quota windows", async () => {
    await writeAuth({ plan_type: "pro", tokens: { refresh_token: "fixture-refresh" } });
    for (const availableCount of [0, null]) {
      const rpc = parseCodexRpcRateLimits({ rateLimitResetCredits: { availableCount } });
      const provider = createCodexRateLimitProvider({
        now, codexHome, env: () => ({}), readViaRpc: async () => rpc,
      });
      expect(await provider.fetch()).toMatchObject({
        status: "unavailable", windows: [], rateLimitResetCredits: { availableCount, supportsConsume: false },
      });
    }
  });

  it("preserves an RPC sign-in error when all local windows have reset", async () => {
    await writeRollout("sessions/rollout-expired.jsonl", JSON.stringify({
      rate_limits: { primary: { used_percent: 99, resets_at: "2026-01-31T23:00:00Z" } },
    }), "2026-01-31T22:00:00Z");
    const readViaRpc = vi.fn().mockResolvedValue({ status: "unauthenticated", windows: [] });
    expect(await createCodexRateLimitProvider({ now, codexHome, env: () => ({}), readViaRpc }).fetch())
      .toMatchObject({ status: "unauthenticated", updatedAt: now().toISOString(), windows: [] });
  });

  it("rejects a signed-out account for failover even with an unexpired rollout", async () => {
    await writeRollout("sessions/rollout-active.jsonl", JSON.stringify({
      timestamp: "2026-01-31T23:00:00Z",
      rate_limits: { plan_type: "pro", primary: { used_percent: 35, resets_at: "2026-02-01T04:00:00Z" } },
    }), "2026-01-31T23:00:00Z");
    const child = new RpcProcess();
    mocks.spawn.mockReturnValue(child);
    const provider = createCodexRateLimitProvider({ now, codexHome, env: () => ({}), probeLocalCli: true });
    const pending = provider.fetch();
    await vi.waitFor(() => expect(child.stdin.write).toHaveBeenCalledOnce());
    child.output('{"id":1,"result":{}}\n{"id":2,"error":{"message":"Not logged in"}}\n');
    const snapshot = await pending;
    child.finish();
    expect(snapshot).toEqual({
      provider: "codex", status: "unauthenticated", windows: [], updatedAt: now().toISOString(),
      error: "Codex 登录已过期，请重新登录",
    });
    expect(evaluateQuotaForFailover(snapshot)).toEqual({ eligible: false });
  });

  it.each(["missing binary", "transport error", "timeout"])("falls back to a rollout after an RPC %s", async (failure) => {
    await writeRollout("sessions/rollout-active.jsonl", JSON.stringify({
      timestamp: "2026-02-01T00:00:00Z",
      rate_limits: { primary: { used_percent: 48, resets_at: "2026-02-01T04:00:00Z" } },
    }), "2026-02-01T00:00:00Z");
    const readViaRpc = vi.fn(async () => {
      if (failure === "transport error") throw new Error("RPC unavailable");
      if (failure === "timeout") return { status: "error" as const, windows: [], error: "Codex RPC 请求超时" };
      return undefined;
    });
    const provider = createCodexRateLimitProvider({ codexHome, now, env: () => ({}), readViaRpc });
    expect(await provider.fetch()).toMatchObject({ status: "ok", windows: [{ id: "5h", usedPercent: 48 }] });
    expect(readViaRpc).toHaveBeenCalledOnce();
  });
});
