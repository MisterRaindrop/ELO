import { existsSync, realpathSync, statSync } from "node:fs";
import { mkdir, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import type { BotConversationRecord, BotMessageMeta, BotRecord, ConversationWorkspace, ConversationWorktree, OrphanWorktree } from "../../../shared/bot-contracts";
import type { Language } from "../../../shared/contracts";
import { agentBackendLabel, coreHostId, type ExecutionState, type ExecutionWorktree, type TakeoverTarget } from "../../../shared/execution-contracts";
import { isLocalHost } from "../../../shared/session-keeper";
import type { AgentAvailability, AgentBackend } from "../../agents/agent-backend";
import type { BotPlace } from "../../bots/bot-computers";
import { parseWorkspacePath } from "../../bots/BotRepository";
import { ensureTempWorkspace, expandHome } from "../../bots/workspaces";
import { currentLocalUser } from "../../local-user";
import { sessionBackendId, sessionTarget } from "../../sessions/session-backend";
import { resolveBotLaunch } from "../BotLaunchResolver";
import type { SupervisorOptions } from "../BotSupervisor";
import type { StoredExecution } from "../ExecutionStore";
import { conversationIsReadOnly } from "../read-only";
import {
  claimConversationWorktree as claimWorktree, conversationWorktreeBranch, createWorktree, ensureConversationWorktree,
  isGitRepository, orphanWorktrees, OutsideGitRepositoryError, removeCleanWorktree, reuseWorktree, WorktreeOwnershipError,
} from "../Worktrees";
import { clip, errorText, lastUserText } from "./prompt-context";

type WorkspaceOptions = Pick<SupervisorOptions, "agentBackends" | "bots" | "claudeHome" | "computers" | "hosts" | "isLocalHost" | "store" | "workspaceRoot" | "worktreeRoot">;
type LeasedExecutionWorktree = ExecutionWorktree & Pick<ConversationWorktree, "leaseNonce" | "gitAdminDir">;

interface WorkspaceCallbacks {
  now(): number;
  getLanguage(): Language | undefined;
  languageOption(): { language?: Language };
  runsReadOnly(execution: StoredExecution): boolean;
  onceInConversation(execution: StoredExecution, key: string, text: string): void;
  finish(execution: StoredExecution, state: "failed", message: string, options: { from: ExecutionState }): Promise<void>;
  say(execution: StoredExecution, text: string, meta?: BotMessageMeta, sender?: "bot" | "system"): void;
  sayAs(conversationId: string, botId: string | undefined, text: string): void;
}

type PathMove = { from: string; to: string };

/** The directory name Claude Code keeps a working directory's sessions under; undefined past the length it shortens with a hash. */
const claudeProjectName = (cwd: string): string | undefined => {
  const name = cwd.replace(/[^a-zA-Z0-9]/gu, "-");
  return name.length <= 200 ? name : undefined;
};

/** Target session id of the workspace: each Bot keeps one Agent session per conversation and directory. */
export const WORKSPACE_SESSION = "workspace";

/** Built-in fallbacks after the Bot's default and the conversation's provider. */
const FALLBACK_AGENTS = ["claude", "codex", "deepseek"];

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function tryRealpath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function normalizeWorkspacePath(hostId: string, path: string): string {
  if (hostId !== coreHostId) {
    const normalized = posix.normalize(path);
    return normalized.length > 1 ? normalized.replace(/\/+$/u, "") : normalized;
  }
  return tryRealpath(path) ?? resolve(path);
}

export function sameWorkspacePath(hostId: string, a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return a === b;
  if (a === b) return true;
  return normalizeWorkspacePath(hostId, a) === normalizeWorkspacePath(hostId, b);
}

/**
 * The original project directory an execution was started for, mapping any worktree subdirectory
 * back onto `worktree.repo` for historical records created before `sourceCwd` was persisted.
 */
export function executionProjectPath(execution: StoredExecution): string | undefined {
  const worktree = execution.worktree;
  if (!worktree) return execution.cwd;
  if (worktree.sourceCwd) return worktree.sourceCwd;
  if (worktree.repo && worktree.path && execution.cwd) {
    const isLocal = execution.hostId === coreHostId;
    const rel = isLocal
      ? (() => {
        const realBase = tryRealpath(worktree.path);
        const realCurrent = tryRealpath(execution.cwd);
        return realBase && realCurrent ? relative(realBase, realCurrent) : relative(resolve(worktree.path), resolve(execution.cwd));
      })()
      : posix.relative(normalizeWorkspacePath(execution.hostId, worktree.path), normalizeWorkspacePath(execution.hostId, execution.cwd));
    if (!rel) return worktree.repo;
    if (!rel.startsWith("..") && !(isLocal ? isAbsolute(rel) : posix.isAbsolute(rel))) {
      return isLocal ? join(worktree.repo, rel) : posix.join(worktree.repo, rel);
    }
  }
  return worktree.repo ?? execution.cwd;
}

export type ResolvedTarget = ReturnType<SupervisorWorkspace["resolveTarget"]>;

/** Resolves agent placement and owns temporary-workspace moves and worktree creation. */
export class SupervisorWorkspace {
  /** Backend availability for a short while, so one dispatch does not start the same CLI check many times. */
  private readonly availability = new Map<string, { at: number; value: AgentAvailability }>();

  /** Serialize creation and explicit claims for the same conversation. */
  private readonly worktreeLocks = new Map<string, Promise<void>>();

  /** Per conversation: its temporary workspace being moved (see moveTempWorkspaces); work there waits for it. */
  private readonly workspaceMoves = new Map<string, { from: string; to: string; done: Promise<void> }>();

  constructor(private readonly options: WorkspaceOptions, private readonly callbacks: WorkspaceCallbacks) {}

  private get language(): Language | undefined {
    return this.callbacks.getLanguage();
  }

  resolveTarget(target: TakeoverTarget) {
    if (target.transport === "native") {
      if (!this.options.agentBackends) throw new Error((this.language === "en" ? "This build does not include native agent execution." : "这个版本没有启用原生 Agent 执行器"));
      if (!target.provider || !target.cwd) throw new Error((this.language === "en" ? "The native agent configuration is incomplete. Link the agent again." : "原生 Agent 配置不完整，请重新关联"));
      const backend = this.options.agentBackends.get(target.provider);
      if (!backend) throw new Error((this.language === "en" ? `No agent backend named "${target.provider}" was found. Link the agent again.` : `没有名为“${target.provider}”的 Agent 后端，请重新关联`));
      if (target.hostId !== coreHostId) {
        const host = this.options.hosts.host(target.hostId);
        if (!host) throw new Error((this.language === "en" ? "The selected host no longer exists. Refresh the host list and try again." : "所选主机不存在，请刷新主机后重试"));
        if (!backend.capabilities.locations.includes("ssh")) throw new Error((this.language === "en" ? `${backend.label} cannot run on a remote host.` : `${backend.label} 不能在远程主机上运行`));
      }
      return {
        kind: "native" as const,
        hostId: target.hostId,
        sessionId: target.sessionId,
        provider: target.provider,
        cwd: target.cwd,
        // Worktrees are created on this Mac only.
        worktree: target.worktree === true && target.hostId === coreHostId,
        target: `${backend.label} · ${target.label ?? target.cwd}`,
      };
    }
    const host = this.options.hosts.host(target.hostId);
    const session = this.options.hosts.session(target.hostId, target.sessionId);
    if (!host || !session) throw new Error((this.language === "en" ? "The selected session could not be found. Refresh the host and try again." : "所选会话不存在，请刷新主机后重试"));
    if (!sessionBackendId(session)) throw new Error((this.language === "en" ? `"${session.displayName ?? session.remoteSessionId}" is not a tmux session. Link a tmux session to take over its agent.` : `“${session.displayName ?? session.remoteSessionId}”不是 tmux 会话，Bot 只能接管 tmux 中的 Agent`));
    return { kind: "tmux" as const, host, session, target: sessionTarget(session) };
  }

  /**
   * Creates the execution's own branch and worktree from the repository's HEAD and moves the Agent
   * into it. The user's checkout and its uncommitted changes are not touched.
   */
  async startWorktree(execution: StoredExecution): Promise<boolean> {
    const { cwd } = execution;
    const saved: LeasedExecutionWorktree | undefined = execution.worktree;
    const conversation = this.options.bots.getConversation(execution.conversationId);
    const workspace = conversation && this.currentWorkspace(conversation);
    const member = conversation?.kind === "group" ? execution.botId : undefined;
    const attempt = this.options.store.handoffForExecution(execution.id)?.evidence.attempt?.group;
    let source = saved?.sourceCwd;
    if (!source) {
      // Older conversation runs stored the worktree as cwd and may have saved its foreign repo too.
      if (saved?.scope === "conversation" && workspace?.kind === "project" && workspace.hostId === coreHostId) {
        source = workspace.path;
      } else {
        source = cwd;
        if (saved?.path && cwd) {
          const inside = relative(normalizeWorkspacePath(coreHostId, saved.path), normalizeWorkspacePath(coreHostId, cwd));
          if (inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside)) {
            source = saved.scope !== "conversation" && saved.repo ? join(saved.repo, inside) : undefined;
          }
        }
      }
    }
    const branch = saved?.scope === "conversation" ? conversationWorktreeBranch(execution.conversationId, member, attempt) : saved?.branch;
    if (source && saved?.path && branch) {
      const ready = await reuseWorktree(source, saved.path, branch, {
        conversationId: execution.conversationId, botId: member, attempt, leaseNonce: saved.leaseNonce,
      });
      if (ready) {
        const { cwd: inside, repo, branch: currentBranch, leaseNonce, gitAdminDir } = ready;
        const binding = { repo, branch: currentBranch, leaseNonce, gitAdminDir };
        const needsSync = (tree: LeasedExecutionWorktree | ConversationWorktree) =>
          tree.repo !== repo || tree.branch !== currentBranch || tree.leaseNonce !== leaseNonce || tree.gitAdminDir !== gitAdminDir;
        if (needsSync(saved) || saved.sourceCwd !== source || cwd !== inside) {
          this.options.store.update(execution.id, { worktree: { ...saved, ...binding, sourceCwd: source }, nativeCwd: inside });
        }
        // workspaceTarget may already have refreshed the execution while the chat still records the old branch.
        if (saved.scope === "conversation" && conversation?.kind === "direct" && workspace?.kind === "project"
          && workspace.hostId === coreHostId && sameWorkspacePath(coreHostId, workspace.path, source)) {
          const current = workspace.worktree;
          const base = current?.base ?? saved.base;
          const sameTree = !current || sameWorkspacePath(coreHostId, current.path, saved.path);
          if (base && sameTree && (!current || needsSync(current) || current.cwd !== inside)) {
            const worktree = { ...current, ...binding, path: saved.path, cwd: inside, base };
            this.options.bots.updateWorkspace(conversation.id, workspace, { ...workspace, worktree });
          }
        }
        return true;
      }
    }
    if (source && this.callbacks.runsReadOnly(execution)) {
      if (saved?.path && !(await isGitRepository(source))) {
        await this.callbacks.finish(execution, "failed", (this.language === "en" ? `The linked worktree is invalid and workspace ${source} is no longer a Git repository.` : `已绑定的 worktree 已失效，且工作区 ${source} 不再是 git 仓库，无法继续。`), { from: execution.state });
        return false;
      }
      this.options.store.update(execution.id, { worktree: { requested: true, scope: saved?.scope, sourceCwd: source }, nativeCwd: source });
      return true;
    }
    if (!this.options.worktreeRoot || !source) {
      await this.callbacks.finish(execution, "failed", (this.language === "en" ? "Could not locate the project directory or create an isolated worktree. Link the project again." : "无法确认项目目录或创建独立 worktree，请重新关联项目。"), { from: execution.state });
      return false;
    }
    if (saved?.scope === "conversation") return this.startConversationWorktree(execution, this.options.worktreeRoot, source);
    try {
      const created = await createWorktree(source, execution.id, this.options.worktreeRoot, this.language);
      const { cwd, ...worktree } = created;
      this.options.store.update(execution.id, { worktree, nativeCwd: cwd });
      this.options.store.event(execution.id, "worktree_created", { ...worktree });
      this.callbacks.say(execution, (this.language === "en" ? `Started in isolated worktree \`${worktree.path}\` (branch \`${worktree.branch}\`, based on ${worktree.base.slice(0, 7)}). Any uncommitted changes stay in the original directory.` : `已在独立 worktree 中开始：\`${worktree.path}\`（分支 \`${worktree.branch}\`，基于 ${worktree.base.slice(0, 7)}）。原目录和其中未提交的改动不受影响。`), undefined, "system");
      return true;
    } catch (error) {
      await this.callbacks.finish(execution, "failed", (this.language === "en" ? `Could not create an isolated worktree: ${errorText(error)}` : `无法创建独立 worktree：${errorText(error)}`), { from: execution.state });
      return false;
    }
  }

  // -------------------------------------------------------------- workspace

  private async backendAvailability(backend: AgentBackend): Promise<AgentAvailability> {
    const cached = this.availability.get(backend.id);
    if (cached && this.callbacks.now() - cached.at < 30_000) return cached.value;
    const value = await backend.availability().catch((error: unknown): AgentAvailability => ({ ok: false, reason: errorText(error) }));
    this.availability.set(backend.id, { at: this.callbacks.now(), value });
    return value;
  }

  /** Check the machine that will run the Agent, rather than this Mac's installation. */
  async backendAvailabilityFor(backend: AgentBackend, place: BotPlace, readOnly = false): Promise<AgentAvailability> {
    if ("blocked" in place) return { ok: false, reason: place.blocked };
    if (place.hostId !== coreHostId && !backend.capabilities.locations.includes("ssh")) return { ok: false, reason: (this.language === "en" ? "Cannot run on a remote host." : "不能在远程主机上运行") };
    if (readOnly && !backend.capabilities.enforcesReadOnly) return { ok: false, reason: (this.language === "en" ? "This task requires read-only access, which the agent cannot enforce." : "不能保证只读，而这个任务要求只读") };
    if (place.hostId === coreHostId) return this.backendAvailability(backend);
    // Built-in remote CLIs are checked at session startup; catalog Agents use host detection when available.
    if (!FALLBACK_AGENTS.includes(backend.id) && await this.options.computers?.installed(place.hostId, backend.id) === false) {
      return { ok: false, reason: (this.language === "en" ? `Not installed on ${place.label}` : `${place.label} 上没有装`) };
    }
    return { ok: true };
  }

  /** Forgets cached availability, e.g. after an API key was saved. */
  refreshAgentAvailability(): void {
    this.availability.clear();
  }

  /**
   * The Agent Moshi starts for `bot` here: its default, then the conversation's provider, then
   * a fallback that can run. `note` tells the user why the default was passed over.
   */
  async agentFor(bot: BotRecord, conversation: BotConversationRecord, options: { readOnly?: boolean; agentId?: string } = {}): Promise<{ backend: AgentBackend; note?: string; where?: string } | { reason: string }> {
    const registry = this.options.agentBackends;
    if (!registry) return { reason: (this.language === "en" ? "This build does not include native agent execution." : "这个版本没有启用原生 Agent") };
    // ---- Bot computers: a Bot with a computer of its own runs its Agent there.
    const place = this.placeFor(bot, conversation);
    if ("blocked" in place) return { reason: place.blocked };
    const where = place.pinned ? place.label : undefined;
    // ---- end Bot computers
    const readOnly = options.readOnly || conversationIsReadOnly(conversation);
    const refused: string[] = [];
    const preferred = conversation.brainProvider === "openai" || conversation.brainProvider === "custom"
      ? "codex" : conversation.brainProvider;
    const candidates = options.agentId ? [options.agentId] : [...new Set([...(bot.defaultAgent ? [bot.defaultAgent] : []), preferred, ...FALLBACK_AGENTS])];
    for (const id of candidates) {
      const backend = registry.get(id);
      const why = !backend ? (this.language === "en" ? "Unavailable in this build" : "这个版本没有它")
        : await this.backendAvailabilityFor(backend, place, readOnly).then((value) => value.ok ? undefined : value.reason);
      if (backend && !why) {
        const launch = resolveBotLaunch({ messageOverride: { agentId: id }, bot, conversation, readOnly,
          availableBackends: [{ id, available: true, enforcesReadOnly: backend.capabilities.enforcesReadOnly }] });
        const requested = bot.defaultAgent ?? preferred;
        const passedOver = requested && requested !== id ? refused[0] : undefined;
        const note = !passedOver ? undefined
          : bot.defaultAgent
            ? (this.language === "en" ? `${bot.name}'s default agent is ${passedOver}. Using ${backend.label} for this task.` : `${bot.name} 的默认 Agent ${passedOver}，这次改用 ${backend.label}。`)
            : (this.language === "en" ? `The selected agent is unavailable (${passedOver}). Using ${backend.label} for this task.` : `当前所选 Agent ${passedOver}，这次改用 ${backend.label}。`);
        return { backend: registry.get(launch.effectiveAgentId)!, ...(note ? { note } : {}), ...(where ? { where } : {}) };
      }
      refused.push(`${backend?.label ?? agentBackendLabel(id)}${why ? (this.language === "en" ? `: ${why}` : `：${why}`) : ""}`);
    }
    return { reason: (this.language === "en" ? `No agent is available (${refused.join("; ")}).` : `没有可用的 Agent（${refused.join("；")}）`) };
  }

  /** Whose temporary directory a conversation works in: a thread shares its conversation's. */
  workspaceOwner(conversation: BotConversationRecord): BotConversationRecord {
    return (conversation.parentId && this.options.bots.getConversation(conversation.parentId)) || conversation;
  }

  currentWorkspace(conversation: BotConversationRecord): ConversationWorkspace {
    return conversation.workspace ?? { kind: "temp", hostId: coreHostId };
  }

  /** ---- Bot computers: where `bot` works in `conversation` (its own computer, or the workspace's). */
  placeFor(bot: BotRecord, conversation: BotConversationRecord): BotPlace {
    const workspace = this.currentWorkspace(conversation);
    return this.options.computers?.place(bot, workspace) ?? { hostId: workspace.hostId, own: false, label: workspace.hostId === coreHostId ? (this.language === "en" ? "This Mac" : "本机") : this.options.hosts.host(workspace.hostId)?.displayName ?? workspace.hostId };
  }

  /** A workspace of the Bot's own on its computer: this Mac's temporary one for the conversation, or one made on the host. */
  private async ownWorkspaceTarget(conversation: BotConversationRecord, place: { hostId: string; label: string }, backend: AgentBackend): Promise<TakeoverTarget | { blocked: string }> {
    const owner = this.workspaceOwner(conversation);
    try {
      if (place.hostId === coreHostId) {
        if (!this.options.workspaceRoot) return { blocked: (this.language === "en" ? "This build has no temporary workspace directory configured." : "这个版本没有配置临时工作区目录") };
        const recorded = owner.workspace?.kind === "temp" ? owner.workspace.path : undefined;
        const path = ensureTempWorkspace(this.options.workspaceRoot, owner, recorded);
        return { hostId: coreHostId, sessionId: WORKSPACE_SESSION, transport: "native", provider: backend.id, cwd: path, label: (this.language === "en" ? "Temporary workspace on this Mac" : "本机的临时工作区") };
      }
      if (!this.options.computers) return { blocked: (this.language === "en" ? "This build cannot run tasks on other computers." : "这个版本不能在其他电脑上干活") };
      const path = await this.options.computers.remoteWorkspace(place.hostId, owner.id);
      return { hostId: place.hostId, sessionId: WORKSPACE_SESSION, transport: "native", provider: backend.id, cwd: path, label: (this.language === "en" ? `Temporary workspace on ${place.label}` : `${place.label} 上的临时工作区`) };
    } catch (error) {
      return { blocked: errorText(error) };
    }
  }

  // ---- end Bot computers

  /** Writes to a project go to the conversation's own worktree (local git projects that allow writes). */
  isolates(conversation: BotConversationRecord): boolean {
    const workspace = this.currentWorkspace(conversation);
    return workspace.kind === "project" && workspace.hostId === coreHostId && workspace.isolate !== false && !conversationIsReadOnly(conversation);
  }

  /**
   * Where `bot` works in `conversation` when no session is linked: a native target in the workspace
   * with the Bot's Agent. `worktree` asks the task to start (or reuse) the conversation's worktree.
   */
  async workspaceTarget(conversation: BotConversationRecord, bot: BotRecord, options: { readOnly?: boolean; agentId?: string } = {}): Promise<{ target: TakeoverTarget; worktree?: LeasedExecutionWorktree; note?: string } | { blocked: string }> {
    const agent = await this.agentFor(bot, conversation, options);
    if ("reason" in agent) return { blocked: agent.reason };
    // ---- Bot computers: a Bot whose computer isn't where the workspace is works in a workspace of its own there.
    const place = this.placeFor(bot, conversation);
    if ("blocked" in place) return { blocked: place.blocked };
    if (place.own) {
      const own = await this.ownWorkspaceTarget(conversation, place, agent.backend);
      if ("blocked" in own) return own;
      const workspace = this.currentWorkspace(conversation);
      const away = workspace.kind === "project" ? (this.language === "en" ? `${bot.name} works on ${place.label}, where this project's directory is unavailable. The task will run in ${place.label}'s temporary workspace.` : `${bot.name} 在 ${place.label} 上干活，这个对话的项目不在那台电脑上，这次在 ${place.label} 的临时工作区里做。`) : undefined;
      const note = [agent.note, away].filter(Boolean).join("\n");
      return { target: own, ...(note ? { note } : {}) };
    }
    // ---- end Bot computers
    // A temporary workspace being moved out of Documents: start where it ends up.
    const moving = this.workspaceMoves.get(this.workspaceOwner(conversation).id);
    if (moving) {
      await moving.done;
      conversation = this.options.bots.getConversation(conversation.id) ?? conversation;
    }
    const workspace = this.currentWorkspace(conversation);
    let path = workspace.path;
    if (workspace.kind === "temp") {
      if (!this.options.workspaceRoot) return { blocked: (this.language === "en" ? "This build has no temporary workspace directory configured." : "这个版本没有配置临时工作区目录") };
      try {
        path = ensureTempWorkspace(this.options.workspaceRoot, this.workspaceOwner(conversation), workspace.path);
      } catch (error) {
        return { blocked: errorText(error) };
      }
      if (path !== workspace.path) this.options.bots.updateWorkspace(conversation.id, conversation.workspace, { ...workspace, path });
    } else if (!path || (place.hostId === coreHostId && !isDirectory(path))) {
      return { blocked: (this.language === "en" ? `Workspace directory ${path ?? ""} does not exist. Select the project again.` : `工作区目录 ${path ?? ""} 不存在，请重新指定项目`) };
    }
    // A read-only task reads the project itself; only writes need the conversation's worktree.
    const isolate = this.isolates(conversation) && !options.readOnly;
    // A group's members each get a worktree of their own when they start; the recorded one is a direct chat's.
    const saved = isolate && conversation.kind !== "group" ? workspace.worktree : undefined;
    const branch = conversationWorktreeBranch(conversation.id);
    const ready = saved
      ? await reuseWorktree(path!, saved.path, branch, { conversationId: conversation.id, leaseNonce: saved.leaseNonce })
      : undefined;
    // Where the Agent runs: the workspace's host, or this Mac for a Bot pinned here whose project names a host record that is this Mac.
    const target: TakeoverTarget = {
      hostId: place.hostId, sessionId: WORKSPACE_SESSION, transport: "native", provider: agent.backend.id,
      cwd: ready ? ready.cwd : path!,
      label: workspace.kind === "temp" ? (this.language === "en" ? "Temporary workspace" : "临时工作区") : `${(place.hostId === coreHostId ? basename : posix.basename)(path!)}${ready ? (this.language === "en" ? " (isolated worktree)" : "（独立 worktree）") : ""}`,
    };
    const worktree: LeasedExecutionWorktree | undefined = ready && saved
      ? { requested: true, scope: "conversation", sourceCwd: path, repo: ready.repo, path: saved.path, branch: ready.branch,
        base: saved.base, leaseNonce: ready.leaseNonce, gitAdminDir: ready.gitAdminDir }
      : isolate ? { requested: true, scope: "conversation", sourceCwd: path } : undefined;
    return { target, ...(worktree ? { worktree } : {}), ...(agent.note ? { note: agent.note } : {}) };
  }

  /** The workspace in a few lines for a brain: what it is, where, and what Moshi does there. */
  async workspaceSummary(conversation: BotConversationRecord): Promise<string> {
    const workspace = this.currentWorkspace(conversation);
    const host = workspace.hostId === coreHostId ? (this.language === "en" ? "This Mac" : "本机") : (this.language === "en" ? `Host ${this.options.hosts.host(workspace.hostId)?.displayName ?? workspace.hostId}` : `主机 ${this.options.hosts.host(workspace.hostId)?.displayName ?? workspace.hostId}`);
    const lines = [workspace.kind === "temp"
      ? (this.language === "en" ? `- Temporary workspace (${workspace.path ?? "created on first use"}), with no project linked` : `- 临时工作区（${workspace.path ?? "第一次用到时创建"}），不是任何项目`)
      : (this.language === "en" ? `- Project ${workspace.path} (${host})` : `- 项目 ${workspace.path}（${host}）`)];
    if (this.isolates(conversation)) lines.push((this.language === "en" ? "- Member agents work in the conversation's own worktree. Use paths relative to the project root in assignments." : "- 成员的 Agent 在这个对话自己的 worktree 里工作，项目原目录不受影响；任务里用相对于项目根目录的路径，不要写项目的绝对路径"));
    if (conversationIsReadOnly(conversation)) lines.push((this.language === "en" ? "- Read-only access: agents may inspect files and run read-only commands." : "- 当前是只读权限：Agent 只能查看和运行只读命令，不能修改文件"));
    if (conversation.linkedTargets.length) lines.push((this.language === "en" ? `- Linked sessions (use these first when dispatching work): ${conversation.linkedTargets.map((target) => target.label ?? target.cwd ?? target.sessionId).join(", ")}` : `- 已关联的会话（派活时优先用它们，而不是工作区）：${conversation.linkedTargets.map((target) => target.label ?? target.cwd ?? target.sessionId).join("、")}`));
    return lines.join("\n");
  }

  /**
   * A project path a brain read from the user's message becomes the workspace, but only when the
   * user really wrote it in their latest message (a Bot or Agent text cannot move the workspace).
   */
  applyWorkspaceFromChat(conversation: BotConversationRecord, raw: string): BotConversationRecord {
    const said = lastUserText(this.options.bots.messages(conversation.id, { limit: 30 }), "");
    if (!said?.includes(raw)) {
      this.callbacks.sayAs(conversation.id, undefined, (this.language === "en" ? `The workspace stayed unchanged because "${clip(raw, 200)}" is absent from your latest message. Include the project path directly.` : `没有更换工作区：“${clip(raw, 200)}”不在你最近的消息里。需要时请直接写出项目路径。`));
      return conversation;
    }
    const current = this.currentWorkspace(conversation);
    const hostId = current.kind === "project" ? current.hostId : coreHostId;
    let path: string;
    try {
      path = parseWorkspacePath(hostId === coreHostId ? expandHome(raw) : raw, hostId);
      if (hostId === coreHostId && !isDirectory(path)) throw new Error((this.language === "en" ? `No local directory exists at ${path}.` : `本机没有目录 ${path}`));
    } catch (error) {
      this.callbacks.sayAs(conversation.id, undefined, (this.language === "en" ? `Could not change the workspace: ${errorText(error)}` : `没有更换工作区：${errorText(error)}`));
      return conversation;
    }
    const latest = this.options.bots.getConversation(conversation.id);
    if (!latest) return conversation;
    // Preserve manual workspace edits made by the user while this Bot reply was being generated.
    if (JSON.stringify(latest.workspace ?? null) !== JSON.stringify(conversation.workspace ?? null)) {
      return latest;
    }
    if (current.kind === "project" && current.path === path) return latest;
    const updated = this.options.bots.setConversationOptions(conversation.id, { workspace: { kind: "project", hostId, path } });
    const where = hostId === coreHostId ? "" : (this.language === "en" ? ` (host ${this.options.hosts.host(hostId)?.displayName ?? hostId})` : `（主机 ${this.options.hosts.host(hostId)?.displayName ?? hostId}）`);
    this.callbacks.sayAs(conversation.id, undefined, (this.language === "en" ? `Workspace changed to ${path}${where}. Future work will run here${this.isolates(updated) ? ", with writes isolated to this conversation's worktree" : ""}.` : `工作区已改为 ${path}${where}，之后的任务都在这里做${this.isolates(updated) ? "；写入会在这个对话自己的 worktree 里进行，原目录不受影响" : ""}。`));
    return updated;
  }

  /**
   * Moves temporary workspaces made under `fromRoot` (the old `~/Documents/<app>/工作区`) to the
   * current root. macOS asks before an app or its Agent may open Documents, and an unanswered
   * prompt blocks the Agent with no error, so new work should not start there.
   * Agent sessions and paused executions move along: their stored paths follow, and so do
   * Claude's records, which Claude keeps per working directory. A workspace stays where it is
   * while work runs in its conversation (paused work does not count), when it has a worktree,
   * or when the new place is taken. Async throughout: a pending prompt then holds only this,
   * never the app.
   */
  async moveTempWorkspaces(fromRoots: string | readonly string[]): Promise<{ moved: string[]; kept: string[] }> {
    const { bots, store, workspaceRoot } = this.options;
    const moved: string[] = [];
    const kept: string[] = [];
    if (!workspaceRoot) return { moved, kept };
    const resolvedTarget = resolve(workspaceRoot);
    const roots = [...new Set((typeof fromRoots === "string" ? [fromRoots] : fromRoots).map((root) => resolve(root)))]
      .filter((root) => root !== resolvedTarget);
    if (!roots.length) return { moved, kept };
    const busy = (conversationId: string): boolean => store.active().some((execution) =>
      !(execution.state === "waiting_user" && execution.waitingFor === "paused")
      && (execution.conversationId === conversationId || bots.thread(execution.conversationId)?.parentId === conversationId));
    const candidates: Array<{ conversation: BotConversationRecord; from: string; to: string; records: PathMove[]; finish(): void }> = [];
    for (const conversation of bots.snapshot().conversations) {
      const workspace = conversation.workspace;
      const from = workspace?.path;
      if (!workspace || workspace.kind !== "temp" || workspace.hostId !== coreHostId || !from || !roots.some((root) => from.startsWith(`${root}${sep}`))) continue;
      const to = join(workspaceRoot, basename(from));
      const records = this.claudeRecordMoves(from, to);
      if (workspace.worktree || busy(conversation.id) || existsSync(to) || !records) { kept.push(from); continue; }
      // Registered before the first await: new work in these conversations waits for its move
      // instead of recreating the old directory under it.
      let finish!: () => void;
      const done = new Promise<void>((settle) => { finish = settle; });
      this.workspaceMoves.set(conversation.id, { from, to, done });
      candidates.push({ conversation, from, to, records, finish });
    }
    for (const { conversation, from, to, records, finish } of candidates) {
      try {
        const result = await this.moveTempWorkspace(conversation.id, from, to, records, busy);
        (result === "moved" ? moved : kept).push(result === "moved" ? to : from);
      } finally {
        this.workspaceMoves.delete(conversation.id);
        finish();
      }
    }
    return { moved, kept };
  }

  /**
   * Claude's record directories for the sessions started in `from` (or below), each with where it
   * goes once the workspace is at `to`. Undefined when one cannot follow: its new place is taken,
   * or the path is too long for Claude's plain naming (Claude then adds a hash this cannot know).
   */
  private claudeRecordMoves(from: string, to: string): PathMove[] | undefined {
    const projects = join(this.options.claudeHome ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects");
    const moves: PathMove[] = [];
    for (const session of this.options.store.agentSessionCwdsUnder(from)) {
      if (session.provider !== "claude") continue;
      const cwd = `${to}${session.cwd.slice(from.length)}`;
      const [oldName, newName] = [claudeProjectName(session.cwd), claudeProjectName(cwd)];
      if (!oldName || !newName) return undefined;
      const move = { from: join(projects, oldName), to: join(projects, newName) };
      if (!existsSync(move.from)) continue;
      if (existsSync(move.to)) return undefined;
      moves.push(move);
    }
    return moves;
  }

  private async moveTempWorkspace(conversationId: string, from: string, to: string, records: PathMove[], busy: (conversationId: string) => boolean): Promise<"moved" | "kept"> {
    const { bots, store, workspaceRoot } = this.options;
    try {
      await mkdir(workspaceRoot!, { recursive: true });
      await rename(from, to);
    } catch (error) {
      // Removed by the user: the new path is created on first use.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "kept";
    }
    const recordsMoved: PathMove[] = [];
    const putBack = async (): Promise<boolean> => {
      for (const record of recordsMoved.reverse()) {
        await rename(record.to, record.from).catch((error) => console.error((this.language === "en" ? "Could not move the Claude session records back." : "Claude 会话记录没能移回原处"), { ...record, error: errorText(error) }));
      }
      try {
        await rename(to, from);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
        console.error((this.language === "en" ? "Could not move the temporary workspace back. The conversation will use the new location." : "临时工作区没能移回原处，对话改用新位置"), { from, to, error: errorText(error) });
        return false;
      }
    };
    try {
      for (const record of records) {
        await rename(record.from, record.to);
        recordsMoved.push(record);
      }
    } catch (error) {
      console.error((this.language === "en" ? "Could not move the Claude session records with the workspace. The workspace stayed at its original location." : "Claude 会话记录没能跟着工作区搬走，工作区留在原处"), { from, error: errorText(error) });
      if (await putBack()) return "kept";
    }
    // Work that was already being placed may have started in the meantime; then the directory goes back where that work expects it.
    const current = bots.getConversation(conversationId);
    if (current?.workspace?.path === from && !busy(conversationId) && bots.updateWorkspace(conversationId, current.workspace, { ...current.workspace, path: to })) {
      store.moveWorkingDirectory(from, to);
      return "moved";
    }
    if (!current?.workspace || current.workspace.path !== from || await putBack()) return "kept";
    // The files stay at the new place: the conversation and its sessions follow them rather than an empty directory.
    const latest = bots.getConversation(conversationId);
    if (!latest?.workspace || !bots.updateWorkspace(conversationId, latest.workspace, { ...latest.workspace, path: to })) return "kept";
    store.moveWorkingDirectory(from, to);
    return "moved";
  }

  /** The workspace directory on this Mac, creating a temporary one first; for "在 Finder 中打开". */
  workspacePath(conversationId: string): string {
    const conversation = this.options.bots.getConversation(conversationId);
    if (!conversation) throw new Error((this.language === "en" ? "Conversation not found." : "对话不存在"));
    // Mid-move: show wherever the files are now, without recreating the old directory.
    const moving = this.workspaceMoves.get(this.workspaceOwner(conversation).id);
    if (moving) return existsSync(moving.to) ? moving.to : moving.from;
    const workspace = this.currentWorkspace(conversation);
    if (workspace.hostId !== coreHostId) throw new Error((this.language === "en" ? "Finder cannot open a workspace on a remote host." : "远程主机上的工作区不能在 Finder 中打开"));
    if (workspace.kind === "project") return workspace.path!;
    if (!this.options.workspaceRoot) throw new Error((this.language === "en" ? "This build has no temporary workspace directory configured." : "这个版本没有配置临时工作区目录"));
    const path = ensureTempWorkspace(this.options.workspaceRoot, this.workspaceOwner(conversation), workspace.path);
    if (path !== workspace.path) this.options.bots.updateWorkspace(conversation.id, conversation.workspace, { ...workspace, path });
    return path;
  }

  private async lockWorktree(conversationId: string): Promise<() => void> {
    const previous = this.worktreeLocks.get(conversationId) ?? Promise.resolve();
    let release = (): void => undefined;
    const mine = new Promise<void>((done) => { release = done; });
    const chain = previous.then(() => mine);
    this.worktreeLocks.set(conversationId, chain);
    await previous;
    return () => {
      release();
      if (this.worktreeLocks.get(conversationId) === chain) this.worktreeLocks.delete(conversationId);
    };
  }

  /** Only an open card in this conversation can authorize claiming its legacy worktree. */
  async claimConversationWorktree(conversationId: string, messageId: string, accept: boolean): Promise<ConversationWorktree | undefined> {
    const release = await this.lockWorktree(conversationId);
    try {
      const { bots } = this.options;
      const message = bots.findMessage(messageId);
      const meta = message?.meta;
      if (message?.conversationId !== conversationId || meta?.kind !== "worktree_claim" || meta.state !== "open") {
        throw new Error(this.language === "en" ? "This worktree claim is missing or already closed." : "这条工作区认领请求不存在或已处理。");
      }
      if (!accept) {
        bots.updateMessageMeta(messageId, { ...meta, state: "dismissed" });
        return undefined;
      }
      const workspace = bots.getConversation(conversationId)?.workspace;
      if (workspace?.kind !== "project" || workspace.hostId !== coreHostId || !workspace.path || !isDirectory(workspace.path)) {
        throw new Error(this.language === "en" ? "Link an existing local project before claiming this worktree." : "请先关联本机已有的项目目录，再认领工作区。");
      }
      if (workspace.worktree && !sameWorkspacePath(coreHostId, workspace.worktree.path, meta.path)) {
        throw new Error(this.language === "en" ? "This conversation now uses a different worktree." : "这个对话已绑定其他工作区。");
      }
      const claimed = await claimWorktree(workspace.path, meta.path, conversationId, {
        savedBase: workspace.worktree?.base, ...this.callbacks.languageOption(),
      });
      const worktree = { ...workspace.worktree, ...claimed };
      if (!bots.updateWorkspace(conversationId, workspace, { ...workspace, worktree })) {
        throw new Error(this.language === "en" ? "The workspace changed during the claim. Check the current project." : "认领期间工作区已变更，请检查当前项目。");
      }
      bots.updateMessageMeta(messageId, { ...meta, state: "claimed" });
      this.callbacks.sayAs(conversationId, undefined, this.language === "en"
        ? `Claimed worktree \`${worktree.path}\` on branch \`${worktree.branch}\`. You can retry the task.`
        : `已认领工作区 \`${worktree.path}\`（分支 \`${worktree.branch}\`），可以重试任务了。`);
      return worktree;
    } finally {
      release();
    }
  }

  /**
   * Starts (or reuses) the conversation's worktree and moves the task into it. Tasks of one
   * conversation wait for each other here, so two never create it at once. A project that is not a
   * git repository cannot be isolated: the task then works in it directly, and the chat says so once.
   */
  private async startConversationWorktree(execution: StoredExecution, root: string, cwd: string): Promise<boolean> {
    const release = await this.lockWorktree(execution.conversationId);
    try {
      const conversation = this.options.bots.getConversation(execution.conversationId);
      const member = conversation?.kind === "group" ? execution.botId : undefined;
      // A parallel attempt works apart from the member's own worktree.
      const attempt = this.options.store.handoffForExecution(execution.id)?.evidence.attempt?.group;
      const savedWorktree = !member ? conversation?.workspace?.worktree : undefined;
      const pending: LeasedExecutionWorktree | undefined = execution.worktree;
      const preferredPath = pending?.path ?? savedWorktree?.path;
      const savedBase = pending?.base ?? savedWorktree?.base;
      const savedLeaseNonce = pending?.leaseNonce ?? savedWorktree?.leaseNonce;
      const { created, included, cwd: inside, ...worktree } = await ensureConversationWorktree(
        cwd,
        execution.conversationId,
        root,
        member,
        attempt,
        { preferredPath, savedBase, savedLeaseNonce, ...this.callbacks.languageOption() },
      );
      this.options.store.update(execution.id, { worktree: { requested: true, scope: "conversation", ...worktree, sourceCwd: cwd }, nativeCwd: inside });
      this.options.store.event(execution.id, "worktree_created", { ...worktree, scope: "conversation", reused: !created });
      if (!member && conversation?.workspace?.kind === "project" && conversation.workspace.hostId === coreHostId
        && sameWorkspacePath(coreHostId, conversation.workspace.path, cwd)) {
        const prior = !created && sameWorkspacePath(coreHostId, savedWorktree?.path, worktree.path) ? savedWorktree : undefined;
        this.options.bots.updateWorkspace(conversation.id, conversation.workspace, { ...conversation.workspace, worktree: { ...prior, ...worktree, cwd: inside } });
      }
      if (created) {
        this.callbacks.say(execution, (this.language === "en" ? `${member ? `${this.options.bots.getBot(member)?.name ?? "This member"}'s` : "This conversation's"} changes will run in isolated worktree \`${worktree.path}\` (branch \`${worktree.branch}\`, based on ${worktree.base.slice(0, 7)}). Any uncommitted changes stay in the original directory. ${included ? `Copied ${included} Git-ignored files listed in .worktreeinclude.` : ""}` : `${member ? `${this.options.bots.getBot(member)?.name ?? "这个成员"}的` : "这个对话的"}改动会在独立 worktree 中进行：\`${worktree.path}\`（分支 \`${worktree.branch}\`，基于 ${worktree.base.slice(0, 7)}）。原目录和其中未提交的改动不受影响。${included ? `已按 .worktreeinclude 拷入 ${included} 个被 git 忽略的文件。` : ""}`), undefined, "system");
      }
      return true;
    } catch (error) {
      const conversation = this.options.bots.getConversation(execution.conversationId);
      const member = conversation?.kind === "group" ? execution.botId : undefined;
      const hadBoundWorktree = Boolean(execution.worktree?.path || (!member && conversation?.workspace?.worktree?.path));
      if (error instanceof WorktreeOwnershipError && error.canClaim === true) {
        const open = this.options.bots.messages(execution.conversationId, { limit: 100 }).some(({ meta }) =>
          meta?.kind === "worktree_claim" && meta.state === "open" && sameWorkspacePath(coreHostId, meta.path, error.path));
        if (!open) {
          this.callbacks.say(execution, this.language === "en"
            ? "This legacy worktree changed branches and has no ownership record. If it belongs to this conversation, select Claim worktree."
            : "这个历史工作区的分支已变更，缺少归属凭证。确认它属于当前对话后，点击「认领此工作区」即可继续使用。", {
            kind: "worktree_claim", path: error.path, branch: error.currentBranch, expectedBranch: error.expectedBranch, state: "open",
          }, "system");
        }
      }
      if (error instanceof OutsideGitRepositoryError && !hadBoundWorktree) {
        this.callbacks.onceInConversation(execution, "workspace_not_git", (this.language === "en" ? `Workspace ${cwd} is not a Git repository. Changes will be made directly in that directory.` : `工作区 ${cwd} 不是 git 仓库，没法用独立 worktree 隔离，改动会直接写在这个目录里。`));
        return true;
      }
      await this.callbacks.finish(execution, "failed", (this.language === "en" ? `Could not create an isolated worktree: ${errorText(error)}` : `无法创建独立 worktree：${errorText(error)}`), { from: execution.state });
      return false;
    } finally {
      release();
    }
  }

  /** Local worktree and project paths referenced by any live conversation or task thread. */
  referencedWorktreePaths(): string[] {
    const { bots, store } = this.options;
    const referenced = new Set<string>();
    const isLocalWorkspaceHost = (hostId: string): boolean => {
      if (hostId === coreHostId) return true;
      const host = this.options.hosts.host(hostId);
      if (!host) return false;
      return this.options.isLocalHost ? this.options.isLocalHost(host) : isLocalHost(host, currentLocalUser());
    };
    const addWorkspace = (workspace: BotConversationRecord["workspace"]): void => {
      if (workspace?.worktree?.path) referenced.add(workspace.worktree.path);
      if (workspace?.kind === "project" && isLocalWorkspaceHost(workspace.hostId) && workspace.path) referenced.add(workspace.path);
    };
    for (const owner of store.worktreeOwners()) if (bots.getConversation(owner.conversationId)) referenced.add(owner.path);
    for (const conversation of bots.snapshot().conversations) {
      addWorkspace(conversation.workspace);
      for (const thread of bots.threads(conversation.id)) {
        addWorkspace(bots.getConversation(thread.id)?.workspace);
      }
    }
    return [...referenced];
  }

  /** Worktrees under Moshi's directory that no live conversation or its tasks refer to. Only listed (B-19). */
  async orphanWorktrees(): Promise<OrphanWorktree[]> {
    if (!this.options.worktreeRoot) return [];
    return orphanWorktrees(this.options.worktreeRoot, new Set(this.referencedWorktreePaths()));
  }

  /** Removes orphan worktrees the user picked; only clean ones from the current orphan list. Returns what was removed and what was refused. */
  async removeOrphanWorktrees(paths: readonly string[]): Promise<{ removed: string[]; refused: Array<{ path: string; reason: string }> }> {
    const orphans = new Map((await this.orphanWorktrees()).map((orphan) => [orphan.path, orphan]));
    const removed: string[] = [];
    const refused: Array<{ path: string; reason: string }> = [];
    for (const path of paths) {
      const orphan = orphans.get(resolve(path));
      if (!orphan) refused.push({ path, reason: (this.language === "en" ? "This worktree is not eligible for cleanup." : "不是可清理的 worktree") });
      else if (orphan.dirty) refused.push({ path, reason: (this.language === "en" ? "It has uncommitted changes or Git-ignored files." : "有未提交的改动或 Git 忽略的文件") });
      else await removeCleanWorktree(orphan.path, this.language).then(() => removed.push(path), (error: unknown) => refused.push({ path, reason: errorText(error) }));
    }
    return { removed, refused };
  }
}
