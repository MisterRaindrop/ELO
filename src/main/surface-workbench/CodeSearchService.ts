import { isUtf8 } from "node:buffer";
import { posix } from "node:path";
import { createHash } from "node:crypto";
import { assertSafeAbsPath } from "./LiteCodeService";
import type { HostRecord } from "../../shared/contracts";
import type {
  SurfaceSearchFileGroup,
  SurfaceSearchRequest,
  SurfaceSearchResult,
  SurfaceSearchReplaceRequest,
  SurfaceSearchReplaceResult,
} from "../../shared/surface-workbench";
import type { RemoteCommandRunner } from "../providers/ccmux/ssh-runner";

const MAX_BYTES = 4 * 1024 * 1024;

function validatedGlobs(globs: string[] = []): string[] {
  return globs.map((glob) => {
    if (!glob || glob.length > 1024 || /[\x00-\x1f]/u.test(glob) || /^[!:/]/u.test(glob) || glob.split("/").includes("..")) {
      throw new Error("Invalid search glob");
    }
    return glob;
  });
}

// Only positional argument numbers and constant flags enter the script. Patterns,
// globs and search text always travel as individual argv through the SSH runner.
function searchCommand(request: SurfaceSearchRequest, root: string, filesOnly: boolean): string[] {
  const include = validatedGlobs(request.includeGlobs);
  const exclude = validatedGlobs(request.excludeGlobs);
  const arg = (index: number) => "${" + (index + 3) + "}";
  const rgGlobs: string[] = [];
  const gitGlobs: string[] = [];
  const grepGlobs: string[] = [];
  [...include, ...exclude].forEach((glob, index) => {
    const neg = index >= include.length;
    const pattern = arg(index);
    rgGlobs.push(`-g "${neg ? "!" : ""}${pattern}"`);
    const prefix = neg ? ":(exclude,glob)" : ":(glob)";
    gitGlobs.push(`"${prefix}${glob.includes("/") ? "" : "**/"}${pattern}"`);
    // Portable recursive grep matches basenames. Path globs are checked on its results.
    if (!glob.includes("/") && (neg || include.every((item) => !item.includes("/")))) {
      grepGlobs.push(`--${neg ? "exclude" : "include"}="${pattern}"`);
    }
  });
  const flags = [request.caseSensitive ? "" : "-i", request.wholeWord ? "-w" : "", request.regex ? "" : "-F"].join(" ");
  const fallbackFlags = flags + (request.regex ? " -E" : "");
  const script = `
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
cd -- "$1" || { printf 'ERR\\tINVALID_ROOT\\n'; exit 0; }
if command -v rg >/dev/null 2>&1; then
  printf 'ENGINE\\trg\\n'
  rg ${filesOnly ? "-l -0" : "--json"} --max-filesize 4M --no-messages ${request.caseSensitive ? "--case-sensitive" : ""} ${flags} ${rgGlobs.join(" ")} -g '!.git' -g '!node_modules' -- "$2" .
elif git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  printf 'ENGINE\\tgit-grep\\n'
  git grep ${filesOnly ? "-l -z" : "-n --column"} -I ${fallbackFlags} -e "$2" -- ${gitGlobs.join(" ")} ':(exclude,glob)**/.git/**' ':(exclude,glob)**/node_modules/**'
else
  printf 'ENGINE\\tgrep\\n'
  grep -rIH ${filesOnly ? "-l --null" : "-n"} ${fallbackFlags} ${grepGlobs.join(" ")} --exclude-dir=.git --exclude-dir=node_modules -e "$2" .
fi
code=$?
[ "$code" -le 1 ] || exit "$code"
`;
  return ["sh", "-c", script, "moshi-surface-search", root, request.query, ...include, ...exclude];
}

function matchesFilters(rel: string, request: SurfaceSearchRequest): boolean {
  const matches = (glob: string) => posix.matchesGlob(glob.includes("/") ? rel : posix.basename(rel), glob);
  return !rel.split("/").some((part) => part.toLowerCase() === ".git" || part === "node_modules") &&
    (!request.includeGlobs?.length || request.includeGlobs.some(matches)) && !request.excludeGlobs?.some(matches);
}

const REPLACE_FILE_SCRIPT = String.raw`
set -eu
root=$(cd -P -- "$1" && pwd -P)
cd -P -- "$(dirname -- "$2")"
dir=$(pwd -P)
file="./$(basename -- "$2")"
case "$dir/" in "$root/"*) ;; *) [ "$root" = / ] || { echo OUTSIDE; exit 0; };; esac
case "$dir/$file/" in */.[gG][iI][tT]/*) echo OUTSIDE; exit 0;; esac
if [ -L "$file" ] || [ ! -f "$file" ]; then echo UNSAFE; exit 0; fi
if [ "$3" = read ]; then
  if [ "$(wc -c < "$file")" -gt 4194304 ]; then echo SKIP; exit 0; fi
  printf 'DATA\n'
  head -c 4194305 "$file" | base64
  exit 0
fi
umask 077
tmp=$(mktemp ./.moshi-replace.XXXXXX)
trap 'rm -f -- "$tmp"' EXIT
if base64 --decode </dev/null >/dev/null 2>&1; then base64 --decode > "$tmp"; else base64 -D > "$tmp"; fi
mode=$(stat -c '%a' -- "$file" 2>/dev/null || stat -f '%Lp' "$file")
chmod "$mode" "$tmp"
if command -v sha256sum >/dev/null 2>&1; then digest=$(sha256sum < "$file"); else digest=$(shasum -a 256 < "$file"); fi
case "$digest" in "$4 "*) ;; *) echo CONFLICT; exit 0;; esac
mv -f -- "$tmp" "$file"
echo OK
`;

export class CodeSearchService {
  constructor(private readonly runner: RemoteCommandRunner) {}

  async replaceInFiles(host: HostRecord, request: SurfaceSearchReplaceRequest): Promise<SurfaceSearchReplaceResult> {
    const root = assertSafeAbsPath(request.rootPath, "search root");
    const result = { filesChanged: 0, replacements: 0, changedPaths: [] as string[], errors: [] as Array<{ path: string; error: string }> };
    if (!request.query) return result;
    validatedGlobs(request.includeGlobs);
    validatedGlobs(request.excludeGlobs);
    const pattern = request.regex ? request.query : request.query.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const word = "[\\p{L}\\p{M}\\p{N}\\p{Pc}]";
    const re = new RegExp(request.wholeWord ? `(?<!${word})(?:${pattern})(?!${word})` : pattern, request.caseSensitive ? "gu" : "giu");
    const candidates = request.targetFiles ?? (await this.search(host, request, true)).groups;
    const files = new Map<string, Set<number> | undefined>();
    for (const target of candidates) {
      try {
        const path = assertSafeAbsPath(target.path, "replacement path");
        const rel = posix.relative(root, path);
        if (!rel || rel === ".." || rel.startsWith("../")) throw new Error("Replacement path is outside the workspace");
        if (!matchesFilters(rel, request)) continue;
        const lines = "lines" in target ? target.lines : undefined;
        if (!files.has(path) || lines === undefined) files.set(path, lines && new Set(lines));
        else for (const line of lines) files.get(path)?.add(line);
      } catch (err) {
        result.errors.push({ path: target.path, error: err instanceof Error ? err.message : String(err) });
      }
    }
    for (const [path, selected] of files) {
      try {
        const command = ["sh", "-c", REPLACE_FILE_SCRIPT, "moshi-replace", root, path];
        const read = await this.runner.run(host, [...command, "read"], { timeoutMs: 15_000 });
        if (read.exitCode !== 0) throw new Error(read.stderr.trim() || "Unable to read file");
        if (read.stdout.trim() === "SKIP") continue;
        if (!read.stdout.startsWith("DATA\n")) throw new Error("Expected a regular file inside the workspace");
        const bytes = Buffer.from(read.stdout.slice(5), "base64");
        if (bytes.length > MAX_BYTES || bytes.includes(0) || !isUtf8(bytes)) continue;
        const content = bytes.toString("utf8");
        // Keep the original line endings, including the absence of a final newline.
        const parts = content.split(/(\r\n|\n)/u);
        let count = 0;
        for (let i = 0; i < parts.length; i += 2) {
          if (selected && !selected.has(i / 2 + 1)) continue;
          if (i === parts.length - 1 && !parts[i] && i > 0) break;
          const line = parts[i];
          const replaced = request.regex ? line.replace(re, request.replacement) : line.replace(re, () => request.replacement);
          if (replaced === line) continue;
          for (const _match of line.matchAll(re)) count++;
          parts[i] = replaced;
        }
        if (!count) continue;
        if (!request.dryRun) {
          const digest = createHash("sha256").update(bytes).digest("hex");
          const write = await this.runner.run(host, [...command, "write", digest], {
            stdin: Buffer.from(parts.join("")).toString("base64"), timeoutMs: 20_000,
          });
          if (write.stdout.trim() === "CONFLICT") throw new Error("File changed during replacement");
          if (write.exitCode !== 0 || write.stdout.trim() !== "OK") throw new Error(write.stderr.trim() || "Unable to replace file");
        }
        result.changedPaths.push(path);
        result.filesChanged++;
        result.replacements += count;
      } catch (err) {
        result.errors.push({ path, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return result;
  }

  async search(host: HostRecord, request: SurfaceSearchRequest, filesOnly = false): Promise<SurfaceSearchResult> {
    const started = Date.now();
    const query = request.query;
    const rootPath = request.rootPath;
    const maxResults = Math.min(Math.max(request.maxResults ?? 150, 10), 400);
    if (!query || !rootPath) {
      return {
        engine: "rg",
        rootPath,
        groups: [],
        totalMatches: 0,
        truncated: false,
        durationMs: 0,
      };
    }

    const root = assertSafeAbsPath(rootPath, "search root");
    const res = await this.runner.run(host, searchCommand(request, root, filesOnly), { timeoutMs: 15_000 });
    if (res.exitCode !== 0) throw new Error(res.stderr.trim() || "Search failed");
    const newline = res.stdout.indexOf("\n");
    const first = res.stdout.slice(0, newline);
    const body = res.stdout.slice(newline + 1);
    const lines = filesOnly ? [] : body.split("\n");
    if (first.startsWith("ERR\t")) {
      throw new Error("Search root directory does not exist");
    }
    const engineRaw = first.startsWith("ENGINE\t") ? first.slice("ENGINE\t".length).trim() : "rg";
    const engine: SurfaceSearchResult["engine"] =
      engineRaw === "git-grep" ? "git-grep" : engineRaw === "grep" ? "grep" : "rg";

    const byFile = new Map<string, SurfaceSearchFileGroup>();
    let totalMatches = 0;
    let truncated = false;

    const pushMatch = (relPath: string, line: number, column: number, text: string): void => {
      if (engine === "grep" && !matchesFilters(relPath.replace(/^\.\//u, ""), request)) return;
      if (totalMatches >= maxResults) {
        truncated = true;
        return;
      }
      const cleanRel = relPath.replace(/^\.\//u, "");
      const absPath = cleanRel.startsWith("/") ? cleanRel : posix.join(rootPath, cleanRel);
      let group = byFile.get(absPath);
      if (!group) {
        group = { path: absPath, relativePath: cleanRel, matches: [] };
        byFile.set(absPath, group);
      }
      group.matches.push({ line, column, text: text.replace(/\r?\n$/u, "").slice(0, 300) });
      totalMatches += 1;
    };

    if (filesOnly) {
      for (const path of body.split("\0").filter(Boolean)) {
        const relativePath = path.replace(/^\.\//u, "");
        if (engine === "grep" && !matchesFilters(relativePath, request)) continue;
        const absolute = posix.join(root, relativePath);
        byFile.set(absolute, { path: absolute, relativePath, matches: [] });
      }
    } else if (engine === "rg") {
      for (const raw of lines) {
        if (!raw) continue;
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
          const col = (parsed.data.submatches?.[0]?.start ?? 0) + 1;
          pushMatch(parsed.data.path.text, parsed.data.line_number, col, parsed.data.lines?.text ?? "");
        } catch {
          // Ignore malformed lines
        }
      }
    } else {
      for (const raw of lines) {
        if (!raw) continue;
        const m = /^([^:]+):(\d+):(?:(\d+):)?(.*)$/u.exec(raw);
        if (!m) continue;
        pushMatch(m[1], Number(m[2]), m[3] ? Number(m[3]) : 1, m[4] ?? "");
      }
    }

    return {
      engine,
      rootPath,
      groups: [...byFile.values()],
      totalMatches,
      truncated,
      durationMs: Date.now() - started,
    };
  }
}
