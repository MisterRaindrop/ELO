// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  autopilotChannels as channels,
  defaultAutopilotSettings,
  type AutopilotLocation,
  type AutopilotBrowserCommand,
  type AutopilotChangedEvent,
  type DesignModeCapture,
} from "../../../shared/autopilot-contracts";
import { ipcChannels } from "../../../shared/contracts";
import { copyTextToClipboard, createAutopilotClient, type AutopilotClient, type SaveProjectInput } from "./autopilot-client";

afterEach(() => {
  vi.unstubAllGlobals();
});

const location: AutopilotLocation = { kind: "local" };
const project: SaveProjectInput = {
  name: "Repo", path: "/repo", location, isolation: "worktree", defaultBackend: "codex",
  verifyCommands: ["npm test"], symlinks: [], copyIgnored: [], setupCommands: [], crossReviewEnabled: false,
};
const forge = { kind: "github", name: "GitHub", baseUrl: "github.com", authMode: "cli" } as const;
const loop = {
  projectId: "project", name: "Daily checks", runKind: "general", triggerKind: "schedule",
  enabled: true, prompt: "Check test status", readOnly: true, intervalMinutes: 60,
} as const;
const rect = { x: 2, y: 3, width: 120, height: 200 };
const capture: DesignModeCapture = {
  url: "https://example.test/", selector: "main", tagName: "MAIN", textSnippet: "Welcome",
  outerHtml: "<main>Welcome</main>", computedStyles: {}, boundingBox: rect,
  capturedAt: "2026-11-25T10:00:00Z",
};

const calls: Array<[keyof AutopilotClient, string, unknown, (client: AutopilotClient) => Promise<unknown>]> = [
  ["snapshot", channels.snapshot, undefined, c => c.snapshot()],
  ["projectList", channels.projectList, undefined, c => c.projectList()],
  ["projectSave", channels.projectSave, project, c => c.projectSave(project)],
  ["projectDelete", channels.projectDelete, "project", c => c.projectDelete("project")],
  ["projectInspectYaml", channels.projectInspectYaml, { location, path: "/repo" }, c => c.projectInspectYaml({ location, path: "/repo" })],
  ["forgeSave", channels.forgeSave, forge, c => c.forgeSave(forge)],
  ["forgeDelete", channels.forgeDelete, "forge", c => c.forgeDelete("forge")],
  ["forgeTest", channels.forgeTest, forge, c => c.forgeTest(forge)],
  ["loopSave", channels.loopSave, loop, c => c.loopSave(loop)],
  ["loopDelete", channels.loopDelete, "loop", c => c.loopDelete("loop")],
  ["loopRunNow", channels.loopRunNow, "loop", c => c.loopRunNow("loop")],
  ["runCreate", channels.runCreate, { projectId: "project", goal: "Run checks" }, c => c.runCreate({ projectId: "project", goal: "Run checks" })],
  ["runDetail", channels.runDetail, "run", c => c.runDetail("run")],
  ["runPause", channels.runPause, "run", c => c.runPause("run")],
  ["runResume", channels.runResume, "run", c => c.runResume("run")],
  ["runCancel", channels.runCancel, "run", c => c.runCancel("run")],
  ["runFollowUp", channels.runFollowUp, { runId: "run", prompt: "Check logs" }, c => c.runFollowUp({ runId: "run", prompt: "Check logs" })],
  ["runMarkRead", channels.runMarkRead, "run", c => c.runMarkRead("run")],
  ["runDiff", channels.runDiff, "run", c => c.runDiff("run")],
  ["runShip", channels.runShip, { runId: "run", action: "commit" }, c => c.runShip({ runId: "run", action: "commit" })],
  ["runTerminalCommand", channels.runTerminalCommand, "run", c => c.runTerminalCommand("run")],
  ["commentAdd", channels.commentAdd, { runId: "run", filePath: "index.ts", line: 4, side: "new", body: "Check this" },
    c => c.commentAdd({ runId: "run", filePath: "index.ts", line: 4, side: "new", body: "Check this" })],
  ["commentDelete", channels.commentDelete, { runId: "run", commentId: "comment" }, c => c.commentDelete({ runId: "run", commentId: "comment" })],
  ["commentSendBatch", channels.commentSendBatch, { runId: "run", note: "Review notes" }, c => c.commentSendBatch({ runId: "run", note: "Review notes" })],
  ["decisionAnswer", channels.decisionAnswer, { decisionId: "decision", answer: "Retry" }, c => c.decisionAnswer({ decisionId: "decision", answer: "Retry" })],
  ["approvalDecide", channels.approvalDecide, { approvalId: "approval", decision: "denied" }, c => c.approvalDecide({ approvalId: "approval", decision: "denied" })],
  ["browserNavigate", channels.browserNavigate, { runId: "run", url: capture.url }, c => c.browserNavigate({ runId: "run", url: capture.url })],
  ["browserSendCapture", channels.browserSendCapture, { runId: "run", capture }, c => c.browserSendCapture({ runId: "run", capture })],
  ["browserCommandReply", channels.browserCommandReply, { requestId: "request", error: "Page closed" },
    c => c.browserCommandReply({ requestId: "request", error: "Page closed" })],
  ["browserCapturePage", channels.browserCapturePage, rect, c => c.browserCapturePage!(rect)],
  ["settingsSave", channels.settingsSave, defaultAutopilotSettings, c => c.settingsSave(defaultAutopilotSettings)],
  ["agentSecretStatus", channels.agentSecretStatus, undefined, c => c.agentSecretStatus()],
  ["agentSecretSet", channels.agentSecretSet, { provider: "deepseek", secret: "test-token" }, c => c.agentSecretSet({ provider: "deepseek", secret: "test-token" })],
  ["agentSecretClear", channels.agentSecretClear, { provider: "deepseek" }, c => c.agentSecretClear({ provider: "deepseek" })],
  ["taskDispatch", channels.taskDispatch, { taskIds: ["task"], projectId: "project" }, c => c.taskDispatch({ taskIds: ["task"], projectId: "project" })],
  ["taskLinks", channels.taskLinks, undefined, c => c.taskLinks()],
  ["invoke", "test:invoke", { id: "test" }, c => c.invoke("test:invoke", { id: "test" })],
];

function eventSource<T>() {
  const listeners = new Set<(event: T) => void>();
  return {
    subscribe: vi.fn((listener: (event: T) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    }),
    emit: (event: T) => listeners.forEach(listener => listener(event)),
  };
}

describe("Autopilot IPC client", () => {
  it.each(calls)("%s forwards the channel, payload and result", async (_name, channel, payload, call) => {
    const result = { reply: channel };
    const invoke = vi.fn().mockResolvedValue(result);
    vi.stubGlobal("moshi", { invoke });

    await expect(call(createAutopilotClient())).resolves.toBe(result);
    expect(invoke).toHaveBeenCalledExactlyOnceWith(channel, payload);
  });

  it.each([
    { raw: "  /repos/demo/  ", expected: { path: "/repos/demo/", name: "demo" } },
    { raw: "/", expected: { path: "/", name: undefined } },
    { raw: { path: "/repos/demo", name: "Demo" }, expected: { path: "/repos/demo", name: "Demo" } },
    { raw: { path: "/repos/demo", name: 42 }, expected: { path: "/repos/demo", name: undefined } },
    { raw: { path: 42 }, expected: null },
    { raw: true, expected: null },
    { raw: "  ", expected: null },
    { raw: null, expected: null },
  ])("normalizes directory picker reply $raw", async ({ raw, expected }) => {
    const invoke = vi.fn().mockResolvedValue(raw);
    vi.stubGlobal("moshi", { invoke });

    await expect(createAutopilotClient().projectPickLocal()).resolves.toEqual(expected);
    expect(invoke).toHaveBeenCalledExactlyOnceWith(channels.projectPickLocal, undefined);
  });

  it("forwards events until each subscription is disposed", () => {
    const changed = eventSource<AutopilotChangedEvent>();
    const focus = eventSource<string>();
    const browser = eventSource<AutopilotBrowserCommand>();
    vi.stubGlobal("moshi", {
      onAutopilotChanged: changed.subscribe,
      onAutopilotFocus: focus.subscribe,
      onAutopilotBrowserCommand: browser.subscribe,
    });
    const client = createAutopilotClient();
    const onChanged = vi.fn(), onFocus = vi.fn(), onBrowser = vi.fn();
    const unsubscribe = [
      client.onAutopilotChanged(onChanged),
      client.onAutopilotFocus(onFocus),
      client.onAutopilotBrowserCommand(onBrowser),
    ];
    const event = { runIds: ["run"], reason: "updated" };
    const command = { runId: "run", requestId: "request", action: "inspect" } as const;

    changed.emit(event);
    focus.emit("run");
    browser.emit(command);
    expect(onChanged).toHaveBeenCalledExactlyOnceWith(event);
    expect(onFocus).toHaveBeenCalledExactlyOnceWith("run");
    expect(onBrowser).toHaveBeenCalledExactlyOnceWith(command);

    unsubscribe.forEach(dispose => dispose());
    changed.emit(event);
    focus.emit("run");
    browser.emit(command);
    for (const listener of [onChanged, onFocus, onBrowser]) expect(listener).toHaveBeenCalledOnce();
  });

  it("provides safe disposers and rejects invocations when the preload bridge is missing", async () => {
    vi.stubGlobal("window", undefined);
    const client = createAutopilotClient();
    const listener = vi.fn();
    expect(client.onAutopilotChanged(listener)()).toBeUndefined();
    expect(client.onAutopilotFocus(listener)()).toBeUndefined();
    expect(client.onAutopilotBrowserCommand(listener)()).toBeUndefined();
    await expect(client.snapshot()).rejects.toThrow(`ELO IPC bridge is unavailable for channel: ${channels.snapshot}`);
    expect(listener).not.toHaveBeenCalled();
  });

  it("preserves the preload rejection", async () => {
    const error = new Error("Permission denied");
    vi.stubGlobal("moshi", { invoke: vi.fn().mockRejectedValue(error) });
    await expect(createAutopilotClient().runDetail("run")).rejects.toBe(error);
  });
});

describe("copyTextToClipboard", () => {
  it("prefers the native clipboard when the bridge accepts the request", async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    const writeText = vi.fn();
    vi.stubGlobal("moshi", { invoke });
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    await expect(copyTextToClipboard("run command")).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledExactlyOnceWith(ipcChannels.clipboardWriteText, { text: "run command" });
    expect(writeText).not.toHaveBeenCalled();
  });

  it("falls back to the browser clipboard when native IPC fails", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("moshi", { invoke: vi.fn().mockRejectedValue(new Error("IPC closed")) });
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    await expect(copyTextToClipboard("run command")).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledExactlyOnceWith("run command");
  });

  it("returns false when clipboard access is denied or unavailable", async () => {
    vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockRejectedValue(new Error("Denied")) } });
    await expect(copyTextToClipboard("text")).resolves.toBe(false);
    vi.stubGlobal("navigator", {});
    await expect(copyTextToClipboard("text")).resolves.toBe(false);
  });
});
