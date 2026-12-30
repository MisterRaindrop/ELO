import { posix, win32 } from "node:path";
import type { AppSnapshot, HostRecord, SessionRecord } from "../../shared/contracts";
import type { BotConversationRecord, BotMessageRecord } from "../../shared/bot-contracts";
import { coreHostId } from "../../shared/execution-contracts";
import { redactSecrets } from "../../shared/secret-policy";
import type { BotRepository, ThreadRow } from "../bots/BotRepository";
import type { ExecutionStore, StoredExecution } from "../executions/ExecutionStore";
import { conversationIsReadOnly } from "../executions/read-only";
import { localTranscriptUnavailable } from "../mobile/agent-transcript-reader";
import type { AgentChatTail } from "../mobile/mobile-session-chat";

/** Moved to src/shared/secret-policy.ts with Bot memory's check; still offered here for its importers. */
export { redactSecrets };

export interface MoshiLookupOptions {
  bots: BotRepository;
  store: ExecutionStore;
  /** The board and the hosts with their tmux sessions, as the app shows them. */
  snapshot(): AppSnapshot;
  /** The last `lines` lines of a tmux session's screen. */
  capture(host: HostRecord, session: SessionRecord, lines: number): Promise<string>;
  /** The end of a Claude Code / Codex session's own record, or the page before an earlier one. */
  agentChat?(host: HostRecord, session: SessionRecord, page: { end?: number; identity?: string }): Promise<AgentChatTail>;
}

export interface MoshiLookupScope {
  conversationId?: string;
  botId?: string;
  hostId?: string;
  workspacePath?: string;
  executionId?: string;
}

export function hasLookupScope(scope: MoshiLookupScope): boolean {
  return scope.conversationId !== undefined || scope.botId !== undefined || scope.hostId !== undefined
    || scope.workspacePath !== undefined || scope.executionId !== undefined;
}

function isWithinWorkspace(workspace: string, cwd: string): boolean {
  const path = /^[A-Za-z]:[\\/]/u.test(workspace) ? win32 : posix;
  if (!path.isAbsolute(workspace) || !path.isAbsolute(cwd)) return false;
  const child = path.relative(workspace, cwd);
  return child !== ".." && !child.startsWith(`..${path.sep}`) && !path.isAbsolute(child);
}

function scopedHostId(scope: MoshiLookupScope): string | undefined {
  // Filesystem paths are only meaningful within one host.
  return scope.hostId ?? (scope.workspacePath !== undefined ? coreHostId : undefined);
}

const ACTIVE_STATES = new Set(["queued", "understanding", "waiting_user", "running", "waiting_approval", "reconnecting", "verifying"]);

/**
 * Read-only answers about everything Moshi holds: the board, every conversation and task thread,
 * the Agents' executions and the tmux sessions. Each method returns text for a model to read.
 */
export class MoshiLookup {
  constructor(private readonly options: MoshiLookupOptions) {}

  isConversationReadOnly(conversationId: string): boolean {
    return conversationIsReadOnly(this.options.bots.getConversation(conversationId));
  }

  private executionInScope(execution: StoredExecution, scope?: MoshiLookupScope): boolean {
    if (!scope || !hasLookupScope(scope)) return true;
    if (scope.executionId !== undefined && execution.id !== scope.executionId) return false;
    if (scope.botId !== undefined && execution.botId !== scope.botId) return false;
    const hostId = scopedHostId(scope);
    if (hostId !== undefined && execution.hostId !== hostId) return false;
    if (scope.workspacePath !== undefined && (!execution.cwd || !isWithinWorkspace(scope.workspacePath, execution.cwd))) return false;
    return Boolean(this.findConversation(execution.conversationId, scope));
  }

  private scopedExecutions(scope?: MoshiLookupScope, conversationId?: string, limit = 200): StoredExecution[] {
    if (scope?.conversationId !== undefined && conversationId !== undefined && scope.conversationId !== conversationId) return [];
    return this.options.store.list({ conversationId: scope?.conversationId ?? conversationId, limit })
      .filter((execution) => this.executionInScope(execution, scope));
  }

  private activeInScope(scope?: MoshiLookupScope): StoredExecution[] {
    return this.options.store.active().filter((execution) => this.executionInScope(execution, scope));
  }

  // A board card can be shared. A link grants visibility of the card only, never
  // other conversations' threads, executions or the contents of its terminal.
  private taskView(scope?: MoshiLookupScope, listOnly = false) {
    const snapshot = this.options.snapshot();
    const scoped = scope && hasLookupScope(scope);
    const executions = !scoped && listOnly ? [] : this.scopedExecutions(scope);
    if (!scoped) return { snapshot, executions, threadsForTask: (id: string) => this.options.bots.threadsForTask(id) };

    const ids = new Set<string>();
    for (const execution of executions) {
      if (execution.taskId) ids.add(execution.taskId);
      for (const id of execution.linkedTaskIds ?? []) ids.add(id);
    }
    const threads = new Map<string, ThreadRow[]>();
    for (const conversation of this.conversationsInScope(scope)) {
      for (const thread of this.options.bots.threads(conversation.parentId ?? conversation.id)) {
        if (conversation.parentId && thread.id !== conversation.id) continue;
        if (scope.executionId !== undefined && !ids.has(thread.taskId)) continue;
        ids.add(thread.taskId);
        const rows = threads.get(thread.taskId) ?? [];
        rows.push(thread);
        threads.set(thread.taskId, rows);
      }
    }
    const allowed = this.sessionFilter(scope);
    const hosts = snapshot.hosts.map((entry) => ({
      ...entry, sessions: entry.sessions.filter((session) => allowed(entry.host, session)),
    }));
    const sessions = new Set(hosts.flatMap((entry) => entry.sessions.map((session) => session.id)));
    const tasks = snapshot.tasks.filter((task) => ids.has(task.id)).map((task) =>
      task.sessionId && !sessions.has(task.sessionId) ? { ...task, sessionId: undefined } : task);
    return { snapshot: { ...snapshot, tasks, hosts }, executions, threadsForTask: (id: string) => threads.get(id) ?? [] };
  }

  listTasks(input: { stage?: string; query?: string; includeCompleted?: boolean; limit?: number }, scope?: MoshiLookupScope): string {
    const { snapshot, threadsForTask } = this.taskView(scope, true);
    const stages = new Map(snapshot.stages.map((stage) => [stage.id, stage.labelZh]));
    const query = input.query?.trim().toLowerCase();
    const tasks = snapshot.tasks
      .filter((task) => input.includeCompleted || !task.completed)
      .filter((task) => !input.stage || task.stage === input.stage || stages.get(task.stage) === input.stage)
      .filter((task) => !query || `${task.title}\n${task.description ?? ""}`.toLowerCase().includes(query));
    if (!tasks.length) return "看板上没有符合条件的任务。";
    const limit = bounded(input.limit, 50, 200);
    const lines = tasks.slice(0, limit).map((task) => {
      const done = task.checklist.filter((item) => item.done).length;
      const threads = threadsForTask(task.id).map((thread) => this.conversationName(thread.parentId));
      return [
        `- [${task.id}] ${task.title}`,
        `  ${stages.get(task.stage) ?? task.stage} · 优先级 ${task.priority}${task.completed ? " · 已完成" : ""}`
          + `${task.checklist.length ? ` · 检查项 ${done}/${task.checklist.length}` : ""}`
          + `${task.sessionId ? " · 关联了终端会话" : ""}${threads.length ? ` · 在对话里进行：${threads.join("、")}` : " · 没有关联对话"}`
          + ` · 更新于 ${task.updatedAt}`,
      ].join("\n");
    });
    return `${tasks.length} 个任务${tasks.length > limit ? `（只列出前 ${limit} 个）` : ""}：\n${lines.join("\n")}`;
  }

  getTask(taskId: string, scope?: MoshiLookupScope): string {
    const { snapshot, threadsForTask, executions: visible } = this.taskView(scope);
    const task = snapshot.tasks.find((candidate) => candidate.id === taskId);
    if (!task) return `看板上没有任务 ${taskId}。`;
    const stage = snapshot.stages.find((candidate) => candidate.id === task.stage)?.labelZh ?? task.stage;
    const session = task.sessionId ? this.findSession(snapshot, task.sessionId) : undefined;
    const threads = threadsForTask(task.id);
    const executions = visible
      .filter((execution) => execution.taskId === task.id || execution.linkedTaskIds?.includes(task.id)).slice(0, 10);
    return [
      `【${task.title}】[${task.id}]`,
      `阶段：${stage} · 优先级 ${task.priority} · ${task.completed ? "已完成" : "未完成"} · 创建 ${task.createdAt} · 更新 ${task.updatedAt}`,
      task.repo ? `仓库：${task.repo}` : "",
      task.description?.trim() ? `描述：\n${clip(task.description.trim(), 6_000)}` : "没有描述。",
      task.checklist.length ? `检查项：\n${task.checklist.map((item) => `${item.done ? "☑" : "☐"} ${item.title}`).join("\n")}` : "",
      session ? `关联的终端会话：${sessionLabel(session.host, session.session)}（${readableBy(session.session)}，sessionId=${session.session.id}）` : "",
      threads.length ? `在这些对话里进行：\n${threads.map((thread) => `- ${this.threadLine(thread, visible)}`).join("\n")}` : "没有关联到任何对话。",
      executions.length ? `相关的 Agent 执行：\n${executions.map((execution) => `- ${this.executionLine(execution)}`).join("\n")}` : "",
    ].filter(Boolean).join("\n");
  }

  listConversations(scope?: MoshiLookupScope): string {
    const { bots } = this.options;
    const conversations = this.conversationsInScope(scope);
    if (!conversations.length) return "还没有任何对话。";
    return conversations.map((conversation) => {
      const threads = bots.threads(conversation.id).filter((thread) => Boolean(this.findConversation(thread.id, scope)));
      return [
        `- [${conversation.id}] ${conversation.name}（${this.conversationKind(conversation)}）· ${conversation.messageCount} 条消息 · 更新于 ${conversation.updatedAt}`,
        conversation.lastMessage ? `  最近：${this.sender(conversation.lastMessage)}：${clip(oneLine(conversation.lastMessage.text), 200)}` : "",
        ...threads.map((thread) => `  · 任务线程 ${this.threadLine(thread)}`),
      ].filter(Boolean).join("\n");
    }).join("\n");
  }

  readConversation(input: { conversationId: string; beforeMessageId?: string; limit?: number }, scope?: MoshiLookupScope): string {
    const { bots } = this.options;
    const conversation = this.findConversation(input.conversationId, scope);
    if (!conversation) return `没有对话 ${input.conversationId}（list_conversations 可以列出所有对话和任务线程）。`;
    const limit = bounded(input.limit, 30, 100);
    const messages = bots.messages(conversation.id, { limit, ...(input.beforeMessageId ? { beforeId: input.beforeMessageId } : {}) });
    const name = conversation.parentId ? `${this.conversationName(conversation.parentId)} › 任务「${conversation.name}」` : conversation.name;
    if (!messages.length) return `「${name}」${input.beforeMessageId ? "在那条之前" : ""}没有消息。`;
    let room = 40_000;
    const lines: string[] = [];
    for (const message of [...messages].reverse()) {
      const line = `[${message.createdAt} · ${message.id}] ${this.sender(message)}：${clip(message.text, 4_000)}`;
      if (room - line.length < 0) break;
      lines.unshift(line);
      room -= line.length;
    }
    const older = messages.length === limit || lines.length < messages.length;
    return [`「${name}」的 ${lines.length} 条消息（从旧到新）：`, ...lines,
      older ? `\n更早的消息：再调 read_conversation，beforeMessageId=${messages[messages.length - lines.length].id}` : ""].filter(Boolean).join("\n");
  }

  searchMessages(input: { query: string; limit?: number }, scope?: MoshiLookupScope): string {
    const query = input.query.trim();
    if (!query) return "请给出要搜的文字。";
    const limit = bounded(input.limit, 20, 50);
    const hits = scope && hasLookupScope(scope)
      ? this.conversationsInScope(scope, true)
        .flatMap((conversation) => this.searchConversation(conversation.id, query.toLowerCase(), limit))
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt)).slice(0, limit)
      : this.options.bots.searchMessages(query, limit);
    if (!hits.length) return `所有对话里都没有包含“${query}”的消息。`;
    return hits.map((message) => `- ${this.conversationLabel(message.conversationId)} [${message.createdAt} · ${message.id}] ${this.sender(message)}：${excerpt(message.text, query)}`).join("\n");
  }

  listExecutions(input: { conversationId?: string; activeOnly?: boolean; limit?: number }, scope?: MoshiLookupScope): string {
    const limit = bounded(input.limit, 20, 100);
    const executions = this.scopedExecutions(scope, input.conversationId, 500)
      .filter((execution) => !input.activeOnly || ACTIVE_STATES.has(execution.state)).slice(0, limit);
    if (!executions.length) return input.activeOnly ? "现在没有在进行的 Agent 执行。" : "没有 Agent 执行记录。";
    const active = executions.some((execution) => execution.state === "queued") ? this.activeInScope(scope) : [];
    return executions.map((execution) => `- ${this.executionLine(execution, active)}`).join("\n");
  }

  getExecution(executionId: string, scope?: MoshiLookupScope): string {
    const { store } = this.options;
    const execution = store.get(executionId);
    if (!execution || !this.executionInScope(execution, scope)) return `没有执行 ${executionId}。`;
    const items = execution.workItems ?? [];
    const steps = store.runtimeEvents(execution.id, 200)
      .filter((event) => event.type !== "turn_started")
      .slice(-40)
      .map((event) => `- ${event.at} ${event.type}${event.title ? ` · ${event.title}` : ""}${event.detail ? `：${clip(oneLine(event.detail), 600)}` : ""}`);
    return [
      this.executionLine(execution, execution.state === "queued" ? this.activeInScope(scope) : []),
      `目标：${clip(execution.goal, 4_000)}`,
      execution.cwd ? `目录：${execution.cwd}${execution.worktree ? `（worktree 分支 ${execution.worktree.branch}）` : ""}` : "",
      execution.plan ? `计划：\n${clip(execution.plan, 4_000)}` : "",
      items.length ? `工作项：\n${items.map((item) => `- ${item.state === "done" ? "☑" : "☐"} ${item.title}（${item.state}）${item.result ? `：${clip(oneLine(item.result), 400)}` : ""}`).join("\n")}` : "",
      execution.acceptance.length ? `验收：\n${execution.acceptance.map((check) => `- ${check.description ?? check.command}`).join("\n")}` : "",
      execution.verification ? `验收结果：${clip(JSON.stringify(execution.verification), 1_500)}` : "",
      execution.question ? `在等：${execution.question}` : "",
      execution.failure ? `失败原因：${execution.failure}` : "",
      execution.lastReply ? `Agent 最近的回复：\n${clip(execution.lastReply, 4_000)}` : "",
      steps.length ? `过程（最近 ${steps.length} 步）：\n${steps.join("\n")}` : "",
    ].filter(Boolean).join("\n");
  }

  listSessions(scope?: MoshiLookupScope): string {
    const snapshot = this.options.snapshot();
    const allowed = this.sessionFilter(scope);
    const hosts = scope && hasLookupScope(scope)
      ? snapshot.hosts.map((entry) => ({
        ...entry, sessions: entry.sessions.filter((session) => allowed(entry.host, session)),
      })).filter((entry) => entry.sessions.length > 0)
      : snapshot.hosts;
    if (!hosts.length) return "没有配置主机。";
    return hosts.map((host) => [
      `- 主机 ${host.host.displayName}（${host.host.id}）· ${host.runtimeState}${host.error ? ` · ${host.error}` : ""}`,
      ...host.sessions.map((session) => `  · [${session.id}] ${session.displayName ?? session.remoteSessionId}`
        + `${session.agentType ? ` · ${session.agentType}` : ""} · ${session.hookState?.state ?? session.runtimeState}`
        + `${session.cwd ? ` · ${session.cwd}` : ""}${session.taskId ? ` · 关联任务 ${session.taskId}` : ""} · ${readableBy(session)}`),
      host.sessions.length ? "" : "  （没有已添加的会话）",
    ].filter(Boolean).join("\n")).join("\n");
  }

  async readSession(input: { sessionId: string; lines?: number }, scope?: MoshiLookupScope): Promise<string> {
    const found = this.findSession(this.options.snapshot(), input.sessionId, scope);
    if (!found) return `没有会话 ${input.sessionId}（list_sessions 可以列出所有会话）。`;
    const unavailable = localTranscriptUnavailable(found.session);
    if (unavailable) return unavailable.reason;
    if (found.session.provider === "shell") return plainShell(found.host, found.session);
    const lines = bounded(input.lines, 80, 400);
    const screen = await this.options.capture(found.host, found.session, lines);
    const text = redactSecrets(screen.replace(/\s+$/u, ""));
    return `${sessionLabel(found.host, found.session)} 最近 ${lines} 行（密钥类内容已打码）：\n${clip(text, 30_000) || "（屏幕是空的）"}`;
  }

  /**
   * What a Claude Code or Codex session itself recorded: the user's messages, the Agent's replies and
   * its tool calls, newest last. Far more than the screen, which holds only what is drawn now.
   */
  async readAgentChat(input: { sessionId: string; before?: string; limit?: number; query?: string }, scope?: MoshiLookupScope): Promise<string> {
    const found = this.findSession(this.options.snapshot(), input.sessionId, scope);
    if (!found) return `没有会话 ${input.sessionId}（list_sessions 可以列出所有会话）。`;
    const unavailable = localTranscriptUnavailable(found.session);
    if (unavailable) return unavailable.reason;
    if (found.session.provider === "shell") return plainShell(found.host, found.session);
    const label = sessionLabel(found.host, found.session);
    if (!this.options.agentChat) return `${label} 的 Agent 记录这里读不到，可以用 read_session 看屏幕。`;
    const before = /^(\d+)\.([0-9a-f]{64})$/u.exec(input.before ?? "");
    let page: AgentChatTail;
    try {
      page = await this.options.agentChat(found.host, found.session, before ? { end: Number(before[1]), identity: before[2] } : {});
    } catch (error) {
      return `${label} 读不到 Agent 记录：${error instanceof Error ? error.message : String(error)}。可以用 read_session 看屏幕。`;
    }
    if (!page.available) return `${label} 读不到 Agent 记录：${page.reason}。可以用 read_session 看屏幕。`;
    const query = input.query?.trim().toLowerCase();
    const events = page.events.filter((event) => !query || `${event.name ?? ""} ${event.text}`.toLowerCase().includes(query));
    const limit = bounded(input.limit, 120, 400);
    let room = 40_000;
    let picked: Array<{ offset: number; line: string }> = [];
    let cut: number | undefined;
    for (const event of [...events].reverse()) {
      const line = agentChatLine(event);
      if (!line) continue;
      if (picked.length >= limit || room - line.length < 0) { cut = event.offset; break; }
      picked.unshift({ offset: event.offset, line });
      room -= line.length;
    }
    // One record can hold several events (parallel tool results), all at its offset. The next page ends
    // where this one begins, so a page stops at a whole record: none is repeated and none is skipped.
    let earliest = page.start, partial = false;
    if (cut !== undefined) {
      const whole = picked.filter((item) => item.offset !== cut);
      if (whole.length) { picked = whole; earliest = whole[0].offset; } else { earliest = cut; partial = true; }
    }
    const lines = picked.map((item) => item.line);
    const agent = page.agent === "claude" ? "Claude Code" : page.agent === "codex" ? "Codex" : "Agent";
    const older = earliest > 0 ? `\n更早的记录：再调 read_agent_chat，before="${earliest}.${page.identity}"` : "";
    // A page before one of a record that has since changed comes back as the newest page.
    const restarted = before && page.restarted ? "记录已变化（换了会话或被清空），下面是从最新开始的记录，不是更早的。\n" : "";
    const earlier = before && !page.restarted;
    if (!lines.length) {
      return `${restarted}${label} 的 ${agent} 记录${earlier ? "在那之前" : "最近这段"}${query ? `没有包含“${input.query?.trim()}”的内容` : "里没有对话"}。${older}`;
    }
    const how = page.byProcess ? page.container ? `（容器 ${page.container} 内，按进程识别）` : "（未装 Moshi Hooks，按进程识别）" : "";
    const rest = partial ? "（最早那条记录很长，只列出了它的后一部分）" : "";
    return redactSecrets([`${restarted}${label} 的 ${agent} 对话记录${how}，${lines.length} 条，从旧到新（时间为本机时间，密钥类内容已打码）：`, ...lines, rest, older].filter(Boolean).join("\n"));
  }

  /**
   * Several board tasks at once: each one's board entry, task threads, running work, linked session and
   * the newest of what its Agent recorded (or its screen). Sessions are read in parallel, a few at a time,
   * and one slow host only costs its own task its reading. Without `tasks`, the tasks linked to `conversationId`.
   */
  async tasksOverview(input: { tasks?: string[]; conversationId?: string }, options: MoshiLookupScope & { timeoutMs?: number; concurrency?: number } = {}): Promise<string> {
    const { snapshot, threadsForTask, executions } = this.taskView(options);
    const wanted = (input.tasks ?? []).map((value) => value.trim()).filter(Boolean);
    let tasks: AppSnapshot["tasks"];
    const missing: string[] = [];
    if (wanted.length) {
      tasks = [];
      for (const value of wanted) {
        const lower = value.toLowerCase();
        const task = snapshot.tasks.find((candidate) => candidate.id === value)
          ?? snapshot.tasks.find((candidate) => candidate.title.trim().toLowerCase() === lower)
          ?? snapshot.tasks.find((candidate) => candidate.title.toLowerCase().includes(lower));
        if (!task) missing.push(value);
        else if (!tasks.includes(task)) tasks.push(task);
      }
    } else {
      const conversationId = input.conversationId ?? options.conversationId;
      const conversation = conversationId ? this.findConversation(conversationId, options) : undefined;
      if (!conversation) return "没有指定任务，也不知道是哪个对话；请给出任务 id 或标题（list_tasks 可以列出看板任务）。";
      const parentId = conversation.parentId ?? conversation.id;
      const ids = new Set(this.options.bots.threads(parentId).map((thread) => thread.taskId));
      tasks = snapshot.tasks.filter((task) => ids.has(task.id));
      if (!tasks.length) return `「${this.conversationName(parentId)}」没有关联看板任务。`;
    }
    const limit = 12;
    const shown = tasks.slice(0, limit);
    const timeoutMs = options.timeoutMs ?? 15_000;
    // Read once for all the tasks, like the snapshot, rather than once per task.
    const running = executions.filter((execution) => ACTIVE_STATES.has(execution.state));
    const sections = await mapLimit(shown, options.concurrency ?? 4, async (task) => {
      const board = this.taskBoardLines(snapshot, task, running, threadsForTask(task.id), options);
      const live = task.sessionId ? this.findSession(snapshot, task.sessionId) : undefined;
      if (!task.sessionId) return [...board, "终端会话：没有关联"].join("\n");
      if (!live) return [...board, "终端会话：关联的会话已不在会话列表里"].join("\n");
      const reading = await withTimeout(this.sessionGlance(live.host, live.session), timeoutMs,
        `终端会话：${sessionLabel(live.host, live.session)} · ${live.session.hookState?.state ?? live.session.runtimeState}\n`
        + `读取超时（${Math.round(timeoutMs / 1000)} 秒内没读到），可以单独用 read_agent_chat / read_session 再查`);
      return [...board, reading].join("\n");
    });
    return [
      `${shown.length} 个任务的现状（查询于 ${localTime(new Date().toISOString())}；时间为本机时间，密钥类内容已打码）：`,
      ...sections.map((section) => `\n${section}`),
      tasks.length > limit ? `\n另有 ${tasks.length - limit} 个任务没列出，请指名再查。` : "",
      missing.length ? `\n看板上没找到：${missing.join("、")}` : "",
    ].filter(Boolean).join("\n");
  }

  private taskBoardLines(
    snapshot: AppSnapshot, task: AppSnapshot["tasks"][number], running: readonly StoredExecution[],
    taskThreads: ThreadRow[], scope: MoshiLookupScope,
  ): string[] {
    const stage = snapshot.stages.find((candidate) => candidate.id === task.stage)?.labelZh ?? task.stage;
    const done = task.checklist.filter((item) => item.done).length;
    const threads = taskThreads.map((thread) => {
      const line = `  · ${this.threadLine(thread, running)}`;
      if (scope.conversationId !== undefined && thread.id !== scope.conversationId) return line;
      const latest = this.options.bots.messages(thread.id, { limit: 30 })
        .filter((message) => message.sender === "bot" && (scope.botId === undefined || message.senderBotId === scope.botId)).at(-1);
      return `${line}${latest ? ` · Bot 最近回复 ${localTime(latest.createdAt)}` : " · Bot 还没回复过"}`;
    });
    const executions = running
      .filter((execution) => execution.taskId === task.id || execution.linkedTaskIds?.includes(task.id))
      .slice(0, 3).map((execution) => `  · ${this.executionLine(execution)}`);
    return [
      `【${task.title}】[${task.id}]`,
      `看板：${stage} · 优先级 ${task.priority}${task.completed ? " · 已完成" : ""}`
        + `${task.checklist.length ? ` · 检查项 ${done}/${task.checklist.length}` : ""} · 看板更新于 ${task.updatedAt}`,
      threads.length ? `任务线程：\n${threads.join("\n")}` : "任务线程：没有",
      executions.length ? `在进行的 Agent 执行：\n${executions.join("\n")}` : "",
    ].filter(Boolean);
  }

  /** A session's state and the newest few things its Agent recorded, or the bottom of its screen. */
  private async sessionGlance(host: HostRecord, session: SessionRecord): Promise<string> {
    const label = sessionLabel(host, session);
    const unavailable = localTranscriptUnavailable(session);
    if (unavailable) return `终端会话：${label} · ${unavailable.reason}`;
    if (session.provider === "shell") return `终端会话：${label}，普通 shell，读不到内容`;
    const head = `终端会话：${label} · ${session.agentType ?? "未识别 Agent"} · ${session.hookState?.state ?? session.runtimeState}`;
    let why = "";
    if (this.options.agentChat) {
      try {
        const page = await this.options.agentChat(host, session, {});
        if (page.available) {
          const lines = page.events.map(agentChatLine).filter((line): line is string => Boolean(line)).slice(-6)
            .map((line) => clip(line, 1_000));
          let room = 3_000;
          const picked: string[] = [];
          for (const line of [...lines].reverse()) {
            if (room - line.length < 0) break;
            picked.unshift(line);
            room -= line.length;
          }
          const how = page.byProcess ? "，未装 Moshi Hooks，按进程识别" : "";
          return redactSecrets([head, picked.length ? `Agent 对话记录最近 ${picked.length} 条（读 Agent 自己的记录${how}）：` : "Agent 对话记录里最近没有对话", ...picked.map((line) => `  ${line}`)].join("\n"));
        }
        why = page.reason;
      } catch (error) {
        why = error instanceof Error ? error.message : String(error);
      }
    }
    const screen = redactSecrets((await this.options.capture(host, session, 25)).replace(/\s+$/u, ""));
    return [head, `${why ? `读不到 Agent 记录（${why}），` : ""}屏幕最后 25 行（只是当前画面）：`, clip(screen, 2_000) || "（屏幕是空的）"].join("\n");
  }

  private findConversation(id: string, scope?: MoshiLookupScope): BotConversationRecord | undefined {
    if (scope?.conversationId !== undefined && id !== scope.conversationId) return;
    const conversation = this.options.bots.getConversation(id);
    if (!conversation || !scope || !hasLookupScope(scope)) return conversation;
    if (scope.botId !== undefined && !conversation.memberIds.includes(scope.botId)) return;
    if (scope.executionId !== undefined && this.options.store.get(scope.executionId)?.conversationId !== id) return;
    const workspace = conversation.workspace;
    const hostId = scopedHostId(scope);
    if (hostId !== undefined) {
      const hosts = workspace ? [workspace.hostId] : conversation.linkedTargets.map((target) => target.hostId);
      if (!(hosts.length ? hosts : [coreHostId]).includes(hostId)) return;
    }
    if (scope.workspacePath !== undefined) {
      if (workspace?.path && !isWithinWorkspace(scope.workspacePath, workspace.path)
          && !(scope.executionId && isWithinWorkspace(workspace.path, scope.workspacePath))) return;
      if (!workspace?.path && scope.conversationId !== id) return;
    }
    return conversation;
  }

  private conversationsInScope(scope?: MoshiLookupScope, includeThreads = false): BotConversationRecord[] {
    const { bots } = this.options;
    if (scope?.conversationId !== undefined) {
      const conversation = this.findConversation(scope.conversationId, scope);
      return conversation ? [conversation] : [];
    }
    const roots = bots.snapshot().conversations;
    if (!scope || !hasLookupScope(scope)) return roots;
    const ids = roots.flatMap(({ id }) => includeThreads ? [id, ...bots.threads(id).map((thread) => thread.id)] : [id]);
    return ids.flatMap((id) => this.findConversation(id, scope) ?? []);
  }

  private searchConversation(conversationId: string, query: string, limit: number): BotMessageRecord[] {
    const hits: BotMessageRecord[] = [];
    let beforeId: string | undefined;
    while (hits.length < limit) {
      const page = this.options.bots.messages(conversationId, { beforeId, limit: 500 });
      for (const message of [...page].reverse()) {
        if (message.text.toLowerCase().includes(query)) hits.push(message);
        if (hits.length === limit) return hits;
      }
      if (page.length < 500) break;
      beforeId = page[0].id;
    }
    return hits;
  }

  private sessionFilter(scope?: MoshiLookupScope): (host: HostRecord, session: SessionRecord) => boolean {
    if (!scope || !hasLookupScope(scope)) return () => true;
    const { conversationId, botId, executionId, workspacePath } = scope;
    const hostId = scopedHostId(scope);
    const related = conversationId !== undefined || botId !== undefined || executionId !== undefined;
    const conversations = related ? this.conversationsInScope(scope, true) : [];
    const targets = conversations.flatMap((conversation) => conversation.linkedTargets);
    const execution = executionId === undefined ? undefined : this.options.store.get(executionId);
    const ownExecution = execution && execution.botId === botId
      && conversations.some((conversation) => conversation.id === execution.conversationId) ? execution : undefined;
    return (host, session) => {
      if (session.hostId !== host.id || (hostId !== undefined && hostId !== host.id)) return false;
      const ownSession = ownExecution?.hostId === host.id && ownExecution.sessionId === session.id;
      if (executionId !== undefined && !ownExecution) return false;
      if (related && !ownSession && !targets.some((target) => target.hostId === host.id && target.sessionId === session.id)) return false;
      if (workspacePath === undefined) return true;
      const worktree = ownSession ? ownExecution?.worktree : undefined;
      return Boolean(session.cwd && (isWithinWorkspace(workspacePath, session.cwd)
        || (worktree?.sourceCwd && worktree.path && isWithinWorkspace(workspacePath, worktree.sourceCwd)
          && isWithinWorkspace(worktree.path, session.cwd))));
    };
  }

  private findSession(snapshot: AppSnapshot, sessionId: string, scope?: MoshiLookupScope): { host: HostRecord; session: SessionRecord } | undefined {
    const allowed = this.sessionFilter(scope);
    for (const host of snapshot.hosts) {
      const session = host.sessions.find((candidate) => candidate.id === sessionId && allowed(host.host, candidate));
      if (session) return { host: host.host, session };
    }
    return undefined;
  }

  private threadLine(thread: ThreadRow, visible?: readonly StoredExecution[]): string {
    const state = thread.reviewState === "closed" ? "已收尾" : thread.reviewState === "queued" ? "做完了，等用户审核"
      : (visible ? visible.some((execution) => execution.conversationId === thread.id && ACTIVE_STATES.has(execution.state))
        : this.options.store.hasActive({ conversationId: thread.id })) ? "运行中" : "空闲";
    return `[${thread.id}] ${this.conversationName(thread.parentId)} › 「${thread.title}」· ${state}`;
  }

  private executionLine(execution: StoredExecution, active: readonly StoredExecution[] = []): string {
    const bot = this.options.bots.getBot(execution.botId)?.name ?? "Bot";
    const waitingFor = executionWaitReason(execution);
    const blocker = execution.state === "queued" ? sameSessionBlocker(execution, active) : undefined;
    return `[${execution.id}] ${bot} · ${execution.agent ?? "Agent"} · ${execution.state}${execution.question ? `（在等：${clip(oneLine(execution.question), 120)}）` : ""}`
      + `${waitingFor ? ` · waitingFor=${waitingFor}` : ""}`
      + `${blocker ? ` · blockedBy=${blocker.id} (state=${blocker.state}, waitingFor=${executionWaitReason(blocker) ?? "none"})` : ""}`
      + ` · ${this.conversationLabel(execution.conversationId)} · ${clip(oneLine(execution.goal), 160)} · 更新于 ${execution.updatedAt}`;
  }

  private conversationKind(conversation: BotConversationRecord): string {
    if (conversation.kind === "direct") return "私聊";
    const members = conversation.memberIds.map((id) => this.options.bots.getBot(id)?.name).filter(Boolean);
    return `群聊：${members.join("、")}`;
  }

  private conversationName(id: string): string {
    return this.options.bots.getConversation(id)?.name ?? id;
  }

  private conversationLabel(id: string): string {
    const conversation = this.options.bots.getConversation(id);
    if (!conversation) return `对话 ${id}`;
    return conversation.parentId ? `「${this.conversationName(conversation.parentId)} › ${conversation.name}」` : `「${conversation.name}」`;
  }

  private sender(message: BotMessageRecord): string {
    if (message.sender === "me") return "用户";
    if (message.sender === "system") return "Moshi";
    return this.options.bots.getBot(message.senderBotId ?? "")?.name ?? "Bot";
  }
}

function executionWaitReason(execution: StoredExecution): string | undefined {
  return execution.state === "waiting_approval" ? "approval" : execution.waitingFor;
}

/** Use the supervisor's queue order, including creation time and rowid for ties. */
function sameSessionBlocker(execution: StoredExecution, active: readonly StoredExecution[]): StoredExecution | undefined {
  const position = active.findIndex((candidate) => candidate.id === execution.id);
  return active.find((candidate, index) => candidate.id !== execution.id
    && candidate.botId === execution.botId && candidate.conversationId === execution.conversationId
    && candidate.hostId === execution.hostId && candidate.transport === execution.transport
    && candidate.sessionId === execution.sessionId
    && (execution.sessionId || execution.transport === "native" || candidate.target === execution.target)
    && (candidate.state !== "queued" || index < position)
    // A tmux chat can use the pane while supervised work is waiting for the user, except for a choice.
    && !(execution.transport !== "native" && execution.mode === "chat"
      && candidate.state === "waiting_user" && candidate.waitingFor !== "choice"));
}


/** Which lookup reads a session, as list_sessions and get_task tell the model. */
function readableBy(session: SessionRecord): string {
  const unavailable = localTranscriptUnavailable(session);
  if (unavailable) return unavailable.reason;
  if (session.provider === "shell") return "普通 shell，Bot 读不到内容";
  return session.agentType === "claude" || session.agentType === "codex"
    ? "read_agent_chat 读 Agent 对话记录，read_session 看当前屏幕"
    : "read_session 看屏幕";
}

function plainShell(host: HostRecord, session: SessionRecord): string {
  return `${sessionLabel(host, session)}是普通 shell 会话，没有 tmux 屏幕或 Agent 记录可读。`
    + "要了解它的进展，看关联任务的描述和检查项、相关对话或 Agent 执行；需要的话请用户把这项工作放到 tmux 会话里。";
}

/** One record of an Agent's own log, as a line for a model; undefined for what carries nothing. */
function agentChatLine(event: { kind: string; text: string; name?: string; failed?: boolean; at?: string }): string | undefined {
  const time = event.at ? `[${localTime(event.at)}] ` : "";
  const text = event.text.trim();
  switch (event.kind) {
    // Claude records its own reminders and slash-command output as user turns; they are not the user's words.
    case "user": return text && !text.startsWith("<") ? `${time}用户：${clip(text, 3_000)}` : undefined;
    case "assistant": return text ? `${time}Agent：${clip(text, 6_000)}` : undefined;
    case "tool": return `${time}· 调用 ${event.name || "工具"}：${clip(oneLine(text), 200)}`;
    case "result": return text ? `  → ${event.failed ? "失败" : "结果"}：${clip(oneLine(text), 300)}` : undefined;
    case "notice": return `（${text}）`;
    default: return undefined;
  }
}

/** An ISO time as month-day hour:minute on this Mac's clock. */
function localTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function sessionLabel(host: HostRecord, session: SessionRecord): string {
  return `主机 ${host.displayName} 的会话「${session.displayName ?? session.remoteSessionId}」`;
}

/** `run` over `items`, at most `limit` at a time, results in the items' order. */
async function mapLimit<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(limit, 1), items.length) }, worker));
  return results;
}

/** The value, or `fallback` text when it takes longer than `ms` or fails. */
async function withTimeout(work: Promise<string>, ms: number, fallback: string): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.catch((error: unknown) => `终端会话读取失败：${error instanceof Error ? error.message : String(error)}`),
      new Promise<string>((resolve) => { timer = setTimeout(() => resolve(fallback), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function bounded(value: number | undefined, fallback: number, max: number): number {
  return Math.min(Math.max(Math.trunc(value ?? fallback) || fallback, 1), max);
}

function oneLine(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…（已截断）` : text;
}

/** The part of a message around the first match. */
function excerpt(text: string, query: string): string {
  const flat = oneLine(text);
  const at = flat.toLowerCase().indexOf(query.toLowerCase());
  if (at < 0 || flat.length <= 300) return clip(flat, 300);
  const start = Math.max(at - 120, 0);
  return `${start > 0 ? "…" : ""}${flat.slice(start, start + 300)}${start + 300 < flat.length ? "…" : ""}`;
}
