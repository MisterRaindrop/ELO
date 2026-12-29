import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DailyChatAdapterTurn, DailyChatHeadlessCliDriver, DailyChatTranscriptEntry } from "../../../shared/daily-chat";
import { HeadlessCliDailyChatAdapter, type HeadlessCliDailyChatAdapterOptions } from "./headless-cli-adapter";

const fixtures: Array<{ root: string; adapter?: HeadlessCliDailyChatAdapter }> = [];
const PRIVATE = "private-token-and-prompt";
const PROCESS_START = { interval: 10, timeout: 10_000 };

function turn(fields: Partial<DailyChatAdapterTurn> = {}): DailyChatAdapterTurn {
  return { chatId: "chat", turnId: "current", clientMessageId: "current-message", attempt: 1, text: "Current question", history: [], ...fields };
}

function exchange(n: number, text = `Question ${n}.`): DailyChatTranscriptEntry[] {
  const identity = { turnId: `turn-${n}`, clientMessageId: `message-${n}`, attempt: 1, at: "2026-12-04T10:00:00.000Z" };
  return [
    { ...identity, kind: "user", state: "accepted", text },
    { ...identity, kind: "assistant", state: "completed", events: [
      { id: `reply-${n}`, kind: "assistant", text: `Answer ${n}.` },
      { id: `thinking-${n}`, kind: "thinking", text: "not part of the conversation" },
    ] },
  ];
}

async function fixture(
  provider: DailyChatHeadlessCliDriver, response: string,
  options: { env?: NodeJS.ProcessEnv; model?: string; effort?: "auto" | "high" } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "daily-chat-headless-test-"));
  const cleanup: (typeof fixtures)[number] = { root };
  fixtures.push(cleanup);
  const log = join(root, "call.json");
  const release = join(root, "release");
  const executable = join(root, provider === "antigravity" ? "agy" : provider);
  await writeFile(executable, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const env = process.env;
process.stdin.setEncoding("utf8");
let input = "";
process.stdin.on("data", part => { input += part; });
process.stdin.on("end", () => {
  const record = values => fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({
    args, input, cwd: process.cwd(), files: fs.readdirSync(process.cwd()), pid: process.pid, ...values
  }));
  const release = ${JSON.stringify(release)};
  ${response}
});
`, { mode: 0o700 });
  const env = {
    ...process.env, HOME: root, NO_PROXY: "local-service",
    XDG_CONFIG_HOME: "", OPENCODE_CONFIG: "", OPENCODE_CONFIG_DIR: "", OPENCODE_CONFIG_CONTENT: "",
    ...options.env,
  };
  const resolveCliLaunch = vi.fn<HeadlessCliDailyChatAdapterOptions["resolveCliLaunch"]>(async () => ({ executable, env }));
  const adapter = new HeadlessCliDailyChatAdapter({
    binding: {
      kind: "cli", provider, accountId: provider === "antigravity" ? "system" : "bound-account",
      model: options.model ?? "bound-model", effort: options.effort,
    },
    resolveCliLaunch,
  });
  cleanup.adapter = adapter;
  return {
    adapter, env, root, release, resolveCliLaunch,
    call: async () => JSON.parse(await readFile(log, "utf8")) as {
      args: string[]; input: string; cwd: string; files: string[]; pid: number;
      settings?: unknown; profile?: string; proxy?: string; config?: string; diskConfig?: string;
      permissions?: string; pure?: string; disableProject?: string;
    },
  };
}

afterEach(async () => {
  for (const { root, adapter } of fixtures.splice(0)) {
    await adapter?.close();
    await rm(root, { recursive: true, force: true });
  }
});

describe("HeadlessCliDailyChatAdapter", () => {
  it("rejects image attachments before resolving or starting the CLI", async () => {
    const resolveCliLaunch = vi.fn();
    const adapter = new HeadlessCliDailyChatAdapter({
      binding: { kind: "cli", provider: "gemini", accountId: "system" }, resolveCliLaunch,
    });
    const result = await adapter.sendTurn(turn({ images: [{ mimeType: "image/png", data: "AA==", name: "paste.png" }] }), vi.fn());
    expect(result).toMatchObject({ state: "failed", error: expect.stringContaining("不支持图片") });
    expect(resolveCliLaunch).not.toHaveBeenCalled();
  });

  it("closes while a launch lookup is still pending", async () => {
    const lookup = new Promise<undefined>(() => {});
    const adapter = new HeadlessCliDailyChatAdapter({
      binding: { kind: "cli", provider: "gemini", accountId: "system" }, resolveCliLaunch: () => lookup,
    });
    const running = adapter.sendTurn(turn(), vi.fn());
    await adapter.close();
    expect(await running).toEqual({ state: "stopped" });
    expect(adapter.isRunning()).toBe(false);
    expect(await adapter.sendTurn(turn(), vi.fn())).toEqual({ state: "stopped" });
  });

  it("times out when launch lookup hangs", async () => {
    const adapter = new HeadlessCliDailyChatAdapter({
      binding: { kind: "cli", provider: "gemini", accountId: "system" },
      resolveCliLaunch: () => new Promise(() => {}),
      timeoutMs: 20,
    });
    expect(await adapter.sendTurn(turn(), vi.fn())).toMatchObject({ state: "failed", error: expect.stringContaining("回复超时") });
    expect(adapter.isRunning()).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("Headless CLI subprocesses", () => {
  it.each([
    { language: "en", arg: "Answer directly using the conversation on standard input.", prompt: "Reply in the user's language." },
    { language: "zh-CN", arg: "请仅根据标准输入中的对话直接回答", prompt: "请使用用户的语言回复。" },
  ] as const)("uses $language in CLI arguments and serialized history", async ({ language, arg, prompt }) => {
    const f = await fixture("gemini", `record({}); console.log(JSON.stringify({ response: "Answer" }));`);
    expect(await f.adapter.sendTurn({ ...turn({ history: exchange(1) }), language }, vi.fn())).toEqual({ state: "completed" });
    const call = await f.call();
    expect(call.args[1]).toContain(arg);
    expect(call.input).toContain(prompt);
    expect(call.input).toContain("Question 1.");
    if (language === "en") expect(call.args.join(" ") + call.input).not.toMatch(/\p{Script=Han}/u);
  });
  it("isolates Gemini tools, keeps the bound profile, and sends a replay of the latest attempts only", async () => {
    const f = await fixture("gemini", `
record({ settings: JSON.parse(fs.readFileSync(env.GEMINI_CLI_SYSTEM_SETTINGS_PATH, "utf8")),
  profile: env.GEMINI_CLI_HOME, proxy: env.NO_PROXY });
console.log(JSON.stringify({ response: "回答" }));
`, { env: { GEMINI_CLI_HOME: "/isolated-profile" } });
    const [user, previous] = exchange(42);
    if (previous.kind !== "assistant") throw new Error("Unexpected test data");
    const history = [
      ...Array.from({ length: 42 }, (_, n) => exchange(n)).flat(), user, previous,
      { ...previous, attempt: 2, events: [{ id: "retry", kind: "assistant", text: "Latest retry." }] } as const,
      ...exchange(43),
      ...exchange(44).map((entry) => ({ ...entry, clientMessageId: "current-message" })),
    ];
    const emit = vi.fn();
    expect(await f.adapter.sendTurn(turn({ turnId: "turn-43", history }), emit)).toEqual({ state: "completed" });
    const call = await f.call();
    expect(f.resolveCliLaunch).toHaveBeenCalledExactlyOnceWith("gemini", "bound-account");
    expect(call.args).toEqual([
      "--prompt", "请仅根据标准输入中的对话直接回答，不要调用工具。",
      "--output-format", "json", "--approval-mode", "default", "--extensions", "none", "--model", "bound-model",
    ]);
    expect(call.input).toMatch(/Question 3\.[\s\S]*Answer 3\.[\s\S]*Question 42\.[\s\S]*Latest retry\.[\s\S]*Current question/u);
    expect(call.input).not.toMatch(/Question [0-2]\.|Answer 42\.|Question 4[34]\.|not part of the conversation/u);
    expect(call.args.join(" ")).not.toContain("Current question");
    expect(call.files).toEqual([]);
    expect(call.profile).toBe("/isolated-profile");
    expect(call.proxy).toBe("local-service,127.0.0.1,localhost,::1");
    expect(call.settings).toMatchObject({
      tools: { core: [], allowed: [] }, mcp: { allowed: [] },
      admin: { mcp: { enabled: false }, extensions: { enabled: false }, skills: { enabled: false } },
      hooksConfig: { enabled: false }, security: { disableYoloMode: true },
    });
    expect(emit).toHaveBeenCalledExactlyOnceWith({ kind: "events", upsert: [
      { id: "turn-43:assistant", kind: "assistant", text: "回答", model: "bound-model" },
    ] });
    await expect(lstat(dirname(call.cwd))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("streams OpenCode text before exit and isolates its config while preserving model connections", async () => {
    const f = await fixture("opencode", `
record({ config: env.OPENCODE_CONFIG_CONTENT, diskConfig: fs.readFileSync(env.OPENCODE_CONFIG, "utf8"),
  permissions: env.OPENCODE_PERMISSION, pure: env.OPENCODE_PURE, disableProject: env.OPENCODE_DISABLE_PROJECT_CONFIG,
  profile: env.XDG_DATA_HOME });
console.log(JSON.stringify({ type: "tool_use", part: { text: "private tool output" } }));
const payload = Buffer.from(JSON.stringify({ type: "text", part: { text: "你" } }) + "\\n");
const split = payload.indexOf(Buffer.from("你")) + 1;
process.stdout.write(payload.subarray(0, split));
setTimeout(() => process.stdout.write(payload.subarray(split)), 10);
const wait = setInterval(() => {
  if (!fs.existsSync(release)) return;
  clearInterval(wait);
  process.stdout.write(JSON.stringify({ type: "text", part: { text: "好" } }));
}, 10);
`, { env: {
      XDG_DATA_HOME: "/bound-opencode-data",
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { example: { options: { timeout: 100 } } }, plugin: ["drop-plugin"] }),
    } });
    const configDir = join(f.root, ".config", "opencode");
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, "opencode.jsonc"), `{
      // Keep models and connection settings, including relative file references.
      "model":"example/model",
      "provider":{"example":{"options":{"baseURL":"https://example.test/v1","apiKey":"{file:./secret.txt}",},},},
      "mcp":{"untrusted":{}},
    }`);
    const emit = vi.fn();
    const running = f.adapter.sendTurn(turn({
      history: [...exchange(1, "x".repeat(60_000)), ...exchange(2, "y".repeat(60_000))],
    }), emit);
    await vi.waitFor(() => expect(emit).toHaveBeenCalledOnce(), PROCESS_START);
    expect(f.adapter.isRunning()).toBe(true);
    await writeFile(f.release, "");
    expect(await running).toEqual({ state: "completed" });
    const call = await f.call();
    expect(call.args).toEqual(["run", "--pure", "--format", "json", "--model", "bound-model"]);
    expect(call.input).toContain("y".repeat(60_000));
    expect(call.input).not.toContain("x".repeat(60_000));
    expect(call.input).toContain("Current question");
    expect(call).toMatchObject({ files: [], config: call.diskConfig, permissions: '{"*":"deny"}', pure: "1",
      disableProject: "1", profile: "/bound-opencode-data" });
    expect(JSON.parse(call.config!)).toEqual({
      model: "example/model",
      provider: { example: { options: { baseURL: "https://example.test/v1", apiKey: `{file:${join(configDir, "secret.txt")}}`, timeout: 100 } } },
      permission: { "*": "deny" }, tools: { "*": false }, mcp: {}, plugin: [], agent: {},
    });
    expect(emit.mock.calls).toEqual(["你", "你好"].map((text) => [
      { kind: "events", upsert: [{ id: "current:assistant", kind: "assistant", text, model: "bound-model" }] },
    ]));
    await expect(lstat(dirname(call.cwd))).rejects.toMatchObject({ code: "ENOENT" });
  }, 15_000);

  it.each(["gemini-4-neon-xhigh", "gemini-pro-orchestrator-neon"])("keeps saved AGY binding %s without a second effort", async (model) => {
    const f = await fixture("antigravity", `
record({});
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Final" } }));
`, { model, effort: "high" });
    await f.adapter.sendTurn(turn({ history: exchange(1) }), vi.fn());
    const { args } = await f.call();
    expect(args.slice(args.indexOf("--sandbox") + 1)).toEqual(["--model", model]);
  });

  it.each(["high", "auto"] as const)("streams Antigravity assistant text and finalizes its result with %s effort", async (effort) => {
    const f = await fixture("antigravity", `
record({});
console.log(JSON.stringify({ event: "assistant", message: { content: [{ type: "text", text: "draft" }] } }));
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Final" } }));
setInterval(() => {}, 1000);
`, { effort });
    const emit = vi.fn();
    expect(await f.adapter.sendTurn(turn({ history: exchange(1) }), emit)).toEqual({ state: "completed" });
    const call = await f.call();
    expect(call.args).toEqual([
      "--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands",
      "--mode", "plan", "--sandbox", "--model", "bound-model", ...(effort === "auto" ? [] : ["--effort", "high"]),
    ]);
    expect(JSON.parse(call.input)).toEqual({ event: "user", message: {
      content: expect.stringMatching(/Question 1\.[\s\S]*Answer 1\.[\s\S]*Current question/u),
    } });
    expect(call.input.trimEnd().split("\n")).toHaveLength(1);
    expect(emit.mock.calls.map(([update]) => update.upsert[0].text)).toEqual(["draft", "Final"]);
    expect(f.resolveCliLaunch).toHaveBeenCalledExactlyOnceWith("antigravity", "system");
    await expect(lstat(dirname(call.cwd))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    ["gemini", 'console.log(JSON.stringify({ error: input }));'],
    ["opencode", 'console.log(JSON.stringify({ type: "error", error: input }));'],
    ["antigravity", 'console.log(JSON.stringify({ event: "result", result: { status: "ERROR", response: input } }));'],
    ["antigravity", 'console.log(JSON.stringify({ event: "assistant", message: { content: "partial" } }));'],
  ] as const)("fails on unusable %s output without returning private CLI diagnostics", async (provider, output) => {
    const f = await fixture(provider, `record({}); console.error(input); ${output}`);
    const result = await f.adapter.sendTurn(turn({ text: PRIVATE }), vi.fn());
    expect(result.state).toBe("failed");
    expect(JSON.stringify(result)).not.toContain(PRIVATE);
    await expect(lstat(dirname((await f.call()).cwd))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["stop", "close", "timeout"] as const)("kills the process group and removes the sandbox on %s", async (action) => {
    const f = await fixture("opencode", `
const { spawn } = require("node:child_process");
spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
record({});
console.log(JSON.stringify({ type: "text", part: { text: "Partial" } }));
setInterval(() => {}, 1000);
`);
    const emit = vi.fn();
    const deadline = new AbortController();
    const timeout = action === "timeout" ? vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal) : undefined;
    const running = f.adapter.sendTurn(turn(), emit);
    timeout?.mockRestore();
    await vi.waitFor(() => expect(emit).toHaveBeenCalledOnce(), PROCESS_START);
    if (action === "stop") await f.adapter.stopTurn("current");
    if (action === "close") await f.adapter.close();
    if (action === "timeout") deadline.abort();
    expect(await running).toEqual(action === "timeout"
      ? { state: "failed", error: expect.stringContaining("回复超时") } : { state: "stopped" });
    const { cwd, pid } = await f.call();
    expect(() => process.kill(pid, 0)).toThrow();
    expect(f.adapter.isRunning()).toBe(false);
    await expect(lstat(dirname(cwd))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readdir(f.root)).sort()).toEqual(["call.json", "opencode"]);
  }, 15_000);
});
