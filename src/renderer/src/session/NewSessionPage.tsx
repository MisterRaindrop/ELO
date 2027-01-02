import { findModelOption, fixedEffortForModel } from "../../../shared/agent-launch-selection";
import { allowsAppShortcut, useFocusScope } from "../focus-scope";
import { createPortal } from "react-dom";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode } from "react";
import { listedInHub } from "./folders";
import type { BrainModelOption } from "../../../shared/bot-contracts";
import { catalogText } from "../../../shared/model-catalog-cache";
import { agentPermissions, isBuiltinAgent, isTerminalAgentId, terminalAgent, terminalAgents, type TerminalAgentId } from "../../../shared/agent-catalog";
import { isAgentModelId, resolveAgentPermission, type AgentDetection, type AgentLaunchDefaults } from "../../../shared/agent-launch-defaults";
import {
  AGY_CLOUD_WEB_URL,
  cloudChannels,
  CODEX_CLOUD_MAX_IMAGES_BASE64_BYTES,
  CODEX_CLOUD_WEB_URL,
  estimateBase64Bytes,
  isValidCloudEnvId,
  isValidCloudProject,
  normalizeGitHubRepo,
  type AgyCloudStatus,
  type CloudProjectRecord,
  type CodexCloudStatus,
  type SaveCloudProjectInput,
} from "../../../shared/cloud-sessions";
import { providerAccountChannels, SYSTEM_ACCOUNT_ID } from "../../../shared/provider-accounts";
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
import { hostSessionKeeper, isLocalHost } from "../../../shared/session-keeper";
import type { ChatAttachmentPayload, ComposerAttachment } from "../../../shared/attachments";
import { MAX_ATTACHED_IMAGES } from "../../../shared/image-limits";
import type { ChatImage } from "../../../shared/structured-chat";
import type { CustomAgentDto } from "../../../shared/custom-agents";
import {
  getCachedAgentDetection, getCachedCustomAgents, getCachedLaunchDefaults, getCachedModelOptions,
  detectionState, isCustomAgent, loadAgentDetection, loadCustomAgents, loadLaunchDefaults, loadModelOptions,
  subscribeAgentDetection, subscribeLaunchDefaults, subscribeModelOptions, type DetectionState,
} from "../lib/model-catalog-store";
import {
  AttachmentDropOverlay,
  AttachmentStrip,
  buildOutgoingAttachments,
  buildOutgoingAttachmentsSync,
  cloudAttachmentRestrictionError,
  ComposerContextMenu,
  ComposerSubmenu,
  isNativeOsFileDrag,
  needsAsyncOutgoingThumbnails,
  useComposerAttachments,
} from "../attachments";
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
import { ComposerIdleScene } from "../composer-idle-scene";
import {
  AgentGlyph, ArrowUpIcon, ChevronIcon, CloseIcon, CloudIcon, FolderIcon, FolderOffIcon, FolderPlusIcon, GearIcon, LaptopIcon, PlusIcon,
  ServerIcon, TerminalIcon, WorktreeBoardIcon,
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
import "./worktrees.css";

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
  /** Return false if launch did not deliver the draft and the user may need to retry. */
  onStart(
    input: StartSessionInput,
    images?: readonly ChatImage[],
    attachments?: readonly ChatAttachmentPayload[],
  ): Promise<boolean | void> | boolean | void;
  onAttach(host: HostRecord, session: TmuxSessionInfo): Promise<void>;
  /** Kept optional for backwards compatibility with callers; no longer exposed in the + menu. */
  onOpenShell?(host: HostRecord): Promise<void>;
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
  /** Opens an Agent's install instructions or its cloud console in the browser. */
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
  modelOptions: () => loadModelOptions(window.moshi),
  detectAgents: (hostId: string, refresh?: boolean) => loadAgentDetection(window.moshi, hostId, { refresh }),
  launchDefaults: () => loadLaunchDefaults(window.moshi),
  customAgents: () => loadCustomAgents(window.moshi),
  openExternal: (url: string) => {
    void Promise.resolve(window.moshi?.invoke?.(ipcChannels.externalOpen, { url })).catch(() => undefined);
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
const MAX_IMAGES = MAX_ATTACHED_IMAGES;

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
    envId: "Codex 环境 ID",
    project: "云端项目",
    agyProject: "AGY 项目名",
    defaultEnv: "默认环境",
    defaultProject: "默认项目",
    addGithub: "添加 GitHub 项目",
    editProject: "编辑项目",
    deleteProject: "删除项目",
    missingProject: "项目不可用，请重新选择",
    badEnv: "Codex 环境 ID 须以字母或数字开头，仅可包含英文字母、数字和 . _ : -，最多 160 个字符。",
    badProject: "AGY 项目名须以字母、数字或下划线开头，不能包含控制字符，最多 160 个字符。",
    tooManyCloudBytes: "Codex 云端图片经 Base64 编码后合计不能超过 4 MiB。",
    agyImages: "AGY 云端暂不支持启动时附带图片附件",
    clearEnvs: "清除环境 ID 历史",
    openCodex: "管理环境",
    openAgy: "管理项目",
    refreshCloud: "刷新",
    checkingCloud: "检查中…",
    cloudReady: "已就绪",
    unknownAuth: "登录状态未知",
    codexLogin: "请使用 ChatGPT 登录",
    codexKey: "不支持 API Key，请使用 ChatGPT 登录",
    agyLogin: "请运行 agy login",
    copyLogin: "复制登录命令",
    copyLoginFailed: "复制失败，重试",
    cliUnsupported: "请安装或更新 CLI",
    cloudUnavailable: "云端不可用",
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
    envId: "Codex Environment ID",
    project: "Cloud Project",
    agyProject: "AGY project name",
    defaultEnv: "Default",
    defaultProject: "Default project",
    addGithub: "Add GitHub Project",
    editProject: "Edit project",
    deleteProject: "Delete project",
    missingProject: "Project unavailable. Choose a project.",
    badEnv: "Codex Environment ID must start with a letter or digit. Use up to 160 ASCII letters, digits or . _ : -.",
    badProject: "AGY project name must start with a letter, digit or underscore. Use up to 160 characters without control characters.",
    tooManyCloudBytes: "Codex Cloud images must total at most 4 MiB after Base64 encoding.",
    agyImages: "AGY Cloud does not support image attachments at launch",
    clearEnvs: "Clear recent Env IDs",
    openCodex: "Manage environments",
    openAgy: "Manage projects",
    refreshCloud: "Refresh",
    checkingCloud: "Checking…",
    cloudReady: "Ready",
    unknownAuth: "Sign-in unverified",
    codexLogin: "Sign in with ChatGPT",
    codexKey: "API keys unsupported. Sign in with ChatGPT.",
    agyLogin: "Run agy login",
    copyLogin: "Copy login command",
    copyLoginFailed: "Copy failed, retry",
    cliUnsupported: "Install or update the CLI",
    cloudUnavailable: "Cloud unavailable",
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
      .filter(([id, value]) => isTerminalAgentId(id) && catalogText.safeParse(value).success));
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

function writePreferences(serialized: string): void {
  try {
    window.localStorage.setItem(PREFERENCES_KEY, serialized);
  } catch {
    // Only a convenience: the next page starts from the defaults.
  }
}

type CloudProbe =
  | { target: "Codex"; status: CodexCloudStatus }
  | { target: "AGY"; status: AgyCloudStatus };

function useCloudStatus(target: CloudTarget | undefined) {
  const [result, setResult] = useState<CloudProbe>();
  const [checking, setChecking] = useState(false);
  const [request, setRequest] = useState(0);
  const refresh = useCallback(() => setRequest((value) => value + 1), []);
  const probe = result?.target === target ? result : undefined;

  useEffect(() => {
    if (!target || typeof window.moshi?.invoke !== "function") {
      setResult(undefined);
      setChecking(false);
      return;
    }
    let active = true;
    setResult((current) => current?.target === target ? current : undefined);
    setChecking(true);
    const check = async (): Promise<void> => {
      const next = target === "Codex"
        ? { target, status: await window.moshi.invoke<CodexCloudStatus>(cloudChannels.codexStatus) } as const
        : { target, status: await window.moshi.invoke<AgyCloudStatus>(cloudChannels.agyStatus) } as const;
      if (active) setResult(next.status ? next : undefined);
    };
    void check().catch(() => {
      if (active) setResult(undefined);
    }).finally(() => {
      if (active) setChecking(false);
    });
    return () => { active = false; };
  }, [target, request]);

  useEffect(() => {
    if (!target || checking || probe?.status.ready) return;
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [target, checking, probe, refresh]);
  return { probe, checking, refresh };
}

function cloudStatusError(probe: CloudProbe | undefined, t: NewSessionCopy): string | undefined {
  if (!probe) return;
  const { status } = probe;
  if (status.commandOverrideError) return status.commandOverrideError;
  if (status.cliInstalled === false || (probe.target === "Codex"
    ? probe.status.supportsCloudFlag === false
    : probe.status.supportsRemoteAgentFlag === false)) return status.reason || t.cliUnsupported;
  if (status.authKind === "api_key") return t.codexKey;
  if (status.authKind === "none") return probe.target === "Codex" ? t.codexLogin : t.agyLogin;
  if (probe.target === "AGY" && probe.status.remoteEligibility === "unavailable") return status.reason || t.cloudUnavailable;
  // Login probes can time out or miss a Keychain login. Main still checks the actual launch.
  if (status.authKind !== "unknown" && status.ready === false) return status.reason || t.cloudUnavailable;
}

function cloudImageError(target: CloudTarget | undefined, images: ReadonlyArray<{ data: string }>, t: NewSessionCopy): string | undefined {
  if (!target || !images.length) return;
  if (target === "AGY") return t.agyImages;
  const bytes = images.reduce((sum, { data }) => {
    // Each image is encoded separately, including its own Base64 padding.
    const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
    return sum + estimateBase64Bytes(Math.floor(data.length * 3 / 4) - padding);
  }, 0);
  if (bytes > CODEX_CLOUD_MAX_IMAGES_BASE64_BYTES) return t.tooManyCloudBytes;
}

const recentEnvKey = (accountId: string) => `moshi-hub.new-session.codex-cloud-envs.${accountId}`;

function recentEnvIds(accountId: string): string[] {
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(recentEnvKey(accountId)) ?? "[]");
    return Array.isArray(saved) ? saved.filter(isValidCloudEnvId).slice(0, 8) : [];
  } catch {
    return [];
  }
}

function rememberEnvId(accountId: string, envId?: string): void {
  try {
    if (!envId) {
      window.localStorage.removeItem(recentEnvKey(accountId));
      return;
    }
    const next = [envId, ...recentEnvIds(accountId).filter((id) => id !== envId)].slice(0, 8);
    window.localStorage.setItem(recentEnvKey(accountId), JSON.stringify(next));
  } catch { /* History is optional. */ }
}

function CopyCloudLogin({ target, accountId, t }: { target: CloudTarget; accountId: string; t: NewSessionCopy }): React.JSX.Element {
  const [state, setState] = useState<"idle" | "copying" | "copied" | "failed">("idle");
  const copyCommand = async (): Promise<void> => {
    setState("copying");
    try {
      const command = target === "AGY" ? "agy login" : accountId === SYSTEM_ACCOUNT_ID ? "codex login"
        : (await window.moshi.invoke<{ command: string }>(providerAccountChannels.loginCommand, { provider: "codex", accountId })).command;
      if (!command) throw new Error(t.copyLoginFailed);
      await navigator.clipboard.writeText(command);
      setState("copied");
    } catch {
      setState("failed");
    }
  };
  return (
    <button type="button" className="new-session__link-button" disabled={state === "copying"} onClick={() => void copyCommand()}>
      {state === "copied" ? t.copied : state === "failed" ? t.copyLoginFailed : t.copyLogin}
    </button>
  );
}

function useCloudProjects(enabled: boolean) {
  const [projects, setProjects] = useState<CloudProjectRecord[]>();
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++generation.current;
    try {
      const records = await window.moshi?.invoke?.<CloudProjectRecord[]>(cloudChannels.projectsList);
      if (request === generation.current) setProjects(Array.isArray(records) ? records : []);
    } catch {
      if (request === generation.current) setProjects([]);
    }
  }, []);
  useEffect(() => {
    if (!enabled) {
      setProjects(undefined);
      return;
    }
    void refresh();
    window.addEventListener("focus", refresh);
    return () => {
      generation.current++;
      window.removeEventListener("focus", refresh);
    };
  }, [enabled, refresh]);
  const change = (id: string, saved?: CloudProjectRecord) => {
    // A list read started before this edit must not undo it.
    generation.current++;
    setProjects((current = []) => {
      if (!saved) return current.filter((item) => item.id !== id);
      return current.some((item) => item.id === id)
        ? current.map((item) => item.id === id ? saved : item)
        : [...current, saved];
    });
  };
  return { projects, refresh, change };
}

type CloudProjectAction = { kind: "add"; project?: undefined } | { kind: "edit" | "delete"; project: CloudProjectRecord };

function CloudProjectDialog({ action, projects, t, zh, onClose, onChange, onPickDirectory }: {
  action: CloudProjectAction;
  projects: readonly CloudProjectRecord[];
  t: NewSessionCopy;
  zh: boolean;
  onClose(): void;
  onChange(id: string, saved?: CloudProjectRecord): void;
  onPickDirectory(defaultPath?: string): Promise<string | null>;
}) {
  const { kind, project } = action;
  const deleting = kind === "delete";
  const title = deleting ? t.deleteProject : project ? t.editProject : t.addGithub;
  const dialog = useRef<HTMLFormElement>(null);
  const titleId = useId();
  const [repo, setRepo] = useState(project?.repo ?? "");
  const [name, setName] = useState(project?.name === project?.repo.split("/")[1] ? undefined : project?.name);
  const [env, setEnv] = useState(project?.codexEnvId ?? "");
  const [agy, setAgy] = useState(project?.agyProject ?? "");
  const [directory, setDirectory] = useState(project?.localDirectory ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const cancel = () => { if (!saving) onClose(); };
  useFocusScope(dialog, { kind: "modal", initialFocus: "first", onEscape: cancel });
  const normalized = normalizeGitHubRepo(repo);
  const repoName = normalized?.split("/")[1] ?? "";
  // Creating a duplicate repo would replace the saved provider settings.
  const duplicate = !project && normalized && projects.find((item) => item.repo.toLowerCase() === normalized.toLowerCase());
  const invalid = repo && !normalized ? (zh ? "请输入 owner/repo 或 GitHub 仓库网址" : "Enter owner/repo or a GitHub repository URL")
    : duplicate ? (zh ? `已添加为「${duplicate.name}」，请在列表中选择或编辑` : `Already saved as “${duplicate.name}”. Select or edit it from the list.`)
    : env.trim() && !isValidCloudEnvId(env.trim()) ? t.badEnv
    : agy.trim() && !isValidCloudProject(agy.trim()) ? t.badProject : undefined;
  const canSubmit = !saving && (deleting || Boolean(normalized && !invalid));
  const submit = async () => {
    if (!canSubmit) return;
    setError("");
    setSaving(true);
    try {
      if (deleting) {
        await window.moshi.invoke(cloudChannels.projectsDelete, { id: project.id });
        if (dialog.current) onChange(project.id);
      } else if (normalized) {
        const input: SaveCloudProjectInput = {
          ...(project ? { id: project.id } : {}),
          repo: normalized, name: name?.trim() || repoName,
          ...(env.trim() ? { codexEnvId: env.trim() } : {}),
          ...(agy.trim() ? { agyProject: agy.trim() } : {}),
          ...(directory.trim() ? { localDirectory: directory.trim() } : {}),
        };
        const saved = await window.moshi.invoke<CloudProjectRecord>(cloudChannels.projectsSave, input);
        if (!saved?.id) throw new Error(zh ? "无法保存项目" : "Could not save project");
        if (dialog.current) onChange(saved.id, saved);
      }
    } catch (reason) {
      setError(message(reason));
      setSaving(false);
    }
  };
  const browse = async () => {
    try {
      const picked = await onPickDirectory(directory.trim() || undefined);
      if (picked) setDirectory(picked);
    } catch (reason) {
      setError(message(reason));
    }
  };
  return createPortal(
    <div className="wtd-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) cancel(); }}>
      <form ref={dialog} role="dialog" aria-modal="true" aria-labelledby={titleId} className="wtd-dialog"
        style={{ width: "min(390px, calc(100vw - 48px))" }}
        autoComplete="off" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <h2 id={titleId}>{title}</h2>
        {deleting ? (
          <p>{zh ? `从云端项目列表中删除「${project.name}」？` : `Remove “${project.name}” from cloud projects?`}</p>
        ) : <>
          <label className="wtd-field">
            <span>{zh ? "GitHub 仓库" : "GitHub repository"}</span>
            <input className="wtd-input" placeholder="owner/repo" value={repo} spellCheck={false} disabled={saving}
              onChange={(event) => setRepo(event.target.value)} />
          </label>
          <label className="wtd-field">
            <span>{zh ? "项目名称（可选）" : "Project name (optional)"}</span>
            <input className="wtd-input" maxLength={120} value={name ?? repoName} disabled={saving}
              placeholder={repoName || (zh ? "默认使用仓库名" : "Defaults to repository name")}
              onChange={(event) => setName(event.target.value)} />
          </label>
          <details>
            <summary style={{ color: "var(--mac-secondary)", cursor: "pointer" }}>{zh ? "高级" : "Advanced"}</summary>
            <div style={{ display: "grid", gap: 8, marginTop: 8 }}>
              <label className="wtd-field">
                <span>{t.envId}</span>
                <input className="wtd-input" value={env} placeholder="asenvcfg_…" disabled={saving}
                  spellCheck={false} onChange={(event) => setEnv(event.target.value)} />
              </label>
              <label className="wtd-field">
                <span>{t.agyProject}</span>
                <input className="wtd-input" value={agy} placeholder={name || repoName} disabled={saving}
                  onChange={(event) => setAgy(event.target.value)} />
              </label>
              <div style={{ display: "flex", gap: 6, alignItems: "end" }}>
                <label className="wtd-field" style={{ flex: 1 }}>
                  <span>{zh ? "关联本地目录" : "Linked local directory"}</span>
                  <input className="wtd-input" spellCheck={false} value={directory} disabled={saving}
                    onChange={(event) => setDirectory(event.target.value)} />
                </label>
                <button type="button" className="fast-composer-icon-btn" aria-label={zh ? "选择本地目录" : "Choose local directory"}
                  disabled={saving} onClick={() => void browse()}><FolderIcon size={16} /></button>
              </div>
            </div>
          </details>
        </>}
        {error || invalid ? <p className="new-session__menu-note--error" role="alert" style={{ overflowWrap: "anywhere" }}>{invalid || error}</p> : null}
        <footer className="wtd-footer">
          <button type="button" disabled={saving} onClick={cancel}>{zh ? "取消" : "Cancel"}</button>
          <button type="submit" className={deleting ? "wtd-danger" : "wtd-primary"} disabled={!canSubmit}>
            {deleting ? (zh ? "删除" : "Delete") : zh ? "保存" : "Save"}
          </button>
        </footer>
      </form>
    </div>,
    document.body,
  );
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
  const [cloudTarget, setCloudTarget] = useNewSessionDraftField(draftStore, "cloudTarget");
  const { cloudProjectId, cloudEnvId = "", cloudProject = "" } = draftStore.getSnapshot();
  const cloudProjects = useCloudProjects(visible && Boolean(cloudTarget));
  const selectedCloudProject = cloudProjects.projects?.find((item) => item.id === cloudProjectId);
  const [cloudDialog, setCloudDialog] = useState<CloudProjectAction>();
  const { probe, checking, refresh } = useCloudStatus(visible ? cloudTarget : undefined);
  const codexStatus = probe?.target === "Codex" ? probe.status : undefined;
  const accountId = codexStatus?.activeAccountId ?? SYSTEM_ACCOUNT_ID;
  // The registration result can arrive before the next host snapshot.
  const [registeredLocal, setRegisteredLocal] = useState<HostRecord>();
  const localEntry = hosts.find((candidate) => isLocalHost(candidate.host, localUser));
  const localHost = localEntry?.host ?? registeredLocal;
  const initial = useMemo(() => {
    const known = (hostId: string | undefined) => hostId && hosts.some((entry) => entry.host.id === hostId) ? hostId : undefined;
    const fromContext = known(context?.hostId);
    if (fromContext) return { hostId: fromContext, directory: context?.directory };
    if (context?.directory === undefined) {
      const fromSession = known(currentSession?.hostId);
      if (fromSession) return { hostId: fromSession, directory: currentSession?.cwd?.startsWith("/") ? currentSession.cwd : undefined };
    }
    return { hostId: localHost?.id, directory: context?.hostId ? undefined : context?.directory };
    // Only where the page opened: later host list updates do not move the choice.
  }, [context?.hostId, context?.directory]);
  const [draftHostId, setHostId] = useNewSessionDraftField(draftStore, "hostId");
  // Never use an SSH path or host for cloud, even before a restored draft has been repaired.
  const hostId = cloudTarget ? localHost?.id : draftHostId ?? registeredLocal?.id;
  const [draftDirectory, setDirectory] = useNewSessionDraftField(draftStore, "directory");
  const directory = cloudTarget && draftHostId && draftHostId !== hostId ? undefined : draftDirectory;
  const initialTargetRef = useRef(initial);
  useEffect(() => {
    if (!draftStore.getSnapshot().initialized || initialTargetRef.current !== initial) {
      draftStore.update({ hostId: initial.hostId, directory: initial.directory, initialized: true });
      initialTargetRef.current = initial;
    }
  }, [draftStore, initial]);
  const modelBridge = onModelOptions === reads.modelOptions ? window.moshi : undefined;
  const detectionBridge = onDetectAgents === reads.detectAgents ? window.moshi : undefined;
  const defaultsBridge = onLaunchDefaults === reads.launchDefaults ? window.moshi : undefined;
  const [launchDefaults, setLaunchDefaults] = useState(() => getCachedLaunchDefaults(defaultsBridge));
  const preferences = useMemo(() => {
    const saved = readPreferences();
    const initialAgent = launchDefaults?.defaultAgent ?? saved.agent;
    if (!isTerminalAgentId(initialAgent)) return saved;
    const defaults = launchDefaults?.agents[initialAgent];
    if (defaults?.model) saved.models[initialAgent] = defaults.model;
    if (defaults?.effort) saved.efforts[initialAgent] = defaults.effort;
    return { ...saved, agent: initialAgent };
  }, []);
  const [agent, setAgent] = useState<SelectableSessionAgent>(preferences.agent);
  const effectiveAgent = cloudTarget === "Codex" ? "codex" : cloudTarget === "AGY" ? "antigravity" : agent;
  // Remote models and effort are opt-in. Do not inherit or overwrite local CLI preferences.
  const [cloudModels, setCloudModels] = useState<Partial<Record<CloudTarget, string>>>({});
  const [agyEffort, setAgyEffort] = useState<Effort>("auto");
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
  const [name] = useNewSessionDraftField(draftStore, "name");
  const [prompt, setPrompt] = useNewSessionDraftField(draftStore, "prompt");
  const [images, setImages] = useNewSessionDraftField(draftStore, "images");
  const [draftAttachments, setDraftAttachments] = useNewSessionDraftField(draftStore, "attachments");
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const dragDepthRef = useRef(0);
  const fallbackFileInputRef = useRef<HTMLInputElement>(null);
  const imagesRef = useRef(images);
  imagesRef.current = images;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (!providedDraftStore) localDraftStore.dispose();
    };
  }, [providedDraftStore, localDraftStore]);
  const dropImages = useCallback((kept: (image: PastedImage) => boolean): void => {
    const next = imagesRef.current.filter(kept);
    imagesRef.current = next;
    setImages(next);
  }, [setImages]);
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
    if (!visible) {
      closeProjectDialog();
      setCloudDialog(undefined);
      dragDepthRef.current = 0;
      setIsDraggingFiles(false);
    }
  }, [visible, closeProjectDialog]);
  const [pending, setPending] = useState<"start" | "shell" | "attach" | "detect">();
  const [error, setError] = useState("");
  const busy = Boolean(pending);
  const attachmentsCtrl = useComposerAttachments({
    hostId: cloudTarget ? undefined : hostId,
    cloudTarget,
    disabled: busy || effectiveAgent === "shell",
    language,
    items: draftAttachments,
    onItemsChange: setDraftAttachments,
    externalCount: images.length,
    onReadClipboardImage,
    onError: setError,
  });
  const combinedStripItems = useMemo<ComposerAttachment[]>(() => {
    const legacy: ComposerAttachment[] = images.map((image) => ({
      id: `legacy-img:${image.key}`,
      kind: "image",
      category: "image",
      name: image.name || t.image,
      mimeType: image.mimeType,
      sizeBytes: 0,
      status: "ready",
      previewUrl: image.preview,
      memoryImage: { name: image.name, mimeType: image.mimeType, data: image.data },
      inlineImage: { name: image.name, mimeType: image.mimeType, data: image.data },
    }));
    return [...legacy, ...attachmentsCtrl.attachments];
  }, [images, attachmentsCtrl.attachments, t.image]);
  const [modelOptions, setModelOptions] = useState<BrainModelOption[]>(() => getCachedModelOptions(modelBridge) ?? []);
  const [modelsLoading, setModelsLoading] = useState(false);
  const modelsRequestRef = useRef(0);
  const [git, setGit] = useState<{ key: string; status?: RemoteGitStatus; loading: boolean; failed?: boolean }>();
  const [gitInspectNonce, setGitInspectNonce] = useState(0);
  const [listed, setListed] = useState<{ hostId: string; sessions?: TmuxSessionInfo[]; error?: string }>();
  const detectionRequest = useRef(0);
  const [detection, setDetection] = useState<DetectionState | undefined>(() => {
    const result = !cloudTarget && getCachedAgentDetection(detectionBridge, hostId ?? initial.hostId);
    return result ? { hostId: result.hostId, loading: false, result } : undefined;
  });
  const [customAgents, setCustomAgents] = useState<CustomAgentDto[]>(() =>
    onCustomAgents === reads.customAgents ? getCachedCustomAgents(window.moshi) ?? [] : []);
  /** Set once the user changes an Agent choice here, so defaults arriving late do not undo it. */
  const touched = useRef(false);
  /** The gitKey for which the user manually picked checkout, so late-arriving repo settings never overwrite it. */
  const checkoutTouchedForKey = useRef<string | undefined>(undefined);

  const entry = hosts.find((candidate) => candidate.host.id === hostId);
  const host = cloudTarget ? localHost : entry?.host ?? (hostId === registeredLocal?.id ? registeredLocal : undefined);
  // An absent host ID means this computer. Never silently send a local draft to a server.
  useEffect(() => {
    if (registeredLocal && hosts.some((candidate) => candidate.host.id === registeredLocal.id)) setRegisteredLocal(undefined);
    const { hostId: chosen, cloudTarget: target } = draftStore.getSnapshot();
    if (target && chosen && chosen !== localHost?.id) {
      draftStore.update({ hostId: localHost?.id, directory: undefined });
    } else if (!chosen) {
      if (localHost) setHostId(localHost.id);
    } else if (chosen !== registeredLocal?.id && !hosts.some((candidate) => candidate.host.id === chosen)) {
      draftStore.update({ hostId: localEntry?.host.id, directory: undefined });
    }
  }, [draftStore, draftHostId, cloudTarget, hosts, localEntry, localHost, registeredLocal, setHostId]);

  const serverEntriesAll = useMemo(() => hosts.filter((candidate) => !isLocalHost(candidate.host, localUser)), [hosts, localUser]);
  const daemonHost = Boolean(host && hostSessionKeeper(host, localUser) === "daemon");
  const isLocalTarget = !host || host === registeredLocal || isLocalHost(host, localUser);
  const targetLabel = cloudTarget ? `${cloudTarget} ${t.cloud}` : isLocalTarget ? t.computer : host.displayName;

  const refreshModels = useCallback((refresh = false): void => {
    const requestId = ++modelsRequestRef.current;
    if (!getCachedModelOptions(modelBridge)) setModelsLoading(true);
    void Promise.resolve()
      .then(() => modelBridge ? loadModelOptions(modelBridge, { refresh }) : onModelOptions())
      .then((options) => {
        if (!mountedRef.current || requestId !== modelsRequestRef.current) return;
        if (Array.isArray(options) && options.length) setModelOptions(getCachedModelOptions(modelBridge) ?? options);
      })
      .catch(() => undefined)
      .finally(() => {
        if (mountedRef.current && requestId === modelsRequestRef.current) setModelsLoading(false);
      });
  }, [modelBridge, onModelOptions]);

  useEffect(() => {
    const unsubscribe = modelBridge && subscribeModelOptions(modelBridge, (options) => {
      modelsRequestRef.current++;
      setModelOptions(options);
      setModelsLoading(false);
    });
    refreshModels();
    return () => {
      unsubscribe?.();
      modelsRequestRef.current += 1;
    };
  }, [modelBridge, refreshModels]);

  useEffect(() => {
    let active = true;
    void Promise.resolve()
      .then(() => onCustomAgents())
      .then((list) => {
        if (!active || !Array.isArray(list)) return;
        setCustomAgents(list.filter(isCustomAgent));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [onCustomAgents]);

  const lastWritten = useRef<string | undefined>(undefined);
  useEffect(() => {
    // Models can also be typed by hand or copied from Agent launch settings.
    const safeModels = Object.fromEntries(Object.entries(models).filter(([, id]) => catalogText.safeParse(id).success));
    const serialized = JSON.stringify({ version: 2, agent, models: safeModels, efforts: agentEfforts, permission } satisfies Preferences);
    if (serialized === lastWritten.current) return;
    lastWritten.current = serialized;
    writePreferences(serialized);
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
    const receive = (value: AgentLaunchDefaults) => {
      if (!active || !value?.agents) return;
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
    };
    let updated = false;
    const unsubscribe = defaultsBridge && subscribeLaunchDefaults(defaultsBridge, (defaults) => {
      updated = true;
      receive(defaults);
    });
    void Promise.resolve().then(() => onLaunchDefaults()).then((value) => {
      if (!updated) receive(value);
    }).catch(() => undefined);
    return () => {
      active = false;
      unsubscribe?.();
    };
    // A choice made on the page takes precedence over later changes to defaults.
  }, [defaultsBridge, onLaunchDefaults]);

  // Which Agent CLIs the host has; the previous host's answer never shows.
  const detect = useCallback((target: string, refresh: boolean): void => {
    const request = ++detectionRequest.current;
    const cached = getCachedAgentDetection(detectionBridge, target);
    setDetection((prev) => ({
      hostId: target, loading: refresh || !cached,
      result: cached ?? (prev?.hostId === target ? prev.result : undefined),
    }));
    void Promise.resolve()
      .then(() => onDetectAgents(target, refresh))
      .catch((reason: unknown): AgentDetection => ({ hostId: target, installed: [], checkedAt: "", error: message(reason) }))
      .then((result) => {
        if (!mountedRef.current || request !== detectionRequest.current) return;
        if (result?.hostId === target) setDetection((prev) => detectionState(prev, result));
      });
  }, [detectionBridge, onDetectAgents]);
  useEffect(() => {
    if (!hostId || cloudTarget) {
      setDetection(undefined);
      return;
    }
    const unsubscribe = detectionBridge && subscribeAgentDetection(detectionBridge, hostId, (result) => {
      detectionRequest.current++;
      setDetection((prev) => detectionState(prev, result));
    });
    detect(hostId, false);
    return () => {
      detectionRequest.current++;
      unsubscribe?.();
    };
  }, [detect, detectionBridge, hostId, cloudTarget]);

  // A composer may stay mounted while hidden. Revalidate on open without changing the visible rows.
  useEffect(() => {
    if (panel !== "agent" || !visible) return;
    if (modelBridge) void loadModelOptions(modelBridge).catch(() => undefined);
    if (detectionBridge && hostId && !cloudTarget) void loadAgentDetection(detectionBridge, hostId).catch(() => undefined);
    if (defaultsBridge) void loadLaunchDefaults(defaultsBridge).catch(() => undefined);
    if (onCustomAgents !== reads.customAgents || !window.moshi) return;
    let current = true;
    void loadCustomAgents(window.moshi).then((list) => {
      if (current) setCustomAgents(list);
    }).catch(() => undefined);
    return () => { current = false; };
  }, [panel, visible, modelBridge, detectionBridge, defaultsBridge, onCustomAgents, hostId, cloudTarget]);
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
    if (cloudTarget || !gitKey || !hostId || !directory) {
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
  }, [cloudTarget, directory, gitInspectNonce, gitKey, hostId, onInspectGit]);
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
  const effectiveForceWorktree = !cloudTarget && forceContextWorktree;
  const currentBranch = repository?.branch;
  const baseBranch = startLabel(start, currentBranch);
  const newWorktree = !cloudTarget && Boolean(repository) && checkout === "worktree";
  const planned = plannedBranch(taskName, branchName, language);
  const repoSettingsPromiseRef = useRef<{
    key: string;
    promise: Promise<{ ok: true; settings?: WorktreeRepoSettings } | { ok: false }>;
  } | undefined>(undefined);
  // The repository's worktree settings, read as soon as a repository is detected for this directory.
  useEffect(() => {
    if (cloudTarget || !repository || !gitKey || !hostId || !directory) {
      repoSettingsPromiseRef.current = undefined;
      setRepoSettings(undefined);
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
  }, [Boolean(repository), gitKey, repoSettingsNonce, cloudTarget]);
  const worktreeSettings = repoSettings && gitKey && repoSettings.key === gitKey && !repoSettings.loading && !repoSettings.failed ? repoSettings.settings : undefined;
  const repoSettingsFailed = Boolean(repoSettings && gitKey && repoSettings.key === gitKey && !repoSettings.loading && repoSettings.failed);
  const shellDefaultsToCurrent = effectiveAgent === "shell" && !effectiveForceWorktree;
  // Auto-select checkout from the global toggle and per-repository launchMode unless opened on a worktree row, forced to worktree, using plain terminal (shell), or manually changed.
  useEffect(() => {
    if (cloudTarget || !repository || !gitKey) return;
    if (checkoutTouchedForKey.current === gitKey) return;
    if (fromContextWorktree) {
      setCheckout("current");
      return;
    }
    if (effectiveForceWorktree) {
      setCheckout("worktree");
      return;
    }
    if (effectiveAgent === "shell") {
      setCheckout("current");
      return;
    }
    const repoLaunchMode = repoSettings?.key === gitKey && !repoSettings.settings?.needsConfirmation
      ? repoSettings.settings?.launchMode
      : undefined;
    const preferWorktree = resolveWorktreeLaunchMode(Boolean(worktreeDrivenMode), repoLaunchMode);
    setCheckout(preferWorktree ? "worktree" : "current");
  }, [repository, gitKey, fromContextWorktree, effectiveForceWorktree, cloudTarget, effectiveAgent, worktreeDrivenMode, repoSettings]);
  // An Agent that takes its first message after it starts cannot get one behind the setup script.
  const hasFirstMessage = Boolean(
    prompt.trim()
    || (effectiveAgent !== "shell" && (images.length > 0 || attachmentsCtrl.attachments.length > 0)),
  );
  const spec = isTerminalAgentId(effectiveAgent) ? terminalAgent(effectiveAgent) : undefined;
  const afterStartAgent = spec?.prompt === "after-start" ? spec.label : undefined;
  const setupBlocksPrompt = (settings: WorktreeRepoSettings | undefined, hasMessage: boolean): boolean =>
    Boolean(settings?.setupScript && !settings.needsConfirmation && runSetup && afterStartAgent && hasMessage);

  // The host's kept sessions, for the attach list and its count; the previous host's never show.
  useEffect(() => {
    if (!hostId || cloudTarget) {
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
  }, [hostId, onListSessions, cloudTarget]);
  const attachable = listed && hostId && listed.hostId === hostId && listed.sessions
    ? listed.sessions.filter((item) => !inHub(sessions, hostId, item))
    : undefined;

  const projects = useMemo(() => {
    if (panel !== "project" || cloudTarget) return [];
    const orderedHosts = entry ? [entry, ...hosts.filter((candidate) => candidate !== entry)] : hosts;
    return orderedHosts.flatMap(({ host }) =>
      hostDirectories(host.id, sessions, recent, addedDirectories).map((path) => ({ host, path })));
  }, [addedDirectories, entry, hosts, panel, recent, sessions, cloudTarget]);

  const selectedCustomAgentId = customSessionAgentId(effectiveAgent);
  const selectedCustomAgent = selectedCustomAgentId
    ? customAgents.find((entry) => entry.id === selectedCustomAgentId)
    : undefined;
  const customProtocolTag = selectedCustomAgent ? customAgentProtocolLabel(selectedCustomAgent.protocol) : undefined;
  // The local catalog supplies choices. Leaving the model unset uses the target host's CLI default.
  const catalogProviders = useMemo(() => new Set(modelOptions.map((option) => option.provider)), [modelOptions]);
  const builtin = isBuiltinAgent(effectiveAgent);
  const agentModels = useMemo(() => modelOptions.filter((option) => option.provider === spec?.id), [modelOptions, spec?.id]);
  const namedModels = useMemo(() => agentModels.filter((option) => option.id)
    .map((option) => !zh && option.labelEn ? { ...option, label: option.labelEn } : option), [agentModels, zh]);
  const storedModel = cloudTarget ? cloudModels[cloudTarget] ?? "" : spec ? models[spec.id] ?? "" : "";
  const match = spec ? findModelOption(namedModels, spec.id, storedModel) : undefined;
  const selectedModel = match?.option;
  const effort = match?.embeddedEffort ?? (spec ? agentEfforts[spec.id] : undefined) ?? "auto";
  const allowUnlistedModel = builtin ? launchDefaults?.agents[effectiveAgent]?.model === storedModel : Boolean(spec?.modelFlag);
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
  const hidePermission = Boolean(cloudTarget);
  // AGY preset model IDs already specify an effort, and Orchestrator chooses its own.
  const hideEffort = cloudTarget === "Codex"
    || (cloudTarget === "AGY" && /orchestrator|-(?:low|medium|high|xhigh|max)$/iu.test(model));
  const selectedEffort = cloudTarget === "AGY" ? agyEffort : effort;
  const shownEffort: Effort = !hideEffort && supportedEfforts.includes(selectedEffort) ? selectedEffort : "auto";
  const permissions = spec ? agentPermissions(spec.id) : PERMISSIONS;
  const shownPermission: NewSessionPermission = permissions.includes(permission) ? permission : "default";
  const agentName = effectiveAgent === "claude"
    ? "Claude"
    : effectiveAgent === "codex"
      ? "Codex"
      : selectedCustomAgent?.displayName ?? selectedCustomAgentId ?? spec?.label ?? t.shell;
  const selectedLabel = effectiveAgent === "claude" ? selectedModel?.label.replace(/^Claude\s+/u, "") : selectedModel?.label;
  const modelLabel = selectedLabel ?? spec?.models?.find((entry) => entry.id === model)?.label ?? (model || t.defaultModel);
  const agentSummary = [
    builtin || spec?.modelFlag || namedModels.length > 0 ? modelLabel : "",
    !hideEffort && supportedEfforts.length > 1 ? t.efforts[shownEffort] : "",
  ].filter(Boolean).join(" · ");
  const permissionSub = (value: NewSessionPermission): string => {
    if (effectiveAgent === "claude" || effectiveAgent === "codex") return t.permissionSub[effectiveAgent][value];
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
      if (!allowsAppShortcut() || !visible || createProjectOpen || event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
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
  }, [createProjectOpen, hideClose, panel, onClose, pending, visible]);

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
  const needsCheckoutDefault = Boolean(!cloudTarget && gitKey && !fromContextWorktree && !shellDefaultsToCurrent && checkoutTouchedForKey.current !== gitKey);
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
  // Only a distinct manual override should supersede the project's current environment on the Mac.
  const manualEnvId = cloudEnvId.trim();
  const envId = manualEnvId === selectedCloudProject?.codexEnvId ? undefined : manualEnvId;
  const project = cloudProjectId ? selectedCloudProject?.agyProject || selectedCloudProject?.name : cloudProject.trim();
  const unresolvedProject = Boolean(cloudTarget && cloudProjectId && !selectedCloudProject);
  const cloudFieldError = cloudTarget === "Codex" && envId && !isValidCloudEnvId(envId) ? t.badEnv
    : cloudTarget === "AGY" && project && !isValidCloudProject(project) ? t.badProject : undefined;
  const statusError = cloudStatusError(probe, t);
  const cloudBlocked = unresolvedProject || Boolean(statusError);
  const allCurrentImages = useMemo<Array<{ data: string }>>(() => {
    const list: Array<{ data: string }> = [...images];
    for (const item of attachmentsCtrl.attachments) {
      if (item.kind === "image") {
        const inline = item.inlineImage ?? item.memoryImage;
        if (inline) list.push(inline);
      }
    }
    return list;
  }, [images, attachmentsCtrl.attachments]);
  const cloudNonImageError = cloudAttachmentRestrictionError(cloudTarget, attachmentsCtrl.attachments, language);
  const validationError = !nameValid ? t.badName : cloudTarget
    ? cloudFieldError || cloudNonImageError || cloudImageError(cloudTarget, allCurrentImages, t)
    : checkoutError || worktreeError;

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
    if (!ensured || (cloudTarget && !isLocalHost(ensured, localUser || ensured.username))) throw new Error(t.localUnavailable);
    setRegisteredLocal(ensured);
    return ensured;
  };

  const launchAfterRegistration = useRef<{ hostId: string; directory?: string; cloudTarget?: CloudTarget; requireMessage: boolean } | undefined>(undefined);
  const submit = (requireMessage = false): void => {
    if (!visible || createProjectOpen || cloudDialog || pending || cloudBlocked) return;
    if (!nameValid) {
      setMenu("attach");
      return;
    }
    if (cloudTarget && validationError) return;
    const collectResolvedPayload = async (
      resolvedItems: readonly ComposerAttachment[],
    ): Promise<{
      images: ChatImage[];
      attachments: ChatAttachmentPayload[];
      promptText: string;
    }> => {
      const legacyPayloads: ChatImage[] = imagesRef.current.map(({ name: imgName, mimeType, data }) => ({
        name: imgName,
        mimeType,
        data,
      }));
      const outgoing = await buildOutgoingAttachments(resolvedItems);
      return { images: [...legacyPayloads, ...outgoing.images], attachments: outgoing.attachments, promptText: prompt };
    };
    if (!host) {
      void run("start", async () => {
        const hasPendingOrAttachments = effectiveAgent !== "shell"
          && (attachmentsCtrl.hasPendingTasks() || attachmentsCtrl.hasUploading || attachmentsCtrl.attachments.length > 0);
        if (hasPendingOrAttachments) {
          const uploadCheck = await attachmentsCtrl.waitForPendingUploads();
          if (!mountedRef.current) return;
          if (!uploadCheck.ok) {
            if (uploadCheck.error) setError(uploadCheck.error);
            return;
          }
          const resolved = await collectResolvedPayload(uploadCheck.items);
          if (!mountedRef.current) return;
          if (requireMessage && !resolved.promptText.trim() && !resolved.images.length && !resolved.attachments.length) return;
          if (cloudTarget && (cloudAttachmentRestrictionError(cloudTarget, uploadCheck.items, language) || cloudImageError(cloudTarget, resolved.images, t))) return;
        } else {
          if (requireMessage && !prompt.trim() && !imagesRef.current.length) return;
          if (cloudImageError(cloudTarget, imagesRef.current, t)) return;
        }
        const ensured = await ensureLocalHost();
        if (ensured) launchAfterRegistration.current = { hostId: ensured.id, directory, cloudTarget, requireMessage };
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
      attachedImages: readonly ChatImage[],
      attachedItems: readonly ComposerAttachment[],
      promptText: string,
    ): StartSessionInput | undefined => {
      const hasMessage = Boolean(promptText.trim() || attachedImages.length || attachedItems.length);
      if (requireMessage && !hasMessage) return undefined;
      const common = {
        agent: effectiveAgent,
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(spec && model ? { model } : {}),
        ...(spec && shownEffort !== "auto" ? { effort: shownEffort } : {}),
        ...(promptText.trim() ? { prompt: promptText } : {}),
      };
      if (cloudTarget) {
        // A pending paste may have completed since validation ran in render.
        if (
          !localHost
          || cloudAttachmentRestrictionError(cloudTarget, attachedItems, language)
          || cloudImageError(cloudTarget, attachedImages, t)
        ) return undefined;
        const identity = selectedCloudProject ? { projectId: selectedCloudProject.id } : {};
        return {
          ...common,
          hostId: localHost.id,
          directory: selectedCloudProject?.localDirectory,
          checkout: "current",
          cloud: cloudTarget === "Codex"
            ? { provider: "codex", ...identity, ...(envId ? { envId } : {}) }
            : { provider: "agy", ...identity, ...(project ? { project } : {}) },
        };
      }
      const effectiveNewWorktree = hasRepository && effectiveCheckout === "worktree";
      if (effectiveNewWorktree && (planned.error || setupBlocksPrompt(resolvedSettings, hasMessage))) {
        setMenu("worktree");
        return undefined;
      }
      return {
        ...common,
        hostId: host.id,
        ...(directory ? { directory } : {}),
        checkout: hasRepository ? effectiveCheckout : "current",
        ...(effectiveNewWorktree && start.kind === "local" ? { baseRef: start.ref } : {}),
        ...(effectiveNewWorktree && start.kind === "remote" ? { baseRemote: start.ref } : {}),
        ...(effectiveNewWorktree && start.kind === "commit" && COMMIT_PATTERN.test(start.sha) ? { baseCommit: start.sha } : {}),
        ...(effectiveNewWorktree && taskName.trim() ? { taskName: taskName.trim() } : {}),
        ...(effectiveNewWorktree && branchName.trim() ? { branchName: branchName.trim() } : {}),
        // A restored explicit choice must survive starting before repository settings finish loading.
        ...(effectiveNewWorktree && !runSetup ? { runSetup: false } : {}),
        ...(spec ? { permission: shownPermission } : {}),
      };
    };

    const stageAndStart = async (
      input: StartSessionInput,
      attachedImages: readonly ChatImage[],
      attachedPayloads: readonly ChatAttachmentPayload[],
    ): Promise<void> => {
      const launchedDraft = draftStore.getSnapshot();
      // App stages these on input.hostId and sends Codex Cloud the resulting imagePaths.
      const payloads = input.agent !== "shell" && attachedImages.length > 0 ? attachedImages : undefined;
      const attachmentsOut = input.agent !== "shell" && attachedPayloads.length > 0 ? attachedPayloads : undefined;
      const outcome = attachmentsOut
        ? await onStart(input, payloads ?? [], attachmentsOut)
        : payloads
          ? await onStart(input, payloads)
          : await onStart(input);
      if (outcome === false) return;
      if (input.cloud?.provider === "codex" && !input.cloud.projectId && input.cloud.envId && codexStatus) rememberEnvId(accountId, input.cloud.envId);
      if (draftStore.getSnapshot() === launchedDraft) draftStore.clear();
      if (!input.cloud && directory) {
        setRecent(rememberRecentDirectory(host.id, directory));
      }
    };
    const hasPendingUploads = effectiveAgent !== "shell" && (attachmentsCtrl.hasPendingTasks() || attachmentsCtrl.hasUploading);

    if (!awaitingDefaultResolution) {
      if (checkoutError) return;
      const canBuildSync = !hasPendingUploads
        && !attachmentsCtrl.hasErrors
        && !needsAsyncOutgoingThumbnails(attachmentsCtrl.attachments);
      if (canBuildSync) {
        const legacyPayloads: ChatImage[] = effectiveAgent !== "shell"
          ? imagesRef.current.map(({ name: imgName, mimeType, data }) => ({ name: imgName, mimeType, data }))
          : [];
        const outgoing = effectiveAgent !== "shell"
          ? buildOutgoingAttachmentsSync(attachmentsCtrl.attachments)
          : { images: [], attachments: [] };
        const mergedImages = [...legacyPayloads, ...outgoing.images];
        const input = buildAndValidate(
          checkout,
          worktreeSettings,
          Boolean(repository),
          mergedImages,
          effectiveAgent !== "shell" ? attachmentsCtrl.attachments : [],
          prompt,
        );
        if (!input) return;
        void run("start", () => stageAndStart(input, mergedImages, outgoing.attachments));
        return;
      }
      void run("start", async () => {
        const uploadCheck = effectiveAgent !== "shell"
          ? await attachmentsCtrl.waitForPendingUploads()
          : { ok: true, items: [] as ComposerAttachment[] };
        if (!mountedRef.current) return;
        if (!uploadCheck.ok) {
          if (uploadCheck.error) setError(uploadCheck.error);
          return;
        }
        const resolved = effectiveAgent !== "shell"
          ? await collectResolvedPayload(uploadCheck.items)
          : { images: [], attachments: [], promptText: prompt };
        if (!mountedRef.current) return;
        const input = buildAndValidate(
          checkout,
          worktreeSettings,
          Boolean(repository),
          resolved.images,
          effectiveAgent !== "shell" ? uploadCheck.items : [],
          resolved.promptText,
        );
        if (!input) return;
        await stageAndStart(input, resolved.images, resolved.attachments);
      });
      return;
    }

    const submitGitKey = gitKey;
    const contextChangedError = zh
      ? "主机或目录配置已变更，已取消本次启动，请确认检出方式后重试。"
      : "Host or directory settings changed while preparing launch. Confirm checkout mode and try again.";

    void run("start", async () => {
      // Attach to any in-flight upload/paste immediately so a failure during Git/settings checks is not lost.
      const pendingUploads: Promise<{ ok: boolean; items: ComposerAttachment[]; error?: string }> = effectiveAgent !== "shell"
        ? attachmentsCtrl.waitForPendingUploads()
        : Promise.resolve({ ok: true, items: [] });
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
      const uploadCheck = await pendingUploads;
      if (!mountedRef.current) return;
      if (!uploadCheck.ok) {
        if (uploadCheck.error) setError(uploadCheck.error);
        return;
      }
      const resolved = effectiveAgent !== "shell"
        ? await collectResolvedPayload(uploadCheck.items)
        : { images: [], attachments: [], promptText: prompt };
      if (!mountedRef.current) return;
      const effectiveLaunchMode = resolvedSettings?.needsConfirmation ? undefined : resolvedSettings?.launchMode;
      const effectiveCheckout: "current" | "worktree" = hasRepository
        && (effectiveForceWorktree || (effectiveAgent !== "shell" && resolveWorktreeLaunchMode(Boolean(worktreeDrivenMode), effectiveLaunchMode)))
        ? "worktree"
        : "current";
      const input = buildAndValidate(
        effectiveCheckout,
        resolvedSettings,
        hasRepository,
        resolved.images,
        effectiveAgent !== "shell" ? uploadCheck.items : [],
        resolved.promptText,
      );
      if (!input) return;
      await stageAndStart(input, resolved.images, resolved.attachments);
    });
  };
  submitRef.current = submit;

  // Resume through the regular Git, worktree and image checks as soon as the returned host is bound.
  useEffect(() => {
    const request = launchAfterRegistration.current;
    if (pending || !request) return;
    launchAfterRegistration.current = undefined;
    if (request.hostId === host?.id && request.directory === directory && request.cloudTarget === cloudTarget) submit(request.requireMessage);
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
    setError("");
    draftStore.update({ hostId: target.id, directory: path });
  };
  const pickLocalDirectory = async (): Promise<boolean> => {
    const request = ++folderRequest.current;
    const chosen = await onPickLocalDirectory(isLocalTarget ? directory : undefined);
    const trimmed = chosen?.trim().replace(/(.)\/+$/u, "$1");
    const draft = draftStore.getSnapshot();
    if (!trimmed?.startsWith("/") || !mountedRef.current || request !== folderRequest.current) return false;
    if (draft.hostId !== draftHostId || draft.directory !== directory) return false;
    const target = localHost ?? await ensureLocalHost();
    if (!target || request !== folderRequest.current) return false;
    onPinLocalDirectory?.(target.id, trimmed);
    selectDirectory(target, trimmed);
    return true;
  };

  const handlePromptPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    if (!visible || busy || effectiveAgent === "shell") return;
    setError("");
    attachmentsCtrl.pasteFromClipboard(event.clipboardData, () => event.preventDefault());
  };
  const windowPasteRef = useRef<(event: globalThis.ClipboardEvent) => void>(() => undefined);
  windowPasteRef.current = (event: globalThis.ClipboardEvent): void => {
    if (!visible || createProjectOpen || cloudDialog || event.defaultPrevented || busy || menu || effectiveAgent === "shell") return;
    const root = rootRef.current;
    if (!root || root.closest("[hidden]")) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
    if (target && !root.contains(target) && target.closest('[role="dialog"], [role="menu"], .dialog-backdrop')) return;
    setError("");
    attachmentsCtrl.pasteFromClipboard(event.clipboardData, () => event.preventDefault());
  };
  useEffect(() => {
    const onPaste = (event: globalThis.ClipboardEvent): void => windowPasteRef.current(event);
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, []);

  const handleShellDragEnter = (event: DragEvent<HTMLDivElement>): void => {
    if (busy || effectiveAgent === "shell" || !isNativeOsFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current += 1;
    setIsDraggingFiles(true);
  };
  const handleShellDragOver = (event: DragEvent<HTMLDivElement>): void => {
    if (busy || effectiveAgent === "shell" || !isNativeOsFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "copy";
    if (!isDraggingFiles) setIsDraggingFiles(true);
  };
  const handleShellDragLeave = (event: DragEvent<HTMLDivElement>): void => {
    if (!isDraggingFiles) return;
    if (!isNativeOsFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setIsDraggingFiles(false);
  };
  const handleShellDrop = (event: DragEvent<HTMLDivElement>): void => {
    if (!isNativeOsFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = 0;
    setIsDraggingFiles(false);
    if (busy || effectiveAgent === "shell") return;
    const files = Array.from(event.dataTransfer.files ?? []);
    if (files.length > 0) {
      setError("");
      void attachmentsCtrl.addDroppedFiles(files);
    }
  };

  const clearDraft = (): void => {
    attachmentsCtrl.clearAttachments();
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
  const attachSession = (target: HostRecord, item: TmuxSessionInfo): void => {
    void run("attach", () => onAttach(target, item));
  };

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
  const projectMenu = !cloudTarget && panel === "project" ? (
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
          aria-checked={!cloudTarget && isLocalTarget}
          className="env-menu__row"
          onMouseEnter={() => setEnvSubmenu(null)}
          onClick={() => chooseHost(localHost)}
        >
          <span className="env-menu__icon"><LaptopIcon size={17} /></span>
          <span className="env-menu__text">
            <span className="env-menu__title">{t.computer}</span>
            <span className="env-menu__sub">{t.runOnLocal}</span>
          </span>
          {!cloudTarget && isLocalTarget ? <span className="env-menu__check" aria-hidden="true">✓</span> : null}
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
            <ComposerSubmenu label={t.cloud} onClose={() => setEnvSubmenu(null)}>
              {cloudTargets.map((target) => (
                <MenuItem key={target} checked={cloudTarget === target} onSelect={() => {
                  setCloudTarget(target);
                  setError("");
                  closeMenu();
                }}>
                  <CloudIcon size={14} />{target} {t.cloud}
                </MenuItem>
              ))}
            </ComposerSubmenu>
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
            {!cloudTarget && !isLocalTarget && host ? <span className="env-menu__check" aria-hidden="true">✓</span> : null}
            <span className="env-menu__arrow"><ChevronIcon size={13} /></span>
          </button>
          {envSubmenu === "ssh" ? (
            <ComposerSubmenu label={t.sshHosts} onClose={() => setEnvSubmenu(null)}>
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
            </ComposerSubmenu>
          ) : null}
        </div>
      </div>
    </ComposerPopover>
  ) : null;

  const agentMenu = panel === "agent" ? (
    <ComposerPopover panel="agent" label="Agent" alignRight up>
      <NewSessionAgentMenu
        t={t}
        agent={effectiveAgent}
        lockedAgent={cloudTarget ? spec?.id : undefined}
        hidePermission={hidePermission}
        hideEffort={hideEffort}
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
          if (cloudTarget) {
            setCloudModels((current) => ({ ...current, [cloudTarget]: next }));
            return;
          }
          touched.current = true;
          if (!isTerminalAgentId(agent)) return;
          setModels((current) => ({ ...current, [agent]: next }));
          if (effort !== "auto" && !effortsFor(next).includes(effort)) {
            setAgentEfforts((current) => ({ ...current, [agent]: "auto" }));
          }
        }}
        onEffort={(next) => {
          if (cloudTarget === "AGY") {
            setAgyEffort(next);
            return;
          }
          touched.current = true;
          if (isTerminalAgentId(agent)) setAgentEfforts((current) => ({ ...current, [agent]: next }));
        }}
        onRefresh={() => {
          refreshModels(true);
          if (hostId) detect(hostId, true);
          else void run("detect", async () => {
            if (await ensureLocalHost()) setMenu("agent");
          });
        }}
        onOpenGuide={onOpenExternal}
      />
    </ComposerPopover>
  ) : null;

  const permissionMenu = panel === "permission" && spec && !hidePermission ? (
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
    <ComposerPopover panel="attach" label={t.sessionOptions} up extraClassName="fast-composer-popover--context">
      <ComposerContextMenu
        language={language}
        disabled={busy}
        attachmentsDisabled={effectiveAgent === "shell"}
        cloudTarget={cloudTarget}
        onPickFiles={() => {
          setError("");
          void attachmentsCtrl.pickFiles().then((handled) => {
            if (!handled) fallbackFileInputRef.current?.click();
          });
        }}
        onPickFolders={() => {
          setError("");
          void attachmentsCtrl.pickFolders();
        }}
        attachableSessions={host && !cloudTarget ? {
          hostDisplayName: host.displayName,
          daemonHost,
          sessions: attachable,
          error: listed && listed.hostId === hostId ? listed.error : undefined,
          busy,
          onAttach: (item) => attachSession(host, item),
        } : undefined}
        onClose={closeMenu}
      />
    </ComposerPopover>
  ) : null;

  const triggerProps = (target: Panel) => ({
    type: "button" as const,
    "aria-haspopup": "menu" as const,
    "aria-expanded": panel === target,
    disabled: busy,
    onClick: () => toggle(target),
  });
  const chevron = <ChevronIcon open size={12} className="fast-composer-trigger__chevron" />;

  const cloudInputId = useId();
  const [historyVersion, setHistoryVersion] = useState(0);
  // Wait for the account before exposing suggestions from its history.
  const recentEnvs = useMemo(() => codexStatus ? recentEnvIds(accountId) : [], [codexStatus, accountId, historyVersion]);
  const isCodex = cloudTarget === "Codex";
  const defaultLabel = isCodex ? t.defaultEnv : t.defaultProject;
  const override = isCodex ? cloudEnvId : cloudProject;
  const cloudLabel = selectedCloudProject?.name ?? (cloudProjectId ? t.selectProject : override.trim() || defaultLabel);
  const selectCloudProject = (id?: string) => {
    draftStore.update({ cloudProjectId: id, cloudEnvId: undefined, cloudProject: undefined });
    setError("");
    closeMenu();
    textRef.current?.focus();
  };
  const openCloudDialog = (action: CloudProjectAction) => {
    closeMenu();
    rootRef.current?.querySelector<HTMLButtonElement>('[data-ns-menu="project"] > button')?.focus();
    setCloudDialog(action);
  };
  const cloudProjectMenu = cloudTarget && panel === "project" ? (
    <ComposerPopover panel="project" label={t.project} extraClassName="fast-composer-popover--project">
      <div style={{ width: 304, maxWidth: "100%" }}>
        <button type="button" role="menuitemradio" aria-checked={!cloudProjectId && !override.trim()} className="project-menu__item"
          onClick={() => selectCloudProject()}>
          <CloudIcon size={15} />
          <span className="project-menu__name">{defaultLabel}</span>
          {!cloudProjectId && !override.trim() ? <span className="env-menu__check" aria-hidden="true">✓</span> : null}
        </button>
        <div className="project-menu__list">
          {cloudProjects.projects?.map((item) => (
            <div key={item.id} className="project-menu__entry">
              <button type="button" role="menuitemradio" aria-checked={item.id === cloudProjectId} className="project-menu__item"
                title={item.repo} onClick={() => selectCloudProject(item.id)}>
                <span style={{ display: "grid", gap: 2, minWidth: 0, flex: 1 }}>
                  <span className="project-menu__name">{item.name}</span>
                  <span className="project-menu__name new-session__mono" style={{ fontSize: 11, color: "var(--mac-secondary)" }}>{item.repo}</span>
                </span>
                {item.id === cloudProjectId ? <span className="env-menu__check" aria-hidden="true">✓</span> : null}
              </button>
              <button type="button" className="project-menu__gear" role="menuitem" title={t.editProject}
                aria-label={`${t.editProject} ${item.name}`} onClick={() => openCloudDialog({ kind: "edit", project: item })}>
                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round">
                  <path d="M4 16 16 4a2.8 2.8 0 0 1 4 4L8 20l-5 1zM14 6l4 4" />
                </svg>
              </button>
              <button type="button" className="project-menu__gear" role="menuitem" title={t.deleteProject}
                aria-label={`${t.deleteProject} ${item.name}`} onClick={() => openCloudDialog({ kind: "delete", project: item })}>
                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round">
                  <path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7" />
                </svg>
              </button>
            </div>
          ))}
        </div>
        <hr className="fast-composer-popover__sep" />
        <button type="button" role="menuitem" className="project-menu__item" onClick={() => openCloudDialog({ kind: "add" })}>
          <PlusIcon size={15} />{t.addGithub}
        </button>
        <details style={{ padding: "6px 10px", color: "var(--mac-secondary)", fontSize: 12 }}>
          <summary style={{ cursor: "pointer" }}>{zh ? "手动指定" : "Override"} {isCodex ? t.envId : t.agyProject}</summary>
          <input className="new-session__menu-input" style={{ width: "100%", marginTop: 6 }} aria-label={isCodex ? t.envId : t.agyProject}
            value={override} placeholder={isCodex ? "asenvcfg_…" : t.agyProject} autoComplete="off" spellCheck={false}
            aria-invalid={Boolean(cloudFieldError)} list={recentEnvs.length ? cloudInputId : undefined}
            onChange={(event) => {
              setError("");
              const value = event.currentTarget.value;
              draftStore.update(isCodex ? { cloudEnvId: value } : { cloudProjectId: undefined, cloudProject: value });
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing && !cloudFieldError) {
                event.preventDefault();
                closeMenu();
                textRef.current?.focus();
              }
            }} />
          {recentEnvs.length ? <>
            <datalist id={cloudInputId}>{recentEnvs.map((id) => <option key={id} value={id} />)}</datalist>
            <button type="button" className="new-session__link-button" onClick={() => {
              rememberEnvId(accountId);
              setHistoryVersion((value) => value + 1);
            }}>{t.clearEnvs}</button>
          </> : null}
        </details>
      </div>
    </ComposerPopover>
  ) : null;
  const statusIssue = unresolvedProject && cloudProjects.projects ? t.missingProject : statusError;
  const statusPending = checking || (unresolvedProject && !cloudProjects.projects);
  const ready = probe?.status.ready && !statusPending && !statusIssue;
  const statusLabelText = statusIssue || (statusPending ? t.checkingCloud : ready ? t.cloudReady : t.unknownAuth);
  const loginNeeded = statusIssue === t.codexLogin || statusIssue === t.codexKey || statusIssue === t.agyLogin;
  const cloudStatus = cloudTarget ? (
    <div className="fast-composer-footer__right" style={{ flexWrap: "nowrap", gap: 7, paddingInline: 10, fontSize: 11.5, color: "var(--mac-secondary)", whiteSpace: "nowrap" }}>
      <span className="new-session__dot" aria-hidden="true" style={{ flex: "none", background: ready ? "var(--mac-accent)" : statusIssue ? "var(--mac-orange)" : undefined }} />
      <span className="new-session__path" role={statusIssue ? "alert" : "status"} title={statusIssue || codexStatus?.activeAccountLabel || statusLabelText}>
        {statusLabelText}
      </span>
      {loginNeeded && <CopyCloudLogin key={`${cloudTarget}:${accountId}`} target={cloudTarget} t={t} accountId={accountId} />}
      <button type="button" className="new-session__link-button" disabled={busy || checking} onClick={() => { refresh(); void cloudProjects.refresh(); }}>
        {t.refreshCloud}
      </button>
      {!loginNeeded && (
        <button type="button" className="new-session__link-button"
          onClick={() => onOpenExternal(isCodex ? CODEX_CLOUD_WEB_URL : AGY_CLOUD_WEB_URL)}>
          {isCodex ? t.openCodex : t.openAgy}
        </button>
      )}
    </div>
  ) : null;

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
            <div className="fast-composer__agent-mark" data-agent={effectiveAgent} aria-hidden="true">
              <AgentGlyph agent={effectiveAgent === "shell" ? "terminal" : effectiveAgent} size="lg" showTitle={false} />
            </div>
            <h1 className="fast-composer__heading">{t.heading}</h1>
          </div>
          <form onSubmit={(event) => { event.preventDefault(); submit(); }}>
            <div
              className="fast-composer-shell"
              onDragEnter={handleShellDragEnter}
              onDragOver={handleShellDragOver}
              onDragLeave={handleShellDragLeave}
              onDrop={handleShellDrop}
            >
              <AttachmentDropOverlay
                active={isDraggingFiles}
                language={language}
                isRemoteHost={!isLocalTarget && !cloudTarget}
                hostName={host?.displayName}
                cloudTarget={cloudTarget}
              />
              <input
                ref={fallbackFileInputRef}
                type="file"
                multiple
                hidden
                onChange={(event) => {
                  const files = Array.from(event.target.files ?? []);
                  event.target.value = "";
                  if (files.length > 0) {
                    setError("");
                    void attachmentsCtrl.addDroppedFiles(files);
                  }
                }}
              />
              <div className="fast-composer-body">
                {effectiveAgent !== "shell" && combinedStripItems.length > 0 ? (
                  <AttachmentStrip
                    items={combinedStripItems}
                    language={language}
                    disabled={busy}
                    visible={visible}
                    maxItems={MAX_IMAGES}
                    onRemove={(id) => {
                      if (id.startsWith("legacy-img:")) {
                        const key = Number(id.slice("legacy-img:".length));
                        dropImages((candidate) => candidate.key !== key);
                      } else {
                        attachmentsCtrl.removeAttachment(id);
                      }
                    }}
                    onCancel={(id) => attachmentsCtrl.cancelAttachment(id)}
                    onRetry={(id) => attachmentsCtrl.retryAttachment(id)}
                    getLocalFile={attachmentsCtrl.getLocalFile}
                  />
                ) : null}
                <textarea
                  ref={textRef}
                  className="fast-composer-card__input"
                  rows={3}
                  aria-label={effectiveAgent === "shell" ? t.placeholderShell : t.placeholderAgent(agentName)}
                  placeholder={effectiveAgent === "shell" ? t.placeholderShell : t.placeholder}
                  value={prompt}
                  disabled={busy}
                  onChange={(event) => setPrompt(event.target.value)}
                  onPaste={handlePromptPaste}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.metaKey
                      || event.nativeEvent.isComposing || event.keyCode === 229) return;
                    event.preventDefault();
                    if (hasFirstMessage || (effectiveAgent !== "shell" && attachmentsCtrl.hasPendingTasks())) submit(true);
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
                  {spec && !hidePermission ? (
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
                      title={[agentName, agentSummary, customProtocolTag].filter(Boolean).join(" · ")}>
                      <AgentMark agent={effectiveAgent} />
                      <span className="new-session__path">{agentName}</span>
                      {customProtocolTag ? <span className="new-session__tag">{customProtocolTag}</span> : null}
                      {agentSummary ? <span className="new-session__path" style={{ whiteSpace: "nowrap" }}>· {agentSummary}</span> : null}
                      {chevron}
                    </button>
                  </div>
                  <button type="submit" className="fast-composer-card__send" data-testid="new-session-submit" data-agent={effectiveAgent} aria-label={t.start} title={t.start}
                    disabled={busy || cloudBlocked || Boolean(validationError)}>
                    {pending === "start" ? <span className="new-session__spinner" aria-label={t.starting} /> : <ArrowUpIcon size={16} />}
                  </button>
                </div>
              </div>
              <ComposerIdleScene
                eligible={visible && !busy && !hasFirstMessage && panel == null && !createProjectOpen && !cloudDialog && !isDraggingFiles}
              />
            </div>
            <div className="fast-composer-footer">
              <div className="fast-composer-footer__left" style={cloudTarget ? { flexWrap: "nowrap", maxWidth: "100%" } : undefined}>
                <div className="new-session__anchor" data-ns-menu="host" style={cloudTarget ? { flexShrink: 0 } : undefined}>
                  <button {...triggerProps("host")} className="fast-composer-trigger fast-composer-trigger--footer" title={t.connectTo}>
                    {cloudTarget ? <CloudIcon size={14} /> : isLocalTarget ? <LaptopIcon size={14} /> : <ServerIcon size={14} />}
                    <span className="new-session__path">{targetLabel}</span>
                    {!cloudTarget && entry && entry.runtimeState !== "online" ? (
                      <span className={`new-session__dot new-session__dot--${entry.runtimeState}`} title={statusLabel(entry)} />
                    ) : null}
                    {chevron}
                  </button>
                </div>
                <div className="new-session__anchor" data-ns-menu="project" style={cloudTarget ? { maxWidth: 200 } : undefined}>
                  <button {...triggerProps("project")} className="fast-composer-trigger fast-composer-trigger--footer new-session__project"
                    title={cloudTarget ? selectedCloudProject?.repo ?? t.project : directory ? `${host?.displayName ?? t.computer}:${directory}` : t.selectProject}>
                    {!cloudTarget && <FolderIcon size={14} />}
                    <span className="new-session__path">{cloudTarget ? cloudLabel : projectLabel}</span>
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
                {!cloudTarget && context?.initialWorktreeStatusLabel ? (
                  <span className="new-session__tag" data-testid="new-session-target-column">
                    {language === "zh-CN" ? "目标列" : "Column"} · {context.initialWorktreeStatusLabel}
                  </span>
                ) : null}
              </div>
              {cloudStatus}
            </div>
          </form>
          {/* Commit and model pickers have their own forms. Keep their submits separate. */}
          {hostMenu}
          {projectMenu}
          {cloudProjectMenu}
          {checkoutMenu}
          {optionsMenu}
          {agentMenu}
          {permissionMenu}
        </div>
      </div>
      {visible && cloudTarget && cloudDialog ? (
        <CloudProjectDialog action={cloudDialog} projects={cloudProjects.projects ?? []} t={t} zh={zh} onPickDirectory={onPickLocalDirectory}
          onClose={() => setCloudDialog(undefined)}
          onChange={(id, saved) => {
            cloudProjects.change(id, saved);
            if (cloudDialog.kind === "add" || cloudProjectId === id) selectCloudProject(saved?.id);
            setCloudDialog(undefined);
          }} />
      ) : null}
      <CreateProjectModal
        open={createProjectOpen}
        language={language}
        localOnly={Boolean(cloudTarget)}
        initialTab={isLocalTarget || !serverEntriesAll.length ? "local" : "remote"}
        remoteHosts={serverEntriesAll}
        initialHostId={!isLocalTarget ? hostId : undefined}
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
    const style = popover.style;
    const initialMinWidth = style.minWidth;
    const write = (key: "top" | "bottom" | "left" | "right" | "maxHeight" | "minWidth" | "maxWidth", value: string): void => {
      if (style[key] !== value) style[key] = value;
    };
    const position = (): void => {
      const bounds = stage.getBoundingClientRect();
      const origin = inner.getBoundingClientRect();
      const rect = anchor.getBoundingClientRect();
      if (!bounds.width || !bounds.height) return;
      const above = rect.top - bounds.top - 12;
      const below = bounds.bottom - rect.bottom - 12;
      const opensUp = up ? above >= 400 || above > below : below < 400 && above > below;
      // Finish all geometry reads before writing styles. ResizeObserver handles any subsequent size change.
      const maxWidth = Math.max(0, bounds.width - 12);
      const width = Math.min(popover.offsetWidth, maxWidth);
      const left = Math.max(bounds.left + 6, Math.min(alignRight ? rect.right - width : rect.left, bounds.right - width - 6));
      write("top", opensUp ? "auto" : `${rect.bottom - origin.top + 6}px`);
      write("bottom", opensUp ? `${origin.bottom - rect.top + 6}px` : "auto");
      write("maxHeight", `${Math.min(400, Math.max(0, opensUp ? above : below))}px`);
      write("minWidth", `min(${minWidth}, ${maxWidth}px)`);
      write("maxWidth", `${maxWidth}px`);
      write("left", `${left - origin.left}px`);
      write("right", "auto");
    };
    position();
    // The popover follows the form in DOM order, so tabbing from its trigger would skip it.
    if (anchor.contains(document.activeElement)) {
      popover.querySelector<HTMLElement>('button:not(:disabled, [aria-disabled="true"]), input')?.focus({ preventScroll: true });
    }
    let frame: number | undefined;
    const schedule = (): void => {
      frame ??= window.requestAnimationFrame(() => {
        frame = undefined;
        position();
      });
    };
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(schedule);
    observer?.observe(stage);
    observer?.observe(inner);
    observer?.observe(anchor);
    observer?.observe(popover);
    stage.addEventListener("scroll", schedule, { passive: true });
    return () => {
      observer?.disconnect();
      stage.removeEventListener("scroll", schedule);
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      style.minWidth = initialMinWidth;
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
