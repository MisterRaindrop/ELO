import { resolveDailyChatModel } from "../../shared/daily-chat";
import { randomUUID } from "node:crypto";
import type { AppSnapshot, HostRecord, SessionRecord, StartSessionResult } from "../../shared/contracts";
import { isLocalHost } from "../../shared/session-keeper";
import type { ActivityInboxService } from "../activity/ActivityInboxService";
import type { DailyChatService } from "../daily-chat/daily-chat-service";
import { MobileGitActions } from "../mobile/mobile-git-actions";
import type { RemoteCommandRunner } from "../remote";
import { sessionTarget, type SessionBackends } from "../sessions";
import { CodexCloudInputBlockedError, type GuardTerminalAction } from "../sessions/codex-cloud-auto-reconnect";
import type { StructuredChatService } from "../structured-chat/structured-chat-service";
import type { installSurfaceWorkbench } from "../surface-workbench/install-surface-workbench";
import type { WorktreeOverviewService } from "../worktrees/worktree-overview";
import { DesktopControlHttpError, type DesktopControlHandlers, type DesktopInboxAction } from "./DesktopControlServer";

export interface DesktopControlAdapterDeps {
  getSnapshot(): AppSnapshot;
  localUser: string | undefined;
  worktreeCommands: RemoteCommandRunner;
  worktreeOverview?: Pick<WorktreeOverviewService, "overview" | "forget">;
  sessionBackends: SessionBackends;
  guardTerminalAction?: GuardTerminalAction;
  startSession(input: unknown): Promise<StartSessionResult>;
  endSession(sessionId: string): Promise<AppSnapshot>;
  deleteSession(sessionId: string): Promise<AppSnapshot>;
  getSurfaceWorkbench(): ReturnType<typeof installSurfaceWorkbench> | undefined;
  activityInbox: ActivityInboxService;
  structuredChats: StructuredChatService;
  dailyChats: DailyChatService;
}

export function createDesktopControlHandlers(deps: DesktopControlAdapterDeps): DesktopControlHandlers {
  const guardInput: GuardTerminalAction = deps.guardTerminalAction ?? ((_id, send) => send());
  const findHost = (hostId?: string): HostRecord => {
    const hosts = deps.getSnapshot().hosts.map((entry) => entry.host);
    if (hostId) {
      const exact = hosts.find((candidate) => candidate.id === hostId);
      if (!exact) throw new DesktopControlHttpError(404, `Host not found: ${hostId}`);
      return exact;
    }
    const local = hosts.find((candidate) => isLocalHost(candidate, deps.localUser)) ?? hosts[0];
    if (!local) throw new DesktopControlHttpError(404, "No host configured in ELO.");
    return local;
  };

  const findSession = (sessionId: string): { host: HostRecord; session: SessionRecord } => {
    for (const entry of deps.getSnapshot().hosts) {
      const session = entry.sessions.find((candidate) => candidate.id === sessionId);
      if (session) return { host: entry.host, session };
    }
    throw new DesktopControlHttpError(404, `Session not found: ${sessionId}`);
  };

  const git = new MobileGitActions(
    deps.worktreeCommands,
    (id) => deps.getSnapshot().hosts.find((entry) => entry.host.id === id)?.host,
  );

  return {
    worktree: {
      async list({ hostId, repoPath }) {
        const host = findHost(hostId);
        if (repoPath) {
          const result = await git.worktrees({ hostId: host.id, path: repoPath });
          return { hostId: host.id, repoPath, worktrees: result.worktrees };
        }
        const hostEntry = deps.getSnapshot().hosts.find((entry) => entry.host.id === host.id);
        const directories = [
          ...new Set(
            (hostEntry?.sessions ?? [])
              .map((session) => session.cwd?.trim())
              .filter((cwd): cwd is string => Boolean(cwd && cwd.startsWith("/"))),
          ),
        ];
        if (!deps.worktreeOverview || directories.length === 0) {
          return { hostId: host.id, repositories: [], worktrees: [] };
        }
        const overview = await deps.worktreeOverview.overview({
          hostId: host.id,
          directories,
        });
        const worktrees = overview.repos.flatMap((repo) =>
          repo.worktrees.map((wt) => ({
            ...wt,
            repository: repo.path,
          })),
        );
        return { hostId: host.id, repositories: overview.repos, worktrees };
      },

      async create({ hostId, repoPath, branchName, baseRef, targetPath }) {
        const host = findHost(hostId);
        const created = await git.worktreeCreate({
          hostId: host.id,
          repoPath,
          branchName,
          ...(baseRef ? { baseRef } : {}),
          ...(targetPath ? { targetPath } : {}),
        });
        deps.worktreeOverview?.forget(host.id);
        return { hostId: host.id, ...created };
      },

      async remove({ hostId, repoPath, worktreePath, force }) {
        const host = findHost(hostId);
        const removed = await git.worktreeRemove({
          hostId: host.id,
          repoPath,
          worktreePath,
          ...(force ? { force: true } : {}),
        });
        deps.worktreeOverview?.forget(host.id);
        return { hostId: host.id, ...removed };
      },
    },

    session: {
      async list({ hostId }) {
        const snapshot = deps.getSnapshot();
        const hosts = hostId ? snapshot.hosts.filter((entry) => entry.host.id === hostId) : snapshot.hosts;
        const sessions = hosts.flatMap((entry) =>
          entry.sessions.map((session) => ({
            id: session.id,
            hostId: entry.host.id,
            hostName: entry.host.displayName,
            name: session.displayName ?? session.remoteSessionId,
            provider: session.provider,
            state: session.runtimeState,
            agentType: session.agentType,
            cwd: session.cwd,
            worktreePath: session.worktree?.path,
            lastActivityAt: session.lastActivityAt,
          })),
        );
        return { sessions };
      },

      async start(input) {
        const host = findHost(input.hostId);
        const result = await deps.startSession({
          hostId: host.id,
          cwd: input.cwd,
          agent: input.agent ?? "shell",
          ...(input.name ? { name: input.name } : {}),
          ...(input.model ? { model: input.model } : {}),
          ...(input.prompt ? { initialPrompt: input.prompt } : {}),
          ...(input.checkout ? { checkout: input.checkout } : {}),
          ...(input.branchName ? { branchName: input.branchName } : {}),
          ...(input.taskName ? { taskName: input.taskName } : {}),
        });
        return {
          sessionId: result.startedSessionId,
          hostId: host.id,
          launch: result.launch,
          ...(result.launchError ? { launchError: result.launchError } : {}),
          ...(result.worktree ? { worktree: result.worktree } : {}),
        };
      },

      async stop({ sessionId }) {
        await deps.endSession(sessionId);
        return { sessionId, stopped: true };
      },

      async delete({ sessionId }) {
        await deps.deleteSession(sessionId);
        return { sessionId, deleted: true };
      },
    },

    terminal: {
      async list({ hostId }) {
        const snapshot = deps.getSnapshot();
        const hosts = hostId ? snapshot.hosts.filter((entry) => entry.host.id === hostId) : snapshot.hosts;
        const terminals = hosts.flatMap((entry) =>
          entry.sessions.map((session) => ({
            sessionId: session.id,
            hostId: entry.host.id,
            hostName: entry.host.displayName,
            name: session.displayName ?? session.remoteSessionId,
            provider: session.provider,
            state: session.runtimeState,
            agentType: session.agentType,
            cwd: session.cwd,
            target: sessionTarget(session),
          })),
        );
        return { terminals };
      },

      async read({ sessionId, lines }) {
        const { host, session } = findSession(sessionId);
        const backend = deps.sessionBackends.forSession(session, { includeCcmux: true });
        if (!backend) {
          throw new DesktopControlHttpError(400, `Session ${sessionId} does not support screen capture.`);
        }
        const requestedLines = Math.max(1, Math.min(2_000, lines ?? 80));
        const output = await backend.captureRecent(host, sessionTarget(session), requestedLines);
        return {
          sessionId,
          hostId: host.id,
          lines: requestedLines,
          output,
        };
      },

      send: ({ sessionId, text, submit = true }) => guardInput(sessionId, async () => {
        const { host, session } = findSession(sessionId);
        const backend = deps.sessionBackends.forSession(session, { includeCcmux: true });
        if (!backend) {
          throw new DesktopControlHttpError(400, `Session ${sessionId} does not support terminal input.`);
        }
        const target = sessionTarget(session);
        const resolved = backend.inputPane
          ? await backend.inputPane(host, target)
          : backend.resolveTarget(await backend.panes(host), target, backend.id);
        const paneId = resolved?.paneId ?? target;

        if (submit === false) {
          const outcome = await backend.pasteText(host, paneId, text);
          return { sessionId, status: outcome, submitted: false };
        }

        if (resolved && resolved.state && resolved.seq !== undefined) {
          const outcome = await backend.sendText(host, paneId, text, resolved.seq);
          return { sessionId, status: outcome, submitted: outcome === "sent" };
        }

        if (backend.typeCommand) {
          const outcome = await backend.typeCommand(host, paneId, text);
          return { sessionId, status: outcome, submitted: outcome === "sent" };
        }

        const outcome = await backend.pasteText(host, paneId, text);
        return { sessionId, status: outcome, submitted: false };
      }, { submitted: (result) => submit && result.status === "sent" && result.submitted }).catch((error) => {
        if (error instanceof CodexCloudInputBlockedError) throw new DesktopControlHttpError(409, error.message);
        throw error;
      }),
    },

    browser: {
      async list() {
        const workbench = deps.getSurfaceWorkbench();
        if (!workbench) return { available: false, tabs: [] };
        return { available: true, tabs: workbench.browser.list() };
      },

      async open({ url, id }) {
        const workbench = deps.getSurfaceWorkbench();
        if (!workbench) {
          return { available: false, url, message: "Surface workbench is not initialized." };
        }
        return workbench.browser.open(url, id);
      },

      async inspect({ id }) {
        const workbench = deps.getSurfaceWorkbench();
        if (!workbench) {
          return { available: false, message: "Surface workbench is not initialized." };
        }
        return workbench.browser.inspect(id);
      },

      async screenshot({ id }) {
        const workbench = deps.getSurfaceWorkbench();
        if (!workbench) {
          return { available: false, message: "Surface workbench is not initialized." };
        }
        return workbench.browser.screenshot(id);
      },

      async diagnostics({ id }) {
        const workbench = deps.getSurfaceWorkbench();
        if (!workbench) {
          return {
            available: false,
            consoleMessages: [],
            failedLoads: [],
            message: "Surface workbench is not initialized.",
          };
        }
        return workbench.browser.diagnostics(id);
      },
    },

    inbox: {
      async list({ bucket, unreadOnly }) {
        const snapshot = await deps.activityInbox.snapshot();
        let items = snapshot.items;
        if (bucket) {
          items = items.filter((item) => item.bucket === bucket);
        }
        if (unreadOnly) {
          items = items.filter((item) => item.unread || item.bell);
        }
        return {
          badgeCount: snapshot.badgeCount,
          updatedAt: snapshot.updatedAt,
          items,
        };
      },

      async action({ action, threadKey, eventId, hostId, all }) {
        const mapped = mapInboxAction(action, Boolean(all));
        if (all) {
          return deps.activityInbox.action({
            action: mapped,
            ...(hostId ? { hostId } : {}),
          });
        }
        if (!threadKey) {
          throw new DesktopControlHttpError(400, "threadKey is required.");
        }
        let resolvedEventId = eventId;
        if (!resolvedEventId) {
          const snapshot = await deps.activityInbox.snapshot();
          const item = snapshot.items.find((candidate) => candidate.threadKey === threadKey);
          if (!item) {
            throw new DesktopControlHttpError(404, `Inbox item not found: ${threadKey}`);
          }
          resolvedEventId = item.eventId;
        }
        return deps.activityInbox.action({
          action: mapped,
          threadKey,
          eventId: resolvedEventId,
          ...(hostId ? { hostId } : {}),
        });
      },
    },

    chat: {
      async list({ daily }) {
        if (daily) {
          const result = await deps.dailyChats.list();
          return { daily: true, chats: result.chats };
        }
        const chats = await deps.structuredChats.list();
        return { daily: false, chats };
      },

      async read({ chatId, daily, limit }) {
        if (daily) {
          const snapshot = await deps.dailyChats.snapshot({ chatId });
          return { daily: true, ...snapshot };
        }
        const result = await deps.structuredChats.snapshot({ chatId });
        if (limit !== undefined && Array.isArray(result.snapshot.events)) {
          return {
            daily: false,
            chatId: result.chatId,
            version: result.version,
            snapshot: {
              ...result.snapshot,
              events: result.snapshot.events.slice(-limit),
            },
          };
        }
        return { daily: false, ...result };
      },

      async send({ chatId, message, daily, model }) {
        if (daily) {
          const clientMessageId = randomUUID();
          if (chatId) {
            const response = await deps.dailyChats.send({
              chatId,
              clientMessageId,
              text: message,
            });
            return { daily: true, ...response };
          }
          const { models } = await deps.dailyChats.models();
          const selection = resolveDailyChatModel(models, model);
          const chosen = !model ? models[0] : selection.matched ? selection.model
            : models.find((option) => option.label === model);
          if (!chosen) {
            throw new DesktopControlHttpError(
              400,
              model ? `Daily chat model not found: ${model}` : "No Daily Chat model is configured in ELO.",
            );
          }
          const response = await deps.dailyChats.createAndSend({
            draftId: randomUUID(),
            clientMessageId,
            binding: chosen.binding.kind === "cli" && selection.embeddedEffort
              ? { ...chosen.binding, effort: selection.embeddedEffort } : chosen.binding,
            text: message,
          });
          return { daily: true, ...response };
        }
        if (!chatId) {
          throw new DesktopControlHttpError(400, "chatId is required for workspace structured chat.");
        }
        await deps.structuredChats.send({ chatId, text: message });
        return { daily: false, chatId, sent: true };
      },

      async stop({ chatId, daily }) {
        if (daily) {
          await deps.dailyChats.stop({ chatId });
          return { daily: true, chatId, stopped: true };
        }
        await deps.structuredChats.interrupt({ chatId });
        return { daily: false, chatId, stopped: true };
      },
    },
  };
}

function mapInboxAction(
  action: DesktopInboxAction,
  all: boolean,
): "markRead" | "markUnread" | "markAllRead" | "archive" | "unarchive" | "archiveAll" {
  switch (action) {
    case "read":
      return all ? "markAllRead" : "markRead";
    case "unread":
      if (all) throw new DesktopControlHttpError(400, 'action "unread" does not support all: true.');
      return "markUnread";
    case "settle":
    case "archive":
      return all ? "archiveAll" : "archive";
    case "unsettle":
      if (all) throw new DesktopControlHttpError(400, 'action "unsettle" does not support all: true.');
      return "unarchive";
  }
}
