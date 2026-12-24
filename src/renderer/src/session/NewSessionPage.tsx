import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type ReactNode } from "react";
import { listedInHub } from "./folders";
import { botChannels, type BrainModelOption } from "../../../shared/bot-contracts";
import { agentPermissions, isTerminalAgentId, terminalAgent, terminalAgents, type TerminalAgentId } from "../../../shared/agent-catalog";
import { agentCatalogChannels, isAgentModelId, resolveAgentPermission, type AgentDetection, type AgentLaunchDefaults } from "../../../shared/agent-launch-defaults";
import {
  ipcChannels,
  type ClipboardImageData,
  type HostRecord,
  type HostSnapshot,
  type Language,
  type NewSessionAgent,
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
import { AgentMark, MenuItem } from "./new-session-menu";
import { ImageLightbox } from "../components/ImageLightbox";
import { createNewSessionDraftStore, hasNewSessionDraft, useNewSessionDraftField, type NewSessionDraftStore, type PastedImage } from "./new-session-draft";
import "./new-session.css";

/** Where the page opens: a host, and a directory on it (a project). */
export interface NewSessionContext {
  hostId?: string;
  directory?: string;
  /** Opened from an existing worktree row: default to starting directly inside that worktree. */
  fromWorktree?: boolean;
  /** Opened from a "New worktree" entry point: default to creating a new worktree regardless of settings. */
  forceWorktree?: boolean;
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
  language: Language;
  /** False while another top-level page (Tasks, Search, Bot, Plugin) hides the workspace. */
  visible?: boolean;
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
  /** Claude Code's and Codex's models as their CLIs on this Mac list them. */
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


type Menu = "project" | "agent" | "host" | "dir" | "checkout" | "branch" | "worktree" | "keeper" | "permission" | "name";
type Effort = "auto" | NewSessionEffort;

const SESSION_NAME = /^[\p{L}\p{N}\p{M}_-]{1,64}$/u;
const PREFERENCES_KEY = "moshi-hub.new-session.v1";
const RECENT_KEY = "moshi-hub.new-session.recent-directories";
const RECENT_LIMIT = 8;
const EFFORTS: readonly Effort[] = ["auto", "low", "medium", "high", "xhigh", "max"];
const PERMISSIONS: readonly NewSessionPermission[] = ["default", "read-only", "auto", "full"];
const IMAGE_TYPES = /^image\/(?:png|jpeg|gif|webp)$/u;
const MAX_IMAGES = MAX_ATTACHED_IMAGES;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

const copy = {
  "zh-CN": {
    title: "新建会话",
    close: "关闭（Esc）",
    headingIn: ["在", "里做什么？"],
    headingNone: "新会话里做什么？",
    noProject: "或者不选项目直接开始",
    pickProject: "或者选一个项目",
    projects: "项目",
    placeholderAgent: (agent: string) => `说说要做什么，会作为第一条消息发给 ${agent}`,
    placeholderShell: "打开后先运行的命令（可选）",
    start: "开始（⌘↩）",
    openTerminal: "打开终端（⌘↩）",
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
    efforts: { auto: "自动", low: "低", medium: "中", high: "高", xhigh: "很高", max: "最高" } as Record<Effort, string>,
    connectTo: "连接到",
    addHost: "添加 SSH 主机…",
    noHosts: "还没有主机，先添加一台。",
    status: { online: "已连接", syncing: "连接中", connecting: "连接中", offline: "离线", disconnected: "已断开" } as Record<string, string>,
    home: "主目录",
    recent: "最近",
    browse: "浏览…",
    up: "上一级",
    go: "前往",
    chooseThis: "选这个目录",
    loading: "正在读取…",
    noFolders: "没有子目录",
    pathPlaceholder: "主机上的绝对路径",
    checkoutCurrent: "当前目录",
    checkoutWorktree: "新 worktree",
    worktreeSub: (branch: string) => `从 ${branch} 开新分支 moshi/…，原目录和未提交的改动不受影响`,
    branchTitle: "当前分支",
    baseBranch: "新分支从这里开始",
    keeperNames: { tmux: "tmux", daemon: "后台进程" },
    followsHost: "跟随主机",
    keeperNote: (host: string) => `新会话按 ${host} 的设置保留。这一版只能跟随主机；要改，去编辑主机。`,
    keeperSub: { tmux: "留在主机的 tmux 里，系统终端也能 attach", daemon: "由 ELO 后台进程保留，不需要 tmux" },
    editHost: "编辑主机…",
    permissions: { default: "默认", "read-only": "只读", auto: "Auto", full: "完全访问" } as Record<NewSessionPermission, string>,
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
    skipTmux: "跳过 tmux，直接打开终端",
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
    headingIn: ["What should we do in", "?"],
    headingNone: "What should the new session do?",
    noProject: "Or start without a project",
    pickProject: "Or pick a project",
    projects: "Projects",
    placeholderAgent: (agent: string) => `Describe the task; it goes to ${agent} as the first message`,
    placeholderShell: "A command to run first (optional)",
    start: "Start (⌘↩)",
    openTerminal: "Open terminal (⌘↩)",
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
    addHost: "Add SSH host…",
    noHosts: "No hosts yet. Add one first.",
    status: { online: "Connected", syncing: "Connecting", connecting: "Connecting", offline: "Offline", disconnected: "Disconnected" } as Record<string, string>,
    home: "Home folder",
    recent: "Recent",
    browse: "Browse…",
    up: "Up",
    go: "Go",
    chooseThis: "Use this folder",
    loading: "Loading…",
    noFolders: "No subfolders",
    pathPlaceholder: "Absolute path on the host",
    checkoutCurrent: "Current checkout",
    checkoutWorktree: "New worktree",
    worktreeSub: (branch: string) => `A new branch moshi/… from ${branch}; the checkout and its uncommitted changes stay as they are`,
    branchTitle: "Current branch",
    baseBranch: "Start the new branch from",
    keeperNames: { tmux: "tmux", daemon: "Background process" },
    followsHost: "Host default",
    keeperNote: (host: string) => `New sessions are kept as ${host} is set to. This version always follows the host; edit the host to change it.`,
    keeperSub: { tmux: "Kept in the host's tmux; a system terminal can attach too", daemon: "Kept by ELO's background process; no tmux needed" },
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
    skipTmux: "Skip tmux, open a plain terminal",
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
  agent: SelectableSessionAgent;
  /** The last model picked per Agent; "" the CLI's own default. */
  models: Partial<Record<TerminalAgentId, string>>;
  effort: Effort;
  permission: NewSessionPermission;
}

function readPreferences(): Preferences {
  const fallback: Preferences = { agent: "claude", models: {}, effort: "auto", permission: "default" };
  try {
    const stored = JSON.parse(window.localStorage.getItem(PREFERENCES_KEY) ?? "null") as Partial<Preferences> | null;
    if (!stored || typeof stored !== "object") return fallback;
    return {
      agent: stored.agent === "shell" || isTerminalAgentId(stored.agent) || isCustomSessionAgent(stored.agent) ? stored.agent : "claude",
      models: stored.models && typeof stored.models === "object"
        ? Object.fromEntries(Object.entries(stored.models).filter(([id, value]) => isTerminalAgentId(id) && typeof value === "string"))
        : {},
      effort: EFFORTS.includes(stored.effort as Effort) ? stored.effort as Effort : "auto",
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

function readRecent(): Record<string, string[]> {
  try {
    const stored = JSON.parse(window.localStorage.getItem(RECENT_KEY) ?? "null") as unknown;
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {};
    return Object.fromEntries(Object.entries(stored as Record<string, unknown>)
      .map(([hostId, list]) => [hostId, Array.isArray(list) ? list.filter((item): item is string => typeof item === "string" && item.startsWith("/")) : []]));
  } catch {
    return {};
  }
}

function rememberDirectory(hostId: string, directory: string): void {
  try {
    const recent = readRecent();
    recent[hostId] = [directory, ...(recent[hostId] ?? []).filter((item) => item !== directory)].slice(0, RECENT_LIMIT);
    window.localStorage.setItem(RECENT_KEY, JSON.stringify(recent));
  } catch {
    // Only a convenience.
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
  language,
  visible = true,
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
  const [recent, setRecent] = useState(readRecent);
  const [localDraftStore] = useState(() => createNewSessionDraftStore());
  const draftStore = providedDraftStore ?? localDraftStore;
  const initial = useMemo(() => {
    const known = (hostId: string | undefined) => hostId && hosts.some((entry) => entry.host.id === hostId) ? hostId : undefined;
    const fromContext = known(context?.hostId);
    if (fromContext) return { hostId: fromContext, directory: context?.directory };
    if (context?.directory === undefined) {
      const fromSession = known(currentSession?.hostId);
      if (fromSession) return { hostId: fromSession, directory: currentSession?.cwd?.startsWith("/") ? currentSession.cwd : undefined };
    }
    const first = hosts.find((entry) => entry.runtimeState === "online") ?? hosts[0];
    return { hostId: first?.host.id, directory: undefined };
    // Only where the page opened: later host list updates do not move the choice.
  }, [context?.hostId, context?.directory]);
  const [hostId, setHostId] = useNewSessionDraftField(draftStore, "hostId");
  const [directory, setDirectory] = useNewSessionDraftField(draftStore, "directory");
  const initialTargetRef = useRef(initial);
  useEffect(() => {
    if (!draftStore.getSnapshot().initialized || initialTargetRef.current !== initial) {
      draftStore.update({ hostId: initial.hostId, directory: initial.directory, initialized: true });
      initialTargetRef.current = initial;
    }
  }, [draftStore, initial]);
  const preferences = useMemo(readPreferences, []);
  const [agent, setAgent] = useState<SelectableSessionAgent>(preferences.agent);
  const [models, setModels] = useState(preferences.models);
  const [effort, setEffort] = useState<Effort>(preferences.effort);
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
  const hostIdRef = useRef(hostId);
  hostIdRef.current = hostId;
  const pickingLocalDirectoryRef = useRef(false);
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
  const [pending, setPending] = useState<string>();
  const [error, setError] = useState("");
  const [modelOptions, setModelOptions] = useState<BrainModelOption[]>([]);
  const [git, setGit] = useState<{ key: string; status?: RemoteGitStatus; loading: boolean; failed?: boolean }>();
  const [gitInspectNonce, setGitInspectNonce] = useState(0);
  const [attachOpen, setAttachOpen] = useState(false);
  const [listed, setListed] = useState<{ hostId: string; sessions?: TmuxSessionInfo[]; error?: string }>();
  const [browse, setBrowse] = useState<{ path?: string; listing?: RemoteDirectoryListing; loading: boolean; error?: string; typed: string }>();
  const [detection, setDetection] = useState<{ hostId: string; loading: boolean; result?: AgentDetection }>();
  const [launchDefaults, setLaunchDefaults] = useState<AgentLaunchDefaults>();
  const [customAgents, setCustomAgents] = useState<CustomAgentDto[]>([]);
  /** Set once the user changes an Agent choice here, so defaults arriving late do not undo it. */
  const touched = useRef(false);
  /** The gitKey for which the user manually picked checkout, so late-arriving repo settings never overwrite it. */
  const checkoutTouchedForKey = useRef<string | undefined>(undefined);

  const entry = hosts.find((candidate) => candidate.host.id === hostId);
  const host = entry?.host;
  // A host that went away (deleted) falls back to another one.
  useEffect(() => {
    const chosen = draftStore.getSnapshot().hostId;
    if (chosen && hosts.some((candidate) => candidate.host.id === chosen)) return;
    const next = hosts.find((candidate) => candidate.runtimeState === "online") ?? hosts[0];
    setHostId(next?.host.id);
    setDirectory(undefined);
  }, [hostId, hosts]);

  const keeper = host ? hostSessionKeeper(host, localUser) : "tmux";
  const daemonHost = keeper === "daemon";
  const localHost = Boolean(host && isLocalHost(host, localUser));

  useEffect(() => {
    let active = true;
    void onModelOptions().then((options) => {
      if (active && Array.isArray(options)) setModelOptions(options);
    }).catch(() => undefined);
    return () => {
      active = false;
    };
  }, [onModelOptions]);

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
    writePreferences({ agent, models, effort, permission });
  }, [agent, effort, models, permission]);

  // An Agent's choices start from 设置 › 代理 where it sets them (or global defaultPermission), else from the last pick here.
  const applyDefaults = useCallback((next: SelectableSessionAgent, defaults: AgentLaunchDefaults | undefined): void => {
    if (!isTerminalAgentId(next)) return;
    const saved = defaults?.agents[next];
    if (saved?.model !== undefined) setModels((current) => ({ ...current, [next]: saved.model }));
    if (saved?.effort) setEffort(saved.effort);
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
    textRef.current?.focus();
  }, []);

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
  const localBranches = useMemo(() => (repository?.branches ?? [])
    .filter((ref) => ref.startsWith("refs/heads/"))
    .map((ref) => ref.slice("refs/heads/".length)), [repository]);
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
  const afterStartAgent = agent !== "shell" && terminalAgent(agent)?.prompt === "after-start" && hasFirstMessage ? terminalAgent(agent)!.label : undefined;
  const setupBlocksPrompt = Boolean(newWorktree && worktreeSettings?.setupScript && !worktreeSettings.needsConfirmation && runSetup && afterStartAgent);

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

  const projects = useMemo(() => hosts.flatMap((candidate) =>
    hostDirectories(candidate.host.id, sessions, recent, addedDirectories).map((path) => ({ hostId: candidate.host.id, hostName: candidate.host.displayName, path }))),
  [addedDirectories, hosts, recent, sessions]);
  const directories = useMemo(() => hostId ? hostDirectories(hostId, sessions, recent, addedDirectories) : [], [addedDirectories, hostId, recent, sessions]);

  // Claude's and Codex's models come from this Mac's CLIs. "Default" passes no --model, so the CLI
  // on the session's host uses its own default; explicit settings also keep an unlisted model.
  // Another Agent's model is one of its catalog's or an id the user typed.
  const selectedCustomAgentId = customSessionAgentId(agent);
  const selectedCustomAgent = selectedCustomAgentId
    ? customAgents.find((entry) => entry.id === selectedCustomAgentId)
    : undefined;
  const isCustomAgent = selectedCustomAgentId !== undefined;
  const customProtocolTag = selectedCustomAgent ? customAgentProtocolLabel(selectedCustomAgent.protocol) : undefined;
  const builtin = agent === "claude" || agent === "codex";
  const spec = isTerminalAgentId(agent) ? terminalAgent(agent) : undefined;
  const agentModels = builtin ? modelOptions.filter((option) => option.provider === agent) : [];
  const namedModels = agentModels.filter((option) => option.id);
  const storedModel = isTerminalAgentId(agent) ? models[agent] ?? "" : "";
  const selectedModel = namedModels.find((option) => option.id === storedModel);
  const explicitCustomModel = isTerminalAgentId(agent) && launchDefaults?.agents[agent]?.model === storedModel && isAgentModelId(storedModel);
  const model = builtin ? selectedModel?.id ?? (explicitCustomModel ? storedModel : "") : spec?.modelFlag && isAgentModelId(storedModel) ? storedModel : "";
  const effortSource = selectedModel ?? (!model ? agentModels.find((option) => option.isDefault) : undefined);
  const supportedEfforts: Effort[] = builtin
    ? ["auto", ...(effortSource?.supportedEfforts ?? ["low", "medium", "high"]).filter((value): value is NewSessionEffort => EFFORTS.includes(value as Effort))]
    : spec?.effortFlag ? ["auto", ...(spec.efforts ?? [])] : ["auto"];
  const shownEffort: Effort = supportedEfforts.includes(effort) ? effort : "auto";
  const permissions = spec ? agentPermissions(spec.id) : PERMISSIONS;
  const shownPermission: NewSessionPermission = permissions.includes(permission) ? permission : "default";
  const agentName = agent === "claude"
    ? "Claude"
    : agent === "codex"
      ? "Codex"
      : selectedCustomAgent?.displayName ?? selectedCustomAgentId ?? spec?.label ?? t.shell;
  const modelLabel = (option: BrainModelOption | undefined): string => {
    if (!option || !option.id) return t.defaultModel;
    return option.label.replace(/^Claude\s+/u, "");
  };
  const agentSummary = builtin
    ? `${model && !selectedModel ? model : modelLabel(selectedModel)} · ${t.efforts[shownEffort]}`
    : [spec?.modelFlag ? spec.models?.find((entry) => entry.id === model)?.label ?? (model || t.defaultModel) : "", spec?.effortFlag ? t.efforts[shownEffort] : ""].filter(Boolean).join(" · ");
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
  const toggle = (next: Menu): void => setMenu((current) => current === next ? undefined : next);

  // Esc closes an open menu, then the page; ⌘↩ starts. Keys meant for a dialog, a menu or a field
  // elsewhere (a host dialog opened from here, the sidebar's search) are theirs.
  const submitRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing || event.defaultPrevented) return;
      const root = rootRef.current;
      if (!root) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target && !root.contains(target)
        && target.closest('[role="dialog"], [role="menu"], .dialog-backdrop, input, textarea, select, [contenteditable="true"]')) return;
      if (event.key === "Escape") {
        event.preventDefault();
        if (menu) {
          setMenu(undefined);
          return;
        }
        if (!pending) onClose();
        return;
      }
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        if (previewIndex !== null) return;
        event.preventDefault();
        submitRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [menu, onClose, pending, previewIndex]);

  // A click anywhere but the open menu (or its button) closes it.
  useEffect(() => {
    if (!menu) return;
    const onPointerDown = (event: PointerEvent | MouseEvent): void => {
      const target = event.target as Element | null;
      if (target?.closest?.(`[data-ns-menu="${menu}"]`)) return;
      setMenu(undefined);
    };
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, [menu]);

  const nameValid = !name.trim() || SESSION_NAME.test(name.trim());

  async function run(key: string, action: () => Promise<void>): Promise<void> {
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

  const submit = (): void => {
    if (!host || pending) return;
    if (!nameValid) {
      setError(t.badName);
      return;
    }
    const awaitingDefaultResolution = Boolean(
      directory
      && gitKey
      && !fromContextWorktree
      && !shellDefaultsToCurrent
      && checkoutTouchedForKey.current !== gitKey
      && (git?.key !== gitKey || git.loading || (repository && (repoSettings?.key !== gitKey || repoSettings.loading))),
    );
    const buildAndValidate = (
      effectiveCheckout: "current" | "worktree",
      resolvedSettings: WorktreeRepoSettings | undefined,
      hasRepository: boolean,
      attachedImages: readonly PastedImage[],
    ): StartSessionInput | undefined => {
      const effectiveNewWorktree = hasRepository && effectiveCheckout === "worktree";
      if (effectiveNewWorktree && planned.error) {
        setError(planned.error);
        setMenu("worktree");
        return undefined;
      }
      const blocksAfterStart = agent !== "shell"
        && terminalAgent(agent)?.prompt === "after-start"
        && Boolean(prompt.trim() || attachedImages.length > 0);
      if (Boolean(effectiveNewWorktree && resolvedSettings?.setupScript && !resolvedSettings.needsConfirmation && runSetup && blocksAfterStart)) {
        setError(zh
          ? `${agentName} 要等启动后才能收第一条消息，没法排在这个仓库的设置脚本后面自动发出：请关掉「先运行设置脚本」，或者先不写第一条消息。`
          : `${agentName} takes its first message only once it is up, so it cannot follow this repository's setup script: turn off "Run the setup script first", or leave the first message empty.`);
        setMenu("worktree");
        return undefined;
      }
      return {
        hostId: host.id,
        agent: agent as NewSessionAgent,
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

    const gitInspectFailedError = zh
      ? "没能检查这个目录的 Git 状态，为避免绕过 Worktree 隔离直接修改原目录，请重试，或明确切换到「当前目录」后再启动。"
      : "Could not inspect Git status for this directory. Retry, or explicitly choose Current directory before starting to avoid bypassing worktree isolation.";
    const repoSettingsFailedError = zh
      ? "没能读取这个仓库的 worktree 设置，为避免绕过项目的 Worktree 配置，请重试，或明确选择「当前目录」/「新 worktree」后再启动。"
      : "Could not read this repository's worktree settings. Retry, or explicitly choose Current directory or New worktree before starting.";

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
        rememberDirectory(host.id, directory);
        setRecent(readRecent());
      }
    };
    const hasPendingPastes = agent !== "shell" && pendingPastesRef.current.size > 0;

    if (!awaitingDefaultResolution) {
      if (
        directory
        && gitKey
        && git?.key === gitKey
        && git.failed
        && !fromContextWorktree
        && !shellDefaultsToCurrent
        && checkoutTouchedForKey.current !== gitKey
      ) {
        setError(gitInspectFailedError);
        return;
      }
      if (
        repository
        && gitKey
        && repoSettingsFailed
        && !fromContextWorktree
        && !shellDefaultsToCurrent
        && checkoutTouchedForKey.current !== gitKey
      ) {
        setError(repoSettingsFailedError);
        return;
      }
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

  const chooseHost = (next: HostRecord): void => {
    setMenu(undefined);
    if (next.id === hostId) return;
    setHostId(next.id);
    setDirectory(hostDirectories(next.id, sessions, recent)[0]);
    setAttachOpen(false);
  };

  // Only the latest folder asked for is shown: an earlier answer arriving late is dropped.
  const browseRequest = useRef(0);
  const loadBrowse = (path?: string): void => {
    if (!hostId) return;
    const request = ++browseRequest.current;
    setBrowse((current) => ({ ...current, path, loading: true, error: undefined, typed: path ?? current?.typed ?? "" }));
    void onListDirectory(hostId, path)
      .then((listing) => {
        if (request === browseRequest.current) setBrowse({ path: listing.path, listing, loading: false, typed: listing.path });
      })
      .catch((reason: unknown) => {
        if (request === browseRequest.current) setBrowse((current) => ({ ...current, loading: false, error: message(reason), typed: current?.typed ?? "" }));
      });
  };
  const pickLocalDirectory = async (): Promise<void> => {
    if (!hostId || pickingLocalDirectoryRef.current) return;
    const requestedHostId = hostId;
    pickingLocalDirectoryRef.current = true;
    closeMenu();
    setError("");
    try {
      const chosen = await onPickLocalDirectory(directory);
      if (!mountedRef.current || hostIdRef.current !== requestedHostId) return;
      if (typeof chosen === "string" && chosen.startsWith("/")) {
        setDirectory(chosen.replace(/(.)\/+$/u, "$1"));
      }
    } catch (reason) {
      if (mountedRef.current && hostIdRef.current === requestedHostId) setError(message(reason));
    } finally {
      pickingLocalDirectoryRef.current = false;
    }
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
    if (busy || agent === "shell") return;
    pasteFromClipboardData(event.clipboardData, () => event.preventDefault());
  };
  const windowPasteRef = useRef<(event: globalThis.ClipboardEvent) => void>(() => undefined);
  windowPasteRef.current = (event: globalThis.ClipboardEvent): void => {
    if (!visible || event.defaultPrevented || busy || menu || agent === "shell") return;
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
  const keeperName = (value: "tmux" | "daemon"): string => t.keeperNames[value];

  if (hosts.length === 0) {
    return (
      <section className="new-session" aria-label={t.title} ref={rootRef}>
        <header className="new-session__bar">
          <span>{t.title}</span>
          {clearDraftButton}
          <button type="button" className="new-session__close" onClick={onClose} aria-label={t.close} title={t.close}><CloseIcon /></button>
        </header>
        <div className="new-session__page">
          <h1 className="new-session__heading">{t.headingNone}</h1>
          <p className="new-session__empty">{t.noHosts}</p>
          {onAddHost ? <button type="button" className="new-session__sub" onClick={onAddHost}>{t.addHost}</button> : null}
        </div>
      </section>
    );
  }

  return (
    <section className="new-session" aria-label={t.title} ref={rootRef}>
      <header className="new-session__bar">
        <span>{t.title}</span>
        {clearDraftButton}
        <button type="button" className="new-session__close" onClick={onClose} aria-label={t.close} title={t.close}><CloseIcon /></button>
      </header>
      <div className="new-session__page">
        {directory ? (
          <h1 className="new-session__heading">
            <span>{t.headingIn[0]}</span>
            <span className="new-session__anchor" data-ns-menu="project">
              <button
                type="button"
                className="new-session__project"
                aria-haspopup="menu"
                aria-expanded={menu === "project"}
                title={`${host?.displayName ?? ""}:${directory}`}
                onClick={() => toggle("project")}
              >
                {leaf(directory)}<ChevronDownIcon size={20} />
              </button>
              {menu === "project" ? (
                <div className="new-session__menu new-session__menu--project" role="menu" aria-label={t.projects}>
                  <div className="new-session__menu-heading">{t.projects}</div>
                  {projects.map((project) => (
                    <MenuItem
                      key={`${project.hostId}\0${project.path}`}
                      checked={project.hostId === hostId && project.path === directory}
                      onSelect={() => {
                        setHostId(project.hostId);
                        setDirectory(project.path);
                        closeMenu();
                      }}
                      sub={`${project.hostName}:${project.path}`}
                    >
                      {leaf(project.path)}
                    </MenuItem>
                  ))}
                </div>
              ) : null}
            </span>
            <span>{t.headingIn[1]}</span>
          </h1>
        ) : (
          <h1 className="new-session__heading">{t.headingNone}</h1>
        )}
        {directory ? (
          <button type="button" className="new-session__sub" onClick={() => setDirectory(undefined)}>{t.noProject}</button>
        ) : projects.length > 0 ? (
          <button
            type="button"
            className="new-session__sub"
            onClick={() => {
              const first = projects.find((project) => project.hostId === hostId) ?? projects[0];
              setHostId(first.hostId);
              setDirectory(first.path);
            }}
          >
            {t.pickProject}
          </button>
        ) : <span className="new-session__sub new-session__sub--empty" />}

        <div className="new-session__composer">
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
            aria-label={agent === "shell" ? t.placeholderShell : t.placeholderAgent(agentName)}
            placeholder={agent === "shell" ? t.placeholderShell : t.placeholderAgent(agentName)}
            value={prompt}
            disabled={busy}
            onChange={(event) => setPrompt(event.target.value)}
            onPaste={handlePromptPaste}
          />
          <div className="new-session__composer-bar">
            <span className="new-session__grow" />
            <span className="new-session__anchor" data-ns-menu="agent">
              <button
                type="button"
                className="new-session__agent"
                aria-haspopup="menu"
                aria-expanded={menu === "agent"}
                aria-label={zh ? "Agent、模型与思考深度" : "Agent, model and thinking"}
                onClick={() => toggle("agent")}
              >
                <AgentMark agent={agent as NewSessionAgent} />
                <span>{agentName}</span>
                {customProtocolTag ? <span className="new-session__tag">{customProtocolTag}</span> : null}
                {!isCustomAgent && agent !== "shell" && agentSummary ? <span className="new-session__muted">{agentSummary}</span> : null}
                <ChevronDownIcon size={13} />
              </button>
              {menu === "agent" ? (
                <div className="new-session__menu new-session__menu--up-right new-session__menu--agent" role="menu" aria-label="Agent">
                  <NewSessionAgentMenu
                    t={t}
                    agent={agent}
                    hostName={host?.displayName ?? ""}
                    detection={hostDetection}
                    builtinModels={namedModels}
                    launchDefaults={launchDefaults}
                    customAgents={customAgents}
                    model={model}
                    efforts={supportedEfforts}
                    shownEffort={shownEffort}
                    onAgent={chooseAgent}
                    onModel={(next) => {
                      touched.current = true;
                      if (isTerminalAgentId(agent)) setModels((current) => ({ ...current, [agent]: next }));
                    }}
                    onEffort={(next) => {
                      touched.current = true;
                      setEffort(next);
                    }}
                    onRefresh={() => {
                      if (hostId) detect(hostId, true);
                    }}
                    onOpenGuide={onOpenExternal}
                  />
                </div>
              ) : null}
            </span>
            <button
              type="button"
              className="new-session__send"
              data-testid="new-session-submit"
              aria-label={agent === "shell" ? t.openTerminal : t.start}
              title={agent === "shell" ? t.openTerminal : t.start}
              disabled={busy || !host}
              onClick={submit}
            >
              {pending === "start" ? <span className="new-session__spinner" aria-label={t.starting} /> : <ArrowUpIcon />}
            </button>
          </div>
        </div>

        <div className="new-session__options">
          <span className="new-session__anchor" data-ns-menu="host">
            <button type="button" className={`new-session__option${menu === "host" ? " is-open" : ""}`} aria-haspopup="menu" aria-expanded={menu === "host"} onClick={() => toggle("host")}>
              <PlugIcon />
              <span>{host?.displayName}</span>
              {entry && entry.runtimeState !== "online" ? <span className={`new-session__dot new-session__dot--${entry.runtimeState}`} title={statusLabel(entry)} /> : null}
            </button>
            {menu === "host" ? (
              <div className="new-session__menu" role="menu" aria-label={t.connectTo}>
                <div className="new-session__menu-heading">{t.connectTo}</div>
                {hosts.map((candidate) => (
                  <MenuItem
                    key={candidate.host.id}
                    checked={candidate.host.id === hostId}
                    onSelect={() => chooseHost(candidate.host)}
                    sub={`${candidate.host.username}@${candidate.host.address} · ${keeperName(hostSessionKeeper(candidate.host, localUser))}`}
                    trailing={<span className={`new-session__status new-session__status--${candidate.host.autoConnect === false ? "disconnected" : candidate.runtimeState}`}>{statusLabel(candidate)}</span>}
                  >
                    {candidate.host.displayName}
                  </MenuItem>
                ))}
                {onAddHost ? (
                  <>
                    <hr />
                    <MenuItem onSelect={() => { closeMenu(); onAddHost(); }}>{t.addHost}</MenuItem>
                  </>
                ) : null}
              </div>
            ) : null}
          </span>

          <span className="new-session__anchor" data-ns-menu="dir">
            <button
              type="button"
              className={`new-session__option${menu === "dir" ? " is-open" : ""}`}
              aria-haspopup="menu"
              aria-expanded={menu === "dir"}
              title={directory ?? t.home}
              onClick={() => {
                setBrowse(undefined);
                toggle("dir");
              }}
            >
              <FolderIcon />
              <span className="new-session__path">{directory ? leaf(directory) : t.home}</span>
            </button>
            {menu === "dir" ? (
              <div className="new-session__menu new-session__menu--wide" role="menu" aria-label={zh ? "目录" : "Folder"}>
                {browse ? (
                  <div className="new-session__browse">
                    <form
                      className="new-session__browse-path"
                      onSubmit={(event) => {
                        event.preventDefault();
                        const typed = browse.typed.trim();
                        if (typed.startsWith("/")) loadBrowse(typed);
                      }}
                    >
                      <button
                        type="button"
                        className="new-session__icon-button"
                        aria-label={t.up}
                        title={t.up}
                        disabled={!browse.listing?.parentPath || browse.loading}
                        onClick={() => loadBrowse(browse.listing?.parentPath)}
                      >
                        <ChevronLeftIcon />
                      </button>
                      <input
                        aria-label={t.pathPlaceholder}
                        placeholder={t.pathPlaceholder}
                        value={browse.typed}
                        onChange={(event) => setBrowse({ ...browse, typed: event.target.value })}
                      />
                      <button type="submit" className="new-session__small-button">{t.go}</button>
                    </form>
                    <div className="new-session__browse-list">
                      {browse.loading ? <div className="new-session__menu-note">{t.loading}</div> : null}
                      {browse.error ? <div className="new-session__menu-note new-session__menu-note--error">{browse.error}</div> : null}
                      {!browse.loading && browse.listing ? (
                        browse.listing.entries.filter((item) => item.kind === "directory").length === 0
                          ? <div className="new-session__menu-note">{t.noFolders}</div>
                          : browse.listing.entries.filter((item) => item.kind === "directory").map((item) => (
                            <MenuItem key={item.path} onSelect={() => loadBrowse(item.path)}>
                              <FolderIcon />{item.name}
                            </MenuItem>
                          ))
                      ) : null}
                    </div>
                    <div className="new-session__browse-actions">
                      <button
                        type="button"
                        className="new-session__small-button new-session__small-button--primary"
                        disabled={!browse.listing || browse.loading}
                        onClick={() => {
                          setDirectory(browse.listing!.path);
                          closeMenu();
                        }}
                      >
                        {t.chooseThis}
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    {directories.length ? <div className="new-session__menu-heading">{t.recent}</div> : null}
                    {directories.map((path) => (
                      <MenuItem key={path} checked={path === directory} onSelect={() => { setDirectory(path); closeMenu(); }} sub={path}>
                        {leaf(path)}
                      </MenuItem>
                    ))}
                    <MenuItem checked={!directory} onSelect={() => { setDirectory(undefined); closeMenu(); }} sub="~">{t.home}</MenuItem>
                    <hr />
                    <MenuItem onSelect={() => {
                      if (localHost) void pickLocalDirectory();
                      else loadBrowse(directory);
                    }}>{t.browse}</MenuItem>
                  </>
                )}
              </div>
            ) : null}
          </span>

          {repository ? (
            <span className="new-session__anchor" data-ns-menu="checkout">
              <button type="button" disabled={Boolean(pending)} className={`new-session__option${menu === "checkout" ? " is-open" : ""}${repoSettingsFailed && !shellDefaultsToCurrent && checkoutTouchedForKey.current !== gitKey ? " is-invalid" : ""}`} aria-haspopup="menu" aria-expanded={menu === "checkout"} onClick={() => toggle("checkout")}>
                <CheckoutIcon />
                <span>{checkout === "worktree" ? t.checkoutWorktree : t.checkoutCurrent}</span>
              </button>
              {menu === "checkout" && !pending ? (
                <div className="new-session__menu new-session__menu--wide" role="menu" aria-label={zh ? "检出" : "Checkout"}>
                  {repoSettingsFailed ? (
                    <>
                      <MenuItem onSelect={() => { setError(""); setRepoSettingsNonce((n) => n + 1); closeMenu(); }} sub={directory}>{zh ? "重新读取 worktree 设置" : "Retry worktree settings"}</MenuItem>
                      <hr />
                    </>
                  ) : null}
                  <MenuItem checked={checkout === "current"} onSelect={() => { checkoutTouchedForKey.current = gitKey; draftStore.update({ checkoutChosen: true }); setCheckout("current"); setError(""); closeMenu(); }} sub={directory}>{t.checkoutCurrent}</MenuItem>
                  <MenuItem checked={checkout === "worktree"} onSelect={() => { checkoutTouchedForKey.current = gitKey; draftStore.update({ checkoutChosen: true }); setCheckout("worktree"); setError(""); closeMenu(); }} sub={t.worktreeSub(baseBranch)}>{t.checkoutWorktree}</MenuItem>
                </div>
              ) : null}
            </span>
          ) : git && git.key === gitKey && git.failed && !fromContextWorktree && !shellDefaultsToCurrent && checkoutTouchedForKey.current !== gitKey ? (
            <span className="new-session__anchor" data-ns-menu="checkout">
              <button type="button" disabled={Boolean(pending)} className={`new-session__option is-invalid${menu === "checkout" ? " is-open" : ""}`} aria-haspopup="menu" aria-expanded={menu === "checkout"} onClick={() => toggle("checkout")}>
                <CheckoutIcon />
                <span>{zh ? "Git 检测失败" : "Git check failed"}</span>
              </button>
              {menu === "checkout" && !pending ? (
                <div className="new-session__menu new-session__menu--wide" role="menu" aria-label={zh ? "检出" : "Checkout"}>
                  <MenuItem onSelect={() => { setError(""); setGitInspectNonce((n) => n + 1); closeMenu(); }} sub={directory}>{zh ? "重新检测 Git" : "Retry Git check"}</MenuItem>
                  <MenuItem onSelect={() => { checkoutTouchedForKey.current = gitKey; draftStore.update({ checkoutChosen: true }); setCheckout("current"); setError(""); closeMenu(); }} sub={zh ? "跳过 Worktree 隔离，直接在原目录启动" : "Bypass worktree isolation and start in the directory"}>{t.checkoutCurrent}</MenuItem>
                </div>
              ) : null}
            </span>
          ) : null}

          <span className="new-session__grow" />

          {newWorktree ? (
            <span className="new-session__anchor" data-ns-menu="worktree">
              <button type="button" className={`new-session__option${menu === "worktree" ? " is-open" : ""}${planned.error ? " is-invalid" : ""}`} aria-haspopup="dialog" aria-expanded={menu === "worktree"} aria-label={`${zh ? "新分支" : "New branch"}: ${planned.branch}`} onClick={() => toggle("worktree")}>
                <TagIcon />
                <span className="new-session__mono">{planned.branch}</span>
              </button>
              {menu === "worktree" ? (
                <div className="new-session__menu new-session__menu--right new-session__menu--worktree" role="dialog" aria-label={zh ? "新 worktree" : "New worktree"}>
                  <WorktreeNameMenu language={language} taskName={taskName} branchName={branchName} onTaskName={setTaskName} onBranchName={setBranchName}
                    {...(worktreeSettings ? { settings: worktreeSettings } : {})} runSetup={runSetup} onRunSetup={setRunSetup}
                    {...(afterStartAgent ? { afterStartAgent } : {})} onDone={closeMenu} />
                </div>
              ) : null}
            </span>
          ) : null}

          {repository && (currentBranch || localBranches.length || checkout === "worktree") ? (
            checkout === "worktree" ? (
              <span className="new-session__anchor" data-ns-menu="branch">
                <button type="button" className={`new-session__option${menu === "branch" ? " is-open" : ""}`} aria-haspopup="menu" aria-expanded={menu === "branch"} title={t.baseBranch} onClick={() => toggle("branch")}>
                  <BranchIcon />
                  <span className="new-session__mono">{baseBranch}</span>
                </button>
                {menu === "branch" ? (
                  <div className="new-session__menu new-session__menu--right new-session__menu--wide" role="menu" aria-label={t.baseBranch}>
                    <StartFromMenu language={language} branches={repository.branches ?? []} {...(currentBranch ? { currentBranch } : {})} start={start}
                      onPick={(next) => { setStart(next); closeMenu(); }} />
                  </div>
                ) : null}
              </span>
            ) : (
              <span className="new-session__option new-session__option--static" title={t.branchTitle}>
                <BranchIcon />
                <span className="new-session__mono">{currentBranch ?? repository.commits[0]?.shortHash ?? "HEAD"}</span>
              </span>
            )
          ) : null}

          <span className="new-session__anchor" data-ns-menu="keeper">
            <button type="button" className={`new-session__option${menu === "keeper" ? " is-open" : ""}`} aria-haspopup="menu" aria-expanded={menu === "keeper"} onClick={() => toggle("keeper")}>
              <TerminalIcon />
              <span>{keeperName(keeper)}</span>
              <span className="new-session__tag">{t.followsHost}</span>
            </button>
            {menu === "keeper" ? (
              <div className="new-session__menu new-session__menu--right new-session__menu--wide" role="menu" aria-label={zh ? "会话保留方式" : "Session keeper"}>
                {(["tmux", "daemon"] as const).map((value) => (
                  <MenuItem key={value} checked={keeper === value} disabled sub={t.keeperSub[value]}>{keeperName(value)}</MenuItem>
                ))}
                <hr />
                <div className="new-session__menu-note">{t.keeperNote(host?.displayName ?? "")}</div>
                {onEditHost && host ? <MenuItem onSelect={() => { closeMenu(); onEditHost(host); }}>{t.editHost}</MenuItem> : null}
              </div>
            ) : null}
          </span>

          {spec ? (
            <span className="new-session__anchor new-session__anchor--permission" data-ns-menu="permission">
              <button type="button" className={`new-session__option${menu === "permission" ? " is-open" : ""}`} aria-haspopup="menu" aria-expanded={menu === "permission"} aria-label={`${zh ? "权限" : "Permissions"}: ${t.permissions[shownPermission]}`} onClick={() => toggle("permission")}>
                <ShieldIcon />
                <span>{t.permissions[shownPermission]}</span>
              </button>
              {menu === "permission" ? (
                <div className="new-session__menu new-session__menu--permission" role="menu" aria-label={zh ? "权限" : "Permissions"}>
                  {permissions.map((value) => (
                    <MenuItem key={value} checked={shownPermission === value} sub={permissionSub(value)} onSelect={() => { touched.current = true; setPermission(value); closeMenu(); }}>
                      {t.permissions[value]}
                    </MenuItem>
                  ))}
                </div>
              ) : null}
            </span>
          ) : null}

          <span className="new-session__anchor" data-ns-menu="name">
            <button type="button" className={`new-session__option${menu === "name" ? " is-open" : ""}${nameValid ? "" : " is-invalid"}`} aria-haspopup="dialog" aria-expanded={menu === "name"} aria-label={`${t.name}: ${name.trim() || t.nameAuto}`} onClick={() => toggle("name")}>
              <TagIcon />
              <span>{name.trim() || t.nameAuto}</span>
            </button>
            {menu === "name" ? (
              <div className="new-session__menu new-session__menu--right new-session__menu--name" role="dialog" aria-label={t.name}>
                <label>
                  <span className="new-session__menu-heading">{t.name}</span>
                  <input
                    autoFocus
                    maxLength={64}
                    value={name}
                    placeholder={t.nameAuto}
                    aria-invalid={!nameValid}
                    onChange={(event) => setName(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.metaKey && !event.ctrlKey) {
                        event.preventDefault();
                        closeMenu();
                      }
                    }}
                  />
                </label>
                <div className={`new-session__menu-note${nameValid ? "" : " new-session__menu-note--error"}`}>{t.nameHint}</div>
              </div>
            ) : null}
          </span>
        </div>

        {error ? <p className="new-session__error" role="alert">{error}</p> : null}

        {host ? (
          <div className="new-session__attach">
            <div className="new-session__attach-head">
              <button type="button" className="new-session__option new-session__option--flush" aria-expanded={attachOpen} onClick={() => setAttachOpen((open) => !open)}>
                {attachOpen ? <ChevronDownIcon size={14} /> : <ChevronRightIcon />}
                <span>{t.attachTitle(host.displayName)}</span>
              </button>
              <span className="new-session__muted">{listed?.error ? listed.error : t.attachCount(daemonHost, attachable?.length)}</span>
            </div>
            {attachOpen ? (
              <div className="new-session__attach-list">
                {attachable && attachable.length === 0 ? <div className="new-session__menu-note">{t.noneToAttach}</div> : null}
                {(attachable ?? []).map((item) => {
                  const key = `attach:${item.backend ?? "tmux"}:${listedSessionTarget(item)}`;
                  const label = listedSessionLabel(item);
                  return (
                    <div className="new-session__attach-row" key={key}>
                      <TerminalIcon />
                      <strong>{label}</strong>
                      <span className="new-session__muted">{item.backend === "moshi" ? t.background : t.windows(item.windows)}</span>
                      {item.attachedClients > 0 ? <span className="new-session__chip">{t.inUse}</span> : null}
                      <span className="new-session__grow" />
                      <button
                        type="button"
                        className="new-session__small-button"
                        aria-label={`${t.attach} ${label}`}
                        disabled={busy}
                        onClick={() => void run(key, () => onAttach(host, item))}
                      >
                        {pending === key ? t.connecting : t.attach}
                      </button>
                    </div>
                  );
                })}
                {!daemonHost ? (
                  <button type="button" className="new-session__option" disabled={busy} onClick={() => void run("shell", () => onOpenShell(host))}>
                    <TerminalIcon />
                    <span>{pending === "shell" ? t.connecting : t.skipTmux}</span>
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}

function Icon({ children, size = 14 }: { children: ReactNode; size?: number }): React.JSX.Element {
  return (
    <svg className="new-session__icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}

const CloseIcon = () => <Icon><path d="M6 6l12 12M18 6L6 18" /></Icon>;
const ChevronDownIcon = ({ size = 14 }: { size?: number }) => <Icon size={size}><path d="M6 9l6 6 6-6" /></Icon>;
const ChevronRightIcon = () => <Icon><path d="M9 6l6 6-6 6" /></Icon>;
const ChevronLeftIcon = () => <Icon><path d="M15 6l-6 6 6 6" /></Icon>;
const ArrowUpIcon = () => <Icon size={17}><path d="M12 19V5M5 12l7-7 7 7" /></Icon>;
const PlugIcon = () => <Icon><path d="M9 2v5M15 2v5M6 7h12v4a6 6 0 0 1-12 0zM12 17v5" /></Icon>;
const FolderIcon = () => <Icon><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2h8.5A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z" /></Icon>;
const CheckoutIcon = () => <Icon><path d="M4 7h10M4 12h16M4 17h7" /><circle cx="18" cy="7" r="2" /></Icon>;
const BranchIcon = () => <Icon><circle cx="6" cy="5" r="2" /><circle cx="6" cy="19" r="2" /><circle cx="18" cy="7" r="2" /><path d="M6 7v10M18 9c0 5-6 4-11 8" /></Icon>;
const TerminalIcon = () => <Icon><rect x="3" y="4.5" width="18" height="15" rx="2" /><path d="M7 9.5l3 2.5-3 2.5M12.5 15H17" /></Icon>;
const ShieldIcon = () => <Icon><path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z" /></Icon>;
const TagIcon = () => <Icon><path d="M3 12V4h8l10 10-8 8z" /><circle cx="7.5" cy="8" r="1.2" /></Icon>;
