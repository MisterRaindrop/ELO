import { posix } from "node:path";
import { PluginCallError } from "../../shared/plugins/plugin-protocol";
import { PLUGIN_READ_MAX_BYTES, PLUGIN_WRITTEN_FILE_MAX_BYTES } from "../../shared/plugins/plugin-host-methods";
import type { PluginFileAccess } from "./plugin-file-access";
import { normalizeRequestedPath, pathAllowed } from "./plugin-remote-paths";
import { readTranscriptWrites, writtenPathsFromTranscript } from "./plugin-written-files";

export interface RemoteReadResult {
  data: string;
  bytesRead: number;
  size: number;
  mtimeMs: number;
  inode?: number;
  eof: boolean;
}

/** What the grep for a written file may bring back from a transcript. */
const TRANSCRIPT_GREP_MAX_BYTES = 12 * 1024 * 1024;
const DEFAULT_LIST_LIMIT = 5_000;

/**
 * `remote.list`, `remote.readFile` and `remote.readWrittenFile`, scoped. A requested path is
 * normalized (`~` expanded, `..` resolved) and must match a declared glob; so must the place it
 * really is (`realpath`), so a symbolic link cannot lead out of the declared paths.
 */
export class PluginRemoteService {
  constructor(private readonly access: (hostId: string) => Promise<PluginFileAccess>) {}

  async list(globs: readonly string[], request: { hostId: string; path: string; recursive?: boolean; sinceMtimeMs?: number; limit?: number }): Promise<{ entries: Array<{ path: string; size: number; mtimeMs: number; inode?: number; kind: "file" | "dir" }>; truncated: boolean }> {
    const files = await this.access(request.hostId);
    const { path, homes } = await this.scoped(files, globs, request.path);
    const info = await files.stat(path);
    if (!info) throw new PluginCallError("action_failed", `没有这个目录：${request.path}`);
    if (info.kind !== "dir") throw new PluginCallError("invalid_params", `不是目录：${request.path}`);
    const listed = await files.list(path, { recursive: request.recursive === true, ...(request.sinceMtimeMs === undefined ? {} : { sinceMtimeMs: request.sinceMtimeMs }), limit: request.limit ?? DEFAULT_LIST_LIMIT });
    const entries = listed.entries
      .filter((entry) => entry.kind !== "other" && pathAllowed(posix.normalize(entry.path), globs, homes))
      .map((entry) => ({ path: entry.path, size: entry.size, mtimeMs: entry.mtimeMs, ...(entry.inode === undefined ? {} : { inode: entry.inode }), kind: entry.kind as "file" | "dir" }));
    return { entries, truncated: listed.truncated };
  }

  async readFile(globs: readonly string[], request: { hostId: string; path: string; offset?: number; maxBytes?: number }): Promise<RemoteReadResult> {
    const files = await this.access(request.hostId);
    const { path } = await this.scoped(files, globs, request.path);
    const offset = request.offset ?? 0;
    // At least one whole UTF-8 character (4 bytes), so a read can always make progress without splitting one.
    const maxBytes = Math.max(4, Math.min(request.maxBytes ?? PLUGIN_READ_MAX_BYTES, PLUGIN_READ_MAX_BYTES));
    const read = await files.read(path, offset, maxBytes).catch((error: unknown) => {
      throw new PluginCallError("action_failed", `读不到 ${request.path}：${error instanceof Error ? error.message : String(error)}`);
    });
    if (offset >= read.size) {
      return { data: "", bytesRead: 0, size: read.size, mtimeMs: read.mtimeMs, ...(read.inode === undefined ? {} : { inode: read.inode }), eof: true };
    }
    const atEnd = offset + read.bytes.length >= read.size;
    let consumed = completeUtf8Length(read.bytes);
    // A cut character waits for the next call; at the end of the file, or for bytes that are not
    // UTF-8 at all, everything read is passed on (as replacement characters) so reading moves on.
    if (consumed === 0 || atEnd) consumed = read.bytes.length;
    return {
      data: read.bytes.subarray(0, consumed).toString("utf8"),
      bytesRead: consumed,
      size: read.size,
      mtimeMs: read.mtimeMs,
      ...(read.inode === undefined ? {} : { inode: read.inode }),
      eof: offset + consumed >= read.size,
    };
  }

  async readWrittenFile(globs: readonly string[], request: { hostId: string; transcriptPath: string; path: string }): Promise<RemoteReadResult> {
    const files = await this.access(request.hostId);
    const transcript = await this.scoped(files, globs, request.transcriptPath);
    if (!transcript.path.endsWith(".jsonl")) throw new PluginCallError("invalid_params", "会话记录应是 .jsonl 文件");
    const home = await files.home();
    const target = normalizeRequestedPath(request.path, home.home);
    if (!target || target === "/") throw new PluginCallError("invalid_params", "文件路径无效");
    // The calls naming the file (and the cwd records that place relative paths), then their results.
    const lines = await files.grepLines(transcript.path, [posix.basename(target), '"turn_context"', '"session_meta"'], TRANSCRIPT_GREP_MAX_BYTES);
    const ids = [...readTranscriptWrites(lines).calls.get(target) ?? []].filter((id) => /^[A-Za-z0-9_.:-]{1,200}$/u.test(id)).slice(0, 50);
    const seen = new Set(lines);
    const results = ids.length
      ? (await files.grepLines(transcript.path, ids.map((id) => `"${id}"`), TRANSCRIPT_GREP_MAX_BYTES)).filter((line) => !seen.has(line))
      : [];
    if (!writtenPathsFromTranscript([...lines, ...results]).has(target)) {
      throw new PluginCallError("capability_denied", "这个会话里的 Agent 没有写过这个文件");
    }
    // The file the Agent wrote, not a link put in its place afterwards.
    const [real, realDirectory] = await Promise.all([files.realpath(target), files.realpath(posix.dirname(target))]);
    if (!real) throw new PluginCallError("action_failed", "文件已经不在了");
    if (!realDirectory || real.replace(/\\/gu, "/") !== posix.join(realDirectory.replace(/\\/gu, "/"), posix.basename(target))) {
      throw new PluginCallError("capability_denied", "文件已被替换为链接");
    }
    const info = await files.stat(real);
    if (!info || info.kind !== "file") throw new PluginCallError("action_failed", "不是普通文件");
    if (info.size > PLUGIN_WRITTEN_FILE_MAX_BYTES) throw new PluginCallError("too_large", "文件超过 1 MiB");
    const read = await files.read(real, 0, PLUGIN_WRITTEN_FILE_MAX_BYTES);
    if (read.bytes.includes(0)) throw new PluginCallError("invalid_params", "不是文本文件");
    let data: string;
    try { data = new TextDecoder("utf-8", { fatal: true }).decode(read.bytes); } catch { throw new PluginCallError("invalid_params", "不是 UTF-8 文本文件"); }
    return {
      data, bytesRead: read.bytes.length, size: read.size, mtimeMs: read.mtimeMs,
      ...(read.inode === undefined ? {} : { inode: read.inode }), eof: read.bytes.length >= read.size,
    };
  }

  private async scoped(files: PluginFileAccess, globs: readonly string[], requested: string): Promise<{ path: string; homes: string[] }> {
    const { home, realHome } = await files.home();
    const homes = home === realHome ? [home] : [home, realHome];
    const path = normalizeRequestedPath(requested, home);
    if (!path) throw new PluginCallError("invalid_params", "路径无效");
    if (!pathAllowed(path, globs, homes)) throw new PluginCallError("capability_denied", `路径不在插件声明的范围内：${requested}`);
    const real = await files.realpath(path);
    if (!real) throw new PluginCallError("action_failed", `没有这个文件：${requested}`);
    if (!pathAllowed(real, globs, homes)) throw new PluginCallError("capability_denied", `路径指向声明范围之外：${requested}`);
    return { path, homes };
  }
}

/** How many leading bytes of `bytes` end on a complete UTF-8 character. */
export function completeUtf8Length(bytes: Uint8Array): number {
  const length = bytes.length;
  for (let back = 1; back <= Math.min(3, length); back += 1) {
    const byte = bytes[length - back]!;
    if ((byte & 0xc0) === 0x80) continue; // continuation byte
    const needed = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return needed > back ? length - back : length;
  }
  return length;
}
