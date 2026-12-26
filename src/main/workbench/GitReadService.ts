import type {
  HostRecord,
  ReadRemoteGitDiffInput,
  RemoteGitCommit,
  RemoteGitCommitFile,
  RemoteGitCommitContent,
  RemoteGitDiff,
  RemoteGitStatus,
} from "../../shared/contracts";
import { hostConnectionKey } from "../../shared/session-keeper";
import type { RemoteCommandRunner } from "../remote";
import { isAbsoluteGitPath, isRepositoryRelativeGitPath } from "./git-path";

export const REMOTE_GIT_DIFF_LIMIT_BYTES = 4 * 1024 * 1024;
export const REMOTE_GIT_HISTORY_PAGE_SIZE = 200;
const HISTORY_CONTEXT_TTL = 5 * 60_000;
const HISTORY_CONTEXT_COUNT = 12;
const HISTORY_CONTEXT_MAX_BYTES = 512 * 1024;

type WorktreeStatus = Omit<RemoteGitStatus, "directory" | "commits" | "hasMoreCommits" | "historyRef">;
interface HistoryContext {
  generation: number;
  historyRef?: string;
  checkout?: string;
  cached?: { expires: number; status: WorktreeStatus };
}

const DISCOVER_REPOSITORY_SCRIPT = String.raw`
directory=$1
if [ -z "$directory" ]; then directory=$HOME; fi
if ! cd "$directory" 2>/dev/null; then
  printf 'ERROR\tNOT_DIRECTORY\n'
  exit 0
fi
resolved=$(pwd -P)
case "$OSTYPE" in
  msys*|cygwin*) resolved=$(cygpath -am -- "$resolved") || exit 1 ;;
esac
if ! command -v git >/dev/null 2>&1; then
  printf 'ERROR\tGIT_FAILED\t'
  printf '%s' 'git not found' | base64 | tr -d '\r\n'
  printf '\n'
  exit 0
fi
if root=$(LC_ALL=C git rev-parse --show-toplevel 2>/dev/null); then
  printf 'OK\t'
  printf '%s' "$resolved" | base64 | tr -d '\r\n'
  printf '\t'
  printf '%s' "$root" | base64 | tr -d '\r\n'
  printf '\n'
else
  err=$(LC_ALL=C git rev-parse --show-toplevel 2>&1 >/dev/null || true)
  case "$err" in
    *"not a git repository"*)
      printf 'NONE\t'
      printf '%s' "$resolved" | base64 | tr -d '\r\n'
      printf '\n'
      ;;
    *)
      printf 'ERROR\tGIT_FAILED\t'
      printf '%s' "$err" | base64 | tr -d '\r\n'
      printf '\n'
      ;;
  esac
fi
`;

const BRANCH_SCRIPT = String.raw`
root=$1
head=$(git -C "$root" rev-parse --verify HEAD 2>/dev/null || true)
if branch=$(git -C "$root" symbolic-ref --quiet --short HEAD 2>/dev/null); then
  printf 'BRANCH\t'
  printf '%s' "$branch" | base64 | tr -d '\r\n'
  printf '\t'
  printf '%s' "$head" | base64 | tr -d '\r\n'
  printf '\n'
else
  revision=$(git -C "$root" rev-parse --short HEAD 2>/dev/null || true)
  printf 'DETACHED\t'
  printf '%s' "$revision" | base64 | tr -d '\r\n'
  printf '\t'
  printf '%s' "$head" | base64 | tr -d '\r\n'
  printf '\n'
fi
`;

const LOG_SCRIPT = String.raw`
root=$1
offset=$2
limit=$3
ref=$4
snapshot() {
  head=$(git -C "$root" rev-parse --verify HEAD 2>/dev/null || true)
  branch=$(git -C "$root" symbolic-ref --quiet --short HEAD 2>/dev/null || true)
  tip=
  if [ -n "$ref" ]; then
    tip=$(git -C "$root" show-ref --verify --hash "$ref" 2>/dev/null) || return 1
  fi
  printf 'CHECKOUT\t%s\t%s\t%s' "$head" "$branch" "$tip"
}
if ! before=$(snapshot); then
  printf 'MISSING_REF\n'
  exit 0
fi
printf '%s\n' "$before"
if [ -n "$ref" ]; then
  git -C "$root" log "$ref" --topo-order --skip "$offset" -n "$limit" --date=iso-strict '--format=%H%x1f%h%x1f%P%x1f%an%x1f%aI%x1f%D%x1f%s%x1e' 2>/dev/null || true
else
  git -C "$root" log --all --topo-order --skip "$offset" -n "$limit" --date=iso-strict '--format=%H%x1f%h%x1f%P%x1f%an%x1f%aI%x1f%D%x1f%s%x1e' 2>/dev/null || true
fi
if [ "$before" != "$(snapshot)" ]; then printf '\nCHANGED_HEAD\n'; fi
`;

const DIFF_SCRIPT = String.raw`
export GIT_LITERAL_PATHSPECS=1
root=$1
path=$2
revision=$3
limit=$4
base_revision=$5
original_path=$6
scope=$7
if [ -z "$original_path" ]; then original_path=$path; fi
{
  if [ -n "$revision" ]; then
    if [ -n "$base_revision" ]; then
      base=$base_revision
    elif base=$(git -C "$root" rev-parse --verify "$revision^1" 2>/dev/null); then
      :
    else
      base=$(git -C "$root" hash-object -t tree /dev/null)
    fi
    git -c core.quotePath=false -C "$root" --no-pager diff -M --no-ext-diff --no-color "$base" "$revision" -- "$original_path" "$path" 2>/dev/null || true
  elif [ "$scope" = staged ]; then
    git -c core.quotePath=false -C "$root" --no-pager diff -M --cached --no-ext-diff --no-color -- "$original_path" "$path"
  elif [ "$scope" = unstaged ]; then
    git -c core.quotePath=false -C "$root" --no-pager diff -M --no-ext-diff --no-color -- "$original_path" "$path"
  elif [ "$scope" = untracked ]; then
    git -c core.quotePath=false -C "$root" --no-pager diff --no-ext-diff --no-color --no-index -- /dev/null "$path" 2>/dev/null || true
  elif git -C "$root" ls-files --error-unmatch -- "$path" >/dev/null 2>&1; then
    if git -C "$root" rev-parse --verify HEAD >/dev/null 2>&1; then
      git -c core.quotePath=false -C "$root" --no-pager diff --no-ext-diff --no-color HEAD -- "$path" 2>/dev/null || true
    else
      git -c core.quotePath=false -C "$root" --no-pager diff --no-ext-diff --no-color --cached -- "$path" 2>/dev/null || true
    fi
  else
    git -c core.quotePath=false -C "$root" --no-pager diff --no-ext-diff --no-color --no-index -- /dev/null "$path" 2>/dev/null || true
  fi
} | head -c "$limit"
exit 0
`;

const COMMIT_SCRIPT = String.raw`
root=$1
revision=$2
limit=$3
git -C "$root" --no-pager show --no-ext-diff --no-color --format=fuller --no-patch "$revision" 2>/dev/null | head -c "$limit"
exit 0
`;

const COMMIT_FILES_SCRIPT = String.raw`
root=$1
revision=$2
if base=$(git -C "$root" rev-parse --verify "$revision^1" 2>/dev/null); then
  git -C "$root" --no-pager diff --name-status -z -M "$base" "$revision" -- 2>/dev/null || true
else
  empty=$(git -C "$root" hash-object -t tree /dev/null)
  git -C "$root" --no-pager diff --name-status -z -M "$empty" "$revision" -- 2>/dev/null || true
fi
exit 0
`;

const COMMIT_NUMSTAT_SCRIPT = COMMIT_FILES_SCRIPT.replaceAll("--name-status", "--numstat");

export class GitReadService {
  // Both renderers replace the whole status when appending commits. Only a
  // continuation may reuse its worktree context. Offset zero always refreshes.
  private readonly contexts = new Map<string, HistoryContext>();
  private generation = 0;

  constructor(private readonly runner: RemoteCommandRunner) {}

  async inspect(host: HostRecord, directory: string, historyOffset = 0, historyRef?: string): Promise<RemoteGitStatus> {
    const safeDirectory = requiredRemotePath(directory, "Git directory");
    if (!Number.isSafeInteger(historyOffset) || historyOffset < 0) {
      throw new Error("Invalid Git history offset");
    }
    // Discovery itself can finish out of order for two paths in the same repository.
    const generation = ++this.generation;
    const discovery = await this.runner.run(
      host,
      ["sh", "-c", DISCOVER_REPOSITORY_SCRIPT, "moshi-hub-git", safeDirectory],
      { timeoutMs: 20_000 },
    );
    const parsed = parseRepositoryDiscovery(discovery.stdout);
    if (!parsed.repositoryPath) {
      return {
        directory: parsed.directory,
        detached: false,
        changes: [],
        commits: [],
        hasMoreCommits: false,
      };
    }

    const root = parsed.repositoryPath;
    const key = JSON.stringify([hostConnectionKey(host), host.updatedAt, root]);
    const context = this.contexts.get(key);
    const changed = () => new Error("Git 分支或提交已变化，请刷新历史记录。");
    const readPage = async () => {
      const log = await this.runner.run(
        host,
        ["sh", "-c", LOG_SCRIPT, "moshi-hub-git-log", root, String(historyOffset),
          String(REMOTE_GIT_HISTORY_PAGE_SIZE + 1), historyRef ?? ""],
        { timeoutMs: 20_000 },
      );
      if (log.stdout.trim() === "MISSING_REF") throw new Error("选定的 Git 分支已不存在，请刷新分支列表。");
      if (log.stdout.endsWith("\nCHANGED_HEAD\n")) throw changed();
      const header = /^CHECKOUT\t([^\t\n]*)\t([^\t\n]*)\t([^\t\n]*)\n/u.exec(log.stdout);
      if (historyOffset > 0) {
        if (this.contexts.get(key) !== context || (context && context.generation > generation)) throw changed();
        if (context?.checkout && context.historyRef === historyRef && context.checkout !== header?.[0]) throw changed();
      }
      const history = parseGitLog(header ? log.stdout.slice(header[0].length) : log.stdout);
      return {
        check(status: WorktreeStatus): void {
          if (header && (header[1] !== (status.headHash ?? "") || header[2] !== (status.detached ? "" : status.branch ?? ""))) throw changed();
        },
        checkout: header?.[0],
        page: {
          commits: history.slice(0, REMOTE_GIT_HISTORY_PAGE_SIZE),
          hasMoreCommits: history.length > REMOTE_GIT_HISTORY_PAGE_SIZE,
        },
      };
    };
    const cached = context?.cached;
    if (historyOffset > 0 && cached && cached.expires > Date.now() && historyRef === context?.historyRef) {
      const log = await readPage();
      log.check(cached.status);
      return {
        directory: parsed.directory,
        ...cached.status,
        ...(historyRef ? { historyRef } : {}),
        ...log.page,
      };
    }
    // Reserve the cache entry before reading. A late read, an evicted entry, or
    // a continuation on a cold cache cannot publish over a newer first page.
    const refresh: HistoryContext = { generation, historyRef };
    if (historyOffset === 0 && (!context || generation > context.generation)) {
      this.contexts.delete(key);
      this.contexts.set(key, refresh);
      if (this.contexts.size > HISTORY_CONTEXT_COUNT) this.contexts.delete(this.contexts.keys().next().value!);
    }
    const readRefs = () => this.runner.run(host,
      ["git", "-C", root, "for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"],
      { timeoutMs: 20_000 });
    const readRest = () => Promise.all([
      this.runner.run(
        host,
        ["sh", "-c", BRANCH_SCRIPT, "moshi-hub-git-branch", root],
        { timeoutMs: 20_000 },
      ),
      this.runner.run(
        host,
        ["git", "-C", root, "status", "--porcelain=v1", "-z", "--untracked-files=normal"],
        { timeoutMs: 20_000 },
      ),
      readPage(),
    ]);
    const branchList = (refs: { stdout: string }) => refs.stdout.split("\n").map((ref) => ref.trim())
      .filter((ref) => /^refs\/(?:heads|remotes)\/[^\s\u0000]+$/u.test(ref) && !ref.endsWith("/HEAD"));
    let branches: string[];
    let rest: Awaited<ReturnType<typeof readRest>>;
    if (historyRef) {
      // A chosen branch is checked against the branch list before its log is read.
      branches = branchList(await readRefs());
      if (!branches.includes(historyRef)) throw new Error("选定的 Git 分支已不存在，请刷新分支列表。");
      rest = await readRest();
    } else {
      // Without one nothing waits on the branch list: all four reads go out together.
      const [refs, others] = await Promise.all([readRefs(), readRest()]);
      branches = branchList(refs);
      rest = others;
    }
    const [branchResult, statusResult, log] = rest;
    const branch = parseBranch(branchResult.stdout);
    const status = {
      repositoryPath: root,
      ...(branch.name ? { branch: branch.name } : {}),
      branches,
      ...(branch.headHash ? { headHash: branch.headHash } : {}),
      detached: branch.detached,
      changes: parseGitStatus(statusResult.stdout),
    };
    log.check(status);
    if (this.contexts.get(key) === refresh) {
      // Keep the small checkout identity even when the worktree data is too
      // large or too old to reuse. A refresh of that data must not cross HEAD.
      refresh.checkout = log.checkout;
      if (Buffer.byteLength(statusResult.stdout) + branches.reduce((sum, ref) => sum + Buffer.byteLength(ref), 0)
        <= HISTORY_CONTEXT_MAX_BYTES) {
        refresh.cached = { status, expires: Date.now() + HISTORY_CONTEXT_TTL };
      }
    }
    return { directory: parsed.directory, ...status, ...(historyRef ? { historyRef } : {}), ...log.page };
  }

  async diff(
    host: HostRecord,
    repositoryPath: string,
    path: string,
    revision?: string,
    options: { baseRevision?: string; originalPath?: string; scope?: ReadRemoteGitDiffInput["scope"] } = {},
  ): Promise<RemoteGitDiff> {
    const root = requiredAbsolutePath(repositoryPath, "Git repository path");
    const relativePath = requiredRepositoryRelativePath(root, path);
    const safeRevision = revision ? requiredGitRevision(revision) : undefined;
    const baseRevision = options.baseRevision ? requiredGitRevision(options.baseRevision) : "";
    const originalPath = options.originalPath ? requiredRepositoryRelativePath(root, options.originalPath) : relativePath;
    const requestedBytes = REMOTE_GIT_DIFF_LIMIT_BYTES + 1;
    const result = await this.runner.run(
      host,
      [
        "sh",
        "-c",
        DIFF_SCRIPT,
        "moshi-hub-git-diff",
        root,
        relativePath,
        safeRevision ?? "",
        String(requestedBytes),
        baseRevision,
        originalPath,
        ...(options.scope ? [options.scope] : []),
      ],
      { timeoutMs: 30_000 },
    );
    const bytes = Buffer.from(result.stdout, "utf8");
    const truncated = bytes.byteLength > REMOTE_GIT_DIFF_LIMIT_BYTES;
    return {
      repositoryPath: root,
      path: relativePath,
      ...(safeRevision ? { revision: safeRevision } : {}),
      ...(options.scope ? { scope: options.scope } : {}),
      content: bytes.subarray(0, REMOTE_GIT_DIFF_LIMIT_BYTES).toString("utf8"),
      truncated,
      limitBytes: REMOTE_GIT_DIFF_LIMIT_BYTES,
    };
  }

  async commit(
    host: HostRecord,
    repositoryPath: string,
    revision: string,
  ): Promise<RemoteGitCommitContent> {
    const root = requiredAbsolutePath(repositoryPath, "Git repository path");
    const safeRevision = requiredGitRevision(revision);
    const requestedBytes = REMOTE_GIT_DIFF_LIMIT_BYTES + 1;
    const [detailsResult, filesResult, statsResult] = await Promise.all([
      this.runner.run(
        host,
        ["sh", "-c", COMMIT_SCRIPT, "moshi-hub-git-commit", root, safeRevision, String(requestedBytes)],
        { timeoutMs: 30_000 },
      ),
      this.runner.run(
        host,
        ["sh", "-c", COMMIT_FILES_SCRIPT, "moshi-hub-git-commit-files", root, safeRevision],
        { timeoutMs: 30_000 },
      ),
      this.runner.run(host,
        ["sh", "-c", COMMIT_NUMSTAT_SCRIPT, "moshi-hub-git-commit-numstat", root, safeRevision],
        { timeoutMs: 30_000 },
      ),
    ]);
    const bytes = Buffer.from(detailsResult.stdout, "utf8");
    const truncated = bytes.byteLength > REMOTE_GIT_DIFF_LIMIT_BYTES;
    return {
      repositoryPath: root,
      revision: safeRevision,
      content: bytes.subarray(0, REMOTE_GIT_DIFF_LIMIT_BYTES).toString("utf8"),
      files: mergeGitNumstat(parseGitCommitFiles(filesResult.stdout), statsResult.stdout),
      truncated,
      limitBytes: REMOTE_GIT_DIFF_LIMIT_BYTES,
    };
  }
}

export function parseRepositoryDiscovery(source: string): {
  directory: string;
  repositoryPath?: string;
} {
  const [status, encodedDirectory, encodedRoot] = source.trimEnd().split("\t");
  if (status === "ERROR") {
    if (encodedDirectory === "GIT_FAILED") {
      const detail = encodedRoot ? decodeBase64Text(encodedRoot, "Git discovery error").trim() : "";
      throw new Error(detail ? `Git discovery failed: ${detail}` : "Git discovery failed");
    }
    throw new Error("Git directory does not exist or is not accessible");
  }
  if ((status !== "OK" && status !== "NONE") || !encodedDirectory) {
    throw new Error("Git discovery returned an invalid response");
  }
  const directory = decodeBase64Text(encodedDirectory, "Git directory");
  if (!isAbsoluteGitPath(directory)) throw new Error("Git discovery returned a relative directory");
  if (status === "NONE") return { directory };
  if (!encodedRoot) throw new Error("Git discovery did not return a repository path");
  const repositoryPath = decodeBase64Text(encodedRoot, "Git repository path");
  if (!isAbsoluteGitPath(repositoryPath)) throw new Error("Git repository path is relative");
  return { directory, repositoryPath };
}

export function parseGitStatus(source: string): RemoteGitStatus["changes"] {
  if (!source) return [];
  const records = source.split("\0");
  const changes: RemoteGitStatus["changes"] = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (!record) continue;
    if (record.length < 4 || record[2] !== " ") throw new Error("Git status returned an invalid record");
    const indexStatus = record[0];
    const worktreeStatus = record[1];
    const path = record.slice(3);
    if (!path) throw new Error("Git status returned an empty path");
    const renamed = indexStatus === "R" || indexStatus === "C" || worktreeStatus === "R" || worktreeStatus === "C";
    const originalPath = renamed ? records[index += 1] : undefined;
    if (renamed && !originalPath) throw new Error("Git status rename is missing its original path");
    changes.push({
      path,
      ...(originalPath ? { originalPath } : {}),
      indexStatus,
      worktreeStatus,
    });
  }
  return changes;
}

export function parseGitLog(source: string): RemoteGitCommit[] {
  if (!source) return [];
  return source
    .split("\x1e")
    .map((record) => record.replace(/^\n+/u, "").trimEnd())
    .filter(Boolean)
    .map((record) => {
      const [hash, shortHash, parents, authorName, authoredAt, refs, ...subjectParts] = record.split("\x1f");
      const subject = subjectParts.join("\x1f");
      // The subject field must exist but may be empty: `git commit
      // --allow-empty-message` is valid and must not break the whole history.
      if (!hash || !shortHash || parents === undefined || !authorName || !authoredAt || refs === undefined || subjectParts.length === 0) {
        throw new Error("Git log returned an invalid record");
      }
      return {
        hash,
        shortHash,
        parentHashes: parents ? parents.split(" ").filter(Boolean) : [],
        authorName,
        authoredAt,
        refs: refs ? refs.split(", ").map((ref) => ref.trim()).filter(Boolean) : [],
        subject,
      };
    });
}

export function parseGitCommitFiles(source: string): RemoteGitCommitFile[] {
  if (!source) return [];
  const fields = source.split("\0");
  const files: RemoteGitCommitFile[] = [];
  for (let index = 0; index < fields.length;) {
    const status = fields[index++];
    if (!status) continue;
    if (!/^[ACDMRTUXB][0-9]*$/u.test(status)) {
      throw new Error("Git commit files returned an invalid status");
    }
    if (status.startsWith("R") || status.startsWith("C")) {
      const originalPath = fields[index++];
      const path = fields[index++];
      if (!originalPath || !path) throw new Error("Git commit rename is missing a path");
      files.push({ path, originalPath, status: status[0] });
      continue;
    }
    const path = fields[index++];
    if (!path) throw new Error("Git commit file is missing a path");
    files.push({ path, status: status[0] });
  }
  return files;
}

/** Parse NUL-delimited numstat, including its special empty-path rename record.
 * Paths may themselves contain tabs or newlines; only the first two tabs are separators. */
export function mergeGitNumstat(files: RemoteGitCommitFile[], source: string): RemoteGitCommitFile[] {
  const stats = new Map<string, Pick<RemoteGitCommitFile, "additions" | "deletions" | "isBinary">>();
  const records = source.split("\0");
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!record) continue;
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/u.exec(record);
    if (!match) throw new Error("Git numstat returned an invalid record");
    let path = match[3];
    if (!path) {
      const originalPath = records[++i];
      path = records[++i];
      if (!originalPath || !path) throw new Error("Git numstat rename is missing a path");
    }
    const isBinary = match[1] === "-" || match[2] === "-";
    stats.set(path, isBinary ? { isBinary: true } : { additions: Number(match[1]), deletions: Number(match[2]), isBinary: false });
  }
  return files.map(file => ({ ...file, ...stats.get(file.path) }));
}

export function parseBranch(source: string): { name?: string; detached: boolean; headHash?: string } {
  const [status, encodedName, encodedHead] = source.trimEnd().split("\t");
  if ((status !== "BRANCH" && status !== "DETACHED") || encodedName === undefined) {
    throw new Error("Git branch returned an invalid response");
  }
  const name = encodedName ? decodeBase64Text(encodedName, "Git branch") : undefined;
  let headHash: string | undefined;
  if (encodedHead) {
    try {
      const decoded = decodeBase64Text(encodedHead, "Git HEAD");
      if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(decoded)) headHash = decoded;
    } catch { /* Missing or malformed HEAD must not prevent status inspection. */ }
  }
  return { ...(name ? { name } : {}), ...(headHash ? { headHash } : {}), detached: status === "DETACHED" };
}

function requiredRemotePath(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 4_096 || /[\0\r\n]/u.test(value)) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

function requiredAbsolutePath(value: unknown, label: string): string {
  const path = requiredRemotePath(value, label);
  if (!isAbsoluteGitPath(path)) throw new Error(`${label} must be absolute`);
  return path;
}

function requiredRepositoryRelativePath(root: string, value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 4096 || value.includes("\0")) throw new Error("Invalid Git file path");
  if (!isRepositoryRelativeGitPath(root, value)) {
    throw new Error("Git file path must stay inside the repository");
  }
  return value;
}

function requiredGitRevision(value: unknown): string {
  if (typeof value !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(value)) {
    throw new Error("Git revision must be a full commit hash");
  }
  return value;
}

function decodeBase64Text(value: string, label: string): string {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)) {
    throw new Error(`${label} is not valid base64`);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(value, "base64"));
}
