import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { HostSnapshot, SidebarProjectsState } from "../../../shared/contracts";
import { hostConnectionKey } from "../../../shared/session-keeper";
import { worktreeChannels, type WorktreeOverview, type WorktreeOverviewInput } from "../../../shared/worktrees";
import type { SessionWhereabouts, SidebarFolderView } from "./folders";
import { normalizeDirectory } from "./projects";
import { isWorktreeHintResolved, overviewDirectories, shownOn, withWorktreeHint, type WorktreeHintInput } from "./worktree-groups";

export type WorktreeInvoke = <T>(channel: string, payload?: unknown) => Promise<T>;

/** As often as the sidebar refreshes a machine's sessions that are not in the Hub yet. */
export const WORKTREE_REFRESH_MS = 60_000;
const SETTLE_MS = 300;
const FORCE_WINDOW_MS = 2_000;

interface PendingWorktreeHint extends WorktreeHintInput {
  createdAt: number;
}

export interface WorktreeOverviews {
  overviews: Readonly<Record<string, WorktreeOverview>>;
  /** Reads a host's worktrees again now, past the main process's short cache. */
  refresh(hostId: string): void;
  /** Optimistically records a freshly created worktree before git scanning finishes. */
  registerWorktree?(hostId: string, created: WorktreeHintInput): void;
  /** Optimistically drops a deleted worktree so it does not linger while git scanning finishes. */
  forgetWorktree?(hostId: string, path: string): void;
  /** For useWorktreeOverviewPolling. */
  receive(connectionKey: string, overview: WorktreeOverview): void;
  forced?: { hostId: string; at: number };
}

/** The machines' worktrees as last read. The sidebar groups its folders with them. */
export function useWorktreeOverviews(hosts?: readonly HostSnapshot[]): WorktreeOverviews {
  const [answers, setAnswers] = useState<Readonly<Record<string, { connectionKey: string; overview: WorktreeOverview }>>>({});
  const [pendingHints, setPendingHints] = useState<Readonly<Record<string, { connectionKey: string; hints: readonly PendingWorktreeHint[] }>>>({});
  const connections = useMemo(() => new Map((hosts ?? []).map(({ host }) => [host.id, hostConnectionKey(host)])), [hosts]);
  const latestConnections = useRef(connections);
  useLayoutEffect(() => { latestConnections.current = connections; }, [connections]);
  const overviews = useMemo(() => {
    const current: Record<string, WorktreeOverview> = {};
    const hostIds = new Set([...Object.keys(answers), ...Object.keys(pendingHints)]);
    for (const hostId of hostIds) {
      const connectionKey = connections.get(hostId);
      if (!connectionKey) continue;
      const answer = answers[hostId];
      const base = answer?.connectionKey === connectionKey ? answer.overview : undefined;
      const pending = pendingHints[hostId];
      const hints = pending?.connectionKey === connectionKey ? pending.hints : undefined;
      if (!base && !hints?.length) continue;
      let merged = base;
      if (hints?.length) {
        const freshSuccess = Boolean(base && !base.error && base.checkedAt > 0);
        for (const hint of hints) {
          if (freshSuccess && base!.checkedAt >= hint.createdAt) continue;
          merged = withWorktreeHint(merged, hostId, hint);
        }
      }
      if (merged) current[hostId] = merged;
    }
    return current;
  }, [answers, pendingHints, connections]);
  useEffect(() => {
    const staleAnswers = Object.entries(answers).some(([hostId, answer]) => answer.connectionKey !== connections.get(hostId));
    if (staleAnswers) {
      setAnswers((current) => {
        const entries = Object.entries(current);
        const retained = entries.filter(([hostId, answer]) => answer.connectionKey === connections.get(hostId));
        return retained.length === entries.length ? current : Object.fromEntries(retained);
      });
    }
    const staleHints = Object.entries(pendingHints).some(([hostId, entry]) => entry.connectionKey !== connections.get(hostId));
    if (staleHints) {
      setPendingHints((current) => {
        const entries = Object.entries(current);
        const retained = entries.filter(([hostId, entry]) => entry.connectionKey === connections.get(hostId));
        return retained.length === entries.length ? current : Object.fromEntries(retained);
      });
    }
  }, [answers, pendingHints, connections]);
  const [forced, setForced] = useState<{ hostId: string; at: number }>();
  const refresh = useCallback((hostId: string): void => setForced({ hostId, at: Date.now() }), []);
  const receive = useCallback((connectionKey: string, overview: WorktreeOverview): void => {
    if (latestConnections.current.get(overview.hostId) !== connectionKey) return;
    setAnswers((current) => {
      const answer = current[overview.hostId];
      const previous = answer?.connectionKey === connectionKey ? answer.overview : undefined;
      // A new timestamp alone does not change any of the sidebar or board's rows.
      if (previous && previous.error === overview.error
        && JSON.stringify(previous.directories) === JSON.stringify(overview.directories)
        && JSON.stringify(previous.repos) === JSON.stringify(overview.repos)) return current;
      return { ...current, [overview.hostId]: { connectionKey, overview } };
    });
    // Retain pending hints across failed/error scans; prune once a fresh successful scan resolves or supersedes them.
    if (!overview.error && overview.checkedAt > 0) {
      setPendingHints((current) => {
        const entry = current[overview.hostId];
        if (!entry || entry.connectionKey !== connectionKey) return current;
        const remaining = entry.hints.filter((hint) =>
          overview.checkedAt < hint.createdAt && !isWorktreeHintResolved(overview, hint));
        if (remaining.length === entry.hints.length) return current;
        if (!remaining.length) {
          const { [overview.hostId]: _removed, ...rest } = current;
          return rest;
        }
        return { ...current, [overview.hostId]: { connectionKey, hints: remaining } };
      });
    }
  }, []);
  const registerWorktree = useCallback((hostId: string, created: WorktreeHintInput): void => {
    const connectionKey = latestConnections.current.get(hostId);
    if (!connectionKey) return;
    const hint: PendingWorktreeHint = { ...created, createdAt: Date.now() };
    setPendingHints((current) => {
      const entry = current[hostId];
      const existing = entry?.connectionKey === connectionKey ? entry.hints : [];
      const nextHints = [...existing.filter((item) => item.path !== hint.path), hint];
      return { ...current, [hostId]: { connectionKey, hints: nextHints } };
    });
  }, []);
  const forgetWorktree = useCallback((hostId: string, path: string): void => {
    const normalized = normalizeDirectory(path);
    if (!normalized) return;
    setAnswers((current) => {
      const answer = current[hostId];
      if (!answer) return current;
      const { overview } = answer;
      let changed = false;
      const repos = overview.repos.map((repo) => {
        const remaining = repo.worktrees.filter((entry) => normalizeDirectory(entry.path) !== normalized);
        if (remaining.length === repo.worktrees.length) return repo;
        changed = true;
        return { ...repo, worktrees: remaining };
      });
      const directories: WorktreeOverview["directories"] = {};
      for (const [dir, mapping] of Object.entries(overview.directories)) {
        if (normalizeDirectory(dir) === normalized || normalizeDirectory(mapping.worktree) === normalized) {
          changed = true;
          continue;
        }
        directories[dir] = mapping;
      }
      if (!changed) return current;
      return { ...current, [hostId]: { ...answer, overview: { ...overview, directories, repos } } };
    });
    setPendingHints((current) => {
      const entry = current[hostId];
      if (!entry) return current;
      const remaining = entry.hints.filter((hint) => normalizeDirectory(hint.path) !== normalized);
      if (remaining.length === entry.hints.length) return current;
      if (!remaining.length) {
        const { [hostId]: _removed, ...rest } = current;
        return rest;
      }
      return { ...current, [hostId]: { ...entry, hints: remaining } };
    });
  }, []);
  return { overviews, refresh, registerWorktree, forgetWorktree, receive, ...(forced ? { forced } : {}) };
}

interface HostPoll {
  signature: string;
  refresh(): void;
  stop(): void;
}

type PollCallbacks = { invoke?: WorktreeInvoke; receive: WorktreeOverviews["receive"] };

function startHostPoll(input: WorktreeOverviewInput, connectionKey: string, signature: string, callbacks: { readonly current: PollCallbacks }): HostPoll {
  let stopped = false;
  let busy = false;
  let version = 0;
  async function load(force = false): Promise<void> {
    const { invoke } = callbacks.current;
    if (!invoke || (busy && !force)) return;
    busy = true;
    const request = ++version;
    try {
      const overview = await invoke<WorktreeOverview>(worktreeChannels.overview, force ? { ...input, force: true } : input);
      if (!stopped && request === version && overview?.hostId === input.hostId && Array.isArray(overview.repos)) callbacks.current.receive(connectionKey, overview);
    } catch {
      // Keep the previous overview while this host is unreachable.
    } finally {
      if (request === version) busy = false;
    }
  }
  const first = window.setTimeout(() => { void load(); }, SETTLE_MS);
  const timer = window.setInterval(() => { void load(); }, WORKTREE_REFRESH_MS);
  return {
    signature,
    refresh: () => { window.clearTimeout(first); void load(true); },
    stop: () => { stopped = true; window.clearTimeout(first); window.clearInterval(timer); },
  };
}

/**
 * Asks for each open, reachable machine's worktrees once a minute, and again when the directories
 * its sessions are in change. The main process caches and bounds the reads, so a re-render never
 * runs git. Nothing is asked for without `invoke`.
 */
export function useWorktreeOverviewPolling(state: WorktreeOverviews, options: {
  invoke?: WorktreeInvoke;
  folders: readonly SidebarFolderView[];
  /** Machine folders whose host is reachable and that are open. */
  liveHostIds: readonly string[];
  where: SessionWhereabouts;
  projects: Partial<Pick<SidebarProjectsState, "shownWorktrees">>;
}): void {
  const { invoke, folders, liveHostIds, where, projects: { shownWorktrees } } = options;
  const canPoll = Boolean(invoke);
  const questions = useMemo(() => {
    const inputs = new Map<string, { input: WorktreeOverviewInput; connectionKey: string }>();
    if (!canPoll || !liveHostIds.length) return inputs;
    const live = new Set(liveHostIds);
    for (const folder of folders) {
      if (!folder.host || !live.has(folder.id)) continue;
      const directories = overviewDirectories(folder, where);
      if (directories.length) inputs.set(folder.id, {
        input: { hostId: folder.id, directories, shown: [...shownOn({ shownWorktrees }, folder.id)].sort() },
        connectionKey: hostConnectionKey(folder.host.host),
      });
    }
    return inputs;
  }, [canPoll, folders, liveHostIds, where, shownWorktrees]);
  const polls = useRef(new Map<string, HostPoll>());
  const lastForced = useRef<WorktreeOverviews["forced"]>(undefined);
  const { receive, forced } = state;
  const callbacks = useRef<PollCallbacks>({ invoke, receive });
  callbacks.current = { invoke, receive };

  useEffect(() => {
    for (const [hostId, poll] of polls.current) {
      if (questions.has(hostId)) continue;
      poll.stop();
      polls.current.delete(hostId);
    }
    for (const [hostId, question] of questions) {
      const current = polls.current.get(hostId);
      const signature = JSON.stringify(question);
      if (current?.signature === signature) continue;
      current?.stop();
      polls.current.set(hostId, startHostPoll(question.input, question.connectionKey, signature, callbacks));
    }
    if (forced && forced !== lastForced.current && Date.now() - forced.at < FORCE_WINDOW_MS) {
      const poll = polls.current.get(forced.hostId);
      if (poll) {
        lastForced.current = forced;
        poll.refresh();
      }
    }
  }, [questions, forced]);

  useEffect(() => () => {
    for (const poll of polls.current.values()) poll.stop();
    polls.current.clear();
    lastForced.current = undefined;
  }, []);
}
