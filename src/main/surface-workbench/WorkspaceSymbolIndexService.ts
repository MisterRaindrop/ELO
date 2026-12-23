import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { posix } from "node:path";
import type { HostRecord } from "../../shared/contracts";
import type { SwitchHeaderSourceRequest, WorkspaceIndexRequest, WorkspaceIndexStatus, WorkspaceSymbol, WorkspaceSymbolsRequest } from "../../shared/surface-workbench";
import type { RemoteCommandRunner, RemoteProcessSpawner } from "../providers/ccmux/ssh-runner";

export const INDEX_EXCLUDED = new Set([".git", "node_modules", "build", "dist", "out", "target", ".venv", "__pycache__", ".next", "vendor", "third_party"]);
const SOURCE_EXT = /\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|cu|cuh|m|mm|java|py|go|rs|ts|tsx|js|jsx|mts|cts|mjs|cjs)$/iu;
const HEADER_EXT = /\.(?:h|hpp|hh|hxx|cuh)$/iu;
const SOURCE_PAIR_EXT = /\.(?:c|cpp|cc|cxx|cu|m|mm)$/iu;
const ENV = 'export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"\n';
// rg returns declaration blocks, not its JSON envelope truncated by head. Blocks include
// multi-line C/Java signatures; extraction and byte-to-character positions happen below.
const SCAN_PATTERN = String.raw`(?m)^[\t ]*(?:(?:[^\n;{}]*\n)?[^\n;{}]*\b[A-Za-z_$~][\w$]*(?:::[~\w]+)*[\t ]*\([^;{}]{0,3000}\)[\t \r\n]*(?:const\b|noexcept\b|override\b|final\b|throws\b[^{};]*)?[^;{}\n]*[;{]|[^\n]*(?:\b(?:class|struct|union|enum|namespace|typedef|using|interface|record|def|fn|func|trait|impl|mod|type|const|let|var)\b|#[\t ]*define\b|[A-Z_][A-Z_0-9]+[\t ]*=)[^\n]*(?:\n[\t ]*[^\n;{}]*=>[^\n]*)?)`;
function safeRoot(root: string): string {
  if (!root.startsWith("/") || /[\0\r\n]/u.test(root)) throw new Error("Invalid workspace path");
  return posix.resolve(root);
}
function safeFile(root: string, path: string): string | null {
  const rel = posix.relative(root, posix.resolve(root, path));
  if (!rel || rel === ".." || rel.startsWith("../") || /[\0\r\n]/u.test(rel) || rel.split("/").some((p) => INDEX_EXCLUDED.has(p))) return null;
  return rel;
}

/** Lightweight lexical fallback. It is deliberately not a semantic language server. */
export function scanWorkspaceFile(root: string, relativePath: string, content: string, firstLine = 1): WorkspaceSymbol[] {
  const symbols: WorkspaceSymbol[] = [];
  const clean = content.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|^[\t ]*#[^\n]*(?<!\\)$/gmu, (comment) =>
    /^\s*#\s*define\b/u.test(comment) ? comment : comment.replace(/[^\n]/gu, " "));
  const lines = clean.split("\n");
  const previews = content.split("\n");
  const lineStarts = [0];
  for (const match of clean.matchAll(/\n/gu)) lineStarts.push(match.index! + 1);
  const lineAt = (offset: number): number => {
    let low = 0; let high = lineStarts.length;
    while (low + 1 < high) { const middle = (low + high) >>> 1; if (lineStarts[middle] <= offset) low = middle; else high = middle; }
    return low;
  };
  const seen = new Set<string>();
  const ext = posix.extname(relativePath).toLowerCase();
  const add = (name: string, kind: string, offset: number) => {
    if (!name || /^(?:if|for|while|switch|catch|return|sizeof|decltype|alignof|assert|super|this)$/u.test(name)) return;
    const lineIndex = lineAt(offset);
    const line = firstLine + lineIndex;
    const column = offset - lineStarts[lineIndex] + 1;
    const simple = name.split("::").at(-1)!;
    const key = `${simple}:${line}`;
    if (seen.has(key)) return;
    seen.add(key);
    symbols.push({ name: simple, symbolKind: kind, path: posix.join(root, relativePath), relativePath, line, column: column + name.length - simple.length,
      preview: (previews[lineIndex] ?? "").trim().slice(0, 240), kind: "definition" });
  };
  const collect = (re: RegExp, kind: string, group = 1) => {
    for (const match of clean.matchAll(re)) {
      const name = match[group];
      if (name) add(name, kind, match.index! + match[0].lastIndexOf(name));
    }
  };
  collect(/\b(?:class|struct|union|enum|namespace|interface|record|trait|mod)\s+(?:class\s+)?([A-Za-z_$][\w$]*)/gu, "type");
  collect(/^\s*#\s*define\s+([A-Za-z_]\w*)/gmu, "macro");
  collect(/\busing\s+([A-Za-z_]\w*)\s*=/gu, "alias");
  collect(/\btypedef\s+(?:[^;{}]|\{[^}]*\})*?\b([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*;/gu, "alias");
  collect(/\btypedef\s+[^;]+?\(\s*\*\s*([A-Za-z_]\w*)\s*\)/gu, "alias");
  if (ext === ".py") {
    collect(/^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/gmu, "function");
    collect(/^([A-Z_][A-Z_0-9]*)\s*(?::[^=\n]+)?=/gmu, "constant");
  }
  if (ext === ".go") {
    collect(/^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/gmu, "function");
    collect(/^\s*type\s+([A-Za-z_]\w*)/gmu, "type");
  }
  if (ext === ".rs") {
    collect(/\b(?:fn|type|const|static|impl)\s+(?:<[^>]+>\s*)?([A-Za-z_]\w*)/gu, "symbol");
  }
  if (/\.[cm]?[jt]sx?$/u.test(ext)) {
    collect(/\b(?:function\s*\*?\s*|type\s+|(?:const|let|var)\s+)([A-Za-z_$][\w$]*)/gu, "symbol");
  }
  if (ext === ".java") collect(/\b(?:static\s+final|final\s+static)\s+[\w<>[\].?]+\s+([A-Za-z_$][\w$]*)\s*=/gu, "constant");
  // C/C++ return types can be on the preceding line; require a signature ending
  // in a body/prototype and reject expressions, assignments and control statements.
  if (ext !== ".py" && ext !== ".go" && ext !== ".rs") {
    const functions = /([~A-Za-z_$][\w$]*(?:::[~A-Za-z_$][\w$]*)*)\s*\(([^;{}]*?)\)\s*(?:(?:const|noexcept|override|final)\s*)*(?:throws\s+[\w.,\s]+)?(?::\s*[^={;]+)?\s*([;{])/gu;
    for (const match of clean.matchAll(functions)) {
      const offset = match.index!;
      const lineIndex = lineAt(offset);
      const start = lineStarts[lineIndex];
      const prefix = clean.slice(start, offset).trim();
      const previous = lines[lineIndex - 1]?.trim() ?? "";
      const returnType = !prefix && /^[\w:<>,\s*&[\]]+$/u.test(previous) && !/^(?:return|throw|case)\b/u.test(previous);
      const declared = prefix && !/[=().!+\-/]/u.test(prefix) && !/\b(?:return|throw|new|delete|else|case|await|yield)\b/u.test(prefix);
      const constructor = ext === ".java" && (!prefix || /^(?:(?:public|private|protected)\s*)+$/u.test(prefix)) && /^[A-Z]/u.test(match[1]);
      const method = /\.[cm]?[jt]sx?$/u.test(ext) && match[3] === "{" && !/^(?:return|await|new)\b/u.test(prefix);
      if (declared || returnType || constructor || method || match[1].includes("::")) add(match[1], "function", offset);
    }
  }
  return symbols;
}

const LIST = String.raw`
if command -v rg >/dev/null 2>&1; then
  rg --files -0 --hidden -g '!.git' -g '!node_modules' -g '!build' -g '!dist' -g '!out' -g '!target' -g '!.venv' -g '!__pycache__' -g '!.next' -g '!vendor' -g '!third_party' > "$tmp/paths" || [ "$?" = 1 ] || exit 1
else
  find . -type d \( -name .git -o -name node_modules -o -name build -o -name dist -o -name out -o -name target -o -name .venv -o -name __pycache__ -o -name .next -o -name vendor -o -name third_party \) -prune -o -type f -print0 > "$tmp/paths" || exit 1
fi
# ctags file lists are newline-delimited. Do not reinterpret control characters as paths.
xargs -0 sh -c 'for f do case "$f" in *[[:cntrl:]]*) continue;; esac; printf "./%s\n" "$f"; done' sh < "$tmp/paths" > "$tmp/list"
`;

const ENGINE = 'if ctags --version 2>/dev/null | grep -q "Universal Ctags"; then printf ctags; else printf scanner; fi';
const PREPARE = ENV + String.raw`
set -eu
cd -- "$1"
umask 077
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
`;

const FINGERPRINT = String.raw`
if head=$(git rev-parse --verify HEAD 2>/dev/null) && git status --porcelain=v1 -z --no-renames --untracked-files=all -- . > "$tmp/status"; then
  printf 'GIT\t%s\t' "$head"
  git rev-parse --show-prefix | tr -d '\n' | base64 | tr -d '\r\n'
  printf '\t'
  base64 < "$tmp/status" | tr -d '\r\n'
  printf '\n'
else
  if stat -c %y . >/dev/null 2>&1; then fmt=-c; field=%y; else fmt=-f; field='%.9Fm'; fi
  find . -type d \( -name .git -o -name node_modules -o -name build -o -name dist -o -name out -o -name target -o -name .venv -o -name __pycache__ -o -name .next -o -name vendor -o -name third_party \) -prune -o -type f -exec stat "$fmt" "$field" {} + > "$tmp/times" || exit 1
  LC_ALL=C awk '("x"$0 > "x"max) {max=$0} END {printf "FS\t%d\t%s\n", NR, max}' "$tmp/times"
fi
`;

// The manifest and scan run in the same shell. Only the remote xargs partitions rg's argv.
// Prefix file names with ./ so ctags cannot interpret a leading dash as an option.
const SCAN = String.raw`
grep -Ei '\.(c|cc|cpp|cxx|h|hh|hpp|hxx|cu|cuh|m|mm|java|py|go|rs|ts|tsx|js|jsx|mts|cts|mjs|cjs)$' "$tmp/list" > "$tmp/src" || [ "$?" = 1 ] || exit 1
if [ "$engine" = ctags ]; then
  if ctags --options=NONE --output-format=json --fields=+nK --extras=-F -f - -L - < "$tmp/src" > "$tmp/tags"; then
    printf '\000ctags\n'
    cat "$tmp/tags"
    exit
  fi
fi
printf '\000scanner\n'
[ -s "$tmp/src" ] || exit 0
if command -v rg >/dev/null 2>&1; then
  tr '\n' '\000' < "$tmp/src" | xargs -0 -n 64 sh -c '
    pattern=$1; shift
    rg --json -U --max-filesize 1M --no-messages -e "$pattern" -- "$@" || [ "$?" = 1 ]
  ' sh "$2"
else
  while IFS= read -r file; do
    [ -f "$file" ] || continue
    [ "$(wc -c < "$file")" -le 1048576 ] || continue
    printf 'FILE\t%s\t' "$file"
    base64 < "$file" | tr -d '\r\n'
    printf '\n'
  done < "$tmp/src"
fi
`;
const FULL_SCAN = PREPARE + '\nif [ "$3" = fingerprint ]; then\n' + FINGERPRINT + '\nfi\n' + LIST
  + '\ncat "$tmp/list"\nengine=$(' + ENGINE + ')\n' + SCAN;
const SELECTED_SCAN = PREPARE + String.raw`
engine=$3
while IFS= read -r file; do
  if [ -f "$file" ]; then printf '%s\n' "$file"; fi
done > "$tmp/list"
cat "$tmp/list"
` + SCAN;

interface Fingerprint {
  base: string;
  hash: string;
  dirty: string[];
}
function fingerprint(root: string, line: string): Fingerprint | undefined {
  const [type, value, prefix, status] = line.split("\t");
  if (type === "FS") return { base: line, hash: line, dirty: [] };
  if (type !== "GIT" || !value || status === undefined) return undefined;
  const prefixPath = Buffer.from(prefix, "base64").toString("utf8");
  const bytes = Buffer.from(status, "base64");
  const dirty = new Set<string>();
  for (const row of bytes.toString("utf8").split("\0")) {
    if (row.length < 4 || !row.slice(3).startsWith(prefixPath)) continue;
    const path = safeFile(root, row.slice(3 + prefixPath.length));
    if (path) dirty.add(path);
  }
  return { base: value, hash: createHash("sha256").update(bytes).digest("hex"), dirty: [...dirty] };
}

type Engine = WorkspaceIndexStatus["engine"];
interface DiskIndex {
  version: 1;
  fingerprint: Fingerprint;
  files: string[];
  symbols: WorkspaceSymbol[];
  engine: Engine;
}
interface ScanResult {
  files: string[];
  symbols: WorkspaceSymbol[];
  engine?: Engine;
  fingerprint?: Fingerprint;
}
function scanLine(root: string, result: ScanResult, line: string): void {
  if (line === "\0ctags" || line === "\0scanner") {
    result.engine = line.slice(1) as Engine;
    return;
  }
  if (!result.engine) {
    if (line.startsWith("GIT\t") || line.startsWith("FS\t")) result.fingerprint = fingerprint(root, line);
    else if (line) {
      const path = safeFile(root, line);
      if (path) result.files.push(path);
    }
  } else if (line.startsWith("FILE\t")) {
    const [, path, data] = line.split("\t");
    const rel = safeFile(root, path);
    if (rel && data) for (const symbol of scanWorkspaceFile(root, rel, Buffer.from(data, "base64").toString("utf8"))) result.symbols.push(symbol);
  } else if (line.startsWith("{")) {
    const tag = JSON.parse(line);
    if (tag._type === "tag" && tag.name && tag.path && tag.line) {
      const rel = safeFile(root, tag.path);
      if (!rel) return;
      const name = tag.name.split("::").at(-1);
      const preview = String(tag.pattern ?? tag.name).replace(/^\/\^|\$\/$/gu, "").replace(/\\\//gu, "/");
      result.symbols.push({ name, symbolKind: tag.kind ?? "symbol", path: posix.join(root, rel), relativePath: rel,
        line: tag.line, column: Math.max(1, preview.indexOf(name) + 1), preview, kind: "definition" });
    } else if (tag.type === "match" && tag.data?.path?.text && typeof tag.data.lines?.text === "string") {
      const rel = safeFile(root, tag.data.path.text);
      if (rel) for (const symbol of scanWorkspaceFile(root, rel, tag.data.lines.text, tag.data.line_number)) result.symbols.push(symbol);
    }
  }
}

interface IncludePaths {
  all: string[];
  byFile: Map<string, string[]>;
}

// Tokenize compile_commands "command" without evaluating substitutions, globbing or other shell code.
function shellWords(command: string): string[] {
  const words: string[] = [];
  let word = "";
  let quote = "";
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "\\" && quote !== "'" && i + 1 < command.length) word += command[++i];
    else if (quote) {
      if (ch === quote) quote = "";
      else word += ch;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (/\s/u.test(ch)) {
      if (word) words.push(word);
      word = "";
    } else word += ch;
  }
  if (word) words.push(word);
  return words;
}
const COMPILE_DATABASE = String.raw`
cd -- "$1" || exit 1
for f in compile_commands.json build/compile_commands.json cpp/build/compile_commands.json; do
  if [ -r "$f" ]; then cat -- "$f"; exit; fi
done
`;
function includePaths(root: string, json: string): IncludePaths {
  const all = new Set<string>();
  const byFile = new Map<string, string[]>();
  for (const unit of JSON.parse(json || "[]")) {
    const dir = posix.resolve(root, unit.directory || ".");
    const argumentsList = Array.isArray(unit.arguments) ? unit.arguments : shellWords(unit.command ?? "");
    const paths = new Set<string>();
    for (let i = 0; i < argumentsList.length; i++) {
      const arg = String(argumentsList[i]);
      const match = /^(-isystem|-I)(.*)$/u.exec(arg);
      if (!match) continue;
      const value = match[2] || argumentsList[++i];
      if (typeof value !== "string" || !value || /[\0\r\n]/u.test(value)) continue;
      const path = posix.resolve(dir, value);
      paths.add(path);
      all.add(path);
    }
    if (typeof unit.file === "string") byFile.set(posix.resolve(dir, unit.file), [...paths]);
  }
  return { all: [...all], byFile };
}

const MAX_WORKSPACES = 3;
const nameOrder = new Intl.Collator().compare;
type NamedSymbol = { symbol: WorkspaceSymbol; lower: string; mask: number };

// Cheap necessary condition for substring and subsequence matches. Collisions
// only cause extra comparisons, including for non-ASCII names.
function characterMask(text: string): number {
  let mask = 0;
  for (let i = 0; i < text.length; i++) mask |= 1 << (text.charCodeAt(i) & 31);
  return mask;
}
interface SearchIndex {
  all: NamedSymbol[];
  prefixes: Map<string, NamedSymbol[]>;
}

// Sort once per revision in bounded runs. Yield during both sorting and merging
// so a large repository cannot monopolize the IPC event loop.
async function prepareSearch(symbols: WorkspaceSymbol[], current: () => boolean): Promise<SearchIndex | undefined> {
  const batch = 4096;
  const pause = () => new Promise<void>((resolve) => setImmediate(resolve));
  let all: NamedSymbol[] = [];
  for (let i = 0; i < symbols.length; i += batch) {
    if (i) await pause();
    if (!current()) return;
    const run = symbols.slice(i, i + batch).map((symbol) => {
      const lower = symbol.name.toLowerCase();
      return { symbol, lower, mask: characterMask(lower) };
    });
    run.sort((a, b) => nameOrder(a.symbol.name, b.symbol.name));
    all.push(...run);
  }
  for (let width = batch; width < all.length; width *= 2) {
    const merged: NamedSymbol[] = [];
    for (let start = 0; start < all.length; start += 2 * width) {
      const mid = Math.min(start + width, all.length);
      const end = Math.min(mid + width, all.length);
      let a = start, b = mid;
      while (a < mid || b < end) {
        if (merged.length % batch === 0) {
          await pause();
          if (!current()) return;
        }
        merged.push(b === end || (a < mid && nameOrder(all[a].symbol.name, all[b].symbol.name) <= 0)
          ? all[a++] : all[b++]);
      }
    }
    all = merged;
  }
  const prefixes = new Map<string, NamedSymbol[]>();
  for (let i = 0; i < all.length; i++) {
    if (i && i % batch === 0) {
      await pause();
      if (!current()) return;
    }
    const item = all[i];
    for (let length = 1; length <= Math.min(2, item.lower.length); length++) {
      const key = item.lower.slice(0, length);
      let list = prefixes.get(key);
      if (!list) prefixes.set(key, list = []);
      list.push(item);
    }
  }
  return { all, prefixes };
}

// Preserve exact / prefix / substring / subsequence order. Ties retain locale
// order, then original scan order. Never allocate more than K ranked matches.
function searchSymbols(entry: Entry, query: string, limit: number): WorkspaceSymbol[] {
  const index = entry.search;
  if (index && !query) return index.all.slice(0, limit).map((item) => item.symbol);
  const best: Array<{ symbol: WorkspaceSymbol; score: number }> = [];
  const offer = (symbol: WorkspaceSymbol, score: number) => {
    const last = best[limit - 1];
    if (last && (score > last.score || (score === last.score && (index || nameOrder(symbol.name, last.symbol.name) >= 0)))) return;
    let low = 0, high = best.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const other = best[mid];
      if (score < other.score || (score === other.score && !index && nameOrder(symbol.name, other.symbol.name) < 0)) high = mid;
      else low = mid + 1;
    }
    best.splice(low, 0, { symbol, score });
    if (best.length > limit) best.pop();
  };
  if (index) {
    for (const { lower, symbol } of index.prefixes.get(query.slice(0, 2)) ?? []) {
      if (lower === query) offer(symbol, 0);
      else if (best.length < limit && lower.startsWith(query)) offer(symbol, 1);
      if (best[limit - 1]?.score === 0) break;
    }
  }
  if (best.length < limit) {
    const mask = characterMask(query);
    for (let i = 0; i < entry.symbols.length; i++) {
      const item = index?.all[i];
      if (item && (item.mask & mask) !== mask) continue;
      const symbol = item ? item.symbol : entry.symbols[i];
      const lower = item ? item.lower : symbol.name.toLowerCase();
      if (lower.startsWith(query)) {
        if (!index) offer(symbol, lower === query ? 0 : 1);
      } else if (lower.includes(query)) {
        offer(symbol, 2);
        if (index && best[limit - 1]?.score === 2) break;
      } else if (lower.length >= query.length && (!best[limit - 1] || best[limit - 1].score >= 3 + lower.length / 1000)) {
        let offset = 0;
        for (const char of query) {
          offset = lower.indexOf(char, offset);
          if (offset < 0) break;
          offset++;
        }
        if (offset >= 0) offer(symbol, 3 + lower.length / 1000);
      }
    }
  }
  return best.map((match) => match.symbol);
}

interface Entry {
  search?: SearchIndex;
  preparing?: Promise<void>;
  status: WorkspaceIndexStatus;
  files: string[];
  symbols: WorkspaceSymbol[];
  pending?: Promise<void>;
  edits: Map<string, WorkspaceSymbol[]>;
  includes?: Promise<IncludePaths>;
}
interface IndexOptions {
  cacheDirectory?: string;
  /** Optional host-routed streaming transport for outputs larger than the runner's execFile limit. */
  spawner?: RemoteProcessSpawner;
}
export class WorkspaceSymbolIndexService {
  private readonly workspaces = new Map<string, Entry>();
  private readonly abort = new AbortController();
  private disposed = false;
  private readonly options: IndexOptions;
  constructor(private readonly runner: RemoteCommandRunner, options: IndexOptions | string = {}) {
    this.options = typeof options === "string" ? { cacheDirectory: options } : options;
  }

  private entry(host: HostRecord, rootPath: string): Entry {
    const root = safeRoot(rootPath);
    const key = JSON.stringify([host.id, root]);
    let entry = this.workspaces.get(key);
    if (!entry) {
      entry = { status: { state: "idle", symbolCount: 0, fileCount: 0, engine: "scanner", durationMs: 0 }, symbols: [], files: [], edits: new Map() };
    } else {
      this.workspaces.delete(key);
    }
    this.workspaces.set(key, entry);
    this.trimWorkspaces(entry);
    return entry;
  }

  private trimWorkspaces(current?: Entry): void {
    // Pin in-flight builds until their waiters and disk publication can finish.
    if (this.workspaces.size <= MAX_WORKSPACES) return;
    let retained = 0;
    for (const [key, entry] of [...this.workspaces].reverse()) {
      if (entry.pending) continue;
      if (++retained <= MAX_WORKSPACES || entry === current) continue;
      this.workspaces.delete(key);
      entry.symbols = []; // cancel a pending name-index build
    }
  }

  private indexNames(entry: Entry): Promise<void> {
    const symbols = entry.symbols;
    entry.search = undefined;
    const current = () => !this.disposed && entry.symbols === symbols;
    return entry.preparing = prepareSearch(symbols, current).then((index) => {
      if (current()) entry.search = index;
    });
  }

  status(host: HostRecord, req: WorkspaceIndexRequest): WorkspaceIndexStatus {
    const entry = this.entry(host, req.rootPath);
    if (!this.disposed && !entry.pending && (entry.status.state === "idle" || req.rebuild)) {
      entry.status = { ...entry.status, state: "indexing", error: undefined };
      entry.edits.clear();
      entry.includes = undefined;
      entry.pending = this.build(host, safeRoot(req.rootPath), entry, !!req.rebuild).finally(() => {
        entry.pending = undefined;
        // Give callers awaiting ready() a chance to use this result when an
        // older, slow build completes after three more recent workspaces.
        if (this.workspaces.size > MAX_WORKSPACES) setImmediate(() => this.trimWorkspaces());
      });
    }
    return { ...entry.status };
  }

  async ready(host: HostRecord, rootPath: string): Promise<void> {
    this.status(host, { hostId: host.id, rootPath });
    const entry = this.entry(host, rootPath);
    await entry.pending;
    await entry.preparing;
  }

  private async readCache(path: string): Promise<DiskIndex | undefined> {
    try {
      const value = JSON.parse(await readFile(path, "utf8"));
      if (value.version === 1 && typeof value.fingerprint?.base === "string" && Array.isArray(value.fingerprint.dirty)
        && Array.isArray(value.files) && Array.isArray(value.symbols) && ["scanner", "ctags"].includes(value.engine)
        && value.symbols.every((symbol: WorkspaceSymbol) => typeof symbol?.name === "string")) return value;
    } catch { /* A missing, unreadable or outdated cache is a cold start. */ }
    return undefined;
  }

  private async persist(path: string, data: DiskIndex): Promise<void> {
    const tmp = `${path}.${randomUUID()}.tmp`;
    try {
      await mkdir(posix.dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(tmp, JSON.stringify(data), { flag: "wx", mode: 0o600 });
      await rename(tmp, path);
    } catch { /* Indexing still works when the cache directory is read-only or full. */ }
    finally { await rm(tmp, { force: true }).catch(() => undefined); }
  }

  private async scan(host: HostRecord, root: string, argv: string[], stdin?: string, defaultEngine?: Engine): Promise<ScanResult> {
    const result: ScanResult = { files: [], symbols: [] };
    const line = (row: string) => {
      // Plain tag/rg records are also accepted from runners which provide a precomputed file manifest.
      if (!result.engine && defaultEngine && /^(?:\{|FILE\t)/u.test(row)) result.engine = defaultEngine;
      scanLine(root, result, row);
    };
    const spawner = this.options.spawner ?? ("spawnStream" in this.runner ? this.runner as RemoteCommandRunner & RemoteProcessSpawner : undefined);
    if (!spawner) {
      const res = await this.runner.run(host, argv, { stdin, timeoutMs: 180_000, signal: this.abort.signal });
      if (res.exitCode !== 0) throw new Error(res.stderr || "Unable to scan workspace");
      // Avoid allocating a second large array of JSON strings and periodically yield to IPC.
      let start = 0;
      let count = 0;
      while (start < res.stdout.length) {
        const end = res.stdout.indexOf("\n", start);
        line(res.stdout.slice(start, end < 0 ? undefined : end));
        if (end < 0) break;
        start = end + 1;
        if (++count % 2000 === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          this.abort.signal.throwIfAborted();
        }
      }
      return result;
    }

    const child = await spawner.spawnStream(host, argv);
    const kill = () => { child.kill("SIGKILL"); };
    const timeout = setTimeout(kill, 180_000);
    this.abort.signal.addEventListener("abort", kill, { once: true });
    let stderr = "";
    child.stderr.on("data", (data: Buffer) => { stderr = (stderr + data.toString()).slice(-2048); });
    const exit = new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.stdin.on("error", reject);
      child.once("close", (code) => code === 0 ? resolve() : reject(new Error(stderr || "Workspace scanner exited")));
    });
    try {
      if (this.disposed) kill();
      const rows = createInterface({ input: child.stdout, crlfDelay: Infinity });
      child.stdin.end(stdin);
      await Promise.all([exit, (async () => { for await (const row of rows) line(row); })()]);
    } finally {
      clearTimeout(timeout);
      this.abort.signal.removeEventListener("abort", kill);
      if (child.exitCode === null && child.signalCode === null) kill();
    }
    return result;
  }

  private async build(host: HostRecord, root: string, entry: Entry, rebuild: boolean): Promise<void> {
    const started = Date.now();
    const dir = this.options.cacheDirectory;
    const path = dir && posix.join(dir, createHash("sha256").update(`${host.id}::${root}`).digest("hex") + ".json");
    try {
      let cache = path && !rebuild ? await this.readCache(path) : undefined;
      let fp: Fingerprint | undefined;
      if (cache) {
        // status() is synchronous. Serve the previous completed snapshot while the
        // host validates it (one SSH round trip alone can exceed 200 ms).
        // ready() remains the barrier for consumers requiring the current revision.
        entry.files = cache.files;
        entry.symbols = cache.symbols;
        if (entry.edits.size) {
          entry.files = [...new Set([...entry.files, ...entry.edits.keys()])];
          entry.symbols = entry.symbols.filter((s) => !entry.edits.has(s.relativePath)).concat(...entry.edits.values());
        }
        void this.indexNames(entry);
        entry.status.engine = cache.engine;
        entry.status.symbolCount = entry.symbols.length;
        entry.status.fileCount = entry.files.filter((f) => SOURCE_EXT.test(f)).length;
        const res = await this.runner.run(host, ["sh", "-c", PREPARE + FINGERPRINT, "moshi-index-fingerprint", root],
          { timeoutMs: 30_000, signal: this.abort.signal });
        fp = res.exitCode === 0 ? fingerprint(root, res.stdout.replace(/\n$/u, "")) : undefined;
        if (!fp || cache.fingerprint.base !== fp.base) cache = undefined;
      }
      if (this.disposed) return;
      let files: Set<string>;
      let symbols: WorkspaceSymbol[];
      if (cache && fp) {
        // A dirty path can change again without its porcelain code changing. A path
        // that was dirty in the snapshot can also have since reverted to HEAD.
        const dirty = new Set([...cache.fingerprint.dirty, ...fp.dirty]);
        files = new Set(cache.files);
        symbols = cache.symbols;
        if (dirty.size) {
          const changed = await this.scan(host, root, ["sh", "-c", SELECTED_SCAN, "moshi-index-scan", root, SCAN_PATTERN, cache.engine],
            [...dirty].map((f) => "./" + f + "\n").join(""), cache.engine);
          for (const f of dirty) files.delete(f);
          for (const f of changed.files) files.add(f);
          symbols = symbols.filter((s) => !dirty.has(s.relativePath)).concat(changed.symbols);
        }
      } else {
        let result = await this.scan(host, root, ["sh", "-c", FULL_SCAN, "moshi-index-files", root, SCAN_PATTERN, path ? "fingerprint" : ""]);
        files = new Set(result.files);
        fp = result.fingerprint;
        if (!result.engine && files.size) {
          // Some command adapters return only a file listing. Send that manifest through
          // stdin in a single scan as well, without expanding the remote command line.
          const res = await this.runner.run(host, ["sh", "-c", ENV + ENGINE, "moshi-index-engine"]);
          const engine = res.stdout.trim() === "ctags" ? "ctags" : "scanner";
          result = await this.scan(host, root, ["sh", "-c", SELECTED_SCAN, "moshi-index-scan", root, SCAN_PATTERN, engine],
            [...files].map((f) => "./" + f + "\n").join(""), engine);
        }
        symbols = result.symbols;
        entry.status.engine = result.engine ?? "scanner";
      }
      if (this.disposed) return;
      // A clean warm start can directly reuse both parsed arrays.
      if (!cache || fp?.dirty.length || cache.fingerprint.dirty.length || entry.edits.size) {
        const unique = new Map<string, WorkspaceSymbol>();
        for (const sym of symbols) if (!entry.edits.has(sym.relativePath)) unique.set(`${sym.path}:${sym.line}:${sym.name}`, sym);
        for (const [rel, edits] of entry.edits) {
          files.add(rel);
          for (const sym of edits) unique.set(`${sym.path}:${sym.line}:${sym.name}`, sym);
        }
        entry.symbols = [...unique.values()];
        entry.files = [...files];
        void this.indexNames(entry);
      }
      await entry.preparing;
      if (this.disposed) return;
      entry.status = { ...entry.status, state: "ready", fileCount: entry.files.filter((f) => SOURCE_EXT.test(f)).length,
        symbolCount: entry.symbols.length, durationMs: Date.now() - started };
      if (path && fp && (!cache || cache.fingerprint.hash !== fp.hash || fp.dirty.length || entry.edits.size)) {
        await this.persist(path, { version: 1, fingerprint: fp, engine: entry.status.engine, files: entry.files, symbols: entry.symbols });
      }
      entry.edits.clear();
    } catch (error) {
      entry.status = { ...entry.status, state: "error", error: error instanceof Error ? error.message : String(error), durationMs: Date.now() - started };
    }
  }

  updateFile(host: HostRecord, path: string, content: string): void {
    for (const [key, entry] of this.workspaces) {
      const [hostId, root] = JSON.parse(key) as [string, string];
      if (hostId !== host.id) continue;
      if (["compile_commands.json", "build/compile_commands.json", "cpp/build/compile_commands.json"]
        .includes(posix.relative(root, path))) entry.includes = undefined;
      const rel = safeFile(root, path);
      if (!rel) continue;
      if (!entry.files.includes(rel)) entry.files.push(rel);
      if (!SOURCE_EXT.test(rel)) {
        if (entry.pending) entry.edits.set(rel, []);
        continue;
      }
      const symbols = scanWorkspaceFile(root, rel, content);
      if (entry.pending) entry.edits.set(rel, symbols);
      entry.symbols = [...entry.symbols.filter((s) => s.relativePath !== rel), ...symbols];
      void this.indexNames(entry);
      entry.status.symbolCount = entry.symbols.length;
      entry.status.fileCount = entry.files.filter((f) => SOURCE_EXT.test(f)).length;
    }
  }

  symbols(host: HostRecord, req: WorkspaceSymbolsRequest): WorkspaceSymbol[] {
    this.status(host, req);
    const entry = this.entry(host, req.rootPath);
    const query = req.query.trim().toLowerCase();
    const limit = Math.min(500, Math.max(1, Math.floor(req.limit ?? 100)));
    return Number.isFinite(limit) ? searchSymbols(entry, query, limit) : [];
  }

  definitions(host: HostRecord, rootPath: string, name: string): WorkspaceSymbol[] {
    this.status(host, { hostId: host.id, rootPath });
    return this.entry(host, rootPath).symbols.filter((s) => s.name === name);
  }

  async resolveImport(host: HostRecord, rootPath: string, currentFile: string, specifier: string): Promise<string | null> {
    await this.ready(host, rootPath);
    const root = safeRoot(rootPath);
    const entry = this.entry(host, root);
    const files = entry.files;
    const raw = specifier.trim().replace(/^static\s+/u, "").replace(/^<([^<>]+)>$/u, "$1");
    if (!raw || /[\0\r\n]/u.test(raw)) return null;
    if ((HEADER_EXT.test(currentFile) || SOURCE_PAIR_EXT.test(currentFile)) && !posix.isAbsolute(raw)) {
      entry.includes ??= this.runner.run(host, ["sh", "-c", COMPILE_DATABASE, "moshi-index-includes", root], { timeoutMs: 15_000 })
        .then((res) => includePaths(root, res.stdout)).catch(() => ({ all: [], byFile: new Map() }));
      const { all, byFile } = await entry.includes;
      const dirs = new Set([...(byFile.get(currentFile) ?? []), ...all]);
      if (dirs.size) {
        // Generated / system headers can be excluded from the symbol index.
        // Probe all candidate directories on the owning host, in compiler order.
        const res = await this.runner.run(host, ["sh", "-c",
          'while IFS= read -r path; do if [ -f "$path" ]; then printf "%s" "$path"; break; fi; done',
          "moshi-index-header"], { stdin: [...dirs].map((dir) => posix.resolve(dir, raw) + "\n").join(""), timeoutMs: 8000 });
        if (res.exitCode === 0 && res.stdout) return res.stdout;
      }
    }
    const spec = /\.(?:h|hpp|hh|hxx|cuh)$/iu.test(raw) || raw.includes("/") ? raw : raw.replace(/\./gu, "/");
    const absolute = posix.normalize(posix.join(posix.dirname(currentFile), raw));
    const stems = [absolute, posix.join(root, raw), posix.join(root, spec), posix.join(root, "src", spec)];
    const extensions = ["", ".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".java", ".py", ".go", ".rs", "/index.ts", "/index.js", "/__init__.py"];
    for (const stem of stems) for (const ext of extensions) {
      const rel = posix.relative(root, stem + ext);
      if (files.includes(rel)) return posix.join(root, rel);
    }
    const candidates = files.filter((file) => file === spec || file.endsWith(`/${spec}`) || [".java", ".py", "/__init__.py"].some((ext) => file.endsWith(`/${spec}${ext}`) || file === spec + ext));
    // Python from pkg.mod import Foo / Java import pkg.Type.member.
    if (!candidates.length && !raw.includes("/")) {
      const parent = spec.slice(0, spec.lastIndexOf("/"));
      candidates.push(...files.filter((file) => parent && [".java", ".py", "/__init__.py"].some((ext) => file.endsWith(`/${parent}${ext}`) || file === parent + ext)));
    }
    candidates.sort((a, b) => Math.abs(a.split("/").length - posix.relative(root, currentFile).split("/").length) - Math.abs(b.split("/").length - posix.relative(root, currentFile).split("/").length) || a.length - b.length);
    return candidates[0] ? posix.join(root, candidates[0]) : null;
  }

  async switchHeaderSource(host: HostRecord, req: SwitchHeaderSourceRequest): Promise<string | null> {
    const root = safeRoot(req.rootPath);
    if (!safeFile(root, req.path)) return null;
    const header = HEADER_EXT.test(req.path);
    if (!header && !SOURCE_PAIR_EXT.test(req.path)) return null;
    await this.ready(host, root);
    const stem = posix.basename(req.path, posix.extname(req.path));
    const dir = posix.dirname(req.path);
    const candidates = this.entry(host, root).files.filter((f) => (header ? SOURCE_PAIR_EXT : HEADER_EXT).test(f) && posix.basename(f, posix.extname(f)) === stem);
    const score = (f: string) => {
      const candidateDir = posix.dirname(posix.join(root, f));
      if (candidateDir === dir) return 0;
      if (candidateDir.replace(/\/(?:src|include)(?=\/|$)/gu, "/_") === dir.replace(/\/(?:src|include)(?=\/|$)/gu, "/_")) return 1;
      return 2 + posix.relative(dir, candidateDir).split("/").length;
    };
    candidates.sort((a, b) => score(a) - score(b) || a.localeCompare(b));
    return candidates[0] ? posix.join(root, candidates[0]) : null;
  }

  dispose(): void { this.disposed = true; this.abort.abort(); this.workspaces.clear(); }
}
