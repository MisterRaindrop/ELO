import { describe, expect, it } from "vitest";
import { findNestedAgents, normaliseCommandName, parseDetailedPsRows, parsePsRows, treeHasAgent } from "./process-info";

describe("normaliseCommandName (tmux parse_window_name)", () => {
  it("reports a login shell, a path and a quoted command the way tmux does", () => {
    expect(normaliseCommandName("-zsh")).toBe("zsh");
    expect(normaliseCommandName("/bin/bash")).toBe("bash");
    expect(normaliseCommandName("exec vim file.txt")).toBe("vim");
    expect(normaliseCommandName('"node" script.js')).toBe("node");
    expect(normaliseCommandName("")).toBe("");
  });

  it("keeps Claude Code's native build as its bare version, as BotSupervisor expects", () => {
    // ~/.local/share/claude/versions/2.0.14 runs as a process named after the file.
    expect(normaliseCommandName("2.0.14")).toMatch(/^\d+\.\d+\.\d+$/u);
    expect(normaliseCommandName("/Users/me/.local/share/claude/versions/2.0.14")).toBe("2.0.14");
  });
});

describe("findNestedAgents", () => {
  const discover = (ps: string, rootPid = 100) => findNestedAgents(parseDetailedPsRows(ps), rootPid);

  it("requires a strictly higher ancestor agent inside the terminal tree", () => {
    expect(discover("100 1 zsh\n110 100 codex\n120 100 claude\n130 110 sh -c tool\n140 130 agy\n150 1 gemini\n160 150 codex"))
      .toEqual([{ pid: 140, agent: "antigravity", command: "agy" }]);
    expect(discover("100 1 codex\n110 100 claude")).toEqual([{ pid: 110, agent: "claude", command: "claude" }]);
    expect(discover("90 1 claude\n100 90 zsh\n110 100 codex")).toEqual([]);
  });

  it.each([
    ["node /opt/@openai/codex/bin/codex.js", "/opt/bin/codex", "codex"],
    ["bun /opt/@google/gemini-cli/dist/index.js", "gemini", "gemini"],
    ["npx --yes @anthropic-ai/claude-code", "claude", "claude"],
    ["npm exec -- codex", "codex", "codex"],
    ["npm exec -p @openai/codex -- codex", "codex", "codex"],
    ["bun run /opt/@qwen-code/qwen-code/dist/index.js", "qwen", "qwen"],
    ["deno run /tools/qwen", "qwen", "qwen"],
  ])("collapses immediate %s wrappers without double counting", (wrapper, child, agent) => {
    expect(discover(`100 1 zsh\n110 100 ${wrapper}\n120 110 ${child}`)).toEqual([]);
    expect(discover(`100 1 agy\n110 100 ${wrapper}\n120 110 ${child}`))
      .toEqual([{ pid: 120, agent, command: child }]);
  });

  it("does not collapse a separately invoked agent of the same kind", () => {
    expect(discover("100 1 codex\n110 100 sh -c codex exec\n120 110 node /opt/@openai/codex/bin/codex.js\n130 120 codex exec task"))
      .toEqual([{ pid: 130, agent: "codex", command: "codex exec task" }]);
    expect(discover("100 1 claude\n110 100 claude nested")).toHaveLength(1);
    expect(discover("100 1 node /opt/@anthropic-ai/claude-code/cli.js\n110 100 sh -c claude\n120 110 claude nested"))
      .toEqual([{ pid: 120, agent: "claude", command: "claude nested" }]);
  });

  it.each(["codex app-server", "codex -c model=x app-server", "node /opt/@openai/codex/bin/codex.js app-server"])
    ("excludes %s and the sessions served by it", (server) => {
      expect(discover(`100 1 claude\n110 100 ${server}\n120 110 codex exec task`)).toEqual([]);
      expect(discover(`100 1 ${server}\n110 100 claude`)).toEqual([]);
      expect(discover("100 1 claude\n110 100 codex exec app-server")).toHaveLength(1);
    });

  it("collapses package launchers across their intermediate shell", () => {
    const launch = "110 100 npm exec -- codex\n120 110 sh -c codex\n130 120 node /opt/@openai/codex/bin/codex.js\n140 130 codex";
    expect(discover(`100 1 zsh\n${launch}`)).toEqual([]);
    expect(discover(`100 1 claude\n${launch}`)).toEqual([{ pid: 140, agent: "codex", command: "codex" }]);
    expect(discover("100 1 claude\n110 100 sh -c codex\n120 110 codex")).toEqual([{ pid: 120, agent: "codex", command: "codex" }]);
  });

  it.each(["claude", "codex", "antigravity", "agy", "gemini", "opencode", "goose", "aider", "pi", "kimi", "qwen"])
    ("recognizes %s and bounds its command hint", (name) => {
      const result = discover(`100 1 claude\n110 100 /tools/${name} ${"x".repeat(100)}`);
      expect(result).toMatchObject([{ pid: 110, agent: name === "agy" ? "antigravity" : name }]);
      expect(result[0].command).toHaveLength(80);
    });

  it("matches package scripts and native Claude while ignoring agents mentioned in arguments", () => {
    expect(discover("100 1 claude\n110 100 node --no-warnings /opt/@mariozechner/pi-coding-agent/dist/cli.js\n120 100 /home/me/claude/versions/2.1.3"))
      .toMatchObject([{ agent: "pi" }, { agent: "claude" }]);
    expect(discover("100 1 claude\n110 100 echo codex\n120 100 cat /tmp/claude\n130 100 node server.js codex\n140 100 sh -c gemini\n150 100 /tools/2.1.3"))
      .toEqual([]);
  });

  it("deduplicates PIDs, handles unsorted rows and stops on malformed cyclic ancestry", () => {
    expect(discover("120 110 codex\n110 100 sh\n100 1 claude\n120 110 codex" )).toHaveLength(1);
    expect(discover("100 110 claude\n110 100 codex")).toHaveLength(1);
  });
});

describe("treeHasAgent", () => {
  const ps = [
    "  100     1 -zsh",
    "  200   100 node /opt/homebrew/bin/codex --model x",
    "  300     1 /usr/local/bin/claude",
    "  400   100 node /srv/claude-notes/tool.js",
  ].join("\n");

  it("finds claude or codex by program name under the root only", () => {
    const rows = parsePsRows(ps);
    expect(treeHasAgent(rows, 100)).toBe(true);
    expect(treeHasAgent(rows, 400)).toBe(false);
    expect(treeHasAgent(parsePsRows("  100 1 -zsh\n  400 100 node /srv/claude-notes/tool.js"), 100)).toBe(false);
  });
});
