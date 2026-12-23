import type { HostRecord } from "../../shared/contracts";
import { worktreeChannels } from "../../shared/worktrees";
import type { RemoteCommandRunner } from "../remote";
import { resolveMainCheckout } from "../sessions/session-worktree";
import type { WorktreeOverviewService } from "../worktrees/worktree-overview";
import type { WorktreeSettingsStore } from "../worktrees/worktree-settings-store";

type Handle = (channel: string, listener: (event: Electron.IpcMainInvokeEvent, value: unknown) => unknown) => void;

export interface WorktreesIpcDependencies {
  overview?: Pick<WorktreeOverviewService, "overview" | "forget">;
  settings?: Pick<WorktreeSettingsStore, "get" | "saveFor">;
  /** Finds a directory's main checkout on its host: this Mac directly, other hosts over ssh. */
  runner?: RemoteCommandRunner;
  host(hostId: string): Promise<HostRecord | undefined>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function requireText(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 4_096 || /[\u0000-\u001f\u007f]/u.test(value)) throw new Error(`Invalid ${label}`);
  return value;
}

function requirePath(value: unknown, label: string): string {
  const text = requireText(value, label);
  if (!text.startsWith("/")) throw new Error(`Invalid ${label}`);
  return text.length > 1 ? text.replace(/\/+$/u, "") || "/" : text;
}

/**
 * The sidebar's worktrees and each repository's worktree settings. register-ipc.ts lists these
 * channels as desktop only: they run git on hosts, so the phone's command registry never gets them.
 */
export function registerWorktreesIpc(handle: Handle, dependencies: WorktreesIpcDependencies): void {
  const { overview, settings, runner } = dependencies;
  if (overview) handle(worktreeChannels.overview, (_event, value) => overview.overview(value));
  if (!settings) return;
  // A repository by its main checkout, or the main checkout of the repository a directory is in.
  // Settings belong to the machine the host record reaches now (machineIdentity).
  const requireHost = async (value: unknown): Promise<HostRecord> => {
    const host = await dependencies.host(requireText(value, "host"));
    if (!host) throw new Error("这台主机已从 Moshi 中删除");
    return host;
  };
  handle(worktreeChannels.settingsGet, async (_event, value) => {
    const input = isRecord(value) ? value : {};
    const host = await requireHost(input.hostId);
    if (input.repo !== undefined) return settings.get(host, requirePath(input.repo, "repository"));
    const directory = requirePath(input.directory, "directory");
    if (!runner) return undefined;
    const repo = await resolveMainCheckout(runner, host, directory);
    return repo ? settings.get(host, repo) : undefined;
  });
  handle(worktreeChannels.settingsSave, async (_event, value) => {
    const input = isRecord(value) ? value : {};
    const host = await requireHost(input.hostId);
    // Only for the machine the dialog was loaded for: a host edited meanwhile gets a fresh look.
    return settings.saveFor(host, requirePath(input.repo, "repository"), input.machine, input);
  });
}
