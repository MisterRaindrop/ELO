import type { AppSnapshot, HostRecord, Language, SessionRecord } from "../../shared/contracts";
import type { VoiceDiscussion } from "../../shared/voice";
import type { VoiceCompanionFocus } from "../../shared/voice-companion";
import type { DailyChatService } from "../daily-chat/daily-chat-service";
import { MoshiLookup, type MoshiLookupOptions } from "../mcp/MoshiLookup";
import type { ContextCandidate, ContextPage, ContextReader, ContextScope } from "./context-broker";

type Owner = Pick<ContextCandidate, "discussionId" | "projectId">;
type OwnedSource = "tasks" | "bot" | "sessions" | "agent-chat" | "executions";

export interface MoshiContextAdapterOptions extends MoshiLookupOptions {
  /** Resolve exact object links in the main process. Bot membership is keyed by conversation ID. */
  ownership(source: OwnedSource, id: string): Owner | undefined;
  /** Enumerate linked conversations from the same ownership index for narrow searches. */
  conversationIds(scope: Exclude<ContextScope, { kind: "workspace" }>): readonly string[];
  /** Read the saved discussion by exact ID without refreshing its terminal or persisting changes. */
  discussion(id: string): (VoiceDiscussion & { projectId?: string }) | undefined | Promise<(VoiceDiscussion & { projectId?: string }) | undefined>;
  dailyChat: Pick<DailyChatService, "list" | "snapshot">;
  /** Optional live snapshot of what the user is currently viewing in ELO. */
  activeFocus?: () => VoiceCompanionFocus | undefined;
}

const scopes = ["discussion", "project", "workspace"] as const;
const pageSize = 30;
const dailyScanLimit = 12;

function matches(query: string, ...fields: Array<string | undefined>): boolean {
  return fields.some((field) => field?.toLowerCase().includes(query.toLowerCase()));
}

function scoped(owner: Owner, scope: ContextScope): boolean {
  switch (scope.kind) {
    case "discussion": return owner.discussionId === scope.discussionId;
    case "project": return owner.projectId === scope.projectId;
    case "workspace": return true;
  }
}

function exactOwner(current: Owner, before: Owner): boolean {
  return current.discussionId === before.discussionId && current.projectId === before.projectId;
}

function owned<T>(options: MoshiContextAdapterOptions, source: OwnedSource, id: string, ownerId: string,
  get: () => T | undefined, read: (record: T) => ContextPage | Promise<ContextPage>,
  identity: (record: T) => string = () => id): ContextCandidate {
  const owner = { ...options.ownership(source, ownerId) };
  return {
    id, ...owner,
    async read(signal) {
      const check = () => {
        signal.throwIfAborted();
        if (!exactOwner(options.ownership(source, ownerId) ?? {}, owner)) {
          throw new Error(options.snapshot().language === "en" ? "Context ownership changed" : "上下文归属已变化");
        }
        const record = get();
        if (!record) throw new Error(options.snapshot().language === "en" ? "The context target changed" : "上下文目标已变化");
        return record;
      };
      const record = check();
      const version = identity(record);
      const page = await read(record);
      if (identity(check()) !== version) throw new Error(options.snapshot().language === "en" ? "The context target changed" : "上下文目标已变化");
      return page;
    },
  };
}

type Session = { host: HostRecord; session: SessionRecord };
function sessions(snapshot: AppSnapshot): Session[] {
  return snapshot.hosts.flatMap(({ host, sessions }) => sessions
    .filter((session) => session.provider !== "shell").map((session) => ({ host, session })));
}

function sessionIdentity({ host, session }: Session): string {
  return JSON.stringify([host.id, host.updatedAt, host.address, host.sshPort, host.username,
    session.provider, session.remoteSessionId, session.tmuxPane, session.cwd, session.agentType]);
}

function discussionPage(discussion: VoiceDiscussion, language: Language): ContextPage {
  const { context } = discussion;
  const labels = language === "en"
    ? { project: "Project directory: ", cwd: "Working directory: ", session: "Linked session: ", state: "Session state: " }
    : { project: "项目目录：", cwd: "工作目录：", session: "关联会话：", state: "会话状态：" };
  return {
    text: [
      discussion.title,
      context.projectPath && `${labels.project}${context.projectPath}`,
      context.terminalCwd && `${labels.cwd}${context.terminalCwd}`,
      context.source && `${labels.session}${context.source.hostName} / ${context.source.sessionName} · ${context.source.agent}`,
      context.sessionRuntimeState && `${labels.state}${context.sessionRuntimeState}`,
    ].filter(Boolean).join("\n"),
    capturedAt: context.capturedAt,
  };
}

/** Register these readers on ContextBroker. Each reference is resolved again in its source. */
export function createMoshiContextReaders(options: MoshiContextAdapterOptions): ContextReader[] {
  const { bots, store } = options;
  const currentDiscussion = async (id: string): Promise<ContextCandidate[]> => {
    const discussion = await options.discussion(id);
    if (discussion?.id !== id) return [];
    const projectId = discussion.projectId;
    return [{
      id, discussionId: id, projectId,
      async read(signal) {
        signal.throwIfAborted();
        const current = await options.discussion(id);
        const { language } = options.snapshot();
        if (current?.id !== id || current.projectId !== projectId) throw new Error(language === "en" ? "Discussion ownership changed" : "讨论归属已变化");
        return discussionPage(current, language);
      },
    }];
  };

  const taskCandidate = (id: string) => owned(options, "tasks", id, id,
    () => options.snapshot().tasks.find((task) => task.id === id),
    (task) => {
      const { language, stages } = options.snapshot();
      const stage = stages.find((candidate) => candidate.id === task.stage);
      const status = language === "en"
        ? `Stage: ${stage?.labelEn ?? task.stage} · Priority ${task.priority}${task.completed ? " · Completed" : ""}`
        : `阶段：${stage?.labelZh ?? task.stage} · 优先级 ${task.priority}${task.completed ? " · 已完成" : ""}`;
      return {
        text: [language === "en" ? task.title : `【${task.title}】`, status, task.description,
          ...task.checklist.map((item) => `${item.done ? "☑" : "☐"} ${item.title}`)].filter(Boolean).join("\n"),
        capturedAt: task.updatedAt,
      };
    });

  const botConversation = (id: string, cursor?: string) => owned(options, "bot", id, id,
    () => bots.getConversation(id),
    (conversation) => {
      const messages = bots.messages(id, { beforeId: cursor, limit: pageSize + 1 });
      const page = messages.slice(-pageSize);
      const nextCursor = messages.length > pageSize ? page[0]?.id : undefined;
      return {
        text: [conversation.name, ...page.map((message) => `[${message.createdAt}] ${message.sender}：${message.text}`)].join("\n"),
        capturedAt: page.at(-1)?.createdAt ?? conversation.updatedAt, nextCursor, truncated: !!nextCursor,
      };
    }, (conversation) => JSON.stringify([conversation.parentId, conversation.createdAt]));

  const botMessage = (id: string, conversationId: string) => owned(options, "bot", `message:${conversationId}:${id}`, conversationId,
    () => {
      const message = bots.findMessage(id);
      return message?.conversationId === conversationId && bots.getConversation(conversationId) ? message : undefined;
    },
    (message) => ({ text: `${message.sender}：${message.text}`, capturedAt: message.createdAt }));

  const sessionReader = (source: "sessions" | "agent-chat"): ContextReader => {
    const get = (id: string) => {
      const found = sessions(options.snapshot()).filter(({ session }) => session.id === id);
      return found.length === 1 ? found[0] : undefined;
    };
    const candidate = (id: string, cursor?: string) => owned(options, source, id, id, () => get(id),
      async ({ host, session }) => {
        const lookup = new MoshiLookup({ bots, store, capture: options.capture.bind(options), agentChat: options.agentChat?.bind(options), snapshot: () => ({
          tasks: [], stages: [], language: options.snapshot().language, hosts: [{ host, runtimeState: "online", sessions: [session] }],
        }) });
        return { text: source === "sessions"
          ? await lookup.readSession({ sessionId: id, lines: 50 })
          : await lookup.readAgentChat({ sessionId: id, before: cursor, limit: pageSize }) };
      },
      sessionIdentity);
    return {
      source, scopes,
      queries: {
        current_workspace_context: (_, { scope, limit }) => {
          if (scope.kind !== "workspace" || source !== "sessions") return [];
          const list = sessions(options.snapshot()).slice(0, Math.min(limit, 12));
          if (!list.length) return [];
          return [{
            id: "sessions-overview",
            read: () => {
              const english = options.snapshot().language === "en";
              const lines = list.map(({ host, session }) => {
                const name = session.displayName || session.remoteSessionId || session.id;
                const agent = session.agentType || session.provider;
                const state = session.runtimeState ?? "unknown";
                const cwd = session.cwd ? ` · ${session.cwd}` : "";
                return `[session:${session.id}] ${name} (${host.displayName} / ${agent} / ${state}${cwd})`;
              });
              return {
                text: `${english ? "Active sessions:" : "当前活跃会话："}\n${lines.join("\n")}`,
                capturedAt: new Date().toISOString(),
              };
            },
          }];
        },
        search_moshi_context: ({ query }, { scope, limit }) => sessions(options.snapshot())
          .filter(({ host, session }) => scoped(options.ownership(source, session.id) ?? {}, scope)
            && matches(query, session.id, session.displayName, session.agentType, session.cwd, host.displayName))
          .slice(0, limit + 1).map(({ session }) => candidate(session.id)),
        read_moshi_ref: ({ ref }) => get(ref.id) && (ref.cursor === undefined
          || (source === "agent-chat" && /^\d{1,15}\.[0-9a-f]{64}$/u.test(ref.cursor)))
          ? [candidate(ref.id, ref.cursor)] : [],
      },
    };
  };

  const executionCandidate = (id: string) => owned(options, "executions", id, id,
    () => store.get(id),
    (execution) => ({
      text: [
        `[${execution.id}] ${execution.agent ?? "Agent"} · ${execution.state}`,
        execution.goal, execution.plan, execution.question, execution.lastReply, execution.failure,
        ...store.runtimeEvents(id, 30).map((event) => `[${event.at}] ${event.type} ${event.title ?? ""} ${event.detail ?? ""}`),
      ].filter(Boolean).join("\n"),
      capturedAt: execution.updatedAt,
    }), (execution) => JSON.stringify([execution.createdAt, execution.conversationId, execution.hostId, execution.target]));

  return [
    {
      source: "active-focus", scopes: ["discussion", "workspace"],
      queries: {
        current_workspace_context: (_, { scope }) => {
          const focus = options.activeFocus?.();
          if (!focus || focus.kind === "none") return [];
          return [{
            id: "active-focus",
            ...(scope.kind === "discussion" ? { discussionId: scope.discussionId } : {}),
            read: () => {
              const english = options.snapshot().language === "en";
              const lines = [
                english ? `Current user focus: ${focus.kind}` : `用户当前焦点：${focus.kind}`,
                focus.title && `${english ? "Title: " : "标题："}${focus.title}`,
                focus.sessionId && `${english ? "Session ID: " : "会话 ID："}${focus.sessionId}${focus.sessionName ? ` (${focus.sessionName})` : ""}`,
                focus.hostName && `${english ? "Host: " : "主机："}${focus.hostName}`,
                focus.agent && `${english ? "Agent: " : "Agent："}${focus.agent}`,
                focus.projectPath && `${english ? "Project: " : "项目目录："}${focus.projectPath}`,
                focus.conversationId && `${english ? "Bot Conversation ID: " : "Bot 会话 ID："}${focus.conversationId}`,
              ].filter(Boolean);
              return { text: lines.join("\n"), capturedAt: focus.updatedAt };
            },
          }];
        },
      },
    },
    {
      source: "discussion", scopes: ["discussion"],
      queries: {
        current_workspace_context: (_, { scope }) => scope.kind === "discussion" ? currentDiscussion(scope.discussionId) : [],
        read_moshi_ref: ({ ref }, { scope }) => scope.kind === "discussion" && ref.id === scope.discussionId && !ref.cursor
          ? currentDiscussion(ref.id) : [],
      },
    },
    {
      source: "tasks", scopes,
      queries: {
        current_workspace_context: (_, { scope, limit }) => {
          if (scope.kind !== "workspace") return [];
          const openTasks = options.snapshot().tasks.filter((task) => !task.completed).slice(0, Math.min(limit, 8));
          if (!openTasks.length) return [];
          return [{
            id: "tasks-summary",
            read: () => {
              const { language, stages } = options.snapshot();
              const english = language === "en";
              const lines = openTasks.map((task) => {
                const stage = stages.find((item) => item.id === task.stage);
                const stageName = english ? stage?.labelEn ?? task.stage : stage?.labelZh ?? task.stage;
                return `[task:${task.id}] ${task.title} (${stageName} · ${task.priority})`;
              });
              return {
                text: `${english ? "Open board tasks:" : "看板进行中任务："}\n${lines.join("\n")}`,
                capturedAt: new Date().toISOString(),
              };
            },
          }];
        },
        tasks_overview: ({ taskIds }, { scope, limit }) => {
          const tasks = options.snapshot().tasks;
          return (taskIds ? tasks.filter(({ id }) => taskIds.includes(id))
            : tasks.filter(({ id }) => scoped(options.ownership("tasks", id) ?? {}, scope)).slice(0, limit + 1))
            .map(({ id }) => taskCandidate(id));
        },
        search_moshi_context: ({ query }, { scope, limit }) => options.snapshot().tasks
          .filter((task) => scoped(options.ownership("tasks", task.id) ?? {}, scope)
            && matches(query, task.id, task.title, task.description))
          .slice(0, limit + 1).map(({ id }) => taskCandidate(id)),
        read_moshi_ref: ({ ref }) => !ref.cursor && options.snapshot().tasks.some((task) => task.id === ref.id)
          ? [taskCandidate(ref.id)] : [],
      },
    },
    {
      source: "bot", scopes,
      queries: {
        current_workspace_context: (_, { scope, limit }) => {
          if (scope.kind !== "workspace") return [];
          const conversations = bots.snapshot().conversations.slice(0, Math.min(limit, 10));
          if (!conversations.length) return [];
          return [{
            id: "bots-overview",
            read: () => {
              const english = options.snapshot().language === "en";
              const lines = conversations.map((conv) => `[bot:${conv.id}] ${conv.name} (${conv.kind})`);
              return {
                text: `${english ? "Bot conversations:" : "Bot 会话列表："}\n${lines.join("\n")}`,
                capturedAt: new Date().toISOString(),
              };
            },
          }];
        },
        async *search_moshi_context({ query }, { scope, signal, limit }) {
          if (scope.kind === "workspace") {
            const messages = bots.searchMessages(query, limit + 1);
            if (messages.length) {
              for (const message of messages) yield botMessage(message.id, message.conversationId);
              return;
            }
          }
          const discussion = scope.kind === "discussion" ? await options.discussion(scope.discussionId) : undefined;
          const projectId = scope.kind === "discussion" && discussion?.id === scope.discussionId ? discussion?.projectId : undefined;
          const ids = scope.kind === "workspace"
            ? bots.snapshot().conversations.flatMap(({ id }) => [id, ...bots.threads(id).map((thread) => thread.id)])
            : options.conversationIds(scope);
          let found = 0;
          for (const id of [...new Set(ids)].slice(0, 80)) {
            signal.throwIfAborted();
            const owner = options.ownership("bot", id) ?? {};
            if (!scoped(owner, scope) || (scope.kind === "discussion" && owner.projectId !== undefined && owner.projectId !== projectId)) continue;
            const conversation = bots.getConversation(id);
            if (!conversation) continue;
            if (matches(query, id, conversation.name)) {
              yield botConversation(id);
              if (++found > limit) return;
            } else if (scope.kind !== "workspace") {
              for (const message of bots.messages(id, { limit: pageSize })) {
                if (!matches(query, message.text)) continue;
                yield botMessage(message.id, id);
                if (++found > limit) return;
              }
            }
          }
        },
        read_moshi_ref: ({ ref }) => {
          if (!ref.id.startsWith("message:")) return bots.getConversation(ref.id) ? [botConversation(ref.id, ref.cursor)] : [];
          const [, conversationId, messageId] = /^message:([^:]+):([^:]+)$/u.exec(ref.id) ?? [];
          return !ref.cursor && conversationId && messageId && bots.getConversation(conversationId)
            ? [botMessage(messageId, conversationId)] : [];
        },
      },
    },
    sessionReader("sessions"),
    sessionReader("agent-chat"),
    {
      source: "executions", scopes,
      queries: {
        current_workspace_context: (_, { scope, limit }) => {
          if (scope.kind !== "workspace") return [];
          const recent = store.list({ limit: Math.min(limit, 8) });
          if (!recent.length) return [];
          return [{
            id: "executions-overview",
            read: () => {
              const english = options.snapshot().language === "en";
              const lines = recent.map((exec) =>
                `[execution:${exec.id}] ${exec.agent ?? "Agent"} · ${exec.state}${exec.question ? ` · Q: ${exec.question}` : ""}${exec.goal ? ` · ${exec.goal}` : ""}`);
              return {
                text: `${english ? "Recent Bot executions:" : "最近 Bot 执行记录："}\n${lines.join("\n")}`,
                capturedAt: new Date().toISOString(),
              };
            },
          }];
        },
        search_moshi_context: ({ query }, { scope, limit }) => store.list({ limit: 200 })
          .filter((execution) => scoped(options.ownership("executions", execution.id) ?? {}, scope)
            && matches(query, execution.id, execution.goal, execution.state, execution.agent, execution.question, execution.lastReply))
          .slice(0, limit + 1).map(({ id }) => executionCandidate(id)),
        read_moshi_ref: ({ ref }) => !ref.cursor && store.get(ref.id) ? [executionCandidate(ref.id)] : [],
      },
    },
    createDailyChatReader(options.dailyChat, () => options.snapshot().language),
  ];
}

export function createDailyChatReader(dailyChat: MoshiContextAdapterOptions["dailyChat"], language: () => Language = () => "zh-CN"): ContextReader {
  const read = async (id: string, title: string, signal: AbortSignal, cursor?: string, query?: string) => {
    signal.throwIfAborted();
    const result = await dailyChat.snapshot({ chatId: id, beforeCursor: cursor, limit: pageSize });
    signal.throwIfAborted();
    const english = language() === "en";
    if (result.chatId !== id) throw new Error(english ? "The daily chat history changed" : "日常聊天记录已变化");
    const events = result.snapshot.events.filter((event) => event.kind === "user" || event.kind === "assistant");
    const shown = query && !matches(query, title) ? events.filter((event) => matches(query, event.text)) : events;
    if (query && !shown.length && !matches(query, title)) return;
    return {
      text: [title, ...shown.map((event) => `${english ? (event.kind === "user" ? "User: " : "Assistant: ") : (event.kind === "user" ? "用户：" : "助手：")}${event.text}`)].join("\n"),
      capturedAt: shown.at(-1)?.at, nextCursor: result.earlierCursor, truncated: !!result.earlierCursor,
    };
  };
  return {
    source: "daily-chat", scopes: ["workspace"],
    queries: {
      async *search_moshi_context({ query }, { signal, limit }) {
        signal.throwIfAborted();
        const { chats } = await dailyChat.list();
        let found = 0;
        for (const { id, title } of chats.slice(0, dailyScanLimit)) {
          const page = await read(id, title, signal, undefined, query);
          if (!page) continue;
          yield { id, read: () => page };
          if (++found > limit) return;
        }
      },
      async read_moshi_ref({ ref }, { signal }) {
        signal.throwIfAborted();
        if (ref.cursor !== undefined && !/^[nt]:./u.test(ref.cursor)) return [];
        const chat = (await dailyChat.list()).chats.find(({ id }) => id === ref.id);
        return chat ? [{ id: chat.id, async read(readSignal) {
          const page = await read(chat.id, chat.title, readSignal, ref.cursor);
          if (!page) throw new Error(language() === "en" ? "Daily chat history is unavailable" : "日常聊天记录不可用");
          return page;
        } }] : [];
      },
    },
  };
}
