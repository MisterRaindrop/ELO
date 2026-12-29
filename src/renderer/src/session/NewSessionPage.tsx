import { findModelOption, fixedEffortForModel } from "../../../shared/agent-launch-selection";
import { allowsAppShortcut } from "../focus-scope";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type ReactNode } from "react";
import { listedInHub } from "./folders";
import { botChannels, type BrainModelOption } from "../../../shared/bot-contracts";
import { agentPermissions, isBuiltinAgent, isTerminalAgentId, terminalAgent, terminalAgents, type TerminalAgentId } from "../../../shared/agent-catalog";
import { agentCatalogChannels, isAgentModelId, resolveAgentPermission, type AgentDetection, type AgentLaunchDefaults } from "../../../shared/agent-launch-defaults";
import {
  ipcChannels,
  type ClipboardImageData,
  type HostRecord,
  type HostSnapshot,
  type Language,
  NEW_SESSION_EFFORTS,
  type NewSessionEffort,
  type NewSessionPermission,
  type RemoteDirectoryListing,
  type RemoteGitStatus,
  type SessionRecord,
  type SidebarProjectDirectory,
  type StartSessionInput,
  type TmuxSessionInfo,
} from "../../../shared/contracts";
import { hostSessionKeeper, isLocalHost, listedSessionLabel, listedSessionTarget } from "../../../shared/session-keeper";
import { MAX_ATTACHED_IMAGES } from "../../../shared/image-limits";
import type { ChatImage } from "../../../shared/structured-chat";
import { customAgentChannels, type CustomAgentDto } from "../../../shared/custom-agents";
import {
  customAgentProtocolLabel,
  customSessionAgentId,
  isCustomSessionAgent,
  NewSessionAgentMenu,
  type SelectableSessionAgent,
} from "./NewSessionAgentMenu";
import { resolveWorktreeLaunchMode, worktreeChannels, type WorktreeRepoSettings } from "../../../shared/worktrees";
import { COMMIT_PATTERN, plannedBranch, startLabel, StartFromMenu, WorktreeNameMenu } from "./NewWorktreeOptions";
import { AgentMark, MenuItem, PermissionIcon } from "./new-session-menu";
import { CreateProjectModal } from "./CreateProjectModal";
import { ImageLightbox } from "../components/ImageLightbox";
import { ComposerIdleScene } from "../composer-idle-scene";
import {
  AgentGlyph, ArrowUpIcon, ChevronIcon, CloseIcon, CloudIcon, FolderIcon, FolderOffIcon, FolderPlusIcon, GearIcon, LaptopIcon, PlusIcon,
  ServerIcon, TerminalIcon, TerminalPromptIcon, WorktreeBoardIcon,
} from "../shell/icons";
import {
  createNewSessionDraftStore,
  hasNewSessionDraft,
  readRecentDirectories,
  rememberRecentDirectory,
  subscribeRecentDirectories,
  useNewSessionDraftField,
  type NewSessionDraftStore,
  type PastedImage,
} from "./new-session-draft";
import "./new-session.css";

/** Where the page opens: a host, and a directory on it (a project). */
export interface NewSessionContext {
  hostId?: string;
  directory?: string;
  /** Opened from an existing worktree row: default to starting directly inside that worktree. */
  fromWorktree?: boolean;
  /** Opened from a "New worktree" entry point: default to creating a new worktree regardless of settings. */
  forceWorktree?: boolean;
  /** Target Workspace Board column display label when created from a lane `+` button. */
  initialWorktreeStatusLabel?: string;
}

export interface NewSessionPageProps {
  hosts: HostSnapshot[];
  /** The Hub's sessions: projects come from their directories, and the attach list leaves them out. */
  sessions: SessionRecord[];
  context?: NewSessionContext;
  draftStore?: NewSessionDraftStore;
  /** Global setting: whether new sessions in Git repositories default to creating a new worktree. */
  worktreeDrivenMode?: boolean;
  /** The session the user was looking at; its host and directory are the default without a context. */
  currentSession?: SessionRecord;
  /** Directories added in the sidebar's 项目 list; offered as projects even with no session in them. */
  addedDirectories?: readonly SidebarProjectDirectory[];
  /** The OS user Moshi runs as: tells this Mac's host record apart. */
  localUser?: string;
  userName?: string;
  /** Auto-registers a local daemon host if `hosts` has no local host yet so "此计算机" works out of the box. */
  onEnsureLocalHost?(): Promise<HostRecord | undefined>;
  /** Adds a newly picked local folder to the sidebar projects list. */
  onPinLocalDirectory?(hostId: string, directory: string): void;
  language: Language;
  /** False while another top-level page (Tasks, Search, Bot, Plugin) hides the workspace. */
  visible?: boolean;
  /** The Work home page has no underlying session to return to. */
  hideClose?: boolean;
  onClose(): void;
  onStart(input: StartSessionInput, images?: readonly ChatImage[]): Promise<void>;
  onAttach(host: HostRecord, session: TmuxSessionInfo): Promise<void>;
  /** A plain shell over ssh that no keeper keeps (tmux hosts only). */
  onOpenShell(host: HostRecord): Promise<void>;
  onAddHost?(): void;
  onEditHost?(host: HostRecord): void;
  // Reads; each defaults to its IPC request. A failed read shows on the page only.
  onListSessions?(hostId: string): Promise<TmuxSessionInfo[]>;
  onListDirectory?(hostId: string, path?: string): Promise<RemoteDirectoryListing>;
  /** Opens the native OS folder dialog when browsing a directory on this Mac. */
  onPickLocalDirectory?(defaultPath?: string): Promise<string | null>;
  /** Reads an image from the native pasteboard when Chromium does not expose it in `clipboardData.files`. */
  onReadClipboardImage?(): Promise<ClipboardImageData | null>;
  onInspectGit?(hostId: string, directory: string): Promise<RemoteGitStatus>;
  /** The same local model catalog used by Chat. */
  onModelOptions?(): Promise<BrainModelOption[]>;
  /** The Agent CLIs installed on a host (cached in the main process; `refresh` checks again). */
  onDetectAgents?(hostId: string, refresh?: boolean): Promise<AgentDetection>;
  /** 设置 › Agent 启动: each Agent's default model, thinking depth and permission. */
  onLaunchDefaults?(): Promise<AgentLaunchDefaults>;
  /** Runtime-registered custom agents from CustomAgentRegistry. */
  onCustomAgents?(): Promise<CustomAgentDto[]>;
  /** Opens an Agent's install instructions in the browser. */
  onOpenExternal?(url: string): void;
  /** The worktree settings of the repository a directory is in (shared directories, setup script). */
  onWorktreeSettings?(hostId: string, directory: string): Promise<WorktreeRepoSettings | undefined>;
}

const reads = {
  listSessions: (hostId: string) => window.moshi.invoke<TmuxSessionInfo[]>(ipcChannels.tmuxList, { hostId }),
  listDirectory: (hostId: string, path?: string) =>
    window.moshi.invoke<RemoteDirectoryListing>(ipcChannels.remoteDirectoryList, { hostId, ...(path ? { path } : {}) }),
  pickLocalDirectory: (defaultPath?: string) =>
    window.moshi.invoke<string | null>(ipcChannels.localDirectoryPick, defaultPath ? { defaultPath } : undefined),
  readClipboardImage: () =>
    window.moshi.invoke<ClipboardImageData | null>(ipcChannels.clipboardReadImage),
  inspectGit: (hostId: string, directory: string) =>
    window.moshi.invoke<RemoteGitStatus>(ipcChannels.remoteGitInspect, { hostId, directory }),
  modelOptions: () => window.moshi.invoke<BrainModelOption[]>(botChannels.modelOptions),
  detectAgents: (hostId: string, refresh?: boolean) => window.moshi.invoke<AgentDetection>(agentCatalogChannels.detect, { hostId, ...(refresh ? { refresh: true } : {}) }),
  launchDefaults: () => window.moshi.invoke<AgentLaunchDefaults>(agentCatalogChannels.defaultsGet),
  customAgents: (): Promise<CustomAgentDto[]> => {
    const bridge = typeof window !== "undefined"
      ? (window as Window & {
          moshi?: {
            invoke?: <T = unknown>(channel: string, payload?: unknown) => Promise<T>;
            customAgents?: { list?: () => Promise<CustomAgentDto[]> };
          };
        }).moshi
      : undefined;
    if (typeof bridge?.customAgents?.list === "function") {
      return Promise.resolve(bridge.customAgents.list()).catch(() => []);
    }
    if (typeof bridge?.invoke === "function") {
      return Promise.resolve(bridge.invoke<CustomAgentDto[]>(customAgentChannels.list)).catch(() => []);
    }
    return Promise.resolve([]);
  },
  openExternal: (url: string) => {
    void window.moshi.invoke(ipcChannels.externalOpen, { url }).catch(() => undefined);
  },
  worktreeSettings: (hostId: string, directory: string) =>
    window.moshi.invoke<WorktreeRepoSettings | undefined>(worktreeChannels.settingsGet, { hostId, directory }),
};


type Panel = "host" | "project" | "checkout" | "attach" | "agent" | "permission";
type Menu = Panel | "branch" | "worktree";
const cloudTargets = ["Codex", "AGY"] as const;
type CloudTarget = typeof cloudTargets[number];
type Effort = "auto" | NewSessionEffort;

const SESSION_NAME = /^[\p{L}\p{N}\p{M}_-]{1,64}$/u;
const LEGACY_KEY = "moshi-hub.new-session.v1";
const PREFERENCES_KEY = "moshi-hub.new-session.v2";
const EFFORTS: readonly Effort[] = ["auto", ...NEW_SESSION_EFFORTS];
const PERMISSIONS: readonly NewSessionPermission[] = ["default", "read-only", "auto", "full"];
const IMAGE_TYPES = /^image\/(?:png|jpeg|gif|webp)$/u;
const MAX_IMAGES = MAX_ATTACHED_IMAGES;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

const copy = {
  "zh-CN": {
    title: "新建会话",
    close: "关闭（Esc）",
    heading: "很高兴见到你，接下来想做什么？",
    projects: "项目",
    selectProject: "选择项目",
    newProject: "新建项目",
    noProject: "无项目",
    placeholder: "随时提问或描述编码任务，回车直接启动…",
    placeholderAgent: (agent: string) => `说说要做什么，会作为第一条消息发给 ${agent}`,
    placeholderShell: "打开后先运行的命令（可选）",
    start: "开始任务",
    openTerminal: "直接启动终端",
    starting: "正在创建…",
    launch: "启动",
    customAgents: "自定义 Agent",
    claudeSub: "Claude Code",
    codexSub: "Codex CLI",
    shell: "终端",
    shellSub: "普通 shell，不启动 Agent",
    model: "模型",
    defaultModel: "默认模型",
    defaultModelSub: "不指定，用主机上 CLI 自己的默认",
    effort: "思考深度",
    efforts: { auto: "自动", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最高" } as Record<Effort, string>,
    connectTo: "连接到",
    computer: "此计算机",
    runOnLocal: "在本机上运行",
    runInCloud: "在云端环境中运行",
    sshHosts: "SSH 主机",
    noServers: "暂无已连接的服务器",
    cloud: "云端",
    comingSoon: "即将支持",
    cloudNotice: "云端运行环境尚未配置，请先选择此计算机或服务器。",
    addHost: "添加新主机…",
    localUnavailable: "无法连接此计算机，请添加本地主机或选择服务器。",
    sessionOptions: "会话选项",
    permission: "权限",
    strategy: "Worktree 策略",
    status: { online: "已连接", syncing: "连接中", connecting: "连接中", offline: "离线", disconnected: "已断开" } as Record<string, string>,
    checkoutCurrent: "当前目录",
    checkoutWorktree: "新 worktree",
    worktreeSub: (branch: string) => `从 ${branch} 开新分支 moshi/…，原目录和未提交的改动不受影响`,
    branchTitle: "当前分支",
    baseBranch: "新分支从这里开始",
    setup: "先运行设置脚本",
    skipSetup: "跳过设置脚本",
    sharedDirectories: "共享目录",
    editHost: "编辑主机…",
    permissions: { default: "默认", "read-only": "只读", auto: "自动", full: "完全访问" } as Record<NewSessionPermission, string>,
    permissionSub: {
      claude: {
        default: "按 Claude Code 自己的设置",
        "read-only": "plan 模式：只读分析、先出方案，你批准后才改",
        auto: "Claude Code 的 auto 模式：危险操作才问你",
        full: "跳过所有权限确认（--dangerously-skip-permissions）",
      },
      codex: {
        default: "按 Codex 自己的设置",
        "read-only": "只读沙箱：改文件、跑命令要你批准",
        auto: "工作区内可读写、可运行命令，越界时问你",
        full: "不用沙箱，也不再询问",
      },
    } as Record<"claude" | "codex", Record<NewSessionPermission, string>>,
    name: "名称",
    nameAuto: "自动命名",
    nameHint: "只能用文字、数字、_ 和 -；留空就自动起名",
    attachTitle: (host: string) => `接入 ${host} 上已有的会话`,
    attachCount: (daemon: boolean, count: number | undefined) =>
      `${daemon ? "后台进程和 tmux 会话" : "tmux 会话"}，${count === undefined ? "正在读取…" : `还没接入 Hub 的有 ${count} 个`}`,
    attach: "接入",
    connecting: "连接中…",
    inUse: "使用中",
    background: "后台进程",
    windows: (count: number) => `tmux · ${count} 个窗口`,
    noneToAttach: "没有还没接入的会话",
    badName: "会话名只能包含文字、数字、_ 和 -，最多 64 个字",
    recheck: "重新检测",
    checkingAgents: (host: string) => `正在检查 ${host} 上装了哪些 Agent…`,
    agentSub: (command: string) => `在终端里运行 ${command}`,
    notInstalledSub: (command: string) => `没有装在这台主机上（${command}）`,
    moreAgents: (count: number) => `更多 Agent（${count} 个未安装）`,
    allAgents: (count: number) => `其他 Agent（${count} 个）`,
    hideMore: "收起",
    installTitle: (agent: string) => `安装 ${agent}`,
    notInstalled: (agent: string, host: string) => `${agent} 没有装在 ${host} 上。`,
    installHint: "复制命令，在终端自行安装。装好后回来点“重新检测”。",
    installNone: "它没有一行命令的安装方式，请看安装说明。",
    copyCommand: "复制命令", copied: "已复制", copyFailed: "复制失败，请手动复制命令。",
    installGuide: "安装说明",
    back: "返回",
    otherModel: "其他模型",
    otherModelPlaceholder: "输入模型 ID，回车使用",
    loadingModels: "正在获取模型列表…",
    removeImage: "移去图片",
    previewImage: "放大查看图片",
    image: "图片",
    imageCount: (count: number) => `${count} / ${MAX_IMAGES} 张图片`,
    tooManyImages: `一次最多 ${MAX_IMAGES} 张图片`,
    imageTooLarge: "图片超过 20 MB",
    noClipboardImage: "剪贴板中没有可用的图片",
    permissionSubAgent: (agent: string, level: NewSessionPermission, flags: string) => ({
      default: `按 ${agent} 自己的设置`,
      "read-only": `只读（${flags}）`,
      auto: `${agent} 的自动审批：安全的操作直接做，其余问你（${flags}）`,
      full: `跳过所有确认（${flags}）`,
    })[level],
  },
  en: {
    title: "New session",
    close: "Close (Esc)",
    heading: "Good to see you — what shall we build?",
    projects: "Projects",
    selectProject: "Select project",
    newProject: "New project",
    noProject: "No project",
    placeholder: "Ask or describe a coding task, press Enter to start…",
    placeholderAgent: (agent: string) => `Describe the task; it goes to ${agent} as the first message`,
    placeholderShell: "A command to run first (optional)",
    start: "Start task",
    openTerminal: "Start terminal",
    starting: "Creating…",
    launch: "Start",
    customAgents: "Custom Agents",
    claudeSub: "Claude Code",
    codexSub: "Codex CLI",
    shell: "Terminal",
    shellSub: "A plain shell, no Agent",
    model: "Model",
    defaultModel: "Default model",
    defaultModelSub: "None given: the host's CLI uses its own default",
    effort: "Thinking",
    efforts: { auto: "Auto", low: "Low", medium: "Medium", high: "High", xhigh: "XHigh", max: "Max" } as Record<Effort, string>,
    connectTo: "Connect to",
    computer: "This computer",
    runOnLocal: "Run on this machine",
    runInCloud: "Run in a cloud environment",
    sshHosts: "SSH Hosts",
    noServers: "No servers added yet",
    cloud: "Cloud",
    comingSoon: "Coming soon",
    cloudNotice: "Cloud execution is not configured yet. Choose This computer or a server to start.",
    addHost: "Add host…",
    localUnavailable: "Could not connect to this computer. Add a local host or select a server.",
    sessionOptions: "Session options",
    permission: "Permissions",
    strategy: "Worktree strategy",
    status: { online: "Connected", syncing: "Connecting", connecting: "Connecting", offline: "Offline", disconnected: "Disconnected" } as Record<string, string>,
    checkoutCurrent: "Current checkout",
    checkoutWorktree: "New worktree",
    worktreeSub: (branch: string) => `A new branch moshi/… from ${branch}; the checkout and its uncommitted changes stay as they are`,
    branchTitle: "Current branch",
    baseBranch: "Start the new branch from",
    setup: "Run setup first",
    skipSetup: "Skip setup",
    sharedDirectories: "Shared directories",
    editHost: "Edit host…",
    permissions: { default: "Default", "read-only": "Read only", auto: "Auto", full: "Full access" } as Record<NewSessionPermission, string>,
    permissionSub: {
      claude: {
        default: "As Claude Code's own settings say",
        "read-only": "Plan mode: reads and plans, changes only after you approve",
        auto: "Claude Code's auto mode: asks only for risky actions",
        full: "Skips every permission check (--dangerously-skip-permissions)",
      },
      codex: {
        default: "As Codex's own settings say",
        "read-only": "Read-only sandbox: edits and commands need your approval",
        auto: "Reads, writes and runs in the workspace; asks beyond it",
        full: "No sandbox, no questions",
      },
    } as Record<"claude" | "codex", Record<NewSessionPermission, string>>,
    name: "Name",
    nameAuto: "Auto name",
    nameHint: "Letters, digits, _ and - only; leave empty for an automatic name",
    attachTitle: (host: string) => `Attach a session already on ${host}`,
    attachCount: (daemon: boolean, count: number | undefined) =>
      `${daemon ? "Background and tmux sessions" : "tmux sessions"}, ${count === undefined ? "loading…" : `${count} not in the Hub yet`}`,
    attach: "Attach",
    connecting: "Connecting…",
    inUse: "In use",
    background: "Background process",
    windows: (count: number) => `tmux · ${count} ${count === 1 ? "window" : "windows"}`,
    noneToAttach: "Every session here is in the Hub already",
    badName: "A session name may contain only letters, digits, _ and -, up to 64 characters",
    recheck: "Check again",
    checkingAgents: (host: string) => `Checking which Agents ${host} has…`,
    agentSub: (command: string) => `Runs ${command} in a terminal`,
    notInstalledSub: (command: string) => `Not installed on this host (${command})`,
    moreAgents: (count: number) => `More Agents (${count} not installed)`,
    allAgents: (count: number) => `Other Agents (${count})`,
    hideMore: "Show less",
    installTitle: (agent: string) => `Install ${agent}`,
    notInstalled: (agent: string, host: string) => `${agent} isn't installed on ${host}.`,
    installHint: "Copy the command and run it in your terminal. Choose Check again after installing.",
    installNone: "It has no one-line install; see its install guide.",
    copyCommand: "Copy command", copied: "Copied", copyFailed: "Copy failed. Select and copy the command.",
    installGuide: "Install guide",
    back: "Back",
    otherModel: "Other model",
    otherModelPlaceholder: "Type a model id, then Return",
    loadingModels: "Loading models…",
    removeImage: "Remove image",
    previewImage: "Preview image",
    image: "Image",
    imageCount: (count: number) => `${count} / ${MAX_IMAGES} images`,
    tooManyImages: `At most ${MAX_IMAGES} images at a time`,
    imageTooLarge: "The image is over 20 MB",
    noClipboardImage: "No image found on the clipboard",
    permissionSubAgent: (agent: string, level: NewSessionPermission, flags: string) => ({
      default: `As ${agent}'s own settings say`,
      "read-only": `Read only (${flags})`,
      auto: `${agent}'s automatic review: safe actions run, it asks for the rest (${flags})`,
      full: `Skips every confirmation (${flags})`,
    })[level],
  },
};

export type NewSessionCopy = typeof copy["zh-CN"];

interface Preferences {
  version: 2;
  agent: SelectableSessionAgent;
  /** The last model picked per Agent; "" the CLI's own default. */
  models: Partial<Record<TerminalAgentId, string>>;
  efforts: Partial<Record<TerminalAgentId, Effort>>;
  permission: NewSessionPermission;
}

function readPreferences(): Preferences {
  const fallback: Preferences = { version: 2, agent: "claude", models: {}, efforts: {}, permission: "default" };
  try {
    const current = window.localStorage.getItem(PREFERENCES_KEY);
    const stored = JSON.parse(current ?? window.localStorage.getItem(LEGACY_KEY) ?? "null") as
      (Partial<Preferences> & { effort?: Effort }) | null;
    if (!stored || typeof stored !== "object") return fallback;
    const models: Preferences["models"] = Object.fromEntries(Object.entries(stored.models ?? {})
      .filter(([id, value]) => isTerminalAgentId(id) && typeof value === "string"));
    const efforts: Preferences["efforts"] = Object.fromEntries(Object.entries(stored.efforts ?? {})
      .filter(([id, value]) => isTerminalAgentId(id) && EFFORTS.includes(value)));
    if (current === null) {
      if (isTerminalAgentId(stored.agent) && stored.effort && EFFORTS.includes(stored.effort)) {
        efforts[stored.agent] = stored.effort;
      }
      const fixed = fixedEffortForModel("antigravity", models.antigravity);
      if (fixed && fixed !== "none") {
        models.antigravity = models.antigravity?.slice(0, -fixed.length - 1);
        efforts.antigravity = fixed;
      }
    }
    return {
      version: 2, models, efforts,
      agent: stored.agent === "shell" || isTerminalAgentId(stored.agent) || isCustomSessionAgent(stored.agent) ? stored.agent : "claude",
      permission: PERMISSIONS.includes(stored.permission as NewSessionPermission) ? stored.permission as NewSessionPermission : "default",
    };
  } catch {
    return fallback;
  }
}

function writePreferences(preferences: Preferences): void {
  try {
    window.localStorage.setItem(PREFERENCES_KEY, JSON.stringify(preferences));
  } catch {
    // Only a convenience: the next page starts from the defaults.
  }
}

function leaf(path: string): string {
  return path.replace(/\/+$/u, "").split("/").pop() || path;
}

/** Directories on a host, most relevant first: those started here before, then the Hub sessions'. */
function hostDirectories(
  hostId: string,
  sessions: readonly SessionRecord[],
  recent: Record<string, string[]>,
  added: readonly SidebarProjectDirectory[] = [],
): string[] {
  const fromSessions = sessions
    .filter((session) => session.hostId === hostId && session.cwd?.startsWith("/"))
    .sort((left, right) => (right.lastActivityAt ?? "").localeCompare(left.lastActivityAt ?? ""))
    .map((session) => session.cwd!.replace(/(.)\/+$/u, "$1"));
  // Directories added in the sidebar are projects too, even before a session runs there.
  const fromSidebar = added
    .filter((entry) => entry.hostId === hostId && entry.path.startsWith("/"))
    .map((entry) => entry.path.replace(/(.)\/+$/u, "$1"));
  return [...new Set([...(recent[hostId] ?? []), ...fromSessions, ...fromSidebar])];
}

const inHub = listedInHub;

function message(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function readImageFile(file: File): Promise<{ name: string; mimeType: string; data: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("read failed"));
    reader.onload = () => {
      const url = String(reader.result ?? "");
      resolve({ name: file.name || "image", mimeType: file.type, data: url.slice(url.indexOf(",") + 1) });
    };
    reader.readAsDataURL(file);
  });
}

function base64ToBlob(data: string, mimeType: string): Blob {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type: mimeType });
}

function extractClipboardImages(data: DataTransfer | null): {
  supported: File[];
  hasImage: boolean;
  hasPlainText: boolean;
  fileCount: number;
} {
  const directFiles = Array.from(data?.files ?? []);
  const files = directFiles.length > 0
    ? directFiles
    : Array.from(data?.items ?? [])
      .filter((item) => item.kind === "file")
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null);
  const types = Array.from(data?.types ?? []);
  const supported = files.filter((file) => IMAGE_TYPES.test(file.type) && file.size > 0);
  const hasImage = types.some((type) => type.startsWith("image/"))
    || files.some((file) => file.type.startsWith("image/"));
  const hasPlainText = (data?.getData?.("text/plain") ?? "").length > 0;
  return { supported, hasImage, hasPlainText, fileCount: files.length };
}

export function NewSessionPage({
  hosts,
  sessions,
  addedDirectories,
  context,
  draftStore: providedDraftStore,
  worktreeDrivenMode = false,
  currentSession,
  localUser,
  onEnsureLocalHost,
  onPinLocalDirectory,
  language,
  visible = true,
  hideClose = false,
  onClose,
  onStart,
  onAttach,
  onOpenShell,
  onAddHost,
  onEditHost,
  onListSessions = reads.listSessions,
  onListDirectory = reads.listDirectory,
  onPickLocalDirectory = reads.pickLocalDirectory,
  onReadClipboardImage = reads.readClipboardImage,
  onInspectGit = reads.inspectGit,
  onModelOptions = reads.modelOptions,
  onDetectAgents = reads.detectAgents,
  onLaunchDefaults = reads.launchDefaults,
  onCustomAgents = reads.customAgents,
  onOpenExternal = reads.openExternal,
  onWorktreeSettings = reads.worktreeSettings,
}: NewSessionPageProps): React.JSX.Element {
  const t = copy[language === "en" ? "en" : "zh-CN"];
  const zh = language !== "en";
  const rootRef = useRef<HTMLElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const [recent, setRecent] = useState(readRecentDirectories);
  useEffect(() => subscribeRecentDirectories(() => setRecent(readRecentDirectories())), []);
  const [localDraftStore] = useState(() => createNewSessionDraftStore());
  const draftStore = providedDraftStore ?? localDraftStore;
  const [cloudTarget, setCloudTarget] = useState<CloudTarget>();
  // The registration result can arrive before the next host snapshot.
  const [registeredLocal, setRegisteredLocal] = useState<HostRecord>();
  const localEntry = hosts.find((candidate) => isLocalHost(candidate.host, localUser));
  const localRecord = localEntry?.host ?? registeredLocal;
  const initial = useMemo(() => {
    const known = (hostId: string | undefined) => hostId && hosts.some((entry) => entry.host.id === hostId) ? hostId : undefined;
    const fromContext = known(context?.hostId);
    if (fromContext) return { hostId: fromContext, directory: context?.directory };
    if (context?.directory === undefined) {
      const fromSession = known(currentSession?.hostId);
      if (fromSession) return { hostId: fromSession, directory: currentSession?.cwd?.startsWith("/") ? currentSession.cwd : undefined };
    }
    return { hostId: localRecord?.id, directory: context?.hostId ? undefined : context?.directory };
    // Only where the page opened: later host list updates do not move the choice.
  }, [context?.hostId, context?.directory]);
  const [draftHostId, setHostId] = useNewSessionDraftField(draftStore, "hostId");
  const hostId = draftHostId ?? registeredLocal?.id;
  const [directory, setDirectory] = useNewSessionDraftField(draftStore, "directory");
  const initialTargetRef = useRef(initial);
  useEffect(() => {
    if (!draftStore.getSnapshot().initialized || initialTargetRef.current !== initial) {
      setCloudTarget(undefined);
      draftStore.update({ hostId: initial.hostId, directory: initial.directory, initialized: true });
      initialTargetRef.current = initial;
    }
  }, [draftStore, initial]);
  const preferences = useMemo(readPreferences, []);
  const [agent, setAgent] = useState<SelectableSessionAgent>(preferences.agent);
  const [models, setModels] = useState(preferences.models);
  const [agentEfforts, setAgentEfforts] = useState(preferences.efforts);
  const [permission, setPermission] = useState<NewSessionPermission>(preferences.permission);
  const [checkout, setCheckout] = useNewSessionDraftField(draftStore, "checkout");
  // A new worktree: where its branch starts, its task and branch names, and whether setup runs.
  const [start, setStart] = useNewSessionDraftField(draftStore, "start");
  const [taskName, setTaskName] = useNewSessionDraftField(draftStore, "taskName");
  const [branchName, setBranchName] = useNewSessionDraftField(draftStore, "branchName");
  const [runSetup, setRunSetup] = useNewSessionDraftField(draftStore, "runSetup");
  const [repoSettings, setRepoSettings] = useState<{ key: string; settings?: WorktreeRepoSettings; loading: boolean; failed?: boolean }>();
  const [repoSettingsNonce, setRepoSettingsNonce] = useState(0);
  const [name, setName] = useNewSessionDraftField(draftStore, "name");
  const [prompt, setPrompt] = useNewSessionDraftField(draftStore, "prompt");
  const [images, setImages] = useNewSessionDraftField(draftStore, "images");
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  useEffect(() => {
    if (!visible || agent === "shell") setPreviewIndex(null);
  }, [visible, agent]);
  const imagesRef = useRef(images);
  imagesRef.current = images;
  const imageKey = useRef(Math.max(0, ...images.map((image) => image.key)));
  const pendingPastesRef = useRef(new Set<Promise<boolean>>());
  const pasteGeneration = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pasteGeneration.current += 1;
      if (!providedDraftStore) localDraftStore.dispose();
    };
  }, [providedDraftStore, localDraftStore]);
  const dropImages = useCallback((kept: (image: PastedImage) => boolean): void => {
    setPreviewIndex(null);
    const next = imagesRef.current.filter(kept);
    imagesRef.current = next;
    setImages(next);
  }, [setImages]);
  const appendImages = useCallback((added: PastedImage[]): void => {
    if (!added.length) return;
    const current = imagesRef.current;
    const room = Math.max(0, MAX_IMAGES - current.length);
    if (added.length > room) {
      setError(t.tooManyImages);
      for (const dropped of added.slice(room)) {
        URL.revokeObjectURL(dropped.preview);
      }
    }
    if (room === 0) return;
    const next = [...current, ...added.slice(0, room)];
    imagesRef.current = next;
    setImages(next);
  }, [setImages, t.tooManyImages]);
  const trackPaste = useCallback((task: Promise<boolean>): void => {
    const tracked = task.finally(() => {
      pendingPastesRef.current.delete(tracked);
    });
    pendingPastesRef.current.add(tracked);
  }, []);
  const waitForPendingPastes = useCallback(async (): Promise<boolean> => {
    let ok = true;
    while (pendingPastesRef.current.size > 0) {
      const results = await Promise.allSettled([...pendingPastesRef.current]);
      for (const result of results) {
        if (result.status === "rejected" || !result.value) ok = false;
      }
    }
    return ok;
  }, []);
  const [menu, setMenu] = useState<Menu>();
  const panel = menu === "branch" || menu === "worktree" ? "checkout" : menu;
  const [envSubmenu, setEnvSubmenu] = useState<"cloud" | "ssh" | null>(null);
  useEffect(() => {
    if (panel !== "host") setEnvSubmenu(null);
  }, [panel]);
  const [createProjectOpen, setCreateProjectOpen] = useState(false);
  const folderRequest = useRef(0);
  const closeProjectDialog = useCallback(() => {
    // A picker or host registration may finish after the user skips or closes the dialog.
    folderRequest.current++;
    setCreateProjectOpen(false);
  }, []);
  useEffect(() => {
    if (!visible) closeProjectDialog();
  }, [visible, closeProjectDialog]);
  const [pending, setPending] = useState<"start" | "shell" | "attach" | "detect">();
  const [error, setError] = useState("");
  const [modelOptions, setModelOptions] = useState<BrainModelOption[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const modelsRequestRef = useRef(0);
  const [git, setGit] = useState<{ key: string; status?: RemoteGitStatus; loading: boolean; failed?: boolean }>();
  const [gitInspectNonce, setGitInspectNonce] = useState(0);
  const [listed, setListed] = useState<{ hostId: string; sessions?: TmuxSessionInfo[]; error?: string }>();
  const [detection, setDetection] = useState<{ hostId: string; loading: boolean; result?: AgentDetection }>();
  const [launchDefaults, setLaunchDefaults] = useState<AgentLaunchDefaults>();
  const [customAgents, setCustomAgents] = useState<CustomAgentDto[]>([]);
  /** Set once the user changes an Agent choice here, so defaults arriving late do not undo it. */
  const touched = useRef(false);
  /** The gitKey for which the user manually picked checkout, so late-arriving repo settings never overwrite it. */
  const checkoutTouchedForKey = useRef<string | undefined>(undefined);

  const entry = hosts.find((candidate) => candidate.host.id === hostId);
  const host = entry?.host ?? (hostId === registeredLocal?.id ? registeredLocal : undefined);
  // An absent host ID means this computer. Never silently send a local draft to a server.
  useEffect(() => {
    if (registeredLocal && hosts.some((candidate) => candidate.host.id === registeredLocal.id)) setRegisteredLocal(undefined);
    const chosen = draftStore.getSnapshot().hostId;
    if (!chosen) {
      if (localRecord) setHostId(localRecord.id);
    } else if (chosen !== registeredLocal?.id && !hosts.some((candidate) => candidate.host.id === chosen)) {
      draftStore.update({ hostId: localEntry?.host.id, directory: undefined });
    }
  }, [draftStore, draftHostId, hosts, localEntry, localRecord, registeredLocal, setHostId]);

  const serverEntriesAll = useMemo(() => hosts.filter((candidate) => !isLocalHost(candidate.host, localUser)), [hosts, localUser]);
  const daemonHost = Boolean(host && hostSessionKeeper(host, localUser) === "daemon");
  const localHost = !host || host === registeredLocal || isLocalHost(host, localUser);
  const targetLabel = cloudTarget ? `${cloudTarget} ${t.cloud}` : localHost ? t.computer : host.displayName;

  const refreshModels = useCallback((): void => {
    const requestId = ++modelsRequestRef.current;
    setModelsLoading(true);
    void Promise.resolve()
      .then(() => onModelOptions())
      .then((options) => {
        if (!mountedRef.current || requestId !== modelsRequestRef.current) return;
        if (Array.isArray(options)) setModelOptions(options);
      })
      .catch(() => undefined)
      .finally(() => {
        if (mountedRef.current && requestId === modelsRequestRef.current) setModelsLoading(false);
      });
  }, [onModelOptions]);

  useEffect(() => {
    refreshModels();
    return () => {
      modelsRequestRef.current += 1;
    };
  }, [refreshModels]);

  useEffect(() => {
    let active = true;
    void Promise.resolve()
      .then(() => onCustomAgents())
      .then((list) => {
        if (!active || !Array.isArray(list)) return;
        const valid = list.filter((entry): entry is CustomAgentDto => (
          Boolean(entry)
          && typeof entry === "object"
          && typeof entry.id === "string"
          && typeof entry.displayName === "string"
          && (entry.protocol === "cli" || entry.protocol === "acp" || entry.protocol === "openai-compatible")
        ));
        setCustomAgents(valid);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [onCustomAgents]);

  useEffect(() => {
    writePreferences({ version: 2, agent, models, efforts: agentEfforts, permission });
  }, [agent, agentEfforts, models, permission]);

  useEffect(() => {
    for (const [provider, id] of Object.entries(models)) {
      if (!isTerminalAgentId(provider)) continue;
      const match = findModelOption(modelOptions, provider, id);
      const level = match?.embeddedEffort;
      if (match && level) {
        setModels((current) => ({ ...current, [provider]: match.option.id }));
        setAgentEfforts((current) => ({ ...current, [provider]: level }));
      }
    }
  }, [modelOptions, models]);

  // An Agent's choices start from 设置 › 代理 where it sets them (or global defaultPermission), else from the last pick here.
  const applyDefaults = useCallback((next: SelectableSessionAgent, defaults: AgentLaunchDefaults | undefined): void => {
    if (!isTerminalAgentId(next)) return;
    const saved = defaults?.agents[next];
    if (saved?.model !== undefined) setModels((current) => ({ ...current, [next]: saved.model }));
    if (saved?.effort) setAgentEfforts((current) => ({ ...current, [next]: saved.effort }));
    const hasPermissionDefault = Boolean(
      saved?.permission !== undefined
      || (defaults?.defaultPermission && defaults.defaultPermission !== "default"),
    );
    if (hasPermissionDefault) setPermission(resolveAgentPermission(next, defaults));
  }, []);
  useEffect(() => {
    let active = true;
    void Promise.resolve()
      .then(() => onLaunchDefaults())
      .then((value) => {
        if (!active || !value || typeof value !== "object") return;
        setLaunchDefaults(value);
        if (!touched.current) {
          const next: SelectableSessionAgent = value.defaultAgent && value.agents[value.defaultAgent]?.enabled !== false
            ? value.defaultAgent
            : isTerminalAgentId(agent) && value.agents[agent]?.enabled === false
              ? terminalAgents.find((candidate) => value.agents[candidate.id]?.enabled !== false)?.id ?? "shell"
              : agent;
          setAgent(next);
          applyDefaults(next, value);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
    // Read once per page; the Agent chosen later applies them itself.
  }, [onLaunchDefaults]);

  // Which Agent CLIs the host has; the previous host's answer never shows.
  const detect = useCallback((target: string, refresh: boolean): (() => void) => {
    let active = true;
    setDetection({ hostId: target, loading: true });
    void Promise.resolve()
      .then(() => onDetectAgents(target, refresh))
      .then((result) => {
        if (active) setDetection({ hostId: target, loading: false, result });
      })
      .catch((reason: unknown) => {
        if (active) setDetection({ hostId: target, loading: false, result: { hostId: target, installed: [], checkedAt: "", error: message(reason) } });
      });
    return () => {
      active = false;
    };
  }, [onDetectAgents]);
  useEffect(() => {
    if (!hostId) {
      setDetection(undefined);
      return undefined;
    }
    return detect(hostId, false);
  }, [detect, hostId]);
  const hostDetection = detection && detection.hostId === hostId ? detection : undefined;

  useEffect(() => {
    if (visible) textRef.current?.focus();
  }, [visible]);

  // The directory's repository: whether a worktree can be made, and its branches.
  // Include host machine identity (address, port, username) so editing a host to reach another machine
  // invalidates cached Git inspection and per-repository worktree launch defaults.
  const machineKeyOf = (target: HostRecord | undefined): string | undefined => target
    ? `${target.id}\0${target.address.trim().toLowerCase()}\0${target.sshPort}\0${target.username.trim()}`
    : undefined;
  const hostMachineKey = machineKeyOf(host);
  const contextHostMachineKey = machineKeyOf(
    context?.hostId ? hosts.find((candidate) => candidate.host.id === context.hostId)?.host : undefined,
  );
  const gitKey = hostMachineKey && directory ? `${hostMachineKey}\0${directory}` : undefined;
  const latestGitKeyRef = useRef<string | undefined>(gitKey);
  latestGitKeyRef.current = gitKey;
  const gitInspectPromiseRef = useRef<{
    key: string;
    promise: Promise<{ ok: true; status?: RemoteGitStatus } | { ok: false }>;
  } | undefined>(undefined);
  const previousDraftTarget = useRef(gitKey);
  useEffect(() => {
    if (previousDraftTarget.current === gitKey && draftStore.getSnapshot().checkoutChosen) checkoutTouchedForKey.current = gitKey;
    if (checkoutTouchedForKey.current !== gitKey) checkoutTouchedForKey.current = undefined;
    if (previousDraftTarget.current !== gitKey) {
      draftStore.update({ checkout: "current", start: { kind: "head" }, checkoutChosen: false,
        taskName: "", branchName: "", runSetup: true });
      setError("");
      previousDraftTarget.current = gitKey;
    }
    if (!gitKey || !hostId || !directory) {
      gitInspectPromiseRef.current = undefined;
      setGit(undefined);
      return;
    }
    let active = true;
    setGit({ key: gitKey, loading: true });
    const promise = (async (): Promise<{ ok: true; status?: RemoteGitStatus } | { ok: false }> => {
      try {
        return { ok: true, status: await onInspectGit(hostId, directory) };
      } catch {
        return { ok: false };
      }
    })();
    gitInspectPromiseRef.current = { key: gitKey, promise };
    void promise.then((result) => {
      if (!active) return;
      if (result.ok) setGit({ key: gitKey, ...(result.status ? { status: result.status } : {}), loading: false });
      else setGit({ key: gitKey, loading: false, failed: true });
    });
    return () => {
      active = false;
    };
  }, [directory, gitInspectNonce, gitKey, hostId, onInspectGit]);
  const repository = git && gitKey && git.key === gitKey && git.status?.repositoryPath ? git.status : undefined;
  const contextMachineRef = useRef<{ context?: NewSessionContext; machineKey?: string }>({});
  if (contextMachineRef.current.context !== context) {
    contextMachineRef.current = { context, machineKey: contextHostMachineKey };
  } else if (contextMachineRef.current.machineKey === undefined && contextHostMachineKey) {
    contextMachineRef.current.machineKey = contextHostMachineKey;
  }
  const fromContextWorktree = Boolean(
    context?.fromWorktree
    && context.hostId === hostId
    && context.directory === directory
    && (!contextMachineRef.current.machineKey || contextMachineRef.current.machineKey === hostMachineKey),
  );
  const forceContextWorktree = Boolean(
    context?.forceWorktree
    && (!context.hostId || context.hostId === hostId)
    && (!context.directory || context.directory === directory)
    && (!contextMachineRef.current.machineKey || contextMachineRef.current.machineKey === hostMachineKey),
  );
  const currentBranch = repository?.branch;
  const baseBranch = startLabel(start, currentBranch);
  const newWorktree = Boolean(repository) && checkout === "worktree";
  const planned = plannedBranch(taskName, branchName, language);
  const repoSettingsPromiseRef = useRef<{
    key: string;
    promise: Promise<{ ok: true; settings?: WorktreeRepoSettings } | { ok: false }>;
  } | undefined>(undefined);
  // The repository's worktree settings, read as soon as a repository is detected for this directory.
  useEffect(() => {
    if (!repository || !gitKey || !hostId || !directory) {
      repoSettingsPromiseRef.current = undefined;
      return undefined;
    }
    let active = true;
    setRepoSettings({ key: gitKey, loading: true });
    const promise = (async (): Promise<{ ok: true; settings?: WorktreeRepoSettings } | { ok: false }> => {
      try {
        const settings = await onWorktreeSettings(hostId, directory);
        return settings && typeof settings === "object" ? { ok: true, settings } : { ok: false };
      } catch {
        return { ok: false };
      }
    })();
    repoSettingsPromiseRef.current = { key: gitKey, promise };
    void promise.then((result) => {
      if (!active) return;
      if (result.ok) setRepoSettings({ key: gitKey, ...(result.settings ? { settings: result.settings } : {}), loading: false });
      else setRepoSettings({ key: gitKey, loading: false, failed: true });
    });
    return () => { active = false; };
    // Once per repository directory (or when explicitly retried via repoSettingsNonce).
  }, [Boolean(repository), gitKey, repoSettingsNonce]);
  const worktreeSettings = repoSettings && gitKey && repoSettings.key === gitKey && !repoSettings.loading && !repoSettings.failed ? repoSettings.settings : undefined;
  const repoSettingsFailed = Boolean(repoSettings && gitKey && repoSettings.key === gitKey && !repoSettings.loading && repoSettings.failed);
  const shellDefaultsToCurrent = agent === "shell" && !forceContextWorktree;
  // Auto-select checkout from the global toggle and per-repository launchMode unless opened on a worktree row, forced to worktree, using plain terminal (shell), or manually changed.
  useEffect(() => {
    if (!repository || !gitKey) return;
    if (checkoutTouchedForKey.current === gitKey) return;
    if (fromContextWorktree) {
      setCheckout("current");
      return;
    }
    if (forceContextWorktree) {
      setCheckout("worktree");
      return;
    }
    if (agent === "shell") {
      setCheckout("current");
      return;
    }
    const repoLaunchMode = repoSettings?.key === gitKey && !repoSettings.settings?.needsConfirmation
      ? repoSettings.settings?.launchMode
      : undefined;
    const preferWorktree = resolveWorktreeLaunchMode(Boolean(worktreeDrivenMode), repoLaunchMode);
    setCheckout(preferWorktree ? "worktree" : "current");
  }, [repository, gitKey, fromContextWorktree, forceContextWorktree, agent, worktreeDrivenMode, repoSettings]);
  // An Agent that takes its first message after it starts cannot get one behind the setup script.
  const hasFirstMessage = Boolean(prompt.trim() || (agent !== "shell" && images.length > 0));
  const spec = isTerminalAgentId(agent) ? terminalAgent(agent) : undefined;
  const afterStartAgent = spec?.prompt === "after-start" ? spec.label : undefined;
  const setupBlocksPrompt = (settings: WorktreeRepoSettings | undefined, hasMessage: boolean): boolean =>
    Boolean(settings?.setupScript && !settings.needsConfirmation && runSetup && afterStartAgent && hasMessage);

  // The host's kept sessions, for the attach list and its count; the previous host's never show.
  useEffect(() => {
    if (!hostId) {
      setListed(undefined);
      return;
    }
    let active = true;
    setListed({ hostId });
    void onListSessions(hostId)
      .then((value) => {
        if (active) setListed({ hostId, sessions: value });
      })
      .catch((reason: unknown) => {
        if (active) setListed({ hostId, error: message(reason) });
      });
    return () => {
      active = false;
    };
  }, [hostId, onListSessions]);
  const attachable = listed && hostId && listed.hostId === hostId && listed.sessions
    ? listed.sessions.filter((item) => !inHub(sessions, hostId, item))
    : undefined;

  const projects = useMemo(() => {
    if (panel !== "project") return [];
    const orderedHosts = entry ? [entry, ...hosts.filter((candidate) => candidate !== entry)] : hosts;
    return orderedHosts.flatMap(({ host }) =>
      hostDirectories(host.id, sessions, recent, addedDirectories).map((path) => ({ host, path })));
  }, [addedDirectories, entry, hosts, panel, recent, sessions]);

  const selectedCustomAgentId = customSessionAgentId(agent);
  const selectedCustomAgent = selectedCustomAgentId
    ? customAgents.find((entry) => entry.id === selectedCustomAgentId)
    : undefined;
  const customProtocolTag = selectedCustomAgent ? customAgentProtocolLabel(selectedCustomAgent.protocol) : undefined;
  // The local catalog supplies choices. Leaving the model unset uses the target host's CLI default.
  const catalogProviders = useMemo(() => new Set(modelOptions.map((option) => option.provider)), [modelOptions]);
  const builtin = isBuiltinAgent(agent);
  const agentModels = spec ? modelOptions.filter((option) => option.provider === spec.id) : [];
  const namedModels = agentModels.filter((option) => option.id)
    .map((option) => !zh && option.labelEn ? { ...option, label: option.labelEn } : option);
  const storedModel = spec ? models[spec.id] ?? "" : "";
  const match = spec ? findModelOption(namedModels, spec.id, storedModel) : undefined;
  const selectedModel = match?.option;
  const effort = match?.embeddedEffort ?? (spec ? agentEfforts[spec.id] : undefined) ?? "auto";
  const allowUnlistedModel = builtin ? launchDefaults?.agents[agent]?.model === storedModel : Boolean(spec?.modelFlag);
  const fixedModel = spec?.id === "antigravity" && fixedEffortForModel(spec.id, storedModel);
  const customModel = (allowUnlistedModel || fixedModel) && isAgentModelId(storedModel) ? storedModel : "";
  const model = selectedModel?.id ?? customModel;
  const effortsFor = (id: string): readonly Effort[] => {
    if (!spec) return [];
    const source = findModelOption(agentModels, spec.id, id)?.option
      ?? (!id ? agentModels.find((option) => option.isDefault) : undefined);
    return source?.supportedEfforts ?? (fixedEffortForModel(spec.id, id) ? [] : spec.efforts ?? []);
  };
  const efforts = effortsFor(model);
  const supportedEfforts = [...new Set<Effort>(["auto", ...efforts])].filter((value) => EFFORTS.includes(value));
  const shownEffort: Effort = supportedEfforts.includes(effort) ? effort : "auto";
  const permissions = spec ? agentPermissions(spec.id) : PERMISSIONS;
  const shownPermission: NewSessionPermission = permissions.includes(permission) ? permission : "default";
  const agentName = agent === "claude"
    ? "Claude"
    : agent === "codex"
      ? "Codex"
      : selectedCustomAgent?.displayName ?? selectedCustomAgentId ?? spec?.label ?? t.shell;
  const selectedLabel = agent === "claude" ? selectedModel?.label.replace(/^Claude\s+/u, "") : selectedModel?.label;
  const modelLabel = selectedLabel ?? spec?.models?.find((entry) => entry.id === model)?.label ?? (model || t.defaultModel);
  const agentSummary = [
    builtin || spec?.modelFlag || namedModels.length > 0 ? modelLabel : "",
    supportedEfforts.length > 1 ? t.efforts[shownEffort] : "",
  ].filter(Boolean).join(" · ");
  const permissionSub = (value: NewSessionPermission): string => {
    if (agent === "claude" || agent === "codex") return t.permissionSub[agent][value];
    if (!spec) return "";
    const flags = value === "default" ? "" : [...Object.entries(spec.permissionEnv?.[value] ?? {}).map(([name, setting]) => `${name}=${setting}`), ...(spec.permissions[value] ?? [])].join(" ");
    return t.permissionSubAgent(spec.label, value, flags);
  };
  const chooseAgent = (next: SelectableSessionAgent): void => {
    touched.current = true;
    setAgent(next);
    applyDefaults(next, launchDefaults);
  };


  const closeMenu = useCallback(() => setMenu(undefined), []);
  const toggle = (next: Panel): void => setMenu(panel === next ? undefined : next);

  // Only plain Enter in the prompt requires content. The explicit shortcut still opens an empty session.
  const submitRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!allowsAppShortcut() || !visible || createProjectOpen || event.isComposing || event.keyCode === 229 || event.defaultPrevented || previewIndex !== null) return;
      const root = rootRef.current;
      if (!root) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target && !root.contains(target)
        && target.closest('[role="dialog"], [role="menu"], .dialog-backdrop, input, textarea, select, [contenteditable="true"]')) return;
      if (event.key === "Escape") {
        if (hideClose && !panel) return;
        event.preventDefault();
        if (panel) {
          setMenu(undefined);
          root.querySelector<HTMLButtonElement>(`[data-ns-menu="${panel}"] > button`)?.focus();
          return;
        }
        if (!pending) onClose();
        return;
      }
      if (event.key === "Enter" && !event.shiftKey && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        submitRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [createProjectOpen, hideClose, panel, onClose, pending, previewIndex, visible]);

  // A click anywhere but the open menu (or its button) closes it.
  useEffect(() => {
    if (!panel) return;
    const closeOutside = (event: Event): void => {
      const target = event.target as Element | null;
      if (target?.closest?.(`[data-ns-menu="${panel}"]`)) return;
      setMenu(undefined);
    };
    window.addEventListener("mousedown", closeOutside);
    window.addEventListener("focusin", closeOutside);
    return () => {
      window.removeEventListener("mousedown", closeOutside);
      window.removeEventListener("focusin", closeOutside);
    };
  }, [panel]);

  const nameValid = !name.trim() || SESSION_NAME.test(name.trim());
  const needsCheckoutDefault = Boolean(gitKey && !fromContextWorktree && !shellDefaultsToCurrent && checkoutTouchedForKey.current !== gitKey);
  const gitCheckFailed = needsCheckoutDefault && git?.key === gitKey && git?.failed;
  const setupError = zh
    ? `${agentName} 要等启动后才能收第一条消息，请关掉「先运行设置脚本」，或者先不写第一条消息。`
    : `${agentName} takes its first message only after launch. Turn off "Run the setup script first" or leave the first message empty.`;
  const gitInspectFailedError = zh
    ? "没能检查这个目录的 Git 状态，为避免绕过 Worktree 隔离直接修改原目录，请重试，或明确切换到「当前目录」后再启动。"
    : "Could not inspect Git status for this directory. Retry, or explicitly choose Current directory before starting to avoid bypassing worktree isolation.";
  const repoSettingsFailedError = zh
    ? "没能读取这个仓库的 worktree 设置，为避免绕过项目的 Worktree 配置，请重试，或明确选择「当前目录」/「新 worktree」后再启动。"
    : "Could not read this repository's worktree settings. Retry, or explicitly choose Current directory or New worktree before starting.";
  const checkoutError = gitCheckFailed ? gitInspectFailedError
    : needsCheckoutDefault && repository && repoSettingsFailed ? repoSettingsFailedError : undefined;
  const worktreeError = newWorktree && (planned.error || (setupBlocksPrompt(worktreeSettings, hasFirstMessage) && setupError));
  const validationError = cloudTarget ? undefined : !nameValid ? t.badName : checkoutError || worktreeError;

  async function run(key: NonNullable<typeof pending>, action: () => Promise<void>): Promise<void> {
    if (pending) return;
    setPending(key);
    setError("");
    setMenu(undefined);
    try {
      await action();
    } catch (reason) {
      setError(message(reason));
    } finally {
      setPending(undefined);
    }
  }

  const ensureLocalHost = async (): Promise<HostRecord | undefined> => {
    if (!onEnsureLocalHost) {
      if (!onAddHost) throw new Error(t.localUnavailable);
      if (createProjectOpen) closeProjectDialog();
      onAddHost();
      return;
    }
    const ensured = await onEnsureLocalHost();
    const draft = draftStore.getSnapshot();
    // A local folder can be picked from an SSH draft. Only accept the original target or the new local snapshot.
    if (!mountedRef.current || draft.directory !== directory || (draft.hostId !== draftHostId && draft.hostId !== ensured?.id)) return;
    if (!ensured) throw new Error(t.localUnavailable);
    setRegisteredLocal(ensured);
    return ensured;
  };

  const launchAfterRegistration = useRef<{ hostId: string; directory?: string; requireMessage: boolean } | undefined>(undefined);
  const submit = (requireMessage = false): void => {
    if (!visible || createProjectOpen || pending || previewIndex !== null) return;
    if (cloudTarget) {
      closeMenu();
      setError(t.cloudNotice);
      return;
    }
    if (!nameValid) {
      setMenu("attach");
      return;
    }
    if (!host) {
      void run("start", async () => {
        if (agent !== "shell" && pendingPastesRef.current.size && !(await waitForPendingPastes())) return;
        if (!mountedRef.current || (requireMessage && !prompt.trim() && !imagesRef.current.length)) return;
        const ensured = await ensureLocalHost();
        if (ensured) launchAfterRegistration.current = { hostId: ensured.id, directory, requireMessage };
      });
      return;
    }
    const awaitingDefaultResolution = Boolean(
      needsCheckoutDefault && gitKey
      && (git?.key !== gitKey || git.loading || (repository && (repoSettings?.key !== gitKey || repoSettings.loading))),
    );
    const buildAndValidate = (
      effectiveCheckout: "current" | "worktree",
      resolvedSettings: WorktreeRepoSettings | undefined,
      hasRepository: boolean,
      attachedImages: readonly PastedImage[],
    ): StartSessionInput | undefined => {
      const hasMessage = Boolean(prompt.trim() || attachedImages.length);
      if (requireMessage && !hasMessage) return undefined;
      const effectiveNewWorktree = hasRepository && effectiveCheckout === "worktree";
      if (effectiveNewWorktree && (planned.error || setupBlocksPrompt(resolvedSettings, hasMessage))) {
        setMenu("worktree");
        return undefined;
      }
      return {
        hostId: host.id,
        agent,
        ...(directory ? { directory } : {}),
        checkout: hasRepository ? effectiveCheckout : "current",
        ...(effectiveNewWorktree && start.kind === "local" ? { baseRef: start.ref } : {}),
        ...(effectiveNewWorktree && start.kind === "remote" ? { baseRemote: start.ref } : {}),
        ...(effectiveNewWorktree && start.kind === "commit" && COMMIT_PATTERN.test(start.sha) ? { baseCommit: start.sha } : {}),
        ...(effectiveNewWorktree && taskName.trim() ? { taskName: taskName.trim() } : {}),
        ...(effectiveNewWorktree && branchName.trim() ? { branchName: branchName.trim() } : {}),
        // A restored explicit choice must survive starting before repository settings finish loading.
        ...(effectiveNewWorktree && !runSetup ? { runSetup: false } : {}),
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(spec && model ? { model } : {}),
        ...(spec && shownEffort !== "auto" ? { effort: shownEffort } : {}),
        ...(spec ? { permission: shownPermission } : {}),
        ...(prompt.trim() ? { prompt } : {}),
      };
    };

    const stageAndStart = async (input: StartSessionInput, attachedImages: readonly PastedImage[]): Promise<void> => {
      const launchedDraft = draftStore.getSnapshot();
      if (input.agent !== "shell" && attachedImages.length > 0) {
        const payloads: ChatImage[] = attachedImages.map(({ name: imageName, mimeType, data }) => ({ name: imageName, mimeType, data }));
        await onStart(input, payloads);
      } else {
        await onStart(input);
      }
      if (draftStore.getSnapshot() === launchedDraft) draftStore.clear();
      if (directory) {
        setRecent(rememberRecentDirectory(host.id, directory));
      }
    };
    const hasPendingPastes = agent !== "shell" && pendingPastesRef.current.size > 0;

    if (!awaitingDefaultResolution) {
      if (checkoutError) return;
      if (!hasPendingPastes) {
        const attachedImages = agent !== "shell" ? imagesRef.current : [];
        const input = buildAndValidate(checkout, worktreeSettings, Boolean(repository), attachedImages);
        if (!input) return;
        void run("start", () => stageAndStart(input, attachedImages));
        return;
      }
      void run("start", async () => {
        const pastesOk = await waitForPendingPastes();
        if (!mountedRef.current || !pastesOk) return;
        const attachedImages = imagesRef.current;
        const input = buildAndValidate(checkout, worktreeSettings, Boolean(repository), attachedImages);
        if (!input) return;
        await stageAndStart(input, attachedImages);
      });
      return;
    }

    const submitGitKey = gitKey;
    const contextChangedError = zh
      ? "主机或目录配置已变更，已取消本次启动，请确认检出方式后重试。"
      : "Host or directory settings changed while preparing launch. Confirm checkout mode and try again.";

    void run("start", async () => {
      // Attach to any in-flight paste immediately so a failure during Git/settings checks is not lost.
      const pendingPastes = agent !== "shell" ? waitForPendingPastes() : Promise.resolve(true);
      const hasLoadedGit = Boolean(git && git.key === gitKey && !git.loading);
      let gitInspectFailed = Boolean(hasLoadedGit && git?.failed);
      let resolvedGitStatus: RemoteGitStatus | undefined = hasLoadedGit ? git?.status : undefined;
      if (!hasLoadedGit) {
        const pendingGit = gitInspectPromiseRef.current;
        const result = await (
          pendingGit && pendingGit.key === gitKey
            ? pendingGit.promise
            : (async (): Promise<{ ok: true; status?: RemoteGitStatus } | { ok: false }> => {
                try {
                  return { ok: true, status: await onInspectGit(host.id, directory!) };
                } catch {
                  return { ok: false };
                }
              })()
        );
        if (result.ok) {
          resolvedGitStatus = result.status;
        } else {
          gitInspectFailed = true;
        }
      }
      if (!mountedRef.current) return;
      if (latestGitKeyRef.current !== submitGitKey || checkoutTouchedForKey.current === submitGitKey) {
        setError(contextChangedError);
        return;
      }
      if (gitInspectFailed) {
        setError(gitInspectFailedError);
        return;
      }
      const hasRepository = Boolean(resolvedGitStatus?.repositoryPath);
      const hasLoadedSettings = Boolean(repoSettings && repoSettings.key === gitKey && !repoSettings.loading);
      let settingsFailed = Boolean(hasLoadedSettings && repoSettings?.failed);
      let resolvedSettings: WorktreeRepoSettings | undefined = hasLoadedSettings && !repoSettings?.failed ? repoSettings?.settings : undefined;
      if (hasRepository && !hasLoadedSettings) {
        const pendingSettings = repoSettingsPromiseRef.current;
        const settingsResult = await (
          pendingSettings && pendingSettings.key === gitKey
            ? pendingSettings.promise
            : (async (): Promise<{ ok: true; settings?: WorktreeRepoSettings } | { ok: false }> => {
                try {
                  const settings = await onWorktreeSettings(host.id, directory!);
                  return settings && typeof settings === "object" ? { ok: true, settings } : { ok: false };
                } catch {
                  return { ok: false };
                }
              })()
        );
        if (settingsResult.ok) {
          resolvedSettings = settingsResult.settings;
        } else {
          settingsFailed = true;
        }
      }
      if (!mountedRef.current) return;
      if (latestGitKeyRef.current !== submitGitKey || checkoutTouchedForKey.current === submitGitKey) {
        setError(contextChangedError);
        return;
      }
      if (hasRepository && settingsFailed) {
        setError(repoSettingsFailedError);
        return;
      }
      if (!(await pendingPastes) || !mountedRef.current) return;
      const attachedImages = agent !== "shell" ? imagesRef.current : [];
      const effectiveLaunchMode = resolvedSettings?.needsConfirmation ? undefined : resolvedSettings?.launchMode;
      const effectiveCheckout: "current" | "worktree" = hasRepository
        && (forceContextWorktree || (agent !== "shell" && resolveWorktreeLaunchMode(Boolean(worktreeDrivenMode), effectiveLaunchMode)))
        ? "worktree"
        : "current";
      const input = buildAndValidate(effectiveCheckout, resolvedSettings, hasRepository, attachedImages);
      if (!input) return;
      await stageAndStart(input, attachedImages);
    });
  };
  submitRef.current = submit;

  // Resume through the regular Git, worktree and image checks as soon as the returned host is bound.
  useEffect(() => {
    const request = launchAfterRegistration.current;
    if (pending || !request) return;
    launchAfterRegistration.current = undefined;
    if (request.hostId === host?.id && request.directory === directory && !cloudTarget) submit(request.requireMessage);
  }, [pending, host, directory, cloudTarget]);

  const chooseHost = (next?: HostRecord): void => {
    setMenu(undefined);
    setCloudTarget(undefined);
    setError("");
    if (next?.id === hostId) return;
    draftStore.update({
      hostId: next?.id,
      directory: next ? hostDirectories(next.id, sessions, recent, addedDirectories)[0] : undefined,
    });
  };

  const selectDirectory = (target: HostRecord, path: string): void => {
    setCloudTarget(undefined);
    setError("");
    draftStore.update({ hostId: target.id, directory: path });
  };
  const pickLocalDirectory = async (): Promise<boolean> => {
    const request = ++folderRequest.current;
    const chosen = await onPickLocalDirectory(localHost ? directory : undefined);
    const trimmed = chosen?.trim().replace(/(.)\/+$/u, "$1");
    const draft = draftStore.getSnapshot();
    if (!trimmed?.startsWith("/") || !mountedRef.current || request !== folderRequest.current) return false;
    if (draft.hostId !== draftHostId || draft.directory !== directory) return false;
    const target = localRecord ?? await ensureLocalHost();
    if (!target || request !== folderRequest.current) return false;
    onPinLocalDirectory?.(target.id, trimmed);
    selectDirectory(target, trimmed);
    return true;
  };

  const attachImageFiles = async (files: File[]): Promise<boolean> => {
    const generation = pasteGeneration.current;
    setError("");
    const room = MAX_IMAGES - imagesRef.current.length;
    if (files.length > room) setError(t.tooManyImages);
    const fitting = files.slice(0, Math.max(0, room)).filter((file) => {
      if (file.size <= MAX_IMAGE_BYTES) return true;
      setError(t.imageTooLarge);
      return false;
    });
    if (!fitting.length) return false;
    try {
      const read = await Promise.all(fitting.map(readImageFile));
      if (!mountedRef.current || generation !== pasteGeneration.current) return false;
      const added = read.map((image, index) => {
        const preview = URL.createObjectURL(fitting[index]!);
        return { ...image, key: ++imageKey.current, preview };
      });
      appendImages(added);
      return true;
    } catch (reason) {
      if (mountedRef.current && generation === pasteGeneration.current) setError(message(reason));
      return false;
    }
  };
  const attachClipboardImage = async (expectImage: boolean): Promise<boolean> => {
    const generation = pasteGeneration.current;
    if (expectImage) setError("");
    try {
      const pasted = await onReadClipboardImage();
      if (!mountedRef.current || generation !== pasteGeneration.current) return false;
      if (!pasted) {
        if (expectImage) {
          setError(t.noClipboardImage);
          return false;
        }
        return true;
      }
      if (imagesRef.current.length >= MAX_IMAGES) {
        setError(t.tooManyImages);
        return false;
      }
      const preview = URL.createObjectURL(base64ToBlob(pasted.data, pasted.mimeType));
      appendImages([{
        key: ++imageKey.current,
        name: pasted.mimeType === "image/jpeg" ? "image.jpg" : "image.png",
        mimeType: pasted.mimeType,
        data: pasted.data,
        preview,
      }]);
      return true;
    } catch (reason) {
      if (mountedRef.current && generation === pasteGeneration.current) setError(message(reason));
      return false;
    }
  };
  const pasteFromClipboardData = (data: DataTransfer | null, preventDefault: () => void): void => {
    const { supported, hasImage, hasPlainText, fileCount } = extractClipboardImages(data);
    if (supported.length > 0) {
      preventDefault();
      trackPaste(attachImageFiles(supported));
      return;
    }
    if (hasImage) {
      preventDefault();
      trackPaste(attachClipboardImage(true));
      return;
    }
    if (!hasPlainText && fileCount === 0) {
      trackPaste(attachClipboardImage(false));
    }
  };
  const handlePromptPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    if (!visible || busy || agent === "shell") return;
    pasteFromClipboardData(event.clipboardData, () => event.preventDefault());
  };
  const windowPasteRef = useRef<(event: globalThis.ClipboardEvent) => void>(() => undefined);
  windowPasteRef.current = (event: globalThis.ClipboardEvent): void => {
    if (!visible || createProjectOpen || event.defaultPrevented || busy || menu || agent === "shell") return;
    const root = rootRef.current;
    if (!root || root.closest("[hidden]")) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
    if (target && !root.contains(target) && target.closest('[role="dialog"], [role="menu"], .dialog-backdrop')) return;
    pasteFromClipboardData(event.clipboardData, () => event.preventDefault());
  };
  useEffect(() => {
    const onPaste = (event: globalThis.ClipboardEvent): void => windowPasteRef.current(event);
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, []);

  const busy = Boolean(pending);
  const clearDraft = (): void => {
    pasteGeneration.current += 1;
    setPreviewIndex(null);
    setError("");
    draftStore.clear();
  };
  const clearDraftButton = hasNewSessionDraft(draftStore.getSnapshot()) ? (
    <button type="button" className="new-session__sub new-session__clear" disabled={busy} onClick={clearDraft}>
      {zh ? "清空草稿" : "Clear draft"}
    </button>
  ) : null;
  const statusLabel = (candidate: HostSnapshot): string =>
    candidate.host.autoConnect === false ? t.status.disconnected : t.status[candidate.runtimeState] ?? candidate.runtimeState;
  const projectLabel = directory ? leaf(directory) : t.selectProject;
  const gitChecking = Boolean(gitKey && (git?.key !== gitKey || git.loading));
  const showCheckoutTrigger = !cloudTarget && Boolean(directory) && (Boolean(repository) || gitCheckFailed || gitChecking);
  const strategyLabel = gitCheckFailed
    ? (zh ? "Git 检测失败" : "Git check failed")
    : repository ? (newWorktree ? t.checkoutWorktree : currentBranch ?? repository.commits[0]?.shortHash ?? t.checkoutCurrent)
    : zh ? "检测 Git…" : "Checking Git…";
  useEffect(() => {
    if (panel === "checkout" && !showCheckoutTrigger) closeMenu();
  }, [panel, showCheckoutTrigger, closeMenu]);

  const chooseCheckout = (next: "current" | "worktree"): void => {
    checkoutTouchedForKey.current = gitKey;
    draftStore.update({ checkoutChosen: true, checkout: next });
    setError("");
    if (next === "current") closeMenu();
  };
  const openTerminal = (): void => {
    if (cloudTarget) {
      closeMenu();
      setError(t.cloudNotice);
      return;
    }
    // This shortcut never runs the task as a shell command or consumes the agent draft.
    void run("shell", async () => {
      const target = host ?? await ensureLocalHost();
      if (!target) return;
      const sessionName = name.trim();
      // A plain host shell has no session name. Use the normal shell launcher for named terminals.
      if (sessionName || hostSessionKeeper(target, localUser) === "daemon") {
        await onStart({
          hostId: target.id, agent: "shell", checkout: "current",
          ...(directory ? { directory } : {}), ...(sessionName ? { name: sessionName } : {}),
        });
      } else {
        await onOpenShell(target);
      }
    });
  };
  const attachSession = (target: HostRecord, item: TmuxSessionInfo): void => {
    void run("attach", () => onAttach(target, item));
  };
  const attachmentList = host && !cloudTarget && panel === "attach" ? (
    <div className="new-session__attach-list">
      <div className="new-session__menu-heading">{t.attachTitle(host.displayName)}</div>
      <span className="new-session__menu-note">
        {listed?.hostId === hostId && listed?.error ? listed.error : t.attachCount(daemonHost, attachable?.length)}
      </span>
      {attachable?.length === 0 ? <div className="new-session__menu-note">{t.noneToAttach}</div> : null}
      {attachable?.map((item) => {
        const label = listedSessionLabel(item);
        return (
          <div className="new-session__attach-row" key={`${item.backend ?? "tmux"}:${listedSessionTarget(item)}`}>
            <TerminalIcon size={14} />
            <strong>{label}</strong>
            <span className="new-session__muted">{item.backend === "moshi" ? t.background : t.windows(item.windows)}</span>
            {item.attachedClients > 0 ? <span className="new-session__chip">{t.inUse}</span> : null}
            <span className="new-session__grow" />
            <button type="button" className="new-session__small-button" aria-label={`${t.attach} ${label}`}
              disabled={busy} onClick={() => attachSession(host, item)}>
              {t.attach}
            </button>
          </div>
        );
      })}
    </div>
  ) : null;

  const settingsSummary = panel === "checkout" && newWorktree && worktreeSettings && !worktreeSettings.needsConfirmation ? [
    worktreeSettings.setupScript && (runSetup ? t.setup : t.skipSetup),
    worktreeSettings.sharedDirectories?.length && `${t.sharedDirectories} · ${worktreeSettings.sharedDirectories.join(", ")}`,
  ].filter(Boolean).join(" · ") : "";
  const editHostButton = (target: HostRecord, className: string) => onEditHost ? (
    <button type="button" className={className} title={t.editHost} aria-label={`${t.editHost} ${target.displayName}`}
      onClick={() => { closeMenu(); onEditHost(target); }}>
      <GearIcon size={14} />
    </button>
  ) : null;
  const projectMenu = panel === "project" ? (
    <ComposerPopover panel="project" label={t.projects} extraClassName="fast-composer-popover--project">
      {projects.length > 0 ? (
        <>
          <div className="project-menu__list">
            {projects.map((project) => {
              const selected = project.host.id === hostId && project.path === directory;
              const remote = !isLocalHost(project.host, localUser);
              return (
                <div className="project-menu__entry" key={`${project.host.id}\0${project.path}`}>
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    className="project-menu__item"
                    title={`${project.host.displayName}:${project.path}`}
                    onClick={() => { selectDirectory(project.host, project.path); closeMenu(); }}
                  >
                    <FolderIcon size={15} />
                    <span className="project-menu__name">{leaf(project.path)}</span>
                    {remote && project.host.id !== hostId ? (
                      <span className="project-menu__host-tag">{project.host.displayName}</span>
                    ) : null}
                    {selected ? <span className="env-menu__check" aria-hidden="true">✓</span> : null}
                  </button>
                  {remote ? editHostButton(project.host, "project-menu__gear") : null}
                </div>
              );
            })}
          </div>
          <hr className="fast-composer-popover__sep" />
        </>
      ) : null}
      <button type="button" role="menuitem" className="project-menu__item"
        onClick={() => { closeMenu(); setCreateProjectOpen(true); }}>
        <FolderPlusIcon size={15} />
        <span className="project-menu__name">{t.newProject}</span>
      </button>
      <hr className="fast-composer-popover__sep" />
      <button type="button" role="menuitemradio" aria-checked={!directory} className="project-menu__item"
        onClick={() => { setDirectory(undefined); closeMenu(); }}>
        <FolderOffIcon size={15} />
        <span className="project-menu__name">{t.noProject}</span>
        {!directory ? <span className="env-menu__check" aria-hidden="true">✓</span> : null}
      </button>
    </ComposerPopover>
  ) : null;

  const checkoutMenu = panel === "checkout" && showCheckoutTrigger ? (
    <ComposerPopover panel="checkout" label={t.strategy}>
      {menu !== "checkout" ? (
        <button type="button" className="new-session__option" onClick={() => setMenu("checkout")}>
          <ChevronLeftIcon />{t.back}
        </button>
      ) : null}
      {menu === "branch" && repository && newWorktree ? (
        <div role="menu" aria-label={t.baseBranch}>
          <StartFromMenu language={language} branches={repository.branches ?? []} currentBranch={currentBranch} start={start}
            onPick={(next) => { setStart(next); setMenu("checkout"); }} />
        </div>
      ) : menu === "worktree" && newWorktree ? (
        <div role="dialog" aria-label={t.checkoutWorktree}>
          <WorktreeNameMenu language={language} taskName={taskName} branchName={branchName} onTaskName={setTaskName}
            onBranchName={setBranchName} settings={worktreeSettings} runSetup={runSetup} onRunSetup={setRunSetup}
            afterStartAgent={hasFirstMessage ? afterStartAgent : undefined} onDone={closeMenu} />
        </div>
      ) : repository || gitCheckFailed ? (
        <div role="menu" aria-label={zh ? "检出" : "Checkout"}>
          <div className="fast-composer-popover__section">{t.strategy}</div>
          {gitCheckFailed ? (
            <>
              <MenuItem onSelect={() => { setError(""); setGitInspectNonce((n) => n + 1); }} sub={directory}>
                {zh ? "重新检测 Git" : "Retry Git check"}
              </MenuItem>
              <MenuItem onSelect={() => chooseCheckout("current")} sub={zh ? "跳过 Worktree 隔离，直接在原目录启动" : "Bypass worktree isolation and start in the directory"}>
                {t.checkoutCurrent}
              </MenuItem>
            </>
          ) : (
            <>
              {repoSettingsFailed ? (
                <MenuItem onSelect={() => { setError(""); setRepoSettingsNonce((n) => n + 1); }} sub={directory}>
                  {zh ? "重新读取 worktree 设置" : "Retry worktree settings"}
                </MenuItem>
              ) : null}
              <MenuItem checked={!newWorktree} onSelect={() => chooseCheckout("current")}
                sub={`${t.branchTitle} · ${currentBranch ?? repository?.commits[0]?.shortHash ?? "HEAD"}`}>
                {t.checkoutCurrent}
              </MenuItem>
              <MenuItem checked={newWorktree} onSelect={() => chooseCheckout("worktree")} sub={t.worktreeSub(baseBranch)}>
                {t.checkoutWorktree}
              </MenuItem>
              {newWorktree ? (
                <>
                  <button type="button" className="new-session__option" title={`${t.baseBranch}: ${baseBranch}`}
                    aria-label={`${t.baseBranch}: ${baseBranch}`} onClick={() => setMenu("branch")}>
                    <WorktreeBoardIcon size={14} />
                    <span className="new-session__mono">{baseBranch}</span>
                    <ChevronIcon size={12} />
                  </button>
                  <button type="button" className={`new-session__option${planned.error ? " is-invalid" : ""}`} title={planned.branch}
                    aria-label={`${zh ? "新分支" : "New branch"}: ${planned.branch}`} onClick={() => setMenu("worktree")}>
                    <span className="new-session__mono">{planned.branch}</span>
                    <ChevronIcon size={12} />
                  </button>
                  {settingsSummary ? <div className="new-session__menu-note">{settingsSummary}</div> : null}
                </>
              ) : null}
            </>
          )}
        </div>
      ) : (
        <div className="new-session__menu-note">{strategyLabel}</div>
      )}
    </ComposerPopover>
  ) : null;

  const statusBadge = (candidate: HostSnapshot) => (
    <span className={`new-session__status new-session__status--${candidate.host.autoConnect === false ? "disconnected" : candidate.runtimeState}`}>
      {statusLabel(candidate)}
    </span>
  );
  const hostMenu = panel === "host" ? (
    <ComposerPopover panel="host" label={t.connectTo} extraClassName="fast-composer-popover--env">
      <div className="env-menu">
        <button
          type="button"
          role="menuitemradio"
          aria-checked={!cloudTarget && localHost}
          className="env-menu__row"
          onMouseEnter={() => setEnvSubmenu(null)}
          onClick={() => chooseHost(localRecord)}
        >
          <span className="env-menu__icon"><LaptopIcon size={17} /></span>
          <span className="env-menu__text">
            <span className="env-menu__title">{t.computer}</span>
            <span className="env-menu__sub">{t.runOnLocal}</span>
          </span>
          {!cloudTarget && localHost ? <span className="env-menu__check" aria-hidden="true">✓</span> : null}
        </button>
        <div className="env-menu__submenu-wrap" onMouseEnter={() => setEnvSubmenu("cloud")}>
          <button
            type="button"
            role="menuitem"
            aria-haspopup="menu"
            aria-expanded={envSubmenu === "cloud"}
            className="env-menu__row"
            onClick={(event) => setEnvSubmenu((cur) => (event.detail > 0 ? "cloud" : cur === "cloud" ? null : "cloud"))}
          >
            <span className="env-menu__icon"><CloudIcon size={17} /></span>
            <span className="env-menu__text">
              <span className="env-menu__title">{t.cloud}</span>
              <span className="env-menu__sub">{t.runInCloud}</span>
            </span>
            {cloudTarget ? <span className="env-menu__check" aria-hidden="true">✓</span> : null}
            <span className="env-menu__arrow"><ChevronIcon size={13} /></span>
          </button>
          {envSubmenu === "cloud" ? (
            <EnvSubmenu label={t.cloud}>
              {cloudTargets.map((target) => (
                <MenuItem key={target} checked={cloudTarget === target} onSelect={() => {
                  setCloudTarget(target);
                  setError("");
                  closeMenu();
                }} trailing={<span className="fast-composer-popover__badge">{t.comingSoon}</span>}>
                  <CloudIcon size={14} />{target} {t.cloud}
                </MenuItem>
              ))}
            </EnvSubmenu>
          ) : null}
        </div>
        <hr className="fast-composer-popover__sep" />
        <div className="env-menu__submenu-wrap" onMouseEnter={() => setEnvSubmenu("ssh")}>
          <button
            type="button"
            role="menuitem"
            aria-haspopup="menu"
            aria-expanded={envSubmenu === "ssh"}
            className="env-menu__row"
            onClick={(event) => setEnvSubmenu((cur) => (event.detail > 0 ? "ssh" : cur === "ssh" ? null : "ssh"))}
          >
            <span className="env-menu__icon"><TerminalIcon size={16} /></span>
            <span className="env-menu__text"><span className="env-menu__title">{t.sshHosts}</span></span>
            {!cloudTarget && !localHost && host ? <span className="env-menu__check" aria-hidden="true">✓</span> : null}
            <span className="env-menu__arrow"><ChevronIcon size={13} /></span>
          </button>
          {envSubmenu === "ssh" ? (
            <EnvSubmenu label={t.sshHosts}>
              {serverEntriesAll.length === 0 ? <div className="new-session__menu-note">{t.noServers}</div> : null}
              {serverEntriesAll.map((candidate) => (
                <div key={candidate.host.id} className="env-menu__host-row">
                  <MenuItem checked={!cloudTarget && candidate.host.id === hostId} onSelect={() => chooseHost(candidate.host)}
                    sub={`${candidate.host.username}@${candidate.host.address}`} trailing={statusBadge(candidate)}>
                    <ServerIcon size={14} />
                    <span className="env-menu__host-name" title={candidate.host.displayName}>{candidate.host.displayName}</span>
                  </MenuItem>
                  {editHostButton(candidate.host, "fast-composer-icon-btn")}
                </div>
              ))}
              <hr className="fast-composer-popover__sep" />
              <MenuItem disabled={!onAddHost} onSelect={() => { closeMenu(); onAddHost?.(); }}>
                <PlusIcon size={13} />{t.addHost}
              </MenuItem>
            </EnvSubmenu>
          ) : null}
        </div>
      </div>
    </ComposerPopover>
  ) : null;

  const agentMenu = panel === "agent" ? (
    <ComposerPopover panel="agent" label="Agent" alignRight up>
      <NewSessionAgentMenu
        t={t}
        agent={agent}
        hostName={targetLabel}
        detection={hostDetection}
        catalogProviders={catalogProviders}
        builtinModels={namedModels}
        modelsLoading={modelsLoading}
        launchDefaults={launchDefaults}
        customAgents={customAgents}
        model={model}
        efforts={supportedEfforts}
        shownEffort={shownEffort}
        onAgent={chooseAgent}
        onModel={(next) => {
          touched.current = true;
          if (!isTerminalAgentId(agent)) return;
          setModels((current) => ({ ...current, [agent]: next }));
          if (effort !== "auto" && !effortsFor(next).includes(effort)) {
            setAgentEfforts((current) => ({ ...current, [agent]: "auto" }));
          }
        }}
        onEffort={(next) => {
          touched.current = true;
          if (isTerminalAgentId(agent)) setAgentEfforts((current) => ({ ...current, [agent]: next }));
        }}
        onRefresh={() => {
          refreshModels();
          if (hostId) detect(hostId, true);
          else void run("detect", async () => {
            if (await ensureLocalHost()) setMenu("agent");
          });
        }}
        onOpenGuide={onOpenExternal}
      />
    </ComposerPopover>
  ) : null;

  const permissionMenu = panel === "permission" && spec ? (
    <ComposerPopover panel="permission" label={t.permission} up>
      <div className="fast-composer-popover__section">{t.permission}</div>
      {permissions.map((value) => (
        <MenuItem key={value} checked={shownPermission === value} icon={<PermissionIcon value={value} />} sub={permissionSub(value)} onSelect={() => {
          touched.current = true;
          setPermission(value);
          closeMenu();
        }}>
          {t.permissions[value]}
        </MenuItem>
      ))}
    </ComposerPopover>
  ) : null;

  const optionsMenu = panel === "attach" ? (
    <ComposerPopover panel="attach" label={t.sessionOptions} up>
      <label>
        <span className="fast-composer-popover__section">{t.name}</span>
        <input
          className="new-session__menu-input"
          maxLength={64}
          value={name}
          placeholder={t.nameAuto}
          aria-invalid={!nameValid}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing && !event.metaKey && !event.ctrlKey) {
              event.preventDefault();
              closeMenu();
              textRef.current?.focus();
            }
          }}
        />
      </label>
      <div className={`new-session__menu-note${nameValid ? "" : " new-session__menu-note--error"}`}>{t.nameHint}</div>
      {!cloudTarget ? (
        <MenuItem disabled={!nameValid} onSelect={() => { closeMenu(); openTerminal(); }}>
          <TerminalPromptIcon size={14} />{t.openTerminal}
        </MenuItem>
      ) : null}
      {attachmentList}
    </ComposerPopover>
  ) : null;

  const triggerProps = (target: Panel) => ({
    type: "button" as const,
    "aria-haspopup": "menu" as const,
    "aria-expanded": panel === target,
    disabled: busy || Boolean(cloudTarget && target !== "host" && target !== "attach"),
    onClick: () => toggle(target),
  });
  const chevron = <ChevronIcon open size={12} className="fast-composer-trigger__chevron" />;

  return (
    <section className="new-session new-session--composer" aria-label={t.title} ref={rootRef}>
      <header className="new-session__bar">
        <span className="new-session__grow" />
        {clearDraftButton}
        {!hideClose ? (
          <button type="button" className="new-session__close" disabled={busy} onClick={onClose} aria-label={t.close} title={t.close}>
            <CloseIcon size={15} />
          </button>
        ) : null}
      </header>
      <div className="fast-composer">
        <div className="fast-composer__inner" style={{ position: "relative" }}>
          <div className="fast-composer__hero">
            <div className="fast-composer__agent-mark" data-agent={agent} aria-hidden="true">
              <AgentGlyph agent={agent === "shell" ? "terminal" : agent} size="lg" showTitle={false} />
            </div>
            <h1 className="fast-composer__heading">{t.heading}</h1>
          </div>
          <form onSubmit={(event) => { event.preventDefault(); submit(); }}>
            <div className="fast-composer-shell">
              <div className="fast-composer-body">
                {agent !== "shell" && images.length > 0 ? (
                  <div className="new-session__images-wrap">
                    <div className="new-session__images-meta">
                      <span className="new-session__images-count">{t.imageCount(images.length)}</span>
                    </div>
                    <div className="new-session__images">
                      {images.map((image, index) => (
                        <span key={image.key} className="new-session__image">
                          <button
                            type="button"
                            className="new-session__image-preview"
                            aria-label={`${t.previewImage}: ${image.name || t.image}`}
                            title={t.previewImage}
                            onClick={() => setPreviewIndex(index)}
                          >
                            <img src={image.preview} alt={image.name || t.image} />
                          </button>
                          <button
                            type="button"
                            className="new-session__image-remove"
                            disabled={busy}
                            aria-label={t.removeImage}
                            title={t.removeImage}
                            onClick={() => dropImages((candidate) => candidate.key !== image.key)}
                          >
                            ×
                          </button>
                        </span>
                      ))}
                    </div>
                  </div>
                ) : null}
                {visible && agent !== "shell" && previewIndex !== null && images.length > 0 ? (
                  <ImageLightbox
                    images={images.map((image) => ({ src: image.preview, name: image.name || t.image, alt: image.name || t.image }))}
                    index={previewIndex}
                    language={language}
                    onIndexChange={setPreviewIndex}
                    onClose={() => setPreviewIndex(null)}
                  />
                ) : null}
                <textarea
                  ref={textRef}
                  className="fast-composer-card__input"
                  rows={3}
                  aria-label={agent === "shell" ? t.placeholderShell : t.placeholderAgent(agentName)}
                  placeholder={agent === "shell" ? t.placeholderShell : t.placeholder}
                  value={prompt}
                  disabled={busy}
                  onChange={(event) => setPrompt(event.target.value)}
                  onPaste={handlePromptPaste}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.metaKey
                      || event.nativeEvent.isComposing || event.keyCode === 229) return;
                    event.preventDefault();
                    if (hasFirstMessage || (agent !== "shell" && pendingPastesRef.current.size)) submit(true);
                  }}
                />
                {validationError || error ? <p className="fast-composer-error" role="alert">{validationError || error}</p> : null}
              </div>
              <div className="fast-composer-toolbar">
                <div className="fast-composer-toolbar__left">
                  <div className="new-session__anchor" data-ns-menu="attach">
                    <button {...triggerProps("attach")} className="fast-composer-icon-btn" aria-label={t.sessionOptions}
                      title={host && !cloudTarget ? t.attachTitle(host.displayName) : t.sessionOptions}>
                      <PlusIcon size={16} />
                      {!cloudTarget && attachable?.length ? (
                        <span className="fast-composer-popover__badge" style={{ position: "absolute", top: -3, right: -5 }}>
                          {attachable.length}
                        </span>
                      ) : null}
                    </button>
                  </div>
                  {spec && !cloudTarget ? (
                    <div className="new-session__anchor" data-ns-menu="permission">
                      <button {...triggerProps("permission")} className="fast-composer-trigger"
                        aria-label={`${t.permission} · ${t.permissions[shownPermission]}`} title={permissionSub(shownPermission)}>
                        <PermissionIcon value={shownPermission} />
                        <span>{t.permissions[shownPermission]}</span>
                        {chevron}
                      </button>
                    </div>
                  ) : null}
                </div>
                <div className="fast-composer-toolbar__right">
                  <div className="new-session__anchor" data-ns-menu="agent" style={{ minWidth: 0 }}>
                    <button {...triggerProps("agent")} className="fast-composer-trigger" style={{ minWidth: 0 }}
                      aria-label={zh ? "Agent、模型与思考深度" : "Agent, model and thinking"}
                      title={cloudTarget ? t.comingSoon : [agentName, agentSummary, customProtocolTag].filter(Boolean).join(" · ")}>
                      {cloudTarget ? <><CloudIcon />{cloudTarget} · {t.comingSoon}</> : (
                        <>
                          <AgentMark agent={agent} />
                          <span className="new-session__path">{agentName}</span>
                          {customProtocolTag ? <span className="new-session__tag">{customProtocolTag}</span> : null}
                          {agentSummary ? <span className="new-session__path" style={{ whiteSpace: "nowrap" }}>· {agentSummary}</span> : null}
                        </>
                      )}
                      {chevron}
                    </button>
                  </div>
                  <button type="submit" className="fast-composer-card__send" data-testid="new-session-submit" data-agent={agent} aria-label={t.start} title={t.start}
                    disabled={busy || Boolean(validationError)}>
                    {pending === "start" ? <span className="new-session__spinner" aria-label={t.starting} /> : <ArrowUpIcon size={16} />}
                  </button>
                </div>
              </div>
            </div>
            <div className="fast-composer-footer">
              <div className="fast-composer-footer__left">
                <div className="new-session__anchor" data-ns-menu="host">
                  <button {...triggerProps("host")} className="fast-composer-trigger fast-composer-trigger--footer" title={cloudTarget ? t.comingSoon : t.connectTo}>
                    {cloudTarget ? <CloudIcon /> : localHost ? <LaptopIcon size={14} /> : <ServerIcon size={14} />}
                    <span className="new-session__path">{targetLabel}</span>
                    {!cloudTarget && entry && entry.runtimeState !== "online" ? (
                      <span className={`new-session__dot new-session__dot--${entry.runtimeState}`} title={statusLabel(entry)} />
                    ) : null}
                    {chevron}
                  </button>
                </div>
                <div className="new-session__anchor" data-ns-menu="project">
                  <button {...triggerProps("project")} className="fast-composer-trigger fast-composer-trigger--footer new-session__project"
                    title={cloudTarget ? t.comingSoon : directory ? `${host?.displayName ?? t.computer}:${directory}` : t.selectProject}>
                    <FolderIcon size={14} />
                    <span className="new-session__path">{projectLabel}</span>
                    {chevron}
                  </button>
                </div>
                {showCheckoutTrigger ? (
                  <div className="new-session__anchor" data-ns-menu="checkout">
                    <button {...triggerProps("checkout")} className="fast-composer-trigger fast-composer-trigger--footer" title={t.strategy}>
                      <WorktreeBoardIcon size={14} />
                      <span className="new-session__path">{strategyLabel}</span>
                      {chevron}
                    </button>
                  </div>
                ) : null}
                {context?.initialWorktreeStatusLabel ? (
                  <span className="new-session__tag" data-testid="new-session-target-column">
                    {language === "zh-CN" ? "目标列" : "Column"} · {context.initialWorktreeStatusLabel}
                  </span>
                ) : null}
              </div>
              <ComposerIdleScene eligible={visible && !busy && !hasFirstMessage && panel === null} />
            </div>
          </form>
          {/* Commit and model pickers have their own forms. Keep their submits separate. */}
          {hostMenu}
          {projectMenu}
          {checkoutMenu}
          {optionsMenu}
          {agentMenu}
          {permissionMenu}
        </div>
      </div>
      <CreateProjectModal
        open={createProjectOpen}
        language={language}
        initialTab={localHost || !serverEntriesAll.length ? "local" : "remote"}
        remoteHosts={serverEntriesAll}
        initialHostId={!localHost ? hostId : undefined}
        onPickLocalFolder={pickLocalDirectory}
        onListRemoteDirectory={onListDirectory}
        onSelectRemoteFolder={selectDirectory}
        onAddHost={onAddHost}
        onClose={closeProjectDialog}
        onSkip={closeProjectDialog}
      />
    </section>
  );
}

// The scrolling workspace can clip a flyout even when the window has room for it.
function EnvSubmenu({ label, children }: { label: string; children: ReactNode }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const submenu = ref.current;
    const row = submenu?.parentElement;
    const popover = row?.closest<HTMLElement>(".fast-composer-popover--env");
    const stage = popover?.closest(".fast-composer");
    if (!submenu || !row || !popover || !stage) return;
    let width = 0;
    const position = (): void => {
      if (submenu.classList.contains("env-menu__submenu")) width = submenu.offsetWidth;
      const bounds = stage.getBoundingClientRect();
      const rect = row.getBoundingClientRect();
      const right = Math.min(bounds.right || window.innerWidth, window.innerWidth);
      const flip = rect.right + 6 + width > right;
      const inline = flip && rect.left - 6 - width < Math.max(0, bounds.left);
      submenu.classList.toggle("env-menu__submenu", !inline);
      submenu.classList.toggle("env-menu__submenu--left", flip && !inline);
      submenu.classList.toggle("env-menu__submenu-inline", inline);
      popover.style.overflowY = inline ? "auto" : "";
      const bottom = Math.min(bounds.bottom || window.innerHeight, window.innerHeight);
      const top = Math.max(bounds.top, Math.min(rect.top - 6, bottom - submenu.offsetHeight - 6));
      submenu.style.top = inline ? "" : `${top - rect.top}px`;
    };
    position();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(position);
    observer?.observe(stage);
    observer?.observe(submenu);
    stage.addEventListener("scroll", position);
    window.addEventListener("resize", position);
    return () => {
      observer?.disconnect();
      stage.removeEventListener("scroll", position);
      window.removeEventListener("resize", position);
      popover.style.overflowY = "";
    };
  }, []);
  return <div ref={ref} className="env-menu__submenu" role="menu" aria-label={label}>{children}</div>;
}

// A centered composer often has more room above its triggers. Keep every row reachable
// inside the scrolling stage, including when the sidebar narrows the workspace.
function ComposerPopover({ panel, label, alignRight, up, extraClassName, children }: {
  panel: Panel;
  label: string;
  alignRight?: boolean;
  up?: boolean;
  extraClassName?: string;
  children: ReactNode;
}): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const popover = ref.current;
    const inner = popover?.parentElement;
    const anchor = inner?.querySelector(`.new-session__anchor[data-ns-menu="${panel}"]`);
    const stage = inner?.closest(".fast-composer");
    if (!popover || !inner || !anchor || !stage) return;
    const minWidth = getComputedStyle(popover).minWidth || "280px";
    const position = (): void => {
      const bounds = stage.getBoundingClientRect();
      const origin = inner.getBoundingClientRect();
      const rect = anchor.getBoundingClientRect();
      if (!bounds.width || !bounds.height) return;
      const above = rect.top - bounds.top - 12;
      const below = bounds.bottom - rect.bottom - 12;
      const opensUp = up ? above >= 400 || above > below : below < 400 && above > below;
      popover.style.top = opensUp ? "auto" : `${rect.bottom - origin.top + 6}px`;
      popover.style.bottom = opensUp ? `${origin.bottom - rect.top + 6}px` : "auto";
      popover.style.maxHeight = `${Math.min(400, Math.max(0, opensUp ? above : below))}px`;
      popover.style.minWidth = `min(${minWidth}, ${bounds.width - 12}px)`;
      popover.style.maxWidth = `${bounds.width - 12}px`;
      const width = popover.offsetWidth;
      const left = Math.max(bounds.left + 6, Math.min(alignRight ? rect.right - width : rect.left, bounds.right - width - 6));
      popover.style.left = `${left - origin.left}px`;
      popover.style.right = "auto";
    };
    position();
    // The popover follows the form in DOM order, so tabbing from its trigger would skip it.
    if (anchor.contains(document.activeElement)) {
      popover.querySelector<HTMLElement>('button:not(:disabled, [aria-disabled="true"]), input')?.focus({ preventScroll: true });
    }
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(position);
    observer?.observe(stage);
    observer?.observe(inner);
    observer?.observe(anchor);
    observer?.observe(popover);
    stage.addEventListener("scroll", position);
    return () => {
      observer?.disconnect();
      stage.removeEventListener("scroll", position);
    };
  }, [panel, alignRight, up]);
  const className = [
    "new-session__menu fast-composer-popover",
    panel !== "host" && panel !== "project" && "new-session__menu--wide",
    alignRight && "fast-composer-popover--right",
    up && "fast-composer-popover--up",
    extraClassName,
  ].filter(Boolean).join(" ");
  return (
    <div ref={ref} data-ns-menu={panel} className={className} role="menu" aria-label={label}>
      {children}
    </div>
  );
}

function ChevronLeftIcon(): React.JSX.Element {
  return (
    <svg className="new-session__icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M15 6l-6 6 6 6" />
    </svg>
  );
}
