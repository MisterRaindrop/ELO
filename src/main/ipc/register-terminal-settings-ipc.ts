import { access, constants } from "node:fs/promises";
import { readMacOptionAuto } from "../terminal/mac-option-auto";
import type { IpcDependencies } from "./register-ipc";
import { terminalSettingsChannels as channels, type LocalTerminalShellConfig, type TerminalSettingsBackend, type TerminalSettingsSession } from "../../shared/settings/terminal-channels";
import { sessionBackendId, sessionTarget } from "../sessions/session-backend";
import { listedSessionLabel, matchesListedSession } from "../../shared/session-keeper";
import { DaemonBackend } from "../sessions/DaemonBackend";
import { DaemonManager } from "../daemon/daemon-manager";
type Handle = (channel: string, listener: (event: Electron.IpcMainInvokeEvent, value: unknown) => unknown) => void;

export interface TerminalSettingsIpcDeps extends Pick<IpcDependencies, "hostStore" | "sessionBackends" | "coordinator"> {
  onShellConfig?: (config: LocalTerminalShellConfig) => void | Promise<void>;
}

function normalizeShellConfig(value: unknown): LocalTerminalShellConfig {
  const input = value && typeof value === "object" ? value as { defaultShell?: unknown; defaultShellArgs?: unknown } : {};
  const defaultShell = typeof input.defaultShell === "string" ? input.defaultShell.trim().slice(0, 1024) : "";
  const defaultShellArgs = Array.isArray(input.defaultShellArgs)
    ? input.defaultShellArgs.filter((item): item is string => typeof item === "string" && item.length > 0 && item.length <= 1024).slice(0, 64)
    : undefined;
  return { defaultShell, ...(defaultShellArgs !== undefined ? { defaultShellArgs } : {}) };
}

/** Desktop-only lifecycle commands: every request carries a host and an explicit backend. */
export function registerTerminalSettingsIpc(handle: Handle, deps: TerminalSettingsIpcDeps): void {
  handle(channels.optionAuto, () => readMacOptionAuto());
  handle(channels.systemShell, () => ({ shell: (process.env.SHELL ?? "").trim() || "/bin/zsh" }));
  handle(channels.shellPathExists, async (_event, value) => {
    const raw = typeof value === "string" ? value : (value as { path?: unknown } | null)?.path;
    const candidate = typeof raw === "string" ? raw.trim() : "";
    if (!candidate || candidate.length > 1024 || /[\0\r\n]/u.test(candidate)) return false;
    try {
      await access(candidate, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
  handle(channels.shellConfigSet, async (_event, value) => {
    const config = normalizeShellConfig(value);
    await deps.onShellConfig?.(config);
    return config;
  });
  async function scope(value: unknown) {
    const input = value as { hostId?: unknown; backend?: unknown } | null;
    if (typeof input?.hostId !== "string" || !["tmux", "moshi", "plain"].includes(input.backend as string)) throw new Error("Invalid terminal scope");
    const host = (await deps.hostStore.list()).find((candidate) => candidate.id === input.hostId);
    if (!host) throw new Error("Host not found");
    const backend = input.backend as TerminalSettingsBackend;
    const sessions = deps.coordinator.getSnapshot().hosts.find((candidate) => candidate.host.id === host.id)?.sessions ?? [];
    return { host, backend, sessions };
  }
  handle(channels.daemonDiagnostics, async (_event, value) => {
    const { host, backend } = await scope(value);
    if (backend !== "moshi" || !deps.sessionBackends.has("moshi")) return [];
    const moshi = deps.sessionBackends.get("moshi");
    if (!(moshi instanceof DaemonBackend) || !moshi.isLocal(host)) return [];
    const manager = moshi.clientFor(host);
    return manager instanceof DaemonManager ? manager.listDaemonDiagnostics() : [];
  });
  handle(channels.sessionsList, async (_event, value) => {
    const { host, backend, sessions } = await scope(value);
    if (backend === "plain") return sessions.filter((s) => s.provider === "shell").map((s): TerminalSettingsSession => ({ hostId: host.id, backend, name: s.displayName ?? s.remoteSessionId, sessionId: s.id }));
    const own = deps.sessionBackends.get(backend);
    if (!own.serves(host)) return [];
    const listed = await own.listSessions(host);
    if (backend === "moshi") return listed.map((session): TerminalSettingsSession => ({
      hostId: host.id, backend, name: session.name, terminalId: session.terminalId,
      ...(session.nameCollision ? { label: listedSessionLabel(session) } : {}),
      sessionId: sessions.find((record) => matchesListedSession(record, session))?.id,
    }));
    const opened = await Promise.all(sessions.filter((s) => sessionBackendId(s, { includeCcmux: true }) === backend).map(async (session) => {
      const name = listed.some((s) => s.name === session.remoteSessionId) ? session.remoteSessionId
        : await own.sessionName(host, sessionTarget(session)).catch(() => undefined);
      return { session, name };
    }));
    return listed.map((session): TerminalSettingsSession => {
      const view = opened.find((s) => s.name === session.name);
      return { hostId: host.id, backend, name: session.name, ...(view ? { sessionId: view.session.id } : {}) };
    });
  });
  handle(channels.sessionsAction, async (_event, value) => {
    const input = value as { confirmed?: unknown; action?: unknown; name?: unknown } | null;
    if (input?.confirmed !== true) throw new Error("Confirmation required");
    const { host, backend } = await scope(value);
    if (input.action === "end-tmux" && backend === "tmux") {
      if (typeof input.name !== "string" || !input.name || input.name.length > 256 || /[\x00-\x1f\x7f]/u.test(input.name)) throw new Error("Invalid session name");
      const own = deps.sessionBackends.get("tmux");
      if (!own.serves(host) || !(await own.listSessions(host)).some((s) => s.name === input.name)) throw new Error("Session not found");
      await own.killSession(host, input.name);
      return;
    }
    if (input.action === "restart-daemon" && backend === "moshi") {
      const own = deps.sessionBackends.get("moshi");
      if (!own.serves(host) || !own.restartDaemon) throw new Error("Daemon restart unavailable");
      await own.restartDaemon(host);
      return;
    }
    throw new Error("Action does not match backend");
  });
}
