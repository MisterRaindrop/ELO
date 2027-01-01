// A new git worktree for a session started on the new-session page, made on the session's host
// through its command runner (ssh, or this Mac directly for its daemon sessions). It follows the
// Bot's worktrees (executions/Worktrees.ts): branch `moshi/<id>`, folder `<repo>-<id>`, started
// from a commit of the repository, ignored files listed in `.worktreeinclude` copied over, and the
// user's checkout with its uncommitted changes left as it is.
//
// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.:
// the start points, task-name branches, shared directories and setup runner follow its start-from
// picker (a local branch, a remote branch fetched first, or a commit), the branch derived from the
// task name with a numbered suffix when taken (src/main/workspaces/creation/
// worktree-create-candidates.ts), Worktree Shared Paths materialized as a clone when
// the host supports it, else a symlink (src/main/ipc/worktrees/
// linked-paths/worktree-symlinks.ts, worktree-apfs-clone.ts), only for existing gitignored
// directories (worktree-shared-directories.ts), and the setup runner with `set -e` and the root and
// worktree paths in its environment (orca-yaml.mdx, "Setup, archive, and command selection").
import type { HostRecord, NewWorktreeOutcome } from "../../shared/contracts";
import {
  branchFromTask,
  checkBranchName,
  DEFAULT_WORKTREE_SHARED_DIRECTORIES,
  MAX_SETUP_SCRIPT,
  normalizeSharedDirectory,
  worktreeLeafFromTask,
  type WorktreeRepoSettings,
} from "../../shared/worktrees";
import { SHELL_MOSHI_HOME } from "../../shared/moshi-paths";
import { WorktreeTimer } from "../health/worktree-timing";
import type { RemoteCommandRunner } from "../remote";
import { cowCopyEnabled } from "../worktrees/cow-copy";
import { assertWorktreeFree } from "../worktrees/worktree-guard";

export interface SessionWorktree {
  /** The repository's top level. */
  repo: string;
  /** The repository's main checkout: the key of its worktree settings. */
  main: string;
  path: string;
  branch: string;
  /** The commit the branch starts from. */
  base: string;
  /** Where the session starts: the same subdirectory of the worktree the chosen directory was of the repository. */
  cwd: string;
  /** How many `.worktreeinclude` files were copied. */
  included: number;
  /** Copying them failed (one unreadable, no tar on the host): the worktree is there without them. */
  includeFailed?: boolean;
  /** The remote branch could not be fetched; the copy already on the host was used. */
  fetchFailed?: boolean;
  /** Default gitignored dependency directories found in the main checkout and absent in the worktree. */
  detectedShared?: string[];
}

export interface SessionWorktreeOptions {
  id: string;
  /** A local branch (`refs/heads/…`) to start from. */
  baseRef?: string;
  /** A remote branch (`refs/remotes/<remote>/<branch>`), fetched first. */
  baseRemote?: string;
  /** A commit to start from. */
  baseCommit?: string;
  /** The branch and folder are named after it (`moshi/<task>`, `<repo>-<task>`), numbered when taken. */
  taskName?: string;
  /** An explicit branch name instead of the derived one; refused when it exists. */
  branchName?: string;
  root?: string;
}

/** As the Bot's copy of `.worktreeinclude` files: more than this is almost certainly a mistake. */
const INCLUDE_FILE_LIMIT = 2_000;
const REF_TEXT = String.raw`[^\s\u0000-\u001f\u007f~^:?*[\\]+`;
const LOCAL_REF = new RegExp(`^refs/heads/${REF_TEXT}$`, "u");
const REMOTE_REF = new RegExp(`^refs/remotes/[^/\\s]+/${REF_TEXT}$`, "u");
const COMMIT = /^[0-9a-f]{4,64}$/u;

/**
 * $1 directory, $2 start kind (head, local, remote, commit), $3 start ref, $4 id, $5 root (empty:
 * ~/.moshi/worktrees), $6 include limit, $7 branch, $8 naming (once: a clash is an error; suffix:
 * branch and folder numbered -2, -3…; exact: the branch is kept, only the folder is numbered), $9
 * the folder's last part. Prints MOSHI_WORKTREE and one line each: top, path, branch, commit,
 * prefix, included, main checkout, fetched (1, 0 or empty), and detected defaults (comma-separated).
 * On failure it prints a MOSHI_* word saying why. The include list is counted before the
 * worktree is made, so a refused one leaves nothing behind.
 */
const SCRIPT = String.raw`
dir=$1; kind=$2; base=$3; id=$4; root=$5; limit=$6; branch=$7; naming=$8; leaf=$9
[ -n "$root" ] || root="${SHELL_MOSHI_HOME}/worktrees"
top=$(git -C "$dir" rev-parse --show-toplevel 2>/dev/null) || { echo MOSHI_NOT_GIT; exit 0; }
prefix=$(git -C "$dir" rev-parse --show-prefix 2>/dev/null) || prefix=
main=$(git -C "$top" worktree list --porcelain 2>/dev/null | sed -n '1s/^worktree //p')
[ -n "$main" ] || main=$top
fetched=
case "$kind" in
  remote)
    rest=${"$"}{base#refs/remotes/}
    remote=${"$"}{rest%%/*}
    rbranch=${"$"}{rest#*/}
    if GIT_TERMINAL_PROMPT=0 git -C "$top" fetch --quiet --no-tags -- "$remote" "+refs/heads/$rbranch:$base" >/dev/null 2>&1; then fetched=1; else fetched=0; fi
    commit=$(git -C "$top" rev-parse --verify --quiet "$base^{commit}") || { echo MOSHI_NO_BASE; exit 0; }
    ;;
  local|commit)
    commit=$(git -C "$top" rev-parse --verify --quiet "$base^{commit}") || { echo MOSHI_NO_BASE; exit 0; }
    ;;
  *)
    commit=$(git -C "$top" rev-parse --verify --quiet "HEAD^{commit}") || { echo MOSHI_NO_HEAD; exit 0; }
    ;;
esac
git -C "$top" check-ref-format --branch "$branch" >/dev/null 2>&1 || { echo MOSHI_BAD_BRANCH; exit 0; }
if [ "$naming" = exact ] && git -C "$top" rev-parse --verify --quiet "refs/heads/$branch" >/dev/null; then echo MOSHI_BRANCH_EXISTS; exit 0; fi
name=$(basename "$top")
n=1; path=; pick=
while [ "$n" -le 20 ]; do
  if [ "$n" = 1 ]; then candidate="$root/$name-$leaf"; pick=$branch
  else candidate="$root/$name-$leaf-$n"; if [ "$naming" = exact ]; then pick=$branch; else pick="$branch-$n"; fi
  fi
  if [ ! -e "$candidate" ] && ! git -C "$top" rev-parse --verify --quiet "refs/heads/$pick" >/dev/null; then path=$candidate; break; fi
  [ "$naming" = once ] && break
  n=$((n + 1))
done
[ -n "$path" ] || { echo MOSHI_EXISTS; exit 0; }
branch=$pick
included=0
if [ -f "$top/.worktreeinclude" ]; then
  included=$(cd "$top" && git ls-files --others --ignored --exclude-from=.worktreeinclude -z | git check-ignore --stdin -z | tr -cd '\000' | wc -c | tr -d ' ')
  [ "$included" -le "$limit" ] || { echo "MOSHI_TOO_MANY $included"; exit 0; }
fi
mkdir -p "$root" || exit 1
git -C "$top" worktree add -q --no-track -b "$branch" "$path" "$commit" >&2 || exit 1
if [ "$included" -gt 0 ]; then
  # Through a file of the user's own (0600), so a file tar could not read is noticed: in a pipe the
  # extracting tar would succeed on what it got.
  archive="$root/.include-$id.tar"
  if (umask 077; cd "$top" && git ls-files --others --ignored --exclude-from=.worktreeinclude -z | git check-ignore --stdin -z | tar --null -T - -cf "$archive") 2>/dev/null \
    && (cd "$path" && tar -xkf "$archive") 2>/dev/null; then :; else included=failed; fi
  rm -f "$archive"
fi
auto_shared=
for candidate in ${DEFAULT_WORKTREE_SHARED_DIRECTORIES.join(" ")}; do
  if [ -d "$main/$candidate" ] && [ ! -e "$path/$candidate" ] && [ ! -L "$path/$candidate" ] && git -C "$main" check-ignore -q -- "$candidate" 2>/dev/null; then
    if [ -n "$auto_shared" ]; then auto_shared="$auto_shared,$candidate"; else auto_shared="$candidate"; fi
  fi
done
printf 'MOSHI_WORKTREE\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n' "$top" "$path" "$branch" "$commit" "$prefix" "$included" "$main" "$fetched" "$auto_shared"
`;

/**
 * Creates the worktree's branch from the chosen start (a local branch, a remote branch fetched
 * first, a commit, or the checkout's HEAD) under `root` on the host (default
 * `~/.moshi/worktrees`, beside Moshi's other files there). The branch is `moshi/<id>`, or named
 * after the task, or the explicit name given.
 */
export async function createSessionWorktree(
  runner: RemoteCommandRunner,
  host: HostRecord,
  directory: string,
  options: SessionWorktreeOptions,
): Promise<SessionWorktree> {
  if (!isRemotePath(directory)) throw new Error("新 worktree 需要一个仓库里的目录");
  if (!/^[a-z0-9]{4,32}$/u.test(options.id)) throw new Error("Invalid worktree id");
  const starts = [options.baseRef, options.baseRemote, options.baseCommit].filter(Boolean);
  if (starts.length > 1) throw new Error("新 worktree 只能有一个起点");
  if (options.baseRef && !LOCAL_REF.test(options.baseRef)) throw new Error("无效的分支");
  if (options.baseRemote && !REMOTE_REF.test(options.baseRemote)) throw new Error("无效的远程分支");
  if (options.baseCommit && !COMMIT.test(options.baseCommit)) throw new Error("提交要写成 4 到 64 位的十六进制哈希");
  const kind = options.baseRef ? "local" : options.baseRemote ? "remote" : options.baseCommit ? "commit" : "head";
  const base = options.baseRef ?? options.baseRemote ?? options.baseCommit ?? "";
  const naming = worktreeNaming(options);
  const root = options.root ?? "";
  if (root && !isRemotePath(root)) throw new Error("Invalid worktree root");
  const result = await runner.run(
    host,
    ["sh", "-c", SCRIPT, "moshi-worktree", directory, kind, base, options.id, root, String(INCLUDE_FILE_LIMIT), naming.branch, naming.mode, naming.leaf],
    { timeoutMs: 120_000 },
  );
  const lines = result.stdout.split("\n");
  const at = lines.indexOf("MOSHI_WORKTREE");
  if (at < 0) {
    const reason = lines.find((line) => line.startsWith("MOSHI_")) ?? "";
    if (reason === "MOSHI_NOT_GIT") throw new Error(`${directory} 不在 git 仓库里，不能新建 worktree`);
    if (reason === "MOSHI_NO_BASE") {
      if (options.baseCommit) throw new Error(`仓库里找不到提交 ${options.baseCommit}`);
      if (options.baseRemote) throw new Error(`远程分支 ${options.baseRemote.replace(/^refs\/remotes\//u, "")} 取不回来，本地也没有，请检查网络或重新选择`);
      throw new Error(`分支 ${base.replace(/^refs\/heads\//u, "")} 已不存在，请重新选择`);
    }
    if (reason === "MOSHI_NO_HEAD") throw new Error("这个仓库还没有提交，不能新建 worktree");
    if (reason === "MOSHI_BAD_BRANCH") throw new Error(`git 不接受分支名 ${naming.branch}，请换一个`);
    if (reason === "MOSHI_BRANCH_EXISTS") throw new Error(`分支 ${naming.branch} 已存在，请换一个名字，或把它选为起点`);
    if (reason === "MOSHI_EXISTS") throw new Error(naming.mode === "once" ? "同名的 worktree 或分支已存在，请再试一次" : "同名的 worktree 或分支太多了，请换一个任务名");
    if (reason.startsWith("MOSHI_TOO_MANY")) {
      throw new Error(`.worktreeinclude 匹配了 ${reason.split(" ")[1] ?? "太多"} 个文件（上限 ${INCLUDE_FILE_LIMIT}），请缩小范围`);
    }
    throw new Error(result.stderr.trim().slice(0, 600) || "新建 worktree 失败");
  }
  const [repo = "", path = "", branch = "", commit = "", prefix = "", included = "0", main = "", fetched = "", autoSharedLine = ""] = lines.slice(at + 1);
  if (!isRemotePath(repo) || !isRemotePath(path) || !branch || !/^[0-9a-f]{7,64}$/u.test(commit)) {
    throw new Error("新建 worktree 的结果无法读取");
  }
  const inside = prefix.replace(/\/+$/u, "");
  const candidates = autoSharedLine.split(",");
  const detectedShared = DEFAULT_WORKTREE_SHARED_DIRECTORIES.filter((entry) => candidates.includes(entry));
  return {
    repo,
    main: isRemotePath(main) ? main : repo,
    path,
    branch,
    base: commit,
    cwd: inside ? `${path}/${inside}` : path,
    included: Number.parseInt(included, 10) || 0,
    ...(included === "failed" ? { includeFailed: true } : {}),
    ...(fetched === "0" ? { fetchFailed: true } : {}),
    ...(detectedShared.length ? { detectedShared } : {}),
  };
}

/** The branch, how a clash is handled, and the folder's last part. */
function worktreeNaming(options: SessionWorktreeOptions): { branch: string; mode: "once" | "suffix" | "exact"; leaf: string } {
  const leaf = options.taskName ? worktreeLeafFromTask(options.taskName) : undefined;
  if (options.branchName) {
    const reason = checkBranchName(options.branchName);
    if (reason) throw new Error(reason);
    return { branch: options.branchName, mode: "exact", leaf: leaf ?? options.id };
  }
  if (options.taskName) {
    const branch = branchFromTask(options.taskName);
    if (!branch || !leaf) throw new Error("任务名里没有能用作分支名的字");
    return { branch, mode: "suffix", leaf };
  }
  return { branch: `moshi/${options.id}`, mode: "once", leaf: options.id };
}

export interface ProvisionedWorktree {
  /** Clones that were tried: how many failed half-way, and how much disk the others took. */
  clones?: { failed: number; kib: number };
  /** Shared directories linked in: a clone, or a symlink to the main checkout's. */
  linked: Array<{ path: string; mode: "clone" | "symlink" }>;
  /** Shared directories left out, and why. */
  skipped: Array<{ path: string; reason: "missing" | "not-ignored" | "exists" | "partial" | "failed" | "unsafe" | "group-writable" }>;
  /** The setup runner written into the worktree's git directory, and the shell that runs it. */
  setup?: { shell: "bash" | "sh"; runner: string };
  /** The setup runner could not be written. */
  setupFailed?: boolean;
}

/**
 * $1 main checkout, $2 new worktree, $3 1 to write the setup runner (script on stdin), $4 1 to allow
 * cloning, then the shared directories. Prints MOSHI_PROVISION, then LINK, SKIP and CLONE records,
 * then `SETUP` shell runner (or SETUP_FAILED). A directory qualifies when it exists in the main
 * checkout, is gitignored there and is not in the worktree yet. Before anything is made the paths
 * are checked with symlinks resolved (`unsafe` otherwise): the source must lie inside the main
 * checkout, and every directory above the destination must be a real directory inside the new
 * worktree, never a link (a committed `cache -> /elsewhere` would otherwise carry the clone or the
 * link out of it). A symlink the worktree's ignore
 * rules do not cover (a `node_modules/` rule does not match a link) gets a `/path` line in the
 * repository's info/exclude, so it never shows as an untracked file. The runner goes into the
 * worktree's own git directory, which `git worktree remove` takes away with it; it finds the
 * worktree from there, so no path is ever written into it. MOSHI_NO_CLONE in the host's environment
 * also turns cloning off.
 *
 * Against other writers: the worktree, every directory down to the destination and the source's
 * directories in the main checkout must be the user's own and writable by no one else (else
 * `unsafe`); missing directories are made one level at a time and checked as they are made; the
 * final name is made exclusively (`ln -s -n`, or a clone under a fresh name moved in with
 * a no-clobber move); the source is resolved again right before use. A process of the same user writing
 * there at the same moment can still race these steps: it could do as much on its own.
 */
const PROVISION_SCRIPT = String.raw`
main=$1; wt=$2; setup=$3; clone=$4; shift 4
os=$(uname -s 2>/dev/null)
printf 'MOSHI_PROVISION\n'
realmain=$(cd "$main" 2>/dev/null && pwd -P) || realmain=
realwt=$(cd "$wt" 2>/dev/null && pwd -P) || realwt=
apfs() {
  [ "$os" = Darwin ] || return 1
  a=$(df -P "$1" 2>/dev/null | awk 'NR == 2 { print $1 }')
  b=$(df -P "$2" 2>/dev/null | awk 'NR == 2 { print $1 }')
  [ -n "$a" ] && [ "$a" = "$b" ] || return 1
  mount | grep -F "$a on " | grep -q '(apfs'
}
# Whether cp and mv can do here what a clone needs, by doing it once with one file: a filesystem that
# shares blocks (Btrfs, XFS) is not enough, and the tools go by many names (GNU, uutils, busybox).
linux_probe() {
  sample=$(find "$realsrc" -type f ! -size 0c -print 2>/dev/null | head -n 1)
  [ -n "$sample" ] && [ ! -L "$sample" ] && [ -f "$sample" ] && [ -s "$sample" ] || return 1
  cp --reflink=always "$sample" "$tmp/probe" &&
    [ ! -L "$tmp/probe" ] && [ -f "$tmp/probe" ] && [ -s "$tmp/probe" ] || return 1
  # Without -T a destination that appeared meanwhile could swallow the entire tree.
  mkdir "$tmp/occupied" || return 1
  mv -n -T "$tmp/probe" "$tmp/occupied" || :
  [ -f "$tmp/probe" ] && rmdir "$tmp/occupied" &&
    mv -n -T "$tmp/probe" "$tmp/moved" &&
    [ ! -e "$tmp/probe" ] && [ ! -L "$tmp/probe" ] && [ ! -L "$tmp/moved" ] && [ -f "$tmp/moved" ] && [ -s "$tmp/moved" ] &&
    rm "$tmp/moved"
}
# The filesystem's free KiB: what a clone really took, where du would count the shared blocks again.
available() {
  df -Pk "$tmp" 2>/dev/null | awk 'NR == 2 && $4 ~ /^[0-9]+$/ { print $4 }'
}
clone_tree() {
  if [ "$os" = Linux ]; then
    cp -a --reflink=always "$realsrc/." "$tmp"
  else
    cp -n -c -R "$realsrc/." "$tmp"
  fi
}
me=$(id -u 2>/dev/null); mine=$(id -un 2>/dev/null); group=$(id -gn 2>/dev/null); gid=$(id -g 2>/dev/null)
# Whether the user's primary group is theirs alone (a private group, as Debian and Ubuntu give
# every user, with umask 002): named after them, no other member listed, and no other account with
# it as its primary group. A Mac's groups are shared (staff); a missing getent, a failed lookup or
# an answer that is not one plain entry all count as shared.
private=0
if [ "$os" != Darwin ] && [ -n "$mine" ] && [ "$group" = "$mine" ] && [ -n "$gid" ] && command -v getent >/dev/null 2>&1; then
  if entry=$(getent group "$gid" 2>/dev/null) && accounts=$(getent passwd 2>/dev/null) \
    && [ -n "$accounts" ] && [ "$(printf '%s\n' "$entry" | wc -l | tr -d ' ')" = 1 ]; then
    name=$(printf '%s\n' "$entry" | awk -F: '{ print $1 }')
    listed=$(printf '%s\n' "$entry" | awk -F: '{ print $4 }')
    others=$(printf '%s\n' "$accounts" | awk -F: -v g="$gid" -v u="$mine" '$4 == g && $1 != u')
    if [ "$name" = "$mine" ] && { [ -z "$listed" ] || [ "$listed" = "$mine" ]; } && [ -z "$others" ]; then private=1; fi
  fi
fi
# A directory only this user can change: a real directory (never a link), theirs, writable by no
# one else; group write only with a private group. On refusal "why" says which: unsafe, or
# group-writable (the group may hold others).
owned() {
  why=unsafe
  [ -d "$1" ] && [ ! -L "$1" ] || return 1
  [ -n "$(find "$1" -prune -user "$me" ! -perm -0002 -print 2>/dev/null)" ] || return 1
  [ -z "$(find "$1" -prune -perm -0020 -print 2>/dev/null)" ] && return 0
  why=group-writable
  [ "$private" = 1 ] && [ -n "$(find "$1" -prune -group "$gid" -print 2>/dev/null)" ]
}
# $1 and every directory below it down to $1/$2.
ownedpath() {
  base=$1; left=$2
  owned "$base" || return 1
  while [ -n "$left" ]; do
    case "$left" in */*) part=${"$"}{left%%/*}; left=${"$"}{left#*/} ;; *) part=$left; left= ;; esac
    base="$base/$part"
    owned "$base" || return 1
  done
}
# A clone that stopped half-way can hold read-only directories, which rm alone leaves behind.
clear_tmp() {
  rm -rf "$tmp" 2>/dev/null && return
  find "$tmp" -type d -exec chmod u+rwx {} \; 2>/dev/null
  rm -rf "$tmp"
}
skip() { printf 'SKIP\n%s\n%s\n' "$1" "$rel"; }
n=0
for rel in "$@"; do
  n=$((n + 1))
  case "/$rel/" in
    *//*|*/./*|*/../*|*/.git/*) skip unsafe; continue ;;
  esac
  if [ -z "$realmain" ] || [ -z "$realwt" ]; then skip failed; continue; fi
  owned "$realwt" || { skip "$why"; continue; }
  src="$realmain/$rel"
  if [ ! -d "$src" ]; then skip missing; continue; fi
  realsrc=$(cd "$src" 2>/dev/null && pwd -P) || realsrc=
  case "$realsrc" in "$realmain"/?*) ;; *) skip unsafe; continue ;; esac
  if ! git -C "$realmain" check-ignore -q -- "$rel" 2>/dev/null; then skip not-ignored; continue; fi
  # The source's directories inside the main checkout, as they resolve: nobody else's to change.
  ownedpath "$realmain" "${"$"}{realsrc#"$realmain"/}" || { skip "$why"; continue; }
  # The directories above the destination, from the worktree down: each made with a plain mkdir,
  # one level at a time, and checked right after (a real directory of this user's, not a link).
  parent=$realwt; rest=$rel; state=ok
  while :; do
    case "$rest" in */*) part=${"$"}{rest%%/*}; rest=${"$"}{rest#*/} ;; *) break ;; esac
    parent="$parent/$part"
    if [ ! -e "$parent" ] && [ ! -L "$parent" ]; then
      mkdir "$parent" 2>/dev/null || { if [ -L "$parent" ] || [ -e "$parent" ]; then state=unsafe; else state=failed; fi; break; }
    fi
    owned "$parent" || { state=$why; break; }
  done
  if [ "$state" != ok ]; then skip "$state"; continue; fi
  dst="$parent/$rest"
  # A link already there is Moshi's own only when it points at this very source.
  if [ -L "$dst" ]; then if [ "$(readlink "$dst" 2>/dev/null)" = "$realsrc" ]; then skip exists; else skip unsafe; fi; continue; fi
  if [ -e "$dst" ]; then skip exists; continue; fi
  # The source again, right before it is used: still the directory that was checked.
  if [ "$(cd "$src" 2>/dev/null && pwd -P)" != "$realsrc" ]; then skip unsafe; continue; fi
  if [ "$clone" = 1 ] && [ -z "$MOSHI_NO_CLONE" ] && [ ! -L "$src" ] &&
    { [ "$os" = Linux ] || apfs "$realsrc" "$parent"; }; then
    # Cloned under a fresh name in the checked parent, then moved into place only while the name
    # is still free: mv -h (-T on Linux) never goes into a directory or link put there, -n never
    # replaces what is there. Never an ordinary copy: that is what the symlink below is for.
    tmp="$parent/.moshi-share-$$-$n"
    if mkdir "$tmp" 2>/dev/null && owned "$tmp"; then
      if [ "$os" = Darwin ] || linux_probe 2>/dev/null; then
        if [ "$(cd "$src" 2>/dev/null && pwd -P)" != "$realsrc" ]; then
          clear_tmp
          skip unsafe; continue
        fi
        before=$(available)
        if clone_tree 2>/dev/null; then
          after=$(available)
          blocks=0
          if [ -n "$before" ] && [ -n "$after" ] && [ "$before" -gt "$after" ]; then blocks=$((before - after)); fi
          printf 'CLONE\n%s\n%s\n' "$blocks" "$rel"
          if [ ! -e "$dst" ] && [ ! -L "$dst" ]; then
            if [ "$os" = Linux ]; then mv -n -T "$tmp" "$dst" 2>/dev/null
            else mv -h -n "$tmp" "$dst" 2>/dev/null; fi
          fi
          if [ ! -e "$tmp" ] && [ ! -L "$tmp" ] && [ -d "$dst" ] && [ ! -L "$dst" ]; then printf 'LINK\nclone\n%s\n' "$rel"; continue; fi
          clear_tmp
          skip unsafe; continue
        fi
        printf 'CLONE\nfailed\n%s\n' "$rel"
      fi
      clear_tmp
    fi
    if [ -e "$dst" ] || [ -L "$dst" ]; then skip unsafe; continue; fi
  fi
  # -n: a name that turned into a link meanwhile is refused as existing, never followed.
  if ln -s -n "$realsrc" "$dst" 2>/dev/null; then
    printf 'LINK\nsymlink\n%s\n' "$rel"
    if ! git -C "$realwt" check-ignore -q -- "$rel" 2>/dev/null; then
      exclude=$(cd "$realwt" && git rev-parse --git-path info/exclude 2>/dev/null) || exclude=
      if [ -n "$exclude" ]; then
        case "$exclude" in /*) ;; *) exclude="$realwt/$exclude" ;; esac
        pattern="/$(printf '%s' "$rel" | sed 's/[][*?\\!#]/\\&/g')"
        mkdir -p "$(dirname "$exclude")" 2>/dev/null
        if ! grep -qxF -- "$pattern" "$exclude" 2>/dev/null; then
          # The file's bytes stay as they are; a last line without its newline gets one first, so the
          # rule is not glued onto it.
          if [ -s "$exclude" ] && [ "$(tail -c 1 "$exclude" | wc -l | tr -d ' ')" = 0 ]; then printf '\n' >> "$exclude"; fi
          printf '%s\n' "$pattern" >> "$exclude"
        fi
      fi
    fi
  elif [ -e "$dst" ] || [ -L "$dst" ]; then
    skip unsafe
  else
    skip failed
  fi
done
if [ "$setup" = 1 ]; then
  gd=$(git -C "$wt" rev-parse --absolute-git-dir 2>/dev/null) || gd=
  runner="$gd/moshi-setup.sh"
  if [ -n "$gd" ] && [ -f "$gd/gitdir" ] && (umask 077; {
    printf '%s\n' \
      '#!/usr/bin/env bash' \
      '# Moshi 的 worktree 设置脚本：前面几行由 Moshi 写好，后面是仓库设置里的脚本。' \
      'set -e' \
      'here=$(cd "$(dirname "$0")" && pwd -P)' \
      'MOSHI_WORKTREE_PATH=$(dirname "$(cat "$here/gitdir")")' \
      'cd "$MOSHI_WORKTREE_PATH"' \
      'MOSHI_ROOT_PATH=$(git worktree list --porcelain | sed -n "1s/^worktree //p")' \
      'MOSHI_WORKSPACE_NAME=$(basename "$MOSHI_WORKTREE_PATH")' \
      'export MOSHI_WORKTREE_PATH MOSHI_ROOT_PATH MOSHI_WORKSPACE_NAME' \
      'trap '"'"'code=$?; if [ "$code" = 0 ]; then echo "[moshi] 设置脚本已完成"; else echo "[moshi] 设置脚本失败（退出码 ${"$"}{code}），后面的命令没有运行" >&2; fi'"'"' EXIT' \
      'echo "[moshi] 正在运行这个仓库的设置脚本…"'
    cat
  } > "$runner") 2>/dev/null; then
    chmod 700 "$runner" 2>/dev/null
    if command -v bash >/dev/null 2>&1; then shell=bash; else shell=sh; fi
    printf 'SETUP\n%s\n%s\n' "$shell" "$runner"
  else
    printf 'SETUP_FAILED\n'
  fi
fi
`;

/**
 * Links the repository's shared directories into a new worktree and writes its setup runner, on
 * the host. Each directory is tried on its own: one that cannot be linked is reported, never a
 * reason to fail the worktree (Orca: sharing cannot block creation).
 */
export async function provisionSessionWorktree(
  runner: RemoteCommandRunner,
  host: HostRecord,
  input: { main: string; path: string; sharedDirectories: readonly string[]; setupScript?: string },
): Promise<ProvisionedWorktree> {
  if (!isRemotePath(input.main) || !isRemotePath(input.path)) throw new Error("Invalid worktree path");
  const shared = [...new Set(input.sharedDirectories.flatMap((entry) => normalizeSharedDirectory(entry) ?? []))];
  const script = input.setupScript?.trim() ? input.setupScript.replace(/\r\n?/gu, "\n") : undefined;
  if (script && (script.includes("\u0000") || new TextEncoder().encode(script).length > MAX_SETUP_SCRIPT)) throw new Error("设置脚本无效");
  if (!shared.length && !script) return { linked: [], skipped: [] };
  const result = await runner.run(
    host,
    ["sh", "-c", PROVISION_SCRIPT, "moshi-worktree-provision", input.main, input.path, script ? "1" : "0", cowCopyEnabled() ? "1" : "0", ...shared],
    { timeoutMs: 600_000, ...(script ? { stdin: script.endsWith("\n") ? script : `${script}\n` } : {}) },
  );
  const lines = result.stdout.split("\n");
  let index = lines.indexOf("MOSHI_PROVISION");
  if (index < 0) throw new Error("读不懂主机返回的 worktree 准备结果");
  index += 1;
  const provisioned: ProvisionedWorktree = { linked: [], skipped: [] };
  const known = new Set(shared);
  const reasons = new Set(["missing", "not-ignored", "exists", "partial", "failed", "unsafe", "group-writable"]);
  while (index < lines.length) {
    const kind = lines[index++];
    if (kind === "LINK" || kind === "SKIP" || kind === "CLONE") {
      const [how = "", path = ""] = lines.slice(index, index + 2);
      index += 2;
      if (!known.has(path)) continue;
      if (kind === "CLONE") {
        const clones = (provisioned.clones ??= { failed: 0, kib: 0 });
        if (how === "failed") clones.failed++;
        else if (/^\d+$/u.test(how)) clones.kib += Number(how);
      } else if (kind === "LINK" && (how === "clone" || how === "symlink")) provisioned.linked.push({ path, mode: how });
      else if (kind === "SKIP" && reasons.has(how)) provisioned.skipped.push({ path, reason: how as ProvisionedWorktree["skipped"][number]["reason"] });
    } else if (kind === "SETUP") {
      const [shell = "", file = ""] = lines.slice(index, index + 2);
      index += 2;
      if ((shell === "bash" || shell === "sh") && isRemotePath(file) && file.endsWith("/moshi-setup.sh")) provisioned.setup = { shell, runner: file };
    } else if (kind === "SETUP_FAILED") {
      provisioned.setupFailed = true;
    }
  }
  if (script && !provisioned.setup) provisioned.setupFailed = true;
  return provisioned;
}

export interface PreparedWorktree {
  worktree: SessionWorktree;
  /** What to type before the Agent: the setup runner, when it was written. */
  setup?: { shell: "bash" | "sh"; runner: string };
  outcome: NewWorktreeOutcome;
}

/**
 * A new worktree as the new-session page and structured chats make it: created, then given the
 * repository's shared directories and, for a terminal, its setup runner. Linking and the runner
 * never undo the worktree: what went wrong is reported in the outcome.
 */
export async function prepareSessionWorktree(
  runner: RemoteCommandRunner,
  host: HostRecord,
  directory: string,
  options: PrepareSessionWorktreeOptions,
): Promise<PreparedWorktree> {
  assertWorktreeFree(host, directory);
  const timer = new WorktreeTimer({ operation: "create", source: "session" }, host);
  const metrics = { cloned: 0, cloneFailed: 0, cloneKib: 0 };
  let prepared: PreparedWorktree | undefined;
  try {
    prepared = await prepare(runner, host, directory, options, timer, metrics);
    return prepared;
  } finally {
    timer.finish(prepared !== undefined, {
      // A remote branch is fetched within the create stage.
      start: options.baseRemote ? "remote" : options.baseRef ? "local" : options.baseCommit ? "commit" : "head",
      ...metrics,
      shared: prepared?.outcome.shared?.linked.length ?? 0,
    });
  }
}

interface PrepareSessionWorktreeOptions extends SessionWorktreeOptions {
  /** The repository's settings by its main checkout, on the host's machine. */
  settings?: (host: HostRecord, repo: string) => Promise<Pick<WorktreeRepoSettings, "sharedDirectories" | "disableAutoSharedDefaults" | "setupScript" | "needsConfirmation"> | undefined>;
  /** When settings were vetted before creation, the worktree must belong to that repository. */
  expectedMain?: string;
  /** The setup script is run only in a terminal, and only when this is not false. */
  terminal: boolean;
  runSetup?: boolean;
}

async function prepare(
  runner: RemoteCommandRunner,
  host: HostRecord,
  directory: string,
  options: PrepareSessionWorktreeOptions,
  timer: WorktreeTimer,
  metrics: { cloned: number; cloneFailed: number; cloneKib: number },
): Promise<PreparedWorktree> {
  const { settings: settingsOf, expectedMain, terminal, runSetup, ...create } = options;
  const worktree = await createSessionWorktree(runner, host, directory, create).finally(() => timer.mark("create"));
  // Check before reading settings or provisioning: a different repository has not been vetted.
  if (expectedMain !== undefined && worktree.main !== expectedMain) {
    throw new Error(`新 worktree 所在的仓库（${worktree.main}）和事先检查的不是同一个（${expectedMain}），所以没有开始会话；新 worktree 已建好：${worktree.path}，分支 ${worktree.branch}。`);
  }
  const outcome: NewWorktreeOutcome = {
    repo: worktree.main,
    path: worktree.path,
    branch: worktree.branch,
    base: worktree.base,
    ...(worktree.includeFailed ? { includeFailed: true } : {}),
    ...(worktree.fetchFailed ? { fetchFailed: true } : {}),
  };
  // A read error could hide an opt-out. Leave the new worktree usable without provisioning it.
  const saved = await settingsOf?.(host, worktree.main).catch(() => null);
  if (saved === null) return { worktree, outcome };
  // Settings saved while the host reached another machine are not run until the user confirms them.
  if (saved?.needsConfirmation) outcome.settingsUnconfirmed = true;
  const settings = saved?.needsConfirmation ? undefined : saved;
  const explicitShared = settings?.sharedDirectories ?? [];
  const isAutoShared = !saved?.needsConfirmation && explicitShared.length === 0 && !settings?.disableAutoSharedDefaults;
  const shared = isAutoShared ? worktree.detectedShared ?? [] : explicitShared;
  const script = settings?.setupScript?.trim() ? settings.setupScript : undefined;
  const runScript = Boolean(script) && terminal && runSetup !== false;
  if (script && !runScript) outcome.setup = "skipped";
  if (!shared.length && !runScript) return { worktree, outcome };
  try {
    const provisioned = await provisionSessionWorktree(runner, host, {
      main: worktree.main,
      path: worktree.path,
      sharedDirectories: shared,
      ...(runScript ? { setupScript: script } : {}),
    }).finally(() => timer.mark("provision"));
    if (shared.length) {
      metrics.cloned = provisioned.linked.filter((entry) => entry.mode === "clone").length;
      metrics.cloneFailed = provisioned.clones?.failed ?? 0;
      metrics.cloneKib = provisioned.clones?.kib ?? 0;
      const linked = provisioned.linked.map((entry) => entry.path);
      const skipped = isAutoShared ? [] : provisioned.skipped;
      if (linked.length || skipped.length) outcome.shared = { linked, skipped };
    }
    if (runScript) outcome.setup = provisioned.setup ? "started" : "failed";
    return { worktree, outcome, ...(runScript && provisioned.setup ? { setup: provisioned.setup } : {}) };
  } catch {
    if (shared.length && !isAutoShared) outcome.shared = { linked: [], skipped: shared.map((path) => ({ path, reason: "failed" })) };
    if (runScript) outcome.setup = "failed";
    return { worktree, outcome };
  }
}

/**
 * $1 a directory. Prints MOSHI_MAIN and the main checkout. Git failures (including outside a
 * repository) keep their exit status; only successful output is piped into sed, as POSIX sh has
 * no pipefail.
 */
const MAIN_SCRIPT = String.raw`
list=$(git -C "$1" worktree list --porcelain) || exit "$?"
main=$(printf '%s\n' "$list" | sed -n '1s/^worktree //p')
[ -n "$main" ] || exit 4
printf 'MOSHI_MAIN\n%s\n' "$main"
`;

/**
 * The main checkout of the repository `directory` is in, on the host; undefined when it is in no
 * repository as explicitly reported by the host. A git that fails, or an answer that cannot be
 * read, throws.
 */
export async function resolveMainCheckout(runner: RemoteCommandRunner, host: HostRecord, directory: string): Promise<string | undefined> {
  if (!isRemotePath(directory)) return undefined;
  const result = await runner.run(host, ["sh", "-c", MAIN_SCRIPT, "moshi-worktree-main", directory], { timeoutMs: 20_000 });
  if (result.exitCode !== 0) throw new Error(`查询仓库失败（退出码 ${result.exitCode}）`);
  const lines = result.stdout.split("\n");
  if (lines.includes("MOSHI_NOT_GIT")) return undefined;
  const at = lines.indexOf("MOSHI_MAIN");
  const main = at >= 0 ? lines[at + 1]?.trim() ?? "" : "";
  if (!isRemotePath(main)) throw new Error("读不懂主机返回的仓库位置");
  return main;
}

function isRemotePath(value: string): boolean {
  return typeof value === "string" && value.startsWith("/") && value.length <= 4_096 && !/[\u0000-\u001f\u007f]/u.test(value);
}
