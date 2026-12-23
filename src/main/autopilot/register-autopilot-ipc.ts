import { parse, resolve } from "node:path";
import { BrowserWindow, dialog, ipcMain } from "electron";
import {
  autopilotBrowserCommandChannel,
  autopilotChangedChannel,
  autopilotChannels,
  type AutopilotBrowserCommand,
  type AutopilotChangedEvent,
  type AutopilotSettings,
  type CreateRunInput,
  type DesignModeCapture,
  type ShipRunInput,
} from "../../shared/autopilot-contracts";
import { agentSecretIds } from "../../shared/bot-contracts";
import type { HostRecord, TaskRecord } from "../../shared/contracts";
import type { KeychainService } from "../hosts";
import type { RemoteCommandRunner } from "../remote";
import type { AutopilotRuntime } from "./AutopilotRuntime";
import type { SaveForgeInput, SaveLoopInput, SaveProjectInput } from "./AutopilotStore";
import { localized } from "./language";
import { loadWorkspaceConfig } from "./WorkspaceConfig";

export interface RegisterAutopilotIpcOptions {
  runtime: AutopilotRuntime;
  keychain: Pick<KeychainService, "getSecret" | "setSecret" | "deleteSecret" | "referenceForAgent">;
  sshRunner: RemoteCommandRunner;
  resolveHost(hostId: string): HostRecord | undefined;
  listTasks(): Promise<TaskRecord[]>;
  getMainWindow(): BrowserWindow | null;
  trustedSender: (event: Electron.IpcMainInvokeEvent) => boolean;
  onSettingsChanged?(settings: AutopilotSettings): void;
}

export function registerAutopilotIpc(options: RegisterAutopilotIpcOptions): () => void {
  const { runtime, keychain, sshRunner, resolveHost, listTasks, getMainWindow, trustedSender, onSettingsChanged } = options;
  const copy = (english: string, chinese: string): string => localized(runtime.language, english, chinese);

  const asObject = (value: unknown): Record<string, unknown> => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(copy("Invalid request payload", "无效的请求参数"));
    }
    return value as Record<string, unknown>;
  };

  const requireString = (value: unknown, englishLabel: string, chineseLabel: string, maxLen = 200): string => {
    if (typeof value !== "string" || !value.trim() || value.length > maxLen) {
      throw new Error(copy(`Invalid ${englishLabel}`, `${chineseLabel}无效`));
    }
    return value.trim();
  };

  const registered: string[] = [];

  const handle = (channel: string, fn: (payload: unknown) => unknown): void => {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (event, payload: unknown) => {
      if (!event.senderFrame || event.senderFrame !== event.sender?.mainFrame || !trustedSender(event)) {
        throw new Error("Untrusted Autopilot IPC request");
      }
      return fn(payload);
    });
    registered.push(channel);
  };

  const broadcast = (channel: string, payload: unknown): void => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(channel, payload);
    }
  };

  const offChange = runtime.onChange((event: AutopilotChangedEvent) => {
    broadcast(autopilotChangedChannel, event);
  });

  runtime.browserHost.setEmitter((command: AutopilotBrowserCommand) => {
    broadcast(autopilotBrowserCommandChannel, command);
  });

  handle(autopilotChannels.snapshot, () => runtime.snapshot());
  handle(autopilotChannels.projectList, () => runtime.store.listProjects());
  handle(autopilotChannels.projectSave, (payload) => runtime.store.saveProject(payload as SaveProjectInput));
  handle(autopilotChannels.projectDelete, (payload) => {
    const id = typeof payload === "string" ? payload : requireString(asObject(payload).id, "project ID", "项目编号");
    return runtime.store.deleteProject(id);
  });
  handle(autopilotChannels.projectPickLocal, async () => {
    const win = getMainWindow();
    const dialogOpts = {
      title: copy("Choose a local Git project directory", "选择本机 Git 项目目录"),
      properties: ["openDirectory"] as Array<"openDirectory">,
    };
    const result = win && !win.isDestroyed()
      ? await dialog.showOpenDialog(win, dialogOpts)
      : await dialog.showOpenDialog(dialogOpts);
    if (result.canceled || !result.filePaths[0]) return null;
    const chosen = resolve(result.filePaths[0]);
    if (parse(chosen).root === chosen) throw new Error(copy("The disk root cannot be used as a project directory", "不能把磁盘根目录作为项目目录"));
    const yaml = await loadWorkspaceConfig({ kind: "local" }, chosen).catch(() => undefined);
    return { path: chosen, yaml };
  });
  handle(autopilotChannels.projectInspectYaml, async (payload) => {
    const input = asObject(payload);
    const location = input.location as { kind: "local" } | { kind: "ssh"; hostId: string };
    const path = requireString(input.path, "project path", "项目路径", 4_000);
    return (await loadWorkspaceConfig(location, path, { resolveHost, ssh: sshRunner })) ?? null;
  });

  handle(autopilotChannels.forgeSave, async (payload) => {
    const input = asObject(payload);
    const token = typeof input.token === "string" ? input.token : undefined;
    const clearToken = input.clearToken === true;
    const saved = runtime.store.saveForge(input as unknown as SaveForgeInput);
    if (clearToken) {
      await runtime.deleteForgeToken(saved.id);
    } else if (token && token.trim()) {
      await runtime.saveForgeToken(saved.id, token.trim());
    }
    return {
      ...saved,
      hasToken: Boolean(await runtime.getForgeToken(saved.id)),
    };
  });
  handle(autopilotChannels.forgeDelete, async (payload) => {
    const id = typeof payload === "string" ? payload : requireString(asObject(payload).id, "forge ID", "Forge 编号");
    await runtime.deleteForgeToken(id);
    return runtime.store.deleteForge(id);
  });
  handle(autopilotChannels.forgeTest, async (payload) => {
    const input = asObject(payload);
    const forgeId = typeof input.id === "string" && input.id.trim() ? input.id.trim() : undefined;
    const storedForge = forgeId ? runtime.store.getForge(forgeId) : undefined;
    const forge = storedForge ?? (typeof input.kind === "string" && typeof input.baseUrl === "string"
      ? {
        id: forgeId ?? "draft",
        kind: input.kind === "gitlab" ? "gitlab" as const : "github" as const,
        name: typeof input.name === "string" ? input.name : "test",
        baseUrl: input.baseUrl,
        authMode: input.authMode === "token" ? "token" as const : "cli" as const,
        createdAt: "",
        updatedAt: "",
      }
      : undefined);
    if (!forge) throw new Error(copy("Forge configuration not found", "Forge 配置不存在"));
    const token = typeof input.token === "string" && input.token.trim()
      ? input.token.trim()
      : forgeId
        ? await runtime.getForgeToken(forgeId)
        : undefined;
    return runtime.forge.testConnection(forge, token);
  });

  handle(autopilotChannels.loopSave, (payload) => runtime.store.saveLoop(payload as SaveLoopInput));
  handle(autopilotChannels.loopDelete, (payload) => {
    const id = typeof payload === "string" ? payload : requireString(asObject(payload).id, "loop ID", "循环编号");
    return runtime.store.deleteLoop(id);
  });
  handle(autopilotChannels.loopRunNow, async (payload) => {
    const id = typeof payload === "string" ? payload : requireString(asObject(payload).id, "loop ID", "循环编号");
    const result = await runtime.scheduler.runNow(id);
    const firstId = result.triggeredRunIds[0];
    return firstId ? runtime.store.getRun(firstId) ?? null : null;
  });

  handle(autopilotChannels.runCreate, (payload) => runtime.engine.enqueue(payload as CreateRunInput));
  handle(autopilotChannels.runDetail, (payload) => {
    const runId = typeof payload === "string" ? payload : requireString(asObject(payload).runId, "run ID", "任务编号");
    return runtime.store.getRunDetail(runId) ?? null;
  });
  handle(autopilotChannels.runPause, (payload) => {
    const runId = typeof payload === "string" ? payload : requireString(asObject(payload).runId, "run ID", "任务编号");
    return runtime.engine.pause(runId);
  });
  handle(autopilotChannels.runResume, (payload) => {
    const runId = typeof payload === "string" ? payload : requireString(asObject(payload).runId, "run ID", "任务编号");
    return runtime.engine.resume(runId);
  });
  handle(autopilotChannels.runCancel, (payload) => {
    const runId = typeof payload === "string" ? payload : requireString(asObject(payload).runId, "run ID", "任务编号");
    return runtime.engine.cancel(runId);
  });
  handle(autopilotChannels.runFollowUp, (payload) => {
    const input = asObject(payload);
    const runId = requireString(input.runId, "run ID", "任务编号");
    const prompt = requireString(input.prompt, "prompt", "指令内容", 50_000);
    const captures = Array.isArray(input.captures) ? (input.captures as DesignModeCapture[]) : undefined;
    return runtime.engine.followUp(runId, prompt, captures);
  });
  handle(autopilotChannels.runMarkRead, (payload) => {
    const runId = typeof payload === "string" ? payload : requireString(asObject(payload).runId, "run ID", "任务编号");
    return runtime.store.updateRun(runId, { unread: false }) ?? null;
  });
  handle(autopilotChannels.runDiff, (payload) => {
    const runId = typeof payload === "string" ? payload : requireString(asObject(payload).runId, "run ID", "任务编号");
    return runtime.readRunDiff(runId);
  });
  handle(autopilotChannels.runShip, (payload) => runtime.engine.ship(payload as ShipRunInput));
  handle(autopilotChannels.runTerminalCommand, (payload) => {
    const runId = typeof payload === "string" ? payload : requireString(asObject(payload).runId, "run ID", "任务编号");
    const run = runtime.store.getRun(runId);
    const info = runtime.engine.terminalResumeCommand(runId);
    return {
      cwd: info.cwd,
      ...(info.hostId ? { hostId: info.hostId } : {}),
      ...(run?.worktree?.branch ? { branch: run.worktree.branch } : {}),
      ...(run?.sessionId ? { sessionId: run.sessionId } : {}),
      resumeCommand: info.command,
    };
  });

  handle(autopilotChannels.commentAdd, (payload) => {
    const input = asObject(payload);
    return runtime.store.addComment({
      runId: requireString(input.runId, "run ID", "任务编号"),
      filePath: requireString(input.filePath, "file path", "文件路径", 1_000),
      line: Number(input.line),
      side: input.side === "old" ? "old" : "new",
      body: requireString(input.body, "comment", "批注内容", 8_000),
    });
  });
  handle(autopilotChannels.commentDelete, (payload) => {
    const id = typeof payload === "string"
      ? payload
      : requireString(asObject(payload).commentId ?? asObject(payload).id, "comment ID", "批注编号");
    return runtime.store.deleteComment(id);
  });
  handle(autopilotChannels.commentSendBatch, (payload) => {
    const runId = typeof payload === "string" ? payload : requireString(asObject(payload).runId, "run ID", "任务编号");
    return runtime.engine.sendInlineComments(runId);
  });

  handle(autopilotChannels.decisionAnswer, (payload) => {
    const input = asObject(payload);
    const id = requireString(input.id ?? input.decisionId, "decision ID", "决策编号");
    const answer = requireString(input.answer, "reply", "回复内容", 8_000);
    return runtime.engine.answerDecision(id, answer, "desktop");
  });
  handle(autopilotChannels.approvalDecide, (payload) => {
    const input = asObject(payload);
    const id = requireString(input.id ?? input.approvalId, "approval ID", "审批编号");
    const approved = typeof input.approve === "boolean"
      ? input.approve
      : input.decision === "approved"
        ? true
        : input.decision === "denied"
          ? false
          : undefined;
    if (approved === undefined) throw new Error(copy("Invalid approval decision", "审批决定无效"));
    return runtime.engine.decideApproval(id, approved ? "approved" : "denied", "desktop");
  });

  handle(autopilotChannels.browserNavigate, (payload) => {
    const input = asObject(payload);
    const runId = requireString(input.runId, "run ID", "任务编号");
    const url = requireString(input.url, "URL", "网址", 4_000);
    runtime.browserHost.setUrl(runId, url);
    return { ok: true, runId, url };
  });
  handle(autopilotChannels.browserCommandReply, (payload) => {
    const input = asObject(payload);
    const requestId = requireString(input.requestId, "browser command ID", "浏览器命令编号");
    if (typeof input.error === "string" && input.error.trim()) {
      runtime.browserHost.rejectCommand(requestId, input.error.trim());
    } else {
      runtime.browserHost.resolveCommand(requestId, input.result ?? { ok: true });
    }
    return { ok: true };
  });
  handle(autopilotChannels.browserCapturePage, async (payload) => {
    const win = getMainWindow();
    if (!win || win.isDestroyed()) {
      throw new Error(copy("Open the main window before taking a page screenshot", "主窗口未打开，无法捕获真实页面像素截图"));
    }
    const input = asObject(payload);
    const x = Math.max(0, Math.round(Number(input.x)));
    const y = Math.max(0, Math.round(Number(input.y)));
    const width = Math.round(Number(input.width));
    const height = Math.round(Number(input.height));
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      throw new Error(copy("Invalid screenshot region. Width and height must be positive.", "页面截图区域无效（宽高必须大于 0）"));
    }
    const image = await win.webContents.capturePage({ x, y, width, height });
    if (image.isEmpty()) {
      throw new Error(copy("The screenshot is empty. Check that the embedded preview is visible.", "捕获到的页面截图为空，请确认内嵌预览区域可见"));
    }
    return { dataUrl: image.toDataURL() };
  });
  handle(autopilotChannels.browserSendCapture, (payload) => {
    const input = asObject(payload);
    const runId = requireString(input.runId, "run ID", "任务编号");
    const capture = input.capture as DesignModeCapture;
    if (!capture || typeof capture !== "object" || typeof capture.selector !== "string") {
      throw new Error(copy("Invalid captured page element", "页面元素捕获数据无效"));
    }
    runtime.browserHost.recordCapture(runId, capture);
    const note = typeof input.note === "string" && input.note.trim()
      ? input.note.trim()
      : copy("Use the captured element and its style context to locate and update the corresponding frontend code.", "请根据捕获的页面元素与样式上下文定位并修改对应前端代码。");
    return runtime.engine.followUp(runId, note, [capture]);
  });

  handle(autopilotChannels.settingsSave, (payload) => {
    const saved = runtime.store.saveSettings(payload as Partial<AutopilotSettings>);
    onSettingsChanged?.(saved);
    return saved;
  });

  const requireAgentId = (payload: unknown): string => {
    const obj = asObject(payload);
    const agentId = obj.provider ?? obj.agentId;
    if (typeof agentId !== "string" || !agentSecretIds.includes(agentId)) {
      throw new Error(copy("This agent does not support saved API keys", "不支持为这个 Agent 保存密钥"));
    }
    return agentId;
  };
  handle(autopilotChannels.agentSecretStatus, async () =>
    Object.fromEntries(
      await Promise.all(
        agentSecretIds.map(async (agentId) => [
          agentId,
          Boolean(await keychain.getSecret(keychain.referenceForAgent(agentId)).catch(() => null)),
        ]),
      ),
    ),
  );
  handle(autopilotChannels.agentSecretSet, async (payload) => {
    const agentId = requireAgentId(payload);
    const secret = asObject(payload).secret;
    if (typeof secret !== "string" || !secret.trim() || secret.length > 500 || /\s/u.test(secret.trim())) {
      throw new Error(copy("Invalid API key format", "密钥格式不对"));
    }
    await keychain.setSecret(keychain.referenceForAgent(agentId), secret.trim());
    return { ok: true };
  });
  handle(autopilotChannels.agentSecretClear, async (payload) => {
    await keychain.deleteSecret(keychain.referenceForAgent(requireAgentId(payload)));
    return { ok: true };
  });

  handle(autopilotChannels.taskDispatch, async (payload) => {
    const input = asObject(payload);
    const projectId = requireString(input.projectId, "project ID", "项目编号");
    const taskIds = input.taskIds;
    if (!Array.isArray(taskIds) || taskIds.length === 0 || taskIds.length > 50 || !taskIds.every((id) => typeof id === "string")) {
      throw new Error(copy("Select valid Kanban tasks", "请选择有效的看板任务"));
    }
    const board = new Map((await listTasks()).map((task) => [task.id, task]));
    const tasks = taskIds.map((id) => board.get(id)).filter((task): task is TaskRecord => task !== undefined);
    if (tasks.length === 0) throw new Error(copy("The selected tasks are no longer on the board", "所选任务已不在看板上"));
    return runtime.dispatchKanbanTasks(projectId, tasks, {
      ...(typeof input.kind === "string" ? { kind: input.kind as CreateRunInput["kind"] } : {}),
      ...(typeof input.backend === "string" ? { backend: input.backend } : {}),
      ...(typeof input.readOnly === "boolean" ? { readOnly: input.readOnly } : {}),
      ...(Array.isArray(input.verifyCommands) ? { verifyCommands: input.verifyCommands.filter((c): c is string => typeof c === "string") } : {}),
      ...(typeof input.crossReviewEnabled === "boolean" ? { crossReviewEnabled: input.crossReviewEnabled } : {}),
    });
  });

  handle(autopilotChannels.taskLinks, () => runtime.store.taskLinks());

  return () => {
    offChange();
    for (const channel of registered) {
      ipcMain.removeHandler(channel);
    }
  };
}
