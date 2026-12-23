import { homedir } from "node:os";
import { realpath, stat } from "node:fs/promises";
import { mergeGitNumstat, parseGitCommitFiles, parseGitLog } from "../workbench/GitReadService";
import { posix } from "node:path";
import type { HostRecord } from "../../shared/contracts";
import type {
  SurfaceDirCreateRequest,
  SurfaceEntryDeleteRequest,
  SurfaceEntryRenameRequest,
  SurfaceFileCreateRequest,
  SurfaceGitBranchOpRequest,
  SurfaceGitCommitOpRequest,
  SurfaceGitHunkRequest,
  SurfaceGitLogSearchCommit,
  SurfaceGitLogSearchRequest,
  SurfaceGitStashEntry,
  SurfaceGitStashRefRequest,
  SurfaceGitTagRequest,
  SurfaceGitWorktreeEntry,
  SurfaceRevealPathRequest,
  SurfaceFileListRequest,
  SurfaceFileListResult,
  SurfaceFileWriteRequest,
  SurfaceFileWriteResult,
  SurfaceGitActionResult,
  SurfaceGitBlameRequest,
  SurfaceGitBlameResult,
  SurfaceGitCheckoutRequest,
  SurfaceGitCommitRequest,
  SurfaceGitCommitResult,
  SurfaceGitCompareFile,
  SurfaceGitCompareRequest,
  SurfaceGitCreateBranchRequest,
  SurfaceGitFileHistoryEntry,
  SurfaceGitFileHistoryRequest,
  SurfaceGitFilePairRequest,
  SurfaceGitFilePairResult,
  SurfaceGitGutterRequest,
  SurfaceGitGutterResult,
  SurfaceGitMutationRequest,
  SurfaceGitStashRequest,
  SurfaceSymbolDefRequest,
  SurfaceSymbolDefResult,
  SurfaceSymbolLocation,
  SurfaceTodoItem,
  SurfaceTodoScanRequest,
} from "../../shared/surface-workbench";
import { INDEX_EXCLUDED, WorkspaceSymbolIndexService } from "./WorkspaceSymbolIndexService";
import type { RemoteCommandRunner } from "../providers/ccmux/ssh-runner";

const MAX_WRITE_BYTES = 4 * 1024 * 1024;
const MAX_DIFF_PAIR_BYTES = 2 * 1024 * 1024;

const WRITE_FILE_SCRIPT = String.raw`
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
decode_stdin() {
  if base64 --decode </dev/null >/dev/null 2>&1; then base64 --decode; else base64 -D; fi
}
file=$1
if [ -z "$file" ]; then
  printf 'ERR\tINVALID_PATH\n'
  exit 0
fi
dir=$(dirname -- "$file")
if [ ! -d "$dir" ]; then
  printf 'ERR\tNO_DIR\n'
  exit 0
fi
umask 077
tmp=$(mktemp "$dir/.moshi-tmp.XXXXXX" 2>/dev/null) || {
  printf 'ERR\tWRITE_FAILED\n'
  exit 0
}
if decode_stdin > "$tmp" 2>/dev/null; then
  if [ -e "$file" ]; then
    if ! chmod --reference="$file" "$tmp" 2>/dev/null; then
      mode=$(stat -f '%Lp' -- "$file" 2>/dev/null || stat -c '%a' -- "$file" 2>/dev/null || true)
      if [ -n "$mode" ]; then
        chmod "$mode" -- "$tmp" 2>/dev/null || true
      fi
    fi
  else
    chmod 644 -- "$tmp" 2>/dev/null || true
  fi
  if mv -f -- "$tmp" "$file" 2>/dev/null; then
    size=$(stat -c '%s' -- "$file" 2>/dev/null || stat -f '%z' "$file" 2>/dev/null || printf '0')
    modified=$(stat -c '%Y' -- "$file" 2>/dev/null || stat -f '%m' "$file" 2>/dev/null || printf '0')
    printf 'OK\t%s\t%s\n' "$size" "$modified"
  else
    rm -f -- "$tmp" 2>/dev/null || true
    printf 'ERR\tWRITE_FAILED\n'
  fi
else
  rm -f -- "$tmp" 2>/dev/null || true
  printf 'ERR\tDECODE_FAILED\n'
fi
`;

const GIT_FILE_PAIR_SCRIPT = String.raw`
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
root=$1
rel=$2
limit=$3
rev=$4
base_rev=$5
orig_rel=$6
if [ -z "$orig_rel" ]; then orig_rel=$rel; fi
if [ ! -d "$root" ]; then
  printf 'ERR\tNO_REPO\n'
  exit 0
fi
orig_present=0
mod_present=0
idx_present=0
orig_b64=""
mod_b64=""
idx_b64=""

if [ -n "$rev" ]; then
  orig_ref="$rev^1"
  if [ -n "$base_rev" ]; then orig_ref="$base_rev"; fi
  if git -C "$root" cat-file -e "$orig_ref:$orig_rel" 2>/dev/null; then
    orig_size=$(git -C "$root" cat-file -s "$orig_ref:$orig_rel" 2>/dev/null || printf '0')
    if [ "$orig_size" -le "$limit" ] 2>/dev/null; then
      orig_present=1
      orig_b64=$(git -C "$root" show "$orig_ref:$orig_rel" 2>/dev/null | base64 | tr -d '\r\n')
    else
      printf 'ERR\tTOO_LARGE\n'
      exit 0
    fi
  fi
  if git -C "$root" cat-file -e "$rev:$rel" 2>/dev/null; then
    mod_size=$(git -C "$root" cat-file -s "$rev:$rel" 2>/dev/null || printf '0')
    if [ "$mod_size" -le "$limit" ] 2>/dev/null; then
      mod_present=1
      mod_b64=$(git -C "$root" show "$rev:$rel" 2>/dev/null | base64 | tr -d '\r\n')
    else
      printf 'ERR\tTOO_LARGE\n'
      exit 0
    fi
  fi
else
  abs="$root/$rel"
  if git -C "$root" cat-file -e "HEAD:$rel" 2>/dev/null; then
    orig_size=$(git -C "$root" cat-file -s "HEAD:$rel" 2>/dev/null || printf '0')
    if [ "$orig_size" -le "$limit" ] 2>/dev/null; then
      orig_present=1
      orig_b64=$(git -C "$root" show "HEAD:$rel" 2>/dev/null | base64 | tr -d '\r\n')
    else
      printf 'ERR\tTOO_LARGE\n'
      exit 0
    fi
  fi
  if git -C "$root" cat-file -e ":0:$rel" 2>/dev/null; then
    idx_size=$(git -C "$root" cat-file -s ":0:$rel" 2>/dev/null || printf '0')
    if [ "$idx_size" -le "$limit" ] 2>/dev/null; then
      idx_present=1
      idx_b64=$(git -C "$root" show ":0:$rel" 2>/dev/null | base64 | tr -d '\r\n')
    else
      printf 'ERR\tTOO_LARGE\n'
      exit 0
    fi
  fi
  if [ -f "$abs" ] && [ -r "$abs" ]; then
    mod_size=$(stat -c '%s' -- "$abs" 2>/dev/null || stat -f '%z' "$abs" 2>/dev/null || printf '0')
    if [ "$mod_size" -le "$limit" ] 2>/dev/null; then
      mod_present=1
      mod_b64=$(base64 < "$abs" | tr -d '\r\n')
    else
      printf 'ERR\tTOO_LARGE\n'
      exit 0
    fi
  fi
fi

printf 'OK\t%s\t%s\t%s\n' "$orig_present" "$mod_present" "$idx_present"
printf 'ORIG\t%s\n' "$orig_b64"
printf 'MOD\t%s\n' "$mod_b64"
printf 'IDX\t%s\n' "$idx_b64"
`;

const GIT_BLAME_SCRIPT = String.raw`
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
root=$1
rel=$2
line=$3
git --literal-pathspecs -C "$root" blame --porcelain -L "$line,$line" -- "$rel" 2>/dev/null || true
`;

const GIT_GUTTER_SCRIPT = String.raw`
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
root=$1
rel=$2
git --literal-pathspecs -C "$root" --no-pager diff --no-ext-diff --no-color -U0 HEAD -- "$rel" 2>/dev/null || true
`;

const GIT_FILE_HISTORY_SCRIPT = String.raw`
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
root=$1
rel=$2
limit=$3
git --literal-pathspecs -C "$root" log --follow -n "$limit" --date=iso-strict '--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1e' -- "$rel" 2>/dev/null || true
`;

const FILE_LIST_SCRIPT = String.raw`
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
root=$1
limit=$2
if [ ! -d "$root" ]; then exit 0; fi
cd -- "$root" || exit 0
if command -v rg >/dev/null 2>&1; then
  rg --files --hidden --glob '!.git' --glob '!node_modules' --glob '!dist' --glob '!out' --glob '!.next' 2>/dev/null | head -n "$limit"
elif git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git ls-files --cached --others --exclude-standard 2>/dev/null | head -n "$limit"
else
  find . -maxdepth 6 -type f -not -path '*/.git/*' -not -path '*/node_modules/*' 2>/dev/null | sed 's|^\./||' | head -n "$limit"
fi
`;

const REFERENCE_SCRIPT = String.raw`
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
root=$1
symbol=$2
current=$3
sibling=$4
cd -- "$root" || exit 1
if command -v rg >/dev/null 2>&1; then
  search_rg() {
    rg -w --vimgrep -F --max-filesize 1M --no-messages --glob '!{.git,node_modules,target,build,dist,out,.venv,__pycache__,.next,vendor,third_party}' -- "$symbol" "$@"
  }
  {
    for file in "$current" "$sibling"; do
      if [ -n "$file" ] && [ -f "./$file" ]; then search_rg "./$file"; fi
    done
    search_rg .
  } | head -n 12000
elif git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  set -- .
  for dir in .git node_modules target build dist out .venv __pycache__ .next vendor third_party; do
    set -- "$@" ":(exclude,glob)**/$dir/**"
  done
  {
    for file in "$current" "$sibling"; do
      if [ -n "$file" ] && [ -f "./$file" ]; then git --literal-pathspecs grep -n -I --column -w -F -e "$symbol" -- "$file"; fi
    done
    git grep -n -I --column -w -F -e "$symbol" -- "$@"
  } | head -n 12000
else
  search_grep() {
    grep -rnI -w -F \
      --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=target \
      --exclude-dir=build --exclude-dir=dist --exclude-dir=out \
      --exclude-dir=.venv --exclude-dir=__pycache__ --exclude-dir=.next \
      --exclude-dir=vendor --exclude-dir=third_party \
      -e "$symbol" "$@" 2>/dev/null || true
  }
  {
    for file in "$current" "$sibling"; do
      if [ -n "$file" ] && [ -f "./$file" ]; then grep -nI -H -w -F -e "$symbol" -- "./$file" 2>/dev/null || true; fi
    done
    search_grep .
  } | head -n 12000
fi
`;

const RG_PATTERN_SCRIPT = String.raw`
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
root=$1
pattern=$2
max_lines=$3
if [ -z "$root" ] || [ ! -d "$root" ]; then
  exit 0
fi
cd -- "$root" || exit 0
if command -v rg >/dev/null 2>&1; then
  rg --json --max-filesize 1M --no-messages --case-sensitive --glob '!{.git,node_modules,build,dist,out,target,.venv,__pycache__,.next,vendor,third_party}/**' -e "$pattern" .
elif git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git grep -n -I --column -E "$pattern" | head -n "$max_lines"
fi
exit 0
`;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function assertSafeAbsPath(path: string, label: string): string {
  if (!path.startsWith("/") || path.split("/").includes("..") || /[\0\r\n]/u.test(path)) {
    throw new Error(`Invalid ${label}`);
  }
  return posix.resolve(path);
}

function assertSafeRelPath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.includes("..") || /[\0\r\n]/u.test(trimmed)) {
    throw new Error("Invalid relative path");
  }
  return trimmed;
}

function assertSafeGitReadPath(path: string): string {
  if (!path || path.length > 4096 || path.includes("\0") || path.startsWith("/") || path.split("/").includes("..")) throw new Error("Invalid relative path");
  return path;
}

function assertSafeRevision(rev: string): string {
  const trimmed = rev.trim();
  if (!/^[a-zA-Z0-9._/@~^-]{1,128}$/u.test(trimmed) || trimmed.startsWith("-")) {
    throw new Error("Invalid git revision");
  }
  return trimmed;
}

function safeEntryPath(path: string): string {
  const safePath = assertSafeAbsPath(path, "entry path");
  if (safePath === "/") throw new Error("Refusing to modify the filesystem root");
  return safePath;
}

function safeSingleRevision(value: string): string {
  const revision = assertSafeRevision(value);
  if (revision.startsWith("^") || revision.includes("..") || /\^(?:@|-\d*)$/u.test(revision)) {
    throw new Error("Expected a single git revision");
  }
  return revision;
}

function safeRefName(value: string): string {
  const name = assertSafeRevision(value);
  if (/[~^]/u.test(name) || name.includes("..") || name.endsWith(".") || name === "@" ||
      name.split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".lock"))) {
    throw new Error("Invalid git ref name");
  }
  return name;
}

function safeBranchName(value: string): string {
  return safeRefName(assertSafeRevision(value).replace(/^refs\/(?:heads|remotes\/origin)\//u, ""));
}

function safeStashRef(ref: string): string {
  if (!/^stash@\{\d+\}$/u.test(ref) || /[\r\n]/u.test(ref)) throw new Error("Invalid git stash reference");
  return ref;
}

const DECODE_STDIN = String.raw`
decode_stdin() {
  if base64 --decode </dev/null >/dev/null 2>&1; then base64 --decode; else base64 -D; fi
}
`;

const CREATE_FILE_SCRIPT = String.raw`
set -eu
umask 077
file=$1
dir=$(dirname -- "$file")
mkdir -p -- "$dir"
if [ -e "$file" ] || [ -L "$file" ]; then echo EEXIST; exit 0; fi
tmp=$(mktemp "$dir/.moshi-create.XXXXXX")
trap 'rm -f -- "$tmp"' EXIT
` + DECODE_STDIN + String.raw`
decode_stdin > "$tmp"
chmod 644 "$tmp"
# link(2) publishes the completed file and atomically refuses an existing destination.
if ! link "$tmp" "$file"; then
  if [ -e "$file" ] || [ -L "$file" ]; then echo EEXIST; else exit 1; fi
fi
`;

// Git normally C-quotes non-ASCII bytes in patch headers (core.quotePath).
function patchPathSpellings(path: string): string[] {
  const quoted = path.replace(/["\\\t]|[^\x20-\x7e]/gu, (c) => {
    if (c === "\t") return "\\t";
    if (c === '"' || c === "\\") return "\\" + c;
    return [...Buffer.from(c)].map(byte => "\\" + byte.toString(8).padStart(3, "0")).join("");
  });
  return [path, '"' + quoted + '"'];
}

// Only accept a text diff for the named file. Count hunk body lines so a second
// file header cannot be smuggled in after a syntactically complete hunk.
function validateHunk(req: SurfaceGitHunkRequest): void {
  const path = assertSafeRelPath(req.relativePath);
  const invalid = () => new Error("Invalid unified diff for the requested file");
  if (path.split("/").some((part) => !part || part === "." || part.toLowerCase() === ".git") ||
      /[\x00-\x1f]/u.test(path) || req.patch.includes("\0") || Buffer.byteLength(req.patch) > MAX_WRITE_BYTES) throw invalid();
  const before = patchPathSpellings("a/" + path);
  const after = patchPathSpellings("b/" + path);
  const lines = req.patch.split("\n");
  if (lines.at(-1) === "") lines.pop();
  let i = 0;
  if (before.some((old) => after.some((next) => lines[i] === `diff --git ${old} ${next}`))) i++;
  while (/^(?:index [a-f\d]+\.\.[a-f\d]+(?: 100(?:644|755))?|(?:new|deleted) file mode 100(?:644|755))$/iu.test(lines[i] ?? "")) i++;
  const oldPath = lines[i++]?.replace(/\t$/u, "");
  const newPath = lines[i++]?.replace(/\t$/u, "");
  if ((!before.some((p) => oldPath === "--- " + p) && oldPath !== "--- /dev/null") ||
      (!after.some((p) => newPath === "+++ " + p) && newPath !== "+++ /dev/null") ||
      (oldPath === "--- /dev/null" && newPath === "+++ /dev/null") || i >= lines.length) throw invalid();
  while (i < lines.length) {
    const header = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?: .*)?$/u.exec(lines[i++]);
    if (!header) throw invalid();
    let oldCount = Number(header[1] ?? 1);
    let newCount = Number(header[2] ?? 1);
    while (oldCount || newCount) {
      const prefix = lines[i++]?.[0];
      if (prefix !== " " && prefix !== "+" && prefix !== "-") throw invalid();
      if (prefix !== "+") oldCount--;
      if (prefix !== "-") newCount--;
      if (oldCount < 0 || newCount < 0) throw invalid();
      if (lines[i] === "\\ No newline at end of file") i++;
    }
  }
}

function isBinaryBuffer(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 8_192);
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function parseUnifiedZeroGutter(diffText: string): SurfaceGitGutterResult {
  const added = new Set<number>();
  const modified = new Set<number>();
  const deleted = new Set<number>();
  const hunkRe = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;
  for (const line of diffText.split("\n")) {
    const m = hunkRe.exec(line);
    if (!m) continue;
    const oldCount = m[2] !== undefined ? Number(m[2]) : 1;
    const newStart = Number(m[3]);
    const newCount = m[4] !== undefined ? Number(m[4]) : 1;
    if (oldCount === 0 && newCount > 0) {
      for (let i = 0; i < newCount; i += 1) added.add(newStart + i);
    } else if (newCount === 0 && oldCount > 0) {
      deleted.add(Math.max(1, newStart));
    } else if (newCount > 0) {
      for (let i = 0; i < newCount; i += 1) modified.add(newStart + i);
    }
  }
  return {
    added: [...added].sort((a, b) => a - b),
    modified: [...modified].sort((a, b) => a - b),
    deleted: [...deleted].sort((a, b) => a - b),
  };
}

export function parseGitBlamePorcelain(output: string): SurfaceGitBlameResult | null {
  const lines = output.split("\n");
  const header = lines[0]?.trim();
  if (!header) return null;
  const commit = header.split(/\s+/u)[0] ?? "";
  if (!/^[0-9a-f]{7,40}$/u.test(commit)) return null;
  const uncommitted = /^0+$/u.test(commit);
  let author = uncommitted ? "Not Committed Yet" : "";
  let authorTime = 0;
  let summary = "";
  for (const raw of lines.slice(1)) {
    if (raw.startsWith("author ")) author = raw.slice("author ".length).trim();
    else if (raw.startsWith("author-time ")) authorTime = Number(raw.slice("author-time ".length).trim()) || 0;
    else if (raw.startsWith("summary ")) summary = raw.slice("summary ".length).trim();
  }
  return {
    commit,
    shortHash: uncommitted ? "uncommitted" : commit.slice(0, 7),
    author: author || "Unknown",
    authorTime,
    summary,
    uncommitted,
  };
}

function parseRgLocations(
  stdout: string,
  root: string,
  symbol: string,
  kind: "definition" | "reference",
): SurfaceSymbolLocation[] {
  const locations: SurfaceSymbolLocation[] = [];
  const seen = new Set<string>();
  for (const raw of stdout.split("\n")) {
    if (!raw) continue;
    if (raw.startsWith("{")) {
      try {
        const parsed = JSON.parse(raw) as {
          type?: string;
          data?: {
            path?: { text?: string };
            line_number?: number;
            lines?: { text?: string };
            submatches?: Array<{ start?: number }>;
          };
        };
        if (parsed.type !== "match" || !parsed.data?.path?.text || !parsed.data.line_number) continue;
        const rel = parsed.data.path.text.replace(/^\.\//u, "");
        const abs = rel.startsWith("/") ? rel : posix.join(root, rel);
        const lineNum = parsed.data.line_number;
        const key = `${abs}:${lineNum}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const lineText = parsed.data.lines?.text ?? "";
        const col = (parsed.data.submatches?.[0]?.start ?? Math.max(0, lineText.indexOf(symbol))) + 1;
        locations.push({
          path: abs,
          relativePath: rel,
          line: lineNum,
          column: col,
          preview: lineText.trim().slice(0, 180),
          kind,
        });
      } catch {
        // ignore malformed JSON
      }
    } else {
      const m = /^([^:]+):(\d+):(?:(\d+):)?(.*)$/u.exec(raw);
      if (!m) continue;
      const rel = m[1].replace(/^\.\//u, "");
      const abs = rel.startsWith("/") ? rel : posix.join(root, rel);
      const lineNum = Number(m[2]);
      const key = `${abs}:${lineNum}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const text = m[4] ?? "";
      locations.push({
        path: abs,
        relativePath: rel,
        line: lineNum,
        column: m[3] ? Number(m[3]) : Math.max(1, text.indexOf(symbol) + 1),
        preview: text.trim().slice(0, 180),
        kind,
      });
    }
  }
  return locations;
}

export class LiteCodeService {
  private readonly index: WorkspaceSymbolIndexService;
  constructor(private readonly runner: RemoteCommandRunner, index?: WorkspaceSymbolIndexService) {
    this.index = index ?? new WorkspaceSymbolIndexService(runner);
  }

  async writeFile(host: HostRecord, req: SurfaceFileWriteRequest): Promise<SurfaceFileWriteResult> {
    const safePath = assertSafeAbsPath(req.path, "file path");
    const buf = Buffer.from(req.content, "utf8");
    if (buf.byteLength > MAX_WRITE_BYTES) {
      throw new Error("File content exceeds 4 MB safety limit");
    }
    const b64 = buf.toString("base64");
    const res = await this.runner.run(
      host,
      ["sh", "-c", WRITE_FILE_SCRIPT, "moshi-lite-write", safePath],
      { timeoutMs: 20_000, stdin: b64 },
    );
    const [status, a, b] = res.stdout.trim().split("\t");
    if (status !== "OK") {
      throw new Error(`Failed to save file (${a || "unknown error"})`);
    }
    this.index.updateFile(host, safePath, req.content);
    return {
      path: safePath,
      size: Number(a) || buf.byteLength,
      modifiedAt: Number(b) || Math.floor(Date.now() / 1000),
    };
  }

  private async runChecked(host: HostRecord, argv: string[], stdin?: string): Promise<string> {
    const result = await this.runner.run(host, argv, { timeoutMs: 20_000, stdin });
    if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "Host command failed");
    return result.stdout;
  }

  async createFile(host: HostRecord, req: SurfaceFileCreateRequest): Promise<void> {
    const path = safeEntryPath(req.path);
    const content = req.content ?? "";
    const bytes = Buffer.from(content, "utf8");
    if (bytes.length > MAX_WRITE_BYTES) throw new Error("File content exceeds 4 MB safety limit");
    const output = await this.runChecked(host, ["sh", "-c", CREATE_FILE_SCRIPT, "moshi-create", path], bytes.toString("base64"));
    if (output.trim() === "EEXIST") throw new Error("EEXIST: target already exists");
    this.index.updateFile(host, path, content);
  }

  async createDir(host: HostRecord, req: SurfaceDirCreateRequest): Promise<void> {
    await this.runChecked(host, ["mkdir", "-p", "--", safeEntryPath(req.path)]);
  }

  async renameEntry(host: HostRecord, req: SurfaceEntryRenameRequest): Promise<void> {
    const oldPath = safeEntryPath(req.oldPath);
    const newPath = safeEntryPath(req.newPath);
    if (newPath.startsWith(oldPath + "/")) throw new Error("Cannot move an entry inside itself");
    const script = String.raw`
set -eu
if [ -e "$2" ] || [ -L "$2" ]; then echo EEXIST; exit 0; fi
mkdir -p -- "$(dirname -- "$2")"
mv -n -- "$1" "$2"
if [ -e "$1" ] || [ -L "$1" ]; then echo EEXIST; fi
`;
    if ((await this.runChecked(host, ["sh", "-c", script, "moshi-rename", oldPath, newPath])).trim() === "EEXIST") {
      throw new Error("EEXIST: target already exists");
    }
  }

  async deleteEntry(host: HostRecord, isLocal: boolean, req: SurfaceEntryDeleteRequest): Promise<void> {
    const path = safeEntryPath(req.path);
    if (isLocal) {
      const target = posix.join(await realpath(posix.dirname(path)), posix.basename(path));
      const home = await realpath(homedir());
      if (target === home || home.startsWith(target + "/")) throw new Error("Refusing to delete the home directory");
      // APFS volumes can expose the same directory through a different spelling or mount.
      const targetStat = await stat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      const protectedDirs = await Promise.all([stat("/"), stat(home)]);
      if (targetStat && protectedDirs.some(dir => dir.dev === targetStat.dev && dir.ino === targetStat.ino)) {
        throw new Error("Refusing to delete root or the home directory");
      }
      if (req.useTrash !== false) {
        const { shell } = await import("electron");
        await shell.trashItem(path);
        return;
      }
    }
    const script = String.raw`
set -eu
if [ -z "$HOME" ] || [ "$1" -ef "$HOME" ] || [ "$1" -ef / ]; then echo UNSAFE; exit 0; fi
dir=$(cd -P -- "$(dirname -- "$1")" && pwd -P)
home=$(cd -P -- "$HOME" && pwd -P)
target="$dir/$(basename -- "$1")"
if [ "$dir" = / ]; then target="/$(basename -- "$1")"; fi
case "$home/" in "$target/"*) echo UNSAFE; exit 0;; esac
rm -rf -- "$1"
`;
    if ((await this.runChecked(host, ["sh", "-c", script, "moshi-delete", path])).trim() === "UNSAFE") {
      throw new Error("Refusing to delete the home directory");
    }
  }

  async revealInFinder(_host: HostRecord, isLocal: boolean, req: SurfaceRevealPathRequest): Promise<void> {
    if (!isLocal) throw new Error("Reveal in Finder is available for local files only");
    const path = assertSafeAbsPath(req.path, "entry path");
    const { shell } = await import("electron");
    shell.showItemInFolder(path);
  }

  async listFiles(host: HostRecord, req: SurfaceFileListRequest): Promise<SurfaceFileListResult> {
    const root = assertSafeAbsPath(req.rootPath, "root path");
    const limit = Math.min(Math.max(req.limit ?? 3000, 100), 10000);
    const res = await this.runner.run(
      host,
      ["sh", "-c", FILE_LIST_SCRIPT, "moshi-lite-files", root, String(limit + 1)],
      { timeoutMs: 12_000 },
    );
    const all = res.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
    return {
      rootPath: root,
      files: all.slice(0, limit),
      truncated: all.length > limit,
    };
  }

  async readGitFilePair(host: HostRecord, req: SurfaceGitFilePairRequest): Promise<SurfaceGitFilePairResult> {
    const root = assertSafeAbsPath(req.repositoryPath, "repository path");
    const rel = assertSafeGitReadPath(req.relativePath);
    const safeRev = req.revision ? assertSafeRevision(req.revision) : "";
    const safeBaseRev = req.baseRevision ? assertSafeRevision(req.baseRevision) : "";
    const res = await this.runner.run(
      host,
      ["sh", "-c", GIT_FILE_PAIR_SCRIPT, "moshi-lite-diff-pair", root, rel, String(MAX_DIFF_PAIR_BYTES), safeRev, safeBaseRev, req.originalRelativePath === undefined ? rel : assertSafeGitReadPath(req.originalRelativePath)],
      { timeoutMs: 20_000 },
    );
    const lines = res.stdout.split("\n");
    const head = (lines[0] ?? "").split("\t");
    if (head[0] !== "OK") {
      throw new Error(`Unable to read Git file pair (${head[1] || "unknown"})`);
    }
    const origPresent = head[1] === "1";
    const modPresent = head[2] === "1";
    const hasIdxColumn = head.length >= 4;
    const idxPresent = hasIdxColumn && head[3] === "1";
    const origLine = lines.find((line) => line.startsWith("ORIG\t"))?.slice(5) ?? "";
    const modLine = lines.find((line) => line.startsWith("MOD\t"))?.slice(4) ?? "";
    const idxLine = lines.find((line) => line.startsWith("IDX\t"))?.slice(4) ?? "";
    const origBuf = origPresent && origLine ? Buffer.from(origLine, "base64") : Buffer.alloc(0);
    const modBuf = modPresent && modLine ? Buffer.from(modLine, "base64") : Buffer.alloc(0);
    const idxBuf = idxPresent && idxLine ? Buffer.from(idxLine, "base64") : Buffer.alloc(0);
    const binary = isBinaryBuffer(origBuf) || isBinaryBuffer(modBuf) || isBinaryBuffer(idxBuf);
    return {
      repositoryPath: root,
      relativePath: rel,
      absolutePath: posix.join(root, rel),
      original: binary ? "" : origBuf.toString("utf8"),
      modified: binary ? "" : modBuf.toString("utf8"),
      ...(hasIdxColumn && !safeRev ? { staged: binary ? "" : idxBuf.toString("utf8"), hasStagedBlob: idxPresent } : {}),
      isNew: !origPresent && modPresent,
      isDeleted: origPresent && !modPresent,
      isBinary: binary,
      ...(safeRev ? { revision: safeRev } : {}),
    };
  }

  async gitStage(host: HostRecord, req: SurfaceGitMutationRequest): Promise<void> {
    const root = assertSafeAbsPath(req.repositoryPath, "repository path");
    const args = req.relativePath
      ? ["git", "--literal-pathspecs", "-C", root, "add", "--", assertSafeRelPath(req.relativePath)]
      : ["git", "-C", root, "add", "-A"];
    await this.runner.run(host, args, { timeoutMs: 15_000 });
  }

  async gitUnstage(host: HostRecord, req: SurfaceGitMutationRequest): Promise<void> {
    const root = assertSafeAbsPath(req.repositoryPath, "repository path");
    const args = req.relativePath
      ? ["git", "--literal-pathspecs", "-C", root, "reset", "HEAD", "--", assertSafeRelPath(req.relativePath)]
      : ["git", "-C", root, "reset", "HEAD"];
    await this.runner.run(host, args, { timeoutMs: 15_000 });
  }

  async gitDiscard(host: HostRecord, req: SurfaceGitMutationRequest): Promise<void> {
    const root = assertSafeAbsPath(req.repositoryPath, "repository path");
    if (!req.relativePath) throw new Error("relativePath is required for discard");
    const rel = assertSafeRelPath(req.relativePath);
    // Restore ONLY working-tree changes from index (never wipe staged index changes!),
    // with --literal-pathspecs so special characters like :(glob)** cannot expand.
    const script = String.raw`
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
root=$1
rel=$2
if git --literal-pathspecs -C "$root" ls-files --error-unmatch -- "$rel" >/dev/null 2>&1; then
  git --literal-pathspecs -C "$root" restore --worktree -- "$rel" 2>/dev/null || git --literal-pathspecs -C "$root" checkout -- "$rel"
else
  rm -f -- "$root/$rel"
fi
`;
    await this.runner.run(host, ["sh", "-c", script, "moshi-git-discard", root, rel], { timeoutMs: 15_000 });
  }

  async gitCommit(host: HostRecord, req: SurfaceGitCommitRequest): Promise<SurfaceGitCommitResult> {
    const root = assertSafeAbsPath(req.repositoryPath, "repository path");
    const msg = req.message.trim();
    if (!msg) throw new Error("Commit message cannot be empty");
    const res = await this.runner.run(
      host,
      ["git", "-C", root, "commit", "-m", msg],
      { timeoutMs: 30_000 },
    );
    const combined = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
    if (res.exitCode !== 0) {
      throw new Error(combined || "git commit failed");
    }
    return { ok: true, output: combined };
  }

  private async runGitAction(
    host: HostRecord,
    repositoryPath: string,
    gitArgs: string[],
    timeoutMs = 30_000,
  ): Promise<SurfaceGitActionResult> {
    const root = assertSafeAbsPath(repositoryPath, "repository path");
    const res = await this.runner.run(host, ["git", "-C", root, ...gitArgs], { timeoutMs });
    const output = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
    if (res.exitCode !== 0) {
      throw new Error(output || `git ${gitArgs[0] ?? ""} failed`);
    }
    return { ok: true, output };
  }

  async gitCommitAmend(host: HostRecord, req: SurfaceGitCommitRequest): Promise<SurfaceGitActionResult> {
    const msg = req.message.trim();
    const args = msg ? ["commit", "--amend", "-m", msg] : ["commit", "--amend", "--no-edit"];
    return this.runGitAction(host, req.repositoryPath, args);
  }

  async gitUndoLastCommit(host: HostRecord, req: SurfaceGitMutationRequest): Promise<SurfaceGitActionResult> {
    return this.runGitAction(host, req.repositoryPath, ["reset", "--soft", "HEAD~1"]);
  }

  async gitPull(host: HostRecord, req: SurfaceGitMutationRequest): Promise<SurfaceGitActionResult> {
    return this.runGitAction(host, req.repositoryPath, ["pull", "--ff-only"], 60_000);
  }

  async gitPush(host: HostRecord, req: SurfaceGitMutationRequest): Promise<SurfaceGitActionResult> {
    return this.runGitAction(host, req.repositoryPath, ["push"], 60_000);
  }

  async gitFetch(host: HostRecord, req: SurfaceGitMutationRequest): Promise<SurfaceGitActionResult> {
    return this.runGitAction(host, req.repositoryPath, ["fetch", "--all", "--prune"], 60_000);
  }

  async gitCheckout(host: HostRecord, req: SurfaceGitCheckoutRequest): Promise<SurfaceGitActionResult> {
    const raw = assertSafeRevision(req.branch);
    const cleaned = raw.replace(/^refs\/heads\//u, "").replace(/^refs\/remotes\/origin\//u, "");
    // Re-validate AFTER stripping ref prefixes so refs/remotes/origin/--force cannot inject flags!
    const safeBranch = assertSafeRevision(cleaned);
    if (safeBranch.includes("..")) throw new Error("Invalid git branch name");
    return this.runGitAction(host, req.repositoryPath, ["checkout", safeBranch, "--"]);
  }

  async gitCreateBranch(host: HostRecord, req: SurfaceGitCreateBranchRequest): Promise<SurfaceGitActionResult> {
    const name = assertSafeRevision(req.name);
    if (name.includes("..")) throw new Error("Invalid git branch name");
    const args = req.startPoint
      ? ["checkout", "-b", name, assertSafeRevision(req.startPoint), "--"]
      : ["checkout", "-b", name];
    return this.runGitAction(host, req.repositoryPath, args);
  }

  async gitStashPush(host: HostRecord, req: SurfaceGitStashRequest): Promise<SurfaceGitActionResult> {
    const msg = req.message?.trim();
    const args = msg ? ["stash", "push", "-u", "-m", msg] : ["stash", "push", "-u"];
    return this.runGitAction(host, req.repositoryPath, args);
  }

  async gitStashPop(host: HostRecord, req: SurfaceGitMutationRequest): Promise<SurfaceGitActionResult> {
    return this.runGitAction(host, req.repositoryPath, ["stash", "pop"]);
  }

  private async applyHunk(host: HostRecord, req: SurfaceGitHunkRequest, flags: string[]): Promise<void> {
    const root = assertSafeAbsPath(req.repositoryPath, "repository path");
    validateHunk(req);
    const script = DECODE_STDIN + String.raw`
set -eu
umask 077
tmp=$(mktemp "/tmp/moshi-hunk.XXXXXX")
trap 'rm -f -- "$tmp"' EXIT
decode_stdin > "$tmp"
expected=$1
shift
# Verify the path as Git itself interprets the patch before changing any state.
stats=$(git -C "$2" apply --numstat -z --unidiff-zero - < "$tmp" | tr '\000' '\n' | cut -f3-)
if [ "$stats" != "$expected" ]; then echo 'Invalid patch target' >&2; exit 1; fi
git "$@" < "$tmp"
`;
    await this.runChecked(host, ["sh", "-c", script, "moshi-hunk", req.relativePath, "-C", root, "apply", ...flags,
      "--unidiff-zero", "--whitespace=nowarn", "-"], Buffer.from(req.patch.endsWith("\n") ? req.patch : req.patch + "\n").toString("base64"));
  }

  gitStageHunk(host: HostRecord, req: SurfaceGitHunkRequest): Promise<void> {
    return this.applyHunk(host, req, ["--cached"]);
  }

  gitUnstageHunk(host: HostRecord, req: SurfaceGitHunkRequest): Promise<void> {
    return this.applyHunk(host, req, ["--cached", "-R"]);
  }

  gitRevertHunk(host: HostRecord, req: SurfaceGitHunkRequest): Promise<void> {
    return this.applyHunk(host, req, ["-R"]);
  }

  async gitCherryPick(host: HostRecord, req: SurfaceGitCommitOpRequest): Promise<SurfaceGitActionResult> {
    return this.runGitAction(host, req.repositoryPath, ["cherry-pick", safeSingleRevision(req.revision)]);
  }

  async gitRevertCommit(host: HostRecord, req: SurfaceGitCommitOpRequest): Promise<SurfaceGitActionResult> {
    return this.runGitAction(host, req.repositoryPath, ["revert", "--no-edit", safeSingleRevision(req.revision)]);
  }

  async gitReset(host: HostRecord, req: SurfaceGitCommitOpRequest): Promise<SurfaceGitActionResult> {
    const mode = req.mode ?? "mixed";
    if (!["soft", "mixed", "hard"].includes(mode)) throw new Error("Invalid git reset mode");
    return this.runGitAction(host, req.repositoryPath, ["reset", `--${mode}`, safeSingleRevision(req.revision), "--"]);
  }

  async gitCreateTag(host: HostRecord, req: SurfaceGitTagRequest): Promise<SurfaceGitActionResult> {
    const args = ["tag"];
    if (req.message?.trim()) args.push("-a", "-m", req.message);
    args.push(safeRefName(req.name));
    if (req.revision !== undefined) args.push(safeSingleRevision(req.revision));
    return this.runGitAction(host, req.repositoryPath, args);
  }

  async gitDeleteTag(host: HostRecord, req: SurfaceGitTagRequest): Promise<SurfaceGitActionResult> {
    return this.runGitAction(host, req.repositoryPath, ["tag", "-d", safeRefName(req.name)]);
  }

  private gitRead(host: HostRecord, req: { repositoryPath: string }, args: string[]): Promise<string> {
    return this.runChecked(host, ["git", "-C", assertSafeAbsPath(req.repositoryPath, "repository path"), ...args]);
  }

  async gitTagList(host: HostRecord, req: SurfaceGitMutationRequest): Promise<string[]> {
    return (await this.gitRead(host, req, ["tag", "--list", "--sort=-creatordate"])).split("\n").filter(Boolean);
  }

  async gitDeleteBranch(host: HostRecord, req: SurfaceGitBranchOpRequest): Promise<SurfaceGitActionResult> {
    return this.runGitAction(host, req.repositoryPath, ["branch", req.force === true ? "-D" : "-d", safeBranchName(req.branch)]);
  }

  async gitRenameBranch(host: HostRecord, req: SurfaceGitBranchOpRequest): Promise<SurfaceGitActionResult> {
    return this.runGitAction(host, req.repositoryPath, ["branch", "-m", safeBranchName(req.branch), safeBranchName(req.newName ?? "")]);
  }

  async gitMergeBranch(host: HostRecord, req: SurfaceGitBranchOpRequest): Promise<SurfaceGitActionResult> {
    safeBranchName(req.branch);
    return this.runGitAction(host, req.repositoryPath, ["merge", "--no-edit", req.branch.trim()]);
  }

  async gitRebaseBranch(host: HostRecord, req: SurfaceGitBranchOpRequest): Promise<SurfaceGitActionResult> {
    safeBranchName(req.branch);
    return this.runGitAction(host, req.repositoryPath, ["rebase", req.branch.trim()]);
  }

  async gitStashList(host: HostRecord, req: SurfaceGitMutationRequest): Promise<SurfaceGitStashEntry[]> {
    const out = await this.gitRead(host, req, ["stash", "list", "--date=iso-strict", "--format=%aI%x00%gs"]);
    return out.split("\n").filter(Boolean).map((line, index) => {
      const [date, message] = line.split("\0");
      const branch = /^(?:WIP on|On) (.+?): /u.exec(message)?.[1];
      return { ref: `stash@{${index}}`, index, date, message, ...(branch ? { branch } : {}) };
    });
  }

  async gitStashShow(host: HostRecord, req: SurfaceGitStashRefRequest): Promise<SurfaceGitCompareFile[]> {
    const out = await this.gitRead(host, req, ["stash", "show", "--name-status", "--include-untracked", "-z", safeStashRef(req.stashRef)]);
    return parseGitCommitFiles(out).map(({ status, path }) => ({ status, path }));
  }

  async gitStashApply(host: HostRecord, req: SurfaceGitStashRefRequest): Promise<SurfaceGitActionResult> {
    return this.runGitAction(host, req.repositoryPath, ["stash", "apply", safeStashRef(req.stashRef)]);
  }

  async gitStashDrop(host: HostRecord, req: SurfaceGitStashRefRequest): Promise<SurfaceGitActionResult> {
    return this.runGitAction(host, req.repositoryPath, ["stash", "drop", safeStashRef(req.stashRef)]);
  }

  async gitWorktreeList(host: HostRecord, req: SurfaceGitMutationRequest): Promise<SurfaceGitWorktreeEntry[]> {
    const out = await this.gitRead(host, req, ["worktree", "list", "--porcelain", "-z"]);
    return out.split("\0\0").filter(Boolean).map((record) => {
      const fields = record.split("\0");
      const value = (prefix: string) => fields.find((field) => field.startsWith(prefix))?.slice(prefix.length);
      const branch = value("branch ")?.replace(/^refs\/heads\//u, "");
      return { path: value("worktree ") ?? "", head: value("HEAD ") ?? "", ...(branch ? { branch } : {}),
        ...(fields.includes("bare") ? { bare: true } : {}), ...(fields.includes("detached") ? { detached: true } : {}) };
    });
  }

  async gitLogSearch(host: HostRecord, req: SurfaceGitLogSearchRequest): Promise<SurfaceGitLogSearchCommit[]> {
    const limit = Number.isFinite(req.limit) ? Math.min(500, Math.max(1, Math.floor(req.limit!))) : 100;
    const args = ["log", "--topo-order", "-n", String(limit), "--format=%H%x1f%h%x1f%P%x1f%an%x1f%aI%x1f%D%x1f%s%x1e"];
    if (req.query.includes("\0")) throw new Error("Invalid Git log query");
    switch (req.mode ?? "message") {
      case "message": args.push("-i", `--grep=${req.query}`); break;
      case "author": args.push("-i", `--author=${req.query}`); break;
      case "code": args.push("-S", req.query); break;
      default: throw new Error("Invalid Git log search mode");
    }
    if (req.branch?.trim()) {
      safeBranchName(req.branch);
      args.push(req.branch.trim());
    } else {
      args.push("--all");
    }
    args.push("--");
    return parseGitLog(await this.gitRead(host, req, args)).map(({ parentHashes, authoredAt, ...commit }) =>
      ({ ...commit, parents: parentHashes, authorDate: authoredAt }));
  }

  async readDiffForCommitMessage(host: HostRecord, repositoryPath: string): Promise<string> {
    const root = assertSafeAbsPath(repositoryPath, "repository path");
    const script = String.raw`
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
root=$1
diff=$(git -C "$root" --no-pager diff --cached --no-color --stat -p 2>/dev/null | head -c 14000)
if [ -z "$diff" ]; then
  diff=$(git -C "$root" --no-pager diff HEAD --no-color --stat -p 2>/dev/null | head -c 14000)
fi
if [ -z "$diff" ]; then
  diff=$(git -C "$root" status --short 2>/dev/null | head -n 80)
fi
printf '%s' "$diff"
`;
    const res = await this.runner.run(host, ["sh", "-c", script, "moshi-git-diff-msg", root], { timeoutMs: 12_000 });
    return res.stdout.trim();
  }

  async gitBlame(host: HostRecord, req: SurfaceGitBlameRequest): Promise<SurfaceGitBlameResult | null> {
    const root = assertSafeAbsPath(req.repositoryPath, "repository path");
    const rel = assertSafeRelPath(req.relativePath);
    const line = Math.max(1, Math.floor(req.line));
    const res = await this.runner.run(
      host,
      ["sh", "-c", GIT_BLAME_SCRIPT, "moshi-git-blame", root, rel, String(line)],
      { timeoutMs: 8_000 },
    ).catch(() => ({ stdout: "", stderr: "" }));
    return parseGitBlamePorcelain(res.stdout);
  }

  async gitGutter(host: HostRecord, req: SurfaceGitGutterRequest): Promise<SurfaceGitGutterResult> {
    const root = assertSafeAbsPath(req.repositoryPath, "repository path");
    const rel = assertSafeRelPath(req.relativePath);
    const res = await this.runner.run(
      host,
      ["sh", "-c", GIT_GUTTER_SCRIPT, "moshi-git-gutter", root, rel],
      { timeoutMs: 8_000 },
    ).catch(() => ({ stdout: "", stderr: "" }));
    return parseUnifiedZeroGutter(res.stdout);
  }

  async gitFileHistory(
    host: HostRecord,
    req: SurfaceGitFileHistoryRequest,
  ): Promise<SurfaceGitFileHistoryEntry[]> {
    const root = assertSafeAbsPath(req.repositoryPath, "repository path");
    const rel = assertSafeRelPath(req.relativePath);
    const limit = Math.min(Math.max(req.limit ?? 40, 5), 100);
    const res = await this.runner.run(
      host,
      ["sh", "-c", GIT_FILE_HISTORY_SCRIPT, "moshi-git-file-history", root, rel, String(limit)],
      { timeoutMs: 12_000 },
    ).catch(() => ({ stdout: "", stderr: "" }));
    const entries: SurfaceGitFileHistoryEntry[] = [];
    for (const record of res.stdout.split("\x1e")) {
      const cleaned = record.replace(/^\r?\n+/u, "");
      if (!cleaned) continue;
      const [revision, shortRevision, author, date, subject] = cleaned.split("\x1f");
      if (!revision) continue;
      entries.push({
        revision,
        shortRevision: shortRevision || revision.slice(0, 7),
        author: author || "",
        date: date || "",
        subject: subject || "",
      });
    }
    return entries;
  }

  async gitCompareCommits(
    host: HostRecord,
    req: SurfaceGitCompareRequest,
  ): Promise<SurfaceGitCompareFile[]> {
    const root = assertSafeAbsPath(req.repositoryPath, "repository path");
    const fromRev = assertSafeRevision(req.fromRevision);
    const toRev = assertSafeRevision(req.toRevision);
    const [names, stats] = await Promise.all([
      this.runner.run(host, ["git", "-C", root, "--no-pager", "diff", "--name-status", "-z", "-M", fromRev, toRev, "--"], { timeoutMs: 15_000 }),
      this.runner.run(host, ["git", "-C", root, "--no-pager", "diff", "--numstat", "-z", "-M", fromRev, toRev, "--"], { timeoutMs: 15_000 }),
    ]);
    return mergeGitNumstat(parseGitCommitFiles(names.stdout), stats.stdout);
  }

  async findSymbolDefinitions(host: HostRecord, req: SurfaceSymbolDefRequest): Promise<SurfaceSymbolDefResult> {
    const started = Date.now();
    const root = assertSafeAbsPath(req.rootPath, "root path");
    const symbol = req.symbol.trim();
    await this.index.ready(host, root);
    const locations: SurfaceSymbolLocation[] = [];
    if (req.importSpecifier && req.currentFilePath) {
      const path = await this.index.resolveImport(host, root, req.currentFilePath, req.importSpecifier);
      if (path) locations.push({ path, relativePath: posix.relative(root, path), line: 1, column: 1, preview: req.importSpecifier, kind: "import" });
    }
    if (/^[A-Za-z_$][A-Za-z0-9_$]{0,96}$/u.test(symbol)) {
      locations.push(...this.index.definitions(host, root, symbol));
    }
    const sibling = req.currentFilePath ? await this.index.switchHeaderSource(host, { hostId: host.id, rootPath: root, path: req.currentFilePath }) : null;
    const rank = (loc: SurfaceSymbolLocation) => loc.kind === "import" ? -1 : loc.path === req.currentFilePath ? 0 : loc.path === sibling ? 1 : 2;
    locations.sort((a, b) => rank(a) - rank(b) || a.relativePath.length - b.relativePath.length);
    return { symbol, locations: locations.slice(0, 100), durationMs: Date.now() - started };
  }

  async findSymbolReferences(host: HostRecord, req: SurfaceSymbolDefRequest): Promise<SurfaceSymbolDefResult> {
    const started = Date.now();
    const root = assertSafeAbsPath(req.rootPath, "root path");
    const symbol = req.symbol.trim();
    if (!/^[A-Za-z_$][A-Za-z0-9_$]{0,96}$/u.test(symbol)) return { symbol, locations: [], durationMs: 0 };
    await this.index.ready(host, root);
    const sibling = req.currentFilePath ? await this.index.switchHeaderSource(host, { hostId: host.id, rootPath: root, path: req.currentFilePath }) : null;
    const relative = (path?: string | null) => {
      if (!path) return "";
      const rel = posix.relative(root, path);
      return rel.startsWith("../") || posix.isAbsolute(rel) || /[\0\r\n]/u.test(rel) ? "" : rel;
    };
    const result = await this.runner.run(host, ["sh", "-c", REFERENCE_SCRIPT, "moshi-lite-refs", root, symbol, relative(req.currentFilePath), relative(sibling)], { timeoutMs: 20_000 });
    const definitions = this.index.definitions(host, root, symbol);
    const definitionLines = new Set(definitions.map((d) => `${d.path}:${d.line}`));
    // vimgrep emits one row per occurrence. Preserve distinct columns, including
    // UTF-8 matches after non-ASCII text, while the UI navigates in UTF-16 columns.
    const locations: SurfaceSymbolLocation[] = [];
    const seen = new Set<string>();
    for (const raw of result.stdout.split("\n")) {
      const match = /^(.*?):(\d+):(?:(\d+):)?(.*)$/u.exec(raw);
      if (!match) continue;
      const rel = match[1].replace(/^\.\//u, "");
      if (rel.split("/").some((part) => INDEX_EXCLUDED.has(part))) continue;
      const path = posix.join(root, rel);
      for (const occurrence of match[4].matchAll(new RegExp(`(?<![\\p{L}\\p{N}_$])${escapeRegex(symbol)}(?![\\p{L}\\p{N}_$])`, "gu"))) {
        const column = occurrence.index! + 1;
        const key = `${path}:${match[2]}:${column}`;
        if (seen.has(key)) continue;
        seen.add(key);
        locations.push({ path, relativePath: rel, line: Number(match[2]), column, preview: match[4].trim().slice(0, 300), kind: definitionLines.has(`${path}:${match[2]}`) ? "definition" : "reference" });
      }
    }
    const rank = (loc: SurfaceSymbolLocation) => loc.path === req.currentFilePath ? 0 : loc.path === sibling ? 1 : 2;
    locations.sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path) || a.line - b.line || a.column - b.column);
    return { symbol, locations: locations.slice(0, 300), durationMs: Date.now() - started };
  }

  async scanTodos(host: HostRecord, req: SurfaceTodoScanRequest): Promise<SurfaceTodoItem[]> {
    const root = assertSafeAbsPath(req.rootPath, "root path");
    const tags = (req.tags && req.tags.length > 0 ? req.tags : ["TODO", "FIXME", "BUG", "HACK", "XXX"])
      .map((t) => t.trim())
      .filter((t) => /^[A-Za-z0-9_\[\] -]{1,20}$/u.test(t));
    if (tags.length === 0) return [];
    const maxResults = Math.min(Math.max(req.maxResults ?? 120, 10), 300);
    const pattern = `(?:\\/\\/|#|<!--|/\\*)\\s*(${tags.map(escapeRegex).join("|")})(?:[:\\s]|$)`;
    const res = await this.runner.run(
      host,
      ["sh", "-c", RG_PATTERN_SCRIPT, "moshi-lite-todo", root, pattern, String(maxResults)],
      { timeoutMs: 10_000 },
    ).catch(() => ({ stdout: "", stderr: "" }));
    const tagRe = new RegExp(`\\b(${tags.map(escapeRegex).join("|")})\\b`, "u");
    const locs = parseRgLocations(res.stdout, root, tags[0], "reference");
    return locs.slice(0, maxResults).map((loc) => ({
      path: loc.path,
      relativePath: loc.relativePath,
      line: loc.line,
      tag: tagRe.exec(loc.preview)?.[1] ?? tags[0],
      text: loc.preview,
    }));
  }
}
