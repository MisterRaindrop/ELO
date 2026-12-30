import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseExtraArgs } from "../../shared/agent-launch-defaults";
import { privateLaunchEnvironment } from "../../shared/agent-launch-environment";
import { setAiProxySettings } from "../login-environment";
import {
  agyCloudLaunchFlags, buildAgyCloudLaunch, buildAgyCloudReconnectCommand,
  buildCodexCloudLaunch, buildCodexCloudReconnectCommand, CLOUD_RECOVERY_COMMAND,
  cloudPlaceholderRecipe, codexCloudLaunchFlags, isCloudPlaceholderRecipe,
  resolveAgyCloudLaunchEnv, resolveCloudExecutableWords, resolveCodexCloudLaunchEnv,
  shouldPassAgyEffort, validateCodexCloudImagePaths,
} from "./cloud-launch";

const files = vi.hoisted(() => ({
  realpath: vi.fn<(path: string) => Promise<string>>(),
  stat: vi.fn<(path: string) => Promise<{ isFile: () => boolean; size: number }>>(),
}));
vi.mock("node:fs/promises", async (original) => ({
  ...await original<typeof import("node:fs/promises")>(), ...files,
}));
vi.mock("electron", () => ({ app: { getVersion: () => "1.0.0" }, clipboard: {}, nativeImage: {} }));

const launchId = "0123456789abcdef";
const hooks = ["env", "-u", "MOSHI_PANE", "-u", "MOSHI_DAEMON"];
const agyPrefix = [...hooks, "-u", "AGY_ADC_AUTH", "AGY_CLI_DISABLE_AUTO_UPDATE=true", "agy"];
const agyFlags = ["--remote-agent", "--settings", '{"modelProvider":""}'];

describe("cloud executable overrides", () => {
  it("uses the default or the complete supported argv including quoted paths", () => {
    expect(resolveCloudExecutableWords("codex")).toEqual(["codex"]);
    expect(resolveCloudExecutableWords("agy", "  ")).toEqual(["agy"]);
    expect(resolveCloudExecutableWords("codex", "'/opt/My CLI/codex-custom'")).toEqual(["/opt/My CLI/codex-custom"]);
    expect(resolveCloudExecutableWords("agy", "npx agy")).toEqual(["npx", "agy"]);
    expect(resolveCloudExecutableWords("codex", "/bin/mise exec -- '/opt/My CLI/codex'"))
      .toEqual(["/bin/mise", "exec", "--", "/opt/My CLI/codex"]);
  });

  it.each(["codex --profile work", "codex --profile codex", "npx codex --profile codex", "npx agy",
    "sh -c codex", "mise exec -- codex -s", "unclosed '", "-x", "A=b codex"])("rejects %s without truncation", (override) => {
    expect(() => resolveCloudExecutableWords("codex", override)).toThrow(/设置 › Agent 启动.*Settings › Agent Launch/u);
  });

  it("applies the same validation to launch and reconnect", () => {
    const options = { commandOverride: "agy --mode auto" };
    expect(() => buildAgyCloudLaunch(options)).toThrow("Agent Launch");
    expect(() => buildAgyCloudReconnectCommand(options)).toThrow("Agent Launch");
    expect(() => buildCodexCloudReconnectCommand({ commandOverride: "codex -c a=b" })).toThrow("Agent Launch");
  });
});

describe("cloud-only arguments", () => {
  it("whitelists Codex flags even if given local launch settings", () => {
    const options = {
      envId: "asenvcfg_1:dev", model: "org/gpt@1", imagePaths: ["/a.jpg", "/b.png"],
      permission: "full", effort: "high", extraArgs: "--search --worktree --add-dir /tmp -p dev",
    };
    expect(codexCloudLaunchFlags({})).toEqual(["--cloud"]);
    expect(codexCloudLaunchFlags(options)).toEqual([
      "--cloud", "--env", options.envId, "--model", options.model, "-i", "/a.jpg", "-i", "/b.png",
    ]);
    expect(codexCloudLaunchFlags({ workingDirectory: "/tmp/cloud-stub/repo", model: "gpt-test" })).toEqual([
      "--cloud", "-C", "/tmp/cloud-stub/repo", "--model", "gpt-test",
    ]);
    for (const badDir of ["", "relative/path", "-C", "/tmp/bad\npath"]) {
      expect(() => codexCloudLaunchFlags({ workingDirectory: badDir })).toThrow("working directory");
    }
    for (const envId of ["--profile", "bad id", "x\n", "x".repeat(161)]) {
      expect(() => codexCloudLaunchFlags({ envId })).toThrow("envId");
    }
    expect(() => codexCloudLaunchFlags({ imagePaths: ["--search"] })).toThrow();
  });

  it("whitelists AGY flags and keeps the settings override mandatory on actual launches", () => {
    const options = {
      project: "我的 项目", model: "gemini", effort: "xhigh" as const,
      permission: "full", extraArgs: "--mode auto --sandbox --dangerously-skip-permissions",
    };
    expect(agyCloudLaunchFlags({})).toEqual(agyFlags);
    expect(agyCloudLaunchFlags({ settingsOverride: false })).toEqual(["--remote-agent"]);
    const expected = [...agyFlags, "--project", options.project, "--model", "gemini", "--effort", "xhigh"];
    expect(agyCloudLaunchFlags(options)).toEqual(expected);
    const launchOptions = { ...options, settingsOverride: false };
    expect(parseExtraArgs(buildAgyCloudLaunch(launchOptions).command)).toEqual([...agyPrefix, ...expected]);
    expect(() => agyCloudLaunchFlags({ project: "-wrong" })).toThrow("project");
    expect(() => agyCloudLaunchFlags({ model: "model-high", effort: "auto" as never })).toThrow("effort");
  });

  it.each(["bad model", "--sandbox", "a$HOME", "a".repeat(161)])("rejects invalid model %s", (model) => {
    expect(() => codexCloudLaunchFlags({ model })).toThrow("model");
    expect(() => agyCloudLaunchFlags({ model })).toThrow("model");
  });

  it("omits effort only for tiered and orchestrator model IDs", () => {
    for (const model of ["g-Low", "g-medium", "G-HIGH", "g-XhIgH", "g-max", "AGY-Orchestrator-preview"]) {
      expect(shouldPassAgyEffort(model)).toBe(false);
      expect(agyCloudLaunchFlags({ model, effort: "low" })).toEqual([...agyFlags, "--model", model]);
    }
    for (const model of [undefined, "gemini", "gemini-high-preview", "highlight"]) {
      expect(shouldPassAgyEffort(model)).toBe(true);
      expect(agyCloudLaunchFlags({ model, effort: "max" }).slice(-2)).toEqual(["--effort", "max"]);
    }
  });
});

describe("cloud launch environments", () => {
  afterEach(() => setAiProxySettings(undefined));

  it("uses ELO's effective proxy by default for both agents", () => {
    setAiProxySettings({ httpProxyUrl: "http://127.0.0.1:8080", httpProxyBypassRules: "internal.example" });
    for (const { env } of [resolveCodexCloudLaunchEnv({}), resolveAgyCloudLaunchEnv({})]) {
      expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:8080");
      expect(env.no_proxy).toContain("internal.example");
      expect(env.NO_PROXY).toContain("127.0.0.1");
    }
  });

  it("layers proxy, account and settings but masks managed tokens and hooks even if explicitly set", () => {
    const savedEnv = { X: "saved", CODEX_ACCESS_TOKEN: "secret", MOSHI_PANE: "pane", MOSHI_DAEMON: "daemon" };
    const options = {
      aiProxyEnv: { X: "proxy", Y: "proxy", Z: "proxy" },
      accountEnv: { X: "account", Y: "account", CODEX_HOME: "/work", DROP: "ignore" },
      accountUnset: ["DROP", "DROP", "X"], savedEnv, isManagedAccount: true,
    };
    expect(resolveCodexCloudLaunchEnv(options)).toEqual({
      env: { X: "saved", Y: "account", Z: "proxy", CODEX_HOME: "/work" },
      unset: ["MOSHI_PANE", "MOSHI_DAEMON", "DROP", "CODEX_ACCESS_TOKEN"],
    });
    expect(resolveCodexCloudLaunchEnv({ ...options, stripMoshiHooks: false }).unset).toEqual(["DROP", "CODEX_ACCESS_TOKEN"]);
    expect(resolveCodexCloudLaunchEnv({ savedEnv }).env.CODEX_ACCESS_TOKEN).toBe("secret");
  });

  it("removes ADC even from saved values and respects the updater override", () => {
    expect(resolveAgyCloudLaunchEnv({})).toEqual({
      env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" }, unset: ["MOSHI_PANE", "MOSHI_DAEMON", "AGY_ADC_AUTH"],
    });
    const env = resolveAgyCloudLaunchEnv({
      savedEnv: { AGY_ADC_AUTH: "1", AGY_CLI_DISABLE_AUTO_UPDATE: "false", HTTPS_PROXY: "manual" },
      aiProxyEnv: { HTTPS_PROXY: "proxy" }, stripMoshiHooks: false,
    });
    expect(env).toEqual({ env: { AGY_CLI_DISABLE_AUTO_UPDATE: "false", HTTPS_PROXY: "manual" }, unset: ["AGY_ADC_AUTH"] });
  });

  it("refuses unsafe environment assignments and masks", () => {
    expect(() => buildCodexCloudLaunch({ unsetEnv: ["BAD;name"] })).toThrow();
    expect(() => buildCodexCloudLaunch({ env: { "BAD NAME": "a" }, envInSession: true })).toThrow();
    expect(() => buildAgyCloudLaunch({ env: { FOO: "bar\nother" } })).toThrow();
  });
});

describe("terminal commands and non-resumable recipes", () => {
  it("detects only the exact recovery marker, independent of changes to a returned copy", () => {
    const recipe = cloudPlaceholderRecipe("codex", launchId);
    expect(recipe).toEqual({ agent: "codex", launchId, args: [], env: {}, command: ["/usr/bin/false", "elo-cloud-session"] });
    expect(isCloudPlaceholderRecipe(recipe)).toBe(true);
    recipe.command?.push("extra");
    expect(isCloudPlaceholderRecipe(recipe)).toBe(false);
    expect(isCloudPlaceholderRecipe({ ...recipe, command: ["/usr/bin/false", "elo-required-os-sandbox"] })).toBe(false);
    expect(isCloudPlaceholderRecipe(undefined)).toBe(false);
    expect(isCloudPlaceholderRecipe(null)).toBe(false);
    expect(CLOUD_RECOVERY_COMMAND).toHaveLength(2);
  });

  it.skipIf(process.platform === "win32")("expands private values only in the shell and preserves prompt boundaries", () => {
    const env = { CODEX_HOME: "/private/user", HTTPS_PROXY: "http://private:8080", MOSHI_PANE: "no" };
    const launch = buildCodexCloudLaunch({
      launchId, env, envInSession: true, unsetEnv: ["MOSHI_PANE", "CODEX_ACCESS_TOKEN"],
      commandOverride: "mise exec -- codex", imagePaths: ["/a b.jpg", "/x.png"], prompt: "-i 'test' $HOME\r\nline\t2",
    });
    expect(JSON.stringify(launch)).not.toContain("private");
    expect(launch.recipe).toEqual(cloudPlaceholderRecipe("codex", launchId));
    const output = execFileSync("/bin/sh", ["-c", "set -- " + launch.command + '; printf "%s\\0" "$@"'], {
      encoding: "utf8", env: privateLaunchEnvironment(env),
    });
    const launchEnv = `MOSHI_LAUNCH_ID=${launchId}`;
    expect(output.split("\0").slice(0, -1)).toEqual([
      ...hooks,
      "-u",
      "CODEX_ACCESS_TOKEN",
      launchEnv,
      `CODEX_HOME=${env.CODEX_HOME}`,
      `HTTPS_PROXY=${env.HTTPS_PROXY}`,
      "mise", "exec", "--", "codex", "--cloud", "-i", "/a b.jpg", "-i", "/x.png",
      "--", "-i 'test' $HOME\nline    2",
    ]);
  });

  it("always separates a Codex prompt, even with no images, and omits empty prompts", () => {
    expect(parseExtraArgs(buildCodexCloudLaunch({ prompt: "resume" }).command)).toEqual([...hooks, "codex", "--cloud", "--", "resume"]);
    expect(buildCodexCloudLaunch({ prompt: "\0 \t" })).toEqual({ command: [...hooks, "codex", "--cloud"].join(" ") });
  });

  it.each([undefined, "project"])("registers only an inert recipe for AGY Cloud with project %s", (project) => {
    const options = { project, prompt: "send this", envInSession: true, env: { FOO: "hidden", MOSHI_LAUNCH_ID: "stale" } };
    const launch = buildAgyCloudLaunch({ ...options, launchId });
    expect(launch.recipe).toEqual({ agent: "antigravity", launchId, command: [...CLOUD_RECOVERY_COMMAND], args: [], env: {} });
    expect(launch.recipe).toEqual(cloudPlaceholderRecipe("antigravity", launchId));
    expect(launch.command).toContain(`env -u MOSHI_PANE -u MOSHI_DAEMON -u AGY_ADC_AUTH MOSHI_LAUNCH_ID=${launchId}`);
    expect(launch.command).toContain("agy --remote-agent");
    expect(launch.command).not.toMatch(/hidden|stale/u);
    expect(buildAgyCloudLaunch(options)).not.toHaveProperty("recipe");
    expect(() => buildAgyCloudLaunch({ launchId: "invalid" })).toThrow("无效的启动标识");
  });

  it("holds a named project's entire prompt outside the startup command until positive verification", () => {
    const project = "Team's space";
    const launch = buildAgyCloudLaunch({ project, prompt: "  first\tline\r\nsecret\u0007 " });
    expect(parseExtraArgs(launch.command)).toEqual([...agyPrefix, ...agyFlags, "--project", project]);
    expect(launch.afterStart).toBe("first    line\nsecret");
    expect(launch.verifyProjectBeforePrompt).toBe(project);
    expect(buildAgyCloudLaunch({ project, prompt: "   " })).toEqual({ command: launch.command });
    expect(parseExtraArgs(buildAgyCloudLaunch({ prompt: "send this" }).command))
      .toEqual([...agyPrefix, ...agyFlags, "--prompt-interactive", "send this"]);
    expect(parseExtraArgs(buildAgyCloudLaunch({ prompt: "hello" }).command).slice(-2))
      .toEqual(["--prompt-interactive", "hello"]);
    expect(parseExtraArgs(buildAgyCloudLaunch({ prompt: "-i" }).command).slice(-2))
      .toEqual(["--prompt-interactive", " -i"]);
  });

  it("uses the saved Codex environment only when reconnecting without a thread", () => {
    const options = { envId: "env:42", workingDirectory: "/tmp/stub/openProxy" };
    expect(parseExtraArgs(buildCodexCloudReconnectCommand(options))).toEqual([...hooks, "codex", "--cloud", "--env", "env:42"]);
    expect(parseExtraArgs(buildCodexCloudReconnectCommand({ ...options, threadId: "thr:1" })))
      .toEqual([...hooks, "codex", "--cloud", "resume", "thr:1"]);
    expect(() => buildCodexCloudReconnectCommand({ envId: "--bad" })).toThrow("envId");
  });

  it("only resumes explicit IDs", () => {
    expect(parseExtraArgs(buildCodexCloudReconnectCommand({}))).toEqual([...hooks, "codex", "--cloud"]);
    expect(parseExtraArgs(buildCodexCloudReconnectCommand({ workingDirectory: "/tmp/stub/openProxy" })))
      .toEqual([...hooks, "codex", "--cloud", "-C", "/tmp/stub/openProxy"]);
    expect(parseExtraArgs(buildCodexCloudReconnectCommand({ threadId: "thr:1", workingDirectory: "/tmp/stub/openProxy", commandOverride: "npx codex" })))
      .toEqual([...hooks, "npx", "codex", "--cloud", "resume", "thr:1"]);
    expect(parseExtraArgs(buildAgyCloudReconnectCommand({ project: "A B" })))
      .toEqual([...agyPrefix, ...agyFlags, "--project", "A B"]);
    expect(parseExtraArgs(buildAgyCloudReconnectCommand({ project: "A B", conversationId: "abc-1", env: { AGY_ADC_AUTH: "1" } })))
      .toEqual([...agyPrefix, ...agyFlags, "--conversation", "abc-1"]);
    expect(() => buildCodexCloudReconnectCommand({ threadId: "-env" })).toThrow();
    expect(() => buildAgyCloudReconnectCommand({ conversationId: "bad id" })).toThrow();
    expect(() => buildAgyCloudReconnectCommand({ project: "--mode" })).toThrow();
  });
});

describe("Codex staged images", () => {
  const directory = join("/real", "images");
  const options = { imageDirectory: directory };
  const image = join(directory, "image-a0-bB.JPG");

  beforeEach(() => {
    files.realpath.mockReset().mockImplementation(async (path) => path);
    files.stat.mockReset().mockResolvedValue({ isFile: () => true, size: 1 });
  });

  it("returns canonical direct children in order and handles an empty list without filesystem access", async () => {
    await expect(validateCodexCloudImagePaths([])).resolves.toEqual([]);
    expect(files.realpath).not.toHaveBeenCalled();
    files.realpath.mockResolvedValueOnce(directory).mockResolvedValueOnce(image);
    const second = join(directory, "image-0.png");
    await expect(validateCodexCloudImagePaths(["/alias/pic", second], { imageDirectory: "/alias" })).resolves.toEqual([image, second]);
    expect(files.stat).toHaveBeenCalledWith(image);
  });

  it("uses the profile-specific terminal staging directory when none is provided", async () => {
    files.realpath.mockResolvedValueOnce(directory);
    await expect(validateCodexCloudImagePaths([image])).resolves.toEqual([image]);
    expect(files.realpath.mock.calls[0][0]).toMatch(/-images-(?:\d+|user)$/u);
  });

  it("blocks escapes, nested files, unexpected names, control characters and non-files", async () => {
    for (const path of [join(directory, "sub", "image-a.png"), join(directory + "-other", "image-a.png"),
      join(directory, "other.png"), join(directory, "image-abc.jpeg"), image + "\0", image + "\n", image + "\u0085"]) {
      await expect(validateCodexCloudImagePaths([path], options)).rejects.toThrow("staged");
    }
    files.realpath.mockResolvedValueOnce(directory).mockResolvedValueOnce(join("/outside", "image-abc.png"));
    await expect(validateCodexCloudImagePaths([image], options)).rejects.toThrow("staged");
    files.stat.mockResolvedValueOnce({ isFile: () => false, size: 4 });
    await expect(validateCodexCloudImagePaths([image], options)).rejects.toThrow("staged");
    files.realpath.mockRejectedValueOnce(new Error("private directory"));
    await expect(validateCodexCloudImagePaths([image], options)).rejects.toThrow("staged");
  });

  it("accepts exactly 4 MiB encoded and rounds each image up separately", async () => {
    files.stat.mockImplementation(async (path) => ({ isFile: () => true, size: path === image ? 3 * 1024 * 1024 - 3 : 1 }));
    const small = join(directory, "image-f.png");
    await expect(validateCodexCloudImagePaths([image, small], options)).resolves.toEqual([image, small]);
    await expect(validateCodexCloudImagePaths([image, small, small], options)).rejects.toThrow(/图片.*4 MiB.*Base64/u);
  });
});
