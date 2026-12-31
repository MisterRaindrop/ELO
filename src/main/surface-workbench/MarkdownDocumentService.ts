import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { link, lstat, open, realpath, rename, stat, unlink } from "node:fs/promises";
import { posix } from "node:path";
import type { HostRecord } from "../../shared/contracts";
import type { MarkdownDocumentResult, MarkdownSaveRequest, MarkdownSaveResult } from "../../shared/surface-workbench";
import type { RemoteCommandRunner } from "../providers/ccmux/ssh-runner";
import { assertSafeAbsPath } from "./LiteCodeService";

export const MARKDOWN_DOCUMENT_LIMIT = 4 * 1024 * 1024;
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const MISSING = "missing";

export function markdownPath(path: string): string {
  if (typeof path !== "string" || path.length > 4096 || path.endsWith("/") || path.endsWith("/.")) {
    throw new Error("Invalid Markdown document path");
  }
  return assertSafeAbsPath(path, "Markdown document path");
}

interface Metadata {
  diskVersion: string;
  sizeBytes: number;
  modifiedAt: number;
  mode: number;
}

interface Snapshot extends Metadata {
  canonicalPath: string;
  bytes: Buffer;
}

// Compare the same tuple in the reader, the last pre-rename check, and the watcher.
// Include inode and change time to catch atomic replacements and restored mtimes.
// Access time is deliberately absent so reads cannot trigger a change.
function metadata(info: BigIntStats): Metadata {
  if (!info.isFile()) throw new Error("Expected a regular Markdown file");
  return {
    diskVersion: [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":"),
    sizeBytes: Number(info.size),
    modifiedAt: Number(info.mtimeNs / 1_000_000n),
    mode: Number(info.mode & 0o777n),
  };
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

async function canonicalLocal(path: string): Promise<string> {
  try {
    return markdownPath(await realpath(path));
  } catch (error) {
    if (!missing(error)) throw error;
    const entry = await lstat(path).catch(error => {
      if (!missing(error)) throw error;
    });
    if (entry?.isSymbolicLink()) throw new Error("Invalid Markdown symlink");
    if (entry) return markdownPath(await realpath(path)); // Created after the first lookup.
    return markdownPath(posix.join(await realpath(posix.dirname(path)), posix.basename(path)));
  }
}

async function localVersion(path: string, follow: boolean): Promise<string> {
  try {
    return metadata(await (follow ? stat : lstat)(path, { bigint: true })).diskVersion;
  } catch (error) {
    if (missing(error)) return MISSING;
    throw error;
  }
}

async function readLocal(canonicalPath: string): Promise<Snapshot | null> {
  const file = await open(canonicalPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(error => { if (!missing(error)) throw error; });
  if (!file) return null;
  try {
    const info = metadata(await file.stat({ bigint: true }));
    // Inspect a bounded prefix for the format of an oversized document.
    const bytes = Buffer.allocUnsafe(info.sizeBytes > MARKDOWN_DOCUMENT_LIMIT ? 8192 : info.sizeBytes);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== bytes.length || metadata(await file.stat({ bigint: true })).diskVersion !== info.diskVersion) {
      throw new Error("Markdown file changed during read");
    }
    return { ...info, canonicalPath, bytes };
  } finally {
    await file.close();
  }
}

async function commitLocal(path: string, bytes: Buffer, previous: Snapshot | null): Promise<Metadata | null> {
  const temp = posix.join(posix.dirname(path), ".elo-md-" + randomUUID());
  const file = await open(temp, "wx", 0o600);
  let replaced = false;
  try {
    await file.writeFile(bytes);
    if (previous) await file.chmod(previous.mode);
    await file.sync();
    if (await localVersion(path, false) !== (previous?.diskVersion ?? MISSING)) return null;
    if (previous) {
      await rename(temp, path);
      replaced = true;
    } else {
      // Create without clobbering a file created since the version check.
      try {
        await link(temp, path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return null;
        throw error;
      }
      await unlink(temp);
      replaced = true;
    }
    return metadata(await file.stat({ bigint: true }));
  } finally {
    try { await file.close(); } finally { if (!replaced) await unlink(temp); }
  }
}

// The SSH runner quotes every argv element. Contents travel on stdin only. Metadata
// polling and commits never transfer the file body back to the client.
const REMOTE_DOCUMENT = String.raw`
import os, sys, json, base64, stat, tempfile
op, limit, *paths = sys.argv[1:]
limit = int(limit)

def meta(s):
    if not stat.S_ISREG(s.st_mode): raise ValueError("Expected regular file")
    version = ":".join(map(str, (s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns)))
    return dict(diskVersion=version, sizeBytes=s.st_size, modifiedAt=s.st_mtime_ns // 1000000, mode=s.st_mode & 0o777)

def version(path, follow=True):
    try:
        return meta(os.stat(path, follow_symlinks=follow))["diskVersion"]
    except FileNotFoundError:
        return "missing"

def watched_version(path):
    try: return version(path)
    except (OSError, ValueError): return None

def canonical(path):
    if os.path.islink(path) and not os.path.exists(path): raise ValueError("Dangling symlink")
    return os.path.realpath(path)

def read(path):
    path = canonical(path)
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "rb") as f:
        result = meta(os.fstat(fd))
        result["canonicalPath"] = path
        size = result["sizeBytes"] if result["sizeBytes"] <= limit else 8192
        data = f.read(size)
        if len(data) != size or meta(os.fstat(fd))["diskVersion"] != result["diskVersion"]:
            raise ValueError("File changed during read")
        result["data"] = base64.b64encode(data).decode("ascii")
        return result

def commit(path, expected, mode, size):
    data = base64.b64decode(sys.stdin.buffer.read(), validate=True)
    if len(data) > limit or len(data) != int(size): raise ValueError("Invalid document size")
    fd, temp = tempfile.mkstemp(prefix=".elo-md-", dir=os.path.dirname(path))
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            if expected != "missing": os.fchmod(fd, int(mode) & 0o777)
            os.fsync(fd)
            if version(path, False) != expected: return None
            if expected == "missing":
                try: os.link(temp, path)
                except FileExistsError: return None
                os.unlink(temp)
            else:
                os.replace(temp, path)
            temp = None
            return meta(os.fstat(fd))
    finally:
        if temp: os.unlink(temp)

if op == "versions": result = [watched_version(path) for path in json.load(sys.stdin.buffer)]
elif op == "resolve": result = canonical(paths[0])
elif op == "read": result = read(paths[0])
elif op == "commit": result = commit(*paths)
else: raise ValueError("Invalid operation")
print(json.dumps(result))
`;

function decode(path: string, raw: Snapshot): MarkdownDocumentResult {
  const { bytes, canonicalPath, diskVersion, modifiedAt, sizeBytes } = raw;
  const info = { path, canonicalPath, diskVersion, modifiedAt, sizeBytes };
  const hasBom = bytes.subarray(0, BOM.length).equals(BOM);
  const newline = bytes.indexOf(10);
  const format = { hasBom, eol: newline > 0 && bytes[newline - 1] === 13 ? "crlf" as const : "lf" as const };
  if (sizeBytes > MARKDOWN_DOCUMENT_LIMIT) return { ...info, ...format, kind: "too-large", limitBytes: MARKDOWN_DOCUMENT_LIMIT };
  if (bytes.length !== sizeBytes) throw new Error("Incomplete Markdown file");
  if (bytes.includes(0) || !isUtf8(bytes)) return { ...info, ...format, kind: "binary" };
  const content = bytes.toString("utf8", hasBom ? BOM.length : 0).replaceAll("\r\n", "\n");
  return { ...info, ...format, kind: "text", content };
}

function conflict(doc: MarkdownDocumentResult | null): MarkdownSaveResult {
  return {
    ok: false, kind: "conflict", conflict: true, diskVersion: doc?.diskVersion ?? MISSING,
    diskContent: doc?.kind === "text" ? doc.content : null, modifiedAt: doc?.modifiedAt,
  };
}

export class MarkdownDocumentService {
  private readonly resolving = new Map<string, { signal?: AbortSignal; path: Promise<string> }>();
  private readonly writes = new Map<string, Promise<void>>();

  constructor(private readonly runner: RemoteCommandRunner) {}

  private async remote<T>(host: HostRecord, op: string, args: string[], stdin?: string, signal?: AbortSignal): Promise<T> {
    const result = await this.runner.run(host, ["python3", "-I", "-c", REMOTE_DOCUMENT, op, String(MARKDOWN_DOCUMENT_LIMIT), ...args],
      { timeoutMs: 20_000, retryableRead: op !== "commit", signal, stdin });
    if (result.exitCode !== 0) throw new Error("Remote Markdown operation failed");
    return JSON.parse(result.stdout) as T;
  }

  async readVersions(host: HostRecord, isLocal: boolean, paths: string[], signal: AbortSignal): Promise<(string | null)[]> {
    const files = paths.map(markdownPath);
    signal.throwIfAborted();
    // An inaccessible entry must not prevent siblings from being refreshed.
    if (isLocal) return Promise.all(files.map(path => localVersion(path, true).catch(() => null)));
    const versions = await this.remote<(string | null)[]>(host, "versions", [], JSON.stringify(files), signal);
    if (!Array.isArray(versions) || versions.length !== paths.length || versions.some(v => v !== null && (typeof v !== "string" || !v))) {
      throw new Error("Invalid remote Markdown versions");
    }
    return versions;
  }

  private async snapshot(host: HostRecord, isLocal: boolean, path: string, signal?: AbortSignal): Promise<Snapshot | null> {
    signal?.throwIfAborted();
    if (isLocal) return readLocal(await canonicalLocal(path));
    const raw = await this.remote<Omit<Snapshot, "bytes"> & { data: string } | null>(host, "read", [path], undefined, signal);
    if (raw === null) return null;
    const { data, ...info } = raw;
    if (typeof data !== "string" || !Number.isSafeInteger(info.sizeBytes) || info.sizeBytes < 0 ||
        typeof info.diskVersion !== "string" || !info.diskVersion || info.diskVersion === MISSING ||
        data.length > Math.ceil(MARKDOWN_DOCUMENT_LIMIT / 3) * 4) throw new Error("Invalid remote Markdown file");
    return { ...info, canonicalPath: markdownPath(info.canonicalPath), bytes: Buffer.from(data, "base64") };
  }

  async readDocument(host: HostRecord, isLocal: boolean, filePath: string, signal?: AbortSignal, pinnedPath?: string): Promise<MarkdownDocumentResult> {
    const path = markdownPath(filePath);
    const raw = await this.snapshot(host, isLocal, path, signal);
    if (!raw) throw new Error("Markdown file not found");
    if (pinnedPath && raw.canonicalPath !== pinnedPath) throw new Error("Markdown path changed");
    return decode(path, raw);
  }

  // Concurrent saves of the same spelling should enter the queue in call order,
  // independent of SSH latency. Never cache a resolved symlink across saves.
  resolveCanonicalPath(host: HostRecord, isLocal: boolean, path: string, signal?: AbortSignal): Promise<string> {
    const key = JSON.stringify([host.id, path]);
    const pending = this.resolving.get(key);
    if (pending && pending.signal === signal) return pending.path;
    const lookup = isLocal ? canonicalLocal(path) : this.remote<string>(host, "resolve", [path], undefined, signal).then(markdownPath);
    const result = lookup.finally(() => {
      if (this.resolving.get(key)?.path === result) this.resolving.delete(key);
    });
    this.resolving.set(key, { signal, path: result });
    return result;
  }

  async saveDocument(host: HostRecord, isLocal: boolean, request: MarkdownSaveRequest, signal?: AbortSignal, pinnedPath?: string): Promise<MarkdownSaveResult> {
    signal?.throwIfAborted();
    const path = markdownPath(request.filePath);
    if (host.id !== request.hostId || typeof request.content !== "string" ||
        (request.expectedDiskVersion !== undefined && typeof request.expectedDiskVersion !== "string")) {
      throw new Error("Invalid Markdown save request");
    }
    const canonicalPath = await this.resolveCanonicalPath(host, isLocal, path, signal);
    if (pinnedPath && pinnedPath !== canonicalPath) throw new Error("Markdown path changed");
    const key = JSON.stringify([host.id, canonicalPath]);
    const start = this.writes.get(key) ?? Promise.resolve();
    const result = start.then(() => this.saveQueued(host, isLocal, request, path, canonicalPath, signal));
    const tail = result.then(() => {}, () => {});
    this.writes.set(key, tail);
    try {
      return await result;
    } finally {
      if (this.writes.get(key) === tail) this.writes.delete(key);
    }
  }

  private async saveQueued(host: HostRecord, isLocal: boolean, request: MarkdownSaveRequest, path: string,
    canonicalPath: string, signal?: AbortSignal): Promise<MarkdownSaveResult> {
    const raw = await this.snapshot(host, isLocal, path, signal);
    signal?.throwIfAborted();
    if (raw && raw.canonicalPath !== canonicalPath) throw new Error("Markdown path changed");
    const current = raw && decode(path, raw);
    if (current?.kind === "too-large") return { ok: false, kind: "too-large", sizeBytes: current.sizeBytes, limitBytes: current.limitBytes };
    if (request.forceOverwrite !== true && (request.expectedDiskVersion ?? MISSING) !== (current?.diskVersion ?? MISSING)) {
      return conflict(current);
    }
    if (current?.kind === "binary" || request.content.includes("\0")) return { ok: false, kind: "binary" };
    const hasBom = current?.hasBom ?? request.content.startsWith("\uFEFF");
    const crlf = current ? current.eol === "crlf" : request.content.includes("\r\n");
    const normalized = request.content.replace(/^\uFEFF/u, "").replaceAll("\r\n", "\n");
    const text = (hasBom ? "\uFEFF" : "") + (crlf ? normalized.replaceAll("\n", "\r\n") : normalized);
    const sizeBytes = Buffer.byteLength(text);
    if (sizeBytes > MARKDOWN_DOCUMENT_LIMIT) return { ok: false, kind: "too-large", sizeBytes, limitBytes: MARKDOWN_DOCUMENT_LIMIT };
    const bytes = Buffer.from(text);
    // Once a commit begins let it finish, including temporary file cleanup.
    const saved = isLocal ? await commitLocal(canonicalPath, bytes, raw)
      : await this.remote<Metadata | null>(host, "commit",
        [canonicalPath, raw?.diskVersion ?? MISSING, String(raw?.mode ?? 0o600), String(sizeBytes)], bytes.toString("base64"));
    if (!saved) {
      const latest = await this.snapshot(host, isLocal, path, signal);
      if (latest && latest.canonicalPath !== canonicalPath) throw new Error("Markdown path changed");
      return conflict(latest && decode(path, latest));
    }
    return { ok: true, path, canonicalPath, sizeBytes: saved.sizeBytes, diskVersion: saved.diskVersion, modifiedAt: saved.modifiedAt };
  }
}
