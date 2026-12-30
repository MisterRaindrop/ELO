import { resolveLaunchSelection } from "../../shared/agent-launch-selection";
import { isStructuredChatAgentId, isTerminalAgentId, structuredChatPermissions, terminalAgent, type StructuredChatAgentId, type TerminalAgentId } from "../../shared/agent-catalog";
import { resolveAgentPermission } from "../../shared/agent-launch-defaults";
import { sessionAgent } from "../../shared/activity-session";
import { sessionCapabilities } from "../../shared/cloud-sessions";
import { NEW_SESSION_EFFORTS, type AppSnapshot, type HostRecord, type RemoteGitStatus, type StartSessionResult } from "../../shared/contracts";
import {
  handoffChannels,
  type ForkSideChatInput,
  type ForkSideChatResponse,
  type HandoffInput,
  type HandoffResponse,
  type HandoffSource,
  type HandoffSummaryResponse,
} from "../../shared/handoff";
import type { CreateStructuredChatInput, CreateStructuredChatResult, StructuredChatRecord, StructuredChatSnapshotResult, StructuredChatSummary } from "../../shared/structured-chat";
import { buildHandoffPrompt, buildSideChatPrompt, summarizeTranscriptEntries, type TranscriptEntry } from "../mobile/mobile-handoff";
import type { AgentChatTail } from "../mobile/mobile-session-chat";

type Handle = (channel: string, listener: (event: Electron.IpcMainInvokeEvent, value: unknown) => unknown) => void;

export interface TerminalHandoffOrigin {
  accountId?: string;
  model?: string;
  effort?: StructuredChatRecord["effort"];
  permission?: StructuredChatRecord["permission"];
  agent?: string;
  initialPrompt?: string;
}

export interface HandoffIpcDependencies {
  getSnapshot(): AppSnapshot;
  getHost(hostId: string): Promise<HostRecord | undefined>;
  readTerminalTranscript?: (input: { hostId: string; sessionId: string }) => Promise<AgentChatTail | undefined>;
  getTerminalLaunchContext?: (sessionId: string) => TerminalHandoffOrigin | undefined;
  inspectGit?: (host: HostRecord, directory: string) => Promise<RemoteGitStatus | undefined>;
  structuredChats?: {
    getRecord?(chatId: string): Promise<StructuredChatRecord | undefined>;
    snapshot(value: unknown, options?: { waitForHistory?: boolean }): Promise<StructuredChatSnapshotResult>;
    create(value: CreateStructuredChatInput): Promise<CreateStructuredChatResult>;
    forkChatAt?(chatId: string, upToEventId: string, title?: string): Promise<StructuredChatSummary | undefined>;
    send?(value: { chatId: string; text: string }): Promise<unknown>;
  };
  startSession(value: unknown): Promise<StartSessionResult>;
}

const CONTEXT_TIMEOUT_MS = 4_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireObject(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`Invalid ${label}`);
  return value;
}

function cleanOptionalText(value: unknown, label: string, maxLength: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.includes("\0") || value.length > maxLength) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

function resolveSource(input: Record<string, unknown>): HandoffSource {
  if (isRecord(input.source)) {
    const kind = input.source.kind;
    const id = input.source.id;
    if ((kind === "terminal" || kind === "chat") && typeof id === "string" && id.trim() && !/[\0\r\n]/u.test(id)) {
      return { kind, id: id.trim() };
    }
    throw new Error("Invalid handoff source");
  }
  if (typeof input.chatId === "string" && input.chatId.trim() && !/[\0\r\n]/u.test(input.chatId)) {
    return { kind: "chat", id: input.chatId.trim() };
  }
  if (typeof input.sessionId === "string" && input.sessionId.trim() && !/[\0\r\n]/u.test(input.sessionId)) {
    return { kind: "terminal", id: input.sessionId.trim() };
  }
  throw new Error("Missing handoff source");
}

async function bestEffort<T>(run: () => Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(run).catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), CONTEXT_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function sliceUpToEvent<T extends { id: string }>(entries: readonly T[], upToEventId?: string): readonly T[] {
  if (!upToEventId) return entries;
  const index = entries.findIndex((entry) => entry.id === upToEventId);
  return index >= 0 ? entries.slice(0, index + 1) : entries;
}

interface ResolvedSourceContext {
  summary: HandoffSummaryResponse;
  transcriptAvailable: boolean;
  /** Raw initial prompt recorded at terminal launch, used when switching before the CLI flushes its transcript. */
  directPrompt?: string;
  accountId?: string;
  model?: string;
  effort?: StructuredChatRecord["effort"];
  permission?: StructuredChatRecord["permission"];
}

const MAX_TERMINAL_ORIGINS = 200;

/**
 * Desktop handoff compaction, /side & /btw side-chat forking, and Chat <-> Terminal switching.
 * Works uniformly for both terminal sessions and structured chats.
 */
export function registerHandoffIpc(handle: Handle, deps: HandoffIpcDependencies): void {
  const terminalOrigins = new Map<string, TerminalHandoffOrigin>();
  const rememberTerminalOrigin = (sessionId: string, origin: TerminalHandoffOrigin): void => {
    terminalOrigins.delete(sessionId);
    terminalOrigins.set(sessionId, origin);
    if (terminalOrigins.size > MAX_TERMINAL_ORIGINS) {
      const oldest = terminalOrigins.keys().next().value;
      if (oldest !== undefined) terminalOrigins.delete(oldest);
    }
  };
  const readGit = async (hostId: string, directory: string): Promise<{ branch?: string; changedFiles?: string[] } | undefined> => {
    if (!directory || !deps.inspectGit) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    return bestEffort(async () => {
      const host = await deps.getHost(hostId);
      if (!host) return undefined;
      const status = await Promise.race([
        deps.inspectGit!(host, directory),
        new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), 1_500); }),
      ]);
      if (!status?.repositoryPath) return undefined;
      return {
        branch: status.branch,
        changedFiles: status.changes.map((change) => change.path),
      };
    }).finally(() => { if (timer) clearTimeout(timer); });
  };

  const summarizeSource = async (source: HandoffSource, upToEventId?: string): Promise<ResolvedSourceContext> => {
    if (source.kind === "chat") {
      if (!deps.structuredChats) throw new Error("Structured chat handoff is unavailable");
      const record = await deps.structuredChats.getRecord?.(source.id);
      if (!record) throw new Error("Chat not found");
      const [snap, git] = await Promise.all([
        deps.structuredChats.snapshot({ chatId: source.id }, { waitForHistory: true }),
        readGit(record.hostId, record.cwd),
      ]);
      const events = sliceUpToEvent(snap.snapshot.events, upToEventId);
      const entries: TranscriptEntry[] = events.map((event) => ({
        id: event.id,
        kind: event.kind,
        ...(event.name ? { name: event.name } : {}),
        text: event.text,
      }));
      const compacted = summarizeTranscriptEntries(entries, {
        gitChangedFiles: git?.changedFiles,
      });
      return {
        summary: {
          sourceKind: "chat",
          sourceId: record.id,
          sourceName: record.title,
          hostId: record.hostId,
          directory: record.cwd,
          branch: git?.branch ?? "",
          summary: compacted.summary,
          changedFiles: compacted.changedFiles,
          latestConclusion: compacted.latestConclusion,
          agentType: record.agent,
        },
        transcriptAvailable: true,
        ...(record.accountId ? { accountId: record.accountId } : {}),
        ...(record.model ? { model: record.model } : {}),
        ...(record.effort ? { effort: record.effort } : {}),
        ...(record.permission ? { permission: record.permission } : {}),
      };
    }

    const hostEntry = deps.getSnapshot().hosts.find((entry) => entry.sessions.some((session) => session.id === source.id));
    const session = hostEntry?.sessions.find((candidate) => candidate.id === source.id);
    if (!hostEntry || !session) throw new Error("Session not found");
    // All three terminal handoffs pass here, including the launch-prompt fallback.
    if (!sessionCapabilities(session).canHandoffToChat) {
      throw new Error("云端会话暂不支持切回本地对话或侧聊 / Cloud sessions cannot hand off to local chat");
    }
    const directory = session.cwd || session.worktree?.path || "";
    const [transcript, git] = await Promise.all([
      deps.readTerminalTranscript
        ? bestEffort(() => deps.readTerminalTranscript!({ hostId: hostEntry.host.id, sessionId: session.id }))
        : Promise.resolve(undefined),
      readGit(hostEntry.host.id, directory),
    ]);
    const rawEntries: TranscriptEntry[] = transcript?.available
      ? transcript.events.map((event) => ({
        id: event.id,
        kind: event.kind,
        ...(event.name ? { name: event.name } : {}),
        text: event.text,
      }))
      : [];
    const entries = sliceUpToEvent(rawEntries, upToEventId);
    const launchedOrigin = deps.getTerminalLaunchContext?.(session.id);
    const storedOrigin = terminalOrigins.get(session.id);
    // The session launcher also sees configured CLI arguments that can suppress a handoff choice.
    const origin = launchedOrigin ?? storedOrigin;
    const hasTranscriptEntries = Boolean(transcript?.available && entries.length > 0);
    const directPrompt = !hasTranscriptEntries && origin?.initialPrompt?.trim()
      ? origin.initialPrompt.trim()
      : undefined;
    const summaryEntries: readonly TranscriptEntry[] = hasTranscriptEntries
      ? entries
      : directPrompt
        ? [{ id: "initial-prompt", kind: "user", text: directPrompt }]
        : entries;
    const compacted = summarizeTranscriptEntries(summaryEntries, {
      isTail: transcript?.available ? transcript.start > 0 : false,
      gitChangedFiles: git?.changedFiles,
    });
    const transcriptAgent = transcript?.available ? transcript.agent : undefined;
    const resolvedAgent = transcriptAgent === "agy" ? "antigravity" : transcriptAgent ?? origin?.agent ?? sessionAgent(session);
    const sameOriginAgent = !origin?.agent || origin.agent === resolvedAgent;
    return {
      summary: {
        sourceKind: "terminal",
        sourceId: session.id,
        sourceName: session.displayName ?? session.remoteSessionId,
        hostId: hostEntry.host.id,
        directory,
        branch: git?.branch ?? "",
        summary: compacted.summary,
        changedFiles: compacted.changedFiles,
        latestConclusion: compacted.latestConclusion,
        agentType: resolvedAgent,
      },
      transcriptAvailable: hasTranscriptEntries || Boolean(directPrompt),
      ...(directPrompt ? { directPrompt } : {}),
      ...(origin?.accountId && sameOriginAgent ? { accountId: origin.accountId } : {}),
      ...(origin?.model && sameOriginAgent ? { model: origin.model } : {}),
      ...(origin?.effort && sameOriginAgent ? { effort: origin.effort } : {}),
      ...(origin?.permission ? { permission: origin.permission } : {}),
    };
  };

  handle(handoffChannels.summarize, async (_event, value: unknown): Promise<HandoffSummaryResponse> => {
    const input = requireObject(value, "handoff summarize request");
    const source = resolveSource(input);
    const upToEventId = cleanOptionalText(input.upToEventId, "event id", 256);
    const { summary } = await summarizeSource(source, upToEventId);
    return summary;
  });

  handle(handoffChannels.handoff, async (_event, value: unknown): Promise<HandoffResponse> => {
    const input = requireObject(value, "handoff request") as Record<string, unknown> & Partial<HandoffInput>;
    const source = resolveSource(input);
    const targetMode = input.targetMode;
    if (targetMode !== "chat" && targetMode !== "terminal") {
      throw new Error("Invalid handoff target mode");
    }
    const extraInstruction = cleanOptionalText(input.extraInstruction, "extra instruction", 2_000);
    const upToEventId = cleanOptionalText(input.upToEventId, "event id", 256);
    const requestedAgent = cleanOptionalText(input.targetAgentType, "target agent", 64);
    if (requestedAgent !== undefined && !isTerminalAgentId(requestedAgent)) {
      throw new Error("Unknown target agent");
    }
    const requestedModel = cleanOptionalText(input.model, "model", 160);
    const rawEffort = typeof input.effort === "string" ? input.effort.trim() : undefined;
    const explicitEffort = rawEffort === "auto" || rawEffort === ""
      ? "auto"
      : NEW_SESSION_EFFORTS.find((level) => level === rawEffort);
    const rawPermission = typeof input.permission === "string" ? input.permission.trim() : undefined;
    const requestedPermission = rawPermission && ["default", "read-only", "auto", "full"].includes(rawPermission)
      ? (rawPermission as "default" | "read-only" | "auto" | "full")
      : undefined;

    const context = await summarizeSource(source, upToEventId);
    const { summary } = context;
    if (!summary.directory) throw new Error("Source session has no working directory");

    const prompt = buildHandoffPrompt({
      sourceName: summary.sourceName,
      directory: summary.directory,
      branch: summary.branch,
      summary: summary.summary,
      changedFiles: summary.changedFiles,
      extraInstruction,
    });

    if (targetMode === "chat") {
      if (!deps.structuredChats) throw new Error("Structured chat creation is unavailable");
      const agent: StructuredChatAgentId = requestedAgent && isStructuredChatAgentId(requestedAgent)
        ? requestedAgent
        : isStructuredChatAgentId(summary.agentType)
          ? summary.agentType
          : "codex";
      const sameAgent = agent === summary.agentType;
      const targetModel = requestedModel ?? (sameAgent ? context.model : undefined);
      const targetEffort = explicitEffort ?? (sameAgent ? context.effort : undefined);
      const selection = resolveLaunchSelection(agent, { model: targetModel, effort: targetEffort, mode: "normalize" });
      if (!selection.ok) throw new Error(selection.error);
      const targetPermission = requestedPermission
        ?? context.permission
        ?? (source.kind === "terminal" && structuredChatPermissions(agent).includes("auto") ? "auto" : undefined);
      const cleanSourceName = summary.sourceName.replace(/\s*\(handoff\)\s*$/iu, "").trim() || summary.sourceName;
      const chatTitle = source.kind === "terminal"
        ? cleanSourceName.slice(0, 200)
        : `${cleanSourceName} (handoff)`.slice(0, 200);
      // Only send a prompt when there is actual conversation history, a recorded launch prompt,
      // or explicit user instruction; otherwise open a clean chat without burning an empty turn.
      const chatPrompt = context.directPrompt
        ? (extraInstruction ? `${context.directPrompt}\n\n${extraInstruction}` : context.directPrompt)
        : prompt;
      const shouldSendPrompt = source.kind !== "terminal" || context.transcriptAvailable || Boolean(extraInstruction);
      // Defer prompt delivery for instant UI switching; the renderer retires the source terminal
      // only after the new chat confirms startup/dispatch via live status patches.
      const created = await deps.structuredChats.create({
        hostId: summary.hostId,
        directory: summary.directory,
        agent,
        ...(shouldSendPrompt ? { prompt: chatPrompt } : {}),
        deferDelivery: true,
        title: chatTitle,
        ...(targetModel !== undefined ? { model: selection.model ?? "" } : {}),
        ...(targetEffort ? { effort: selection.effort ?? "auto" } : {}),
        ...(targetPermission ? { permission: targetPermission } : {}),
        ...(context.accountId && sameAgent ? { accountId: context.accountId } : {}),
      });
      return {
        sourceKind: source.kind,
        sourceId: source.id,
        targetMode: "chat",
        summary: summary.summary,
        prompt: shouldSendPrompt ? chatPrompt : "",
        transcriptAvailable: context.transcriptAvailable,
        chat: created.chat,
        ...(created.deliveryPending ? { deliveryPending: true } : {}),
        ...(created.sendError ? { sendError: created.sendError } : {}),
      };
    }

    const agent: TerminalAgentId = (requestedAgent as TerminalAgentId | undefined)
      ?? (isTerminalAgentId(summary.agentType) ? summary.agentType : "codex");
    const spec = terminalAgent(agent);
    const sameAgent = agent === summary.agentType;
    const selection = resolveLaunchSelection(agent, {
      model: requestedModel ?? (sameAgent ? context.model : undefined),
      effort: explicitEffort ?? (sameAgent ? context.effort : undefined),
      mode: "normalize",
    });
    if (!selection.ok) throw new Error(selection.error);
    const model = spec.modelFlag ? selection.model : undefined;
    const effort = selection.effort && spec.efforts?.includes(selection.effort) ? selection.effort : undefined;
    // ACP can enforce permissions in callbacks that the standalone CLI doesn't have.
    // Never pick up a more permissive saved default, or silently drop read-only mode.
    const permission = resolveAgentPermission(agent, undefined, requestedPermission ?? context.permission ?? "default");
    if (context.permission === "read-only" && permission !== "read-only") {
      throw new Error(`${spec.label} CLI 不支持当前只读权限，请先在聊天中调整权限 / Change the chat permission first. This CLI cannot preserve read-only mode.`);
    }
    const started = await deps.startSession({
      hostId: summary.hostId,
      directory: summary.directory,
      // Let the keeper allocate a valid, unique name. Chat titles are arbitrary text.
      agent,
      prompt,
      ...(source.kind === "chat" && sameAgent ? { continueChatId: source.id } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      permission,
    });
    if (started.startedSessionId && started.launch === "sent") {
      rememberTerminalOrigin(started.startedSessionId, {
        agent,
        initialPrompt: prompt,
        ...(context.accountId && sameAgent ? { accountId: context.accountId } : {}),
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        permission,
      });
    }
    const launchError = started.launchError ?? (started.launch !== "sent" ? "Agent did not receive the handoff prompt." : undefined);
    const createdSession = started.startedSessionId
      ? (started.hosts?.find((entry) => entry.host.id === summary.hostId)?.sessions.find((session) => session.id === started.startedSessionId)
        ?? deps.getSnapshot().hosts.find((entry) => entry.host.id === summary.hostId)?.sessions.find((session) => session.id === started.startedSessionId))
      : undefined;
    return {
      sourceKind: source.kind,
      sourceId: source.id,
      targetMode: "terminal",
      summary: summary.summary,
      prompt,
      transcriptAvailable: context.transcriptAvailable,
      sessionId: started.startedSessionId,
      ...(createdSession ? { session: createdSession } : {}),
      ...(launchError ? { launchError } : {}),
    };
  });

  handle(handoffChannels.forkSideChat, async (_event, value: unknown): Promise<ForkSideChatResponse> => {
    const input = requireObject(value, "side chat request") as Record<string, unknown> & Partial<ForkSideChatInput>;
    const source = resolveSource(input);
    const question = cleanOptionalText(input.question, "side question", 4_000)?.trim();
    const upToEventId = cleanOptionalText(input.upToEventId, "event id", 256);
    const customTitle = cleanOptionalText(input.title, "side chat title", 200)?.trim();
    const requestedAgent = cleanOptionalText(input.targetAgentType, "target agent", 64);
    if (requestedAgent !== undefined && !isStructuredChatAgentId(requestedAgent)) {
      throw new Error("Unsupported side chat agent");
    }
    if (!deps.structuredChats) throw new Error("Structured chat creation is unavailable");

    const context = await summarizeSource(source, upToEventId);
    const { summary } = context;
    if (!summary.directory) throw new Error("Source session has no working directory");

    const agent: StructuredChatAgentId = (requestedAgent as StructuredChatAgentId | undefined)
      ?? (isStructuredChatAgentId(summary.agentType) ? summary.agentType : "codex");
    const prompt = buildSideChatPrompt({
      sourceName: summary.sourceName,
      directory: summary.directory,
      branch: summary.branch,
      summary: summary.summary,
      changedFiles: summary.changedFiles,
      question,
    });
    const title = customTitle
      || (question ? `Side: ${question.split("\n")[0]!.slice(0, 56)}` : `${summary.sourceName} (side)`).slice(0, 200);
    if (source.kind === "chat" && upToEventId && agent === summary.agentType
        && deps.structuredChats.forkChatAt && (!question || deps.structuredChats.send)) {
      let fork: StructuredChatSummary | undefined;
      try {
        fork = await deps.structuredChats.forkChatAt(source.id, upToEventId, title);
      } catch {
        // Continue with the compacted transcript when the native operation is unavailable.
      }
      if (fork) {
        // After a native fork, retrying via summary would create a second chat.
        let sendError: string | undefined;
        if (question) {
          try {
            await deps.structuredChats.send!({ chatId: fork.id, text: question });
          } catch (error) {
            sendError = error instanceof Error ? error.message : String(error);
          }
        }
        return {
          sourceKind: source.kind, sourceId: source.id, chat: fork,
          summary: summary.summary, prompt: question ?? "",
          ...(sendError ? { sendError } : {}),
        };
      }
    }
    const sameAgent = agent === summary.agentType;
    const selection = resolveLaunchSelection(agent, {
      model: sameAgent ? context.model : undefined,
      effort: sameAgent ? context.effort : undefined,
      mode: "normalize",
    });
    if (!selection.ok) throw new Error(selection.error);
    const created = await deps.structuredChats.create({
      hostId: summary.hostId,
      directory: summary.directory,
      agent,
      prompt,
      title,
      ...(selection.model ? { model: selection.model } : {}),
      ...(sameAgent && context.effort ? { effort: selection.effort ?? "auto" } : {}),
      ...(context.permission ? { permission: context.permission } : {}),
      ...(sameAgent && context.accountId ? { accountId: context.accountId } : {}),
    });
    return {
      sourceKind: source.kind,
      sourceId: source.id,
      chat: created.chat,
      summary: summary.summary,
      prompt,
      ...(created.sendError ? { sendError: created.sendError } : {}),
    };
  });
}
