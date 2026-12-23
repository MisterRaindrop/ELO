import { constants } from "node:fs";
import { lstat, open, opendir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";

// The same read-only operations as `projectReaderScript`, for a project on this Mac, so a fresh
// Mac without Python can still discuss a local project. Kept to the script's rules and output.

const BLOCKED_DIRS = new Set([".git", ".ssh", ".gnupg", "node_modules", "vendor", ".venv", "venv", "dist", "out", "build", ".cache", ".next"]);
const BLOCKED_NAMES = new Set([".npmrc", ".netrc", ".pypirc", ".aws", ".azure", "credentials", "credentials.json", "secrets.json", "secrets.yaml", "secrets.yml", "id_rsa", "id_ed25519"]);
const BLOCKED_SUFFIXES = [".pem", ".key", ".p12", ".pfx", ".keystore"];
const MAX_FILE = 196_608;
// Python's str.splitlines() boundaries.
const LINE_BREAK = /\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/u;

class ReadError extends Error {}

function permitted(name: string): boolean {
  const n = name.toLowerCase();
  return !BLOCKED_DIRS.has(n) && !BLOCKED_NAMES.has(n) && !n.startsWith(".env") && !BLOCKED_SUFFIXES.some((suffix) => n.endsWith(suffix));
}

function splitLines(text: string): string[] {
  const lines = text.split(LINE_BREAK);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** Python slices and lengths count code points, not UTF-16 units. */
function head(text: string, count: number): string {
  if (text.length <= count) return text;
  return Array.from(text).slice(0, count).join("");
}

function codePoints(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

function integer(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  const number = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
  if (!Number.isFinite(number)) throw new ReadError(`invalid literal for int() with base 10: '${String(value)}'`);
  return Math.trunc(number);
}

async function isLink(path: string): Promise<boolean> {
  try { return (await lstat(path)).isSymbolicLink(); } catch { return false; }
}

async function resolvedPath(path: string): Promise<string> {
  try { return await realpath(path); } catch { return path; }
}

export async function readLocalProject(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 4_000;
  try {
    const requested = typeof request.root === "string" ? request.root : "";
    const expanded = requested === "~" ? homedir() : requested.startsWith("~/") ? join(homedir(), requested.slice(2)) : requested;
    const root = await resolvedPath(expanded);
    const rootPrefix = root.endsWith(sep) ? root : root + sep;
    const within = async (path: string): Promise<boolean> => {
      const real = await resolvedPath(path);
      return real === root || real.startsWith(rootPrefix);
    };
    const resolve = async (value: unknown): Promise<string> => {
      if (typeof value !== "string" || value.includes("\0") || isAbsolute(value)) throw new ReadError("Use a path relative to the selected project");
      const parts = value.split("/");
      if (parts.some((part) => part === ".." || (part !== "" && part !== "." && !permitted(part)))) throw new ReadError("This path is outside the readable project scope");
      let path = root;
      for (const part of parts) {
        path = join(path, part);
        if (await isLink(path)) throw new ReadError("Symbolic links are not read");
      }
      if (!await within(path)) throw new ReadError("Path is outside the selected project");
      return path;
    };
    const read = async (path: string): Promise<string | null> => {
      const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > MAX_FILE) return null;
        const buffer = Buffer.alloc(MAX_FILE + 1);
        let length = 0;
        while (length < buffer.length) {
          const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
          if (!bytesRead) break;
          length += bytesRead;
        }
        const data = buffer.subarray(0, length);
        if (length > MAX_FILE || data.includes(0)) return null;
        try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data); } catch { return null; }
      } finally { await handle.close(); }
    };

    let isDirectory = false;
    try { isDirectory = (await stat(root)).isDirectory(); } catch { /* Missing. */ }
    if (root === "/" || !isDirectory) throw new ReadError("Select an existing project directory");
    const operation = request.operation;
    if (operation === "inspect") return { root };
    if (operation === "read_file") {
      const path = await resolve(request.path ?? "");
      const content = await read(path);
      if (content === null) throw new ReadError("File is binary or exceeds 192 KiB");
      const lines = splitLines(content);
      const start = Math.max(1, Math.min(100_000, integer(request.start, 1)));
      const count = Math.max(1, Math.min(160, integer(request.count, 100)));
      const text = lines.slice(start - 1, start - 1 + count).map((line, index) => `${start + index}: ${line}`).join("\n");
      return { path: relative(root, path) || ".", totalLines: lines.length, text: head(text, 14_000) };
    }
    if (operation === "list_files" || operation === "search_text") {
      const base = await resolve(request.path ?? "");
      const query = head(String(request.query ?? ""), 200);
      if (operation === "search_text" && !query) throw new ReadError("Search text is required");
      const needle = query.toLowerCase();
      const limit = operation === "list_files" ? 300 : 60;
      const results: unknown[] = [];
      let scanned = 0;
      let readBytes = 0;
      let truncated = false;
      // os.walk(top-down, followlinks=False): a directory's files, then its sorted subdirectories.
      const walk = async (directory: string): Promise<void> => {
        let entries: { name: string; dir: boolean }[];
        try {
          const handle = await opendir(directory);
          entries = [];
          for await (const entry of handle) {
            let dir = entry.isDirectory();
            if (entry.isSymbolicLink()) {
              try { dir = (await stat(join(directory, entry.name))).isDirectory(); } catch { dir = false; }
            }
            entries.push({ name: entry.name, dir });
          }
        } catch { return; }
        const byName = (a: { name: string }, b: { name: string }): number => a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
        const dirs = [];
        for (const entry of entries.filter((item) => item.dir).sort(byName)) {
          if (permitted(entry.name) && !await isLink(join(directory, entry.name))) dirs.push(entry.name);
        }
        for (const entry of entries.filter((item) => !item.dir).sort(byName)) {
          const path = join(directory, entry.name);
          if (!permitted(entry.name) || await isLink(path) || !await within(path)) continue;
          scanned += 1;
          if (scanned > 1_500 || Date.now() > deadline || readBytes > 8_388_608) { truncated = true; break; }
          const relativePath = relative(root, path);
          if (operation === "list_files") results.push(relativePath);
          else {
            let content: string | null;
            try { content = await read(path); } catch { continue; }
            if (content === null) continue;
            readBytes += codePoints(content);
            const lines = splitLines(content);
            for (let index = 0; index < lines.length; index += 1) {
              if (lines[index].toLowerCase().includes(needle)) {
                results.push({ path: relativePath, line: index + 1, text: head(lines[index], 360) });
                if (results.length >= 60) break;
              }
            }
          }
          if (results.length >= limit) { truncated = true; break; }
        }
        if (truncated) return;
        for (const name of dirs) {
          await walk(join(directory, name));
          if (truncated) return;
        }
      };
      await walk(base);
      return { entries: results, truncated, scanned };
    }
    throw new ReadError("Unknown read operation");
  } catch (error) {
    if (error instanceof ReadError) return { error: error.message };
    // As the script answers OSError: a missing or unreadable file is a refusal, not a crash.
    if (error instanceof Error && "code" in error) return { error: error.message };
    throw error;
  }
}
