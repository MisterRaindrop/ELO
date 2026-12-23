import type { spawn, SpawnOptionsWithoutStdio } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyNativeCliSpawnEnv, resolveIsolatedNativeCliLaunch } from "./adapters/native-cli-env";
import { createCliDailyChatTitleGenerator, resolveCliTitleAuthFingerprint, type CliDailyChatTitleOptions } from "./daily-chat-cli-title";
import { buildAutoTitleMessages, prepareAutoTitleInput, type DailyChatAutoTitleTarget } from "./daily-chat-title";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, mkdtemp: vi.fn(fs.mkdtemp), readFile: vi.fn(fs.readFile), rm: vi.fn(fs.rm) };
});

const input = {
  userText: "如何分析查询计划？ sk-synthetic-credential",
  userImageCount: 1,
  assistantText: "可以查看执行计划中的扫描类型。",
};
const codex = { kind: "cli", provider: "codex", accountId: "managed", model: "gpt-test" } as const;
const claude = { kind: "cli", provider: "claude", accountId: "managed", model: "sonnet" } as const;
const terminalEnv = { TMUX: "ambient", TMUX_PANE: "ambient", MOSHI_DAEMON: "ambient", MOSHI_PANE: "ambient" };
const claudeParentEnv = Object.fromEntries([
  "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_EXECPATH", "CLAUDE_CODE_SSE_PORT", "CLAUDE_PID",
  "CLAUDE_EFFORT", "CLAUDE_AGENT_SDK_VERSION", "CLAUDE_CODE_SDK_READS_SESSION_STATE",
].map((key) => [key, "ambient"]));

function fixture(overrides: Partial<CliDailyChatTitleOptions> = {}) {
  const child = Object.assign(new EventEmitter(), {
    pid: 45678, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
  });
  const stdin = vi.fn();
  child.stdin.on("data", (chunk: Buffer) => stdin(chunk.toString("utf8")));
  const stdinEnd = vi.spyOn(child.stdin, "end");
  const groupKill = vi.spyOn(process, "kill").mockReturnValue(true);
  let onSpawn!: (launch: { command: string; args: string[]; options: SpawnOptionsWithoutStdio; cwd: string }) => void;
  const started = new Promise<Parameters<typeof onSpawn>[0]>((resolve) => { onSpawn = resolve; });
  const spawnImpl = vi.fn((command: string, args: string[], options: SpawnOptionsWithoutStdio) => {
    onSpawn({ command, args, options, cwd: options.cwd as string });
    return child;
  });
  const resolveCliLaunch = vi.fn(overrides.resolveCliLaunch ?? (() => ({
    executable: process.execPath, env: { CODEX_HOME: tmpdir(), CLAUDE_CONFIG_DIR: tmpdir() },
  })));
  const generate = createCliDailyChatTitleGenerator({
    managedClaudeSettingsPaths: [],
    ...overrides, resolveCliLaunch, spawnImpl: spawnImpl as unknown as typeof spawn,
  });
  const exit = (code = 0) => {
    child.emit("exit", code, null);
    child.emit("close", code, null);
  };
  return { child, stdin, stdinEnd, groupKill, started, spawnImpl, resolveCliLaunch, generate, exit };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.mocked(mkdtemp).mockReset();
  vi.mocked(readFile).mockReset();
  vi.mocked(rm).mockReset();
});

describe("isolated daily chat CLI titles", () => {
  it("preserves the English locale through CLI input preparation", async () => {
    const f = fixture();
    const result = f.generate({
      userText: "How can I read a query plan?", assistantText: "Check the scan types.", userImageCount: 1, language: "en",
    }, codex, new AbortController().signal);
    const { cwd } = await f.started;
    const prompt = f.stdin.mock.calls[0][0];
    expect(prompt).toContain("Match the language of the user's message.");
    expect(prompt).toContain("(images attached: 1)");
    expect(prompt).not.toMatch(/\p{Script=Han}/u);
    await writeFile(join(cwd, "title.txt"), "Reading Query Plans");
    f.exit();
    await expect(result).resolves.toBe("Reading Query Plans");
  });
  it("skips API and other CLI providers, invalid input, and an already aborted request", async () => {
    const f = fixture();
    const signal = new AbortController().signal;
    const api = { kind: "api", provider: "openai", model: "gpt-test", endpointFingerprint: "test", endpointHost: "test" } as const;
    const unsupported = { ...codex, provider: "gemini" } as unknown as DailyChatAutoTitleTarget;
    await expect(f.generate(input, api, signal)).resolves.toBeUndefined();
    await expect(f.generate(input, unsupported, signal)).resolves.toBeUndefined();
    await expect(f.generate({ ...input, assistantText: " " }, codex, signal)).resolves.toBeUndefined();
    await expect(f.generate(input, codex, AbortSignal.abort())).resolves.toBeUndefined();
    expect(f.resolveCliLaunch).not.toHaveBeenCalled();
    expect(f.spawnImpl).not.toHaveBeenCalled();
  });

  it("preserves the managed Codex profile while disabling user configuration, rules and tools", async () => {
    const profile = await mkdtemp(join(tmpdir(), "moshi-title-test-profile-"));
    try {
      await writeFile(join(profile, "config.toml"), [
        "# model_provider = 'unused'", '"model_provider" = "openai"',
        "cli_auth_credentials_store = 'file'",
        'model_instructions = """', 'model_provider = "example"', '"""',
        "[mcp_servers.computer-use]", 'command = "example"',
        '[mcp_servers . "node_repl"]', 'command = "example"',
        "[mcp_servers.node_repl.env]", 'A = "1"',
        "[ 'mcp_servers' . 'lookup' ]", 'url = "https://example.invalid"',
        '[mcp_servers."has.dot"]', 'command = "example"',
        "[mcp_servers.gateway.env]", 'base_url = "https://example.invalid"',
      ].join("\n"));
      const f = fixture({
        resolveCliLaunch: () => ({
          executable: process.execPath,
          env: {
            CODEX_HOME: profile, HOME: tmpdir(), ...terminalEnv,
            OPENAI_API_KEY: "ambient", CODEX_API_KEY: "ambient", OPENAI_BASE_URL: "ambient", EXTRA_KEY: "ambient",
          },
          unset: ["EXTRA_KEY"],
        }),
      });
      const authFingerprint = await resolveCliTitleAuthFingerprint(f, codex);
      expect(authFingerprint).toMatch(/^[a-f\d]{64}$/u);
      f.resolveCliLaunch.mockClear();
      const boundInput = { ...input, authFingerprint };
      const result = f.generate(boundInput, codex, new AbortController().signal);
      const { command, args, options, cwd } = await f.started;
      const outputPath = join(cwd, "title.txt");
      expect(f.resolveCliLaunch).toHaveBeenCalledExactlyOnceWith("codex", "managed");
      expect(command).toBe(process.execPath);
      expect(options).toEqual({
        cwd, env: { CODEX_HOME: profile, HOME: tmpdir() }, detached: true, stdio: ["pipe", "pipe", "pipe"],
      });
      expect(args).toEqual([
        "exec", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "--ephemeral", "--sandbox", "read-only",
        "-c", 'model_reasoning_effort="low"', "-c", "features.codex_hooks=false", "-c", "features.plugins=false",
        "-c", "features.memories=false", "-c", "features.shell_tool=false", "-c", "features.unified_exec=false",
        "-m", "gpt-test", "-o", outputPath, "-",
      ]);
      expect(await readdir(cwd)).toEqual([]);
      expect((await stat(cwd)).mode & 0o777).toBe(0o700);
      const { system, prompt } = buildAutoTitleMessages(prepareAutoTitleInput(input)!);
      expect(f.stdin).toHaveBeenCalledExactlyOnceWith(system + "\n\n" + prompt);
      expect(f.stdin.mock.calls[0][0]).toContain("[REDACTED]");
      expect(f.stdinEnd).toHaveBeenCalledOnce();
      await writeFile(outputPath, "标题：『查询计划分析』\n");
      f.exit();
      await expect(result).resolves.toBe("查询计划分析");
      expect(f.groupKill).toHaveBeenCalledExactlyOnceWith(-f.child.pid, "SIGKILL");
      await expect(stat(cwd)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(profile, { recursive: true, force: true });
    }
  });

  it("checks the system Codex config under the account's HOME and keeps system credentials", async () => {
    const home = await mkdtemp(join(tmpdir(), "moshi-title-test-home-"));
    try {
      await mkdir(join(home, ".codex"));
      await writeFile(join(home, ".codex", "config.toml"), '[mcp_servers.home-server]\ncommand = "example"\n');
      const f = fixture({
        resolveCliLaunch: () => ({ executable: process.execPath, env: { HOME: home, CODEX_API_KEY: "system" } }),
      });
      const result = f.generate(input, { ...codex, accountId: "system", model: undefined }, new AbortController().signal);
      const { args, options } = await f.started;
      expect(readFile).toHaveBeenCalledWith(join(home, ".codex", "config.toml"), expect.objectContaining({ encoding: "utf8" }));
      expect(args).toContain("--ignore-user-config");
      expect(args).not.toContain("-m");
      expect(options.env).toEqual({ HOME: home, CODEX_API_KEY: "system" });
      f.exit(1);
      await expect(result).resolves.toBeUndefined();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it.each([
    'model_provider = "gateway"',
    '["model_providers".gateway]\nbase_url = "https://example.invalid"',
    '"openai_base_url" = "https://example.invalid/v1"',
    "'chatgpt_base_url' = 'https://example.invalid/backend-api'",
    'profiles.demo = { model_provider = "gateway" }',
    '"\\u006dodel_provider" = "gateway"',
    'gateway_url = "https://example.invalid"',
    'cli_auth_credentials_store = "keyring"',
  ])("skips Codex with a custom route or credential store in %s", async (config) => {
    vi.mocked(readFile).mockResolvedValueOnce(config);
    const f = fixture();
    await expect(f.generate(input, codex, new AbortController().signal)).resolves.toBeUndefined();
    expect(f.spawnImpl).not.toHaveBeenCalled();
  });

  it("skips Codex when its configuration cannot be read", async () => {
    vi.mocked(readFile).mockRejectedValueOnce(Object.assign(new Error("read denied"), { code: "EACCES" }));
    const f = fixture();
    await expect(f.generate(input, codex, new AbortController().signal)).resolves.toBeUndefined();
    expect(f.spawnImpl).not.toHaveBeenCalled();
  });

  it("changes the fingerprint when Codex config, auth file or env credentials change and rejects a stale fingerprint", async () => {
    const home = await mkdtemp(join(tmpdir(), "moshi-title-auth-test-"));
    try {
      const profile = join(home, ".codex");
      await mkdir(profile);
      let key = "synthetic-key";
      const f = fixture({
        resolveCliLaunch: () => ({ executable: process.execPath, env: { HOME: home, CODEX_API_KEY: key } }),
      });
      const target = { ...codex, accountId: "system" };
      const missingFiles = await resolveCliTitleAuthFingerprint(f, target);
      expect(missingFiles).toMatch(/^[a-f\d]{64}$/u);
      expect(await resolveCliTitleAuthFingerprint(f, target)).toBe(missingFiles);
      await writeFile(join(profile, "config.toml"), 'model = "gpt-test"');
      const configAdded = await resolveCliTitleAuthFingerprint(f, target);
      expect(configAdded).not.toBe(missingFiles);
      const authPath = join(profile, "auth.json");
      await writeFile(authPath, '{"key":"synthetic"}');
      const authAdded = await resolveCliTitleAuthFingerprint(f, target);
      expect(authAdded).not.toBe(configAdded);
      await utimes(authPath, 100, 100);
      const authChanged = await resolveCliTitleAuthFingerprint(f, target);
      expect(authChanged).not.toBe(authAdded);
      key = "new-synthetic-key";
      expect(await resolveCliTitleAuthFingerprint(f, target)).not.toBe(authChanged);
      const staleInput = { ...input, authFingerprint: authChanged };
      await expect(f.generate(staleInput, target, new AbortController().signal)).resolves.toBeUndefined();
      expect(f.spawnImpl).not.toHaveBeenCalled();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("applies the shared masks again when the spawn environment reintroduces overrides", async () => {
    const launch = await resolveIsolatedNativeCliLaunch("claude", "managed", () => ({
      executable: process.execPath, env: { CLAUDE_CONFIG_DIR: tmpdir() }, unset: ["EXTRA_KEY"],
    }));
    expect(applyNativeCliSpawnEnv("claude", launch, {
      CLAUDE_CONFIG_DIR: "/wrong-profile", CLAUDE_CODE_OAUTH_TOKEN: "ambient",
      ANTHROPIC_API_KEY: "ambient", ANTHROPIC_AUTH_TOKEN: "ambient", ANTHROPIC_BASE_URL: "ambient",
      EXTRA_KEY: "ambient", ...terminalEnv, ...claudeParentEnv,
    })).toEqual({ CLAUDE_CONFIG_DIR: tmpdir() });
  });

  it("isolates Claude and drains its JSON output after killing helpers on exit", async () => {
    const envelope = Buffer.from(JSON.stringify({ is_error: false, result: "《查询计划分析》" }));
    vi.mocked(readFile).mockRejectedValueOnce(Object.assign(new Error("missing"), { code: "ENOENT" }));
    vi.mocked(readFile).mockResolvedValueOnce('{"hooks":{},"mcpServers":{}}');
    const f = fixture({
      maxOutputBytes: envelope.length,
      managedClaudeSettingsPaths: ["/test/missing-settings.json", "/test/empty-settings.json"],
      resolveCliLaunch: () => ({
        executable: process.execPath,
        env: {
          CLAUDE_CONFIG_DIR: tmpdir(), ...terminalEnv, ...claudeParentEnv,
          ANTHROPIC_API_KEY: "ambient", ANTHROPIC_AUTH_TOKEN: "ambient", ANTHROPIC_BASE_URL: "ambient",
          CLAUDE_CODE_OAUTH_TOKEN: "ambient", CLAUDE_SECURESTORAGE_CONFIG_DIR: "ambient", CLAUDE_CODE_USE_BEDROCK: "1",
        },
      }),
    });
    const result = f.generate(input, claude, new AbortController().signal);
    const { args, options, cwd } = await f.started;
    expect(f.resolveCliLaunch).toHaveBeenCalledExactlyOnceWith("claude", "managed");
    expect(options.env).toEqual({ CLAUDE_CONFIG_DIR: tmpdir() });
    expect(args).toEqual([
      "--print", "--output-format", "json", "--no-session-persistence", "--restricted", "--tools", "",
      "--setting-sources", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--disable-slash-commands",
      "--settings", JSON.stringify({ disableAllHooks: true, autoMemoryEnabled: false }), "--model", "haiku",
    ]);
    const split = envelope.indexOf(Buffer.from("查")) + 1;
    f.child.stdout.write(envelope.subarray(0, split));
    f.child.emit("exit", 0, null);
    expect(f.groupKill).toHaveBeenCalledExactlyOnceWith(-f.child.pid, "SIGKILL");
    f.child.stdout.write(envelope.subarray(split));
    f.child.emit("close", 0, null);
    await expect(result).resolves.toBe("查询计划分析");
    await expect(stat(cwd)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    '{"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command","command":"example"}]}]}}',
    '{"mcpServers":{"managed":{"command":"example"}}}',
    '{invalid JSON',
  ])("skips Claude with unsafe or invalid managed settings %s", async (config) => {
    vi.mocked(readFile).mockResolvedValueOnce(config);
    const f = fixture({ managedClaudeSettingsPaths: ["/test/managed-settings.json"] });
    await expect(f.generate(input, claude, new AbortController().signal)).resolves.toBeUndefined();
    expect(readFile).toHaveBeenCalledWith("/test/managed-settings.json", expect.objectContaining({ encoding: "utf8" }));
    expect(f.spawnImpl).not.toHaveBeenCalled();
  });

  it("checks the environment's managed policy path and skips Claude if that file cannot be read", async () => {
    vi.mocked(readFile).mockResolvedValueOnce('{"hooks":{},"mcpServers":{}}');
    vi.mocked(readFile).mockRejectedValueOnce(Object.assign(new Error("read denied"), { code: "EACCES" }));
    const f = fixture({
      managedClaudeSettingsPaths: ["/test/managed-settings.json"],
      resolveCliLaunch: () => ({
        executable: process.execPath,
        env: { CLAUDE_CONFIG_DIR: tmpdir(), CLAUDE_CODE_MANAGED_SETTINGS_PATH: "/test/managed-override.json" },
      }),
    });
    await expect(f.generate(input, claude, new AbortController().signal)).resolves.toBeUndefined();
    expect(readFile).toHaveBeenNthCalledWith(2, "/test/managed-override.json", expect.objectContaining({ encoding: "utf8" }));
    expect(f.spawnImpl).not.toHaveBeenCalled();
  });

  it.each(['{"is_error":true,"result":"Provider error"}', "malformed JSON", '{"result":12}'])(
    "rejects unusable Claude output %s",
    async (body) => {
      const f = fixture();
      const result = f.generate(input, claude, new AbortController().signal);
      const { cwd } = await f.started;
      f.child.stdout.write(body);
      f.exit();
      await expect(result).resolves.toBeUndefined();
      await expect(stat(cwd)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("rejects an oversized Codex output file", async () => {
    const f = fixture({ maxOutputBytes: 4 });
    const result = f.generate(input, codex, new AbortController().signal);
    const { cwd } = await f.started;
    await writeFile(join(cwd, "title.txt"), "查询");
    f.exit();
    await expect(result).resolves.toBeUndefined();
    expect(f.groupKill).toHaveBeenCalledExactlyOnceWith(-f.child.pid, "SIGKILL");
    await expect(stat(cwd)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("kills the process group as soon as cumulative stdout bytes exceed the cap", async () => {
    const f = fixture({ maxOutputBytes: 4 });
    const result = f.generate(input, claude, new AbortController().signal);
    const { cwd } = await f.started;
    f.child.stdout.write("éé");
    expect(f.groupKill).not.toHaveBeenCalled();
    f.child.stdout.write("a");
    await expect(result).resolves.toBeUndefined();
    expect(f.groupKill).toHaveBeenCalledExactlyOnceWith(-f.child.pid, "SIGKILL");
    await expect(stat(cwd)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["abort", "timeout", "error"] as const)("cleans up on %s even when the child never closes", async (reason) => {
    const f = fixture({ timeoutMs: reason === "timeout" ? 200 : 15_000 });
    const controller = new AbortController();
    const result = f.generate(input, claude, controller.signal);
    const { cwd } = await f.started;
    if (reason === "abort") controller.abort();
    if (reason === "error") f.child.emit("error", new Error("private CLI error"));
    await expect(result).resolves.toBeUndefined();
    expect(f.groupKill).toHaveBeenCalledExactlyOnceWith(-f.child.pid, "SIGKILL");
    await expect(stat(cwd)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("returns on abort during a stalled account lookup without launching after it resolves", async () => {
    let resolveLaunch!: (value: { executable: string; env: NodeJS.ProcessEnv }) => void;
    const f = fixture({ resolveCliLaunch: () => new Promise((resolve) => { resolveLaunch = resolve; }) });
    const controller = new AbortController();
    const result = f.generate(input, codex, controller.signal);
    controller.abort();
    await expect(result).resolves.toBeUndefined();
    resolveLaunch({ executable: process.execPath, env: { CODEX_HOME: tmpdir() } });
    expect(f.spawnImpl).not.toHaveBeenCalled();
  });

  it("times out during an unresponsive Codex config read before launching", async () => {
    vi.mocked(readFile).mockImplementationOnce(() => new Promise(() => {}));
    const f = fixture({ timeoutMs: 200 });
    await expect(f.generate(input, codex, new AbortController().signal)).resolves.toBeUndefined();
    expect(readFile).toHaveBeenCalledExactlyOnceWith(join(tmpdir(), "config.toml"), expect.objectContaining({ encoding: "utf8" }));
    expect(f.spawnImpl).not.toHaveBeenCalled();
  });

  it("returns on abort while mkdtemp is stalled and removes the directory if it arrives later", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "moshi-title-test-late-"));
    let finishMkdtemp!: (path: string) => void;
    vi.mocked(mkdtemp).mockImplementationOnce(() => new Promise((resolve) => { finishMkdtemp = resolve; }));
    const f = fixture();
    const controller = new AbortController();
    const result = f.generate(input, claude, controller.signal);
    try {
      await vi.waitFor(() => expect(finishMkdtemp).toBeTypeOf("function"));
      controller.abort();
      await expect(result).resolves.toBeUndefined();
      finishMkdtemp(cwd);
      await vi.waitFor(() => expect(stat(cwd)).rejects.toMatchObject({ code: "ENOENT" }));
      expect(f.spawnImpl).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("releases the caller when temporary-directory removal stalls", async () => {
    const f = fixture();
    const result = f.generate(input, claude, new AbortController().signal);
    const { cwd } = await f.started;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let cleanupStarted!: () => void;
    const cleaning = new Promise<void>((resolve) => { cleanupStarted = resolve; });
    vi.mocked(rm).mockImplementationOnce(() => {
      cleanupStarted();
      return new Promise(() => {});
    });
    try {
      f.exit(1);
      await cleaning;
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(result).resolves.toBeUndefined();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it.each([
    { executable: "codex", env: { CODEX_HOME: tmpdir() } },
    { executable: tmpdir(), env: { CODEX_HOME: tmpdir() } },
    { executable: process.execPath, env: { CODEX_HOME: "relative-profile" } },
  ])("skips invalid CLI or profile paths without falling back to another account", async (launch) => {
    const f = fixture({ resolveCliLaunch: () => launch });
    await expect(f.generate(input, codex, new AbortController().signal)).resolves.toBeUndefined();
    expect(f.resolveCliLaunch).toHaveBeenCalledExactlyOnceWith("codex", "managed");
    expect(f.spawnImpl).not.toHaveBeenCalled();
  });
});
