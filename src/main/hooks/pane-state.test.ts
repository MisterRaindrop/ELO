import { describe, expect, it } from "vitest";
import type { SessionRecord } from "../../shared/contracts";
import type { PaneHookState } from "../../shared/hook-contracts";
import { terminalAgents } from "../../shared/agent-catalog";
import type { SessionSubagent } from "../../shared/subagent-roster";
import { applyPaneState, applyTerminalState, paneForTarget } from "./pane-state";

const session: SessionRecord = { id: "s", provider: "tmux", hostId: "h", remoteSessionId: "work", runtimeState: "ready", hookState: { paneId: "%1", state: "idle", seq: 3 } };
const pane = (currentCommand: string, state?: PaneHookState["state"]): PaneHookState => ({
  paneId: "%1", sessionName: "work", windowIndex: 0, paneIndex: 0, active: true, windowActive: true,
  currentCommand, currentPath: "/srv/app", seq: 4, ...(state ? { state, agent: "claude" as const } : {}),
});

const nestedCodex: SessionSubagent = {
  id: "nested:codex:12", source: "hook-nested", agent: "codex", state: "working", pid: 12, updatedAtMs: 100,
};

describe("paneForTarget", () => {
  it("uses the focused pane for the directory when the agent ends or its pane disappears", () => {
    const ended = { ...pane("zsh", "ended"), windowActive: false, currentPath: "/srv/old" };
    const focused = { ...pane("zsh"), paneId: "%2", windowIndex: 1, currentPath: "/srv/current" };
    const active = { ...ended, currentCommand: "claude", state: "working" as const };

    expect(paneForTarget([active, focused], "work")).toBe(active);
    expect(paneForTarget([ended, focused], "work")).toBe(focused);
    expect(paneForTarget([ended, focused], "work:0")).toBe(ended);
    expect(paneForTarget([ended, focused], "%1")).toBe(ended);
    expect(paneForTarget([focused], "%1")).toBeUndefined();
    const sessionAfterExit = applyPaneState({ ...session, cwd: ended.currentPath }, [focused]);
    expect(sessionAfterExit.cwd).toBe(focused.currentPath);
    expect(sessionAfterExit.hookState).toBeUndefined();
  });

  it("keeps the focused pane when it runs an unhooked Agent instead of jumping to an inactive window's Agent", () => {
    const inactiveHooked = { ...pane("claude", "idle"), paneId: "%1", windowIndex: 0, windowActive: false, currentPath: "/srv/old" };
    const focusedClaude = { ...pane("2.1.76"), paneId: "%2", windowIndex: 1, windowActive: true, active: true, currentPath: "/srv/current" };
    expect(paneForTarget([inactiveHooked, focusedClaude], "work")).toBe(focusedClaude);

    // When the focused pane is at a shell, prefer a hooked sibling in the active window over an inactive window.
    const activeWindowSibling = { ...pane("claude", "idle"), paneId: "%3", windowIndex: 1, paneIndex: 0, windowActive: true, active: false };
    const focusedShell = { ...pane("zsh"), paneId: "%4", windowIndex: 1, paneIndex: 1, windowActive: true, active: true };
    expect(paneForTarget([inactiveHooked, activeWindowSibling, focusedShell], "work")).toBe(activeWindowSibling);
  });
});

describe("applyTerminalState", () => {
  it("keeps an idle Antigravity parent idle while exposing its working nested Codex", () => {
    const stopped: PaneHookState = { ...pane("agy", "idle"), agent: "antigravity", event: "Stop", subagents: [nestedCodex] };
    const result = applyTerminalState({ ...session, agentType: "antigravity" }, stopped, 200);
    expect(result).toMatchObject({
      agentType: "antigravity", runtimeState: "idle", turnStateSource: "hook",
      hookState: { state: "idle", event: "Stop", seq: 4 }, subagents: [nestedCodex],
    });
    expect(result.attentionType).toBeUndefined();
  });

  it.each([
    { command: "pi", state: "working", agent: "claude" },
    { command: "agy", state: undefined, agent: undefined },
    { command: "agy", state: "idle", agent: "antigravity", hooksUsable: false },
    { command: "codex", state: undefined, agent: undefined },
    { command: "claude", state: "working", agent: "claude", event: "PreToolUse", detail: "AskUserQuestion" },
    { command: "claude", state: "waiting_permission", agent: "claude", event: "PermissionRequest", detail: "Bash" },
    { command: "claude", state: "working", agent: "claude" },
    { command: "zsh", state: undefined, agent: undefined },
  ] satisfies Array<{ command: string } & Partial<PaneHookState>>)("decorates $command/$state without changing any parent facts", ({ command, ...extra }) => {
    const current: PaneHookState = { ...pane(command), ...extra };
    const baseline = applyTerminalState(session, current, 200);
    const waiting = { ...nestedCodex, state: "waiting" as const, attention: "permission" as const };
    const result = applyTerminalState(session, { ...current, subagents: [waiting] }, 200);
    const { subagents, ...parent } = result;
    expect(subagents).toEqual([waiting]);
    // Covers runtimeState, hookState, turnStateSource, attentionType, identity, and timestamps.
    expect(parent).toEqual(baseline);
  });

  it("drops previous subagents on empty, missing, and ended snapshots", () => {
    const old: SessionRecord = { ...session, subagents: [nestedCodex] };
    for (const current of [undefined, pane("claude"), { ...pane("claude", "ended"), subagents: [nestedCodex] }]) {
      expect(applyTerminalState(old, current, 200)).not.toHaveProperty("subagents");
    }
    expect(old.subagents).toEqual([nestedCodex]);
    expect(applyTerminalState(old, { ...pane("agy", "idle"), agent: "antigravity", subagents: [{ ...nestedCodex, state: "done" }] }, 200))
      .not.toHaveProperty("subagents");
  });

  it("shows a hooked Agent's state as its hooks report it", () => {
    expect(applyTerminalState(session, pane("claude", "working"))).toMatchObject({ agentType: "claude", runtimeState: "working", hookState: { state: "working", seq: 4 } });
  });

  it.each(["AskUserQuestion", "request_user_input", "ask_question"])("shows the Agent question %s as waiting until its tool returns", (tool) => {
    const asking = { ...pane("claude", "working"), event: "PreToolUse", detail: tool };
    expect(applyTerminalState(session, asking)).toMatchObject({ runtimeState: "waiting", attentionType: "question", pendingTool: tool });
    expect(applyTerminalState(session, { ...asking, event: "PostToolUse" })).toMatchObject({ runtimeState: "working" });
  });

  it("shows Antigravity hook states instead of unknown once hooks report", () => {
    const agyWorking: PaneHookState = { ...pane("agy", "working"), agent: "antigravity", event: "PreInvocation" };
    expect(applyTerminalState({ ...session, agentType: "antigravity" }, agyWorking)).toMatchObject({
      agentType: "antigravity",
      runtimeState: "working",
      turnStateSource: "hook",
      hookState: { state: "working", event: "PreInvocation", seq: 4 },
    });
    expect(applyTerminalState({ ...session, agentType: "antigravity" }, { ...agyWorking, state: "idle", event: "Stop" })).toMatchObject({
      agentType: "antigravity",
      runtimeState: "idle",
      turnStateSource: "hook",
    });
  });

  it("keeps Antigravity unknown when hooks are absent, disabled, or left over from another Agent", () => {
    // Reused pane: Claude left a waiting_permission behind before agy started in front.
    const leftoverClaude: PaneHookState = {
      ...pane("agy", "waiting_permission"),
      agent: "claude",
      event: "PermissionRequest",
      detail: "rm -rf build",
      hooksUsable: false,
    };
    const reused = applyTerminalState(session, leftoverClaude);
    expect(reused).toMatchObject({ agentType: "antigravity", runtimeState: "unknown" });
    expect(reused.hookState).toBeUndefined();
    expect(reused.attentionType).toBeUndefined();
    expect(reused.pendingTool).toBeUndefined();

    // Even when hooksUsable is true (or unset), another Agent's retained options never apply to agy.
    const reusedUsable = applyTerminalState(session, { ...leftoverClaude, hooksUsable: true });
    expect(reusedUsable).toMatchObject({ agentType: "antigravity", runtimeState: "unknown" });
    expect(reusedUsable.hookState).toBeUndefined();

    // Stale antigravity options are ignored when hooksUsable is explicitly false.
    const disabledHooks: PaneHookState = {
      ...pane("agy", "working"),
      agent: "antigravity",
      event: "PreInvocation",
      hooksUsable: false,
    };
    const disabled = applyTerminalState({ ...session, agentType: "antigravity" }, disabledHooks);
    expect(disabled).toMatchObject({ agentType: "antigravity", runtimeState: "unknown" });
    expect(disabled.hookState).toBeUndefined();

    // Disconnected sessions preserve connection facts.
    expect(applyTerminalState({ ...session, agentType: "antigravity", runtimeState: "disconnected" }, undefined).runtimeState).toBe("disconnected");
  });

  it("preserves the open permission sequence while other tool hooks advance", () => {
    expect(applyTerminalState(session, { ...pane("codex", "waiting_permission"), permissionSeq: 2, seq: 4 })).toMatchObject({ hookState: { permissionSeq: 2 } });
  });

  it("shows a catalog Agent without hooks with no state, not what an earlier Claude left in the pane", () => {
    const shown = applyTerminalState(session, pane("cursor-agent", "idle"));
    expect(shown.hookState).toBeUndefined();
    expect(shown.agentType).toBe("cursor");
    expect(shown.runtimeState).toBe("unknown");
    expect(applyTerminalState(session, pane("goose")).agentType).toBe("goose");
  });

  it("leaves a terminal whose program it cannot name as before", () => {
    const shown = applyTerminalState({ ...session, agentType: "gemini" }, pane("node"));
    expect(shown.hookState).toBeUndefined();
    expect(shown.agentType).toBe("gemini");
  });
});


it.each(terminalAgents.filter((agent) => !agent.hooks))("drops guessed and stale hook state for $id, including wrapped processes", (agent) => {
  const old: SessionRecord = { ...session, agentType: agent.id, runtimeState: "waiting", attentionType: "permission", pendingTool: "Old tool" };
  for (const current of [pane(agent.process, "waiting_permission"), pane("node", "waiting_permission"), undefined]) {
    const shown = applyTerminalState(old, current);
    expect(shown).toMatchObject({ agentType: agent.id, runtimeState: "unknown" });
    expect(shown.hookState).toBeUndefined();
    expect(shown.attentionType).toBeUndefined();
    expect(shown.pendingTool).toBeUndefined();
  }
  expect(applyTerminalState({ ...old, runtimeState: "disconnected" }, undefined).runtimeState).toBe("disconnected");
});


it.each(["claude", "codex"])("preserves %s identity and cwd at ready/ended, and process fallback with active hooks", (agent) => {
  for (const state of [undefined, "ended"] as const) {
    const result = applyTerminalState(session, { ...pane(agent, state), agent: undefined });
    expect(result).toMatchObject({ agentType: agent, runtimeState: "ready", cwd: "/srv/app" });
    expect(result.hookState).toBeUndefined();
    expect(applyTerminalState({ ...session, agentType: agent }, pane("zsh", state))).toMatchObject({ agentType: agent, cwd: "/srv/app" });
  }
  expect(applyTerminalState(session, { ...pane(agent, "working"), agent: undefined })).toMatchObject({ agentType: agent, runtimeState: "working" });
});

it("uses legacy generated names only after known process, hook and persisted identities", () => {
  const legacy = { ...session, remoteSessionId: "moshi-ios-1fa38f32-codex" };
  expect(applyTerminalState(legacy, undefined).agentType).toBe("codex");
  expect(applyTerminalState({ ...legacy, tmuxPane: "%7" }, undefined).agentType).toBe("codex");
  expect(applyTerminalState(legacy, { ...pane("codex-aarch64-apple-darwin"), sessionName: "work" }).agentType).toBe("codex");
  expect(applyTerminalState({ ...legacy, agentType: "claude" }, undefined).agentType).toBe("claude");
  expect(applyTerminalState(legacy, { ...pane("claude"), sessionName: legacy.remoteSessionId }).agentType).toBe("claude");
  expect(applyTerminalState(legacy, { ...pane("node", "idle"), sessionName: legacy.remoteSessionId, agent: "claude" }).agentType).toBe("claude");
  expect(applyTerminalState({ ...legacy, remoteSessionId: "project-codex-helper" }, undefined).agentType).toBeUndefined();
  expect(applyTerminalState(legacy, pane("zsh")).agentType).toBeUndefined();
});

it("preserves millisecond hook times and lets the next OSC turn supersede a delayed Stop", () => {
  const stopped = { ...pane("agy", "idle"), agent: "antigravity" as const, event: "Stop", updatedAt: 10.375, seq: 8,
    programStatus: { state: "working" as const, active: true, app: "antigravity", seq: 3, hookSeq: 7, workingSince: 10_100, observedAt: 10_100, stateSince: 10_100 } };
  const next = applyTerminalState({ ...session, agentType: "antigravity" }, stopped, 10_400);
  expect(next).toMatchObject({ runtimeState: "working", turnStateSource: "program-status", lastActivityAt: new Date(10_100).toISOString() });
  const stoppedWithoutReport = applyTerminalState({ ...session, agentType: "antigravity" }, { ...stopped, programStatus: undefined });
  expect(stoppedWithoutReport.lastActivityAt).toBe(new Date(10_375).toISOString());
});

it("fills createdAt from daemon terminal createdAtMs without overwriting existing createdAt or lastActivityAt", () => {
  const fromDaemon = applyTerminalState(session, { ...pane("zsh"), createdAtMs: 1_700_000_000_000 });
  expect(fromDaemon.createdAt).toBe(new Date(1_700_000_000_000).toISOString());
  expect(fromDaemon.lastActivityAt).toBeUndefined();
  const preserved = applyTerminalState(
    { ...session, createdAt: "2026-12-01T00:00:00.000Z" },
    { ...pane("zsh"), createdAtMs: 1_700_000_000_000 },
  );
  expect(preserved.createdAt).toBe("2026-12-01T00:00:00.000Z");
});
