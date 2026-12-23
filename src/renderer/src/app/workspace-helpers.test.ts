// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HostWorkbenchState } from "../../../shared/contracts";
import { createDefaultWorkbench } from "../workbench";
import {
  activeWorkbenchHistoryView,
  activeWorkbenchItem,
  bracketedPaste,
  buildAutopilotFallbackStartupCommand,
  clampPanelWidth,
  DEFAULT_PANEL_WIDTH,
  errorMessage,
  EXPERIENCE_MODE_KEY,
  initialExperienceMode,
  initialSettingsDialogOpen,
  initialSidebarOpen,
  initialSidebarPanelWidth,
  isUnknownTerminalConnection,
  isWorkbenchHistoryView,
  LEGACY_SIDEBAR_WIDTH_KEY,
  MAX_PANEL_WIDTH,
  maxPanelWidthForViewport,
  MIN_PANEL_WIDTH,
  newWorkbenchItemId,
  paneIdContainingItem,
  persistExperienceMode,
  persistSettingsDialogOpen,
  persistSidebarOpen,
  persistSidebarPanelWidth,
  RAIL_WIDTH,
  readWorkspaceHistory,
  sameWorkbenchHistoryView,
  sameWorkspaceRoute,
  SETTINGS_DIALOG_OPEN_KEY,
  showVoiceInWorkbench,
  SIDEBAR_OPEN_KEY,
  SIDEBAR_PANEL_WIDTH_KEY,
  terminalLayoutsRetryMs,
  terminalOpenFailureMessage,
  voiceSourceKey,
  workbenchHistoryViewForItem,
  workbenchKindForPath,
  workspaceHistoryState,
  worktreeToastBody,
} from "./workspace-helpers";

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

beforeEach(() => {
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: createMemoryStorage(),
  });
  Object.defineProperty(window, "sessionStorage", {
    configurable: true,
    value: createMemoryStorage(),
  });
});

afterEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, "");
});

describe("workspace-helpers", () => {
  it("sanitizes control characters and normalizes newlines in bracketedPaste", () => {
    expect(bracketedPaste("hello\r\nworld\r!\u0007\u001b[31m\u007f")).toBe(
      "\x1b[200~hello\nworld\n![31m\x1b[201~",
    );
  });

  it("formats worktree toast bodies in both Chinese and English", () => {
    const outcome = {
      path: "/Users/dev/project-wt",
      branch: "feat/demo",
      base: "main",
      includeFailed: true as const,
      fetchFailed: true as const,
      settingsUnconfirmed: true as const,
      setup: "skipped" as const,
      shared: {
        linked: [".env"],
        skipped: [
          { path: "node_modules", reason: "missing" as const },
          { path: "secret", reason: "unsafe" as const },
        ],
      },
    };

    const zh = worktreeToastBody(outcome, true, true, "/Users/dev/");
    expect(zh).toContain("~/project-wt");
    expect(zh).toContain(".worktreeinclude");
    expect(zh).toContain("已共享：.env。");
    expect(zh).toContain("node_modules（主 checkout 里没有）");
    expect(zh).toContain("聊天没有终端");

    const en = worktreeToastBody({ ...outcome, setup: "started" }, false, false, "/Users/dev/");
    expect(en).toContain("~/project-wt");
    expect(en).toContain("Shared: .env.");
    expect(en).toContain("node_modules (not in the main checkout)");
    expect(en).toContain("The setup script runs in the terminal first");
    expect(en).not.toMatch(/[\u4e00-\u9fff]/u);
  });

  it("round-trips workspace history states and compares routes accurately", () => {
    const terminalRoute = { mode: "terminal" as const, sessionId: "sess-1" };
    const state = workspaceHistoryState(terminalRoute);
    expect(readWorkspaceHistory(state)).toEqual({ route: terminalRoute });

    const newSessionRoute = {
      mode: "new-session" as const,
      newSessionContext: { hostId: "h1", directory: "/repo", forceWorktree: true },
    };
    expect(readWorkspaceHistory(workspaceHistoryState(newSessionRoute))).toEqual({
      route: newSessionRoute,
    });
    expect(sameWorkspaceRoute(newSessionRoute, {
      mode: "new-session",
      newSessionContext: { hostId: "h1", directory: "/repo", forceWorktree: true },
    })).toBe(true);
    expect(sameWorkspaceRoute(newSessionRoute, {
      mode: "new-session",
      newSessionContext: { hostId: "h1", directory: "/repo", forceWorktree: false },
    })).toBe(false);

    const dailyRoute = { mode: "terminal" as const, dailyChat: { chatId: "dc-1" } };
    expect(readWorkspaceHistory(workspaceHistoryState(dailyRoute))).toEqual({ route: dailyRoute });
    expect(sameWorkspaceRoute(dailyRoute, { mode: "terminal", dailyChat: { chatId: "dc-1" } })).toBe(true);
    expect(sameWorkspaceRoute(dailyRoute, { mode: "terminal", dailyChat: { draftId: "draft-1" } })).toBe(false);

    const botRoute = { mode: "terminal" as const, bot: { conversationId: "bot-1" } };
    expect(readWorkspaceHistory(workspaceHistoryState(botRoute))).toEqual({ route: botRoute });
    expect(readWorkspaceHistory(null)).toBeUndefined();
    expect(readWorkspaceHistory({ __moshiHubWorkspace: { mode: "invalid" } })).toBeUndefined();
  });

  it("clamps and persists sidebar width, sidebar open, settings dialog, and experience mode", () => {
    expect(clampPanelWidth(100)).toBe(MIN_PANEL_WIDTH);
    expect(clampPanelWidth(999)).toBe(MAX_PANEL_WIDTH);
    expect(maxPanelWidthForViewport(1400)).toBe(MAX_PANEL_WIDTH);
    expect(maxPanelWidthForViewport(700)).toBe(MIN_PANEL_WIDTH);

    // Legacy width migration
    window.localStorage.setItem(LEGACY_SIDEBAR_WIDTH_KEY, String(300 + RAIL_WIDTH));
    expect(initialSidebarPanelWidth()).toBe(300);
    expect(window.localStorage.getItem(SIDEBAR_PANEL_WIDTH_KEY)).toBe("300");

    persistSidebarPanelWidth(280);
    expect(initialSidebarPanelWidth()).toBe(280);
    window.localStorage.setItem(SIDEBAR_PANEL_WIDTH_KEY, "NaN");
    expect(initialSidebarPanelWidth()).toBe(DEFAULT_PANEL_WIDTH);

    expect(initialSidebarOpen()).toBe(true);
    persistSidebarOpen(false);
    expect(window.localStorage.getItem(SIDEBAR_OPEN_KEY)).toBe("false");
    expect(initialSidebarOpen()).toBe(false);

    expect(initialSettingsDialogOpen()).toBe(false);
    persistSettingsDialogOpen(true);
    expect(window.sessionStorage.getItem(SETTINGS_DIALOG_OPEN_KEY)).toBe("true");
    expect(initialSettingsDialogOpen()).toBe(true);
    persistSettingsDialogOpen(false);
    expect(initialSettingsDialogOpen()).toBe(false);

    expect(initialExperienceMode()).toBe("sessions");
    persistExperienceMode("autopilot");
    expect(window.localStorage.getItem(EXPERIENCE_MODE_KEY)).toBe("autopilot");
    expect(initialExperienceMode()).toBe("autopilot");
    window.localStorage.setItem(EXPERIENCE_MODE_KEY, "unknown");
    expect(initialExperienceMode()).toBe("sessions");
  });

  it("formats terminal open failures, unknown connections, retry backoff, and fallback startup commands", () => {
    expect(terminalLayoutsRetryMs(0)).toBe(500);
    expect(terminalLayoutsRetryMs(2)).toBe(2000);
    expect(terminalLayoutsRetryMs(10)).toBe(30_000);

    expect(terminalOpenFailureMessage(new Error("posix_spawnp failed"), "en")).toContain("Restart ELO");
    expect(terminalOpenFailureMessage(new Error("out of pty devices"), "zh-CN")).toContain("重新启动 ELO");
    expect(terminalOpenFailureMessage(new Error("connection refused"), "en")).toBe("connection refused");

    expect(isUnknownTerminalConnection(new Error("Unknown terminal connection: c-1"), "c-1")).toBe(true);
    expect(isUnknownTerminalConnection(new Error("Other error"), "c-1")).toBe(false);
    expect(errorMessage(new Error("boom"))).toBe("boom");
    expect(errorMessage("plain")).toBe("plain");

    expect(buildAutopilotFallbackStartupCommand("/tmp/my'dir", "claude --resume 's1'")).toBe(
      "cd -- '/tmp/my'\\''dir' && claude --resume 's1'",
    );
    expect(buildAutopilotFallbackStartupCommand("/tmp/dir", "cd /other && npm test")).toBe(
      "cd /other && npm test",
    );
    expect(buildAutopilotFallbackStartupCommand("/tmp/dir")).toBe("cd -- '/tmp/dir'");
    expect(buildAutopilotFallbackStartupCommand("  ", "  ")).toBeUndefined();
  });

  it("resolves workbench items, history views, path kinds, and voice sidebar sizing", () => {
    const base = createDefaultWorkbench("host-1");
    const fileItem = {
      id: "file-1",
      kind: "file" as const,
      title: "README.md",
      path: "/repo/README.md",
      readOnly: true,
    };
    const state: HostWorkbenchState = {
      ...base,
      items: [...base.items, fileItem],
      tabStacks: [{ id: "stack-1", paneId: base.panes[0].id, itemIds: ["file-1"], activeItemId: "file-1" }],
      panes: [{ ...base.panes[0], entries: [{ kind: "stack", id: "stack-1" }], activeEntryId: "stack-1" }],
    };

    expect(activeWorkbenchItem(state, "stack-1")).toEqual(fileItem);
    expect(activeWorkbenchItem(state, "file-1")).toEqual(fileItem);
    expect(activeWorkbenchItem(state, undefined)).toBeUndefined();
    expect(paneIdContainingItem(state, "file-1")).toBe(state.panes[0].id);

    const view = workbenchHistoryViewForItem(state, "file-1");
    expect(view).toBeDefined();
    expect(isWorkbenchHistoryView(view)).toBe(true);
    expect(sameWorkbenchHistoryView(view, activeWorkbenchHistoryView(state, state.panes[0].id))).toBe(true);
    expect(isWorkbenchHistoryView({ hostId: "h1" })).toBe(false);

    expect(workbenchKindForPath("/a/b/doc.md")).toBe("markdown-preview");
    expect(workbenchKindForPath("/a/b/spec.PDF")).toBe("pdf");
    expect(workbenchKindForPath("/a/b/shot.png")).toBe("image");
    expect(workbenchKindForPath("/a/b/main.ts")).toBe("file");
    expect(newWorkbenchItemId("file")).toMatch(/^file:/);

    expect(voiceSourceKey({ hostId: "h1", sessionId: "s1" })).toBe("h1:s1");
    const voiced = showVoiceInWorkbench(base);
    expect(voiced.toolSidebar.mode).toBe("voice");
    expect(voiced.toolSidebar.width).toBeGreaterThanOrEqual(340);
    expect(showVoiceInWorkbench(voiced)).toBe(voiced);
  });
});
