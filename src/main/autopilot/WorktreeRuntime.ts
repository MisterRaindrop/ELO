import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { lstat, mkdir, symlink } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";

import type {
  AutopilotProject,
  DiffFileSummary,
  RunDiffSnapshot,
  RunWorktreeInfo,
} from "../../shared/autopilot-contracts";
import type { HostRecord } from "../../shared/contracts";
import { WorktreeTimer } from "../health/worktree-timing";
import type { RemoteCommandRunner } from "../remote";
import { worktreeBystanders } from "../worktree-cleanup";
import { copyIgnoredFile } from "../worktrees/cow-copy";
import { discardWorktree } from "../worktrees/worktree-guard";

const INCLUDE_FILE_LIMIT = 2_000;
const DEFAULT_MAX_DIFF_BYTES = 512 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const SETUP_TIMEOUT_MS = 10 * 60_000;
const GIT_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

export interface WorktreeRuntimeOptions {
  /** Local root directory where isolated worktrees are created. */
  worktreeRoot: string;
  /** Host lookup for `{ kind: "ssh"; hostId }` projects. */
  resolveHost?: (hostId: string) => HostRecord | undefined;
  /** SSH command runner for `{ kind: "ssh"; hostId }` projects. */
  ssh?: RemoteCommandRunner;
  /** Optional remote worktree root override (defaults to `$HOME/.moshi/autopilot-worktrees`). */
  remoteWorktreeRoot?: string;
  /** Preserve failed workspaces for debugging. */
  keepWorktreeOnFailure?: boolean;
}

/** These fields are persisted in the existing run worktree JSON. */
export interface ManagedRunWorktree extends RunWorktreeInfo {
  rootPath?: string;
  ownerRef?: string;
  setupPending?: boolean;
  preserveOnFailure?: boolean;
  rollbackAttempted?: boolean;
}

export type WorktreeRollbackResult = { status: "removed" | "absent" | "preserved"; reason?: string };

type WorktreeCheckpoint = (worktree: ManagedRunWorktree) => void;

export class DirectLockBusyError extends Error {
  readonly projectId: string;
  readonly holderRunId: string;

  constructor(projectId: string, holderRunId: string) {
    super(`Project "${projectId}" direct_lock is already held by run "${holderRunId}"`);
    this.name = "DirectLockBusyError";
    this.projectId = projectId;
    this.holderRunId = holderRunId;
  }
}

interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

interface ExecOptions {
  cwd?: string;
  stdin?: string;
  timeoutMs?: number;
  allowExitCodes?: readonly number[];
}

function runLocalProcess(file: string, args: readonly string[], opts: ExecOptions = {}): Promise<ExecResult> {
  const allowed = opts.allowExitCodes ?? [0];
  return new Promise((done, reject) => {
    const child = execFile(
      file,
      [...args],
      {
        cwd: opts.cwd,
        encoding: "utf8",
        timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const exitCode =
          error === null
            ? 0
            : typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number"
              ? ((error as unknown as { code: number }).code)
              : 1;
        if (error && (typeof error.code !== "number" || !allowed.includes(exitCode))) {
          const detail = (stderr || stdout || error.message).trim().slice(0, 800);
          reject(new Error(detail || `${file} exited with code ${exitCode}`));
          return;
        }
        done({ stdout, stderr, exitCode });
      },
    );
    if (opts.stdin !== undefined) {
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(opts.stdin);
    }
  });
}

function realPathOrSelf(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/** Computes a deterministic, collision-resistant, branch-safe 8-hex short ID from a full run ID. */
export function shortRunId(runId: string): string {
  return createHash("sha256").update(runId).digest("hex").slice(0, 8);
}

/** Validates that a configured symlink or copy path is a safe relative path inside a workspace. */
function isSafeRelativePath(relPath: string): boolean {
  const trimmed = relPath.trim();
  if (!trimmed || trimmed.includes("\0")) return false;
  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || isAbsolute(trimmed)) return false;
  const normalized = posix.normalize(trimmed.replaceAll("\\", "/"));
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    return false;
  }
  if (normalized === ".git" || normalized.startsWith(".git/")) return false;
  return true;
}

function safeDirBaseName(repoPath: string): string {
  const base = posix.basename(repoPath.replaceAll("\\", "/")).replace(/[^a-zA-Z0-9._-]/gu, "_");
  return base || "repo";
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  // Back up over UTF-8 continuation bytes so we never split a multi-byte character.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  const sliced = buf.subarray(0, end).toString("utf8");
  const lastNewline = sliced.lastIndexOf("\n");
  return lastNewline > 0 ? sliced.slice(0, lastNewline + 1) : sliced;
}

interface ParsedNameStatusEntry {
  status: DiffFileSummary["status"];
  path: string;
  oldPath?: string;
}

function parseNameStatusZ(raw: string): ParsedNameStatusEntry[] {
  const tokens = raw.split("\0");
  const entries: ParsedNameStatusEntry[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const code = tokens[i];
    if (!code) continue;
    const kind = code[0];
    if (kind === "R" || kind === "C") {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      i += 2;
      if (newPath) {
        entries.push({
          status: kind === "R" ? "renamed" : "added",
          path: newPath,
          ...(kind === "R" && oldPath ? { oldPath } : {}),
        });
      }
    } else {
      const filePath = tokens[i + 1];
      i += 1;
      if (!filePath) continue;
      let status: DiffFileSummary["status"] = "modified";
      if (kind === "A") status = "added";
      else if (kind === "D") status = "deleted";
      entries.push({ status, path: filePath });
    }
  }
  return entries;
}

interface NumstatInfo {
  additions: number;
  deletions: number;
  oldPath?: string;
}

function parseNumstatZ(raw: string): Map<string, NumstatInfo> {
  const tokens = raw.split("\0");
  const map = new Map<string, NumstatInfo>();
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    const firstTab = token.indexOf("\t");
    if (firstTab === -1) continue;
    const secondTab = token.indexOf("\t", firstTab + 1);
    if (secondTab === -1) continue;

    const addStr = token.slice(0, firstTab);
    const delStr = token.slice(firstTab + 1, secondTab);
    const rest = token.slice(secondTab + 1);
    const additions = addStr === "-" ? 0 : Number.parseInt(addStr, 10) || 0;
    const deletions = delStr === "-" ? 0 : Number.parseInt(delStr, 10) || 0;

    if (rest === "") {
      // Rename / copy in `-z` numstat: `<add>\t<del>\t\0<oldPath>\0<newPath>\0`
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      i += 2;
      if (newPath) {
        map.set(newPath, { additions, deletions, ...(oldPath ? { oldPath } : {}) });
      }
    } else {
      map.set(rest, { additions, deletions });
    }
  }
  return map;
}

function parseUntrackedPorcelainZ(raw: string): string[] {
  const tokens = raw.split("\0");
  const untracked: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (xy === "??") {
      untracked.push(filePath);
    } else if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
      // Porcelain v1 `-z` emits a second NUL-terminated original path for renames/copies.
      i += 1;
    }
  }
  return untracked;
}

function countAddedLinesInPatch(patch: string): number {
  let count = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++ ")) {
      count += 1;
    }
  }
  return count;
}

export class WorktreeRuntime {
  private readonly directLocks = new Map<string, string>();

  constructor(private readonly opts: WorktreeRuntimeOptions) {}

  getLockHolder(projectId: string): string | undefined {
    return this.directLocks.get(projectId);
  }

  acquireLock(projectId: string, runId: string): void {
    const holder = this.directLocks.get(projectId);
    if (holder === runId) {
      return;
    }
    if (holder !== undefined) {
      throw new DirectLockBusyError(projectId, holder);
    }
    this.directLocks.set(projectId, runId);
  }

  releaseLock(projectId: string, runId: string): void {
    if (this.directLocks.get(projectId) === runId) {
      this.directLocks.delete(projectId);
    }
  }

  // ---------------------------------------------------------------------------
  // Command execution helpers (unified local + SSH)
  // ---------------------------------------------------------------------------

  private requireSshHost(project: AutopilotProject): { host: HostRecord; ssh: RemoteCommandRunner } {
    if (project.location.kind !== "ssh") {
      throw new Error(`Expected SSH project location for project "${project.id}"`);
    }
    const ssh = this.opts.ssh;
    if (!ssh) {
      throw new Error("SSH command runner is not configured in WorktreeRuntime");
    }
    const host = this.opts.resolveHost?.(project.location.hostId);
    if (!host) {
      throw new Error(`SSH host "${project.location.hostId}" not found`);
    }
    return { host, ssh };
  }

  private async runGit(
    project: AutopilotProject,
    cwd: string,
    args: readonly string[],
    opts: ExecOptions = {},
  ): Promise<ExecResult> {
    if (project.location.kind === "local") {
      return runLocalProcess("git", ["-C", cwd, ...args], opts);
    }
    const { host, ssh } = this.requireSshHost(project);
    const result = await ssh.run(host, ["git", "-C", cwd, ...args], {
      stdin: opts.stdin,
      timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
    const allowed = opts.allowExitCodes ?? [0];
    if (!allowed.includes(result.exitCode)) {
      const detail = (result.stderr || result.stdout).trim().slice(0, 800);
      throw new Error(detail || `Remote git exited with code ${result.exitCode}`);
    }
    return result;
  }

  private async runShellCommand(
    project: AutopilotProject,
    cwd: string,
    command: string,
    timeoutMs = SETUP_TIMEOUT_MS,
  ): Promise<ExecResult> {
    if (project.location.kind === "local") {
      if (process.platform === "win32") {
        return runLocalProcess(process.env.ComSpec || process.env.COMSPEC || "cmd.exe", ["/d", "/s", "/c", command], { cwd, timeoutMs });
      }
      return runLocalProcess("/bin/sh", ["-c", command], { cwd, timeoutMs });
    }
    const { host, ssh } = this.requireSshHost(project);
    const result = await ssh.run(host, ["sh", "-c", 'cd "$1" && sh -c "$2"', "--", cwd, command], {
      timeoutMs,
    });
    if (result.exitCode !== 0) {
      const detail = (result.stderr || result.stdout).trim().slice(0, 800);
      throw new Error(detail || `Remote command exited with code ${result.exitCode}`);
    }
    return result;
  }

  // ---------------------------------------------------------------------------
  // Prepare workspace (read-only / direct_lock / worktree)
  // ---------------------------------------------------------------------------

  async prepare(
    project: AutopilotProject,
    runId: string,
    readOnly: boolean,
    checkpoint?: WorktreeCheckpoint,
  ): Promise<ManagedRunWorktree> {
    if (readOnly) {
      return {
        mode: project.isolation,
        location: project.location,
        repoPath: project.path,
        workPath: project.path,
      };
    }

    if (project.isolation === "direct_lock") {
      this.acquireLock(project.id, runId);

      const [branch, baseCommit] = await Promise.all([
        this.runGit(project, project.path, ["rev-parse", "--abbrev-ref", "HEAD"])
          .then((r) => r.stdout.trim())
          .catch(() => ""),
        this.runGit(project, project.path, ["rev-parse", "HEAD"])
          .then((r) => r.stdout.trim())
          .catch(() => ""),
      ]);

      return {
        mode: "direct_lock",
        location: project.location,
        repoPath: project.path,
        workPath: project.path,
        ...(branch && branch !== "HEAD" ? { branch } : {}),
        ...(baseCommit ? { baseCommit } : {}),
      };
    }

    return project.location.kind === "local"
      ? this.prepareLocalWorktree(project, runId, checkpoint)
      : this.prepareSshWorktree(project, runId, checkpoint);
  }

  private async resolveBaseCommit(project: AutopilotProject, repoTop: string): Promise<string> {
    if (project.baseBranch?.trim()) {
      const verified = await this.runGit(project, repoTop, [
        "rev-parse",
        "--verify",
        `${project.baseBranch.trim()}^{commit}`,
      ])
        .then((r) => r.stdout.trim())
        .catch(() => "");
      if (verified) return verified;
    }
    return (await this.runGit(project, repoTop, ["rev-parse", "HEAD"])).stdout.trim();
  }

  private async collectIgnoredFilesToCopy(
    project: AutopilotProject,
    repoTop: string,
    hasWorktreeInclude: boolean,
  ): Promise<string[]> {
    const patterns = project.copyIgnored
      .map((item) => item.trim())
      .filter((item) => item.length > 0 && !item.includes("\0"));

    const candidates = new Set<string>();

    if (hasWorktreeInclude) {
      const listed = (
        await this.runGit(project, repoTop, [
          "ls-files",
          "--others",
          "--ignored",
          "--exclude-from=.worktreeinclude",
          "-z",
        ])
      ).stdout
        .split("\0")
        .filter(Boolean);
      for (const file of listed) candidates.add(file);
    }

    if (patterns.length > 0) {
      const excludeArgs = patterns.map((pattern) => `--exclude=${pattern}`);
      const listed = (
        await this.runGit(project, repoTop, ["ls-files", "--others", "--ignored", ...excludeArgs, "-z"])
      ).stdout
        .split("\0")
        .filter(Boolean);
      for (const file of listed) candidates.add(file);
    }

    if (candidates.size === 0) return [];

    // Filter so only files actually ignored by git are copied (never ordinary untracked source files).
    const stdinPayload = `${Array.from(candidates).join("\0")}\0`;
    const ignoredOutput = await this.runGit(project, repoTop, ["check-ignore", "--stdin", "-z"], {
      stdin: stdinPayload,
      allowExitCodes: [0, 1],
    })
      .then((r) => r.stdout)
      .catch(() => "");

    const ignoredFiles = ignoredOutput
      .split("\0")
      .filter((file) => file.length > 0 && isSafeRelativePath(file));

    if (ignoredFiles.length > INCLUDE_FILE_LIMIT) {
      throw new Error(
        `copyIgnored / .worktreeinclude matched ${ignoredFiles.length} files (limit ${INCLUDE_FILE_LIMIT})`,
      );
    }

    return Array.from(new Set(ignoredFiles));
  }

  private async prepareLocalWorktree(
    project: AutopilotProject,
    runId: string,
    checkpoint?: WorktreeCheckpoint,
  ): Promise<ManagedRunWorktree> {
    let repoTop: string;
    try {
      repoTop = (await this.runGit(project, project.path, ["rev-parse", "--show-toplevel"])).stdout.trim();
    } catch {
      throw new Error(`"${project.path}" is not inside a git repository`);
    }

    const baseCommit = await this.resolveBaseCommit(project, repoTop);
    const shortId = shortRunId(runId);
    await mkdir(this.opts.worktreeRoot, { recursive: true });
    const worktreeDir = join(realPathOrSelf(this.opts.worktreeRoot), `${safeDirBaseName(repoTop)}-${shortId}`);

    const inside = relative(realPathOrSelf(repoTop), realPathOrSelf(project.path));
    const workPath = inside && !inside.startsWith("..") ? join(worktreeDir, inside) : worktreeDir;
    const sourceBase = realPathOrSelf(project.path);

    return this.addWorktree(project, runId, repoTop, worktreeDir, workPath, baseCommit, checkpoint,
      (timer) => this.setupLocalWorktree(project, repoTop, worktreeDir, workPath, sourceBase, timer));
  }

  private async setupLocalWorktree(
    project: AutopilotProject,
    repoTop: string,
    worktreeDir: string,
    workPath: string,
    sourceBase: string,
    timer: WorktreeTimer,
  ): Promise<{ symlinked: string[]; copiedIgnored: number }> {
    // 1. Symlink configured shared directories/files (e.g. node_modules, .venv)
    const symlinked: string[] = [];
    for (const relPath of project.symlinks) {
      if (!isSafeRelativePath(relPath)) continue;
      const src = resolve(sourceBase, relPath);
      const dst = resolve(workPath, relPath);
      if (relative(sourceBase, src).startsWith("..") || relative(workPath, dst).startsWith("..")) {
        continue;
      }
      if (!existsSync(src)) continue;
      const dstExists = await lstat(dst).then(
        () => true,
        () => false,
      );
      if (dstExists) continue;
      await mkdir(dirname(dst), { recursive: true });
      await symlink(src, dst);
      symlinked.push(relPath);
    }

    // 2. Copy git-ignored files matching copyIgnored / .worktreeinclude
    const hasWorktreeInclude = existsSync(join(repoTop, ".worktreeinclude"));
    const ignoredFiles = await this.collectIgnoredFilesToCopy(project, repoTop, hasWorktreeInclude);
    let copiedIgnored = 0;
    for (const file of ignoredFiles) {
      const src = resolve(repoTop, file);
      const dst = resolve(worktreeDir, file);
      if (relative(repoTop, src).startsWith("..") || relative(worktreeDir, dst).startsWith("..")) {
        continue;
      }
      const dstExists = await lstat(dst).then(
        () => true,
        () => false,
      );
      if (dstExists) continue;
      await mkdir(dirname(dst), { recursive: true });
      await copyIgnoredFile(src, dst);
      copiedIgnored += 1;
    }

    timer.mark("copy");

    // 3. Run setup commands sequentially inside workPath
    for (const cmd of project.setupCommands) {
      const trimmed = cmd.trim();
      if (!trimmed) continue;
      try {
        await this.runShellCommand(project, workPath, trimmed);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Setup command failed (${trimmed}): ${message}`);
      } finally {
        timer.mark("setup");
      }
    }

    return { symlinked, copiedIgnored };
  }

  private async prepareSshWorktree(
    project: AutopilotProject,
    runId: string,
    checkpoint?: WorktreeCheckpoint,
  ): Promise<ManagedRunWorktree> {
    const { host, ssh } = this.requireSshHost(project);

    let repoTop: string;
    try {
      repoTop = (await this.runGit(project, project.path, ["rev-parse", "--show-toplevel"])).stdout.trim();
    } catch {
      throw new Error(`Remote path "${project.path}" is not inside a git repository`);
    }

    const baseCommit = await this.resolveBaseCommit(project, repoTop);
    const shortId = shortRunId(runId);

    let remoteRoot = this.opts.remoteWorktreeRoot;
    if (!remoteRoot) {
      const homeResult = await ssh.run(host, ["sh", "-c", 'printf "%s/.moshi/autopilot-worktrees" "$HOME"']);
      remoteRoot = homeResult.stdout.trim();
      if (!remoteRoot || !remoteRoot.startsWith("/")) {
        throw new Error("Could not resolve remote $HOME for autopilot worktrees");
      }
    }

    const worktreeDir = posix.join(remoteRoot, `${safeDirBaseName(repoTop)}-${shortId}`);
    const mkdirResult = await ssh.run(host, ["mkdir", "-p", remoteRoot]);
    if (mkdirResult.exitCode !== 0) throw new Error(mkdirResult.stderr.trim() || "Could not create remote worktree root");
    const normalizedProject = posix.normalize(project.path);
    const normalizedTop = posix.normalize(repoTop);
    const inside = posix.relative(normalizedTop, normalizedProject);
    const workPath = inside && !inside.startsWith("..") ? posix.join(worktreeDir, inside) : worktreeDir;

    return this.addWorktree(project, runId, repoTop, worktreeDir, workPath, baseCommit, checkpoint,
      (timer) => this.setupSshWorktree(project, repoTop, worktreeDir, workPath, normalizedProject, timer));
  }

  private async setupSshWorktree(
    project: AutopilotProject,
    repoTop: string,
    worktreeDir: string,
    workPath: string,
    normalizedProject: string,
    timer: WorktreeTimer,
  ): Promise<{ symlinked: string[]; copiedIgnored: number }> {
    const { host, ssh } = this.requireSshHost(project);
    // 1. Symlink configured paths safely over SSH
    const symlinked: string[] = [];
    for (const relPath of project.symlinks) {
      if (!isSafeRelativePath(relPath)) continue;
      const src = posix.resolve(normalizedProject, relPath);
      const dst = posix.resolve(workPath, relPath);
      if (posix.relative(normalizedProject, src).startsWith("..") || posix.relative(workPath, dst).startsWith("..")) {
        continue;
      }
      const res = await ssh.run(host, [
        "sh",
        "-c",
        'src="$1"; dst="$2"; if [ -e "$src" ] && [ ! -e "$dst" ] && [ ! -L "$dst" ]; then mkdir -p "$(dirname "$dst")" && ln -s "$src" "$dst" && printf "OK"; fi',
        "--",
        src,
        dst,
      ]);
      if (res.exitCode !== 0) throw new Error(res.stderr.trim() || `Remote worktree setup failed for "${relPath}"`);
      if (res.stdout.trim() === "OK") {
        symlinked.push(relPath);
      }
    }

    // 2. Copy git-ignored files matching copyIgnored / .worktreeinclude
    const includeCheck = await ssh
      .run(host, ["sh", "-c", 'if [ -f "$1" ]; then printf "YES"; fi', "--", posix.join(repoTop, ".worktreeinclude")])
      .then((r) => r.stdout.trim() === "YES")
      .catch(() => false);

    const ignoredFiles = await this.collectIgnoredFilesToCopy(project, repoTop, includeCheck);
    let copiedIgnored = 0;
    for (const file of ignoredFiles) {
      const src = posix.resolve(repoTop, file);
      const dst = posix.resolve(worktreeDir, file);
      if (posix.relative(repoTop, src).startsWith("..") || posix.relative(worktreeDir, dst).startsWith("..")) {
        continue;
      }
      const res = await ssh.run(host, [
        "sh",
        "-c",
        'src="$1"; dst="$2"; if [ -e "$src" ] && [ ! -e "$dst" ] && [ ! -L "$dst" ]; then mkdir -p "$(dirname "$dst")" && cp -p "$src" "$dst" && printf "OK"; fi',
        "--",
        src,
        dst,
      ]);
      if (res.exitCode !== 0) throw new Error(res.stderr.trim() || `Remote worktree setup failed for "${file}"`);
      if (res.stdout.trim() === "OK") {
        copiedIgnored += 1;
      }
    }

    timer.mark("copy");

    // 3. Run setup commands sequentially inside remote workPath
    for (const cmd of project.setupCommands) {
      const trimmed = cmd.trim();
      if (!trimmed) continue;
      try {
        await this.runShellCommand(project, workPath, trimmed);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Remote setup command failed (${trimmed}): ${message}`);
      } finally {
        timer.mark("setup");
      }
    }

    return { symlinked, copiedIgnored };
  }

  private async pathExists(project: AutopilotProject, path: string): Promise<boolean> {
    if (project.location.kind === "local") {
      return lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      });
    }
    const { host, ssh } = this.requireSshHost(project);
    const result = await ssh.run(host, ["sh", "-c", 'test -e "$1" || test -L "$1"', "--", path]);
    if (result.exitCode > 1) throw new Error(result.stderr.trim() || "Could not inspect remote worktree path");
    return result.exitCode === 0;
  }

  private async addWorktree(
    project: AutopilotProject,
    runId: string,
    repoPath: string,
    rootPath: string,
    workPath: string,
    baseCommit: string,
    checkpoint: WorktreeCheckpoint | undefined,
    setup: (timer: WorktreeTimer) => Promise<{ symlinked: string[]; copiedIgnored: number }>,
  ): Promise<ManagedRunWorktree> {
    if (!GIT_OBJECT_ID.test(baseCommit)) throw new Error("Invalid worktree base commit");
    if (await this.pathExists(project, rootPath)) {
      throw new Error(`Autopilot worktree path already exists: ${rootPath}`);
    }
    const branch = `moshi/ap-${shortRunId(runId)}`;
    const ownerRef = `refs/moshi/autopilot/${createHash("sha256").update(runId).digest("hex")}`;
    const worktree: ManagedRunWorktree = {
      mode: "worktree", location: project.location, repoPath, workPath,
      rootPath, branch, baseCommit, ownerRef, setupPending: true,
    };
    // Persist the intent before touching Git. A ref transaction proves ownership even
    // if checkout fails or the process dies after the remote command has run.
    checkpoint?.(worktree);
    const timer = this.timer(project);
    let ready = false;
    try {
      await this.runGit(project, repoPath, ["update-ref", "--stdin"], {
        stdin: `create refs/heads/${branch} ${baseCommit}\ncreate ${ownerRef} ${baseCommit}\n`,
      });
      await this.runGit(project, repoPath, ["worktree", "add", "--", rootPath, branch]).finally(() => timer.mark("create"));
      const made = await setup(timer);
      ready = true;
      return { ...worktree, ...made, setupPending: false };
    } catch (error) {
      if (checkpoint) throw error;
      const result = await this.rollback(project, worktree).catch((rollbackError: unknown) => ({
        status: "preserved" as const, reason: String(rollbackError),
      }));
      throw new Error(`${error instanceof Error ? error.message : String(error)} (worktree rollback: ${result.reason ?? result.status})`, { cause: error });
    } finally {
      timer.finish(ready, { setupCommands: project.setupCommands.length });
    }
  }

  private timer(project: AutopilotProject): WorktreeTimer {
    const host = project.location.kind === "ssh" ? this.opts.resolveHost?.(project.location.hostId) : undefined;
    return new WorktreeTimer({ operation: "create", source: "autopilot" }, host);
  }

  async rollback(project: AutopilotProject, worktree: ManagedRunWorktree): Promise<WorktreeRollbackResult> {
    const { repoPath, rootPath, ownerRef, branch, baseCommit } = worktree;
    if (worktree.cleaned || worktree.mode !== "worktree" || !rootPath || !ownerRef || !branch || !baseCommit) {
      return { status: "absent" };
    }
    const branchRef = `refs/heads/${branch}`;
    if (!/^moshi\/ap-[0-9a-f]{8}$/u.test(branch) || !/^refs\/moshi\/autopilot\/[0-9a-f]{64}$/u.test(ownerRef)
      || !GIT_OBJECT_ID.test(baseCommit)) {
      throw new Error("Invalid Autopilot worktree ownership record");
    }
    const readRef = async (ref: string): Promise<string> => {
      const result = await this.runGit(project, repoPath, ["rev-parse", "--verify", "--quiet", ref], {
        allowExitCodes: [0, 1],
      });
      return result.stdout.trim();
    };
    const ownedBase = await readRef(ownerRef);
    if (!ownedBase) return { status: "absent" };
    if (ownedBase !== baseCommit) throw new Error("Autopilot worktree ownership changed");
    if (this.opts.keepWorktreeOnFailure || worktree.preserveOnFailure) {
      return { status: "preserved", reason: "Worktree preservation is enabled" };
    }
    const currentTip = await readRef(branchRef);
    if (currentTip && currentTip !== baseCommit) {
      return { status: "preserved", reason: "The branch contains commits beyond its starting point" };
    }

    const normalize = project.location.kind === "local" ? realPathOrSelf : posix.normalize;
    const list = async (): Promise<{ entries: string[][]; pathEntry: string[] | undefined }> => {
      const { stdout } = await this.runGit(project, repoPath, ["worktree", "list", "--porcelain", "-z"]);
      const entries = stdout.split("\0\0").map((entry) => entry.split("\0"));
      return { entries, pathEntry: entries.find(([path]) => path?.startsWith("worktree ") && normalize(path.slice(9)) === normalize(rootPath)) };
    };
    const { entries, pathEntry } = await list();
    const branchLine = `branch ${branchRef}`;
    const checkedOutElsewhere = entries.some((entry) => entry !== pathEntry && entry.includes(branchLine));
    if (normalize(rootPath) === normalize(repoPath) || pathEntry === entries[0] || checkedOutElsewhere
      || (pathEntry && !pathEntry.includes(branchLine))) {
      return { status: "preserved", reason: "The registered worktree or branch no longer matches the run" };
    }
    if (pathEntry?.some((entry) => entry === "locked" || entry.startsWith("locked "))) {
      return { status: "preserved", reason: "The worktree is locked" };
    }

    const exists = await this.pathExists(project, rootPath);
    if (exists) {
      if (project.location.kind === "local" && (await lstat(rootPath)).isSymbolicLink()) {
        return { status: "preserved", reason: "The worktree path was replaced by a symbolic link" };
      }
      if (!pathEntry) return { status: "preserved", reason: "The worktree path exists without a Git registration" };
      const top = await this.runGit(project, rootPath, ["rev-parse", "--show-toplevel"]);
      if (normalize(top.stdout.trim()) !== normalize(rootPath)) {
        return { status: "preserved", reason: "The worktree path now points to a different checkout" };
      }
      const head = await this.runGit(project, rootPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
      const repo = await this.runGit(project, repoPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
      if (normalize(head.stdout.trim()) !== normalize(repo.stdout.trim())) {
        return { status: "preserved", reason: "The worktree path now points to a different repository" };
      }
    }
    if (pathEntry) {
      const bystanders = await this.bystanders(project, repoPath, rootPath);
      if (bystanders) return { status: "preserved", reason: bystanders };
      // That look can take a while: a HEAD detached meanwhile may hold commits no branch has.
      if ((await list()).pathEntry?.join("\0") !== pathEntry.join("\0")) return { status: "preserved", reason: "The worktree changed during the rollback" };
      if (exists && !(project.location.kind === "local" && process.platform === "win32")) {
        // Git would stop at the first read-only directory, and drop its record of the worktree all the same.
        await this.runShellCommand(project, rootPath, "find . -xdev -type d ! -perm -700 -exec chmod u+rwx {} +");
      }
      await this.runGit(project, repoPath, ["worktree", "remove", "--force", "--", rootPath]);
    }

    // Compare-and-delete protects a branch that advances during cleanup.
    await this.runGit(project, repoPath, ["update-ref", "--stdin"], {
      stdin: `${currentTip ? `delete ${branchRef} ${baseCommit}\n` : ""}delete ${ownerRef} ${baseCommit}\n`,
    });
    return { status: "removed" };
  }

  private bystanders(project: AutopilotProject, repo: string, path: string): Promise<string | undefined> {
    if (project.location.kind === "local") {
      // The check needs a POSIX host.
      if (process.platform === "win32") return Promise.resolve(undefined);
      return worktreeBystanders(([file, ...args], options) => runLocalProcess(file!, args, options), repo, path);
    }
    const { host, ssh } = this.requireSshHost(project);
    return worktreeBystanders((argv, options) => ssh.run(host, argv, options), repo, path);
  }

  // ---------------------------------------------------------------------------
  // Diff inspection (unified local + SSH)
  // ---------------------------------------------------------------------------

  async hasUncommittedChanges(
    project: AutopilotProject,
    worktree: RunWorktreeInfo,
  ): Promise<boolean> {
    const result = await this.runGit(project, worktree.workPath, [
      "status",
      "--porcelain",
      "--untracked-files=all",
    ]);
    return result.stdout.trim().length > 0;
  }

  async readDiff(
    project: AutopilotProject,
    worktree: RunWorktreeInfo,
    maxBytes = DEFAULT_MAX_DIFF_BYTES,
    runId = "",
  ): Promise<RunDiffSnapshot> {
    const gitTopLevel = await this.runGit(project, worktree.workPath, [
      "rev-parse",
      "--show-toplevel",
    ])
      .then((r) => r.stdout.trim())
      .catch(() => "");
    const cwd = gitTopLevel || worktree.workPath;
    const baseRef = worktree.baseCommit ?? "HEAD";

    const [nameStatusRaw, numstatRaw, statusRaw, branch] = await Promise.all([
      this.runGit(project, cwd, ["diff", "--name-status", "-M", "-z", baseRef])
        .then((r) => r.stdout)
        .catch(() => ""),
      this.runGit(project, cwd, ["diff", "--numstat", "-M", "-z", baseRef])
        .then((r) => r.stdout)
        .catch(() => ""),
      this.runGit(project, cwd, ["status", "--porcelain", "-z", "-uall"])
        .then((r) => r.stdout)
        .catch(() => ""),
      worktree.branch
        ? Promise.resolve(worktree.branch)
        : this.runGit(project, cwd, ["rev-parse", "--abbrev-ref", "HEAD"])
            .then((r) => r.stdout.trim())
            .catch(() => undefined),
    ]);

    const nameStatusEntries = parseNameStatusZ(nameStatusRaw);
    const numstatMap = parseNumstatZ(numstatRaw);
    const untrackedPaths = parseUntrackedPorcelainZ(statusRaw);

    const files: DiffFileSummary[] = [];
    const seenPaths = new Set<string>();

    for (const entry of nameStatusEntries) {
      const stats = numstatMap.get(entry.path);
      files.push({
        path: entry.path,
        status: entry.status,
        additions: stats?.additions ?? 0,
        deletions: stats?.deletions ?? 0,
        ...(entry.oldPath ? { oldPath: entry.oldPath } : {}),
      });
      seenPaths.add(entry.path);
    }

    for (const untrackedPath of untrackedPaths) {
      if (seenPaths.has(untrackedPath)) continue;
      files.push({
        path: untrackedPath,
        status: "untracked",
        additions: 0,
        deletions: 0,
      });
      seenPaths.add(untrackedPath);
    }

    const patches: Record<string, string> = {};
    let usedBytes = 0;
    let truncated = false;
    const byteBudget = Math.max(0, maxBytes);

    for (const file of files) {
      let patch = "";
      if (file.status === "untracked") {
        patch = await this.readUntrackedFilePatch(project, cwd, file.path);
        file.additions = countAddedLinesInPatch(patch);
      } else {
        const diffArgs = file.oldPath
          ? ["diff", "-M", baseRef, "--", file.oldPath, file.path]
          : ["diff", "-M", baseRef, "--", file.path];
        patch = await this.runGit(project, cwd, diffArgs)
          .then((r) => r.stdout)
          .catch(() => "");
      }

      if (!patch) continue;

      const patchBytes = Buffer.byteLength(patch, "utf8");
      if (usedBytes + patchBytes <= byteBudget) {
        patches[file.path] = patch;
        usedBytes += patchBytes;
      } else {
        truncated = true;
        const remaining = byteBudget - usedBytes;
        if (remaining > 0) {
          const partial = truncateUtf8(patch, remaining);
          if (partial) {
            patches[file.path] = partial;
            usedBytes += Buffer.byteLength(partial, "utf8");
          }
        }
      }
    }

    return {
      runId,
      ...(branch && branch !== "HEAD" ? { branch } : {}),
      ...(worktree.baseCommit ? { baseCommit: worktree.baseCommit } : {}),
      files,
      patches,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  private async readUntrackedFilePatch(
    project: AutopilotProject,
    cwd: string,
    filePath: string,
  ): Promise<string> {
    if (project.location.kind === "local") {
      const result = await this.runGit(project, cwd, ["diff", "--no-index", "--", "/dev/null", filePath], {
        allowExitCodes: [0, 1],
      }).catch(() => ({ stdout: "", stderr: "", exitCode: 1 }));
      return result.stdout;
    }

    const { host, ssh } = this.requireSshHost(project);
    // Wrap `git diff --no-index` so exit code 1 (meaning "diff found") does not make OpenSshRunner reject.
    const result = await ssh
      .run(host, [
        "sh",
        "-c",
        'git -C "$1" diff --no-index -- /dev/null "$2"; ec=$?; if [ "$ec" -eq 0 ] || [ "$ec" -eq 1 ]; then exit 0; else exit "$ec"; fi',
        "--",
        cwd,
        filePath,
      ])
      .catch(() => ({ stdout: "", stderr: "", exitCode: 1 }));
    return result.stdout;
  }

  // ---------------------------------------------------------------------------
  // GitOps: commit, pushBranch, mergeToBase, cleanWorktree
  // ---------------------------------------------------------------------------

  async commit(
    project: AutopilotProject,
    worktree: RunWorktreeInfo,
    message: string,
  ): Promise<{ commitSha: string }> {
    const trimmedMessage = message.trim();
    if (!trimmedMessage) {
      throw new Error("Commit message must not be empty");
    }

    const cwd = worktree.workPath;
    // Verify cwd is a valid git working tree
    await this.runGit(project, cwd, ["rev-parse", "--show-toplevel"]);

    const status = (await this.runGit(project, cwd, ["status", "--porcelain", "-uall"])).stdout;
    if (!status.trim()) {
      throw new Error("No uncommitted changes to commit");
    }

    await this.runGit(project, cwd, ["add", "-A"]);

    const email = await this.runGit(project, cwd, ["config", "user.email"])
      .then((r) => r.stdout.trim())
      .catch(() => "");
    const identityArgs = email
      ? []
      : ["-c", "user.name=Moshi Hub", "-c", "user.email=moshi-hub@localhost"];

    await this.runGit(project, cwd, [...identityArgs, "commit", "-q", "-m", trimmedMessage]);
    const commitSha = (await this.runGit(project, cwd, ["rev-parse", "HEAD"])).stdout.trim();
    return { commitSha };
  }

  /** A setup script or the Agent may have left the run's branch: what was committed since is not on it, and git would say all went well without it. */
  private async requireCommitsOn(project: AutopilotProject, cwd: string, branch: string): Promise<void> {
    const outside = (await this.runGit(project, cwd, ["rev-list", "--count", "HEAD", "--not", `refs/heads/${branch}`])).stdout.trim();
    if (outside === "0") return;
    const current = (await this.runGit(project, cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
    throw new Error(`The worktree has ${outside} commit(s) on ${current === "HEAD" ? "a detached HEAD" : `"${current}"`} that the run's branch "${branch}" does not have; bring them to "${branch}" first`);
  }

  async pushBranch(project: AutopilotProject, worktree: RunWorktreeInfo): Promise<{ branch: string }> {
    const cwd = worktree.workPath;
    const branch =
      worktree.branch?.trim() ||
      (await this.runGit(project, cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();

    if (!branch || branch === "HEAD") {
      throw new Error("Cannot push from a detached HEAD");
    }
    await this.requireCommitsOn(project, cwd, branch);

    await this.runGit(project, cwd, ["push", "-u", "origin", branch]);
    return { branch };
  }

  async mergeToBase(
    project: AutopilotProject,
    worktree: RunWorktreeInfo,
    targetBranch?: string,
  ): Promise<{ commitSha: string }> {
    const sourceBranch =
      worktree.branch?.trim() ||
      (await this.runGit(project, worktree.workPath, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();

    if (!sourceBranch || sourceBranch === "HEAD") {
      throw new Error("Cannot merge from a detached HEAD");
    }

    const workStatus = (await this.runGit(project, worktree.workPath, ["status", "--porcelain", "-uall"])).stdout;
    if (workStatus.trim()) {
      throw new Error("Worktree has uncommitted changes; commit them before merging");
    }
    await this.requireCommitsOn(project, worktree.workPath, sourceBranch);

    const repoPath = worktree.repoPath;
    const currentRepoBranch = (
      await this.runGit(project, repoPath, ["rev-parse", "--abbrev-ref", "HEAD"])
    ).stdout.trim();
    const target = targetBranch?.trim() || project.baseBranch?.trim() || currentRepoBranch;

    if (!target || target === "HEAD") {
      throw new Error("Could not determine target branch for merge");
    }
    if (sourceBranch === target) {
      throw new Error(`Cannot merge branch "${sourceBranch}" into itself`);
    }

    const repoStatus = (await this.runGit(project, repoPath, ["status", "--porcelain", "-uall"])).stdout;
    if (repoStatus.trim()) {
      throw new Error(`Main repository "${repoPath}" has uncommitted changes; clean or stash before merging`);
    }

    if (currentRepoBranch !== target) {
      await this.runGit(project, repoPath, ["checkout", target]);
    }

    await this.runGit(project, repoPath, ["merge", "--no-edit", sourceBranch]);
    const commitSha = (await this.runGit(project, repoPath, ["rev-parse", "HEAD"])).stdout.trim();
    return { commitSha };
  }

  async cleanWorktree(
    project: AutopilotProject,
    worktree: ManagedRunWorktree,
    force = false,
  ): Promise<void> {
    if (worktree.mode !== "worktree") return;
    if (worktree.workPath === worktree.repoPath) return;

    const worktreeTop = await this.runGit(project, worktree.workPath, ["rev-parse", "--show-toplevel"])
      .then((r) => r.stdout.trim())
      .catch(() => worktree.rootPath ?? worktree.workPath);

    const sameAsRepo =
      project.location.kind === "local"
        ? realPathOrSelf(worktreeTop) === realPathOrSelf(worktree.repoPath)
        : posix.normalize(worktreeTop) === posix.normalize(worktree.repoPath);
    if (sameAsRepo) return;

    if (!force) {
      const status = (await this.runGit(project, worktreeTop, ["status", "--porcelain", "-uall"])).stdout;
      if (status.trim()) {
        throw new Error(`Worktree "${worktreeTop}" has uncommitted changes; pass force=true to remove`);
      }
    }

    const host = project.location.kind === "local" ? undefined : this.requireSshHost(project).host;
    await discardWorktree(host, { repo: worktree.repoPath, path: worktreeTop, force });
    if (worktree.ownerRef && worktree.baseCommit) {
      await this.runGit(project, worktree.repoPath, ["update-ref", "-d", worktree.ownerRef, worktree.baseCommit]);
    }
    // Never `git worktree prune`: it drops the records of every worktree whose directory is missing (an
    // unmounted disk, a checkout moved by hand), and with a record the only name of a detached HEAD's commits.
  }
}
