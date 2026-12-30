import { execFileSync } from "node:child_process";
import { existsSync, fstatSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { terminalAgent } from "../../shared/agent-catalog";
import type { ProjectContract } from "../../shared/project-contract";
import type { SandboxSettings } from "../../shared/sandbox-contracts";
import { probeBubblewrapAsync } from "../sandbox/BubblewrapSandbox";
import { probeSeatbeltAsync } from "../sandbox/SeatbeltSandbox";
import {
  agentLaunchCommand, agentLaunchFlags, applySandboxToCommand, launchPrompt, MAX_LAUNCH_PROMPT,
  prepareSandboxedTerminalLaunch, resolveEffectiveSandboxProfile, shellFirstCommand, shellWord,
  terminalAgentLaunch, wrapAgentCommandWithSandbox,
} from "./agent-launch";

vi.mock("../sandbox/SeatbeltSandbox", async (importOriginal) => ({
  ...await importOriginal<typeof import("../sandbox/SeatbeltSandbox")>(),
  probeSeatbeltAsync: vi.fn(),
}));
vi.mock("../sandbox/BubblewrapSandbox", async (importOriginal) => ({
  ...await importOriginal<typeof import("../sandbox/BubblewrapSandbox")>(),
  probeBubblewrapAsync: vi.fn(),
}));

/** The words a POSIX shell makes of a command line, read back by sh itself. */
function words(commandLine: string): string[] {
  const out = execFileSync("/bin/sh", ["-c", `set -- ${commandLine}; for word in "$@"; do printf '%s\\0' "$word"; done`], { encoding: "utf8" });
  return out.split("\0").slice(0, -1);
}

describe("agentLaunchCommand", () => {
  it("keeps the Bot's command exactly as before: the Agent, and --model when one is chosen", () => {
    expect(agentLaunchCommand("claude")).toBe("claude");
    expect(agentLaunchCommand("codex", { model: "gpt-5.1-codex" })).toBe("codex --model gpt-5.1-codex");
    expect(agentLaunchCommand("claude", { model: "opus" })).toBe("claude --model opus");
    expect(() => agentLaunchCommand("codex", { model: "bad model;" })).toThrow("无效的模型名称");
    expect(() => agentLaunchCommand("codex", { model: "$(reboot)" })).toThrow("无效的模型名称");
  });

  it("passes the thinking depth as each CLI takes it", () => {
    expect(agentLaunchCommand("claude", { effort: "xhigh" })).toBe("claude --effort xhigh");
    expect(agentLaunchCommand("codex", { effort: "high" })).toBe("codex -c model_reasoning_effort=high");
    expect(() => agentLaunchCommand("claude", { effort: "auto" as never })).toThrow("无效的思考深度");
  });

  it("maps each permission mode to the Agent's own launch flags, and default to none", () => {
    expect(agentLaunchCommand("claude", { permission: "default" })).toBe("claude");
    expect(agentLaunchCommand("claude", { permission: "read-only" })).toBe("claude --permission-mode plan");
    expect(agentLaunchCommand("claude", { permission: "auto" })).toBe("claude --permission-mode auto");
    expect(agentLaunchCommand("claude", { permission: "full" })).toBe("claude --dangerously-skip-permissions");
    expect(agentLaunchCommand("codex", { permission: "read-only" })).toBe("codex --sandbox read-only --ask-for-approval on-request");
    expect(agentLaunchCommand("codex", { permission: "auto" })).toBe("codex --sandbox workspace-write --ask-for-approval on-request");
    expect(agentLaunchCommand("codex", { permission: "full" })).toBe("codex --sandbox danger-full-access --ask-for-approval never");
    expect(() => agentLaunchCommand("codex", { permission: "yolo" as never })).toThrow("无效的权限模式");
  });

  it("gives the first message as the prompt argument, quoted so the shell passes it unchanged", () => {
    const prompt = "修复 resgroup 的锁顺序，然后跑 `make check`\n别动 $HOME 和 'quotes' \\ 也别 !!";
    const line = agentLaunchCommand("claude", { model: "sonnet", effort: "medium", permission: "auto", prompt });
    expect(line.startsWith("claude --model sonnet --effort medium --permission-mode auto '")).toBe(true);
    expect(words(line)).toEqual(["claude", "--model", "sonnet", "--effort", "medium", "--permission-mode", "auto", prompt]);
  });

  it("never lets the prompt read as an option or a subcommand", () => {
    expect(words(agentLaunchCommand("codex", { prompt: "--help me" })).at(-1)).toBe(" --help me");
    expect(words(agentLaunchCommand("claude", { prompt: "update" })).at(-1)).toBe(" update");
    expect(words(agentLaunchCommand("claude", { prompt: "update the readme" })).at(-1)).toBe("update the readme");
    expect(agentLaunchCommand("claude", { prompt: "   \n " })).toBe("claude");
  });

  it("refuses an Agent it does not know", () => {
    expect(() => agentLaunchCommand("bash" as never)).toThrow("只能启动 Claude Code 或 Codex");
  });
});

describe("launchPrompt and shellFirstCommand", () => {
  it("normalises line ends, turns tabs into spaces and drops other control characters", () => {
    expect(launchPrompt("a\r\nb\rc\td\u001b[31m\u0007e")).toBe("a\nb\nc    d[31me");
    expect(() => launchPrompt("x".repeat(MAX_LAUNCH_PROMPT + 1))).toThrow("第一条消息太长");
  });

  it("keeps a shell command's lines and tabs, so each line runs in turn", () => {
    expect(shellFirstCommand("  cd src\r\nmake\t-j8\u001b\n")).toBe("cd src\nmake\t-j8");
  });
});

describe("shellWord", () => {
  it("leaves plain words alone and single-quotes the rest", () => {
    expect(shellWord("model_reasoning_effort=high")).toBe("model_reasoning_effort=high");
    expect(shellWord("it's")).toBe("'it'\\''s'");
    expect(words(`echo ${shellWord("a b'c\n$d")}`)).toEqual(["echo", "a b'c\n$d"]);
  });
});

describe("terminalAgentLaunch", () => {
  it("gives Claude Code and Codex exactly agentLaunchCommand's line with suppression disabled", () => {
    for (const agent of ["claude", "codex"] as const) {
      for (const options of [{}, { model: "opus", effort: "high" as const, permission: "full" as const, prompt: "fix it" }, { permission: "read-only" as const }]) {
        expect(terminalAgentLaunch(agent, { ...options, suppressUpdatePrompt: false })).toEqual({
          command: agentLaunchCommand(agent, options),
          recipe: { agent, args: agentLaunchFlags(agent, options), env: {} },
        });
      }
      // The catalog's permission flags are the ones Moshi has always passed.
      for (const level of ["read-only", "auto", "full"] as const) {
        expect(terminalAgent(agent).permissions[level]).toEqual(agentLaunchFlags(agent, { permission: level }));
      }
    }
  });

  it("suppresses startup updates by default and saves the same defaults in resume recipes", () => {
    expect(terminalAgentLaunch("claude")).toEqual({
      command: "env DISABLE_AUTOUPDATER=1 claude",
      recipe: { agent: "claude", args: [], env: { DISABLE_AUTOUPDATER: "1" } },
    });
    expect(terminalAgentLaunch("codex", { prompt: "fix it" })).toEqual({
      command: "codex -c check_for_update_on_startup=false 'fix it'",
      recipe: { agent: "codex", args: ["-c", "check_for_update_on_startup=false"], env: {} },
    });
  });

  it("preserves explicit environment values and startup arguments, including command overrides", () => {
    expect(terminalAgentLaunch("claude", { env: { DISABLE_AUTOUPDATER: "0" } }).command)
      .toBe("env DISABLE_AUTOUPDATER=0 claude");
    expect(terminalAgentLaunch("codex", { extraArgs: "--config=check_for_update_on_startup=true" }).command)
      .toBe("codex --config=check_for_update_on_startup=true");
    expect(terminalAgentLaunch("codex", { commandOverride: "custom-codex -c check_for_update_on_startup=true" }).command)
      .toBe("custom-codex -c check_for_update_on_startup=true");
    expect(terminalAgentLaunch("aider", { extraArgs: "--no-check-update" }).command)
      .toBe("aider --no-show-release-notes --no-check-update");
    expect(terminalAgentLaunch("claude", { unsetEnv: ["DISABLE_AUTOUPDATER"] }).command)
      .toBe("env -u DISABLE_AUTOUPDATER claude");
  });

  it("puts the launch's id in Claude Code's and Codex's environment, before any other variable", () => {
    expect(terminalAgentLaunch("claude", { effort: "low", prompt: "fix it", launchId: "0a1b2c3d4e5f6a7b" })).toEqual({
      command: "env MOSHI_LAUNCH_ID=0a1b2c3d4e5f6a7b DISABLE_AUTOUPDATER=1 claude --effort low 'fix it'",
      recipe: { agent: "claude", args: ["--effort", "low"], env: { DISABLE_AUTOUPDATER: "1" }, launchId: "0a1b2c3d4e5f6a7b" },
    });
    expect(terminalAgentLaunch("codex", { env: { OPENAI_BASE_URL: "http://x" }, launchId: "0a1b2c3d4e5f6a7b" }).command)
      .toBe("env MOSHI_LAUNCH_ID=0a1b2c3d4e5f6a7b OPENAI_BASE_URL=http://x codex -c check_for_update_on_startup=false");
    expect(() => terminalAgentLaunch("claude", { launchId: "x; reboot" })).toThrow("无效的启动标识");
  });

  it("adds extra arguments and environment to Claude Code and Codex, each word quoted", () => {
    const line = terminalAgentLaunch("claude", { model: "sonnet", extraArgs: `--add-dir "../my lib"`, env: { CLAUDE_CODE_USE_BEDROCK: "1" }, prompt: "hi there" }).command;
    expect(words(line)).toEqual(["env", "CLAUDE_CODE_USE_BEDROCK=1", "DISABLE_AUTOUPDATER=1", "claude", "--model", "sonnet", "--add-dir", "../my lib", "hi there"]);
  });

  it("binds agy to a prompt-free launch recipe with its override, private environment and masks", () => {
    const launchId = "0a1b2c3d4e5f6a7b";
    const launch = terminalAgentLaunch("antigravity", {
      launchId, envInSession: true, env: { PRIVATE: "hidden", MOSHI_LAUNCH_ID: "stale" }, unsetEnv: ["AGY_ADC_AUTH"],
      model: "gemini-4-neon", effort: "high", permission: "read-only", commandOverride: 'mise exec -- "/opt/my bin/agy"',
      extraArgs: '--extra "two words"', prompt: "first message",
    });
    expect(launch.command).toBe('env -u AGY_ADC_AUTH PRIVATE="${MOSHI_AGENT_ENV_PRIVATE}" ' +
      `env MOSHI_LAUNCH_ID=${launchId} AGY_CLI_DISABLE_AUTO_UPDATE=true mise exec -- '/opt/my bin/agy' ` +
      "--model gemini-4-neon --effort high --mode plan --sandbox --extra 'two words' --prompt-interactive 'first message'");
    expect(launch.recipe).toEqual({
      agent: "antigravity", launchId, command: ["mise", "exec", "--", "/opt/my bin/agy"],
      args: ["--model", "gemini-4-neon", "--effort", "high", "--mode", "plan", "--sandbox", "--extra", "two words"],
      env: { PRIVATE: "hidden", AGY_CLI_DISABLE_AUTO_UPDATE: "true" }, unset: ["AGY_ADC_AUTH"],
    });
    expect(terminalAgentLaunch("antigravity", { permission: "full", suppressUpdatePrompt: false })).toEqual({
      command: "agy --dangerously-skip-permissions", recipe: { agent: "antigravity", args: ["--dangerously-skip-permissions"], env: {} },
    });
    for (const bad of ["", "too-short", "0123456789abcdeg", launchId + "0"]) {
      expect(() => terminalAgentLaunch("antigravity", { launchId: bad })).toThrow("无效的启动标识");
    }
  });

  it("keeps AGY variants and fixed-budget models free of effort flags", () => {
    for (const model of ["gemini-4-neon-xhigh", "gemini-pro-orchestrator-neon"]) {
      expect(terminalAgentLaunch("antigravity", { model, effort: "high", suppressUpdatePrompt: false }).command).toBe(`agy --model ${model}`);
    }
    expect(terminalAgentLaunch("antigravity", { model: "gemini-4-neon", effort: "high", suppressUpdatePrompt: false }).command)
      .toBe("agy --model gemini-4-neon --effort high");
    expect(terminalAgentLaunch("antigravity", { effort: "low", suppressUpdatePrompt: false }).command).toBe("agy --effort low");
  });

  it("honors configured flags across overrides and extra arguments", () => {
    expect(agentLaunchCommand("claude", { model: "opus@latest" })).toBe("claude --model opus@latest");
    expect(terminalAgentLaunch("codex", {
      commandOverride: "codex -m existing", extraArgs: "-c model_reasoning_effort=low", model: "other", effort: "high",
    }).recipe?.args).toEqual(["-c", "model_reasoning_effort=low"]);
    expect(terminalAgentLaunch("antigravity", {
      suppressUpdatePrompt: false, extraArgs: "--model=gemini-4-neon-xhigh", model: "other", effort: "high",
    }).command).toBe("agy --model=gemini-4-neon-xhigh");
    expect(terminalAgentLaunch("antigravity", {
      model: "gemini-4-neon", suppressUpdatePrompt: false, extraArgs: "--effort=low", effort: "high",
    }).command)
      .toBe("agy --model gemini-4-neon --effort=low");
  });

  it("starts a catalog Agent with its model, effort and permission flags and its own prompt form", () => {
    expect(words(terminalAgentLaunch("gemini", { model: "gemini-2.5-pro", permission: "full", prompt: "review the diff" }).command))
      .toEqual(["gemini", "-m", "gemini-2.5-pro", "--yolo", "--prompt-interactive", "review the diff"]);
    expect(words(terminalAgentLaunch("copilot", { prompt: "explain main.ts" }).command)).toEqual(["copilot", "--no-auto-update", "-i", "explain main.ts"]);
    expect(words(terminalAgentLaunch("opencode", { model: "anthropic/claude-sonnet-4-5", prompt: "go on" }).command))
      .toEqual(["env", "OPENCODE_DISABLE_AUTOUPDATE=true", "opencode", "--model", "anthropic/claude-sonnet-4-5", "--prompt", "go on"]);
    expect(words(terminalAgentLaunch("grok", { model: "grok-4.7", effort: "xhigh", prompt: "help" }).command))
      .toEqual(["env", "GROK_DISABLE_AUTOUPDATER=1", "grok", "-m", "grok-4.7", "--reasoning-effort", "xhigh", "--", " help"]);
    expect(words(terminalAgentLaunch("cursor", { permission: "auto", prompt: "tidy up the tests" }).command))
      .toEqual(["cursor-agent", "--auto-review", "--disable-auto-update", "tidy up the tests"]);
    expect(terminalAgentLaunch("kiro", {}).command).toBe("kiro-cli chat --tui");
  });

  it("gives full access through the environment where that is the Agent's switch, the user's own value winning", () => {
    expect(terminalAgentLaunch("goose", { permission: "full" }).command).toBe("env GOOSE_MODE=auto goose");
    expect(terminalAgentLaunch("goose", { permission: "full", env: { GOOSE_MODE: "approve" } }).command).toBe("env GOOSE_MODE=approve goose");
  });

  it("keeps the first message apart for an Agent that takes it only once it is up", () => {
    expect(terminalAgentLaunch("qwen-code", { permission: "full", prompt: "  看一下测试为什么失败 \n" }))
      .toEqual({ command: "qwen --approval-mode yolo", afterStart: "看一下测试为什么失败" });
    expect(terminalAgentLaunch("aider", { prompt: "   " })).toEqual({ command: "aider --no-check-update --no-show-release-notes" });
  });

  it("quotes user text so the shell runs nothing of it", () => {
    const line = terminalAgentLaunch("droid", { extraArgs: `'$(touch /tmp/x)' ";" \`id\``, env: { NOTE: "a'b $HOME" }, prompt: "$(rm -rf ~)" }).command;
    expect(words(line)).toEqual(["env", "NOTE=a'b $HOME", "droid", "$(touch /tmp/x)", ";", "`id`", "$(rm -rf ~)"]);
  });

  it("refuses a choice the Agent has no flag for, or a bad value, before anything is typed", () => {
    expect(() => terminalAgentLaunch("aider", { model: "gpt-4o" })).toThrow("不能在启动时选模型");
    expect(() => terminalAgentLaunch("gemini", { effort: "high" })).toThrow("不能在启动时设这个思考深度");
    expect(() => terminalAgentLaunch("grok", { effort: "max" })).toThrow("不能在启动时设这个思考深度");
    expect(() => terminalAgentLaunch("gemini", { permission: "read-only" })).toThrow("没有这个权限模式");
    expect(() => terminalAgentLaunch("opencode", { permission: "full" })).toThrow("没有这个权限模式");
    expect(() => terminalAgentLaunch("gemini", { model: "x; rm -rf ~" })).toThrow("无效的模型名称");
    expect(() => terminalAgentLaunch("gemini", { extraArgs: "'open" })).toThrow("没闭合的引号");
    expect(() => terminalAgentLaunch("gemini", { env: { "BAD NAME": "x" } })).toThrow("无效的环境变量");
    expect(() => terminalAgentLaunch("bash" as never)).toThrow("不认识这个 Agent");
  });
});

it("quotes command overrides as executable words and records them for resume", () => {
  const launch = terminalAgentLaunch("claude", { commandOverride: '\"/opt/my bin/claude\" --profile work', permission: "auto", prompt: "hello" });
  expect(words(launch.command)).toEqual(["env", "DISABLE_AUTOUPDATER=1", "/opt/my bin/claude", "--profile", "work", "--permission-mode", "auto", " hello"]);
  expect(launch.recipe).toMatchObject({ command: ["/opt/my bin/claude", "--profile", "work"] });
  expect(words(terminalAgentLaunch("kiro", { commandOverride: "custom-kiro chat --tui" }).command)).toEqual(["custom-kiro", "chat", "--tui"]);
  expect(() => terminalAgentLaunch("claude", { commandOverride: "'' --bad" })).toThrow();
  expect(words(terminalAgentLaunch("gemini", { commandOverride: "'$(reboot)'" }).command)).toEqual(["$(reboot)"]);
});

it("applies private environment only to the Agent, preserving values even when a shell profile sets the public variable", () => {
  const command = terminalAgentLaunch("gemini", { env: { API_KEY: "private-api-key", NOTE: "a b'c" }, envInSession: true }).command;
  expect(command).not.toContain("private-api-key");
  const output = execFileSync("/bin/sh", ["-c", `set -- ${command}; for word in "$@"; do printf '%s\\0' "$word"; done`], { encoding: "utf8", env: { API_KEY: "profile-value", MOSHI_AGENT_ENV_API_KEY: "private-api-key", MOSHI_AGENT_ENV_NOTE: "a b'c" } });
  expect(output.split("\0").slice(0, -1)).toEqual(["env", "API_KEY=private-api-key", "NOTE=a b'c", "gemini"]);
});

it("applies built-in suppression without a provisioned private variable and keeps a saved override private", () => {
  const withDefault = terminalAgentLaunch("claude", { env: { API_KEY: "private" }, envInSession: true });
  const withOverride = terminalAgentLaunch("claude", { env: { DISABLE_AUTOUPDATER: "0" }, envInSession: true });
  expect(withDefault.command).toBe('env API_KEY="${MOSHI_AGENT_ENV_API_KEY}" env DISABLE_AUTOUPDATER=1 claude');
  expect(withOverride.command).toBe('env DISABLE_AUTOUPDATER="${MOSHI_AGENT_ENV_DISABLE_AUTOUPDATER}" claude');
  expect(withOverride.recipe?.env).toEqual({ DISABLE_AUTOUPDATER: "0" });
});

it("does not append CLI suppression flags onto custom commandOverride wrappers and supports semantic overrides and codebuddy env", () => {
  expect(words(terminalAgentLaunch("cursor", { commandOverride: "/opt/bin/my-cursor-wrapper" }).command))
    .toEqual(["/opt/bin/my-cursor-wrapper"]);
  expect(words(terminalAgentLaunch("cursor", { commandOverride: "/opt/bin/my-cursor-wrapper", suppressUpdatePrompt: true }).command))
    .toEqual(["/opt/bin/my-cursor-wrapper", "--disable-auto-update"]);
  expect(words(terminalAgentLaunch("cursor", { extraArgs: "--auto-update" }).command))
    .toEqual(["cursor-agent", "--auto-update"]);
  expect(words(terminalAgentLaunch("aider", { extraArgs: "--check-update" }).command))
    .toEqual(["aider", "--no-show-release-notes", "--check-update"]);
  expect(words(terminalAgentLaunch("codebuddy").command))
    .toEqual(["env", "DISABLE_AUTOUPDATER=1", "codebuddy"]);
});

describe("local agent sandbox launch", () => {
  const settings: SandboxSettings = { mode: "workspace-write", networkAccess: "loopback", autoApplyProjectContract: true };
  const contract = (sandbox: ProjectContract["sandbox"]): ProjectContract => ({ version: 1, name: "Sample", sandbox });
  let workspaceRoot: string;

  beforeEach(async () => {
    vi.mocked(probeSeatbeltAsync).mockReset().mockResolvedValue(false);
    vi.mocked(probeBubblewrapAsync).mockReset();
    workspaceRoot = await realpath(await mkdtemp(join(tmpdir(), "elo-agent-sandbox-")));
    await mkdir(join(workspaceRoot, ".git"));
  });

  afterEach(async () => {
    await rm(workspaceRoot, { recursive: true, force: true });
  });

  it("keeps the global off policy even when the project requests sandboxing", () => {
    expect(resolveEffectiveSandboxProfile(workspaceRoot, { ...settings, mode: "off" }, contract({ mode: "read-only", network: "none" })))
      .toEqual({ workspaceRoot, mode: "off", networkAccess: "loopback" });
  });

  it("keeps the stricter mode and network in either direction", () => {
    expect(resolveEffectiveSandboxProfile(workspaceRoot, settings, contract({ mode: "off", network: "full" })))
      .toEqual({ workspaceRoot, mode: "workspace-write", required: true, networkAccess: "loopback" });
    expect(resolveEffectiveSandboxProfile(workspaceRoot, settings, contract({ mode: "read-only", network: "none", additionalWritePaths: ["output"] })))
      .toEqual({ workspaceRoot, mode: "read-only", required: true, networkAccess: "none" });
    expect(resolveEffectiveSandboxProfile(workspaceRoot, { ...settings, mode: "read-only" }, contract({ mode: "workspace-write" })))
      .toEqual({ workspaceRoot, mode: "read-only", required: true, networkAccess: "loopback" });
  });

  it("leaves an off launch unchanged and bypasses both contract loading and capability probes", async () => {
    await writeFile(join(workspaceRoot, "elo.yaml"), "broken syntax\n");
    const line = agentLaunchCommand("codex", { effort: "high", prompt: "read a file" });
    const [command, ...args] = words(line);
    const env = { PATH: "/usr/bin", TMPDIR: "/custom/tmp" };
    await expect(wrapAgentCommandWithSandbox(command, args, workspaceRoot, { ...settings, mode: "off" }, { env }))
      .resolves.toEqual({ command, args, cwd: workspaceRoot, backend: "none", env });
    expect(probeSeatbeltAsync).not.toHaveBeenCalled();
    expect(probeBubblewrapAsync).not.toHaveBeenCalled();
  });

  it("wraps workspace-write with Seatbelt and applies grants and network policy discovered in elo.yaml", async () => {
    vi.mocked(probeSeatbeltAsync).mockResolvedValue(true);
    await writeFile(join(workspaceRoot, "elo.yaml"), [
      "version: 1", "name: Sample", "sandbox:", "  network: none",
      "  additionalReadPaths: [toolchain]", "  additionalWritePaths: [output]", "",
    ].join("\n"));
    const launch = await wrapAgentCommandWithSandbox("claude", ["--model", "sonnet", "read a file"], workspaceRoot, settings, { env: {} });
    try {
      expect(launch).toMatchObject({ backend: "seatbelt", command: "/usr/bin/sandbox-exec", cwd: workspaceRoot });
      expect(launch.args.slice(2)).toEqual(["--", "claude", "--model", "sonnet", "read a file"]);
      expect(launch.args[1]).toContain("(deny network* system-socket)");
      expect(launch.args[1]).toContain(`(subpath "${join(workspaceRoot, "toolchain")}")`);
      expect(launch.args[1].split("(allow file-write*")[1]).toContain(`(subpath "${join(workspaceRoot, "output")}")`);
      expect(launch.env.TMPDIR && existsSync(launch.env.TMPDIR)).toBe(true);
    } finally {
      launch.cleanup?.();
    }
    expect(launch.env.TMPDIR && existsSync(launch.env.TMPDIR)).toBe(false);
  });

  it.each(["workspace-write", "read-only"] as const)("wraps %s with bubblewrap and returns the seccomp descriptor", async (mode) => {
    vi.mocked(probeBubblewrapAsync).mockResolvedValue("/usr/bin/bwrap");
    const launch = await wrapAgentCommandWithSandbox("codex", ["read a file"], workspaceRoot, settings, {
      projectContract: contract({ mode, network: "none" }),
      env: { PATH: "/usr/bin", LD_PRELOAD: "/outside/fixture.so", DYLD_INSERT_LIBRARIES: "/outside/fixture.dylib" },
    });
    try {
      expect(probeBubblewrapAsync).toHaveBeenCalledWith("none");
      expect(launch).toMatchObject({ backend: "bubblewrap", command: "/usr/bin/bwrap", env: { PATH: "/usr/bin", TMPDIR: "/tmp" } });
      const bind = launch.args.indexOf(mode === "workspace-write" ? "--bind" : "--ro-bind");
      expect(launch.args.slice(bind + 1, bind + 3)).toEqual([workspaceRoot, workspaceRoot]);
      expect(launch.args.slice(-5)).toEqual(["--seccomp", "3", "--", "codex", "read a file"]);
      expect(launch.extraStdio).toEqual([expect.any(Number)]);
      expect(fstatSync(launch.extraStdio![0]).isFile()).toBe(true);
    } finally {
      launch.cleanup?.();
    }
  });

  it("skips contract loading when disabled and fails closed when no usable backend exists", async () => {
    await writeFile(join(workspaceRoot, "elo.yaml"), "broken syntax\n");
    await expect(wrapAgentCommandWithSandbox("codex", [], workspaceRoot, settings)).rejects.toThrow("Expected a mapping entry");
    expect(probeSeatbeltAsync).not.toHaveBeenCalled();
    await expect(wrapAgentCommandWithSandbox("codex", [], workspaceRoot, { ...settings, autoApplyProjectContract: false }))
      .rejects.toThrow("No compatible OS sandbox backend");
    expect(probeBubblewrapAsync).toHaveBeenCalledWith("loopback");
  });

  it("checks locality before probing and passes disabled remote launches through", async () => {
    await expect(applySandboxToCommand("codex", ["app-server"], workspaceRoot, { settings, local: false }))
      .rejects.toThrow("Required OS sandbox is unavailable for this remote host");
    await expect(applySandboxToCommand("codex", ["app-server"], workspaceRoot, {
      settings: { ...settings, mode: "off" }, local: false, env: { PATH: "/usr/bin" },
    })).resolves.toMatchObject({ command: "codex", args: ["app-server"], env: { PATH: "/usr/bin" }, backend: "none" });
    expect(probeSeatbeltAsync).not.toHaveBeenCalled();
    expect(probeBubblewrapAsync).not.toHaveBeenCalled();
  });

  it("stages argv and the seccomp descriptor for a shell in an existing PTY", async () => {
    const bwrap = join(workspaceRoot, "fake bwrap");
    const output = join(workspaceRoot, "seccomp");
    await writeFile(bwrap, [
      "#!/bin/sh",
      'while [ "$1" != -- ]; do shift; done; shift',
      `/bin/cat <&3 > ${shellWord(output)} || exit 1`,
      'exec "$@"',
    ].join("\n"), { mode: 0o700 });
    vi.mocked(probeBubblewrapAsync).mockResolvedValue(bwrap);
    const literal = "a 'literal'\n$(false)";
    const prepared = await prepareSandboxedTerminalLaunch(
      `/usr/bin/printf %s ${shellWord(literal)}`, workspaceRoot, settings, true,
    );
    try {
      const [shell, script] = words(prepared!.command);
      expect(prepared!.command).not.toContain(literal);
      expect(execFileSync(shell, [script], { encoding: "utf8" })).toBe(literal);
      expect(existsSync(script)).toBe(false);
      expect(existsSync(output)).toBe(true);
    } finally {
      await prepared?.cleanup();
    }
  });
});
