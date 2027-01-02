import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { checkpointChannels } from "../../shared/checkpoints";
import type { HostRecord } from "../../shared/contracts";
import type { RemoteCommandRunner } from "../remote";
import { HostCommandRunner, outputExcerpt, succeededOrCut } from "../workbench/git-actions/host-command";
import { startInWorktree } from "../worktrees/worktree-guard";
import { writeMobileFile } from "./mobile-persistence";
import { serializeWorkspaceMutation, workspaceForwarder, type RustCoreForwarder } from "../shell/ipc-routing-table";

const DIFF_BYTES = 128 * 1024;
const SESSION_LIMIT = 50;
const HISTORY_LIMIT = 500;
const SAFETY_LABEL = "回滚前自动备份";
const treeId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const gitEnvironment = ["env", "-u", "GIT_DIR", "-u", "GIT_WORK_TREE", "-u", "GIT_COMMON_DIR",
  "-u", "GIT_INDEX_FILE", "-u", "GIT_NAMESPACE", "-u", "GIT_OBJECT_DIRECTORY", "-u", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "LC_ALL=C", "GIT_OPTIONAL_LOCKS=0"];
const gitCommand = ["git", "-c", "core.splitIndex=false", "-c", "core.fsmonitor=false",
  "-c", "core.sparseCheckout=false", "-c", "submodule.recurse=false"];
const diffOptions = ["--no-renames", "--no-ext-diff", "--no-textconv", "--no-color"];
// Keep the host protocol in sync with elo-workspace/src/checkpoints.rs.
const workspaceIdentity = String.raw`
set -eu
umask 077
candidate=$1
legacy=$2
shift 2
"$@" rev-parse --show-toplevel
admin=$("$@" rev-parse --absolute-git-dir)
file="$admin/moshi-workspace-id"
fail() { echo "Cannot verify checkpoint workspace identity" >&2; exit 1; }
[ ! -L "$file" ] || fail
if [ -n "$candidate" ] && [ ! -e "$file" ]; then
  tmp=$(mktemp "$file.XXXXXXXX")
  trap 'rm -f "$tmp"' EXIT
  printf '%s\n' "$candidate" > "$tmp"
  # The first writer wins. mv covers filesystems without hard links.
  ln "$tmp" "$file" 2>/dev/null || [ -e "$file" ] || mv -n "$tmp" "$file"
  rm -f "$tmp"
  trap - EXIT
fi
id=
if [ -e "$file" ]; then
  [ -f "$file" ] || fail
  id=$(cat "$file")
  [[ "$id" =~ ^[0-9a-f-]{36}$ ]] || fail
elif [ -n "$candidate" ]; then
  fail
fi
mtime=main
marker="$admin/commondir"
# Only linked worktrees have commondir, written once when Git creates them.
if [ "$legacy" = yes ] && [ -e "$marker" ]; then
  mtime=$(stat -c %Y "$marker" 2>/dev/null || stat -f %m "$marker") || fail
  [[ "$mtime" =~ ^[0-9]+$ ]] || fail
fi
printf '%s\n%s\n' "$id" "$mtime"
`;
const shadowIndex = String.raw`
set -eu
tmp=$(mktemp -d /tmp/moshi-checkpoint.XXXXXXXX)
trap 'rm -rf -- "$tmp"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
`;

// Newly staged paths may match an ignore rule but are still tracked.
const captureTree = shadowIndex + String.raw`
"$@" ls-files --cached --deduplicate -z >"$tmp/tracked"
export GIT_INDEX_FILE="$tmp/index"
if head=$("$@" rev-parse --verify -q HEAD); then
  "$@" read-tree --no-sparse-checkout "$head"
else
  head=$("$@" hash-object -w -t tree --stdin </dev/null)
  "$@" read-tree --empty
fi
"$@" update-index --add --remove --replace -z --stdin <"$tmp/tracked"
"$@" add -A
tree=$("$@" write-tree)
printf '%s\n' "$tree"
"$@" symbolic-ref --quiet --short HEAD || printf '\n'
"$@" diff --shortstat --no-renames --no-ext-diff --no-textconv "$head" "$tree" --
`;

// Checkpoint refs must live outside the project's ref namespace. A mirror of
// the project otherwise includes snapshots of uncommitted and untracked files.
const pinTree = String.raw`
set -eu -o pipefail
umask 077
store=$1; ref=$2; tree=$3; format=$4; shift 4
if [ ! -f "$store/HEAD" ]; then
  "$@" init -q --bare --template= --object-format="$format" "$store"
fi
if [ "$("$@" --git-dir="$store" rev-parse -q --verify "$ref")" != "$tree" ]; then
  # Transfer only objects absent from the independent backup. Submodule
  # entries point into other repositories and don't belong to this pack.
  { printf '%s\n' "$tree"; "$@" ls-tree -rt "$tree" | awk '$2 != "commit" {print $3}'; } |
    "$@" --git-dir="$store" cat-file --batch-check='%(objectname) %(objecttype)' |
    awk '$2 == "missing" {print $1}' |
    "$@" pack-objects --quiet --stdout |
    "$@" --git-dir="$store" unpack-objects -q
  "$@" --git-dir="$store" update-ref --no-deref "$ref" "$tree" ""
fi
# Older snapshots may still have a ref in the project. Remove it only after
# the backup ref and all its objects are durable.
if [ "$("$@" rev-parse -q --verify "$ref")" = "$tree" ]; then
  "$@" update-ref --no-deref -d "$ref" "$tree"
fi
`;

// The two-tree checkout removes dropped paths and updates changed files in one
// operation. Git may overwrite ignored files at paths added by the target.
const restoreTree = shadowIndex + String.raw`
current=$1; target=$2; shift 2
export GIT_INDEX_FILE="$tmp/index"
"$@" read-tree --no-sparse-checkout "$current"
"$@" update-index --refresh
"$@" diff --name-only --no-renames --diff-filter=A -z "$current" "$target" -- >"$tmp/additions"
protected_path() { printf '%s\n' 'Restore would overwrite a file outside the current checkpoint.' >&2; exit 1; }
while IFS= read -r -d '' path; do
  parent=$path
  while [[ $parent == */* ]]; do
    parent=${"${parent%/*}"}
    if [[ -L $parent || ( -e $parent && ! -d $parent ) ]]; then
      # A tracked file or symlink may be replaced with a directory.
      "$@" --literal-pathspecs ls-files --error-unmatch -- "$parent" >/dev/null 2>&1 || protected_path
      continue 2
    fi
  done
  if [[ -L $path || ( -e $path && ! -d $path ) ]]; then
    # Even with an empty exact Git pathspec, another spelling may name this
    # file on a case-insensitive or normalization-insensitive filesystem.
    protected_path
  elif [[ -d $path ]]; then
    "$@" ls-files --others --directory -z >"$tmp/untracked"
    while IFS= read -r -d '' other; do
      other=${"${other%/}"}
      while [[ $other != "${"${other%/*}"}" ]]; do
        if [[ $path -ef $other ]]; then protected_path; fi
        other=${"${other%/*}"}
      done
      if [[ $path -ef $other ]]; then protected_path; fi
    done <"$tmp/untracked"
  fi
done <"$tmp/additions"
"$@" read-tree --no-sparse-checkout --no-recurse-submodules -m -u "$current" "$target"
`;

export interface MobileCheckpoint {
  id: string;
  sessionId: string;
  hostId: string;
  directory: string;
  repositoryRoot: string;
  workspaceId?: string;
  label: string;
  createdAt: number;
  treeHash: string;
  branch: string;
  summary: string;
}

type CheckpointTarget = Pick<MobileCheckpoint, "sessionId" | "hostId" | "directory" | "repositoryRoot" | "workspaceId">;
type TreeSnapshot = Pick<MobileCheckpoint, "treeHash" | "branch" | "summary">;

function inputOf(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid checkpoint request");
  return value as Record<string, unknown>;
}

function requiredText(value: unknown, field: string, limit = 256): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0") || Buffer.byteLength(value) > limit) {
    throw new Error(`Invalid ${field}`);
  }
  return value;
}

function directoryOf(value: unknown): string {
  const directory = requiredText(value, "checkpoint directory", 4096);
  if (!directory.startsWith("/") || /[\r\n]/u.test(directory)) throw new Error("Invalid checkpoint directory");
  return directory;
}

function diffStats(stat: string) {
  const summary = stat.trimEnd().split("\n").at(-1) ?? "";
  return {
    filesChanged: Number(/^\s*(\d+) files? changed/u.exec(summary)?.[1] ?? 0),
    insertions: Number(/, (\d+) insertions?\(\+\)/u.exec(summary)?.[1] ?? 0),
    deletions: Number(/, (\d+) deletions?\(-\)/u.exec(summary)?.[1] ?? 0),
  };
}

function boundedHistory(history: MobileCheckpoint[], protectedId?: string): MobileCheckpoint[] {
  const protectedCheckpoint = history.find(({ id }) => id === protectedId);
  const sessions = new Map<string, number>();
  if (protectedCheckpoint) sessions.set(protectedCheckpoint.sessionId, 1);
  let remaining = HISTORY_LIMIT - (protectedCheckpoint ? 1 : 0);
  return history.filter(({ id, sessionId }) => {
    if (id === protectedId) return true;
    const count = sessions.get(sessionId) ?? 0;
    if (!remaining || count >= SESSION_LIMIT) return false;
    remaining--;
    sessions.set(sessionId, count + 1);
    return true;
  });
}

function isCheckpoint(value: unknown): value is MobileCheckpoint {
  if (!value || typeof value !== "object") return false;
  const checkpoint = value as MobileCheckpoint;
  return typeof checkpoint.id === "string" && /^[a-f0-9-]{36}$/u.test(checkpoint.id)
    && typeof checkpoint.treeHash === "string" && treeId.test(checkpoint.treeHash)
    && typeof checkpoint.sessionId === "string" && typeof checkpoint.hostId === "string"
    && typeof checkpoint.directory === "string" && checkpoint.directory.startsWith("/") && !/[\0\r\n]/u.test(checkpoint.directory)
    && typeof checkpoint.repositoryRoot === "string" && checkpoint.repositoryRoot.startsWith("/") && !/[\0\r\n]/u.test(checkpoint.repositoryRoot)
    && (checkpoint.workspaceId === undefined || typeof checkpoint.workspaceId === "string")
    && typeof checkpoint.label === "string" && Number.isFinite(checkpoint.createdAt)
    && typeof checkpoint.branch === "string" && typeof checkpoint.summary === "string";
}

export class MobileCheckpoints {
  private readonly commands: HostCommandRunner;
  private readonly profile?: string;
  private history: MobileCheckpoint[] = [];
  private historyWrite: Promise<unknown> = Promise.resolve();
  private readonly pending = new Map<string, Promise<unknown>>();

  constructor(runner: RemoteCommandRunner, private readonly findHost: (id: string) => HostRecord | undefined,
    private readonly dataDirectory?: string, private readonly now = Date.now,
    private readonly rustCoreForwarder?: RustCoreForwarder) {
    this.commands = new HostCommandRunner(runner);
    this.profile = dataDirectory && (basename(dataDirectory) === "mobile" ? dirname(dataDirectory) : dataDirectory);
  }

  private forwarder(): RustCoreForwarder | undefined {
    return this.profile ? workspaceForwarder(this.profile, this.rustCoreForwarder, true) : this.rustCoreForwarder;
  }

  private storagePath(): string | undefined {
    if (!this.dataDirectory || !this.profile) return undefined;
    const canonical = join(this.profile, "checkpoints.json");
    const legacy = join(this.dataDirectory, "checkpoints.json");
    return existsSync(canonical) || !existsSync(legacy) ? canonical : legacy;
  }

  async create(value: unknown): Promise<{ checkpoint: MobileCheckpoint }> {
    const forward = this.forwarder();
    if (forward) {
      return forward(checkpointChannels.create, value) as ReturnType<MobileCheckpoints["create"]>;
    }
    const input = inputOf(value);
    const hostId = requiredText(input.hostId, "host ID");
    const directory = directoryOf(input.directory);
    const sessionId = requiredText(input.sessionId, "session ID");
    const label = input.label === undefined || input.label === "" ? "" : requiredText(input.label, "checkpoint label", 1024);
    const host = this.host(hostId);
    const { root, workspaceId } = await this.workspace(host, directory);
    return this.inRepository(hostId, root, async () => {
      const tree = await this.capture(host, root);
      const history = await this.load();
      const latest = history.find((entry) => entry.hostId === hostId && entry.directory === directory && entry.sessionId === sessionId);
      if (latest?.treeHash === tree.treeHash && latest.workspaceId === workspaceId) {
        await this.pin(host, latest);
        return { checkpoint: latest };
      }
      return { checkpoint: await this.save(host, { hostId, directory, repositoryRoot: root, workspaceId, sessionId }, tree, label) };
    });
  }

  async list(value: unknown): Promise<{ checkpoints: MobileCheckpoint[] }> {
    const forward = this.forwarder();
    if (forward) {
      return forward(checkpointChannels.list, value) as ReturnType<MobileCheckpoints["list"]>;
    }
    const input = inputOf(value);
    const sessionId = requiredText(input.sessionId, "session ID");
    const hostId = input.hostId === undefined ? undefined : requiredText(input.hostId, "host ID");
    const directory = input.directory === undefined ? undefined : directoryOf(input.directory);
    return { checkpoints: (await this.load()).filter((entry) => entry.sessionId === sessionId
      && (hostId === undefined || entry.hostId === hostId) && (directory === undefined || entry.directory === directory)) };
  }

  async diff(value: unknown): Promise<{
    checkpoint: MobileCheckpoint; filesChanged: number; insertions: number; deletions: number; diff: string; truncated: boolean;
  }> {
    const forward = this.forwarder();
    if (forward) {
      return forward(checkpointChannels.diff, value) as ReturnType<MobileCheckpoints["diff"]>;
    }
    const checkpoint = await this.lookup(value);
    const { hostId, repositoryRoot: directory, treeHash } = checkpoint;
    const host = this.host(hostId);
    return this.inRepository(hostId, directory, async () => {
      await this.workspace(host, directory, checkpoint);
      const store = await this.pin(host, checkpoint);
      const current = await this.capture(host, directory);
      const trees = [...diffOptions, treeHash, current.treeHash, "--"];
      const stat = await this.run(host, directory, ["diff", "--stat", "--stat-count=1", ...trees], { store });
      const result = await this.run(host, directory, ["diff", ...trees], { outputLimitBytes: DIFF_BYTES, store });
      const bytes = Buffer.from(result.stdout);
      const diff = bytes.length <= DIFF_BYTES ? result.stdout
        : new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(0, DIFF_BYTES), { stream: true });
      return { checkpoint, ...diffStats(stat.stdout), diff, truncated: result.truncated || bytes.length > DIFF_BYTES };
    });
  }

  async restore(value: unknown): Promise<{ restored: MobileCheckpoint; safetyBackup: MobileCheckpoint }> {
    const forward = this.forwarder();
    if (forward) {
      // Core does the work, and does not know of the deletions that run here.
      const known = await this.lookup(value).catch(() => undefined);
      const at = known && this.findHost(known.hostId);
      return startInWorktree(at, at && known.repositoryRoot, () =>
        forward(checkpointChannels.restore, value) as ReturnType<MobileCheckpoints["restore"]>);
    }
    const { hostId, repositoryRoot: directory } = await this.lookup(value);
    const host = this.host(hostId);
    return startInWorktree(host, directory, () => this.inRepository(hostId, directory, async () => {
      const restored = await this.lookup(value);
      const { treeHash } = restored;
      const { workspaceId } = await this.workspace(host, directory, restored);
      const store = await this.pin(host, restored);
      const current = await this.capture(host, directory);
      const safetyBackup = await this.save(host, { ...restored, workspaceId }, current, SAFETY_LABEL, restored.id);
      if (current.treeHash !== treeHash) {
        await this.run(host, directory, ["bash", "-c", restoreTree, "moshi-checkpoint",
          current.treeHash, treeHash, ...gitCommand], { shell: true, store });
      }
      return { restored, safetyBackup };
    }));
  }

  private host(hostId: string): HostRecord {
    const host = this.findHost(hostId);
    if (!host) throw new Error("Checkpoint host not found. Refresh the host list.");
    return host;
  }

  private load(path = this.storagePath()): Promise<MobileCheckpoint[]> {
    return path ? readFile(path, "utf8").then((text) => {
      const entries: unknown = JSON.parse(text);
      if (!Array.isArray(entries) || !entries.every(isCheckpoint)) throw new Error("Invalid checkpoint history");
      return boundedHistory(entries);
    }, (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    }) : Promise.resolve(this.history);
  }

  private async lookup(value: unknown): Promise<MobileCheckpoint> {
    const id = requiredText(inputOf(value).checkpointId, "checkpoint ID");
    const checkpoint = (await this.load()).find((entry) => entry.id === id);
    if (!checkpoint) throw new Error("Checkpoint not found");
    return checkpoint;
  }

  private async run(host: HostRecord, directory: string, args: string[],
    { outputLimitBytes, shell = false, store }: { outputLimitBytes?: number; shell?: boolean; store?: string } = {}) {
    const alternate = store === undefined ? [] : [`GIT_ALTERNATE_OBJECT_DIRECTORIES=${JSON.stringify(`${store}/objects`)}`];
    const result = await this.commands.run(host, {
      cwd: directory, argv: [...gitEnvironment, ...alternate, ...(shell ? [] : gitCommand), ...args], outputLimitBytes,
    });
    if (!succeededOrCut(result)) throw new Error(`Git checkpoint failed. ${outputExcerpt(result) || `Exit code ${result.exitCode}`}`);
    return result;
  }

  private async capture(host: HostRecord, directory: string): Promise<TreeSnapshot> {
    const { stdout } = await this.run(host, directory,
      ["bash", "-c", captureTree, "moshi-checkpoint", ...gitCommand], { shell: true });
    const [treeHash, branch, stat = ""] = stdout.split("\n");
    if (!treeId.test(treeHash ?? "")) throw new Error("Git returned an invalid checkpoint tree");
    const { filesChanged } = diffStats(stat);
    return { treeHash, branch: branch ?? "", summary: filesChanged === 1 ? "1 file modified" : `${filesChanged} files modified` };
  }

  private async workspace(host: HostRecord, directory: string, record?: MobileCheckpoint) {
    const legacy = record && record.workspaceId === undefined;
    const { stdout } = await this.run(host, directory, ["bash", "-c", workspaceIdentity, "moshi-checkpoint",
      record ? "" : randomUUID(), legacy ? "yes" : "no", ...gitCommand], { shell: true });
    const [path, id, seconds, end, ...extra] = stdout.split("\n");
    const root = directoryOf(path);
    if (end !== "" || extra.length || !/^(?:main|\d+)$/u.test(seconds) || (!record && !id)) {
      throw new Error("Invalid checkpoint workspace identity");
    }
    if (record && root !== directory) throw new Error("Checkpoint repository is no longer at its original path");
    if (record?.workspaceId !== undefined && (!id || record.workspaceId !== id)) {
      throw new Error("Checkpoint workspace identity is missing or different");
    }
    if (legacy && seconds !== "main" && Number(seconds) > Math.floor(record.createdAt / 1000)) {
      throw new Error("The workspace was created after this checkpoint");
    }
    return { root, workspaceId: id || undefined };
  }

  private async backupStore(host: HostRecord, directory: string): Promise<string> {
    const { stdout } = await this.run(host, directory, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    return `${directoryOf(stdout.replace(/\n$/u, ""))}/moshi-checkpoints`;
  }

  private async pin(host: HostRecord, checkpoint: MobileCheckpoint): Promise<string> {
    const { repositoryRoot, id, treeHash } = checkpoint;
    const store = await this.backupStore(host, repositoryRoot);
    await this.run(host, repositoryRoot, ["bash", "-c", pinTree, "moshi-checkpoint-pin", store,
      `refs/moshi/checkpoints/${id}`, treeHash, treeHash.length === 64 ? "sha256" : "sha1", ...gitCommand], { shell: true });
    return store;
  }

  private async unpin(host: HostRecord, { repositoryRoot, id, treeHash }: MobileCheckpoint): Promise<void> {
    const ref = `refs/moshi/checkpoints/${id}`;
    const store = await this.backupStore(host, repositoryRoot);
    await Promise.allSettled([
      this.run(host, repositoryRoot, ["--git-dir=" + store, "update-ref", "--no-deref", "-d", ref, treeHash]),
      this.run(host, repositoryRoot, ["update-ref", "--no-deref", "-d", ref, treeHash]),
    ]);
    await this.run(host, repositoryRoot, ["--git-dir=" + store, "gc", "--auto"]).catch(() => undefined);
  }

  private async save(host: HostRecord, { hostId, directory, repositoryRoot, workspaceId, sessionId }: CheckpointTarget,
    tree: TreeSnapshot, label: string, protectedId?: string): Promise<MobileCheckpoint> {
    const checkpoint = { id: randomUUID(), hostId, directory, repositoryRoot, ...(workspaceId ? { workspaceId } : {}), sessionId, label, createdAt: this.now(), ...tree };
    await this.pin(host, checkpoint);
    const path = this.storagePath();
    const mutate = async () => {
      if (this.forwarder()) throw new Error("Checkpoint routing changed while capturing the checkpoint. Retry to use Core.");
      const old = await this.load(path);
      const history = boundedHistory([checkpoint, ...old], protectedId);
      if (path) await writeMobileFile(path, JSON.stringify(history));
      else this.history = history;
      const retained = new Set(history.map(({ id }) => id));
      return old.filter(({ id }) => !retained.has(id));
    };
    const update = path ? serializeWorkspaceMutation(path, mutate) : this.historyWrite.then(mutate);
    if (!path) this.historyWrite = update.catch(() => undefined);
    const evicted = await update.catch(async (error: unknown) => {
      await this.unpin(host, checkpoint).catch(() => undefined);
      throw error;
    });
    await Promise.all(evicted.map(async (entry) => {
      const targetHost = this.findHost(entry.hostId);
      // A removed checkout or offline host must not block history eviction.
      if (targetHost) await this.unpin(targetHost, entry).catch(() => undefined);
    }));
    return checkpoint;
  }

  private async inRepository<T>(hostId: string, directory: string, run: () => Promise<T>): Promise<T> {
    const key = JSON.stringify([hostId, directory]);
    const task = (this.pending.get(key) ?? Promise.resolve()).then(run);
    const settled = task.catch(() => undefined);
    this.pending.set(key, settled);
    try { return await task; }
    finally { if (this.pending.get(key) === settled) this.pending.delete(key); }
  }
}
