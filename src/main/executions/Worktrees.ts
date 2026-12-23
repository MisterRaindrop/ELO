import type { Language } from "../../shared/contracts";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { cp, lstat, mkdir, open, readFile, readdir, rename, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ConversationWorktree, OrphanWorktree } from "../../shared/bot-contracts";
import type { ExecutionWorktree } from "../../shared/execution-contracts";
import { botShortId, conversationShortId } from "../bots/workspaces";

const git = (cwd: string, args: readonly string[], input?: string): Promise<string> => new Promise((done, reject) => {
  const child = execFile("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 60_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
    if (error) reject(new Error((stderr || error.message).trim().slice(0, 600)));
    else done(stdout);
  });
  child.stdin?.on("error", () => undefined);
  if (input !== undefined) child.stdin?.end(input);
});

/** `git rev-parse --show-toplevel` answers with the real path (`/private/var/…` for `/var/…` on macOS). */
function real(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/** The repository's shared `.git` directory, as a real path; worktrees of one repository share it. */
async function commonDir(cwd: string): Promise<string | undefined> {
  const common = (await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).catch(() => "")).trim();
  return common ? real(common) : undefined;
}

/**
 * Use `<repo name>-<short>` unless another repository owns it or this repository already has a
 * `<repo name>-<hash>-<short>` worktree. The hash comes from this repository's shared Git directory.
 * A non-Git directory at the plain name stays occupied for the caller to report.
 */
async function worktreeDestination(top: string, short: string, root: string): Promise<string> {
  const common = await commonDir(top);
  const plain = join(root, `${basename(top)}-${short}`);
  if (!common) return plain;
  const tag = createHash("sha256").update(common).digest("hex").slice(0, 8);
  const hashed = join(root, `${basename(top)}-${tag}-${short}`);
  // A collision may have put this branch here even if the plain name is now free.
  if (existsSync(hashed)) return hashed;
  if (!existsSync(plain)) return plain;
  const owner = await commonDir(plain);
  return owner && owner !== common ? hashed : plain;
}

function isWithin(path: string, parent: string): boolean {
  const rel = relative(real(parent), real(path));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function isWithinRawOrReal(path: string, parent: string): boolean {
  if (isWithin(path, parent)) return true;
  const rel = relative(parent, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function worktreeCwd(cwd: string, top: string, path: string): string {
  const inside = relative(real(top), real(cwd));
  return inside && inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside) ? join(path, inside) : path;
}

function isExistingDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function existingWorktreeCwd(cwd: string, top: string, path: string): string {
  const inside = worktreeCwd(cwd, top, path);
  return isExistingDirectory(inside) && isWithin(inside, path) ? inside : path;
}

interface LinkedWorktree {
  linked: true;
  head: string;
  branch: string;
  owner: string;
  gitDir: string;
}

type WorktreeInspection = LinkedWorktree | { linked: false; head?: string; branch?: string; owner?: string; gitDir?: string };

async function inspectWorktree(path: string): Promise<WorktreeInspection> {
  if (!isExistingDirectory(path)) return { linked: false };
  const [top, common, admin, head] = (await git(path, [
    "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "--absolute-git-dir", "--symbolic-full-name", "HEAD",
  ]).catch(() => "")).trim().split("\n");
  const owner = common ? real(common) : undefined;
  const gitDir = admin ? real(admin) : undefined;
  const branch = head?.startsWith("refs/heads/") ? head.slice("refs/heads/".length) : head === "HEAD" ? "HEAD" : undefined;
  if (!top || real(top) !== real(path) || !owner || !gitDir || gitDir === owner || !branch) {
    return { head, branch, owner, gitDir, linked: false };
  }
  // A copied .git pointer is not a registered worktree. Its administrative entry must point back.
  const backlink = (await readFile(join(gitDir, "gitdir"), "utf8").catch(() => "")).trimEnd();
  const linked = Boolean(backlink && real(resolve(gitDir, backlink)) === join(real(path), ".git"));
  return { head, branch, owner, gitDir, linked };
}

interface LeaseOwner {
  conversationId: string;
  botId?: string;
  attempt?: string;
}

interface WorktreeLease extends LeaseOwner {
  leaseNonce: string;
  initialBranch: string;
  createdAt: string;
}

/** Only a missing file (undefined) is eligible for legacy migration. Invalid proofs (null) stay untouched. */
async function readLease(gitDir: string): Promise<WorktreeLease | null | undefined> {
  const file = join(gitDir, "moshi-lease");
  try {
    if (!(await lstat(file)).isFile()) return null;
    const lease = JSON.parse(await readFile(file, "utf8")) as WorktreeLease | null;
    if (!lease || typeof lease.leaseNonce !== "string" || !lease.leaseNonce
      || typeof lease.conversationId !== "string" || !lease.conversationId
      || (lease.botId !== undefined && typeof lease.botId !== "string")
      || (lease.attempt !== undefined && typeof lease.attempt !== "string")
      || typeof lease.initialBranch !== "string" || !lease.initialBranch
      || typeof lease.createdAt !== "string" || !lease.createdAt) return null;
    return lease;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null;
  }
}

function matchesLease(lease: WorktreeLease, expected: ReuseWorktreeOptions): boolean {
  return lease.conversationId === expected.conversationId && lease.botId === expected.botId && lease.attempt === expected.attempt
    && (expected.leaseNonce === undefined || lease.leaseNonce === expected.leaseNonce);
}

/** The exclusive temp file serializes first-time issuers. Recheck under the lock before publishing. */
async function issueLease(gitDir: string, owner: LeaseOwner, initialBranch: string, language?: Language): Promise<WorktreeLease> {
  const file = join(gitDir, "moshi-lease");
  const lock = `${file}.lock`;
  const handle = await open(lock, "wx", 0o600);
  let published = false;
  try {
    const existing = await readLease(gitDir);
    if (existing !== undefined) {
      if (existing && matchesLease(existing, owner)) return existing;
      throw new Error(language === "en"
        ? `Cannot claim this worktree. Its moshi-lease is invalid or belongs to another conversation, bot or attempt (${file}).`
        : `不能认领此 worktree，moshi-lease 无效或已属于其他对话、Bot 或尝试（${file}）`);
    }
    const lease = { ...owner, leaseNonce: randomUUID(), initialBranch, createdAt: new Date().toISOString() };
    await handle.writeFile(`${JSON.stringify(lease)}\n`);
    await rename(lock, file);
    published = true;
    return lease;
  } finally {
    await handle.close();
    if (!published) await unlink(lock);
  }
}

interface RegisteredWorktree {
  path: string;
  ref?: string;
  prunable: boolean;
  locked: boolean;
}

function parsePorcelainWorktrees(output: string, nulSeparated: boolean): RegisteredWorktree[] {
  const entries: RegisteredWorktree[] = [];
  let currentPath: string | undefined;
  let ref: string | undefined;
  let prunable = false;
  let locked = false;
  const flush = (): void => {
    if (currentPath) entries.push({ path: currentPath, ref, prunable, locked });
    currentPath = undefined;
    ref = undefined;
    prunable = false;
    locked = false;
  };
  const records = nulSeparated ? output.split("\0") : output.split(/\r?\n/u);
  for (const record of records) {
    if (!record) { flush(); continue; }
    if (record.startsWith("worktree ")) currentPath = record.slice("worktree ".length);
    else if (record.startsWith("branch ")) ref = record.slice("branch ".length);
    else if (record === "prunable" || record.startsWith("prunable ")) prunable = true;
    else if (record === "locked" || record.startsWith("locked ")) locked = true;
  }
  flush();
  return entries;
}

async function registeredWorktrees(top: string): Promise<RegisteredWorktree[] | undefined> {
  try {
    const output = await git(top, ["worktree", "list", "--porcelain", "-z"]);
    return parsePorcelainWorktrees(output, true);
  } catch {
    // Git < 2.36 does not support `-z` with `worktree list --porcelain`; fall back to line-delimited output.
    try {
      const output = await git(top, ["worktree", "list", "--porcelain"]);
      return parsePorcelainWorktrees(output, false);
    } catch {
      return undefined;
    }
  }
}

interface InspectedRegisteredBranch {
  listed: boolean;
  validLinked: Array<{ path: string; tree: LinkedWorktree }>;
  mainCheckouts: string[];
  lockedMissing: string[];
  stale: string[];
}

async function inspectRegisteredBranch(top: string, common: string, branch: string): Promise<InspectedRegisteredBranch> {
  const ref = `refs/heads/${branch}`;
  const registered = await registeredWorktrees(top);
  if (registered === undefined) {
    return { listed: false, validLinked: [], mainCheckouts: [], lockedMissing: [], stale: [] };
  }
  const validLinked: InspectedRegisteredBranch["validLinked"] = [];
  const mainCheckouts: string[] = [];
  const lockedMissing: string[] = [];
  const stale: string[] = [];
  for (const entry of registered) {
    if (entry.ref !== ref) continue;
    const existsDir = isExistingDirectory(entry.path);
    if (entry.prunable || !existsDir) {
      if (entry.locked && !entry.prunable) lockedMissing.push(entry.path);
      else stale.push(entry.path);
      continue;
    }
    const tree = await inspectWorktree(entry.path);
    const { head, owner, linked } = tree;
    if (linked && owner === common && head === ref) {
      validLinked.push({ path: entry.path, tree });
    } else if (!linked && owner === common && head === ref) {
      mainCheckouts.push(entry.path);
    } else if (entry.locked) {
      // Offline locked worktree leaving an empty mountpoint directory behind.
      lockedMissing.push(entry.path);
    } else {
      stale.push(entry.path);
    }
  }
  return { listed: true, validLinked, mainCheckouts, lockedMissing, stale };
}

export interface ReuseWorktreeOptions {
  conversationId?: string;
  botId?: string;
  attempt?: string;
  leaseNonce?: string;
}

/** Validates a saved worktree against the requested checkout and derives its cwd from that checkout. */
export async function reuseWorktree(
  cwd: string,
  path: string,
  branch: string,
  options?: ReuseWorktreeOptions,
): Promise<{ repo: string; cwd: string; branch: string; leaseNonce?: string; gitAdminDir?: string } | undefined> {
  const top = (await git(cwd, ["rev-parse", "--show-toplevel"]).catch(() => "")).trim();
  if (!top) return undefined;
  const common = await commonDir(top);
  if (!common) return undefined;
  if (options?.conversationId) {
    const tree = await inspectWorktree(path);
    if (!tree.linked || tree.owner !== common) return undefined;
    const lease = await readLease(tree.gitDir);
    if (lease && matchesLease(lease, options)) {
      return {
        repo: top, cwd: existingWorktreeCwd(cwd, top, path), branch: tree.branch,
        leaseNonce: lease.leaseNonce, gitAdminDir: tree.gitDir,
      };
    }
    // A saved nonce or conflicting proof must never be downgraded to a branch-only match.
    if (lease !== undefined || options.leaseNonce !== undefined) return undefined;
  } else if (options?.leaseNonce !== undefined) {
    return undefined;
  }
  const inspected = await inspectRegisteredBranch(top, common, branch);
  // Fail closed when Git's registry cannot be read or shows a main-checkout / duplicate-branch conflict.
  if (!inspected.listed || inspected.mainCheckouts.length > 0 || inspected.validLinked.length > 1) return undefined;
  const realTarget = real(path);
  const matched = inspected.validLinked.find((item) => real(item.path) === realTarget);
  if (!matched) return undefined;
  const result = { repo: top, cwd: existingWorktreeCwd(cwd, top, path), branch };
  // Keep the original enumerable { repo, cwd } shape for three-argument callers.
  if (!options) Object.defineProperty(result, "branch", { enumerable: false });
  return result;
}

async function validSavedBase(top: string, savedBase?: string): Promise<string | undefined> {
  if (!savedBase || !/^[0-9a-f]{7,64}$/iu.test(savedBase)) return undefined;
  const verified = (await git(top, ["rev-parse", "--verify", "--quiet", `${savedBase}^{commit}`]).catch(() => "")).trim();
  return verified || undefined;
}

async function resolveBase(top: string, path: string, branch: string, savedBase?: string): Promise<string> {
  const saved = await validSavedBase(top, savedBase);
  if (saved) return saved;
  // Detached HEAD belongs to the linked checkout, not the source repository's HEAD.
  const target = branch === "HEAD" ? (await git(path, ["rev-parse", "HEAD"])).trim() : `refs/heads/${branch}`;
  return (await git(top, ["merge-base", "HEAD", target]).catch(() => git(path, ["rev-parse", "HEAD"]))).trim();
}

export function conversationWorktreeBranch(conversationId: string, botId?: string, attempt?: string): string {
  return `moshi/${conversationShortId(conversationId)}${botId ? `-${botShortId(botId)}` : ""}${attempt ? `-a${attemptShortId(attempt)}` : ""}`;
}

/** At most this many files are copied by `.worktreeinclude`; a pattern matching more is almost certainly a mistake. */
const INCLUDE_FILE_LIMIT = 2_000;

/**
 * Copies files the repository ignores but needs to run (`.env` and the like) into a new worktree:
 * those matching a pattern in `<repo>/.worktreeinclude` that git also ignores. Without that file
 * nothing is copied. Returns how many files were copied.
 */
export async function copyWorktreeIncludes(top: string, worktree: string, language?: Language): Promise<number> {
  if (!existsSync(join(top, ".worktreeinclude"))) return 0;
  const listed = (await git(top, ["ls-files", "--others", "--ignored", "--exclude-from=.worktreeinclude", "-z"])).split("\0").filter(Boolean);
  if (listed.length === 0) return 0;
  // Only what git itself ignores: a tracked or merely untracked file is not the include file's business.
  const ignored = (await git(top, ["check-ignore", "--stdin", "-z"], `${listed.join("\0")}\0`).catch(() => "")).split("\0").filter(Boolean);
  if (ignored.length > INCLUDE_FILE_LIMIT) throw new Error((language === "en" ? `.worktreeinclude matched ${ignored.length} files (limit ${INCLUDE_FILE_LIMIT}). Narrow its patterns and try again.` : `.worktreeinclude 匹配了 ${ignored.length} 个文件（上限 ${INCLUDE_FILE_LIMIT}），请缩小范围`));
  for (const file of ignored) {
    const target = resolve(worktree, file);
    if (isAbsolute(file) || relative(worktree, target).startsWith("..")) continue;
    await mkdir(dirname(target), { recursive: true });
    await cp(join(top, file), target, { force: false, errorOnExist: false, preserveTimestamps: true });
  }
  return ignored.length;
}

async function addWorktreeWithIncludes(
  top: string, path: string, branch: string, base: string, language?: Language,
  conversation?: { common: string; owner: LeaseOwner },
): Promise<{ included: number; leaseNonce?: string; gitAdminDir?: string }> {
  const ref = `refs/heads/${branch}`;
  const branchExists = (await git(top, ["branch", "--list", "--format=%(refname)", branch])).split("\n").includes(ref);
  if (branchExists && !conversation) throw new Error(`Worktree branch '${branch}' already exists`);
  const registeredBefore = await registeredWorktrees(top);
  if (!registeredBefore) throw new Error(language === "en" ? `Could not read registered Git worktrees for ${top}.` : `无法读取 ${top} 的 git worktree 登记列表`);
  const target = real(path);
  const wasRegistered = registeredBefore.some((entry) => real(entry.path) === target);
  const wasEmptyDirectory = isExistingDirectory(path) && (await readdir(path)).length === 0;

  // Git creates the ref atomically. If another caller won, its branch is outside this rollback.
  if (!branchExists) await git(top, ["branch", "--", branch, base]);

  let added = false;
  try {
    await git(top, ["worktree", "add", "--", path, branch]);
    added = true;
    let proof: { leaseNonce: string; gitAdminDir: string } | undefined;
    if (conversation) {
      const tree = await inspectWorktree(path);
      if (!tree.linked || tree.owner !== conversation.common || tree.head !== ref) {
        throw new Error(language === "en" ? `Could not verify the new worktree at ${path}.` : `无法确认新建 worktree 的归属（${path}）`);
      }
      const lease = await issueLease(tree.gitDir, conversation.owner, branch, language);
      proof = { leaseNonce: lease.leaseNonce, gitAdminDir: tree.gitDir };
    }
    return { ...proof, included: await copyWorktreeIncludes(top, path, language) };
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    try {
      if (!added && !wasRegistered) {
        // Git can register and populate the worktree before a post-checkout hook fails.
        const registeredAfter = await registeredWorktrees(top);
        if (!registeredAfter) throw new Error(`Could not read registered Git worktrees for ${top}.`);
        const currentTarget = real(path);
        added = registeredAfter.some((entry) => entry.ref === ref && real(entry.path) === currentTarget);
      }
      if (added && !wasRegistered) {
        // Remove only this registration. A repository-wide prune could drop unrelated worktrees.
        await git(top, ["worktree", "remove", "--force", "--", path]);
        if (wasEmptyDirectory) await mkdir(path);
      }
    } catch (rollbackError) {
      rollbackErrors.push(rollbackError);
    }
    if (!branchExists) {
      await git(top, ["branch", "-D", "--", branch]).catch((rollbackError: unknown) => {
        rollbackErrors.push(rollbackError);
      });
    }
    if (rollbackErrors.length > 0) {
      throw new Error(`${error}\nWorktree rollback failed\n${rollbackErrors.join("\n")}`, { cause: error });
    }
    throw error;
  }
}

export class OutsideGitRepositoryError extends Error {
  constructor(cwd: string, language?: Language) {
    super(language === "en"
      ? `${cwd} is outside a Git repository and cannot use an isolated worktree.`
      : `${cwd} 不在 git 仓库里，不能使用独立 worktree`);
    this.name = "OutsideGitRepositoryError";
  }
}

/**
 * Creates a new branch and worktree for one execution from the repository's current HEAD. The
 * user's checkout, including uncommitted changes, is left as it is. Returns where the Agent works:
 * the same subdirectory inside the new worktree that `cwd` was inside the repository.
 */
export async function createWorktree(cwd: string, executionId: string, root: string, language?: Language): Promise<Required<Pick<ExecutionWorktree, "requested" | "repo" | "sourceCwd" | "path" | "branch" | "base">> & { cwd: string }> {
  root = resolve(root);
  let top: string;
  try {
    top = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
  } catch {
    throw new OutsideGitRepositoryError(cwd, language);
  }
  const base = (await git(top, ["rev-parse", "HEAD"])).trim();
  const short = executionId.replace(/^exec-/u, "").slice(0, 8);
  const branch = `moshi/${short}`;
  await mkdir(root, { recursive: true });
  const path = await worktreeDestination(top, short, root);
  await addWorktreeWithIncludes(top, path, branch, base, language);
  return { requested: true, repo: top, sourceCwd: cwd, path, branch, base, cwd: worktreeCwd(cwd, top, path) };
}

export interface ConversationWorktreeOptions {
  language?: Language;
  /** Previously bound worktree path for this conversation; allowed for reuse even outside `root`. */
  preferredPath?: string;
  /** Previously recorded base commit; preserved when reusing an existing worktree. */
  savedBase?: string;
  /** A known lease cannot be recovered from just the path and branch after a replacement. */
  savedLeaseNonce?: string;
}

export class WorktreeOwnershipError extends Error {
  readonly path: string;
  readonly currentBranch: string;
  readonly expectedBranch: string;
  readonly canClaim: boolean;

  constructor(message: string, details: { path: string; currentBranch: string; expectedBranch: string; canClaim: boolean }) {
    super(message);
    this.name = "WorktreeOwnershipError";
    this.path = details.path;
    this.currentBranch = details.currentBranch;
    this.expectedBranch = details.expectedBranch;
    this.canClaim = details.canClaim;
  }
}

async function conversationRepository(cwd: string, language?: Language): Promise<{ top: string; common: string }> {
  const top = (await git(cwd, ["rev-parse", "--show-toplevel"]).catch(() => "")).trim();
  if (!top) throw new OutsideGitRepositoryError(cwd, language);
  const common = await commonDir(top);
  if (!common) throw new Error(language === "en" ? `Could not locate the Git repository directory for ${top}.` : `无法确认 ${top} 的 Git 仓库目录`);
  return { top, common };
}

/** Explicit confirmation for a legacy checkout whose branch has drifted. Never replace a previous owner. */
export async function claimConversationWorktree(
  cwd: string,
  path: string,
  conversationId: string,
  options: { botId?: string; attempt?: string; savedBase?: string; language?: Language } = {},
): Promise<ConversationWorktree> {
  const { botId, attempt, savedBase, language } = options;
  const { top, common } = await conversationRepository(cwd, language);
  path = resolve(path);
  const tree = await inspectWorktree(path);
  if (!tree.linked || tree.owner !== common) {
    throw new Error(language === "en"
      ? `${path} is not a linked worktree of this repository and cannot be claimed.`
      : `${path} 不是当前仓库的独立 worktree，不能认领`);
  }
  const lease = await issueLease(tree.gitDir, { conversationId, botId, attempt }, tree.branch, language);
  return {
    repo: top, path, branch: tree.branch, base: await resolveBase(top, path, tree.branch, savedBase),
    cwd: existingWorktreeCwd(cwd, top, path), leaseNonce: lease.leaseNonce, gitAdminDir: tree.gitDir, claimedAt: lease.createdAt,
  };
}

/**
 * The conversation starts on `moshi/<conversation id>`. Its lease follows the linked checkout
 * across branch changes so every task can continue in the same place.
 * `botId` gives a group member a worktree of its own (`moshi/<conversation id>-<bot id>`), so
 * members write at the same time without touching each other's files. `attempt` gives one of several
 * parallel attempts a worktree apart from the member's own (`…-a<attempt>`), so an attempt the user
 * does not pick never mixes into the member's later work.
 */
export async function ensureConversationWorktree(
  cwd: string,
  conversationId: string,
  root: string,
  botId?: string,
  attempt?: string,
  options: ConversationWorktreeOptions = {},
): Promise<ConversationWorktree & { created: boolean; included: number }> {
  root = resolve(root);
  const { language, savedBase, savedLeaseNonce } = options;
  const { top, common } = await conversationRepository(cwd, language);
  const owner = { conversationId, botId, attempt };
  const expectedLease = { ...owner, leaseNonce: savedLeaseNonce };
  const branch = conversationWorktreeBranch(conversationId, botId, attempt);
  const ref = `refs/heads/${branch}`;
  const short = branch.slice("moshi/".length);
  const name = basename(top);
  const hash = createHash("sha256").update(common).digest("hex");
  const plain = join(root, `${name}-${short}`);
  const scoped = join(root, `${name}-${hash.slice(0, 8)}-${short}`);
  const legacyScoped = join(root, `${name}-${hash.slice(0, 6)}-${short}`);
  const preferred = options.preferredPath ? resolve(options.preferredPath) : undefined;
  const realPreferred = preferred && real(preferred);
  const occupiedMessage = (path: string, head?: string): string => language === "en"
    ? `${path} already exists and belongs to a different worktree (current branch: ${head || "unknown"}).`
    : `${path} 已存在但不是这个对话的 worktree（当前分支 ${head || "未知"}）`;
  const ownershipError = (path: string, tree: LinkedWorktree, missing: boolean): WorktreeOwnershipError => {
    const legacy = missing && savedLeaseNonce === undefined && tree.head !== ref;
    const message = legacy ? occupiedMessage(path, tree.head) : language === "en"
      ? `Cannot verify ownership of ${path}. The moshi-lease is missing, invalid or does not match.`
      : `无法确认 ${path} 的归属，moshi-lease 缺失、无效或不匹配`;
    return new WorktreeOwnershipError(message, {
      path, currentBranch: tree.branch, expectedBranch: branch, canClaim: legacy && real(path) === realPreferred,
    });
  };
  const reused = async (path: string, tree: LinkedWorktree, lease?: WorktreeLease) => ({
    repo: top, path, branch: tree.branch, base: await resolveBase(top, path, tree.branch, savedBase),
    cwd: existingWorktreeCwd(cwd, top, path), created: false, included: 0,
    ...(lease && { leaseNonce: lease.leaseNonce, gitAdminDir: tree.gitDir }),
  });

  // Check the saved path and both historical naming schemes before looking up the original branch.
  // The source itself can be the conversation's linked checkout (including a subdirectory).
  const candidates = new Set([...(preferred ? [preferred] : []), scoped, legacyScoped, plain]);
  if (real(join(top, ".git")) !== common) candidates.add(top);
  let path = plain;
  let occupied: string | undefined;
  let conflict: WorktreeOwnershipError | undefined;
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const tree = await inspectWorktree(candidate);
    if (tree.linked && tree.owner === common) {
      const lease = await readLease(tree.gitDir);
      if (lease && matchesLease(lease, expectedLease)) return reused(candidate, tree, lease);
      if (candidate === top && real(candidate) !== realPreferred) continue;
      if (lease !== undefined || savedLeaseNonce !== undefined || tree.head !== ref) {
        conflict ??= ownershipError(candidate, tree, lease === undefined);
      }
    } else if (candidate === plain && tree.owner && tree.owner !== common) {
      path = scoped;
    } else if (candidate === scoped || candidate === legacyScoped || candidate === plain) {
      occupied ??= occupiedMessage(candidate, tree.head);
    }
  }
  if (conflict) throw conflict;

  // Only the strict registered-branch fallback may bootstrap an unsigned legacy worktree.
  const reuseRegistered = async ({ path, tree }: InspectedRegisteredBranch["validLinked"][number]) => {
    let lease = await readLease(tree.gitDir);
    if (lease === undefined && savedLeaseNonce === undefined) {
      if (isWithin(path, root) || real(path) === realPreferred) {
        lease = await issueLease(tree.gitDir, owner, branch, language);
      }
    } else if (!lease || !matchesLease(lease, expectedLease)) {
      throw ownershipError(path, tree, lease === undefined);
    }
    return reused(path, tree, lease);
  };
  const { listed, validLinked, mainCheckouts, lockedMissing, stale } = await inspectRegisteredBranch(top, common, branch);
  if (!listed) {
    throw new Error((language === "en" ? `Could not read registered Git worktrees for ${top}. Reuse or creation was stopped.` : `无法读取 ${top} 的 git worktree 登记列表，已停止复用或创建 worktree`));
  }
  if (mainCheckouts.length > 0) {
    throw new Error((language === "en" ? `Branch ${branch} is already checked out in the primary repository at ${mainCheckouts[0]}. An isolated worktree cannot be created.` : `分支 ${branch} 已在主仓库目录 ${mainCheckouts[0]} 检出，无法再创建独立 worktree`));
  }
  if (validLinked.length > 0) {
    const realTop = real(top);
    const pinned = validLinked.filter((item) => {
      const realPath = real(item.path);
      return realPath === realTop || (realPreferred !== undefined && realPath === realPreferred);
    });
    if (pinned.length === 1) return reuseRegistered(pinned[0]);
    if (pinned.length > 1) {
      throw new Error((language === "en" ? `Branch ${branch} is registered in multiple worktrees (${pinned.map((item) => item.path).join(", ")}). Select one before continuing.` : `分支 ${branch} 同时登记在多个 worktree 中，无法自动选择（${pinned.map((item) => item.path).join("、")}）`));
    }
    const inRoot = validLinked.filter((item) => isWithin(item.path, root));
    const external = validLinked.filter((item) => !inRoot.includes(item));
    if (inRoot.length === 1 && external.length === 0) return reuseRegistered(inRoot[0]);
    if (validLinked.length > 1) {
      throw new Error((language === "en" ? `Branch ${branch} is registered in multiple worktrees (${validLinked.map((item) => item.path).join(", ")}). Select one before continuing.` : `分支 ${branch} 同时登记在多个 worktree 中，无法自动选择（${validLinked.map((item) => item.path).join("、")}）`));
    }
    throw new Error((language === "en" ? `Branch ${branch} is in use by a worktree outside the workspace (${external[0].path}). Moshi will not take it over automatically.` : `分支 ${branch} 已被工作区外的 worktree 占用（${external[0].path}），Moshi 不会自动接管`));
  }
  if (lockedMissing.length > 0) {
    throw new Error((language === "en" ? `Branch ${branch} is registered to a locked worktree whose directory is missing (${lockedMissing[0]}). Check whether to run git worktree unlock or restore the directory before retrying.` : `分支 ${branch} 被已锁定且当前缺失的 worktree 登记占用（${lockedMissing[0]}），请先在仓库中确认解锁（git worktree unlock）或恢复目录后重试`));
  }
  if (stale.length > 0) {
    throw new Error((language === "en" ? `Branch ${branch} is still registered to a stale worktree (${stale[0]}). Run git worktree prune in the repository and retry.` : `分支 ${branch} 仍被已失效的 worktree 登记占用（${stale[0]}），请先在仓库中执行 git worktree prune 后重试`));
  }

  if (occupied) throw new Error(occupied);
  await mkdir(root, { recursive: true });
  const base = (await git(top, ["rev-parse", "HEAD"])).trim();
  // The branch outlives a worktree the user removed; picking it up again keeps the conversation's work.
  const added = await addWorktreeWithIncludes(top, path, branch, base, language, { common, owner });
  const inside = existingWorktreeCwd(cwd, top, path);
  return { repo: top, path, branch, base, cwd: inside, created: true, ...added };
}

/**
 * Directories under Moshi's worktree root that nothing refers to any more. Only listed: removing
 * one is the user's decision (B-19).
 */
export async function orphanWorktrees(root: string, referenced: ReadonlySet<string>): Promise<OrphanWorktree[]> {
  root = resolve(root);
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const referencedPaths = [...referenced];
  const isReferenced = (path: string): boolean => {
    const realPath = real(path);
    return referencedPaths.some((ref) => ref === path || real(ref) === realPath || isWithinRawOrReal(ref, path));
  };
  const result: OrphanWorktree[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const path = join(root, entry.name);
    if (isReferenced(path)) continue;
    const top = (await git(path, ["rev-parse", "--show-toplevel"]).catch(() => "")).trim();
    if (!top || real(top) !== real(path)) continue;
    const [dirty, branch, common] = await Promise.all([
      hasLocalWorktreeChanges(path).catch(() => true),
      git(path, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => ""),
      git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).catch(() => ""),
    ]);
    const repo = common.trim() ? dirname(common.trim()) : undefined;
    result.push({ path, ...(repo ? { repo } : {}), ...(branch.trim() ? { branch: branch.trim() } : {}), dirty });
  }
  return result;
}

async function hasLocalWorktreeChanges(path: string): Promise<boolean> {
  const status = await git(path, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]);
  return status.trim().length > 0;
}

/** Removes a clean worktree the user confirmed; its branch is kept. Refuses one with changes. */
export async function removeCleanWorktree(path: string, language?: Language): Promise<void> {
  path = resolve(path);
  const common = (await git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
  if (await hasLocalWorktreeChanges(path)) {
    throw new Error(language === "en" ? `${path} contains uncommitted changes or Git-ignored files and cannot be removed.` : `${path} 有未提交的改动或 Git 忽略的文件，Moshi 不会删除它`);
  }
  // Without --force git itself refuses a worktree with changes, a second guard.
  await git(dirname(common), ["worktree", "remove", path]);
}

/** True when `cwd` is inside a git repository, so it can get worktrees. */
export function isGitRepository(cwd: string): Promise<boolean> {
  return git(cwd, ["rev-parse", "--show-toplevel"]).then(() => true, () => false);
}

/** Six letters or digits of an attempt group's id, for a branch name. */
export function attemptShortId(group: string): string {
  return group.replace(/[^a-zA-Z0-9]/gu, "").slice(-6);
}

/**
 * Commits everything an attempt left in its worktree, on its own branch, so the branch carries the
 * attempt and an attempt the user did not pick is clean enough to clean up. The repository's hooks
 * do not run (Moshi committing its own branch is not the user committing). Returns the new commit,
 * or undefined when there was nothing to commit.
 */
export async function commitAttempt(
  worktree: ExecutionWorktree & Pick<ConversationWorktree, "leaseNonce" | "gitAdminDir">,
  message: string,
  language?: Language,
): Promise<string | undefined> {
  if (!worktree.path) return undefined;
  // A folder that is no longer a worktree would let `add -A` and `commit` reach a repository around it.
  const top = (await git(worktree.path, ["rev-parse", "--show-toplevel"]).catch(() => "")).trim();
  if (!top || real(top) !== real(worktree.path)) throw new Error((language === "en" ? `${worktree.path} is no longer this attempt's worktree. Nothing was committed.` : `${worktree.path} 已经不是这份尝试的 worktree，没有提交`));
  const status = await git(worktree.path, ["status", "--porcelain", "--untracked-files=all"]);
  let initialBranch: string | undefined;
  let head: string | undefined;
  if (worktree.leaseNonce !== undefined) {
    const tree = await inspectWorktree(worktree.path);
    const lease = tree.linked ? await readLease(tree.gitDir) : undefined;
    if (!lease || lease.leaseNonce !== worktree.leaseNonce || (worktree.gitAdminDir && tree.gitDir !== worktree.gitAdminDir)) {
      throw new Error(language === "en"
        ? `The moshi-lease for ${worktree.path} no longer matches. Nothing was staged or committed.`
        : `${worktree.path} 的 moshi-lease 已失效，没有暂存或提交`);
    }
    // A resumed execution may already have synchronized its branch to the new checkout.
    if (lease.attempt) initialBranch = lease.initialBranch;
    head = tree.head;
  } else if (worktree.branch && worktree.branch !== "HEAD") {
    head = (await git(worktree.path, ["symbolic-ref", "--quiet", "HEAD"]).catch(() => "")).trim();
  }
  const changed = [initialBranch, worktree.branch].find((branch) => branch && branch !== "HEAD" && head !== `refs/heads/${branch}`);
  if (changed) {
    throw new Error(language === "en"
      ? `Attempt branch changed (expected ${changed}, current ${head || "detached HEAD"}). Nothing was staged or committed.`
      : `尝试的分支已切换（预期 ${changed}，当前 ${head || "detached HEAD"}），没有暂存或提交`);
  }
  if (!status.trim()) return undefined;
  await git(worktree.path, ["add", "-A"]);
  // A repository without a configured identity still gets the commit, under Moshi's name.
  const named = (await git(worktree.path, ["config", "user.email"]).catch(() => "")).trim();
  await git(worktree.path, [...(named ? [] : ["-c", "user.name=Moshi Hub", "-c", "user.email=moshi-hub@localhost"]), "commit", "-q", "--no-verify", "-m", message]);
  return (await git(worktree.path, ["rev-parse", "HEAD"])).trim();
}

/** The worktree's changes since it was created, as a diff of at most `limit` characters. */
export async function worktreeDiff(worktree: ExecutionWorktree, limit: number, language?: Language): Promise<string> {
  if (!worktree.path || !worktree.base) return "";
  const diff = await git(worktree.path, ["diff", worktree.base]).catch(() => "");
  return diff.length > limit ? (language === "en" ? `${diff.slice(0, limit)}\n… (truncated diff, ${diff.length} characters total)` : `${diff.slice(0, limit)}\n…（diff 共 ${diff.length} 字，后面省略）`) : diff;
}

/** What changed in a worktree since it was created: commits, edits and new files. */
export async function worktreeSummary(worktree: ExecutionWorktree, language?: Language): Promise<string> {
  if (!worktree.path || !worktree.base) return "";
  const [log, diff, status] = await Promise.all([
    git(worktree.path, ["log", "--oneline", `${worktree.base}..HEAD`]).catch(() => ""),
    git(worktree.path, ["diff", "--stat", worktree.base]).catch(() => ""),
    git(worktree.path, ["status", "--porcelain", "--untracked-files=all"]).catch(() => ""),
  ]);
  const untracked = status.split("\n").filter((line) => line.startsWith("??")).map((line) => line.slice(3));
  const parts = [
    (language === "en" ? `Isolated worktree: \`${worktree.path}\` (branch \`${worktree.branch}\`, based on ${worktree.base.slice(0, 7)})` : `独立 worktree：\`${worktree.path}\`（分支 \`${worktree.branch}\`，基于 ${worktree.base.slice(0, 7)}）`),
    log.trim() ? (language === "en" ? `New commits:\n${log.trim().split("\n").slice(0, 20).join("\n")}` : `新提交：\n${log.trim().split("\n").slice(0, 20).join("\n")}`) : "",
    // trimEnd only: `--stat` lines start with a space that keeps the columns aligned.
    diff.trim() ? (language === "en" ? `Changes since the base commit:\n\`\`\`\n${diff.trimEnd().split("\n").slice(-30).join("\n")}\n\`\`\`` : `相对起点的改动：\n\`\`\`\n${diff.trimEnd().split("\n").slice(-30).join("\n")}\n\`\`\``) : (language === "en" ? "No changes to tracked files." : "没有已跟踪文件的改动。"),
    untracked.length ? (language === "en" ? `Untracked files: ${untracked.slice(0, 20).join(", ")}${untracked.length > 20 ? ` (${untracked.length} total)` : ""}` : `未跟踪的新文件：${untracked.slice(0, 20).join("、")}${untracked.length > 20 ? ` 等 ${untracked.length} 个` : ""}`) : "",
    (language === "en" ? "You can decide whether to merge or delete this branch." : "合并或删除这个分支需要你自己决定，Moshi 不会自动处理。"),
  ];
  return parts.filter(Boolean).join("\n");
}
