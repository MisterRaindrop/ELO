import { app, BrowserWindow, dialog } from "electron";
import { execFile } from "node:child_process";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { botChannels } from "../../shared/bot-contracts";
import type { AppSnapshot, HostRecord, Language, SessionRecord } from "../../shared/contracts";
import { coreHostId } from "../../shared/execution-contracts";
import { isLocalHost } from "../../shared/session-keeper";
import { canInferTerminalActivity } from "../../shared/session-turn-state";
import { TerminalActivityTracker } from "../../shared/terminal-activity-tracker";
import { voiceRuntimeManifestSchema } from "../../shared/voice-runtime-manifest";
import type { ActivityInboxService } from "../activity/ActivityInboxService";
import type { SessionTitleService } from "../activity/session-title-service";
import type { SnapshotCoordinator } from "../application";
import type { AutopilotRuntime } from "../autopilot/AutopilotRuntime";
import type { BotComputers } from "../bots/bot-computers";
import type { BotCore } from "../bots/bot-core";
import type { BotRepository } from "../bots/BotRepository";
import type { CoreDatabase } from "../core/database";
import type { DailyChatService } from "../daily-chat/daily-chat-service";
import type { BotSupervisor } from "../executions/BotSupervisor";
import type { ExecutionStore } from "../executions/ExecutionStore";
import type { HostStore, KeychainService, SshAskpassService } from "../hosts";
import { hostSessionConversationKey } from "../hosts/host-session-meta";
import { loginEnvironment } from "../login-environment";
import type { MobileApprovals } from "../mobile/mobile-approvals";
import { MobileBotSharing } from "../mobile/mobile-bot-sharing";
import type { MobileBots } from "../mobile/mobile-bots";
import { MobileDiscussions } from "../mobile/mobile-discussions";
import { createElectronSelfInspector } from "../mobile/mobile-mac-window-cdp";
import { MobileNotifications, ApplePush, apnsConfig, type MobileNotificationsOptions } from "../mobile/mobile-notifications";
import { MobilePreview } from "../mobile/mobile-preview";
import { MobileProjectBrowser } from "../mobile/mobile-project-browser";
import { MobileRuntime } from "../mobile/mobile-runtime";
import type { MobileServerOptions } from "../mobile/mobile-server";
import type { MobileSessionChat } from "../mobile/mobile-session-chat";
import { MobileSimulator } from "../mobile/mobile-simulator";
import type { MobileUsage } from "../mobile/mobile-usage";
import type { MobileUsageStats } from "../mobile/mobile-usage-stats";
import { MobileVoiceLibrary } from "../mobile/mobile-voice-library";
import { registerMobileVoiceSettings } from "../mobile/mobile-voice-settings";
import { mobileSnapshot } from "../mobile/protocol";
import { fetchWithMainHttpClient } from "../network/http-client";
import type { ProviderAccountService } from "../provider-accounts";
import type { RateLimitService } from "../rate-limits";
import type { UplinkRouteResolver } from "../providers/ccmux/keychain-ssh-runner";
import type { KeychainSshRunner } from "../remote";
import type { LocalCommandRunner } from "../remote/local-runner";
import type { RuntimeProfile } from "../runtime-profile";
import type { BotScheduler } from "../schedules/BotScheduler";
import type { BotScheduleStore } from "../schedules/BotScheduleStore";
import type { SecretRequestService } from "../secrets/SecretRequestService";
import type { SecretRequestCancelInput, SecretRequestSubmitInput } from "../../shared/secret-requests";
import { sessionTarget, type SessionBackend, type SessionBackends } from "../sessions";
import type { GuardTerminalAction } from "../sessions/codex-cloud-auto-reconnect";
import type { BoardStageStore, TaskStore } from "../tasks";
import { LocalVoiceStackManager } from "../voice/local-voice-stack";
import { ProjectReader } from "../voice/project-reader";
import { QwenRuntimeManager } from "../voice/qwen-runtime-manager";
import { createVoiceModule, type VoiceModule } from "../voice/voice-module";
import { RemoteFileService, type RemoteFileTransferService } from "../workbench";

type CommandRegistry = NonNullable<MobileServerOptions["commands"]>;
type TerminalActivity = NonNullable<MobileServerOptions["terminalActivity"]>;
type VoiceOptions = Parameters<typeof createVoiceModule>[0];
type VoiceServiceOptions = Pick<VoiceOptions, "service" | "localBridge">;

interface MobileSessionCommands {
  coordinator: Pick<SnapshotCoordinator, "getSnapshot">;
  providerAccounts: ProviderAccountService;
  rateLimits: RateLimitService;
  usageStats: ConstructorParameters<typeof MobileUsageStats>[0];
  sessionChat: MobileSessionChat;
  sessionTitleService: Pick<SessionTitleService, "setCustomTitle" | "peekConversationId">;
  autopilotRuntime: AutopilotRuntime;
  sshRunner: KeychainSshRunner;
  secretRequests?: Pick<SecretRequestService, "list" | "submit" | "cancel">;
}

export function createMobileCommandRegistry({
  coordinator, providerAccounts, rateLimits, usageStats, sessionChat, sessionTitleService, autopilotRuntime, sshRunner, secretRequests,
}: MobileSessionCommands): CommandRegistry {
  const commandRegistry = new Map<string, (value: unknown) => unknown>();
  let usage: MobileUsage | undefined;
  const getUsage = async () => {
    const { MobileUsage } = await import("../mobile/mobile-usage");
    // Concurrent phone requests must share the same refresh and account-switch state.
    return usage ??= new MobileUsage(providerAccounts, rateLimits);
  };
  commandRegistry.set("mobile:usage", async (value) => (await getUsage()).snapshot(value));
  commandRegistry.set("mobile:account-switch", async (value) => (await getUsage()).switchAccount(value));
  commandRegistry.set("mobile:usage-stats", async (value) => {
    const { MobileUsageStats } = await import("../mobile/mobile-usage-stats");
    return new MobileUsageStats(usageStats).report(value);
  });
  commandRegistry.set("mobile:autopilot-summary", () => autopilotRuntime.mobile.summary());
  commandRegistry.set("mobile:autopilot-decision", (value) => autopilotRuntime.mobile.answerDecision(value));
  commandRegistry.set("mobile:autopilot-approval", (value) => autopilotRuntime.mobile.decideApproval(value));
  commandRegistry.set("mobile:autopilot-run-action", (value) => autopilotRuntime.mobile.runAction(value));
  commandRegistry.set("mobile:session-chat", (value) => sessionChat.read(value));
  commandRegistry.set("mobile:session-title-set", async (value) => {
    const { hostId, sessionId, title } = (value ?? {}) as Record<string, unknown>;
    if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 512 ||
        (title != null && (typeof title !== "string" || title.length > 200))) throw new Error("Invalid session title request");
    const matches = coordinator.getSnapshot().hosts.flatMap(({ host, sessions }) =>
      sessions.filter((s) => s.id === sessionId && s.hostId === host.id));
    const session = matches[0];
    if (matches.length !== 1 || (hostId !== undefined && session.hostId !== hostId)) throw new Error("Unknown session");
    const titles = await sessionTitleService.setCustomTitle(sessionId, title ?? undefined);
    const conversationKey = hostSessionConversationKey(session, sessionTitleService.peekConversationId(sessionId));
    return { ok: true, sessionId, ...(conversationKey ? { conversationKey } : {}), title: titles[sessionId]?.title ?? null };
  });
  commandRegistry.set("mobile:session-chat-send", (value) => sessionChat.send(value));
  commandRegistry.set("mobile:session-chat-interrupt", (value) => sessionChat.chatInterrupt(value));
  commandRegistry.set("mobile:session-chat-prompt", (value) => sessionChat.mobilePrompt(value));
  commandRegistry.set("mobile:session-chat-answer", (value) => sessionChat.mobileAnswer(value));
  commandRegistry.set("mobile:session-approval", (value) => sessionChat.approval(value));
  commandRegistry.set("mobile:session-approval-decide", (value) => sessionChat.decide(value));
  commandRegistry.set("mobile:session-upload-directory", async (value) => {
    const input = value as { hostId?: string; sessionId?: string } | null;
    const target = coordinator.getSnapshot().hosts.find((h) => h.host.id === input?.hostId);
    if (!target?.sessions.some((s) => s.id === input?.sessionId)) throw new Error("会话已不存在");
    const result = await sshRunner.run(target.host, ["sh", "-c", 'umask 077; mkdir -p "$HOME/.moshi/uploads" && cd "$HOME/.moshi/uploads" && pwd -P']);
    const path = result.stdout.trim();
    if (!path.startsWith("/") || /[\x00-\x1f\x7f]/u.test(path)) throw new Error("无法创建附件目录");
    return { path };
  });
  if (secretRequests) {
    commandRegistry.set("mobile:secret-requests", () => secretRequests.list());
    commandRegistry.set("mobile:secret-submit", async (value) => {
      await secretRequests.submit(value as SecretRequestSubmitInput);
      return { resolved: true };
    });
    commandRegistry.set("mobile:secret-cancel", (value) => {
      secretRequests.cancel(value as SecretRequestCancelInput);
      return { resolved: true };
    });
  }
  return commandRegistry;
}

interface MobileBotCommands {
  mobileBots: MobileBots;
  botSharing: ConstructorParameters<typeof MobileBotSharing>[0];
  botComputers: BotComputers;
  botCore: BotCore;
  handlers: Record<string, (input: unknown) => unknown>;
  supervisor: BotSupervisor;
  scheduleStore: BotScheduleStore;
  getBotScheduler(): BotScheduler | undefined;
}

export function registerMobileBotCommands(commandRegistry: CommandRegistry, {
  mobileBots, botSharing, botComputers, botCore, handlers, supervisor, scheduleStore, getBotScheduler,
}: MobileBotCommands): void {
  commandRegistry.set("mobile:bot-snapshot", (value) => mobileBots.snapshot(value));
  commandRegistry.set("mobile:bot-needs-you", () => mobileBots.needsYou());
  commandRegistry.set("mobile:bot-repo-rules", (value) => mobileBots.repoRules(value));
  commandRegistry.set("mobile:bot-repo-rule-toggle", (value) => mobileBots.setRepoRuleEnabled(value));
  commandRegistry.set("mobile:bot-repo-rule-run", (value) => mobileBots.runRepoRuleNow(value));
  commandRegistry.set("mobile:bot-chat-tree", (value) => mobileBots.chatTree(value));
  commandRegistry.set("mobile:bot-activity", (value) => mobileBots.activity(value));
  commandRegistry.set("mobile:bot-up-next", (value) => mobileBots.upNext(value));
  commandRegistry.set("mobile:bot-items", (value) => mobileBots.botItems(value ?? {}));
  commandRegistry.set("mobile:bot-item", (value) => mobileBots.botItem(value));
  commandRegistry.set("mobile:bot-item-comment", (value) => mobileBots.botItemComment(value));
  commandRegistry.set("mobile:bot-item-status", (value) => mobileBots.botItemStatus(value));
  commandRegistry.set("mobile:bot-item-snooze", (value) => mobileBots.botItemSnooze(value));
  commandRegistry.set("mobile:bot-item-seen", (value) => mobileBots.botItemSeen(value));
  commandRegistry.set("mobile:bot-soul", (value) => mobileBots.soul(value));
  commandRegistry.set("mobile:bot-soul-save", (value) => mobileBots.saveSoul(value));
  commandRegistry.set("mobile:bot-memory", (value) => mobileBots.memory(value));
  commandRegistry.set("mobile:bot-memory-save", (value) => mobileBots.saveMemory(value));
  commandRegistry.set("mobile:bot-memory-move", (value) => mobileBots.moveMemory(value));
  commandRegistry.set("mobile:bot-memory-delete", (value) => mobileBots.deleteMemory(value));
  commandRegistry.set("mobile:bot-memory-history", (value) => mobileBots.memoryHistory(value));
  commandRegistry.set("mobile:bot-memory-history-undo", (value) => mobileBots.undoMemoryHistory(value));
  commandRegistry.set("mobile:bot-journal", (value) => mobileBots.journal(value));
  commandRegistry.set("mobile:bot-skills", (value) => mobileBots.skills(value));
  commandRegistry.set("mobile:bot-skill", (value) => mobileBots.skill(value));
  commandRegistry.set("mobile:bot-skill-save", (value) => mobileBots.saveSkill(value));
  commandRegistry.set("mobile:bot-skill-delete", (value) => mobileBots.deleteSkill(value));
  commandRegistry.set("mobile:bot-connectors", (value) => mobileBots.botConnectors(value));
  commandRegistry.set("mobile:bot-webhook-calls", (value) => mobileBots.webhookCalls(value));
  commandRegistry.set("mobile:bot-access-requests", () => mobileBots.accessRequests());
  commandRegistry.set("mobile:bot-access-decide", (value) => mobileBots.accessDecide(value));
  // A Bot's sharing (where it came from, its exports) and its computer, from the phone.
  const mobileSharing = new MobileBotSharing(botSharing, botComputers, botCore);
  commandRegistry.set("mobile:bot-sharing", (value) => mobileSharing.status(value));
  commandRegistry.set("mobile:bot-computer", (value) => mobileSharing.computer(value));
  commandRegistry.set("mobile:bot-computer-set", (value) => mobileSharing.setComputer(value));
  commandRegistry.set("mobile:bot-chat-connectors", (value) => mobileBots.chatConnectors(value));
  commandRegistry.set("mobile:bot-messages", (value) => mobileBots.messages(value));
  commandRegistry.set("mobile:bot-model-options", () => mobileBots.modelOptions());
  commandRegistry.set("mobile:bot-options", (value) => mobileBots.setOptions(value));
  commandRegistry.set("mobile:bot-create", (value) => mobileBots.create(value));
  commandRegistry.set("mobile:bot-send", (value) => mobileBots.send(value));
  commandRegistry.set("mobile:bot-image-save", (value) => mobileBots.saveImage(value));
  commandRegistry.set("mobile:bot-image", (value) => mobileBots.image(value));
  commandRegistry.set("mobile:bot-link-session", (value) => mobileBots.linkSession(value));
  commandRegistry.set("mobile:bot-unlink-session", (value) => mobileBots.unlinkSession(value));
  // Task threads go through the Mac's own handlers, so the phone links tasks exactly as the Bot window does.
  commandRegistry.set("mobile:bot-link-tasks", (value) => handlers[botChannels.linkTasks]!(value));
  commandRegistry.set("mobile:bot-threads", (value) => handlers[botChannels.threads]!(value));
  commandRegistry.set("mobile:bot-thread-review", (value) => handlers[botChannels.threadReview]!(value));
  commandRegistry.set("mobile:bot-unlink-thread", (value) => handlers[botChannels.unlinkThread]!(value));
  commandRegistry.set("mobile:bot-execution-action", (value) => {
    const input = value as { id?: unknown; action?: unknown; approvalId?: unknown; approve?: unknown; always?: unknown };
    if (typeof input.id !== "string") throw new Error("执行编号无效");
    switch (input.action) {
      case "confirm": return supervisor.confirmPlan(input.id);
      case "pause": return supervisor.pause(input.id);
      case "resume": return supervisor.resume(input.id);
      case "cancel": return supervisor.cancel(input.id);
      case "approval":
        if (typeof input.approvalId !== "string" || typeof input.approve !== "boolean") throw new Error("批准结果无效");
        if (input.always !== undefined && typeof input.always !== "boolean") throw new Error("批准结果无效");
        return supervisor.decideApproval(input.approvalId, input.approve, "mobile:user", undefined, input.always === true && input.approve);
      default: throw new Error("不支持的执行操作");
    }
  });
  commandRegistry.set("mobile:bot-answer-question", (value) => mobileBots.answerQuestion(value));
  commandRegistry.set("mobile:bot-answer-choice", (value) => mobileBots.answerChoice(value));
  commandRegistry.set("mobile:bot-work-offer", (value) => mobileBots.answerWorkOffer(value));
  commandRegistry.set("mobile:bot-handoff-retry", (value) => mobileBots.retryHandoff(value));
  // Group rooms from the phone: Stop, members and lead, new thread, the approval dock.
  commandRegistry.set("mobile:bot-group-stop", (value) => mobileBots.groupStop(value));
  commandRegistry.set("mobile:bot-group-members", (value) => mobileBots.groupMembers(value));
  commandRegistry.set("mobile:bot-group-new-thread", (value) => mobileBots.groupNewThread(value));
  commandRegistry.set("mobile:bot-group-approvals", (value) => mobileBots.groupApprovals(value));
  commandRegistry.set("mobile:bot-memory-undo", (value) => mobileBots.undoMemory(value));
  commandRegistry.set("mobile:bot-update", (value) => mobileBots.updateBot(value));
  commandRegistry.set("mobile:bot-delete", (value) => mobileBots.deleteBot(value));
  commandRegistry.set("mobile:bot-conversation-rename", (value) => mobileBots.renameConversation(value));
  commandRegistry.set("mobile:bot-conversation-delete", (value) => mobileBots.deleteConversation(value));
  commandRegistry.set("mobile:bot-schedule-list", (value) => scheduleStore.list(
    typeof (value as { conversationId?: unknown })?.conversationId === "string"
      ? (value as { conversationId: string }).conversationId
      : undefined,
  ));
  commandRegistry.set("mobile:bot-schedule-save", (value) => scheduleStore.save(value as never));
  commandRegistry.set("mobile:bot-schedule-delete", (value) => scheduleStore.remove(String((value as { id?: unknown })?.id ?? "")));
  commandRegistry.set("mobile:bot-schedule-run", async (value) => {
    const id = String((value as { id?: unknown })?.id ?? "");
    await getBotScheduler()?.runNow(id);
    return scheduleStore.get(id);
  });
}

export function createMobileTerminalActivity(
  getSnapshot: () => AppSnapshot,
  activityInbox: Pick<ActivityInboxService, "terminalState" | "terminalClosed" | "terminalBell">,
) {
  const phoneTerminals = new Map<string, number>();
  const phoneActivity = new TerminalActivityTracker({
    shouldInfer: (id) => getSnapshot().hosts.some(({ sessions }) =>
      sessions.some((session) => session.id === id && canInferTerminalActivity(session))),
    onState: (id, state) => activityInbox.terminalState(id, state),
    onCompleted: () => undefined,
  });
  const terminalActivity: TerminalActivity = (id, event) => {
    switch (event) {
      case "open": {
        const count = phoneTerminals.get(id) ?? 0;
        phoneTerminals.set(id, count + 1);
        if (count === 0) { phoneActivity.connecting(id); phoneActivity.connected(id); }
        break;
      }
      case "close": {
        const count = (phoneTerminals.get(id) ?? 1) - 1;
        if (count > 0) phoneTerminals.set(id, count);
        else { phoneTerminals.delete(id); phoneActivity.remove(id); activityInbox.terminalClosed(id); }
        break;
      }
      case "input": phoneActivity.input(id, "\r"); break;
      case "output": phoneActivity.output(id); break;
      case "bell": activityInbox.terminalBell(id); break;
    }
  };
  return { terminalActivity, dispose: () => phoneActivity.dispose() };
}

interface MobileFileCommands {
  localCommands: LocalCommandRunner;
  localCliHost(): Promise<HostRecord>;
  hostStore: HostStore;
  localUser: string | undefined;
}

export function registerMobileFileCommands(commandRegistry: CommandRegistry, {
  localCommands, localCliHost, hostStore, localUser,
}: MobileFileCommands): void {
  // A paired phone can preview files on this Mac even without an SSH host record for it.
  const mobileLocalFiles = new RemoteFileService(localCommands);
  const readMobileFile = commandRegistry.get("remote-file:read")!;
  const listMobileDirectory = commandRegistry.get("remote-directory:list")!;
  const mobileLocalFileHost = async (value: unknown) => {
    const hostId = (value as { hostId?: unknown } | null)?.hostId;
    if (hostId === coreHostId) return localCliHost();
    const host = typeof hostId === "string" ? await hostStore.get(hostId) : undefined;
    return host && isLocalHost(host, localUser) ? host : undefined;
  };
  commandRegistry.set("remote-file:read", async (value) => {
    const host = await mobileLocalFileHost(value);
    return host ? mobileLocalFiles.read(host, (value as { path: string }).path) : readMobileFile(value);
  });
  commandRegistry.set("remote-directory:list", async (value) => {
    const host = await mobileLocalFileHost(value);
    return host ? mobileLocalFiles.list(host, (value as { path?: string }).path) : listMobileDirectory(value);
  });
}

interface VoiceServiceDependencies {
  coordinator: Pick<SnapshotCoordinator, "getSnapshot">;
  runtimeProfile: Pick<RuntimeProfile, "keychainService">;
  keychain: KeychainService;
  sshRunner: KeychainSshRunner;
  terminalBackend(session: SessionRecord): SessionBackend;
  mobileApprovals: MobileApprovals;
  showMainWindow(): BrowserWindow;
}

export function createVoiceServiceOptions({
  coordinator, runtimeProfile, keychain, sshRunner, terminalBackend, mobileApprovals, showMainWindow,
}: VoiceServiceDependencies): VoiceServiceOptions {
  const voiceServiceOptions: Parameters<typeof createVoiceModule>[0]["service"] = {
    keychain, keychainService: runtimeProfile.keychainService,
    snapshot: () => coordinator.getSnapshot(), projects: new ProjectReader(sshRunner),
    terminalProjectPath: (host, session) => terminalBackend(session).currentProjectPath(host, sessionTarget(session)),
    terminalCapture: (host, session) => terminalBackend(session).captureContext(host, sessionTarget(session)),
    codexApproval: (request, operationSignal) => mobileApprovals.request(request, async (signal) => {
      const approvalWindow = showMainWindow();
      const action = request.kind === "command" ? "执行命令" : request.kind === "files" ? "修改文件" : "授予额外权限";
      const detail = [request.reason, request.cwd ? `位置：${request.cwd}` : "", request.detail].filter(Boolean).join("\n\n").slice(0, 4000);
      const result = await dialog.showMessageBox(approvalWindow, {
        signal, type: "question", title: "Codex 操作确认", message: `Codex 请求${action}`,
        detail, buttons: ["允许一次", "拒绝"], defaultId: 1, cancelId: 1, noLink: true,
      });
      return result.response === 0;
    }, operationSignal),
  };
  const localBridgeOptions: NonNullable<Parameters<typeof createVoiceModule>[0]["localBridge"]> = {
    approveClaude: (request, operationSignal) => mobileApprovals.request({ kind: "permissions", reason: `Claude 请求使用 ${request.tool}`, detail: request.detail, cwd: request.cwd }, async (signal) => {
      const approvalWindow = showMainWindow();
      const result = await dialog.showMessageBox(approvalWindow, {
        signal, type: "question", title: "Claude 操作确认", message: `Claude 请求使用 ${request.tool}`,
        detail: [`位置：${request.cwd}`, request.detail].join("\n\n").slice(0, 4000),
        buttons: ["允许一次", "拒绝"], defaultId: 1, cancelId: 1, noLink: true,
      });
      return result.response === 0;
    }, operationSignal),
  };
  return { service: voiceServiceOptions, localBridge: localBridgeOptions };
}

export async function loadVoiceInstaller(): Promise<VoiceOptions["installer"]> {
  try {
    // Distributions without a manifest have no installer. Once opened, both reads can overlap.
    const file = await open(join(process.resourcesPath, "voice-runtime", "manifest.json"), "r");
    const [rawManifest, { stderr }] = await Promise.all([
      file.readFile("utf8").finally(() => file.close()),
      promisify(execFile)("/usr/bin/codesign", ["-d", "--verbose=4", process.execPath], { timeout: 5_000 }),
    ]);
    const manifest = voiceRuntimeManifestSchema.parse(JSON.parse(rawManifest));
    const expectedTeamId = /^TeamIdentifier=([A-Z0-9]{10})$/mu.exec(stderr)?.[1];
    return { manifest, expectedTeamId, fetch: fetchWithMainHttpClient };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("读取语音运行时发布清单失败", error);
    return undefined;
  }
}

interface DesktopVoiceDependencies {
  voiceOptions: VoiceServiceOptions;
  voiceRuntime: Promise<[NodeJS.ProcessEnv, VoiceOptions["installer"]]>;
  geminiSocket: NonNullable<VoiceOptions["gemini"]>["socketFactory"];
  readPluginModelSecret: NonNullable<VoiceOptions["gemini"]>["apiKey"];
  dailyChats: DailyChatService;
  dataDirectory: string;
  coreDatabase: CoreDatabase;
  coordinator: Pick<SnapshotCoordinator, "getSnapshot" | "reloadTasks">;
  runtimeProfile: Pick<RuntimeProfile, "localVoiceAgentName">;
  terminalBackend(session: SessionRecord): SessionBackend;
  sessionChat: MobileSessionChat;
  taskStore: TaskStore;
  boardStageStore: BoardStageStore;
  botRepository: BotRepository;
  executionStore: ExecutionStore;
  supervisor: BotSupervisor;
  sessionBackends: SessionBackends;
  guardTerminalAction?: GuardTerminalAction;
  isDeviceAuthorized(id: string): boolean;
}

export function createDesktopVoice({
  voiceOptions, voiceRuntime, geminiSocket, readPluginModelSecret, dailyChats, dataDirectory,
  coreDatabase, coordinator, runtimeProfile, terminalBackend, sessionChat, taskStore, boardStageStore,
  botRepository, executionStore, supervisor, sessionBackends, guardTerminalAction, isDeviceAuthorized,
}: DesktopVoiceDependencies): VoiceModule {
  // Resolver and Gemini share this reference. Runtime users await the same
  // preparation barrier before reading PATH, mirror overrides or credentials.
  const dailyChatEnv: NodeJS.ProcessEnv = {};
  return createVoiceModule({
    dataDirectory, database: coreDatabase, ...voiceOptions,
    prepareRuntime: voiceRuntime.then(([env, installer]) => {
      Object.assign(dailyChatEnv, env);
      return installer;
    }),
    runtime: { env: dailyChatEnv, ...(!app.isPackaged && { customPaths: {
      livekitVoice: join(app.getAppPath(), "services/livekit-voice"), qwenVoice: join(app.getAppPath(), "services/qwen-voice"),
      uv: "uv", livekitServer: "livekit-server",
    } }) },
    createRuntimeManagers(runtimeResolver) {
      const qwenSource = app.isPackaged ? join(process.resourcesPath, "qwen-voice") : join(app.getAppPath(), "services/qwen-voice");
      const uv = app.isPackaged ? join(process.resourcesPath, "qwen-runtime", "uv") : process.env.MOSHI_UV_BINARY || "uv";
      const qwenRuntime = new QwenRuntimeManager(dataDirectory, qwenSource, uv, undefined, loginEnvironment, runtimeResolver);
      const localStack = new LocalVoiceStackManager({
        dataDirectory, qwen: qwenRuntime, agentName: runtimeProfile.localVoiceAgentName ?? "moshi-local-voice", uv, runtimeResolver,
        agentSource: app.isPackaged ? join(process.resourcesPath, "local-voice", "livekit-voice") : join(app.getAppPath(), "services/livekit-voice"),
        livekitServer: app.isPackaged ? join(process.resourcesPath, "local-voice", "livekit-server") : process.env.MOSHI_LIVEKIT_BINARY || "livekit-server",
        fetch: fetchWithMainHttpClient, env: loginEnvironment,
      });
      return { qwenRuntime, localStack };
    },
    context: {
      bots: botRepository, store: executionStore, snapshot: () => coordinator.getSnapshot(), dailyChat: dailyChats,
      capture: (host, session, lines) => terminalBackend(session).captureRecent(host, sessionTarget(session), lines),
      agentChat: (host, session, page) => sessionChat.tail({ hostId: host.id, sessionId: session.id, ...page }),
    },
    auditContext: (event) => console.info("[voice context]", event),
    actions: {
      boardId: "board", tasks: taskStore, stages: boardStageStore, snapshot: () => coordinator.getSnapshot(),
      reloadTasks: () => coordinator.reloadTasks(), bots: botRepository, executions: executionStore, supervisor,
      terminal: sessionBackends, guardTerminalAction,
      canAccessTarget: (_sessionId, target) => {
        if (target.kind === "board") return target.id === "board";
        const snapshot = coordinator.getSnapshot();
        if (target.kind === "task") return snapshot.tasks.some((task) => task.id === target.id);
        if (target.kind === "session") return snapshot.hosts.some((entry) => entry.sessions.some((session) => session.id === target.id));
        if (target.kind === "bot") return Boolean(botRepository.getConversation(target.id));
        if (target.kind === "bot_question") return Boolean(executionStore.get(target.id));
        return false;
      },
    },
    isDeviceAuthorized: (id) => isDeviceAuthorized(id),
    gemini: { apiKey: readPluginModelSecret, env: dailyChatEnv, socketFactory: geminiSocket },
  });
}

export function registerMobileVoiceCommands(commandRegistry: CommandRegistry, voice: VoiceModule, mobileApprovals: MobileApprovals) {
  const { service: voiceService, localBridge } = voice;
  commandRegistry.set("voice:list", () => voiceService.list());
  commandRegistry.set("mobile:approvals", () => mobileApprovals.list());
  commandRegistry.set("mobile:approval-resolve", (input) => mobileApprovals.resolve(input));
  registerMobileVoiceSettings(commandRegistry, voiceService);
  const mobileVoiceLibrary = new MobileVoiceLibrary(localBridge, voice.mobileRuntimeStatus);
  const mobileRuntimeStatus = async () => {
    await voice.refreshRuntimeStatus();
    return mobileVoiceLibrary.runtimeStatusSummary();
  };
  commandRegistry.set("mobile:voice-runtime-status", mobileRuntimeStatus);
  commandRegistry.set("mobile:voice-library", async () => { await mobileRuntimeStatus(); return mobileVoiceLibrary.read(); });
  return { mobileVoiceLibrary, mobileRuntimeStatus };
}

export function registerMobileDiscussionCommands(
  commandRegistry: CommandRegistry, voice: VoiceModule, getSnapshot: () => AppSnapshot, localUser: string | undefined,
): void {
  const { service: voiceService, localBridge } = voice;
  const mobileProjectBrowser = new MobileProjectBrowser(undefined, () => getSnapshot().language);
  commandRegistry.set("mobile:project-directories", (input) => mobileProjectBrowser.list(input));
  commandRegistry.set("voice:codex-models", (value) => voiceService.codexModels((value as { id?: string })?.id));
  commandRegistry.set("voice:create", (value) => voiceService.create((value as { source?: import("../../shared/voice").VoiceSource })?.source));
  commandRegistry.set("mobile:discussion-create", (value) => { const input = value as { source?: unknown; operationKey: string }; return voiceService.createOnce(input.source, input.operationKey); });
  commandRegistry.set("mobile:discussion-queue", (value) => voiceService.mobileQueue(value));
  commandRegistry.set("mobile:discussion-queue-add", (value) => voice.addMobileQueue(value));
  commandRegistry.set("mobile:discussion-queue-update", async (value) => {
    const result = await voiceService.updateMobileQueue(value);
    if (!result.deleted) voice.nudgeQueue(result.id);
    return result;
  });
  commandRegistry.set("mobile:discussion-create-project", (value) => { const input = value as { projectPath?: unknown; operationKey: string }; return voiceService.createProjectOnce(input.projectPath, input.operationKey); });
  commandRegistry.set("voice:delete", (value) => voiceService.delete((value as { id: string }).id));
  commandRegistry.set("voice:refresh-context", (value) => { const input = value as { id: string; source: import("../../shared/voice").VoiceSource }; return voiceService.refreshContext(input.id, input.source); });
  commandRegistry.set("voice:chat", (value) => voiceService.chat(value as import("../../shared/voice").VoiceChatRequest));
  commandRegistry.set("voice:cancel", (value) => voiceService.cancel((value as { requestId: string }).requestId));
  const mobileDiscussions = new MobileDiscussions(voiceService, localBridge, (id) => {
    const host = getSnapshot().hosts.find((item) => item.host.id === id)?.host;
    return !!host && isLocalHost(host, localUser);
  });
  commandRegistry.set("mobile:discussion-send", async (value) => {
    try { return await mobileDiscussions.send(value); }
    finally {
      const id = (value as { id?: unknown } | undefined)?.id;
      if (typeof id === "string") voice.nudgeQueue(id);
    }
  });
  commandRegistry.set("mobile:discussion-summary", (value) => mobileDiscussions.summarize(value));
  commandRegistry.set("mobile:discussion-options", () => mobileDiscussions.options());
  commandRegistry.set("mobile:discussion-status", () => mobileDiscussions.status());
  commandRegistry.set("mobile:discussion-cancel", (value) => mobileDiscussions.cancel(value));
}

export function createMobileNotifications(
  dataDirectory: string, getSnapshot: () => AppSnapshot, mobileBots: MobileBots, isDeviceAuthorized: (id: string) => boolean,
  options: Pick<MobileNotificationsOptions, "getNotificationPrefs" | "subscribeSessionChanges"> = {},
): MobileNotifications {
  const pushConfig = apnsConfig();
  return new MobileNotifications(dataDirectory, getSnapshot, pushConfig ? new ApplePush(pushConfig) : undefined, Date.now, {
    ...options,
    getLanguage: () => getSnapshot().language,
    isAuthorized: (deviceID) => isDeviceAuthorized(deviceID),
    needsYou: () => mobileBots?.needsYouRows() ?? [],
    subscribeNeedsYou: (notify) => mobileBots?.onNeedsYouChanged(notify) ?? (() => undefined),
  });
}

interface MobileRuntimeDependencies {
  dataDirectory: string;
  initialLanguage: Language;
  commandRegistry: CommandRegistry;
  mobileTerminal: MobileServerOptions["terminal"];
  terminalInput?: MobileServerOptions["terminalInput"];
  terminalActivity: TerminalActivity;
  keychain: KeychainService;
  localCliHost(): Promise<HostRecord>;
  hostStore: HostStore;
  askpass: SshAskpassService;
  uplinkRouteResolver?: UplinkRouteResolver;
  uplinkHostIdFor?(hostId: string): string | undefined;
  sessionTitleFor?(sessionId: string): string | undefined;
  sessionConversationIdFor?(sessionId: string): string | undefined;
  mobileNotifications: MobileNotifications;
  getSnapshot(): AppSnapshot;
  localUser: string | undefined;
  mobileVoiceLibrary: MobileVoiceLibrary;
  voiceService: VoiceModule["service"];
  fileTransfers: RemoteFileTransferService;
  checkpoints?: MobileServerOptions["checkpoints"];
  resolveProject?: MobileServerOptions["resolveProject"];
  workspaceSourceVersion?: MobileServerOptions["workspaceSourceVersion"];
  subscribeEvents: MobileServerOptions["subscribeEvents"];
  /** Test profiles: never listen on this Mac's real Tailscale or LAN address, where the user's own app does. */
  relayOnly?: boolean;
}

export function createMobileRuntime({
  dataDirectory, initialLanguage, commandRegistry, mobileTerminal, terminalInput, terminalActivity, keychain, localCliHost,
  hostStore, askpass, mobileNotifications, getSnapshot, localUser, mobileVoiceLibrary, voiceService, fileTransfers,
  checkpoints, resolveProject, subscribeEvents, uplinkRouteResolver, uplinkHostIdFor, workspaceSourceVersion, sessionTitleFor,
  sessionConversationIdFor, relayOnly,
}: MobileRuntimeDependencies): MobileRuntime {
  return new MobileRuntime({ ...(relayOnly ? { tailscaleAddress: () => undefined } : {}), dataDirectory, language: initialLanguage, commands: commandRegistry, terminal: mobileTerminal,
    terminalInput, terminalActivity, checkpoints, resolveProject, subscribeEvents, workspaceSourceVersion,
    secrets: {
      get: (ref) => keychain.getSecret(keychain.referenceForMobile(ref)),
      set: (ref, value) => keychain.setSecret(keychain.referenceForMobile(ref), value),
      delete: (ref) => keychain.deleteSecret(keychain.referenceForMobile(ref)),
    },
    previews: new MobilePreview(async (hostID) => {
      if (hostID === coreHostId) return { host: { ...(await localCliHost()), address: "127.0.0.1" } };
      const host = await hostStore.get(hostID);
      if (!host) throw new Error("预览主机不存在");
      return { host, environment: await askpass.environmentForHost(host) };
    }, undefined, undefined, uplinkRouteResolver),
    notifications: mobileNotifications,
    simulators: new MobileSimulator(
      join(app.isPackaged ? process.resourcesPath : app.getAppPath() + "/build", "simulator-preview/mobile-simulator-helper.cjs"),
      join(app.isPackaged ? process.resourcesPath : app.getAppPath() + "/build", "simulator-preview/dist/native/serve-sim-native.node"),
      () => getSnapshot().hosts.find((h) => isLocalHost(h.host, localUser))?.host.id,
      undefined, undefined,
      join(app.isPackaged ? process.resourcesPath : app.getAppPath() + "/build", "mac-window-capture/elo-window-capture"),
      createElectronSelfInspector(() => BrowserWindow.getAllWindows()),
    ),
    voiceLibrary: mobileVoiceLibrary,
    terminalDiscussion: (source, screen) => voiceService.createFromPhoneTerminal(source, screen),
    terminalDiscussionOnce: (source, connectionID, key, screen) => voiceService.createFromPhoneTerminalOnce(source, connectionID, key, screen),
    snapshot: () => mobileSnapshot(getSnapshot(), {
      isLocal: (host) => isLocalHost(host, localUser), uplinkHostIdFor, sessionTitleFor, sessionConversationIdFor,
    }), files: {
    supportsFolders: true,
    upload: async (hostId, directory, localPath, signal) => {
      const host = await hostStore.get(hostId); if (!host) throw new Error("主机不存在");
      return fileTransfers.upload(host, localPath, directory, signal);
    },
    download: async (hostId, remotePath, localPath, kind, signal) => {
      const host = await hostStore.get(hostId); if (!host) throw new Error("主机不存在");
      return fileTransfers.download(host, remotePath, localPath, { maximumBytes: 64 * 1024 * 1024, fileOnly: kind !== "directory", maximumEntries: 1_000, maximumDepth: 32 }, signal);
    },
  } });
}
