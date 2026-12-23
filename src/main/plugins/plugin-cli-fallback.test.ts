import type { spawn, SpawnOptionsWithoutStdio } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultPluginCliFallbackSettings, type PluginCliFallbackSettings } from "../../shared/plugins/plugin-model-settings";
import { PluginCliFallback, type PluginCliFallbackOptions } from "./plugin-cli-fallback";

const plugin = "moshi.knowledge";
const config: PluginCliFallbackSettings = {
  ...defaultPluginCliFallbackSettings, enabled: true, consented: true, accountId: "managed",
};
const report = { system: "Summarize the supplied content.", prompt: "First paragraph.\nSecond paragraph.", purpose: "report" as const };
const envelope = (text: string) => JSON.stringify({ result: text, is_error: false });

let root: string;
let groupKill: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "moshi-plugin-cli-test-"));
  groupKill = vi.spyOn(process, "kill").mockReturnValue(true);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

function stubProcess() {
  const child = Object.assign(new EventEmitter(), {
    pid: 76010, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
  });
  const input = vi.fn();
  child.stdin.on("data", (chunk: Buffer) => input(chunk.toString("utf8")));
  const exit = (code: number) => {
    child.emit("exit", code);
    child.emit("close", code);
  };
  return { child, input, exit };
}

function fixture(overrides: Partial<PluginCliFallbackOptions> = {}) {
  const launches: Array<ReturnType<typeof stubProcess> & { args: string[]; options: SpawnOptionsWithoutStdio; cwd: string }> = [];
  const spawnImpl = vi.fn((_command: string, args: string[], options: SpawnOptionsWithoutStdio) => {
    const proc = stubProcess();
    launches.push({ ...proc, args, options, cwd: String(options.cwd) });
    return proc.child;
  });
  const resolveCliLaunch = vi.fn(overrides.resolveCliLaunch ?? (() => ({
    executable: process.execPath,
    env: { CLAUDE_CONFIG_DIR: root, CODEX_HOME: root, ANTHROPIC_API_KEY: "ambient-fake-key", OPENAI_API_KEY: "ambient-fake-key", TMUX: "ambient" },
    accountLabel: "Managed",
  })));
  const options: PluginCliFallbackOptions = {
    budgetFilePath: join(root, "budgets.sqlite"), managedClaudeSettingsPaths: [],
    ...overrides, resolveCliLaunch, spawnImpl: spawnImpl as unknown as typeof spawn,
  };
  return { options, cli: new PluginCliFallback(options), launches, spawnImpl, resolveCliLaunch };
}

describe("plugin CLI completion", () => {
  it("launches Claude in an empty ephemeral directory and returns the full result", async () => {
    const f = fixture();
    const pending = f.cli.complete(config, { ...report, maxOutputTokens: 750 }, plugin);
    await vi.waitFor(() => expect(f.launches).toHaveLength(1));
    const { cwd, args, options, input, child, exit } = f.launches[0];
    expect(basename(cwd)).toMatch(/^moshi-kb-cli-/u);
    expect(await readdir(cwd)).toEqual([]);
    expect(f.resolveCliLaunch).toHaveBeenCalledExactlyOnceWith("claude", "managed");
    expect(args).toEqual(expect.arrayContaining(["--no-session-persistence", "--tools", "", "--strict-mcp-config", "--restricted"]));
    expect(options).toMatchObject({ detached: true, env: { CLAUDE_CONFIG_DIR: root } });
    expect(options.env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(options.env).not.toHaveProperty("TMUX");
    expect(args.join(" ")).not.toContain(report.prompt);
    expect(input).toHaveBeenCalledWith(expect.stringContaining("750 tokens"));
    expect(input).toHaveBeenCalledWith(expect.stringContaining(report.prompt));
    const text = "标题：完整内容\n\n第二段保留。";
    child.stdout.write(envelope(text));
    exit(0);
    await expect(pending).resolves.toBe(text);
    expect(groupKill).toHaveBeenCalledExactlyOnceWith(-child.pid, "SIGKILL");
    await expect(stat(cwd)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("uses the selected Codex profile and parses an object from its ephemeral output", async () => {
    const f = fixture();
    const pending = f.cli.complete({ ...config, provider: "codex" }, { ...report, json: true }, plugin);
    await vi.waitFor(() => expect(f.launches).toHaveLength(1));
    const { args, cwd, input, options, exit } = f.launches[0];
    expect(args).toEqual(expect.arrayContaining(["--ephemeral", "--ignore-user-config", "--ignore-rules", "read-only", "features.shell_tool=false"]));
    expect(options.env).toMatchObject({ CODEX_HOME: root });
    expect(options.env).not.toHaveProperty("OPENAI_API_KEY");
    expect(input).toHaveBeenCalledWith(expect.stringContaining("JSON object"));
    await writeFile(join(cwd, "response.txt"), '`\x60\x60json\n{"paragraphs":2}\n\x60\x60\x60');
    exit(0);
    await expect(pending).resolves.toBe('{"paragraphs":2}');
  });

  it.each([
    ["not logged in secret-cli-text", 1, false, "unavailable"],
    ['{"type":"turn.failed","error":{"message":"rate_limit_exceeded secret-cli-text"}}', 1, false, "rate_limited"],
    [JSON.stringify({ is_error: true, result: "You've hit your limit. secret-cli-text" }), 0, true, "rate_limited"],
    ["malformed output secret-cli-text", 0, true, "invalid_output"],
    [envelope("[]"), 0, true, "invalid_output"],
    [envelope(" "), 0, true, "invalid_output"],
  ] as const)("maps a failed CLI result to %s without exposing diagnostics", async (output, exitCode, claude, code) => {
    const f = fixture();
    const pending = f.cli.complete({ ...config, provider: claude ? "claude" : "codex" }, { ...report, json: true }, plugin);
    const outcome = expect(pending).rejects.toMatchObject({ code, message: expect.not.stringContaining("secret-cli-text") });
    await vi.waitFor(() => expect(f.launches).toHaveLength(1));
    f.launches[0].child.stdout.write(output);
    f.launches[0].exit(exitCode);
    await outcome;
  });

  it.each(["cancelled", "timeout", "invalid_output"] as const)("kills the process group when %s", async (code) => {
    const f = fixture({ timeoutMs: code === "timeout" ? 200 : 5_000 });
    const controller = new AbortController();
    const pending = f.cli.complete(config, report, plugin, controller.signal);
    const outcome = expect(pending).rejects.toMatchObject({ code });
    await vi.waitFor(() => expect(f.launches).toHaveLength(1));
    const { child, cwd } = f.launches[0];
    if (code === "cancelled") controller.abort();
    if (code === "invalid_output") {
      child.stdout.write(Buffer.alloc(128 * 1024));
      child.stderr.write(Buffer.alloc(128 * 1024));
      expect(groupKill).not.toHaveBeenCalled();
      child.stderr.write("a");
    }
    await outcome;
    expect(groupKill).toHaveBeenCalledExactlyOnceWith(-child.pid, "SIGKILL");
    await expect(stat(cwd)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects an oversized Codex response file", async () => {
    const f = fixture();
    const pending = f.cli.complete({ ...config, provider: "codex" }, report, plugin);
    const outcome = expect(pending).rejects.toMatchObject({ code: "invalid_output" });
    await vi.waitFor(() => expect(f.launches).toHaveLength(1));
    await writeFile(join(f.launches[0].cwd, "response.txt"), Buffer.alloc(256 * 1024 + 1));
    f.launches[0].exit(0);
    await outcome;
  });

  it("stops stalled preflight, requires consent and an exact account, and never spends those attempts", async () => {
    const stalled = fixture({ resolveCliLaunch: () => new Promise(() => {}) });
    const controller = new AbortController();
    const pending = stalled.cli.complete(config, report, plugin, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });
    await expect(stalled.cli.complete({ ...config, consented: false }, report, plugin)).rejects.toMatchObject({ code: "unavailable" });
    await expect(stalled.cli.complete({ ...config, accountId: undefined }, report, plugin)).rejects.toMatchObject({ code: "unavailable" });
    await expect(stalled.cli.complete(config, report, plugin, AbortSignal.abort())).rejects.toMatchObject({ code: "cancelled" });
    expect(stalled.spawnImpl).not.toHaveBeenCalled();
    await expect(stat(stalled.options.budgetFilePath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("fails closed with managed hooks or a custom model route", async () => {
    const settingsPath = join(root, "managed-settings.json");
    await writeFile(settingsPath, '{"hooks":{"SessionStart":[]}}');
    await writeFile(join(root, "config.toml"), 'model_provider = "example"');
    const f = fixture({ managedClaudeSettingsPaths: [settingsPath] });
    const codexConfig = { ...config, provider: "codex" as const };
    for (const value of [config, codexConfig]) {
      await expect(f.cli.status(value, plugin)).resolves.toMatchObject({ available: false });
      await expect(f.cli.complete(value, report, plugin)).rejects.toMatchObject({ code: "unavailable" });
    }
    expect(f.spawnImpl).not.toHaveBeenCalled();
    await expect(stat(f.options.budgetFilePath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("plugin CLI budgets", () => {
  it("counts failures before launch, persists across executors, and isolates scopes through local midnight", async () => {
    let now = new Date(2026, 11, 8, 23, 59, 55);
    const limited = { ...config, budgets: { ...config.budgets, report: 1, skill: 0 } };
    const f = fixture({ now: () => now });
    await expect(f.cli.status(limited, plugin)).resolves.toMatchObject({
      available: true, cliFallback: { accountLabel: "Managed", budgets: {
        summary: { used: 0, limit: 30, remaining: 30 }, experience: { remaining: 10 },
        report: { used: 0, limit: 1, remaining: 1 }, skill: { used: 0, limit: 0, remaining: 0 },
      } },
    });
    await expect(stat(f.options.budgetFilePath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(f.cli.complete(limited, { ...report, purpose: "skill" }, plugin)).rejects.toMatchObject({ code: "rate_limited" });
    const pending = f.cli.complete(limited, report, plugin);
    const outcome = expect(pending).rejects.toMatchObject({ code: "unavailable" });
    await vi.waitFor(() => expect(f.launches).toHaveLength(1));
    // A separate executor sees the increment before the child has completed.
    const next = new PluginCliFallback(f.options);
    await expect(next.status(limited, plugin)).resolves.toMatchObject({ cliFallback: { budgets: { report: { used: 1, remaining: 0 } } } });
    await expect(next.complete(limited, report, "another-plugin")).rejects.toMatchObject({ code: "rate_limited", retryAfterMs: 1_000 });
    f.launches[0].exit(1);
    await outcome;
    await expect(next.complete(limited, report, plugin)).rejects.toMatchObject({ code: "rate_limited", retryAfterMs: 5_000 });
    await expect(next.status(limited, "another-plugin")).resolves.toMatchObject({ cliFallback: { budgets: { report: { used: 0 } } } });
    await expect(next.status({ ...limited, accountId: "other" }, plugin)).resolves.toMatchObject({ cliFallback: { budgets: { report: { used: 0 } } } });
    await expect(next.status({ ...limited, provider: "codex" }, plugin)).resolves.toMatchObject({ cliFallback: { budgets: { report: { used: 0 } } } });
    expect(f.spawnImpl).toHaveBeenCalledOnce();
    now = new Date(2026, 11, 9, 0, 0, 0);
    await expect(next.status(limited, plugin)).resolves.toMatchObject({ cliFallback: { budgets: { report: { used: 0, remaining: 1 } } } });
  });

  it("does not launch if the budget file cannot be written", async () => {
    const file = join(root, "existing-directory");
    await mkdir(file);
    const f = fixture({ budgetFilePath: file });
    await expect(f.cli.complete(config, report, plugin)).rejects.toMatchObject({ code: "unavailable" });
    expect(f.spawnImpl).not.toHaveBeenCalled();
  });
});
