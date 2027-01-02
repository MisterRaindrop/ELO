import { describe, expect, it } from "vitest";
import { applyHookEvent, isAgentCommand, isShellCommand, markState } from "./agent-state";
import { checkExpectations } from "../server/agent-requests";
import { hookDetail, walkToRoot } from "../moshi-pane";
import { daemonStateKey } from "./hook-files";

function terminal(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getOption: (key: string) => values.get(key),
    setOptions: (set: Record<string, string | null>) => {
      for (const [key, value] of Object.entries(set)) value === null ? values.delete(key) : values.set(key, value);
      return true;
    },
    get: (key: string) => values.get(key),
  };
}

describe("daemon terminal Agent state (the hook script's rules)", () => {
  it("counts every event, opens and closes permission requests like the tmux hook", () => {
    const t = terminal();
    expect(applyHookEvent(t, { agent: "claude", event: "SessionStart", detail: "", nowSec: 5 })).toBe(1);
    expect(Object.fromEntries(t.values)).toEqual({
      "@moshi_state": "idle", "@moshi_agent": "claude", "@moshi_event": "SessionStart", "@moshi_seq": "1",
      "@moshi_permseq": "", "@moshi_ts": "5", "@moshi_detail": "",
    });
    applyHookEvent(t, { agent: "claude", event: "PermissionRequest", detail: "make", nowSec: 6 });
    expect(t.values.get("@moshi_permseq")).toBe("2");
    applyHookEvent(t, { agent: "claude", event: "PostToolUse", detail: "ls", nowSec: 7 });
    expect(t.values.get("@moshi_state")).toBe("waiting_permission");
    expect(t.values.get("@moshi_detail")).toBe("make");
    expect(t.values.get("@moshi_permseq")).toBe("2");
    applyHookEvent(t, { agent: "claude", event: "PostToolUseFailure", detail: "make", nowSec: 8 });
    expect(t.values.get("@moshi_state")).toBe("working");
    expect(t.values.get("@moshi_permseq")).toBe("");
    expect(applyHookEvent(t, { agent: "claude", event: "Notification", detail: "", nowSec: 9 })).toBeUndefined();
    expect(t.values.get("@moshi_seq")).toBe("4");
    applyHookEvent(t, { agent: "codex", event: "Interrupt", detail: "", nowSec: 9 });
    applyHookEvent(t, { agent: "codex", event: "SessionEnd", detail: "", nowSec: 9 });
    expect(t.values.get("@moshi_state")).toBe("ended");
  });

  it("treats a non-numeric counter as 0, like the hook", () => {
    const t = terminal({ "@moshi_seq": "x" });
    expect(applyHookEvent(t, { agent: "codex", event: "Stop", detail: "", nowSec: 1 })).toBe(1);
    expect(markState(t, { state: "working", event: "MoshiPromptGone", expectSeq: 0 })).toBe(false);
    expect(markState(t, { state: "working", event: "MoshiPromptGone", expectSeq: 1 })).toBe(true);
    expect(t.values.get("@moshi_seq")).toBe("2");
  });

  it("checks guarded writes in tmux's order and with its comparisons", () => {
    const fill = { foreground: "agent" as const, state: ["idle", ""], seq: 0 };
    expect(checkExpectations(fill, terminal(), "zsh", undefined)).toBe("shell");
    expect(checkExpectations(fill, terminal({ "@moshi_state": "working" }), "zsh", undefined)).toBe("shell");
    expect(checkExpectations(fill, terminal(), "cat", undefined)).toBeUndefined();
    expect(checkExpectations(fill, terminal({ "@moshi_state": "working" }), "cat", undefined)).toBe("stale");
    expect(checkExpectations({ ...fill, seq: 3 }, terminal({ "@moshi_seq": "2" }), "cat", undefined)).toBe("stale");
    // A string seq compares raw: an unset counter is "", not "0".
    expect(checkExpectations({ state: ["working"], seq: "0" }, terminal({ "@moshi_state": "working" }), "cat", undefined)).toBe("stale");
    expect(checkExpectations({ state: ["waiting_permission"], permissionSeq: "" }, terminal({ "@moshi_state": "waiting_permission" }), "x", undefined)).toBeUndefined();
    expect(checkExpectations({ foreground: "shell" }, terminal(), "claude", undefined)).toBe("busy");
    const paste = { agentInTree: true };
    expect(checkExpectations(paste, terminal(), "", undefined)).toBe("not_agent");
    expect(checkExpectations(paste, terminal(), "-zsh", undefined)).toBe("not_agent");
    expect(checkExpectations(paste, terminal(), "2.1.7", undefined)).toBeUndefined();
    expect(checkExpectations(paste, terminal(), "node", undefined)).toBe("needs_tree");
    expect(checkExpectations(paste, terminal(), "node", false)).toBe("not_agent");
    expect(checkExpectations(paste, terminal(), "node", true)).toBeUndefined();
  });

  it("names shells and Agents as tmux's patterns do", () => {
    for (const name of ["bash", "zsh", "sh", "fish", "dash", "ksh", "tcsh", "-zsh"]) expect(isShellCommand(name)).toBe(true);
    expect(isShellCommand("node")).toBe(false);
    for (const name of ["claude", "Claude", "codex-aarch64", "2.0.14"]) expect(isAgentCommand(name)).toBe(true);
    for (const name of ["node", "CLAUDE", "python3.12"]) expect(isAgentCommand(name)).toBe(false);
  });
});

describe("moshi-pane parsing", () => {
  it("cuts the detail, session id and marker as the hook script's sed and grep do", () => {
    expect(hookDetail("PermissionRequest", '{"tool_name":"Bash","tool_input":{"command":"rm -rf build"}}')).toBe("rm -rf build");
    expect(hookDetail("PreToolUse", '{"tool_name":"mcp__x"}')).toBe("mcp__x");
    expect(hookDetail("Stop", '{"tool_input":{"command":"x"}}')).toBe("");
    expect(hookDetail("PostToolUse", `{"command":"${"a".repeat(400)}"}`)).toHaveLength(300);
  });

  it.each([["npx -y antigravity-cli", "agy", "antigravity"], ["npm exec -- codex", "codex", "codex"]])
    ("keeps an intermediate shell under %s in one logical invocation", (launcher, binary, agent) => {
      const rows = new Map([
        [20, { ppid: 10, command: launcher }], [30, { ppid: 20, command: "sh -c tool" }],
        [40, { ppid: 30, command: binary }], [50, { ppid: 40, command: "sh -c hook" }],
      ]);
      expect(walkToRoot(rows, 50, 10, agent)).toEqual({ inside: true, served: false, agent: 40, top: 20 });
    });

  it("attributes a dedicated Codex stdio server to the nested agent and excludes shared servers", () => {
    const rows = new Map([
      [10, { ppid: 1, command: "zsh" }],
      [20, { ppid: 10, command: "agy" }],
      [30, { ppid: 20, command: "node /opt/homebrew/bin/agent-router run codex --session abc" }],
      [40, { ppid: 30, command: "codex -c model=x app-server --stdio" }],
      [50, { ppid: 40, command: "sh -c hook" }],
    ]);
    expect(walkToRoot(rows, 50, 10, "codex")).toEqual({ inside: true, served: false, nested: true, top: 20, agent: 40 });
    expect(walkToRoot(rows, 50, 40, "codex")).toMatchObject({ inside: true, served: false, agent: 40 });
    rows.set(20, { ppid: 10, command: "node /pkg/antigravity-cli/dist/index.js" });
    rows.set(40, { ppid: 30, command: "codex exec app-server" });
    expect(walkToRoot(rows, 50, 10, "codex")).toMatchObject({ inside: true, served: false, nested: true, agent: 40 });
    for (const command of ["codex app-server", "codex app-server --listen ws://localhost:8000", "codex app-server --stdio-extra"]) {
      rows.set(40, { ppid: 30, command });
      expect(walkToRoot(rows, 50, 10, "codex")).toEqual({ inside: false, served: true });
      expect(walkToRoot(rows, 50, 40, "codex")).toEqual({ inside: false, served: true });
    }
  });

  it("walks from the hook's parent to the terminal root, stopping at an app-server", () => {
    const rows = new Map([
      [30, { ppid: 20, command: "sh -c hook" }],
      [20, { ppid: 10, command: "claude" }],
      [10, { ppid: 1, command: "-zsh" }],
      [40, { ppid: 10, command: "codex app-server --listen" }],
      [41, { ppid: 40, command: "sh" }],
    ]);
    // top: the program the terminal's shell runs, the Agent the hook came from.
    expect(walkToRoot(rows, 30, 10)).toEqual({ inside: true, served: false, top: 20 });
    expect(walkToRoot(rows, 20, 10)).toEqual({ inside: true, served: false, top: 20 });
    expect(walkToRoot(rows, 41, 10)).toEqual({ inside: false, served: true });
    expect(walkToRoot(rows, 30, undefined)).toEqual({ inside: false, served: false });
    expect(walkToRoot(rows, 999, 10)).toEqual({ inside: false, served: false });
  });

  it("names the Agent process a hook came from: its nearest ancestor that is the Agent, not the shell's program", () => {
    // Claude started `claude -p` through its Bash tool; both run hooks from inside the terminal.
    const rows = new Map([
      [60, { ppid: 50, command: "/bin/sh -c hook" }],
      [50, { ppid: 40, command: "claude -p 'summarise the diff'" }],
      [40, { ppid: 30, command: "/bin/bash -c claude -p 'summarise the diff'" }],
      [35, { ppid: 20, command: "/bin/sh -c hook" }],
      [30, { ppid: 20, command: "/bin/zsh -c source snapshot; eval cmd" }],
      [20, { ppid: 10, command: "claude --effort low" }],
      [10, { ppid: 1, command: "-zsh" }],
    ]);
    expect(walkToRoot(rows, 60, 10, "claude")).toMatchObject({ inside: true, top: 20, agent: 50 });
    expect(walkToRoot(rows, 35, 10, "claude")).toMatchObject({ inside: true, top: 20, agent: 20 });
    // Codex installed through npm: node runs codex.js, which runs the native binary that runs hooks.
    const codex = new Map([
      [70, { ppid: 65, command: "sh -c hook" }],
      [65, { ppid: 60, command: "/usr/lib/node_modules/@openai/codex/vendor/x86_64/codex/codex resume" }],
      [60, { ppid: 10, command: "node /usr/bin/codex resume" }],
      [10, { ppid: 1, command: "-bash" }],
    ]);
    expect(walkToRoot(codex, 70, 10, "codex")).toMatchObject({ inside: true, top: 60, agent: 65 });
    // A shell script named after the Agent (argv[1]) counts, as ps shows it.
    expect(walkToRoot(new Map([[5, { ppid: 4, command: "/bin/sh /opt/bin/claude" }], [4, { ppid: 2, command: "zsh" }]]), 5, 4, "claude")).toMatchObject({ agent: 5 });
    // Nothing that looks like the Agent: the shell's program stands for it.
    expect(walkToRoot(new Map([[5, { ppid: 3, command: "sh -c hook" }], [3, { ppid: 2, command: "node agent.js" }]]), 5, 2, "claude")).toMatchObject({ top: 3, agent: 3 });
  });

  it("names state files moshi-<terminal id>", () => {
    expect(daemonStateKey("d0123456789")).toBe("moshi-d0123456789");
    expect(() => daemonStateKey("a.b")).toThrow();
    expect(() => daemonStateKey("%7")).toThrow();
  });
});
