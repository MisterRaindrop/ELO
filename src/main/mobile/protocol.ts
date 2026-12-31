import type { AppSnapshot, HostRecord } from "../../shared/contracts";
import type { StructuredChatSummary } from "../../shared/structured-chat";
import { sessionAgent } from "../../shared/activity-session";
import { posix } from "node:path";
import { cloudChannels, type CloudProjectRecord } from "../../shared/cloud-sessions";
import { dailyChatChannels } from "../../shared/daily-chat";
import { activeSubagentsOf } from "../../shared/subagent-roster";
import { taskEditRevision } from "../tasks/TaskStore";
import { isMobileProjectPath, parseMobileProjectId } from "./mobile-project-id";

export const MOBILE_PROTOCOL = 1;
const mobileChatReads = ["remote-chat:list", "remote-chat:models", "remote-chat:snapshot"];
const mobileDailyChatReads = [
  dailyChatChannels.list, dailyChatChannels.models, dailyChatChannels.snapshot, dailyChatChannels.promotePreview,
];
const mobileGitAndFileReads = [
  "remote-git:branches", "remote-git:pr-list", "remote-files:search",
  "remote-git:worktrees", "remote-git:issues", "remote-git:pr-comments",
  "mobile:session-image-thumb", "mobile:checkpoint-list",
];
const mobileWorkspaceReads = ["remote-mcp:list", "mobile:mcp-list", "remote-preview:ports", "mobile:diagnostics"];
const mobileThreadReads = ["mobile:global-search", "mobile:thread-summary", "mobile:project-scripts"];
const mobileArtifactAndEnvironmentReads = ["mobile:artifacts-list", "mobile:notes-list", "mobile:cli-status", "mobile:env-doctor"];
const mobileInboxAndSettingsReads = [
  "mobile:activity-preview", "mobile:ai-settings-get", "mobile:plugin-model-catalog",
  "mobile:agent-defaults-get", "mobile:worktree-cleanup-scan", "mobile:notification-prefs-get",
];
const mobilePowerToolsReads = [
  "mobile:bot-control-get", "mobile:git-defaults-get", "mobile:knowledge-status",
  "mobile:knowledge-pending", "mobile:knowledge-search", "mobile:knowledge-entry", "mobile:knowledge-list", "mobile:plugins-list",
];
const mobileTrackerReads = ["mobile:tracker-sources", "mobile:tracker-items"];
const mobileRuntimeAndPrReads = ["mobile:runtime-controls-get", "mobile:pr-watch-list", "mobile:pr-mr-list"];
/** Commands that only read: a retry just reads again, so their (often large) results are not kept for replay. */
export const mobileReadCommands = new Set([
  ...mobileChatReads,
  cloudChannels.projectsList,
  ...mobileDailyChatReads,
  "mobile:usage", "mobile:usage-stats", "mobile:inbox",
  ...mobileInboxAndSettingsReads,
  ...mobilePowerToolsReads,
  ...mobileRuntimeAndPrReads,
  ...mobileGitAndFileReads,
  ...mobileTrackerReads,
  ...mobileWorkspaceReads,
  ...mobileThreadReads,
  ...mobileArtifactAndEnvironmentReads,
  "mobile:autopilot-summary",
  "mobile:session-chat", "mobile:session-chat-prompt", "mobile:session-approval", "mobile:agent-history", "mobile:bot-snapshot", "mobile:bot-messages", "mobile:bot-image", "mobile:bot-model-options", "mobile:bot-threads", "mobile:bot-schedule-list",
  "mobile:bot-needs-you", "mobile:bot-items", "mobile:bot-item",
  "mobile:bot-repo-rules",
  "mobile:bot-soul", "mobile:bot-memory", "mobile:bot-memory-history", "mobile:bot-journal", "mobile:bot-skills", "mobile:bot-skill",
  "mobile:bot-group-approvals",
  "mobile:bot-connectors", "mobile:bot-webhook-calls", "mobile:bot-access-requests", "mobile:bot-chat-connectors",
  "mobile:bot-chat-tree", "mobile:bot-activity", "mobile:bot-up-next",
  "mobile:bot-sharing", "mobile:bot-computer",
  "mobile:task-read", "mobile:project-directories", "mobile:voice-library", "mobile:voice-runtime-status", "mobile:discussion-queue", "mobile:discussion-options", "mobile:discussion-status", "mobile:approvals", "mobile:secret-requests", "mobile:uplink-space-status",
  "tmux:list", "tmux:capture-history", "remote-directory:list", "remote-file:read", "remote-git:inspect", "remote-git-diff:read", "remote-git-commit:read",
  "voice:list", "voice:config", "voice:codex-models",
]);
export const mobileCommands = new Set([
  ...mobileChatReads, "remote-chat:create", "remote-chat:send", "remote-chat:answer", "remote-chat:stop",
  "remote-chat:options", "remote-chat:rename", "remote-chat:archive", "remote-chat:delete", "remote-chat:recover",
  // Classify Core's maintenance writes too. Desktop exposes only registered handlers.
  "remote-chat:runtime-settings", "remote-chat:import",
  cloudChannels.projectsList, cloudChannels.projectsSave, cloudChannels.projectsDelete,
  "mobile:usage", "mobile:usage-stats", "mobile:account-switch", "mobile:inbox", "mobile:inbox-action",
  ...mobileInboxAndSettingsReads,
  "mobile:ai-summary-settings-save", "mobile:plugin-model-save", "mobile:claude-usage-polling-set",
  "mobile:agent-defaults-save", "mobile:worktree-cleanup-delete", "mobile:notification-prefs-save",
  ...mobilePowerToolsReads,
  "mobile:bot-control-save", "mobile:bot-pause-all", "mobile:git-defaults-save",
  "mobile:knowledge-review", "mobile:knowledge-generate-report", "mobile:plugin-restart-worker", "mobile:plugin-toggle",
  ...mobileRuntimeAndPrReads,
  "mobile:account-failover-set", "mobile:hibernation-policy-save", "mobile:cloud-vm-action",
  "mobile:pr-watch-upsert", "mobile:pr-watch-remove", "mobile:pr-distill",
  ...mobileDailyChatReads, dailyChatChannels.createAndSend, dailyChatChannels.send, dailyChatChannels.stop,
  dailyChatChannels.recover, dailyChatChannels.answer, dailyChatChannels.rename, dailyChatChannels.pin,
  dailyChatChannels.markRead, dailyChatChannels.delete, dailyChatChannels.promoteExecute,
  "mobile:autopilot-summary", "mobile:autopilot-decision", "mobile:autopilot-approval", "mobile:autopilot-run-action",
  "mobile:session-chat", "mobile:session-chat-send", "mobile:session-chat-interrupt", "mobile:session-chat-prompt", "mobile:session-chat-answer", "mobile:session-approval", "mobile:session-approval-decide", "mobile:session-upload-directory",
  "mobile:agent-history", "mobile:session-start", "mobile:session-resume", "mobile:session-fork",
  "mobile:session-title-set",
  ...mobileThreadReads, "mobile:session-handoff", "mobile:issue-thread-launch",
  ...mobileArtifactAndEnvironmentReads, "mobile:notes-save", "mobile:notes-delete", "mobile:cli-update",
  "mobile:bot-snapshot", "mobile:bot-messages", "mobile:bot-model-options", "mobile:bot-options", "mobile:bot-create", "mobile:bot-send", "mobile:bot-image-save", "mobile:bot-image",
  "mobile:bot-link-session", "mobile:bot-unlink-session", "mobile:bot-execution-action",
  "mobile:bot-link-tasks", "mobile:bot-threads", "mobile:bot-thread-review", "mobile:bot-unlink-thread",
  "mobile:bot-answer-question", "mobile:bot-answer-choice", "mobile:bot-work-offer", "mobile:bot-handoff-retry", "mobile:bot-memory-undo",
  "mobile:bot-update", "mobile:bot-delete", "mobile:bot-conversation-rename", "mobile:bot-conversation-delete",
  "mobile:bot-schedule-list", "mobile:bot-schedule-save", "mobile:bot-schedule-delete", "mobile:bot-schedule-run",
  "mobile:bot-needs-you", "mobile:bot-items", "mobile:bot-item", "mobile:bot-item-comment", "mobile:bot-item-status", "mobile:bot-item-snooze", "mobile:bot-item-seen",
  "mobile:bot-repo-rules", "mobile:bot-repo-rule-toggle", "mobile:bot-repo-rule-run",
  "mobile:bot-soul", "mobile:bot-soul-save", "mobile:bot-memory", "mobile:bot-memory-save", "mobile:bot-memory-move", "mobile:bot-memory-delete",
  "mobile:bot-memory-history", "mobile:bot-memory-history-undo", "mobile:bot-journal",
  "mobile:bot-skills", "mobile:bot-skill", "mobile:bot-skill-save", "mobile:bot-skill-delete",
  "mobile:bot-group-stop", "mobile:bot-group-members", "mobile:bot-group-new-thread", "mobile:bot-group-approvals",
  "mobile:bot-connectors", "mobile:bot-webhook-calls", "mobile:bot-access-requests", "mobile:bot-access-decide", "mobile:bot-chat-connectors",
  "mobile:bot-chat-tree", "mobile:bot-activity", "mobile:bot-up-next",
  "mobile:bot-sharing", "mobile:bot-computer", "mobile:bot-computer-set",
  "mobile:task-create",
  "mobile:discussion-create",
  "mobile:discussion-queue", "mobile:discussion-queue-update", "mobile:discussion-queue-add",
  "mobile:discussion-create-project",
  "mobile:project-directories",
  "mobile:task-edit",
  "mobile:task-read",
  "mobile:voice-library", "mobile:voice-runtime-status",
  "task:create", "task:delete", "task:update", "task:move", "task:link-session",
  "stage:create", "stage:move", "stage:rename", "stage:delete",
  "host:save", "host:remove", "host:move", "host:sync", "host:connect", "host:disconnect",
  "session:create", "session:delete", "session:move", "tmux:list", "tmux:create", "tmux:capture-history",
  "remote-directory:list", "remote-file:read", "remote-file:write", "remote-entry:delete",
  // Diff captures the current Git tree before comparing it, which can run clean filters.
  "mobile:checkpoint-create", "mobile:checkpoint-diff", "mobile:checkpoint-restore",
  "remote-git:inspect", "remote-git-diff:read", "remote-git-commit:read",
  ...mobileGitAndFileReads,
  ...mobileTrackerReads,
  ...mobileWorkspaceReads,
  "remote-git:commit", "remote-git:push", "remote-git:create-pr",
  "remote-git:checkout", "remote-git:stage", "remote-git:discard", "remote-git:pr-merge",
  "remote-git:worktree-create", "remote-git:worktree-remove", "remote-mcp:toggle",
  "voice:list", "voice:create", "voice:delete", "voice:refresh-context", "voice:cancel",
  "mobile:discussion-send", "mobile:discussion-summary", "voice:config", "voice:codex-models", "voice:set-provider", "voice:set-voice",
  "mobile:approvals", "mobile:approval-resolve",
  "mobile:secret-requests", "mobile:secret-submit", "mobile:secret-cancel",
  "mobile:uplink-space-status", "mobile:uplink-space-pair", "mobile:uplink-space-poll",
  "mobile:discussion-options", "mobile:discussion-status", "mobile:discussion-cancel",
]);

const sensitiveResultKey = /^(?:authorization(?:header)?|bearer|credentials?|password|passwd|passphrase|secrets?|tokens?|cookies?|jwt)$/u;

function isSensitiveResultKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/gu, "");
  if (sensitiveResultKey.test(normalized)) return true;
  // Recognize names such as providerApiKey and refresh_token alongside the bare fields.
  return /(?:api(?:keys?|token)|password|passphrase|privatekey(?:path|ref|pem)?|(?:access|refresh|session|bearer|auth|id|device)token|(?:credential|secret|auth|token)ref|secretaccesskey|clientsecret)$/u.test(normalized);
}

/** Do not let local credential fields or references cross the device boundary. */
export function publicResult(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(publicResult);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) =>
    !isSensitiveResultKey(key),
  ).map(([key, item]) => [key, publicResult(item)]));
}

export interface MobileSnapshotOptions {
  isLocal?: (host: HostRecord) => boolean;
  uplinkHostIdFor?: (hostId: string) => string | undefined;
  sessionTitleFor?: (sessionId: string) => string | undefined;
  sessionConversationIdFor?: (sessionId: string) => string | undefined;
  cloudProjects?: CloudProjectRecord[];
  structuredChats?: readonly StructuredChatSummary[];
  chatTitleFor?: (chatId: string) => string | undefined;
}

function mobileChatSession(chat: StructuredChatSummary, chatTitleFor?: MobileSnapshotOptions["chatTitleFor"]) {
  const id = "chat:" + chat.id;
  const name = chat.title || posix.basename(chat.cwd);
  const state = chat.status === "working" || chat.status === "starting" ? "running"
    : chat.status === "waiting" || chat.status === "unavailable" ? chat.status
    : chat.lastTurn?.status === "failed" ? "failed" : "done";
  const row = {
    id, chatID: chat.id, remoteSessionID: id, hostID: chat.hostId,
    name, title: chatTitleFor?.(chat.id)?.trim() || name, kind: "structured_chat" as const,
    directory: chat.cwd, state, agentType: chat.agent, agentSessionID: chat.agentSessionId,
    attentionType: chat.prompt?.kind, pendingTool: chat.prompt?.title, lastActivityAt: chat.updatedAt ?? chat.createdAt,
  };
  return row as typeof row & { cloudProvider?: never; pane?: never };
}

export function mobileSnapshot(
  snapshot: AppSnapshot & Pick<MobileSnapshotOptions, "structuredChats" | "chatTitleFor">,
  options?: MobileSnapshotOptions | MobileSnapshotOptions["isLocal"],
  legacyUplinkHostIdFor?: MobileSnapshotOptions["uplinkHostIdFor"],
  legacySessionTitleFor?: MobileSnapshotOptions["sessionTitleFor"],
) {
  const { isLocal, uplinkHostIdFor, sessionTitleFor, sessionConversationIdFor, cloudProjects,
    structuredChats = snapshot.structuredChats, chatTitleFor = snapshot.chatTitleFor }: MobileSnapshotOptions =
    typeof options === "function" || options === undefined
      ? { isLocal: options, uplinkHostIdFor: legacyUplinkHostIdFor, sessionTitleFor: legacySessionTitleFor }
      : options;
  const sessions = snapshot.hosts.flatMap(({ sessions }) => sessions);
  const firstSessionById = new Map<string, (typeof sessions)[number]>();
  const waitingSessionIds = new Set<string>();
  for (const session of sessions) {
    if (!firstSessionById.has(session.id)) firstSessionById.set(session.id, session);
    if (session.runtimeState === "waiting") waitingSessionIds.add(session.id);
  }
  return {
    ...(cloudProjects ? { cloudProjects } : {}),
    hosts: snapshot.hosts.map(({ host, runtimeState }) => {
      const uplinkHostID = uplinkHostIdFor?.(host.id);
      return {
        id: host.id, name: host.displayName, address: host.address, username: host.username,
        port: host.sshPort, online: runtimeState === "online", runtimeState,
        authKind: host.authKind, preferredTransport: host.preferredTransport, isLocal: isLocal?.(host),
        ...(uplinkHostID ? { uplinkHostID } : {}),
      };
    }),
    stages: snapshot.stages.map((stage) => ({ id: stage.id, title: stage.labelZh, color: stage.color })),
    tasks: snapshot.tasks.map((task) => ({
      id: task.id, title: task.title, stageID: task.stage, sessionID: task.sessionId,
      assistant: (task.sessionId ? firstSessionById.get(task.sessionId)?.agentType : undefined) ?? "",
      updatedAt: Date.parse(task.updatedAt) / 1000, note: task.description ?? "",
      needsAttention: Boolean(task.sessionId && waitingSessionIds.has(task.sessionId)),
      completed: task.completed ?? false, priority: task.priority, checklist: task.checklist, repo: task.repo,
      editRevision: taskEditRevision(task),
    })),
    sessions: [...sessions.map((session) => {
      const title = sessionTitleFor?.(session.id)?.trim() || undefined;
      const agentSessionID = sessionConversationIdFor?.(session.id)?.trim();
      const agent = sessionAgent(session);
      const { cloud } = session;
      const project = cloud?.provider === "agy" ? cloud.confirmedProject ?? cloud.requestedProject : undefined;
      const knownCloud = cloud?.provider === "codex" || cloud?.provider === "agy" ? cloud : undefined;
      return {
        id: session.id, hostID: session.hostId, name: session.displayName ?? session.remoteSessionId,
        ...(title ? { title } : {}),
        ...(agentSessionID ? { agentSessionID } : {}),
        // iOS reserves environmentKind for the host VM. Keep account and remote conversation IDs private.
        ...(cloud ? { cloudProvider: cloud.provider } : {}),
        ...(cloud?.provider === "codex" && cloud.envId ? { cloudEnvId: cloud.envId } : {}),
        ...(project ? { cloudProject: project } : {}),
        ...(knownCloud?.projectId ? { cloudProjectId: knownCloud.projectId } : {}),
        ...(knownCloud?.projectName ? { cloudProjectName: knownCloud.projectName } : {}),
        ...(knownCloud?.repo ? { cloudRepo: knownCloud.repo } : {}),
        kind: session.provider === "shell" ? "shell" : "tmux", directory: session.cwd ?? "~",
        remoteSessionID: session.remoteSessionId, pane: session.tmuxPane, state: session.runtimeState,
        agentType: agentSessionID && agent !== "terminal" ? agent : session.agentType,
        attentionType: session.attentionType, pendingTool: session.pendingTool,
        preview: session.preview?.trim().slice(0, 400) || undefined, lastActivityAt: session.lastActivityAt,
        subagentCount: session.subagents ? activeSubagentsOf(session).length : undefined,
        programStatusLabel: session.programStatus?.message, programStatusState: session.programStatus?.state,
        programStatusKind: session.programStatus?.kind, hookEvent: session.hookState?.event,
      };
    }), ...(structuredChats ?? []).filter((chat) => !("archived" in chat && chat.archived === true))
      .map((chat) => mobileChatSession(chat, chatTitleFor))],
    bots: [], messages: [],
  };
}

export type MobileProjectRoot = { hostId: string; path: string };
export type ResolveMobileProject = (id: string) => MobileProjectRoot | undefined;

export function mobilePathWithin(root: string, path: unknown): path is string {
  if (typeof path !== "string" || !isMobileProjectPath(root) || !isMobileProjectPath(path)) return false;
  const relative = posix.relative(root, path);
  return relative !== ".." && !relative.startsWith("../");
}

export function mobileProjectScope(snapshot: unknown, ids: string[], resolve?: ResolveMobileProject) {
  const source = (snapshot ?? {}) as Partial<ReturnType<typeof mobileSnapshot>>;
  const allHosts = source.hosts ?? [];
  const hostIds = new Set(allHosts.map((host) => host.id));
  const roots = ids.flatMap((id): MobileProjectRoot[] => {
    const parsed = parseMobileProjectId(id);
    if (!parsed) return [];
    if (parsed.kind === "local") {
      return allHosts.filter((host) => host.isLocal === true).map((host) => ({ hostId: host.id, path: parsed.path }));
    }
    const project = parsed.kind === "host" ? { hostId: parsed.hostId, path: parsed.path } : resolve?.(parsed.id);
    return project && hostIds.has(project.hostId) && isMobileProjectPath(project.path) ? [project] : [];
  });
  const sessions = (source.sessions ?? []).filter((session) => roots.some((root) =>
    root.hostId === session.hostID && mobilePathWithin(root.path, session.directory)));
  const sessionIds = new Set(sessions.map((session) => session.id));
  const tasks = (source.tasks ?? []).filter((task) => task.sessionID && sessionIds.has(task.sessionID));
  const stageIds = new Set(tasks.map((task) => task.stageID));
  const hosts = allHosts.filter((host) => roots.some((root) => root.hostId === host.id));
  const stages = (source.stages ?? []).filter((stage) => stageIds.has(stage.id));
  return { roots, workspace: { sessions, hosts, tasks, stages, bots: [], messages: [] } };
}
