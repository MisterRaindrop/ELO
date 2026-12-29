import builtinAgents from "../../crates/elo-agents/src/builtin_agents.json";
import { describe, expect, it } from "vitest";
import {
  acpAgents,
  agentOfProcess,
  inferAgentFromSessionName,
  agentPermissions,
  agentsFromCommands,
  detectionCommands,
  isTerminalAgentId,
  terminalAgent,
  terminalAgentIds,
  terminalAgentLabel,
  terminalAgents,
} from "./agent-catalog";

describe("agent catalog", () => {
  it("describes every Agent with a launch command found among its own detection names", () => {
    expect(terminalAgents.map((agent) => agent.id)).toEqual([...terminalAgentIds]);
    expect(new Set(terminalAgentIds).size).toBe(terminalAgentIds.length);
    for (const agent of terminalAgents) {
      expect(agent.label, agent.id).toBeTruthy();
      expect(agent.glyph.length, agent.id).toBeGreaterThan(0);
      expect(agent.glyph.length, agent.id).toBeLessThanOrEqual(2);
      expect(agent.homepage, agent.id).toMatch(/^https:\/\//u);
      expect(agent.detect, agent.id).toContain(agent.launch[0]);
      for (const name of [...agent.detect, ...(agent.requires ?? [])]) expect(name).toMatch(/^[A-Za-z0-9._-]+$/u);
      for (const word of agent.launch) expect(word).not.toMatch(/\s/u);
    }
  });

  it("covers the Agents Orca launches, Claude Agent Teams (Orca's own wrapper) aside", () => {
    for (const id of ["gemini", "qwen-code", "kimi", "opencode", "cursor", "copilot", "goose", "aider", "amp", "kiro", "aug", "droid"]) {
      expect(isTerminalAgentId(id), id).toBe(true);
    }
    expect(isTerminalAgentId("claude-agent-teams")).toBe(false);
    expect(isTerminalAgentId("bash")).toBe(false);
    expect(terminalAgentLabel("aug")).toBe("Auggie");
    expect(terminalAgentLabel("nope")).toBeUndefined();
  });

  it("probes each launch command and required command once", () => {
    const commands = detectionCommands();
    expect(new Set(commands).size).toBe(commands.length);
    expect(commands).toEqual(expect.arrayContaining(["kiro-cli", "auggie", "codebuddy", "cn", "dsh-tui", "dsh", "acli"]));
    expect(commands).not.toContain("cbc");
    expect(commands).not.toContain("kimi-code");
  });

  it("counts an Agent installed only when the command its launch types is there, with what it requires", () => {
    expect(agentsFromCommands(["kimi", "qwen", "cursor-agent"])).toEqual(["qwen-code", "kimi", "cursor"]);
    // An alias alone would advertise a launch the host cannot run.
    expect(agentsFromCommands(["cbc", "kimi-code", "qoder", "mistral-vibe", "dst"])).toEqual([]);
    expect(agentsFromCommands(["cbc", "codebuddy"])).toEqual(["codebuddy"]);
    expect(agentsFromCommands(["dsh-tui"])).toEqual([]);
    expect(agentsFromCommands(["dsh-tui", "dsh"])).toEqual(["dsh"]);
    expect(agentsFromCommands(["claude", "codex"])).toEqual(["claude", "codex"]);
  });

  it("launches every Agent with a command a detection run looks for", () => {
    const probed = new Set(detectionCommands());
    for (const agent of terminalAgents) {
      expect(probed.has(agent.launch[0]), agent.id).toBe(true);
      expect(agentsFromCommands([agent.launch[0], ...(agent.requires ?? [])]), agent.id).toContain(agent.id);
    }
  });

  it("names the Agent of a terminal's process only when the process name says so", () => {
    expect(agentOfProcess("cursor-agent")).toBe("cursor");
    expect(agentOfProcess("zcode-cli")).toBe("zcode");
    expect(agentOfProcess("/home/me/.local/bin/goose")).toBe("goose");
    expect(agentOfProcess("node")).toBeUndefined();
    // Atlassian's acli and the dsh remote shell run other programs under those names.
    expect(agentOfProcess("acli")).toBeUndefined();
    expect(agentOfProcess("dsh")).toBeUndefined();
    expect(agentOfProcess("zsh")).toBeUndefined();
    expect(agentOfProcess("")).toBeUndefined();
  });

  it("offers a permission level only where the Agent has a flag or setting for it", () => {
    expect(agentPermissions("claude")).toEqual(["default", "read-only", "auto", "full"]);
    expect(agentPermissions("codex")).toEqual(["default", "read-only", "auto", "full"]);
    expect(agentPermissions("cursor")).toEqual(["default", "auto", "full"]);
    expect(agentPermissions("gemini")).toEqual(["default", "full"]);
    expect(agentPermissions("goose")).toEqual(["default", "full"]);
    // OpenCode's and Kilocode's TUIs dropped their skip-permissions flag.
    expect(agentPermissions("opencode")).toEqual(["default"]);
    expect(agentPermissions("kilo")).toEqual(["default"]);
  });

  it("keeps hooks to Claude Code, Codex, and Antigravity, and gives Bots the non-builtin Agents with an ACP server", () => {
    expect(terminalAgents.filter((agent) => agent.hooks).map((agent) => agent.id)).toEqual(["claude", "codex", "antigravity"]);
    const acp = acpAgents().map((agent) => agent.id);
    expect(acp).toEqual(expect.arrayContaining(["gemini", "qwen-code", "kimi", "opencode", "cursor", "copilot", "goose", "kiro", "aug", "droid", "antigravity"]));
    expect(acp).not.toContain("claude");
    expect(acp).not.toContain("codex");
    expect(acp).not.toContain("aider");
    expect(terminalAgent("kiro").acp).toEqual(["acp", "--agent-engine", "v3", "--auth-method", "cli"]);
  });
});


it.each([
  ["codex-aarch64-apple-darwin", "codex"], ["/opt/bin/codex-x86_64-unknown-linux-musl", "codex"],
  ["codex-0.77.0", "codex"], ["claude-code", "claude"], ["2.1.3", undefined],
  ["/Users/me/.local/share/claude/versions/2.1.3", "claude"],
  ["codex-helper", undefined], ["2.1.3-other-tool.js", undefined], ["my-codex", undefined],
])("detects platform/version process %s without matching arbitrary helper binaries", (command, expected) => {
  expect(agentOfProcess(command)).toBe(expected);
});

it("infers only complete known agent suffixes in generated session names", () => {
  for (const id of terminalAgentIds) expect(inferAgentFromSessionName(`project-${id}`)).toBe(id);
  expect(inferAgentFromSessionName("moshi-ios-1fa38f32-codex:1.0")).toBe("codex");
  for (const name of ["codex", "project-codex-helper", "project-not-an-agent", "project-my-claude-copy", "-codex"]) expect(inferAgentFromSessionName(name)).toBeUndefined();
  for (const command of ["zsh", "bash", "vim", "/bin/sleep"]) expect(inferAgentFromSessionName("custom-codex", command)).toBeUndefined();
  expect(inferAgentFromSessionName("project-codex", "node")).toBe("codex");
});

it("matches all 44 Rust built-in agents across every catalog field", () => {
  expect(terminalAgents).toHaveLength(44);
  expect(terminalAgents).toEqual(builtinAgents);
});
