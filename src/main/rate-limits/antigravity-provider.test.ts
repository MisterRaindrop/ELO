import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ANTIGRAVITY_USAGE_ARGS,
  ANTIGRAVITY_USAGE_TIMEOUT_MS,
  ANTIGRAVITY_VERSION_TIMEOUT_MS,
  createAntigravityRateLimitProvider,
  hasReachedAppVersion,
  parseAntigravityQuota,
  parseAntigravityUsageStdout,
  parseCliVersion,
  resetUnsupportedAntigravityRuntimes,
  type AntigravityCommandResult,
} from "./antigravity-provider";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn }));

const program = "/fixture/bin/agy";
const env = { HOME: "/fixture/home", PATH: "/fixture/bin", AGY_CLI_DISABLE_AUTO_UPDATE: "false" };
const now = () => new Date("2026-01-01T00:00:00Z");
const ok = (stdout: string): AntigravityCommandResult => ({ code: 0, stdout, stderr: "" });

function usage(groups: unknown[], description?: string): string {
  return JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups, description } } });
}

const groups = [{
  name: "Gemini Models",
  buckets: [{ id: "gemini", remaining_fraction: 0.25, window: "weekly", reset_time: "2026-01-08T00:00:00Z" }],
}];
const version = { code: 0, stdout: "\n", stderr: "agy v1.1.11+desktop" };

function injectedProvider(result: AntigravityCommandResult) {
  const runCommand = vi.fn().mockResolvedValueOnce(version).mockResolvedValueOnce(result);
  const resolveCommand = vi.fn().mockResolvedValue(program);
  return {
    runCommand,
    resolveCommand,
    provider: createAntigravityRateLimitProvider({ runCommand, resolveCommand, env: () => env, now }),
  };
}

class CliProcess extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  exitCode: number | null = null;
  killed = false;
  kill = vi.fn((signal: string) => { if (signal === "SIGTERM") this.killed = true; });

  exit(code: number): void {
    this.exitCode = code;
    this.emit("close", code, null);
  }
}

function spawnedProvider() {
  const versionChild = new CliProcess();
  const usageChild = new CliProcess();
  spawn.mockReturnValueOnce(versionChild).mockReturnValueOnce(usageChild);
  const provider = createAntigravityRateLimitProvider({ resolveCommand: async () => program, env: () => env, now });
  return { provider, versionChild, usageChild };
}

async function startUsage(versionChild: CliProcess): Promise<void> {
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
  versionChild.stdout.emit("data", Buffer.from("agy "));
  versionChild.stdout.emit("data", Buffer.from("1.1.11\n"));
  versionChild.exit(0);
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
  expect(spawn).toHaveBeenNthCalledWith(2, program, ANTIGRAVITY_USAGE_ARGS, {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  resetUnsupportedAntigravityRuntimes();
});
afterEach(() => vi.useRealTimers());

describe("Antigravity usage protocol", () => {
  it("distinguishes a released CLI from earlier prereleases and compares long numeric identifiers", () => {
    expect(parseCliVersion("agy v1.1.11-rc.2+build")).toBe("1.1.11-rc.2+build");
    expect(parseCliVersion("agy 1.1.11.4")).toBeNull();
    expect(parseCliVersion(null)).toBeNull();
    expect(hasReachedAppVersion("invalid", "1.1.11")).toBe(false);
    expect(hasReachedAppVersion("1.1.11-rc.2", "1.1.11")).toBe(false);
    expect(hasReachedAppVersion("1.1.11", "1.1.11-rc.2")).toBe(true);
    expect(hasReachedAppVersion("1.1.11-rc", "1.1.11-rc.1")).toBe(false);
    expect(hasReachedAppVersion("1.1.11-rc.1", "1.1.11-rc")).toBe(true);
    expect(hasReachedAppVersion("1.1.11-1", "1.1.11-rc")).toBe(false);
    expect(hasReachedAppVersion("1.1.11-rc", "1.1.11-1")).toBe(true);
    expect(hasReachedAppVersion("9007199254740993.0.0", "9007199254740992.0.0")).toBe(true);
  });

  it("skips malformed and unrelated envelopes, preserves colliding group names, and omits unmetered pools", () => {
    const stdout = [
      "startup log", "{invalid", '{"status":"SUCCESS","command":{"name":"help"}}',
      '{"status":"SUCCESS","command":{"name":"usage","data":{}}}',
      usage([{ name: "broken", buckets: [] }]),
      usage([
        null, { name: "   " }, { name: "Missing buckets" },
        { name: "Gemini Models", buckets: [
          { id: "flash", name: "Flash limit remaining", remaining_fraction: 1.3 },
          { id: "pro", name: "Pro limit remaining", remaining_fraction: -0.3 },
          { id: "disabled", remaining_fraction: 0, disabled: true },
          { id: "bad", remaining_fraction: "0.4" },
          { remaining_fraction: 0.8 },
        ] },
        { name: "Gemini", buckets: [{ id: "weekly", window: "weekly", remaining_fraction: 0.5 }] },
      ], " Pro "),
    ].join("\n");
    const reading = parseAntigravityUsageStdout(stdout);
    expect(reading?.description).toBe("Pro");
    expect(reading?.windows.map(({ id, labelEn, group, usedPercent }) => ({ id, labelEn, group, usedPercent }))).toEqual([
      { id: "flash", labelEn: "Gemini Models Flash", group: "Gemini Models", usedPercent: 0 },
      { id: "pro", labelEn: "Gemini Models Pro", group: "Gemini Models", usedPercent: 100 },
      { id: "weekly", labelEn: "Gemini 7d", group: "Gemini", usedPercent: 50 },
    ]);
  });

  it("normalizes prebuilt adapter windows and falls back to family aliases when they are unusable", () => {
    expect(parseAntigravityQuota(null)).toEqual({ windows: [] });
    expect(parseAntigravityQuota({
      plan: " Enterprise ",
      windows: [null, { id: "bad" }, { id: "bad", label: "Bad", detailLabel: "Bad", usedPercent: Infinity }, {
        id: "custom", label: "自定义", labelEn: "Custom", detailLabel: "额度", detailLabelEn: "Quota",
        remaining_percent: 42.8, resets_at: 1767225600, group: "gemini",
      }],
    })).toEqual({
      plan: "Enterprise",
      windows: [{
        id: "custom", label: "自定义", labelEn: "Custom", detailLabel: "额度", detailLabelEn: "Quota",
        usedPercent: 57, resetsAt: "2026-01-01T00:00:00.000Z", group: "gemini",
      }],
    });
    expect(parseAntigravityQuota({
      windows: [{ id: "bad" }],
      gemini: { primary: { used_percent: -5 }, seven_day: { remainingPercent: -1 } },
      claude_gpt: { five_hour: { usedPercent: 42 }, secondary: { usedPercent: 13 } },
    }).windows.map(({ id, usedPercent }) => [id, usedPercent])).toEqual([
      ["gemini-5h", 0], ["gemini-weekly", 100], ["claude-gpt-5h", 42], ["claude-gpt-weekly", 13],
    ]);
  });
});

describe("Antigravity provider", () => {
  it.each([
    ["Google AI Enterprise", "Enterprise"],
    ["Google AI Pro", "Pro"],
    ["Free tier", "Free"],
    ["New tier", undefined],
  ])("probes the installed version before reading quota for %s", async (description, plan) => {
    const { provider, runCommand, resolveCommand } = injectedProvider(ok(usage(groups, description)));
    const { signal } = new AbortController();
    const snapshot = await provider.fetch({ signal });
    const probeEnv = { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
    expect(resolveCommand).toHaveBeenCalledExactlyOnceWith(probeEnv);
    expect(runCommand.mock.calls).toEqual([
      [{ program, args: ["--version"], env: probeEnv, timeoutMs: ANTIGRAVITY_VERSION_TIMEOUT_MS, signal }],
      [{ program, args: ANTIGRAVITY_USAGE_ARGS, env: probeEnv, timeoutMs: ANTIGRAVITY_USAGE_TIMEOUT_MS, signal }],
    ]);
    expect(snapshot).toMatchObject({
      status: "ok", provider: "antigravity", updatedAt: now().toISOString(),
      windows: [{ id: "gemini", usedPercent: 75, resetsAt: "2026-01-08T00:00:00.000Z" }],
    });
    expect(snapshot.plan).toBe(plan);
  });

  it.each([
    ["401", '{"error_code":401}', "unauthenticated", "未登录 Antigravity"],
    ["403", '{"status":"permission_denied"}', "unavailable", "暂无可用配额权限"],
    ["429", '{"status":"resource_exhausted"}', "error", "HTTP 429"],
    ["503", '{"error_code":503}', "error", "服务暂时不可用"],
    ["signed-out prose", "Please sign in to Antigravity", "unauthenticated", "未登录 Antigravity"],
    ["unknown code", '{"error_code":400}', "error", "(exit 2)"],
  ])("maps %s CLI failures without exposing stderr", async (_, output, status, error) => {
    const { provider } = injectedProvider({
      code: 2, stdout: "", stderr: `AGY_ERROR:unstructured\nAGY_ERROR:{malformed\nAGY_ERROR:${output}\nuser@example.test`,
    });
    const result = await provider.fetch();
    expect(result).toMatchObject({ status, windows: [], error: expect.stringContaining(error) });
    expect(result.error).not.toContain("user@example.test");
  });

  it("redacts print-mode error envelopes and bounds the error message", async () => {
    const sensitive = "s".repeat(40);
    const error = `\x1b[31mDevice user@example.test failed ${sensitive}\x1b[0m\n${"details ".repeat(30)}`;
    const { provider } = injectedProvider(ok(JSON.stringify({ status: "ERROR", error })));
    const result = await provider.fetch();
    expect(result).toMatchObject({
      status: "error", error: expect.stringMatching(/^Antigravity CLI 报错: Device \[email\] failed \[redacted\] details .*…$/u),
    });
    expect(Array.from(result.error?.split("报错: ")[1] ?? "")).toHaveLength(160);
  });

  it("reports an explicitly empty usage envelope as unavailable", async () => {
    const { provider } = injectedProvider(ok(usage([])));
    expect(await provider.fetch()).toMatchObject({
      status: "unavailable", windows: [], error: "Antigravity 未返回该账号的配额池",
    });
  });

  it("stops at an unreadable version and latches an unsupported model turn for a valid version", async () => {
    const unreadable = injectedProvider(ok(usage(groups)));
    unreadable.runCommand.mockReset().mockResolvedValue({ ...version, timedOut: true });
    expect(await unreadable.provider.fetch()).toMatchObject({
      status: "unavailable", error: expect.stringContaining("无法读取 agy CLI 版本"),
    });
    expect(unreadable.runCommand).toHaveBeenCalledTimes(1);

    const billed = injectedProvider(ok('{"conversation_id":"fixture-turn"}'));
    expect(await billed.provider.fetch()).toMatchObject({ status: "unavailable", error: expect.stringContaining("普通对话") });
    expect(await billed.provider.fetch()).toMatchObject({ status: "unavailable", error: expect.stringContaining("不支持 /usage") });
    expect(billed.runCommand).toHaveBeenCalledTimes(2);
  });

  it("uses the adapter first and exposes an adapter error without probing the CLI", async () => {
    const resolveCommand = vi.fn();
    const readQuota = vi.fn()
      .mockResolvedValueOnce({ plan: "Adapter", gemini: { fiveHour: { usedPercent: 21 } } })
      .mockRejectedValueOnce(new Error("adapter offline"))
      .mockRejectedValueOnce(null);
    const provider = createAntigravityRateLimitProvider({ readQuota, resolveCommand, now });
    const { signal } = new AbortController();
    expect(await provider.fetch({ signal })).toMatchObject({ status: "ok", plan: "Adapter", windows: [{ usedPercent: 21 }] });
    expect(readQuota).toHaveBeenCalledWith({ signal });
    expect(await provider.fetch()).toMatchObject({ status: "error", error: "adapter offline" });
    expect(await provider.fetch()).toMatchObject({ status: "error", error: "读取 Antigravity 额度失败" });
    expect(resolveCommand).not.toHaveBeenCalled();
  });

  it("handles failed legacy installation detection and a rejected binary resolver", async () => {
    const detectInstalled = vi.fn().mockRejectedValue(new Error("missing"));
    const missing = { status: "unavailable", windows: [], error: "未检测到 Antigravity CLI (agy)" };
    expect(await createAntigravityRateLimitProvider({ detectInstalled }).fetch()).toMatchObject(missing);
    expect(detectInstalled).toHaveBeenCalledOnce();
    const resolveCommand = vi.fn().mockRejectedValue(new Error("missing"));
    expect(await createAntigravityRateLimitProvider({ resolveCommand, env: () => env }).fetch()).toMatchObject(missing);
    expect(spawn).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")("finds agy in the isolated home when the executable is outside PATH", async () => {
    const home = await mkdtemp(join(tmpdir(), "moshi-agy-"));
    try {
      const bin = join(home, ".antigravity", "bin");
      await mkdir(bin, { recursive: true });
      const executable = join(bin, "agy");
      await writeFile(executable, "");
      await chmod(executable, 0o700);
      const runCommand = vi.fn().mockResolvedValueOnce(version).mockResolvedValueOnce(ok(usage(groups)));
      const provider = createAntigravityRateLimitProvider({ runCommand, env: () => ({ HOME: home, PATH: bin + "-missing" }) });
      expect(await provider.fetch()).toMatchObject({ status: "ok", windows: [{ id: "gemini" }] });
      expect(runCommand).toHaveBeenNthCalledWith(1, expect.objectContaining({ program: executable, args: ["--version"] }));
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("assembles child output across chunks and resolves on successful exit", async () => {
    const { provider, versionChild, usageChild } = spawnedProvider();
    const pending = provider.fetch();
    await startUsage(versionChild);
    const stdout = Buffer.from(usage(groups));
    usageChild.stdout.emit("data", stdout.subarray(0, 9));
    usageChild.stdout.emit("data", stdout.subarray(9));
    usageChild.exit(0);
    expect(await pending).toMatchObject({ status: "ok", windows: [{ id: "gemini", usedPercent: 75 }] });
    expect(usageChild.kill).not.toHaveBeenCalled();
  });

  it("terminates browser OAuth immediately even when the prompt arrives in multiple chunks", async () => {
    const { provider, versionChild, usageChild } = spawnedProvider();
    const pending = provider.fetch();
    await startUsage(versionChild);
    usageChild.stderr.emit("data", Buffer.from("Authentication required. "));
    expect(usageChild.kill).not.toHaveBeenCalled();
    usageChild.stderr.emit("data", Buffer.from("Please visit the URL https://login.test/private"));
    usageChild.exit(1);
    expect(await pending).toMatchObject({ status: "unauthenticated", error: expect.stringContaining("完成登录") });
    expect(usageChild.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
  });

  it("times out a hung usage probe and escalates if the subprocess does not exit", async () => {
    vi.useFakeTimers();
    const { provider, versionChild, usageChild } = spawnedProvider();
    const pending = provider.fetch();
    await startUsage(versionChild);
    await vi.advanceTimersByTimeAsync(ANTIGRAVITY_USAGE_TIMEOUT_MS);
    expect(await pending).toMatchObject({ status: "error", error: "Antigravity CLI 查询额度超时" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(usageChild.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
  });

  it("avoids spawning after a pre-abort and terminates an in-flight version probe", async () => {
    const { provider, versionChild } = spawnedProvider();
    expect(await provider.fetch({ signal: AbortSignal.abort() })).toMatchObject({ status: "unavailable" });
    expect(spawn).not.toHaveBeenCalled();
    const controller = new AbortController();
    const pending = provider.fetch({ signal: controller.signal });
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
    controller.abort();
    versionChild.exit(1);
    expect(await pending).toMatchObject({ status: "unavailable", error: expect.stringContaining("无法读取 agy CLI 版本") });
    expect(versionChild.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
  });

  it("maps a spawn failure without attempting the usage command", async () => {
    const { provider, versionChild } = spawnedProvider();
    const pending = provider.fetch();
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
    versionChild.emit("error", new Error("fixture executable missing"));
    expect(await pending).toMatchObject({ status: "error", error: "无法启动 Antigravity CLI: fixture executable missing" });
    expect(spawn).toHaveBeenCalledOnce();
  });
});
