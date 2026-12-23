import { privateLaunchEnvironment } from "../../shared/agent-launch-environment";
import { shellStartCommand } from "../terminal/command";
import type {
  CreateTmuxInput,
  HostRecord,
  TmuxSessionInfo,
} from "../../shared/contracts";
import { remoteExecutablePath, remotePathPreamble } from "../remote-environment";
import { tmuxClientOption } from "../terminal/command";
import type { RemoteCommandRunner } from "../remote";
import { exactTmuxTarget } from "./tmux-ids";
import { SessionNameTakenError } from "./session-backend";
import { listPanesCommand, parsePaneStates } from "../hooks/pane-state";
import type { PaneHookState } from "../../shared/hook-contracts";

const LEGACY_HELPER_SESSION = /^moshi-hub-\d+$/u;
const LIST_BEGIN = "__MOSHI_HUB_TMUX_LIST_BEGIN_V1__";
const LIST_END = "__MOSHI_HUB_TMUX_LIST_END_V1__";
const LIST_FORMAT = [
  "#{session_name}",
  "#{session_windows}",
  "#{session_attached}",
  "#{session_created}",
  "#{session_activity}",
  // Last: a directory may hold a tab. The active pane's, where the session works now.
  "#{pane_current_path}",
].join("\t");

export type TmuxHostProbe = {
  sessions: TmuxSessionInfo[];
  panes?: PaneHookState[];
  /** Pane parsing is best effort, just as the separate pane refresh was. */
  paneError?: unknown;
};

export class TmuxService {
  constructor(
    private readonly runner: RemoteCommandRunner,
    /** New sessions' shells start with Moshi's prompt marks when the host takes them. */
    private readonly shellIntegration?: { ensure(host: HostRecord): Promise<boolean> },
  ) {}

  async captureHistory(host: HostRecord, target: string): Promise<string> {
    if (!target || target.length > 160 || /[\x00-\x1f\x7f]/u.test(target)) throw new Error("无效的 tmux 会话目标。");
    const exactTarget = exactTmuxTarget(target);
    const result = await this.runner.run(host, [
      "env", `PATH=${remoteExecutablePath}`, "tmux", "capture-pane",
      "-p", "-J", "-S", "-20000", "-E", "-", "-t", exactTarget,
    ], { timeoutMs: 20_000 });
    return result.stdout;
  }

  async captureContext(host: HostRecord, target: string): Promise<string> {
    const exactTarget = exactTmuxTarget(target);
    const result = await this.runner.run(host, [
      "env", `PATH=${remoteExecutablePath}`, "tmux", "capture-pane",
      "-p", "-J", "-S", "-200", "-E", "-", "-t", exactTarget,
    ], { timeoutMs: 8_000 });
    return result.stdout.slice(-16_000);
  }

  /** The last `lines` lines of the session's screen and scrollback. */
  async captureRecent(host: HostRecord, target: string, lines: number): Promise<string> {
    const result = await this.runner.run(host, [
      "env", `PATH=${remoteExecutablePath}`, "tmux", "capture-pane",
      "-p", "-J", "-S", `-${Math.min(Math.max(Math.trunc(lines), 1), 2_000)}`, "-E", "-", "-t", exactTmuxTarget(target),
    ], { timeoutMs: 8_000 });
    return result.stdout;
  }

  async needsPageWheel(host: HostRecord, target: string): Promise<boolean> {
    if (!target || target.length > 160 || /[\x00-\x1f\x7f]/u.test(target)) throw new Error("无效的 tmux 会话目标。");
    const result = await this.runner.run(host, [
      "env", `PATH=${remoteExecutablePath}`, "tmux", "display-message", "-p", "-t", target,
      "#{pane_current_command}\t#{alternate_on}\t#{mouse_any_flag}",
    ], { timeoutMs: 8_000 });
    // Codex owns the alternate-screen transcript but does not always request
    // mouse reports through tmux. In that state tmux forwards the wheel into
    // the pane and nothing scrolls; PageUp/PageDown navigate Codex's transcript.
    return result.stdout.trim().split("\n").some((line) => line.trim() === "codex\t1\t0");
  }

  async currentProjectPath(host: HostRecord, target: string): Promise<{ cwd: string; projectPath: string }> {
    const exactTarget = exactTmuxTarget(target);
    const result = await this.runner.run(host, [
      "env", `PATH=${remoteExecutablePath}`, "tmux", "display-message", "-p", "-t", exactTarget, "#{pane_current_path}",
    ], { timeoutMs: 8_000 });
    const cwd = absolutePath(result.stdout);
    if (!cwd) throw new Error("无法读取 tmux 当前窗格的工作目录。");
    let projectPath = cwd;
    try {
      const git = await this.runner.run(host, [
        "env", `PATH=${remoteExecutablePath}`, "git", "-C", cwd, "rev-parse", "--show-toplevel",
      ], { timeoutMs: 8_000 });
      const root = absolutePath(git.stdout);
      if (root && (root === "/" || cwd === root || cwd.startsWith(`${root}/`))) projectPath = root;
    } catch { /* A non-Git directory is still a valid working directory. */ }
    return { cwd, projectPath };
  }

  /** The name of the tmux session `target` (a session name or a %pane) belongs to. */
  async sessionName(host: HostRecord, target: string): Promise<string> {
    const result = await this.runner.run(host, [
      "env", `PATH=${remoteExecutablePath}`, "tmux", "display-message", "-p", "-t", exactTmuxTarget(target), "#{session_name}",
    ], { timeoutMs: 8_000 });
    const name = result.stdout.replace(/\r?\n$/u, "");
    if (!name || /[\x00-\x1f\x7f]/u.test(name)) throw new Error("无法读取 tmux 会话名。");
    return name;
  }

  /** Ends the tmux session with exactly this name, and everything running in it. */
  async kill(host: HostRecord, name: string): Promise<void> {
    await this.runner.run(host, [
      "env", `PATH=${remoteExecutablePath}`, "tmux", "kill-session", "-t", `=${validateSessionName(name)}`,
    ], { timeoutMs: 8_000 });
  }

  /**
   * Whether one of Moshi's attached clients sets its window's size. `claim` lets its size count
   * and takes the window to it now (tmux sizes a window by its latest active client); otherwise
   * other clients of that session decide. Resolves false when the client is not there (yet).
   */
  async setClientSize(host: HostRecord, clientKey: string, claim: boolean): Promise<boolean> {
    const option = tmuxClientOption(clientKey);
    // Taking the window back means switching the client to the session it is already on; that
    // session is read from the client's own row, never from tmux's idea of a current session.
    const change = claim
      ? `tmux refresh-client -t "$c" -f '!ignore-size' && tmux switch-client -c "$c" -t "$s"`
      : `tmux refresh-client -t "$c" -f ignore-size`;
    const result = await this.runner.run(host, [
      "sh",
      "-lc",
      `${remotePathPreamble}; c=$(tmux show-options -sv ${option} 2>/dev/null) && [ -n "$c" ]`
        + ` && s=$(tmux list-clients -F '#{client_name} #{session_id}' | awk -v c="$c" '$1 == c { print $2; exit }')`
        + ` && [ -n "$s" ] && ${change} && echo moshi-client-sized`,
    ], { timeoutMs: 8_000 }).catch(() => undefined);
    return result?.stdout.includes("moshi-client-sized") === true;
  }

  /** Forgets the client name a closed connection of Moshi's noted. */
  async forgetClient(host: HostRecord, clientKey: string): Promise<void> {
    await this.runner.run(host, [
      "env", `PATH=${remoteExecutablePath}`, "tmux", "set-option", "-su", tmuxClientOption(clientKey),
    ], { timeoutMs: 8_000 }).catch(() => undefined);
  }

  async list(host: HostRecord, signal?: AbortSignal): Promise<TmuxSessionInfo[]> {
    // `tmux list-sessions` exits with 1 when no server exists. The command is
    // fixed (no user interpolation), and treats that ordinary state as empty.
    const result = await this.runner.run(host, [
      "sh",
      "-lc",
      `${remotePathPreamble}; printf '%s\\n' '${LIST_BEGIN}'; tmux list-sessions -F '${LIST_FORMAT}' 2>/dev/null || true; printf '%s\\n' '${LIST_END}'`,
    ], { retryableRead: true, signal });
    return parseTmuxSessions(result.stdout).filter(
      (session) => !LEGACY_HELPER_SESSION.test(session.name),
    );
  }

  /**
   * Lists sessions and panes through one remote shell invocation. Session parsing remains the
   * reachability/error boundary used by `list`, while malformed pane output is reported to the
   * caller as a best-effort pane refresh failure.
   */
  async listWithPanes(host: HostRecord, signal?: AbortSignal): Promise<TmuxHostProbe> {
    const result = await this.runner.run(host, [
      "sh",
      "-lc",
      `${remotePathPreamble}; printf '%s\\n' '${LIST_BEGIN}'; tmux list-sessions -F '${LIST_FORMAT}' 2>/dev/null || true; printf '%s\\n' '${LIST_END}'; ${listPanesCommand}`,
    ], { retryableRead: true, signal });
    const sessions = parseTmuxSessions(result.stdout).filter(
      (session) => !LEGACY_HELPER_SESSION.test(session.name),
    );
    try {
      return { sessions, panes: parsePaneStates(result.stdout) };
    } catch (paneError) {
      return { sessions, paneError };
    }
  }

  async create(host: HostRecord, input: CreateTmuxInput & { exclusive?: boolean; launchEnv?: Record<string, string> }): Promise<TmuxSessionInfo> {
    if (input.hostId !== host.id) throw new Error("tmux host does not match");
    const name = validateSessionName(input.name);
    const cwd = optionalText(input.cwd, "tmux working directory");
    const existing = (await this.list(host)).find((session) => session.name === name);
    if (existing) {
      if (input.exclusive) throw new SessionNameTakenError(name);
      return existing;
    }
    if (cwd) {
      try {
        await this.runner.run(host, ["test", "-d", cwd]);
      } catch {
        throw new Error(`tmux initial directory does not exist or is not accessible: ${cwd}`);
      }
    }
    const args = [
      "env",
      `PATH=${remoteExecutablePath}`,
      "tmux",
      "new-session",
      "-d",
      "-s",
      name,
    ];
    if (cwd) args.push("-c", cwd);
    for (const [key, value] of Object.entries(privateLaunchEnvironment(input.launchEnv ?? {}))) args.push("-e", `${key}=${value}`);
    if (await this.shellIntegration?.ensure(host).catch(() => false)) args.push(shellStartCommand());
    try {
      await this.runner.run(host, args);
    } catch (error) {
      // Made by someone else since the list above: tmux refuses the name.
      if (input.exclusive && /duplicate session/iu.test(error instanceof Error ? error.message : String(error))) throw new SessionNameTakenError(name);
      throw error;
    }
    const created = (await this.list(host)).find((session) => session.name === name);
    if (!created) throw new Error("The new tmux session was not found after creation");
    return created;
  }
}

function absolutePath(output: string): string | undefined {
  const value = output.replace(/\r?\n$/u, "");
  return value.startsWith("/") && value.length <= 4_096 && !/[\x00-\x1f\x7f]/u.test(value)
    ? value : undefined;
}

export function parseTmuxSessions(source: string): TmuxSessionInfo[] {
  const framedSource = extractFramedSessionList(source);
  if (!framedSource.trim()) return [];
  return framedSource
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [name, windows, attachedClients, created, activity, ...path] = line.split("\t");
      const cwd = absolutePath(path.join("\t"));
      if (!name || !windows || !attachedClients) {
        throw new Error("tmux returned an invalid session list");
      }
      return {
        name,
        windows: parseNonNegativeInteger(windows, "window count"),
        attachedClients: parseNonNegativeInteger(attachedClients, "attached client count"),
        ...timestamp(created, "createdAt"),
        ...timestamp(activity, "lastActivityAt"),
        ...(cwd ? { cwd } : {}),
      };
    });
}

function extractFramedSessionList(source: string): string {
  const begin = source.indexOf(LIST_BEGIN);
  const end = source.indexOf(LIST_END, begin + LIST_BEGIN.length);

  // Keep accepting the original unframed format for callers of the exported
  // parser, while the live SSH path always emits framing markers. Login
  // scripts may write banners or environment notices before/after them.
  if (begin === -1 && end === -1) return source;
  if (begin === -1 || end === -1 || end < begin) {
    throw new Error("tmux returned an incomplete session list");
  }

  return source.slice(begin + LIST_BEGIN.length, end).replace(/^\r?\n/u, "");
}

function validateSessionName(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[\p{L}\p{N}\p{M}_-]{1,64}$/u.test(value)
  ) {
    throw new Error(
      "tmux session name may contain only Unicode letters, numbers, _ and -",
    );
  }
  return value;
}

function optionalText(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (
    typeof value !== "string" ||
    value.length > 4_096 ||
    /[\0\r\n]/u.test(value)
  ) {
    throw new Error(`Invalid ${label}`);
  }
  return value.trim() || undefined;
}

function parseNonNegativeInteger(value: string, label: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`Invalid tmux ${label}`);
  return parsed;
}

function timestamp(
  value: string | undefined,
  key: "createdAt" | "lastActivityAt",
): Partial<Pick<TmuxSessionInfo, "createdAt" | "lastActivityAt">> {
  if (!value) return {};
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return {};
  return { [key]: new Date(seconds * 1_000).toISOString() };
}
