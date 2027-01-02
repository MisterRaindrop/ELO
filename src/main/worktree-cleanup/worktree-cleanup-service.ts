/*
 * The scan and removal flow follow Orca's workspace cleanup (https://github.com/stablyai/orca):
 * src/main/ipc/workspace-cleanup/workspace-cleanup-candidate.ts (blockers from the evidence),
 * src/renderer/src/store/slices/workspace-cleanup/workspace-cleanup-removal-targets.ts and
 * workspace-cleanup-preflight-failures.ts (a fresh scan right before each removal, refused when the
 * risk grew since the user confirmed, or an agent started), and
 * removal/agent-consent (sessions working in a worktree are ended only with the user's consent).
 *
 * MIT License
 *
 * Copyright (c) 2026 Lovecast Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { posix } from "node:path";
import { sessionCapabilities } from "../../shared/cloud-sessions";
import type { AppSnapshot, HostRecord, HostSnapshot, SessionDirectories, SessionRecord, SidebarProjectDirectory } from "../../shared/contracts";
import { hostConnectionKey } from "../../shared/session-keeper";
import type { StructuredChatSummary } from "../../shared/structured-chat";
import {
  hasWorktreeCleanupLock,
  needsWorktreeCleanupForce,
  needsWorktreeCleanupReview,
  worktreeCleanupFingerprint,
  WORKTREE_CLEANUP_LOCKS,
  type WorktreeCleanupCandidate,
  type WorktreeCleanupFlag,
  type WorktreeCleanupHost,
  type WorktreeCleanupHostScan,
  type WorktreeCleanupIgnoreEntry,
  type WorktreeCleanupRemoveResult,
  type WorktreeCleanupSession,
} from "../../shared/worktree-cleanup";
import { MOSHI_WORKTREE_ROOT } from "../../shared/worktrees";
import { WorktreeTimer, type WorktreeTiming } from "../health/worktree-timing";
import type { RemoteCommandRunner } from "../remote";
import { parseRemoveAnswer, parseScanAnswer, parseSettleAnswer, parseSizesAnswer, REMOVE_REFUSALS, type ScriptScan, type ScriptSettle, type ScriptWorktree, type WorktreeRecord } from "./worktree-cleanup-protocol";
import { worktreeCleanupScript } from "./worktree-cleanup-script";
import type { WorktreeCleanupStore } from "./worktree-cleanup-store";
import type { WorktreeTrash, WorktreeTrashPlace } from "./worktree-trash";

/** Where the new-session page puts its worktrees on every host (session-worktree.ts). */
const DEFAULT_SEED_ROOTS = [MOSHI_WORKTREE_ROOT];
const SCAN_SECONDS = 90;
const REMOVE_SECONDS = 300;
/** On top of the script's own budget: ssh connection setup and the answer's way back. */
const GRACE_MS = 20_000;
/** A removal started on a host is over after this long, also when the connection to it was lost. */
export const REMOVE_ENDS_WITHIN_MS = REMOVE_SECONDS * 1000 + GRACE_MS;
const MAX_DIRECTORIES = 500;

export interface WorktreeCleanupServiceOptions {
  store: WorktreeCleanupStore;
  /** This Mac directly, other hosts over ssh (as structured chats reach them). */
  runner: RemoteCommandRunner;
  host: (hostId: string) => Promise<HostRecord | undefined>;
  snapshot: () => AppSnapshot;
  /** The sidebar's added directories. */
  sidebarDirectories?: () => Promise<readonly SidebarProjectDirectory[]>;
  /** Where tmux and the daemon last found each session (session:directories). */
  sessionDirectories?: (hostId: string, sessions: readonly SessionRecord[]) => SessionDirectories;
  chats?: () => Promise<readonly StructuredChatSummary[]>;
  /**
   * This Mac's Bot worktree root, and the directories under it no Bot conversation refers to: the
   * others belong to a live conversation and are not deleted from here.
   */
  botWorktrees?: {
    root: string;
    unreferenced: () => Promise<readonly string[]>;
    /** Local paths (worktrees and project workspaces) referenced by any live Bot conversation, even outside `root`. */
    referenced?: () => Promise<readonly string[]>;
  };
  isLocal: (host: HostRecord) => boolean;
  /** Lets a worktree on this Mac be gone before its files are deleted. */
  trash?: Pick<WorktreeTrash, "place" | "add">;
  seedRoots?: readonly string[];
  scanSeconds?: number;
  now?: () => number;
}

/** What only the IPC layer can do: end a session the way 关闭并结束会话 does, close or forget a chat. */
export interface WorktreeCleanupActions {
  endSession(sessionId: string): Promise<void>;
  closeChat(chatId: string): Promise<void>;
  /** Permanently removes a chat record from ELO once its worktree has been deleted. */
  forgetChat?(chatId: string): Promise<void>;
}

/** What a removal needs to be told apart from another and followed up on: kept across a restart. */
export interface WorktreeRemovalTarget {
  hostId: string;
  /** The machine the host record reached when the user confirmed. */
  machine: string;
  common: string;
  path: string;
  head?: string;
  branch?: string;
  /** Told apart by this from one that was moved: absent when git's record of it could not be found. */
  record?: WorktreeRecord;
  deleteBranch: boolean;
  /** Where it goes before its files are deleted, when the host script finds that possible. */
  trash?: WorktreeTrashPlace;
}

/** Told before each step, so that what it was up to is known if it never gets to answer. */
export type WorktreeRemovalProgress = (step: { state: "checking" } | { state: "removing"; forget: readonly string[] }) => void;

/** `unknown`: the host went away while it may have been removing. */
export type WorktreeRemovalOutcome = WorktreeCleanupRemoveResult & { unknown?: true };

/** A removal the user's request allows. Nothing has run yet; the worktree counts as being deleted until `run` ends or `release`. */
export interface WorktreeRemovalAdmission {
  candidate: WorktreeCleanupCandidate;
  target: WorktreeRemovalTarget;
  run(actions: WorktreeCleanupActions, progress?: WorktreeRemovalProgress): Promise<WorktreeRemovalOutcome>;
  release(): void;
}

/** A deletion asked for by a caller that shows no evidence and confirms nothing. */
export interface WorktreeDiscardRequest {
  hostId: string;
  /** A directory of its repository. */
  repo: string;
  path: string;
  /** Gives up its uncommitted files. */
  force?: boolean;
}

interface RemovalInput {
  sessionCwds: Record<string, string>;
  deleteBranch: boolean;
  /** Nobody confirmed what goes along: its chats stay, and no commit of a submodule may be lost. */
  unconfirmed?: true;
  /** Nobody asked for --force either, so git is not given it, whatever the worktree holds. */
  unforced?: true;
  trash?: WorktreeTrashPlace;
}

interface StoredCandidate {
  candidate: WorktreeCleanupCandidate;
  common: string;
  record?: WorktreeRecord;
  statusDigest?: string;
  ignoredDigest?: string;
  machine: string;
  /** Every worktree on the host (real paths), for the removal's check that none lies inside. */
  others: string[];
  /** The tmux panes in it the user is shown ("session\tpane"); the removal accepts these and no other. */
  panes: string[];
  submoduleCommits?: number | null;
  /** Stopped structured chats whose directory lies inside this worktree, forgotten once removed. */
  stoppedChatIds: string[];
  /** Nested repository or mount point found during a targeted preflight before ending sessions. */
  nestedBlocker?: { code: "nested" | "mount" | "undeletable" | "nested-unknown"; path?: string };
}

interface HostScanInput {
  directories: readonly string[];
  sessionCwds: Record<string, string>;
  /** Only this worktree, by any name of its directory. */
  only?: string;
  checkNested?: boolean;
  submoduleCommits?: boolean;
}

interface HostState {
  result: WorktreeCleanupHostScan;
  stored: Map<string, StoredCandidate>;
  machine: string;
}

interface Probe {
  key: string;
  path: string;
}

interface BotWorktreeGuard {
  root: string;
  realRoot: string;
  unreferenced: readonly string[];
  failed: boolean;
  referenced: readonly string[];
  referencedProvided: boolean;
  referencedFailed: boolean;
}

function isLockedByBot(bot: BotWorktreeGuard | undefined, worktreePath: string, worktreeReal: string): boolean {
  if (!bot) return false;
  const inBotRoot = Boolean(bot.root && (
    inside(worktreePath, bot.root) || inside(worktreeReal, bot.root)
    || inside(worktreePath, bot.realRoot) || inside(worktreeReal, bot.realRoot)
  ));
  if (inBotRoot && (bot.failed || !bot.unreferenced.some((path) => path === worktreePath || path === worktreeReal))) return true;
  if (bot.referencedProvided && (bot.referencedFailed || bot.referenced.some((path) => inside(path, worktreePath) || inside(path, worktreeReal)))) return true;
  return false;
}

/** A session or chat that may be working in some worktree, with every directory it could be in. */
interface RunningItem {
  session: WorktreeCleanupSession;
  /** Moshi ends it; false for sessions that are not Moshi's to end (ccmux). */
  endable: boolean;
  tmuxName?: string;
  probes: Probe[];
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function requireId(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 500 || /[\0\r\n]/u.test(value)) throw new Error(`Invalid ${label}`);
  return value;
}

function cleanDirectory(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text || text.length > 4_096 || /[\0\r\n]/u.test(text)) return undefined;
  if (!(text.startsWith("/") || text === "~" || text.startsWith("~/"))) return undefined;
  return text.length > 1 ? text.replace(/\/+$/u, "") || "/" : text;
}

/** A path as git lists it, for naming a worktree to delete: a name that ends in a space is another one. */
function exactPath(value: unknown): string | undefined {
  return typeof value === "string" && value.startsWith("/") && value.length <= 4_096 && !/[\0\r\n]/u.test(value)
    ? value.replace(/(?!^)\/+$/u, "") : undefined;
}

function cleanCwds(value: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (!isRecord(value)) return result;
  for (const [key, path] of Object.entries(value).slice(0, 2_000)) {
    const directory = cleanDirectory(path);
    if (directory && key.length <= 200) result[key] = directory;
  }
  return result;
}

function inside(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`);
}

function localRealPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

function machineKey(host: HostRecord): string {
  return [host.id, host.username, host.address.toLowerCase(), host.sshPort].join("\u0000");
}

function connected(entry: HostSnapshot | undefined): boolean {
  return Boolean(entry) && entry!.runtimeState !== "offline" && entry!.runtimeState !== "disconnected";
}

function candidateId(hostId: string, path: string): string {
  return createHash("sha256").update(`${hostId}\u0000${path}`).digest("hex").slice(0, 32);
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");
}

/** A runner failure as the user should read it. */
function hostFailure(error: unknown): string {
  const message = errorText(error);
  const exitCode = (error as { exitCode?: unknown })?.exitCode;
  if (exitCode === 127 || /python3: (?:command )?not found|No such file or directory.*python3/iu.test(message)) return "主机上没有 python3，无法检查 worktree";
  if (/timed out|timeout/iu.test(message)) return "主机响应超时，请稍后再试";
  return `无法在主机上检查 worktree：${message.slice(0, 300)}`;
}

function sessionName(session: SessionRecord): string {
  return session.displayName?.trim() || session.remoteSessionId;
}

function hookState(session: SessionRecord): WorktreeCleanupSession["state"] {
  const state = session.hookState?.state;
  return state === "working" ? "working" : state === "waiting_permission" ? "waiting" : state === "idle" ? "idle" : undefined;
}

function chatState(chat: StructuredChatSummary): WorktreeCleanupSession["state"] {
  return chat.status === "working" || chat.status === "starting" ? "working" : chat.status === "waiting" ? "waiting" : "idle";
}

const runningChat = (chat: StructuredChatSummary): boolean =>
  chat.status === "starting" || chat.status === "idle" || chat.status === "working" || chat.status === "waiting";

const requiresSessionReview = (candidate: WorktreeCleanupCandidate): boolean =>
  candidate.running.sessions.some((session) => !sessionCapabilities(session).canQuickDeleteWorktree);

export class WorktreeCleanupService {
  private readonly hostsState = new Map<string, HostState>();
  /** Monotonic per-host scan generation so an older abandoned scan never overwrites a newer one's tokens. */
  private readonly scanGen = new Map<string, number>();
  /** Rows the sidebar looked at one by one (inspect), deletable like a scan's without replacing it. */
  private readonly inspected = new Map<string, StoredCandidate>();
  /** Looks under way, by host and path: a second request at the same time gets the same look. */
  private readonly inspecting = new Map<string, Promise<WorktreeCleanupCandidate>>();
  private readonly removing = new Set<string>();

  constructor(private readonly options: WorktreeCleanupServiceOptions) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  hosts(): WorktreeCleanupHost[] {
    return this.options.snapshot().hosts.map((entry) => ({ hostId: entry.host.id, name: entry.host.displayName, connected: connected(entry) }));
  }

  /** One host: its repositories' linked worktrees with their evidence. Replaces that host's last scan unless a fresh cached scan satisfies `maxAgeMs`. */
  async scan(value: unknown): Promise<WorktreeCleanupHostScan> {
    const input = isRecord(value) ? value : {};
    const hostId = requireId(input.hostId, "host");
    const sessionCwds = cleanCwds(input.sessionCwds);
    const directories = Array.isArray(input.directories) ? input.directories.flatMap((entry) => cleanDirectory(entry) ?? []).slice(0, MAX_DIRECTORIES) : [];
    const maxAgeMs = typeof input.maxAgeMs === "number" && Number.isFinite(input.maxAgeMs) && input.maxAgeMs > 0 ? input.maxAgeMs : 0;
    if (maxAgeMs > 0) {
      const host = await this.options.host(hostId);
      const entry = this.options.snapshot().hosts.find((item) => item.host.id === hostId);
      if (!entry || !host) throw new Error("这台主机已从 Moshi 中删除");
      const cached = this.hostsState.get(hostId);
      if (cached && cached.machine === machineKey(host) && this.now() - cached.result.scannedAt < maxAgeMs) {
        const online = connected(entry);
        if (online && cached.result.state === "ok" && (cached.stored.size > 0 || cached.result.candidates.length === 0)) {
          return cached.result;
        }
        if (!online && cached.result.state === "offline") {
          return cached.result;
        }
      }
    }
    // A new scan retires the last one's rows at once: only its own answer can be deleted from.
    const gen = (this.scanGen.get(hostId) ?? 0) + 1;
    this.scanGen.set(hostId, gen);
    const retired = this.hostsState.get(hostId);
    if (retired) this.hostsState.set(hostId, { result: retired.result, stored: new Map(), machine: retired.machine });
    const entry = this.options.snapshot().hosts.find((item) => item.host.id === hostId);
    const host = await this.options.host(hostId);
    if (!entry || !host) throw new Error("这台主机已从 Moshi 中删除");
    const machine = machineKey(host);
    const scannedAt = this.now();
    if (!connected(entry)) {
      // A host Moshi cannot reach is not tried; what an earlier scan found stays visible, locked, and
      // no longer deletable: only the latest scan's rows are.
      const previous = this.hostsState.get(hostId)?.machine === machine ? this.hostsState.get(hostId)?.result : undefined;
      const result: WorktreeCleanupHostScan = {
        hostId, hostName: host.displayName, scannedAt, state: "offline", error: "主机未连接，没有检查它的 worktree", repoErrors: [],
        candidates: (previous?.candidates ?? []).map((candidate) => ({
          ...candidate,
          flags: candidate.flags.includes("host-offline") ? candidate.flags : [...candidate.flags, "host-offline"],
        })),
      };
      if (this.scanGen.get(hostId) === gen) this.hostsState.set(hostId, { result: previous ?? result, stored: new Map(), machine });
      return result;
    }
    try {
      const { result, stored } = await this.scanHost(host, entry, { directories, sessionCwds });
      if (this.scanGen.get(hostId) === gen) this.hostsState.set(hostId, { result, stored, machine });
      return result;
    } catch (error) {
      const result: WorktreeCleanupHostScan = { hostId, hostName: host.displayName, scannedAt, state: "error", error: hostFailure(error), repoErrors: [], candidates: [] };
      if (this.scanGen.get(hostId) === gen) this.hostsState.set(hostId, { result, stored: new Map(), machine });
      return result;
    }
  }

  /**
   * One linked worktree, looked at fresh for the sidebar's 删除 worktree: the same evidence a scan
   * gathers, and a row 删除 can name. The host's last scan stays as it was. A repository's main
   * checkout is never a row, so it is never found here.
   */
  async inspect(value: unknown): Promise<WorktreeCleanupCandidate> {
    const input = isRecord(value) ? value : {};
    const hostId = requireId(input.hostId, "host");
    const repo = cleanDirectory(input.repo);
    const path = exactPath(input.path);
    if (!repo || !path) throw new Error("Invalid worktree path");
    // Two requests at once (React StrictMode mounts the dialog twice) share one look, so a request
    // let go never replaces the row, and its token, that the other one shows.
    const key = `${hostId}\u0000${path}`;
    const running = this.inspecting.get(key);
    if (running) return running;
    const look = this.look(hostId, repo, path, input.sessionCwds);
    this.inspecting.set(key, look);
    const done = (): void => { if (this.inspecting.get(key) === look) this.inspecting.delete(key); };
    look.then(done, done);
    return look;
  }

  private async look(hostId: string, repo: string, path: string, sessionCwds: unknown): Promise<WorktreeCleanupCandidate> {
    const stored = await this.lookAt(hostId, { directories: [repo], sessionCwds: cleanCwds(sessionCwds), only: path });
    if (stored?.candidate.path !== path) throw new Error(path === repo ? "这是仓库的主 checkout，不能删除" : "这个 worktree 已不存在，或不是这个仓库的 worktree");
    for (const [id, record] of this.inspected) if (record.candidate.hostId === hostId && record.candidate.path === path) this.inspected.delete(id);
    this.inspected.set(stored.candidate.id, stored);
    while (this.inspected.size > 50) this.inspected.delete(this.inspected.keys().next().value!);
    // Older sidebars send identical remove requests for quick delete and explicit confirmation.
    // Withhold the positive clean signal they require only in the sidebar's inspection response.
    // Keep the scan and stored Git evidence intact for the dialog's removal preflight.
    if (stored.candidate.git.clean === true && requiresSessionReview(stored.candidate)) {
      return { ...stored.candidate, git: { ...stored.candidate.git, clean: null } };
    }
    return stored.candidate;
  }

  /** One worktree as it is now; `only` is its path, or another name of its directory. */
  private async lookAt(hostId: string, input: HostScanInput & { only: string }): Promise<StoredCandidate | undefined> {
    const entry = this.options.snapshot().hosts.find((item) => item.host.id === hostId);
    const host = await this.options.host(hostId);
    if (!entry || !host) throw new Error("这台主机已从 Moshi 中删除");
    if (!connected(entry) && !(input.submoduleCommits && this.options.isLocal(host))) throw new Error("主机未连接，没法检查这个 worktree");
    try {
      const { stored } = await this.scanHost(host, entry, input);
      return [...stored.values()][0];
    } catch (error) {
      throw new Error(hostFailure(error));
    }
  }

  /** `du` of the given rows, by row id; bytes, or null when it could not be measured. */
  async sizes(value: unknown): Promise<Record<string, number | null>> {
    const ids = isRecord(value) && Array.isArray(value.ids) ? value.ids.filter((id): id is string => typeof id === "string").slice(0, 2_000) : [];
    const byHost = new Map<string, StoredCandidate[]>();
    for (const id of ids) {
      const stored = this.find(id);
      if (!stored || stored.candidate.missing) continue;
      const list = byHost.get(stored.candidate.hostId) ?? [];
      list.push(stored);
      byHost.set(stored.candidate.hostId, list);
    }
    const result: Record<string, number | null> = {};
    await Promise.all([...byHost].map(async ([hostId, list]) => {
      const host = await this.options.host(hostId);
      const entry = this.options.snapshot().hosts.find((item) => item.host.id === hostId);
      if (!host || !connected(entry)) {
        for (const stored of list) result[stored.candidate.id] = null;
        return;
      }
      try {
        const answer = await this.options.runner.run(host, ["python3", "-I", "-B", "-c", worktreeCleanupScript], {
          stdin: JSON.stringify({ v: 1, op: "sizes", seconds: 300, paths: list.map((stored) => stored.candidate.path) }),
          timeoutMs: 300_000 + GRACE_MS,
        });
        const sizes = parseSizesAnswer(answer.stdout);
        for (const stored of list) result[stored.candidate.id] = sizes[stored.candidate.path] ?? null;
      } catch {
        for (const stored of list) result[stored.candidate.id] = null;
      }
    }));
    return result;
  }

  async ignored(): Promise<Array<WorktreeCleanupIgnoreEntry & { hostName: string }>> {
    const names = new Map(this.options.snapshot().hosts.map((entry) => [entry.host.id, entry.host.displayName]));
    return (await this.options.store.list()).map((entry) => ({ ...entry, hostName: names.get(entry.hostId) ?? entry.hostId }));
  }

  /** 忽略: this state of the worktree leaves 全选; the row stays, marked. */
  async ignore(value: unknown): Promise<WorktreeCleanupCandidate> {
    const id = requireId(isRecord(value) ? value.id : undefined, "worktree");
    const stored = this.find(id);
    if (!stored) throw new Error("这个 worktree 的信息已过期，请刷新");
    await this.options.store.ignore({ hostId: stored.candidate.hostId, path: stored.candidate.path, fingerprint: stored.candidate.fingerprint, ignoredAt: this.now() });
    if (!stored.candidate.flags.includes("dismissed")) stored.candidate = { ...stored.candidate, flags: [...stored.candidate.flags, "dismissed"] };
    this.replace(stored);
    return stored.candidate;
  }

  /** 取消忽略, from the dialog (by row) or from 设置 (by host and path). */
  async restore(value: unknown): Promise<Array<WorktreeCleanupIgnoreEntry & { hostName: string }>> {
    const input = isRecord(value) ? value : {};
    let key: { hostId: string; path: string };
    if (typeof input.id === "string") {
      const stored = this.find(input.id);
      if (!stored) throw new Error("这个 worktree 的信息已过期，请刷新");
      key = { hostId: stored.candidate.hostId, path: stored.candidate.path };
    } else {
      const path = cleanDirectory(input.path);
      if (!path) throw new Error("Invalid worktree path");
      key = { hostId: requireId(input.hostId, "host"), path };
    }
    await this.options.store.forget([key]);
    for (const state of this.hostsState.values()) {
      for (const stored of state.stored.values()) {
        if (stored.candidate.hostId === key.hostId && stored.candidate.path === key.path && stored.candidate.flags.includes("dismissed")) {
          stored.candidate = { ...stored.candidate, flags: stored.candidate.flags.filter((flag) => flag !== "dismissed") };
          this.replace(stored);
        }
      }
    }
    return this.ignored();
  }

  /** Deletes one row the user confirmed: `admit` and, when it is allowed, the removal itself. */
  async remove(value: unknown, actions: WorktreeCleanupActions): Promise<WorktreeCleanupRemoveResult> {
    const admission = this.admit(value);
    return "run" in admission ? admission.run(actions) : admission;
  }

  /**
   * Whether the request names a row as the user saw it and confirms all it has to. The row is kept
   * with the admission: a scan that retires its token meanwhile does not take the consent back, as
   * the removal looks at the worktree again anyway.
   */
  admit(value: unknown): WorktreeCleanupRemoveResult | WorktreeRemovalAdmission {
    const input = isRecord(value) ? value : {};
    const id = requireId(input.id, "worktree");
    const fail = (error: string, stale = false): WorktreeCleanupRemoveResult => ({ id, ok: false, error, endedSessions: [], ...(stale ? { stale: true } : {}) });
    const stored = typeof input.token === "string" ? this.find(id, input.token) : undefined;
    if (!stored) return fail("这个 worktree 的信息已过期，请刷新后再删除", true);
    if (this.removing.has(id)) return fail("这个 worktree 正在删除");
    const confirmed = stored.candidate;
    if (hasWorktreeCleanupLock(confirmed)) return fail("这个 worktree 不能从这里删除");
    if (needsWorktreeCleanupReview(confirmed) && input.acknowledged !== true) return fail("请先确认这个 worktree 会丢失的内容，再删除");
    // The sidebar acknowledges the whole row. Bulk cleanup confirms running sessions separately.
    if (this.inspected.get(id) === stored && input.acknowledged !== true && requiresSessionReview(confirmed)) {
      return fail("请先确认关闭云端会话的本机终端。关闭终端不会停止云端任务。");
    }
    if (confirmed.running.sessions.length > 0 && input.endSessions !== true) return fail("需要先同意结束在这个 worktree 里的会话");
    return this.admission(stored, { sessionCwds: cleanCwds(input.sessionCwds), deleteBranch: input.deleteBranch === true });
  }

  /**
   * For the phone, the CLI, Bots and Autopilot, which cannot show the user what goes along: the worktree
   * is looked at now and has to be free of everything that would be lost or interrupted with it. `force`
   * gives up its uncommitted files, as with git, and nothing else. Its branch and its chats stay.
   */
  async admitDiscard(request: WorktreeDiscardRequest): Promise<WorktreeCleanupRemoveResult | WorktreeRemovalAdmission> {
    const repo = exactPath(request.repo);
    const path = exactPath(request.path);
    if (!repo || !path) throw new Error("Invalid worktree path");
    const stored = await this.lookAt(requireId(request.hostId, "host"), { directories: [repo], sessionCwds: {}, only: path, submoduleCommits: true });
    const refusal = !stored ? "这个 worktree 已不存在，或不是这个仓库的 worktree"
      : this.removing.has(stored.candidate.id) ? "这个 worktree 正在删除"
        : discardRefusal(stored, request.force === true);
    if (refusal !== undefined || !stored) return { id: stored?.candidate.id ?? candidateId(request.hostId, path), ok: false, error: refusal, endedSessions: [] };
    return this.admission(stored, { sessionCwds: {}, deleteBranch: false, unconfirmed: true, ...(request.force === true ? {} : { unforced: true }) });
  }

  private admission(stored: StoredCandidate, input: RemovalInput): WorktreeRemovalAdmission {
    const { candidate } = stored;
    const host = this.options.snapshot().hosts.find((item) => item.host.id === candidate.hostId)?.host;
    const trash = host && this.options.isLocal(host) && !candidate.missing ? this.options.trash?.place(candidate.realPath, randomUUID()) : undefined;
    this.removing.add(candidate.id);
    return {
      candidate,
      target: {
        hostId: candidate.hostId, machine: stored.machine, common: stored.common, path: candidate.path,
        ...(candidate.head ? { head: candidate.head } : {}), ...(candidate.branch ? { branch: candidate.branch } : {}),
        ...(stored.record ? { record: stored.record } : {}), deleteBranch: input.deleteBranch, ...(trash ? { trash } : {}),
      },
      run: (actions, progress) => this.removeAdmitted(stored, { ...input, ...(trash ? { trash } : {}) }, actions, progress),
      release: () => { this.removing.delete(candidate.id); },
    };
  }

  /**
   * The host is looked at again first: the row must be the one the user saw (same scan, same host,
   * same HEAD, branch, status and at-risk files) with no new session or tmux pane in it. Then the
   * Moshi sessions in it are ended, and the host script verifies once more and removes it.
   */
  private async removeAdmitted(
    stored: StoredCandidate,
    input: RemovalInput,
    actions: WorktreeCleanupActions,
    progress?: WorktreeRemovalProgress,
  ): Promise<WorktreeRemovalOutcome> {
    const confirmed = stored.candidate;
    const { id } = confirmed;
    const fail = (error: string, stale = false, endedSessions: string[] = []): WorktreeCleanupRemoveResult => ({ id, ok: false, error, endedSessions, ...(stale ? { stale: true } : {}) });
    let timer: WorktreeTimer | undefined;
    let removed = false;
    const detail: NonNullable<WorktreeTiming["detail"]> = {
      missing: confirmed.missing, force: needsWorktreeCleanupForce(confirmed), ...(input.unconfirmed ? { unconfirmed: true } : {}),
    };
    try {
      progress?.({ state: "checking" });
      const host = await this.options.host(confirmed.hostId);
      if (!host) return fail("这台主机已从 Moshi 中删除", true);
      timer = new WorktreeTimer({ operation: "remove", source: "cleanup" }, host);
      if (machineKey(host) !== stored.machine) return fail("主机设置已改动，请重新扫描", true);
      const entry = this.options.snapshot().hosts.find((item) => item.host.id === confirmed.hostId);
      if (!entry || !(connected(entry) || (input.unconfirmed && this.options.isLocal(host)))) return fail("主机未连接，没有删除");

      // Orca's preflight: the newest look at the row decides, never the scan the user started from.
      let look: StoredCandidate | undefined;
      try {
        const scanned = await this.scanHost(host, entry, { directories: [confirmed.repo], sessionCwds: input.sessionCwds, only: confirmed.path, checkNested: true });
        look = [...scanned.stored.values()].find((record) => record.candidate.path === confirmed.path);
      } catch (error) {
        return fail(hostFailure(error));
      } finally {
        timer.mark("preflight");
      }
      const changed = "确认之后这个 worktree 有了变化，请刷新后再看";
      if (!look && !confirmed.missing) return fail("这个 worktree 已不存在", true);
      const fresh = look?.candidate;
      if (look && fresh) {
        if (fresh.head !== confirmed.head || fresh.branch !== confirmed.branch || fresh.missing !== confirmed.missing) return fail(changed, true);
        if (look.statusDigest !== stored.statusDigest || look.ignoredDigest !== stored.ignoredDigest) return fail(changed, true);
        const ignore = new Set<WorktreeCleanupFlag>(["dismissed"]);
        if (fresh.flags.some((flag) => !ignore.has(flag) && !confirmed.flags.includes(flag))) return fail(changed, true);
        if (fresh.flags.some((flag) => WORKTREE_CLEANUP_LOCKS.has(flag))) return fail("这个 worktree 不能从这里删除");
        if (look.nestedBlocker) return fail(removeRefusal(look.nestedBlocker.code, look.nestedBlocker.path));
        const known = new Map(confirmed.running.sessions.map((session) => [session.id, session]));
        if (fresh.running.sessions.some((session) => !known.has(session.id))) return fail("确认之后有新的会话在这个 worktree 里，请刷新后重新确认", true);
        // A restored session can acquire cloud metadata without changing its local ID.
        if (fresh.running.sessions.some((session) =>
          !sessionCapabilities(session).canQuickDeleteWorktree && sessionCapabilities(known.get(session.id)).canQuickDeleteWorktree
        )) return fail(changed, true);
        if (fresh.running.tmux.some((name) => !confirmed.running.tmux.includes(name)) || look.panes.some((pane) => !stored.panes.includes(pane))) {
          return fail("确认之后有新的 tmux 会话在这个 worktree 里，请刷新后重新确认", true);
        }
      }

      const ended: string[] = [];
      const closedChatIds: string[] = [];
      for (const session of fresh?.running.sessions ?? []) {
        try {
          if (session.kind === "chat") {
            await actions.closeChat(session.id);
            closedChatIds.push(session.id);
          } else {
            await actions.endSession(session.id);
          }
          ended.push(session.id);
        } catch (error) {
          return fail(`没能结束会话「${session.name}」：${errorText(error)}`, false, ended);
        }
      }

      timer.mark("endSessions");

      // Re-check Bot references after ending sessions so a conversation that bound this worktree meanwhile cannot lose it.
      const postEndBot = await this.resolveBotWorktreeGuard(host);
      if (isLockedByBot(postEndBot, confirmed.path, confirmed.realPath)) {
        return fail(changed, true, ended);
      }

      const removePayload = JSON.stringify({
        v: 1,
        op: "remove",
        seconds: REMOVE_SECONDS,
        tmux: true,
        common: stored.common,
        path: confirmed.path,
        expect: {
          head: confirmed.head ?? null, branch: confirmed.branch ?? null,
          status: stored.statusDigest ?? null, ignored: stored.ignoredDigest ?? null, missing: confirmed.missing,
          unpushed: confirmed.git.unpushed, landed: confirmed.git.landedIn ?? null,
          detachedCommits: confirmed.git.detachedCommits ?? null, submodules: confirmed.git.submodules,
          ...(input.unconfirmed ? { submoduleCommits: 0 } : {}),
        },
        force: !input.unforced && needsWorktreeCleanupForce(confirmed),
        deleteBranch: input.deleteBranch,
        allowPanes: stored.panes,
        others: stored.others,
        ...(input.trash ? { trash: input.trash } : {}),
      });
      const runRemove = async () => {
        const run = await this.options.runner.run(host, ["python3", "-I", "-B", "-c", worktreeCleanupScript], {
          stdin: removePayload,
          timeoutMs: REMOVE_SECONDS * 1000 + GRACE_MS,
        });
        return parseRemoveAnswer(run.stdout);
      };
      const chatsToForget = input.unconfirmed ? [] : [...new Set([...closedChatIds, ...(look?.stoppedChatIds ?? stored.stoppedChatIds)])];
      progress?.({ state: "removing", forget: chatsToForget });
      let answer;
      try {
        answer = await runRemove();
        // A tmux pane we just ended can linger briefly while its server tears down.
        if (!answer.ok && answer.code === "running" && ended.length > 0) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          answer = await runRemove();
        }
      } catch (error) {
        return { ...fail(hostFailure(error), false, ended), unknown: true };
      } finally {
        timer.mark("remove");
      }
      for (const [name, ms] of Object.entries(answer.stages ?? {})) detail[`${name}Ms`] = ms;
      if (!answer.ok) {
        detail.refused = answer.code !== undefined && REMOVE_REFUSALS.has(answer.code) ? answer.code : "unknown";
        const stale = answer.code === "missing" || answer.code === "changed" || answer.code === "running" || answer.code === "left";
        return fail(removeRefusal(answer.code, answer.error), stale, ended);
      }
      removed = true;
      if (input.trash) detail.moved = answer.moved === true;
      try {
        if (answer.moved && input.trash) this.options.trash?.add(input.trash.id);
      } catch (error) {
        // Gone, but nothing would delete its files: found out again by `settle`, until that is written down.
        return { ...fail(`没能记录待清理的文件：${errorText(error)}`, false, ended), unknown: true };
      }
      const removedChats = await this.forgetWorktree(stored.candidate, chatsToForget, actions);
      if (actions.forgetChat) timer.mark("forgetChats");
      return {
        id,
        ok: true,
        endedSessions: ended,
        ...(removedChats.length ? { removedChats } : {}),
        ...(answer.branch ? { branch: answer.branch } : {}),
      };
    } finally {
      this.removing.delete(id);
      timer?.finish(removed, detail);
    }
  }

  /** After a worktree is gone: its chats, which cannot go on without it, its row and its 忽略. Answers the chats forgotten. */
  async forgetWorktree(row: { id: string; hostId: string; path: string }, chats: readonly string[], actions: Pick<WorktreeCleanupActions, "forgetChat">): Promise<string[]> {
    const removedChats: string[] = [];
    for (const chatId of actions.forgetChat ? chats : []) {
      try {
        await actions.forgetChat!(chatId);
        removedChats.push(chatId);
      } catch {
        // The worktree is already deleted; chat removal is best-effort.
      }
    }
    for (const state of this.hostsState.values()) {
      if (state.stored.delete(row.id)) state.result = { ...state.result, candidates: state.result.candidates.filter((candidate) => candidate.id !== row.id) };
    }
    this.inspected.delete(row.id);
    await this.options.store.forget([{ hostId: row.hostId, path: row.path }]).catch(() => undefined);
    return removedChats;
  }

  /**
   * What became of a removal whose answer never came. Undefined while the host cannot be asked or is
   * still at it, `unanswered` when it was asked and the look failed; an error when it never can be, or the
   * removal is over without having removed. It starts no removal, whatever it finds.
   */
  async settle(target: WorktreeRemovalTarget): Promise<Extract<ScriptSettle, { removed: boolean }> | { error: string } | { unanswered: string } | undefined> {
    const host = await this.options.host(target.hostId);
    if (!host) return { error: "这台主机已从 Moshi 中删除，无法确认这个 worktree 是否已删除" };
    if (machineKey(host) !== target.machine) return { error: "主机设置已改动，无法确认这个 worktree 是否已删除" };
    if (!this.options.isLocal(host) && !connected(this.options.snapshot().hosts.find((item) => item.host.id === target.hostId))) return undefined;
    // One left half-way in the trash is looked through once more.
    const seconds = target.trash ? REMOVE_SECONDS : 60;
    let stdout: string;
    try {
      ({ stdout } = await this.options.runner.run(host, ["python3", "-I", "-B", "-c", worktreeCleanupScript], {
        stdin: JSON.stringify({
          v: 1, op: "settle", seconds, common: target.common, path: target.path, record: target.record ?? null, branch: target.branch ?? null, deleteBranch: target.deleteBranch,
          ...(target.trash ? { trash: target.trash } : {}),
        }),
        timeoutMs: seconds * 1000 + GRACE_MS,
      }));
    } catch (error) {
      return { unanswered: hostFailure(error) };
    }
    let found: ScriptSettle;
    try {
      found = parseSettleAnswer(stdout);
      if ("busy" in found) return undefined;
      if (!found.removed && found.restored) return { error: "删除中断了，没有删除：这个 worktree 还在原来的位置，文件都在" };
      if (!found.removed && found.elsewhere) return { error: "删除中断了，没法确认是否已删除：它可能被移到了别的位置。它的聊天记录都保留着" };
    } catch (error) {
      if ((error as { code?: unknown }).code === "quarantined") return { error: removeRefusal("quarantined", errorText(error)) };
      return { error: `无法确认这个 worktree 是否已删除：${errorText(error)}` };
    }
    // Not caught: until that is written down, what became of it is not known.
    if (found.removed && found.moved && target.trash) this.options.trash?.add(target.trash.id);
    return found;
  }

  /** A row by id; with a token, only the look that gave it (a scan's, or the sidebar's inspect). */
  private find(id: string, token?: string): StoredCandidate | undefined {
    for (const stored of [...[...this.hostsState.values()].map((state) => state.stored.get(id)), this.inspected.get(id)]) {
      if (stored && (token === undefined || stored.candidate.token === token)) return stored;
    }
    return undefined;
  }

  private replace(stored: StoredCandidate): void {
    for (const state of this.hostsState.values()) {
      if (state.stored.get(stored.candidate.id) !== stored) continue;
      state.result = { ...state.result, candidates: state.result.candidates.map((candidate) => candidate.id === stored.candidate.id ? stored.candidate : candidate) };
    }
  }

  private async resolveBotWorktreeGuard(host: HostRecord): Promise<BotWorktreeGuard | undefined> {
    const botOption = this.options.isLocal(host) ? this.options.botWorktrees : undefined;
    if (!botOption) return undefined;
    // Run the slower filesystem orphan scan first, then read live Bot references right before returning.
    const unreferencedResult = await botOption.unreferenced().then(
      (paths) => ({ paths, failed: false }),
      () => ({ paths: [] as readonly string[], failed: true }),
    );
    const referencedResult = botOption.referenced
      ? await botOption.referenced().then(
        (paths) => ({ paths, failed: false, provided: true }),
        () => ({ paths: [] as readonly string[], failed: true, provided: true }),
      )
      : { paths: [] as readonly string[], failed: false, provided: false };
    const expand = (paths: readonly string[]): string[] => [...new Set(paths.flatMap((path) => [path, localRealPath(path)]))];
    return {
      root: botOption.root,
      realRoot: localRealPath(botOption.root),
      unreferenced: expand(unreferencedResult.paths),
      failed: unreferencedResult.failed,
      referenced: expand(referencedResult.paths),
      referencedProvided: referencedResult.provided,
      referencedFailed: referencedResult.failed,
    };
  }

  private async scanHost(
    host: HostRecord,
    entry: HostSnapshot,
    input: HostScanInput,
  ): Promise<{ result: WorktreeCleanupHostScan; stored: Map<string, StoredCandidate> }> {
    const scannedAt = this.now();
    const running = await this.runningItems(host, entry, input.sessionCwds, input.only !== undefined);
    const directories = new Set<string>(input.directories);
    if (!input.only) {
      for (const directory of await this.options.sidebarDirectories?.().catch(() => []) ?? []) {
        if (directory.hostId === host.id) {
          const clean = cleanDirectory(directory.path);
          if (clean) directories.add(clean);
        }
      }
      for (const item of running) for (const probe of item.probes) directories.add(probe.path);
    }
    const seconds = this.options.scanSeconds ?? SCAN_SECONDS;
    const answer = await this.options.runner.run(host, ["python3", "-I", "-B", "-c", worktreeCleanupScript], {
      stdin: JSON.stringify({
        v: 1,
        op: "scan",
        seconds,
        tmux: true,
        dirs: [...directories].slice(0, 2_000),
        seedRoots: input.only ? [] : this.options.seedRoots ?? DEFAULT_SEED_ROOTS,
        ...(input.only ? { only: input.only } : {}),
        ...(input.checkNested ? { checkNested: true } : {}),
        ...(input.submoduleCommits ? { submoduleCommits: true } : {}),
        probes: running.flatMap((item) => item.probes.map((probe) => ({ k: probe.key, p: probe.path }))),
      }),
      timeoutMs: seconds * 1000 + GRACE_MS,
    });
    const scan = parseScanAnswer(answer.stdout);
    const bot = await this.resolveBotWorktreeGuard(host);
    const ignored = (await this.options.store.list().catch(() => [])).filter((item) => item.hostId === host.id);
    const mains = new Map(scan.repos.map((repo) => [repo.common, repo.main]));
    const others = scan.worktrees.map((worktree) => worktree.real);
    const stored = new Map<string, StoredCandidate>();
    const candidates: WorktreeCleanupCandidate[] = [];
    for (const worktree of scan.worktrees) {
      const { candidate, stoppedChatIds } = this.candidate(host, worktree, mains.get(worktree.common), scan, running, ignored, bot);
      const record: StoredCandidate = {
        candidate,
        common: worktree.common,
        ...(worktree.record ? { record: worktree.record } : {}),
        ...(worktree.status?.ok ? { statusDigest: worktree.status.digest } : {}),
        ...(worktree.ignored ? { ignoredDigest: worktree.ignored.digest } : {}),
        machine: machineKey(host),
        others: others.filter((path) => path !== worktree.real),
        panes: candidate.running.tmux.length ? (scan.tmux ?? []).filter((pane) => inside(pane.path, worktree.real) && candidate.running.tmux.includes(pane.session)).map((pane) => `${pane.session}\t${pane.pane}`) : [],
        stoppedChatIds,
        ...(worktree.submoduleCommits !== undefined ? { submoduleCommits: worktree.submoduleCommits } : {}),
        ...(worktree.nestedBlocker ? { nestedBlocker: worktree.nestedBlocker } : {}),
      };
      stored.set(candidate.id, record);
      candidates.push(candidate);
    }
    const repoErrors = scan.repos.flatMap((repo) => repo.error ? [{ repo: mains.get(repo.common) ?? posix.dirname(repo.common), message: repo.error }] : []);
    return {
      result: {
        hostId: host.id,
        hostName: host.displayName,
        scannedAt,
        state: "ok",
        ...(scan.truncated ? { error: "扫描超时，有些 worktree 没检查完（标为无法验证）" } : {}),
        repoErrors,
        candidates,
      },
      stored,
    };
  }

  /** Moshi's sessions on the host and its chats there, each with every directory it may be in. */
  private async runningItems(host: HostRecord, entry: HostSnapshot, sessionCwds: Record<string, string>, verifyChats: boolean): Promise<RunningItem[]> {
    const aliases = this.options.snapshot().hosts.filter(({ host: other }) => other.id !== host.id && (
      (this.options.isLocal(other) && this.options.isLocal(host)) ||
      (other.address.toLowerCase() === host.address.toLowerCase() && other.sshPort === host.sshPort && other.username === host.username)
    ));
    const hostIds = new Set([host.id, ...aliases.map(({ host: alias }) => alias.id)]);
    const items: RunningItem[] = [];
    for (const { host: source, sessions } of [entry, ...aliases]) {
      const found = this.options.sessionDirectories?.(source.id, sessions) ?? {};
      const connection = hostConnectionKey(source);
      for (const session of sessions) {
        const origin = session.worktree;
        const originPath = origin && (!origin.connectionKey || origin.connectionKey === connection) ? cleanDirectory(origin.path) : undefined;
        const paths = [...new Set([sessionCwds[session.id], cleanDirectory(session.cwd), cleanDirectory(found[session.id]), originPath]
          .filter((path): path is string => Boolean(path)))];
        if (!paths.length) continue;
        const kind = session.provider === "tmux" ? "tmux" : session.provider === "moshi" ? "daemon" : session.provider === "shell" ? "shell" : undefined;
        const target = session.tmuxPane || session.remoteSessionId;
        items.push({
          session: {
            id: session.id,
            kind: kind ?? "tmux",
            name: kind ? sessionName(session) : `${sessionName(session)} (ccmux)`,
            // The local CLI still occupies this directory while the agent runs remotely.
            ...(session.cloud ? { cloud: session.cloud } : {}),
            ...(session.agentType ? { agent: session.agentType } : {}),
            ...(hookState(session) ? { state: hookState(session) } : {}),
          },
          endable: kind !== undefined,
          ...(session.provider === "tmux" ? { tmuxName: target } : {}),
          probes: paths.map((path, index) => ({ key: `s:${session.id}:${index}`, path })),
        });
      }
    }
    const chats = await this.options.chats?.().catch(() => {
      if (verifyChats) throw new Error("无法确认结构化会话是否仍在使用这个 worktree");
      return [];
    }) ?? [];
    for (const chat of chats) {
      if (!hostIds.has(chat.hostId)) continue;
      const path = cleanDirectory(chat.cwd);
      if (!path) continue;
      items.push({
        session: { id: chat.id, kind: "chat", name: chat.title || chat.id, agent: chat.agent, ...(runningChat(chat) ? { state: chatState(chat) } : {}) },
        endable: runningChat(chat),
        probes: [{ key: `c:${chat.id}`, path }],
      });
    }
    return items;
  }

  private candidate(
    host: HostRecord,
    worktree: ScriptWorktree,
    main: string | undefined,
    scan: ScriptScan,
    running: readonly RunningItem[],
    ignored: readonly WorktreeCleanupIgnoreEntry[],
    bot: BotWorktreeGuard | undefined,
  ): { candidate: WorktreeCleanupCandidate; stoppedChatIds: string[] } {
    const flags: WorktreeCleanupFlag[] = [];
    const status = worktree.status;
    if (!worktree.utf8) flags.push("path-unreadable");
    if (worktree.locked !== undefined) flags.push("locked");
    if (worktree.detached && worktree.detachedCommits !== 0) flags.push("detached-commits");
    // Dropping the record of a missing worktree deletes its git directory, its submodules' repositories with it.
    if (worktree.missing && worktree.submodules) flags.push("submodules");
    if (!worktree.missing) {
      if (!status || !status.ok) flags.push("git-status-error");
      else {
        if (status.changes > 0) flags.push("dirty-files");
        if (!worktree.landed && worktree.unpushed === null) flags.push("unknown-base");
        if (!worktree.landed && (worktree.unpushed ?? 0) > 0) flags.push("unpushed-commits");
        if (!worktree.ignored) flags.push("git-status-error");
        else if (worktree.ignored.count > 0 || !worktree.ignored.complete) flags.push("ignored-files");
        if (worktree.submodules) flags.push("submodules");
        if (!status.covered || (worktree.ignored && !worktree.ignored.covered)) flags.push("too-many-files");
        if (worktree.nested.length > 0) flags.push("contains-worktree");
      }
      if (worktree.protected) flags.push("protected-path");
    }

    // Running work: a session or chat counts when any directory it may be in lies inside the worktree.
    const within = (probe: Probe): boolean => {
      const real = scan.probes[probe.key];
      return (real ? inside(real, worktree.real) : false) || inside(probe.path, worktree.path) || inside(probe.path, worktree.real);
    };
    const sessions: WorktreeCleanupSession[] = [];
    const unmanaged: string[] = [];
    const stoppedChatIds: string[] = [];
    let stoppedChats = 0;
    const tmuxNames = new Set<string>();
    for (const item of running) {
      if (!item.probes.some(within)) continue;
      if (item.session.kind === "chat" && !item.endable) {
        stoppedChats += 1;
        stoppedChatIds.push(item.session.id);
        continue;
      }
      if (!item.endable) {
        unmanaged.push(item.session.name);
        continue;
      }
      sessions.push(item.session);
      if (item.tmuxName) {
        const pane = item.tmuxName.startsWith("%") ? scan.tmux?.find((candidate) => candidate.pane === item.tmuxName) : undefined;
        tmuxNames.add(pane ? pane.session : item.tmuxName.split(":")[0]!);
      }
    }
    // Panes of tmux sessions that are not (or not here) Moshi's: listed, never ended.
    for (const pane of scan.tmux ?? []) {
      if (!inside(pane.path, worktree.real) || tmuxNames.has(pane.session) || unmanaged.includes(pane.session)) continue;
      unmanaged.push(pane.session);
    }
    if (unmanaged.length) flags.push("unmanaged-tmux");
    if (scan.tmux === null && !worktree.missing) flags.push("tmux-unknown");

    // Under the Bot's root, only what no conversation refers to is free; external Bot-referenced worktrees are locked too.
    if (isLockedByBot(bot, worktree.path, worktree.real)) flags.push("bot-in-use");

    const lastActivityAt = worktree.activity;
    const clean = status?.ok ? status.changes === 0 : null;
    const fingerprint = worktreeCleanupFingerprint({ branch: worktree.branch, head: worktree.head, clean, lastActivityAt });
    if (ignored.some((item) => item.path === worktree.path && item.fingerprint === fingerprint)) flags.push("dismissed");
    const repo = main ?? worktree.common;
    const repoName = posix.basename(repo === worktree.common && repo.endsWith("/.git") ? posix.dirname(repo) : repo).replace(/\.git$/u, "") || repo;
    return {
      stoppedChatIds,
      candidate: {
        id: candidateId(host.id, worktree.path),
        token: randomUUID(),
        hostId: host.id,
        hostName: host.displayName,
        repo,
        repoName,
        path: worktree.path,
        realPath: worktree.real,
        name: posix.basename(worktree.path) || worktree.path,
        ...(worktree.branch ? { branch: worktree.branch } : {}),
        ...(worktree.head ? { head: worktree.head } : {}),
        missing: worktree.missing,
        ...(worktree.locked !== undefined ? { lockedReason: worktree.locked } : {}),
        ...(lastActivityAt ? { lastActivityAt } : {}),
        ...(worktree.created ? { createdAt: worktree.created } : {}),
        git: {
          checked: Boolean(status?.ok),
          clean,
          changes: status?.ok ? status.changes : 0,
          changeSamples: status?.ok ? status.samples : [],
          ...(worktree.upstream ? { upstream: worktree.upstream } : {}),
          ahead: worktree.ahead,
          behind: worktree.behind,
          unpushed: worktree.unpushed,
          ...(worktree.landed ? { landedIn: worktree.landed } : {}),
          ...(worktree.detachedCommits !== undefined ? { detachedCommits: worktree.detachedCommits } : {}),
          ignoredFiles: worktree.ignored ? { count: worktree.ignored.count, samples: worktree.ignored.samples, complete: worktree.ignored.complete } : null,
          ...(worktree.ignored?.regenerableCount ? { regenerable: { count: worktree.ignored.regenerableCount, samples: worktree.ignored.regenerable } } : {}),
          submodules: worktree.submodules,
          nested: worktree.nested,
        },
        branchFate: !worktree.branch ? "none" : worktree.branchSafe ? "delete" : "keep",
        running: { sessions, tmux: unmanaged, stoppedChats },
        flags: [...new Set(flags)],
        fingerprint,
      },
    };
  }
}

/** Why a worktree is not deleted for a caller that cannot confirm anything; undefined when nothing stands in the way. */
function discardRefusal({ candidate, submoduleCommits }: StoredCandidate, force: boolean): string | undefined {
  const { flags, git, running } = candidate;
  const has = (flag: WorktreeCleanupFlag): boolean => flags.includes(flag);
  if (has("locked")) return removeRefusal("locked", undefined);
  if (has("protected-path")) return removeRefusal("protected", undefined);
  if (has("contains-worktree")) return removeRefusal("nested", git.nested[0]);
  if (has("bot-in-use")) return "还有 Bot 对话在用这个 worktree，没有删除";
  const working = [...running.sessions.map((session) => session.name), ...running.tmux];
  if (working.length) return `还有会话在这个 worktree 里（${working.slice(0, 3).join("、").slice(0, 200)}），请先结束它再删除`;
  if (has("tmux-unknown")) return removeRefusal("tmux", undefined);
  if (has("detached-commits")) return "里面有不属于任何分支、标签或远端的提交，删除后就找不回来了，没有删除";
  if (git.submodules && submoduleCommits !== 0) return "它的子模块里有（或可能有）没推送的提交，没有删除；请在电脑上的「Worktree 清理」里核对后再删除";
  if (has("too-many-files")) return removeRefusal("too-many", undefined);
  if (hasWorktreeCleanupLock(candidate)) return "没能检查完这个 worktree 的状态，没有删除";
  // As git: their ignored files, and commits only their logs still name, would go along unseen.
  if (git.submodules && !force) return "它带有子模块，没有删除。确定不要子模块里的文件时，请用强制删除（--force）";
  if (has("dirty-files") && !force) return `里面有 ${git.changes} 处未提交的改动，没有删除。确定不要它们时，请用强制删除（--force）`;
  return undefined;
}

function removeRefusal(code: string | undefined, detail: string | undefined): string {
  switch (code) {
    case "missing": return "这个 worktree 已不存在";
    case "main": return "这是仓库的主 checkout，不能删除";
    case "locked": return "这个 worktree 被 git 锁定了（git worktree lock），没有删除";
    case "changed": return "确认之后这个 worktree 有了变化，请刷新后再看";
    case "nested": return detail ? `里面还有别的仓库或 worktree（${detail.slice(0, 300)}），没有删除` : "里面还有别的 worktree，没有删除";
    case "nested-unknown": return "没能检查完里面是否还有别的仓库（文件太多或有读不了的目录），没有删除；请在主机上自己删除它";
    case "mount": return `里面有挂载的目录（${(detail ?? "").slice(0, 300)}），git 会把挂载的内容一起删掉，没有删除`;
    case "undeletable": return `里面有别的用户的文件（${(detail ?? "").slice(0, 300)}），ELO 没有权限删除，所以整个 worktree 都没有删除`;
    case "too-many": return "改动或 Git 忽略的文件太多，无法核对确认之后的变化，没有删除";
    case "running": return "有不在确认列表里的 tmux 会话在这个 worktree 里运行，没有删除";
    case "tmux": return "无法读取主机上的 tmux 会话，没有删除";
    case "protected": return "这个目录是根目录、主目录或其上级，或是一个符号链接，Moshi 不会删除它";
    case "quarantined": return `没有删完，也没法放回原来的位置。文件都还在 ${(detail ?? "").slice(0, 500)}，请自己检查后处理`;
    case "left": return `git 已经去掉它的记录，但有些文件删不掉，还在 ${(detail ?? "").slice(0, 500)}，请自己检查后删除`;
    case "git": return `git 没能删除它：${(detail ?? "").slice(0, 300)}`;
    default: return "删除请求无效";
  }
}
