import { describe, expect, it } from "vitest";
import { AGENT_CLI_UPDATE_AGENTS, type AgentCliUpdateAgent } from "../../shared/agent-cli-update";
import {
  agentCliUpdateEntry,
  canonicalInstallTarget,
  compareSemver,
  computeInstallId,
  parseCliVersion,
} from "./agent-cli-update-registry";

function plan(
  agent: AgentCliUpdateAgent,
  realPath: string | null,
  installedVersion = "2.0.0",
  platform: NodeJS.Platform = "darwin",
) {
  return agentCliUpdateEntry(agent).planUpdate({
    programPath: "/home/user/.local/bin/" + agentCliUpdateEntry(agent).command,
    realPath,
    installedVersion,
    platform,
  });
}

describe("CLI version normalization", () => {
  it("extracts valid versions from common CLI banners and terminal formatting", () => {
    expect(parseCliVersion("claude 2.1.85 (Claude Code)\n")).toBe("2.1.85");
    expect(parseCliVersion("\u001b[32mcodex-cli v0.126.0-rc.2+sha.7\u001b[0m")).toBe("0.126.0-rc.2+sha.7");
    expect(parseCliVersion("discard 1.2.3.4 or 01.2.3; use 1.2.3")).toBe("1.2.3");
    expect(parseCliVersion("v2.0.0-rc.01")).toBeNull();
    expect(parseCliVersion("missing ./foo-1.2.3.js and abc1.2.3")).toBeNull();
  });

  it("compares release, prerelease, numeric identifiers and metadata in SemVer order", () => {
    const ordered = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta.2",
      "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0", "1.0.11", "1.2.0", "2.0.0"];
    for (let index = 1; index < ordered.length; index++) {
      expect(compareSemver(ordered[index - 1], ordered[index])).toBe(-1);
      expect(compareSemver(ordered[index], ordered[index - 1])).toBe(1);
    }
    expect(compareSemver(" v1.0.0+a ", "1.0.0+b")).toBe(0);
    expect(compareSemver("9007199254740993.0.0", "9007199254740992.0.0")).toBe(1);
    expect(compareSemver("unknown", "0.0.0")).toBe(-1);
  });

  it("preserves padded Cursor dates and strips build hashes, including timestamped builds", () => {
    const parse = agentCliUpdateEntry("cursor").parseVersion!;
    expect(parse("Cursor Agent 2026.02.03-41ac335")).toBe("2026.02.03");
    expect(parse("CLI Version 2026.06.15-03-48-54-da23e37")).toBe("2026.06.15");
    expect(parse("cursor-agent 1.2.3-beta.1")).toBe("1.2.3-beta.1");
    expect(compareSemver("2026.02.03", "2026.2.3")).toBe(0);
  });
});

describe("update registry", () => {
  it("defines the catalog launch command and release source for all eleven agents", () => {
    const entries = AGENT_CLI_UPDATE_AGENTS.map((agent) => {
      const entry = agentCliUpdateEntry(agent);
      return [entry.agent, entry.command, entry.latestSource("2.0.0")];
    });
    expect(entries).toEqual([
      ["claude", "claude", { kind: "claude" }],
      ["codex", "codex", { kind: "github", repo: "openai/codex", tagPrefix: "rust-v" }],
      ["opencode", "opencode", { kind: "npm", package: "@opencode/cli" }],
      ["opencode2", "opencode2", { kind: "npm", package: "@opencode/cli" }],
      ["gemini", "gemini", { kind: "npm", package: "@google/gemini-cli" }],
      ["cursor", "cursor-agent", { kind: "acp-registry", id: "cursor" }],
      ["kimi", "kimi", { kind: "npm", package: "@moonshot-ai/kimi-code" }],
      ["qwen-code", "qwen", { kind: "npm", package: "@qwen-code/qwen-code" }],
      ["copilot", "copilot", { kind: "npm", package: "@github/copilot" }],
      ["grok", "grok", { kind: "npm", package: "@xai-official/grok" }],
      ["codebuddy", "codebuddy", { kind: "npm", package: "@tencent-ai/codebuddy-code" }],
    ]);
    expect(agentCliUpdateEntry("opencode").latestSource("1.99.0")).toEqual({ kind: "npm", package: "opencode-ai" });
    expect(agentCliUpdateEntry("opencode").latestSource("2.0.0-rc.1")).toEqual({ kind: "npm", package: "opencode-ai" });
  });

  it.each(AGENT_CLI_UPDATE_AGENTS)("marks %s manual on Windows and with an unresolved path", (agent) => {
    expect(plan(agent, null)).toEqual({ runnable: false, channel: "unknown", command: expect.any(String) });
    expect(plan(agent, "C:\\cli directory\\bin\\agent.exe", "2.0.0", "win32"))
      .toEqual({ runnable: false, channel: "unknown", command: expect.any(String) });
  });

  it("distinguishes Claude's native, Homebrew, WinGet, legacy npm and unknown installs", () => {
    expect(plan("claude", "/home/user/.local/share/claude/versions/2.0.0", "2.0.0", "linux"))
      .toEqual({ runnable: true, args: ["update"], channel: "native", displayCommand: "claude update" });
    expect(plan("claude", "/opt/homebrew/Caskroom/claude-code@latest/2.0.0/claude"))
      .toEqual({ runnable: false, command: "brew upgrade --cask claude-code@latest", channel: "homebrew" });
    const windows = "C:\\Users\\user\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Anthropic.ClaudeCode_Microsoft.Winget.Source\\claude.exe";
    expect(plan("claude", windows, "2.0.0", "win32"))
      .toEqual({ runnable: false, command: "winget upgrade Anthropic.ClaudeCode", channel: "unknown" });
    expect(plan("claude", windows)).toMatchObject({ channel: "winget", runnable: false });
    expect(plan("claude", "C:\\Users\\user\\AppData\\Local\\Microsoft\\WinGet\\Links\\claude.exe", "2.0.0", "win32"))
      .toMatchObject({ command: "winget upgrade Anthropic.ClaudeCode", channel: "unknown" });
    expect(plan("claude", "/opt/node/node_modules/@anthropic-ai/claude-code/cli.js"))
      .toEqual({ runnable: false, command: "npm install -g @anthropic-ai/claude-code@latest", channel: "npm" });
    expect(plan("claude", "/some/unidentified/claude"))
      .toEqual({ runnable: false, command: "claude update", channel: "unknown" });
  });

  it("checks Codex's version floor and runs codex update on Homebrew >= 0.126.0 while deferring older builds", () => {
    const native = "/home/user/.local/share/codex/codex";
    const npm = "/opt/node/node_modules/@openai/codex/bin/codex.js";
    expect(plan("codex", native, "0.126.0")).toMatchObject({ runnable: true, args: ["update"], channel: "native" });
    expect(plan("codex", npm, "0.126.0")).toMatchObject({ runnable: true, args: ["update"], channel: "npm" });
    expect(plan("codex", npm, "0.126.0-rc.1"))
      .toEqual({ runnable: false, command: "npm install -g @openai/codex@latest", channel: "npm" });
    expect(plan("codex", native, "0.125.9"))
      .toEqual({ runnable: false, command: "curl -fsSL https://chatgpt.com/codex/install.sh | sh", channel: "native" });
    expect(plan("codex", "/opt/homebrew/Caskroom/codex/0.130.0/codex", "0.130.0"))
      .toMatchObject({ runnable: true, args: ["update"], channel: "homebrew" });
    expect(plan("codex", "/usr/local/Cellar/codex/0.125.0/bin/codex", "0.125.0"))
      .toEqual({ runnable: false, command: "brew upgrade codex", channel: "homebrew" });
    expect(plan("codex", "/nix/store/abc-codex/bin/codex", "0.130.0"))
      .toMatchObject({ runnable: false, channel: "unknown" });
    expect(plan("codex", "C:\\Users\\user\\bin\\codex.exe", "0.125.9", "win32"))
      .toEqual({ runnable: false, command: "npm install -g @openai/codex@latest", channel: "unknown" });
  });

  it("gives Gemini's manager-specific commands without offering automatic updates", () => {
    expect(plan("gemini", "/usr/local/Cellar/gemini-cli/1.0.0/bin/gemini"))
      .toEqual({ runnable: false, command: "brew upgrade gemini-cli", channel: "homebrew" });
    const npmCommand = "npm install -g @google/gemini-cli@latest";
    expect(plan("gemini", "/opt/node/node_modules/@google/gemini-cli/dist/index.js"))
      .toEqual({ runnable: false, command: npmCommand, channel: "npm" });
    expect(plan("gemini", "/opt/node/node_modules/@google/gemini-cli-wrapper/dist/index.js"))
      .toEqual({ runnable: false, command: npmCommand, channel: "unknown" });
  });

  it.each([
    ["opencode", "opencode", "upgrade", false], ["opencode2", "opencode2", "upgrade", false],
    ["kimi", "kimi", "update", true], ["qwen-code", "qwen", "update", true],
    ["copilot", "copilot", "update", false], ["grok", "grok", "update", false], ["codebuddy", "codebuddy", "update", false],
  ] as const)("uses the correct subcommand for %s and matches Orca Homebrew rules", (agent, command, subcommand, manualHomebrew) => {
    const args = agent === "kimi" ? [subcommand, "--yes"] : [subcommand];
    expect(plan(agent, "/home/user/.local/bin/" + command, "2.0.0", "linux")).toMatchObject({
      runnable: true, channel: "native", args,
    });
    const formula = agent === "kimi" ? "kimi-code" : agent;
    const brewPlan = plan(agent, "/opt/homebrew/Cellar/" + formula + "/2.0.0/bin/" + command);
    if (manualHomebrew) {
      expect(brewPlan).toEqual({ runnable: false, channel: "homebrew", command: "brew upgrade " + formula });
    } else {
      expect(brewPlan).toMatchObject({ runnable: true, channel: "homebrew", args });
    }
    if (agent === "opencode") {
      expect(plan("opencode", "/opt/homebrew/Cellar/opencode/1.18.0/bin/opencode", "1.18.0"))
        .toEqual({ runnable: false, channel: "homebrew", command: "brew upgrade opencode" });
    }
  });

  it("uses Cursor's updater when the CLI resolves to a verified path", () => {
    expect(plan("cursor", "/home/user/.local/bin/cursor-agent", "2026.02.03", "linux"))
      .toMatchObject({ runnable: true, channel: "native", args: ["update"] });
    expect(plan("cursor", "/opt/homebrew/Caskroom/cursor/2026.02.03/cursor-agent"))
      .toMatchObject({ runnable: true, args: ["update"] });
  });

  it("enforces the Kimi and Qwen boundaries, and exposes the launcher behavior flags", () => {
    expect(agentCliUpdateEntry("kimi").deferredRestart).toBe(true);
    expect(plan("kimi", "/home/user/.local/bin/kimi", "2.0.0")).toMatchObject({ runnable: true, deferredRestart: true });
    expect(plan("kimi", "/home/user/.local/bin/kimi", "1.99.0")).toMatchObject({ runnable: false });
    expect(agentCliUpdateEntry("qwen-code").updatesOutsideLauncher).toBe(true);
    expect(agentCliUpdateEntry("copilot").updatesOutsideLauncher).toBe(true);
    expect(plan("qwen-code", "/home/user/.local/bin/qwen", "0.19.0")).toMatchObject({ runnable: false });
    expect(plan("qwen-code", "/home/user/.local/bin/qwen", "0.20.0")).toMatchObject({ runnable: true });
  });
});

describe("installation identity", () => {
  it("groups binaries and versions under the same Homebrew formula or cask", () => {
    expect(canonicalInstallTarget("/bin/codex", "/opt/homebrew/Cellar/codex/1.0.0/bin/codex")).toBe("/opt/homebrew/Cellar/codex");
    expect(canonicalInstallTarget("/bin/codex2", "/opt/homebrew/Cellar/codex/2.0.0/alt/codex")).toBe("/opt/homebrew/Cellar/codex");
    expect(canonicalInstallTarget("/bin/claude", "/opt/homebrew/Caskroom/claude-code@latest/versions/claude")).toBe("/opt/homebrew/Caskroom/claude-code@latest");
  });

  it("groups scoped packages without conflating distinct install locations", () => {
    const root = "/opt/pnpm/global/node_modules/.pnpm/pkg/node_modules/@opencode/cli";
    expect(canonicalInstallTarget("/bin/opencode2", root + "/dist/opencode2")).toBe(root);
    expect(canonicalInstallTarget("/bin/opencode", root + "/bin/opencode")).toBe(root);
    expect(canonicalInstallTarget("/bin/opencode", "/usr/lib/node_modules/opencode-ai/bin/opencode")).toBe("/usr/lib/node_modules/opencode-ai");
    expect(canonicalInstallTarget("/bin/opencode", "/usr/lib/node_modules/.bin/opencode")).toBe("/usr/lib/node_modules/.bin/opencode");
    expect(canonicalInstallTarget("/bin/agent", "/home/cli/./versions/../agent")).toBe("/home/cli/agent");
    expect(canonicalInstallTarget("/home/user/../user/bin/agent", null)).toBe("/home/user/bin/agent");
    expect(canonicalInstallTarget("C:\\BIN\\agent.exe", "c:\\tools\\temp\\..\\Agent.exe")).toBe("c:/tools/agent.exe");
  });

  it("uses every identity component in the short hash", () => {
    const id = computeInstallId("/bin/a", "/real/a", "/target");
    expect(id).toMatch(/^[0-9a-f]{24}$/u);
    expect(id).toBe(computeInstallId("/bin/a", "/real/a", "/target"));
    expect(new Set([id, computeInstallId("/bin/b", "/real/a", "/target"),
      computeInstallId("/bin/a", null, "/target"), computeInstallId("/bin/a", "/real/a", "/target2")]).size).toBe(4);
  });
});
