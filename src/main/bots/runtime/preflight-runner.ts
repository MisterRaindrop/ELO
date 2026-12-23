import { execFile } from "node:child_process";
import { lstat, readdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { ScheduleWorkspace } from "./schedule-breaker-store";

const run = promisify(execFile);
const locks = ["index.lock", "HEAD.lock", "packed-refs.lock", "config.lock", "gc.pid"];
const operations = ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer", "BISECT_LOG"];
// In linked worktrees these namespaces live outside the common refs directory.
const refDirs = ["refs", "refs/bisect", "refs/rewritten", "refs/worktree"];

export interface GitWorkspaceState {
  locks: string[];
  intermediateStates: string[];
  unmergedPaths: string[];
  headOid?: string;
  upstream?: string;
  upstreamOid?: string;
  shallow: boolean;
  ahead: number;
  behind: number;
  diverged: boolean;
  staged: boolean;
  dirty: boolean;
  untracked: boolean;
  submoduleStatus: string[];
  mirrorPushDetected: boolean;
  inspectionError?: string;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const env: NodeJS.ProcessEnv = {
    ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1",
  };
  // A parent Git process (e.g. a hook) must not redirect this inspection.
  for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) {
    delete env[key];
  }
  const { stdout } = await run("git", ["-c", "core.fsmonitor=false", ...args], {
    cwd, env, encoding: "utf8", timeout: 30_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
  });
  return stdout;
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path); // A dangling lock symlink is still a lock.
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function collectRefLocks(path: string, name: string, found: string[]): Promise<void> {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const ref = `${name}/${entry.name}`;
    if (entry.name.endsWith(".lock")) found.push(ref);
    else if (entry.isDirectory()) await collectRefLocks(join(path, entry.name), ref, found);
  }
}

async function inspectMarkers(cwd: string, state: GitWorkspaceState): Promise<void> {
  const names = [...locks, ...operations, ...refDirs];
  const output = await git(cwd, "rev-parse", "--is-shallow-repository", ...names.flatMap(name => ["--git-path", name]));
  const [shallow, ...paths] = output.replace(/\n$/u, "").split("\n");
  if (paths.length !== names.length || !["true", "false"].includes(shallow)) throw new Error("Invalid Git administrative paths");
  state.shallow = shallow === "true";
  const visited = new Set<string>();
  for (const [index, name] of names.entries()) {
    const path = resolve(cwd, paths[index]);
    if (!(await exists(path))) continue;
    if (locks.includes(name)) state.locks.push(name);
    else if (operations.includes(name)) state.intermediateStates.push(name);
    else if (!visited.has(path)) {
      await collectRefLocks(path, name, state.locks);
      visited.add(path);
      // The main checkout already scanned the private namespaces under refs/.
      if (name === "refs") for (const dir of refDirs) visited.add(resolve(path, "..", dir));
    }
  }
}

async function detectMirror(cwd: string): Promise<boolean> {
  try {
    const config = await git(cwd, "config", "--type=bool", "--get-regexp", "^remote\\..+\\.mirror$");
    return / true$/mu.test(config);
  } catch (error) {
    if ((error as { code?: number }).code === 1) return false; // No matching key.
    throw error;
  }
}

function readStatus(output: string, state: GitWorkspaceState): void {
  // Porcelain v2 -z keeps spaces/newlines in filenames and emits an extra
  // source-path record for a rename or copy. Never interpret that as status.
  const records = output.split("\0");
  for (let i = 0; i < records.length; i++) {
    const line = records[i];
    if (line.startsWith("# branch.oid ") && !line.endsWith("(initial)")) state.headOid = line.slice("# branch.oid ".length);
    if (line.startsWith("# branch.upstream ")) state.upstream = line.slice("# branch.upstream ".length);
    if (line.startsWith("? ")) state.untracked = true;
    if (/^[12u] /u.test(line)) {
      state.dirty = true;
      if (line[2] !== ".") state.staged = true;
      if (line.startsWith("2 ")) i++;
    }
  }
}

async function inspectUpstream(cwd: string, state: GitWorkspaceState): Promise<void> {
  if (!state.upstream || !state.headOid) return;
  // Pin both sides before counting. An upstream ref can move between status
  // and rev-parse, invalidating a previously observed fast-forward.
  state.upstreamOid = (await git(cwd, "rev-parse", "--verify", "@{upstream}^{commit}")).trim();
  const counts = await git(cwd, "rev-list", "--left-right", "--count", `${state.headOid}...${state.upstreamOid}`, "--");
  const match = /^(\d+)\s+(\d+)$/u.exec(counts.trim());
  if (!match) throw new Error("Cannot compare HEAD and upstream");
  state.ahead = Number(match[1]);
  state.behind = Number(match[2]);
  state.diverged = state.ahead > 0 && state.behind > 0;
}

async function inspectSubmodules(cwd: string, state: GitWorkspaceState): Promise<void> {
  const status = await git(cwd, "submodule", "status");
  state.submoduleStatus = status.split("\n").filter(Boolean);
  if (!state.submoduleStatus.length) return;
  if (state.submoduleStatus.some(line => line.startsWith("U"))) state.intermediateStates.push("submodule_conflict");
  if (state.submoduleStatus.some(line => !line.startsWith(" "))) state.dirty = true;

  // Use NUL-delimited gitlinks for paths. The human-readable status can
  // contain spaces, descriptions and quoted paths. A clean gitlink alone
  // cannot rule out a paused rebase or a writer in an initialized child.
  const entries = (await git(cwd, "ls-files", "--stage", "-z")).split("\0");
  for (const entry of entries) {
    if (!/^160000 [a-f0-9]+ 0\t/u.test(entry)) continue;
    const name = entry.slice(entry.indexOf("\t") + 1);
    const path = join(cwd, name);
    if (!(await exists(join(path, ".git")))) continue;
    if (await realpath(path) !== path) throw new Error(`Unexpected symlink in submodule path: ${name}`);
    const child = await inspectGitWorkspaceState(path);
    state.locks.push(...child.locks.map(lock => `${name}/${lock}`));
    state.intermediateStates.push(...child.intermediateStates.map(op => `${name}/${op}`));
    state.unmergedPaths.push(...child.unmergedPaths.map(file => `${name}/${file}`));
    state.dirty ||= child.dirty || child.untracked;
    state.mirrorPushDetected ||= child.mirrorPushDetected;
    if (child.inspectionError) state.inspectionError = `${name}: ${child.inspectionError}`;
  }
}

/** Read-only snapshot. The owner must still hold its writer lock when acting on a plan. */
export async function inspectGitWorkspaceState(cwd: string): Promise<GitWorkspaceState> {
  const state: GitWorkspaceState = {
    locks: [], intermediateStates: [], unmergedPaths: [], shallow: false,
    ahead: 0, behind: 0, diverged: false, staged: false, dirty: false, untracked: false,
    submoduleStatus: [], mirrorPushDetected: false,
  };
  try {
    const root = (await git(cwd, "rev-parse", "--show-toplevel")).replace(/\n$/u, "");
    await inspectMarkers(root, state);
    state.mirrorPushDetected = await detectMirror(root);
    state.unmergedPaths = (await git(root, "diff", "--name-only", "--diff-filter=U", "-z", "--")).split("\0").filter(Boolean);
    readStatus(await git(root, "status", "--porcelain=v2", "-z", "--branch", "--no-ahead-behind",
      "--untracked-files=normal", "--ignore-submodules=none"), state);
    await inspectSubmodules(root, state);
    await inspectUpstream(root, state);
  } catch (error) {
    // Do not treat a failed probe (including a timeout or truncated output) as a clean checkout.
    state.inspectionError = error instanceof Error ? error.message : String(error);
  }
  return state;
}

export interface PreflightPolicy {
  resetPolicy: ScheduleWorkspace["resetPolicy"];
  readOnly?: boolean;
  /** Pinned by the caller after a successful fetch under the repo metadata lock. */
  resolvedBaseOid?: string;
  scheduleId?: string;
  /** Unique per schedule occurrence, stable across retries. */
  runKey?: string;
}

type PreflightFailure = "WORKSPACE_WRITER_BUSY" | "WORKSPACE_MID_REBASE" | "WORKSPACE_CORRUPTED" | "WORKSPACE_DIVERGED";
export type PreflightResult = { mirrorPushDetected: boolean; allowBackupRefs: boolean } & (
  | { ok: false; code: PreflightFailure }
  | { ok: true; action: "preserve" }
  | { ok: true; action: "create_fresh"; resolvedBaseOid: string; runKey: string; detached: boolean; branch?: string }
  | { ok: true; action: "reset_to_base"; resolvedBaseOid: string }
);

// Interval keys include ISO timestamps. Encode ref-invalid characters without
// aliasing different runs (e.g. replacing every punctuation mark with "-").
function refPart(value: string): string {
  return encodeURIComponent(value).replaceAll(".", "%2E").replaceAll("*", "%2A");
}

/** Plan only. No fetch, reset, checkout, abort, lock deletion or worktree maintenance. */
export function evaluatePreflight(state: GitWorkspaceState, policy: PreflightPolicy): PreflightResult {
  const { mirrorPushDetected } = state;
  const refs = { mirrorPushDetected, allowBackupRefs: !mirrorPushDetected && !state.inspectionError && !policy.readOnly };
  const fail = (code: PreflightFailure): PreflightResult => ({
    ok: false, code, mirrorPushDetected, allowBackupRefs: code === "WORKSPACE_DIVERGED" && refs.allowBackupRefs,
  });
  if (state.locks.length) return fail("WORKSPACE_WRITER_BUSY");
  if (state.intermediateStates.length || state.unmergedPaths.length) return fail("WORKSPACE_MID_REBASE");
  if (state.inspectionError) return fail("WORKSPACE_CORRUPTED");

  const { resetPolicy, resolvedBaseOid, runKey, scheduleId } = policy;
  if (resetPolicy === "conversation" || resetPolicy === "sticky_branch") return { ...refs, ok: true, action: "preserve" };
  if (!resolvedBaseOid || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(resolvedBaseOid) || /^0+$/u.test(resolvedBaseOid)) {
    return fail("WORKSPACE_CORRUPTED");
  }
  if (resetPolicy === "ephemeral_fresh") {
    if (!runKey?.trim() || (!policy.readOnly && !scheduleId?.trim())) return fail("WORKSPACE_CORRUPTED");
    return {
      ...refs, ok: true, action: "create_fresh", resolvedBaseOid, runKey, detached: Boolean(policy.readOnly),
      ...(!policy.readOnly && scheduleId ? { branch: `moshi/job-${refPart(scheduleId)}-${refPart(runKey)}` } : {}),
    };
  }
  if (!state.headOid || state.shallow || !state.upstream || state.upstreamOid !== resolvedBaseOid) return fail("WORKSPACE_CORRUPTED");
  if (state.ahead || state.diverged || state.dirty || state.staged || state.untracked) return fail("WORKSPACE_DIVERGED");
  if (state.headOid === resolvedBaseOid) return { ...refs, ok: true, action: "preserve" };
  if (!state.behind || policy.readOnly) return fail("WORKSPACE_CORRUPTED");
  return { ...refs, ok: true, action: "reset_to_base", resolvedBaseOid };
}
