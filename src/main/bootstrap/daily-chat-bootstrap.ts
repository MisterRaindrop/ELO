import type { BrowserWindow } from "electron";
import { randomBytes } from "node:crypto";
import { lstat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { HostRecord, Language } from "../../shared/contracts";
import { dailyChatEventChannels, type DailyChatCliProvider } from "../../shared/daily-chat";
import { providerAccountSpec, SYSTEM_ACCOUNT_ID } from "../../shared/provider-accounts";
import { AntigravityDailyChatAdapter } from "../daily-chat/adapters/antigravity-adapter";
import { ApiDailyChatAdapter } from "../daily-chat/adapters/api-adapter";
import { ClaudeDailyChatAdapter } from "../daily-chat/adapters/claude-adapter";
import { CodexDailyChatAdapter, type NativeDailyChatAdapterDependencies } from "../daily-chat/adapters/codex-adapter";
import { HeadlessCliDailyChatAdapter } from "../daily-chat/adapters/headless-cli-adapter";
import { createCliDailyChatTitleGenerator, resolveCliTitleAuthFingerprint } from "../daily-chat/daily-chat-cli-title";
import { findDailyChatCli, type DailyChatModelCatalogService } from "../daily-chat/daily-chat-models";
import { DailyChatService } from "../daily-chat/daily-chat-service";
import type { DailyChatStore } from "../daily-chat/daily-chat-store";
import { createApiDailyChatTitleGenerator, resolveApiTitleAuthFingerprint, type ApiDailyChatTitleOptions } from "../daily-chat/daily-chat-title";
import type { HostStore } from "../hosts";
import type { registerIpcHandlers } from "../ipc";
import { loginEnvironment } from "../login-environment";
import type { ProviderAccountService } from "../provider-accounts";
import type { LocalCommandRunner } from "../remote/local-runner";
import { prepareSessionWorktree } from "../sessions/session-worktree";
import { readHistoryPage, type HistoryPage } from "../structured-chat/history";
import type { StructuredChatService } from "../structured-chat/structured-chat-service";
import { isTrustedRendererUrl } from "../trusted-renderer";
import { isLocalHost } from "../../shared/session-keeper";
import type { WorktreeOverviewService } from "../worktrees/worktree-overview";
import type { WorktreeSettingsStore } from "../worktrees/worktree-settings-store";

interface DailyChatOptions {
  dailyChatStore: DailyChatStore;
  dailyChatHost: HostRecord;
  dailyChatEnv: NodeJS.ProcessEnv | Promise<NodeJS.ProcessEnv>;
  dailyModelCatalog: DailyChatModelCatalogService;
  providerAccounts: ProviderAccountService;
  hostStore: HostStore;
  localUser: string | undefined;
  localCommands: LocalCommandRunner;
  chatCommands: Parameters<typeof prepareSessionWorktree>[0];
  worktreeSettings: WorktreeSettingsStore;
  worktreeOverview: WorktreeOverviewService;
  workspaceChats: StructuredChatService;
  getLanguage(): Language;
  getMainWindow(): BrowserWindow | null;
  rendererEntryUrl(): string;
  pluginModelSettings: ApiDailyChatTitleOptions["settings"];
  readPluginModelSecret: ApiDailyChatTitleOptions["apiKey"];
  onChange(chatId?: string): void;
  startSession: ReturnType<typeof registerIpcHandlers>["startSession"];
}

export function createDailyChat({
  dailyChatStore, dailyChatHost, dailyChatEnv, dailyModelCatalog, providerAccounts, hostStore, localUser,
  localCommands, chatCommands, worktreeSettings, worktreeOverview, workspaceChats, getLanguage,
  getMainWindow, rendererEntryUrl, pluginModelSettings, readPluginModelSecret, startSession, onChange,
}: DailyChatOptions): DailyChatService {
  const resolveDailyChatAccount = async (provider: Exclude<DailyChatCliProvider, "antigravity">, accountId: string) => {
    const env = { ...(await loginEnvironment()) };
    const profileKey = providerAccountSpec(provider).profileEnvVar;
    if (!profileKey) return undefined;
    const account = await providerAccounts.resolveLaunchEnv(provider, accountId);
    const profile = account?.env[profileKey];
    if (accountId !== SYSTEM_ACCOUNT_ID && (!profile || !isAbsolute(profile) || !(await lstat(profile)).isDirectory())) return undefined;
    const unset = account?.unset ?? [];
    Object.assign(env, account?.env);
    for (const name of unset) delete env[name];
    return { env, unset, profileKey };
  };
  const resolveDailyChatLaunch = async (provider: DailyChatCliProvider, accountId: string) => {
    const account = provider === "antigravity"
      ? accountId === SYSTEM_ACCOUNT_ID ? { env: await loginEnvironment(), unset: [] } : undefined
      : await resolveDailyChatAccount(provider, accountId);
    if (!account) return undefined;
    const executable = await findDailyChatCli(provider, account.env);
    return executable ? { executable, env: account.env, unset: account.unset } : undefined;
  };
  const nativeDailyChat: NativeDailyChatAdapterDependencies = {
    host: dailyChatHost,
    resolveCliLaunch: resolveDailyChatLaunch,
  };
  const sendDailyChatPatch = (channel: string, patch: unknown): void => {
    const window = getMainWindow();
    if (!window || window.isDestroyed()) return;
    const { webContents } = window;
    if (!webContents.isDestroyed() && isTrustedRendererUrl(webContents.getURL(), rendererEntryUrl())) webContents.send(channel, patch);
  };
  const apiDailyChatTitleOptions = {
    settings: pluginModelSettings,
    apiKey: readPluginModelSecret,
    env: dailyChatEnv,
  };
  const apiDailyChatTitle = createApiDailyChatTitleGenerator(apiDailyChatTitleOptions);
  const cliDailyChatTitleOptions = {
    resolveCliLaunch: resolveDailyChatLaunch,
  };
  const cliDailyChatTitle = createCliDailyChatTitleGenerator(cliDailyChatTitleOptions);
  return new DailyChatService({
    getLanguage,
    store: dailyChatStore,
    models: (req) => dailyModelCatalog.response(req?.refresh),
    generateTitle: (input, target, signal) => target.kind === "api"
      ? apiDailyChatTitle(input, target, signal)
      : cliDailyChatTitle(input, target, signal),
    resolveAuthFingerprint: (target) => target.kind === "api"
      ? resolveApiTitleAuthFingerprint(apiDailyChatTitleOptions, target)
      : resolveCliTitleAuthFingerprint(cliDailyChatTitleOptions, target),
    isAutoNameEnabled: () => workspaceChats.isAutoNameEnabled(),
    createAdapter: (driver, record) => {
      switch (driver) {
        case "api":
          if (record.binding.kind !== "api") throw new Error("模型绑定无效。");
          return new ApiDailyChatAdapter({
            binding: record.binding, settings: pluginModelSettings, apiKey: readPluginModelSecret, env: dailyChatEnv,
          });
        case "codex": return new CodexDailyChatAdapter(record, nativeDailyChat);
        case "claude": return new ClaudeDailyChatAdapter(record, nativeDailyChat);
        case "antigravity": return new AntigravityDailyChatAdapter(record, nativeDailyChat);
        case "gemini":
        case "opencode":
          if (record.binding.kind !== "cli" || record.binding.provider !== driver) throw new Error("模型绑定无效。");
          return new HeadlessCliDailyChatAdapter({
            binding: { ...record.binding, provider: driver }, resolveCliLaunch: resolveDailyChatLaunch,
          });
      }
    },
    readNativeHistory: async (record, { beforeCursor, limit }) => {
      const provider = record.driver;
      if ((provider !== "codex" && provider !== "claude") || record.binding.kind !== "cli" || !record.nativeSessionId || !record.scratchCwd) return undefined;
      const { accountId } = record.binding;
      const account = await resolveDailyChatAccount(provider, accountId);
      if (!account) return undefined;
      const cursor = dailyChatHistoryCursor(beforeCursor);
      const { env, profileKey } = account;
      const profile = env[profileKey];
      if (profile !== undefined && (!profile.trim() || /[\0\r\n]/u.test(profile))) return undefined;
      const history = await readHistoryPage(localCommands, dailyChatHost, {
        agent: provider, agentSessionId: record.nativeSessionId, cwd: record.scratchCwd,
      }, cursor.before, profile ? { [profileKey]: profile } : undefined);
      // Native history is read by byte range. Keep an event boundary when that range spans multiple UI pages.
      const end = cursor.beforeEventId ? history.events.findIndex((event) => event.id === cursor.beforeEventId) : history.events.length;
      if (end < 0) return undefined;
      const start = Math.max(0, end - limit);
      const next = start > 0
        ? { before: cursor.before, beforeEventId: history.events[start].id }
        : history.earlier && { before: history.earlier };
      return { events: history.events.slice(start, end), model: history.model, earlierCursor: next && JSON.stringify(next) };
    },
    publishSummaryPatch: (patch) => {
      sendDailyChatPatch(dailyChatEventChannels.summaryPatch, patch);
      onChange(patch.upsert?.id ?? patch.removeId);
    },
    publishSnapshotPatch: (patch) => {
      sendDailyChatPatch(dailyChatEventChannels.snapshotPatch, patch);
      onChange(patch.chatId);
    },
    promoteDeps: {
      isLocalHost: async (hostId) => {
        const host = await hostStore.get(hostId);
        return !!host && isLocalHost(host, localUser);
      },
      prepareTargetDirectory: async (req) => {
        const host = await hostStore.get(req.hostId);
        if (!host) throw new Error("主机不存在。");
        if (!req.createWorktree) return req.directory;
        // The handoff prepares the final checkout before it copies files and launches the target.
        const prepared = await prepareSessionWorktree(chatCommands, host, req.directory, {
          id: randomBytes(4).toString("hex"), settings: (target, repo) => worktreeSettings.get(target, repo), terminal: false,
        });
        worktreeOverview.forget(host.id);
        return prepared.worktree.cwd;
      },
      startWorkspaceChat: async (req) => {
        const { chat, sendError } = await workspaceChats.create({
          hostId: req.hostId, directory: req.directory, agent: req.targetAgent,
          checkout: "current", permission: req.targetPermission ?? "default", prompt: req.handoffText,
        });
        const target = {
          kind: "workspace-chat" as const, targetId: chat.id, hostId: chat.hostId,
          cwd: chat.cwd, label: chat.title, createdAt: chat.createdAt,
        };
        return sendError !== undefined ? { handoffSent: false, target, sendError } : { handoffSent: true, target };
      },
      startTerminalSession: async (req) => {
        const result = await startSession({
          hostId: req.hostId, directory: req.directory, agent: req.targetAgent,
          checkout: "current", permission: req.targetPermission ?? "default", prompt: req.handoffText,
        });
        const session = result.hosts.find((entry) => entry.host.id === req.hostId)?.sessions.find((item) => item.id === result.startedSessionId);
        const target = {
          kind: "terminal-session" as const, targetId: result.startedSessionId, hostId: req.hostId,
          cwd: session?.cwd ?? req.directory, label: session?.displayName, createdAt: new Date().toISOString(),
        };
        return result.launch === "sent" && !result.launchError ? { handoffSent: true, target }
          : { handoffSent: false, target, sendError: result.launchError || "交接内容未送达，请在项目终端中重试。" };
      },
    },
  });
}

interface DailyChatHistoryCursor {
  before?: HistoryPage["earlier"];
  beforeEventId?: string;
}

export function dailyChatHistoryCursor(raw?: string): DailyChatHistoryCursor {
  if (raw === undefined) return {};
  const cursor = JSON.parse(raw) as DailyChatHistoryCursor | null;
  if (!cursor || (!cursor.before && !cursor.beforeEventId) ||
      (cursor.beforeEventId !== undefined && (typeof cursor.beforeEventId !== "string" || !cursor.beforeEventId)) ||
      (cursor.before !== undefined && (!cursor.before || typeof cursor.before.identity !== "string" || !cursor.before.identity ||
        !Number.isSafeInteger(cursor.before.start) || cursor.before.start < 1))) throw new Error("历史游标无效。");
  return cursor;
}
