import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import type { BrowserWindow } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  autopilotBrowserCommandChannel,
  autopilotChangedChannel,
  autopilotChannels as channels,
  type AutopilotLoop,
  type AutopilotProject,
  type AutopilotRun,
  type AutopilotRunDetail,
  type AutopilotSettings,
  type DesignModeCapture,
  type ForgeInstanceConfig,
} from "../../shared/autopilot-contracts";
import { agentSecretIds } from "../../shared/bot-contracts";
import type { TaskRecord } from "../../shared/contracts";
import { AgentBackendRegistry } from "../agents/agent-backend";
import { AutopilotRuntime, type AutopilotRuntimeOptions } from "./AutopilotRuntime";
import { keychainRefForForge } from "./ForgeProvider";
import { registerAutopilotIpc } from "./register-autopilot-ipc";

const electron = vi.hoisted(() => {
  type Handler = (event: unknown, payload?: unknown) => Promise<unknown>;
  const handlers = new Map<string, Handler>();
  return {
    handlers,
    ipcMain: {
      handle: vi.fn((channel: string, handler: Handler) => {
        handlers.set(channel, handler);
      }),
      removeHandler: vi.fn((channel: string) => handlers.delete(channel)),
    },
    dialog: { showOpenDialog: vi.fn() },
    getAllWindows: vi.fn(),
  };
});

vi.mock("electron", () => ({
  ipcMain: electron.ipcMain,
  dialog: electron.dialog,
  BrowserWindow: { getAllWindows: electron.getAllWindows },
}));

const timestamps = { createdAt: "2026-11-25T00:00:00Z", updatedAt: "2026-11-25T00:00:00Z" };
const task: TaskRecord = {
  id: "board-task", title: "Check the release", description: "Inspect the build log",
  stage: "develop", priority: "high",
  checklist: [{ id: "build-log", title: "Read the log", done: false }],
  ...timestamps,
};
const capture: DesignModeCapture = {
  url: "https://preview.example.test", selector: "#header", tagName: "HEADER",
  textSnippet: "Release", outerHtml: "<header id='header'>Release</header>", computedStyles: {},
  boundingBox: { x: 0, y: 0, width: 100, height: 25 }, capturedAt: timestamps.createdAt,
};

function makeWindow(destroyed = false) {
  return {
    isDestroyed: () => destroyed,
    webContents: { mainFrame: {}, send: vi.fn(), capturePage: vi.fn() },
  };
}

let directory: string;
let runtime: AutopilotRuntime;
let dispose: () => void;
let main: ReturnType<typeof makeWindow>;
let closed: ReturnType<typeof makeWindow>;
let getMainWindow: ReturnType<typeof vi.fn<() => BrowserWindow | null>>;
let onSettingsChanged: ReturnType<typeof vi.fn<(settings: AutopilotSettings) => void>>;
let keychain: AutopilotRuntimeOptions["keychain"];

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "moshi-autopilot-ipc-"));
  electron.handlers.clear();
  vi.clearAllMocks();
  const secrets = new Map<string, string>();
  keychain = {
    referenceForAgent: (id) => `agent:${id}`,
    getSecret: vi.fn(async (reference) => secrets.get(reference) ?? null),
    setSecret: vi.fn(async (reference, secret) => { secrets.set(reference, secret); }),
    deleteSecret: vi.fn(async (reference) => secrets.delete(reference)),
  };
  const sshRunner = { run: vi.fn().mockRejectedValue(new Error("Unexpected SSH call")) };
  const resolveHost = () => undefined;
  runtime = new AutopilotRuntime({
    dataDirectory: directory, cliPath: join(directory, "moshi-cli.js"), skillPath: join(directory, "skill"),
    backends: new AgentBackendRegistry(), sshRunner, keychain, resolveHost,
    completeTask: vi.fn().mockResolvedValue(undefined), notify: vi.fn(),
  });
  main = makeWindow();
  closed = makeWindow(true);
  const mainWindow = main as unknown as BrowserWindow;
  getMainWindow = vi.fn<() => BrowserWindow | null>().mockReturnValue(mainWindow);
  onSettingsChanged = vi.fn();
  electron.getAllWindows.mockReturnValue([main, closed]);
  dispose = registerAutopilotIpc({
    runtime, keychain, sshRunner, resolveHost, listTasks: async () => [task],
    getMainWindow, onSettingsChanged, trustedSender: (event) => event.sender === mainWindow.webContents,
  });
});

afterEach(async () => {
  dispose?.();
  try {
    await runtime?.stop();
  } finally {
    await rm(directory, { recursive: true, force: true });
    vi.restoreAllMocks();
  }
});

async function invoke<T = unknown>(channel: (typeof channels)[keyof typeof channels], payload?: unknown, event: unknown = {
  sender: main.webContents, senderFrame: main.webContents.mainFrame,
}): Promise<T> {
  const handler = electron.handlers.get(channel);
  if (!handler) throw new Error(`Missing IPC handler for ${channel}`);
  return await handler(event, payload) as T;
}

function saveProject() {
  return invoke<AutopilotProject>(channels.projectSave, {
    name: "Release tools", path: directory, location: { kind: "local" }, defaultBackend: "codex",
  });
}

async function createRun(projectId: string) {
  return invoke<AutopilotRun>(channels.runCreate, {
    projectId, title: "Release audit", goal: "Inspect the release", kind: "audit",
  });
}

describe("Autopilot IPC registration", () => {
  it("registers every channel, broadcasts to live windows and detaches handlers and store events", async () => {
    expect([...electron.handlers.keys()].sort()).toEqual(Object.values(channels).sort());
    const project = await saveProject();
    expect(main.webContents.send).toHaveBeenCalledWith(autopilotChangedChannel, { reason: "project:created" });
    expect(closed.webContents.send).not.toHaveBeenCalled();

    const pending = runtime.browserHost.dispatchCommand({ runId: "run", action: "inspect" });
    const sent = main.webContents.send.mock.calls.find(([channel]) => channel === autopilotBrowserCommandChannel);
    expect(sent?.[1]).toMatchObject({ runId: "run", action: "inspect" });
    await invoke(channels.browserCommandReply, { requestId: sent?.[1].requestId });
    await expect(pending).resolves.toBeUndefined();
    expect(closed.webContents.send).not.toHaveBeenCalled();

    main.webContents.send.mockClear();
    dispose();
    expect(electron.handlers.size).toBe(0);
    runtime.store.deleteProject(project.id);
    expect(main.webContents.send).not.toHaveBeenCalled();
  });

  it.each(["another window", "a subframe", "a missing frame"])("rejects %s before applying any mutation", async (source) => {
    const sender = source === "another window" ? makeWindow().webContents : main.webContents;
    const senderFrame = source === "a subframe" ? {} : source === "a missing frame" ? null : sender.mainFrame;
    const event = { sender, senderFrame };
    const save = vi.spyOn(runtime.store, "saveProject");
    const enqueue = vi.spyOn(runtime.engine, "enqueue");
    await expect(invoke(channels.projectSave, { name: "Injected", path: directory }, event))
      .rejects.toThrow("Untrusted Autopilot IPC request");
    await expect(invoke(channels.runCreate, { title: "Injected" }, event))
      .rejects.toThrow("Untrusted Autopilot IPC request");
    expect(save).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    await expect(runtime.snapshot()).resolves.toMatchObject({ projects: [], runs: [] });
    expect(main.webContents.send).not.toHaveBeenCalled();
  });

  it("creates, updates, lists and deletes projects through the persisted snapshot", async () => {
    expect(await invoke(channels.projectList)).toEqual([]);
    const saved = await saveProject();
    await expect(invoke(channels.projectSave, {
      ...saved, name: "Build tools", verifyCommands: ["npm test"],
    })).resolves.toMatchObject({ id: saved.id, name: "Build tools", verifyCommands: ["npm test"] });
    expect(await invoke(channels.projectList)).toMatchObject([{ id: saved.id, name: "Build tools" }]);
    expect(await invoke(channels.snapshot)).toMatchObject({ projects: [{ id: saved.id }], runs: [] });
    await expect(invoke(channels.projectDelete, { id: ` ${saved.id} ` })).resolves.toBe(true);
    await expect(invoke(channels.projectDelete, saved.id)).resolves.toBe(false);
    expect(await invoke(channels.projectList)).toEqual([]);
  });

  it("picks a workspace, imports its YAML and handles cancellation and root-directory rejection", async () => {
    const workspace = join(directory, "repo");
    await mkdir(join(workspace, ".moshi"), { recursive: true });
    await writeFile(join(workspace, ".moshi", "workspace.yaml"), "baseBranch: release\nverifyCommands: [npm test]\n");
    const yaml = { baseBranch: "release", verifyCommands: ["npm test"] };
    electron.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [workspace] });
    await expect(invoke(channels.projectPickLocal)).resolves.toEqual({ path: workspace, yaml });
    expect(electron.dialog.showOpenDialog).toHaveBeenLastCalledWith(main, expect.objectContaining({ properties: ["openDirectory"] }));
    await expect(invoke(channels.projectInspectYaml, { path: ` ${workspace} `, location: { kind: "local" } })).resolves.toEqual(yaml);
    await expect(invoke(channels.projectInspectYaml, { path: directory, location: { kind: "local" } })).resolves.toBeNull();

    getMainWindow.mockReturnValue(null);
    electron.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })
      .mockResolvedValueOnce({ canceled: false, filePaths: [parse(directory).root] });
    await expect(invoke(channels.projectPickLocal)).resolves.toBeNull();
    expect(electron.dialog.showOpenDialog).toHaveBeenLastCalledWith(expect.objectContaining({ properties: ["openDirectory"] }));
    await expect(invoke(channels.projectPickLocal)).rejects.toThrow("不能把磁盘根目录作为项目目录");
  });

  it("saves, tests, clears and deletes Forge credentials without returning the token", async () => {
    const testConnection = vi.spyOn(runtime.forge, "testConnection").mockResolvedValue({ ok: true, message: "Connected" });
    const input = { kind: "gitlab", name: "Team", baseUrl: "https://git.example.test", authMode: "token" };
    const saved = await invoke<ForgeInstanceConfig>(channels.forgeSave, { ...input, token: " test-token " });
    expect(saved).toMatchObject({ ...input, hasToken: true });
    expect(saved).not.toHaveProperty("token");
    expect(keychain.setSecret).toHaveBeenCalledWith(keychainRefForForge(saved.id), "test-token");

    await expect(invoke(channels.forgeTest, { id: ` ${saved.id} ` })).resolves.toEqual({ ok: true, message: "Connected" });
    expect(testConnection).toHaveBeenLastCalledWith(expect.objectContaining({ id: saved.id }), "test-token");
    await invoke(channels.forgeTest, { kind: "github", baseUrl: "github.com", token: " temporary " });
    expect(testConnection).toHaveBeenLastCalledWith(expect.objectContaining({
      id: "draft", kind: "github", baseUrl: "github.com", authMode: "cli",
    }), "temporary");
    await expect(invoke(channels.forgeTest, { id: "gone" })).rejects.toThrow("Forge 配置不存在");

    await expect(invoke(channels.forgeSave, { ...input, id: saved.id, token: " " })).resolves.toMatchObject({ hasToken: true });
    await expect(invoke(channels.forgeSave, { ...input, id: saved.id, clearToken: true, token: "ignored" }))
      .resolves.toMatchObject({ hasToken: false });
    expect(keychain.setSecret).toHaveBeenCalledTimes(1);
    await expect(invoke(channels.forgeDelete, { id: saved.id })).resolves.toBe(true);
    expect(runtime.store.getForge(saved.id)).toBeUndefined();
  });

  it("saves and updates a loop, enqueues its run and returns null if no new run is created", async () => {
    const project = await saveProject();
    const loop = await invoke<AutopilotLoop>(channels.loopSave, {
      projectId: project.id, name: "Daily", runKind: "audit", triggerKind: "schedule", prompt: "Review builds",
    });
    await expect(invoke(channels.loopSave, { ...loop, intervalMinutes: 4 })).resolves.toMatchObject({
      id: loop.id, intervalMinutes: 4,
    });
    const run = await invoke<AutopilotRun>(channels.loopRunNow, { id: loop.id });
    expect(run).toMatchObject({ projectId: project.id, loopId: loop.id, state: "queued", trigger: "manual" });
    await expect(invoke(channels.loopDelete, { id: loop.id })).resolves.toBe(true);
    await expect(invoke(channels.loopRunNow, loop.id)).resolves.toBeNull();
  });

  it("controls a run and returns its timeline, saved terminal session, diff and discard result", async () => {
    const project = await saveProject();
    const run = await createRun(project.id);
    await expect(invoke(channels.runDetail, "unknown")).resolves.toBeNull();
    await expect(invoke(channels.runPause, { runId: ` ${run.id} ` })).resolves.toMatchObject({ state: "paused" });
    await expect(invoke(channels.runResume, run.id)).resolves.toMatchObject({ state: "queued" });
    await expect(invoke(channels.runCancel, { runId: run.id })).resolves.toMatchObject({ state: "cancelled" });

    runtime.store.updateRun(run.id, {
      state: "inbox_ready", unread: true, sessionId: "session-1",
      worktree: { mode: "worktree", location: project.location, repoPath: directory, workPath: directory, branch: "moshi/audit" },
    });
    await expect(invoke(channels.runMarkRead, { runId: run.id })).resolves.toMatchObject({ unread: false });
    await expect(invoke(channels.runTerminalCommand, { runId: run.id })).resolves.toMatchObject({
      cwd: directory, branch: "moshi/audit", sessionId: "session-1", resumeCommand: expect.stringMatching(/^codex resume .*session-1/u),
    });
    const diff = { runId: run.id, files: [], patches: {} };
    const readDiff = vi.spyOn(runtime.worktrees, "readDiff").mockResolvedValue(diff);
    await expect(invoke(channels.runDiff, { runId: run.id })).resolves.toEqual(diff);
    expect(readDiff).toHaveBeenCalledWith(project, expect.objectContaining({ branch: "moshi/audit" }), undefined, run.id);
    await expect(invoke(channels.runFollowUp, { runId: run.id, prompt: " Review docs ", captures: [capture] }))
      .resolves.toMatchObject({ state: "queued" });
    const detail = await invoke<AutopilotRunDetail>(channels.runDetail, { runId: run.id });
    expect(detail.events.map((event) => event.title)).toEqual(expect.arrayContaining([
      "Run paused", "Run resumed", "Run cancelled", "Follow-up queued with 1 Design Mode capture(s)",
    ]));
    const clean = vi.spyOn(runtime.worktrees, "cleanWorktree").mockResolvedValue(undefined);
    await expect(invoke(channels.runShip, { runId: run.id, action: "discard" })).resolves.toMatchObject({ ok: true });
    expect(clean).toHaveBeenCalledWith(project, expect.objectContaining({ branch: "moshi/audit" }), true);
    expect(runtime.store.getRun(run.id)).toMatchObject({ state: "discarded", worktree: { cleaned: true } });
  });

  it("creates, deletes and sends review comments and persists desktop decisions and approvals", async () => {
    const run = await createRun((await saveProject()).id);
    const draft = await invoke<{ id: string }>(channels.commentAdd, {
      runId: run.id, filePath: " src/app.ts ", line: "12", side: "old", body: " Explain this change ",
    });
    expect(draft).toMatchObject({ filePath: "src/app.ts", line: 12, side: "old", body: "Explain this change", status: "draft" });
    const unused = await invoke<{ id: string }>(channels.commentAdd, {
      runId: run.id, filePath: "src/app.ts", line: 20, body: "Typo",
    });
    expect(unused).toMatchObject({ side: "new" });
    await expect(invoke(channels.commentDelete, { commentId: unused.id })).resolves.toBe(true);
    await expect(invoke(channels.commentSendBatch, { runId: run.id })).resolves.toMatchObject({ state: "queued" });
    expect(runtime.store.listComments(run.id)).toMatchObject([{ id: draft.id, status: "sent" }]);
    expect(runtime.store.listEvents(run.id)).toContainEqual(expect.objectContaining({
      kind: "comment_batch", detail: expect.stringContaining("Explain this change"),
    }));

    const decision = runtime.store.createDecision({ runId: run.id, title: "Release", question: "Proceed?", options: ["yes"] });
    const approval = runtime.store.createApproval({ runId: run.id, title: "Publish", detail: "Release artifact", risk: "high" });
    await expect(invoke(channels.decisionAnswer, { decisionId: decision.id, answer: " yes " }))
      .resolves.toMatchObject({ status: "answered", answer: "yes", answeredBy: "desktop" });
    await expect(invoke(channels.approvalDecide, { approvalId: approval.id, decision: "denied" }))
      .resolves.toMatchObject({ status: "denied", decidedBy: "desktop" });
    const secondApproval = runtime.store.createApproval({ runId: run.id, title: "Retry", detail: "Confirm retry", risk: "high" });
    await expect(invoke(channels.approvalDecide, { id: secondApproval.id, approve: true }))
      .resolves.toMatchObject({ status: "approved" });
    expect(runtime.store.listOpenDecisions()).toEqual([]);
    expect(runtime.store.listOpenApprovals()).toEqual([]);
  });

  it("updates preview state, captures pixels and propagates browser command failures and follow-ups", async () => {
    const run = await createRun((await saveProject()).id);
    await expect(invoke(channels.browserNavigate, { runId: run.id, url: ` ${capture.url} ` }))
      .resolves.toEqual({ ok: true, runId: run.id, url: capture.url });
    expect(runtime.browserHost.getUrl(run.id)).toBe(capture.url);
    const pending = runtime.browserHost.dispatchCommand({ runId: run.id, action: "inspect" });
    const result = expect(pending).rejects.toThrow("preview unavailable");
    const sent = main.webContents.send.mock.calls.find(([channel]) => channel === autopilotBrowserCommandChannel);
    await expect(invoke(channels.browserCommandReply, { requestId: sent?.[1].requestId, error: " preview unavailable " }))
      .resolves.toEqual({ ok: true });
    await result;

    const rect = { x: -4.2, y: "9.3", width: 100.4, height: 30.6 };
    main.webContents.capturePage.mockResolvedValueOnce({ isEmpty: () => false, toDataURL: () => "data:image/png;base64,AA" })
      .mockResolvedValueOnce({ isEmpty: () => true });
    await expect(invoke(channels.browserCapturePage, rect)).resolves.toEqual({ dataUrl: "data:image/png;base64,AA" });
    expect(main.webContents.capturePage).toHaveBeenCalledWith({ x: 0, y: 9, width: 100, height: 31 });
    await expect(invoke(channels.browserCapturePage, rect)).rejects.toThrow("捕获到的页面截图为空");
    getMainWindow.mockReturnValue(null);
    await expect(invoke(channels.browserCapturePage, rect)).rejects.toThrow("主窗口未打开");

    const followUp = vi.spyOn(runtime.engine, "followUp");
    await expect(invoke(channels.browserSendCapture, { runId: run.id, capture, note: " Adjust header " }))
      .resolves.toMatchObject({ state: "queued" });
    expect(runtime.browserHost.getCaptures(run.id)).toContainEqual(capture);
    expect(followUp).toHaveBeenLastCalledWith(run.id, "Adjust header", [capture]);
    await invoke(channels.browserSendCapture, { runId: run.id, capture });
    expect(followUp).toHaveBeenLastCalledWith(run.id, expect.stringContaining("请根据捕获"), [capture]);
  });

  it("returns stored settings, Keychain presence and links for valid board tasks", async () => {
    await expect(invoke(channels.settingsSave, { maxConcurrentRuns: 3 })).resolves.toMatchObject({ maxConcurrentRuns: 3 });
    expect(onSettingsChanged).toHaveBeenCalledWith(runtime.store.getSettings());
    await expect(invoke(channels.agentSecretSet, { provider: "deepseek", secret: " fake-key " })).resolves.toEqual({ ok: true });
    expect(keychain.setSecret).toHaveBeenCalledWith("agent:deepseek", "fake-key");
    await vi.mocked(keychain.getSecret).withImplementation(async (reference) => {
      if (reference === "agent:deepseek") throw new Error("Keychain locked");
      return null;
    }, async () => {
      const lockedStatus = Object.fromEntries(agentSecretIds.map((id) => [id, false]));
      await expect(invoke(channels.agentSecretStatus)).resolves.toEqual(lockedStatus);
    });
    const expectedStatus = Object.fromEntries(agentSecretIds.map((id) => [id, id === "deepseek"]));
    await expect(invoke(channels.agentSecretStatus)).resolves.toEqual(expectedStatus);
    await expect(invoke(channels.agentSecretClear, { agentId: "deepseek" })).resolves.toEqual({ ok: true });
    await expect(invoke(channels.agentSecretStatus)).resolves.toMatchObject({ deepseek: false });

    const project = await saveProject();
    const runs = await invoke<AutopilotRun[]>(channels.taskDispatch, {
      projectId: project.id, taskIds: ["removed-task", task.id], kind: "audit", backend: "codex",
      readOnly: true, verifyCommands: ["npm test", 42], crossReviewEnabled: false,
    });
    expect(runs).toMatchObject([{
      taskId: task.id, kind: "audit", backend: "codex", readOnly: true,
      verifyCommands: ["npm test"], crossReviewEnabled: false,
      goal: expect.stringContaining("- [ ] Read the log"),
    }]);
    await expect(invoke(channels.taskLinks)).resolves.toMatchObject([{ taskId: task.id, runId: runs[0]?.id }]);
  });

  it("uses English for IPC validation and the default Design Mode prompt", async () => {
    vi.spyOn(runtime, "language", "get").mockReturnValue("en");
    const project = await saveProject();
    const run = await createRun(project.id);
    const followUp = vi.spyOn(runtime.engine, "followUp").mockReturnValue(run);
    await expect(invoke(channels.runFollowUp, { runId: run.id, prompt: "" })).rejects.toThrow("Invalid prompt");
    await invoke(channels.browserSendCapture, { runId: run.id, capture });

    const [, prompt] = followUp.mock.calls[0];
    expect(prompt).toContain("Use the captured element and its style context");
    expect(prompt).not.toMatch(/\p{Script=Han}/u);
  });

  it.each([
    [channels.projectDelete, [], "无效的请求参数"],
    [channels.projectInspectYaml, { path: "x".repeat(4001) }, "项目路径无效"],
    [channels.runDetail, { runId: " " }, "任务编号无效"],
    [channels.runFollowUp, { runId: "run", prompt: "" }, "指令内容无效"],
    [channels.approvalDecide, { approvalId: "approval", decision: "maybe" }, "审批决定无效"],
    [channels.browserNavigate, { runId: "run", url: 123 }, "网址无效"],
    [channels.browserCapturePage, { x: 0, y: 0, width: 0, height: 5 }, "页面截图区域无效"],
    [channels.browserSendCapture, { runId: "run", capture: {} }, "页面元素捕获数据无效"],
    [channels.agentSecretSet, { provider: "unsupported", secret: "fake-key" }, "不支持为这个 Agent 保存密钥"],
    [channels.agentSecretSet, { provider: "deepseek", secret: "internal space" }, "密钥格式不对"],
    [channels.taskDispatch, { projectId: "p", taskIds: [] }, "请选择有效的看板任务"],
    [channels.taskDispatch, { projectId: "p", taskIds: new Array<string>(51).fill(task.id) }, "请选择有效的看板任务"],
    [channels.taskDispatch, { projectId: "p", taskIds: ["gone"] }, "所选任务已不在看板上"],
  ] as const)("rejects invalid input to %s without applying side effects (%s)", async (channel, input, error) => {
    await expect(invoke(channel, input)).rejects.toThrow(error);
    expect(runtime.store.listRuns()).toEqual([]);
    expect(keychain.setSecret).not.toHaveBeenCalled();
    expect(main.webContents.capturePage).not.toHaveBeenCalled();
  });
});
