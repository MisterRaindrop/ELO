import { createReadStream } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { posix } from "node:path";
import type { HostRecord } from "../../shared/contracts";
import type { RemoteCommandRunner } from "../remote";

/**
 * File reads a plugin's `remote:read` calls run on, one host each: this Mac through `fs`, any other
 * host through Moshi's own ssh connection (the worker never holds ssh credentials). Scoping is the
 * caller's job (plugin-remote-service.ts); these only read. Symbolic links are never followed while
 * listing, and `realpath` lets the caller judge where a link really points.
 */
export interface PluginFileStat {
  path: string;
  size: number;
  mtimeMs: number;
  inode?: number;
  kind: "file" | "dir" | "other";
}

export interface PluginFileRead {
  bytes: Buffer;
  size: number;
  mtimeMs: number;
  inode?: number;
}

export interface PluginFileAccess {
  /** The home directory as `~` names it, and its real path. */
  home(): Promise<{ home: string; realHome: string }>;
  /** The resolved path, or undefined when nothing is there. */
  realpath(path: string): Promise<string | undefined>;
  stat(path: string): Promise<PluginFileStat | undefined>;
  list(directory: string, options: { recursive: boolean; sinceMtimeMs?: number; limit: number }): Promise<{ entries: PluginFileStat[]; truncated: boolean }>;
  read(path: string, offset: number, maxBytes: number): Promise<PluginFileRead>;
  /** The file's lines that contain any of `needles`, in order, at most `maxBytes` of them. */
  grepLines(path: string, needles: readonly string[], maxBytes: number): Promise<string[]>;
}

const kindOf = (info: { isFile(): boolean; isDirectory(): boolean }): PluginFileStat["kind"] =>
  info.isFile() ? "file" : info.isDirectory() ? "dir" : "other";

export class LocalFileAccess implements PluginFileAccess {
  constructor(private readonly homeDirectory: string = homedir()) {}

  async home(): Promise<{ home: string; realHome: string }> {
    return { home: this.homeDirectory, realHome: await realpath(this.homeDirectory).catch(() => this.homeDirectory) };
  }

  realpath(path: string): Promise<string | undefined> {
    return realpath(path).catch(() => undefined);
  }

  async stat(path: string): Promise<PluginFileStat | undefined> {
    const info = await stat(path).catch(() => undefined);
    return info && { path, size: info.size, mtimeMs: info.mtimeMs, inode: info.ino, kind: kindOf(info) };
  }

  async list(directory: string, options: { recursive: boolean; sinceMtimeMs?: number; limit: number }): Promise<{ entries: PluginFileStat[]; truncated: boolean }> {
    const entries: PluginFileStat[] = [];
    const pending = [directory];
    let truncated = false;
    while (pending.length) {
      const current = pending.shift()!;
      const names = await readdir(current).catch(() => [] as string[]);
      names.sort();
      for (const name of names) {
        const path = posix.join(current, name);
        const info = await lstat(path).catch(() => undefined);
        if (!info || info.isSymbolicLink()) continue;
        const kind = kindOf(info);
        if (kind === "other") continue;
        if (kind === "dir" && options.recursive) pending.push(path);
        if (options.sinceMtimeMs !== undefined && kind === "file" && info.mtimeMs <= options.sinceMtimeMs) continue;
        if (entries.length >= options.limit) { truncated = true; return { entries, truncated }; }
        entries.push({ path, size: info.size, mtimeMs: info.mtimeMs, inode: info.ino, kind });
      }
    }
    return { entries, truncated };
  }

  async read(path: string, offset: number, maxBytes: number): Promise<PluginFileRead> {
    const handle = await open(path, "r");
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new Error("不是普通文件");
      const length = Math.max(0, Math.min(maxBytes, info.size - offset));
      const bytes = Buffer.alloc(length);
      const { bytesRead } = length ? await handle.read(bytes, 0, length, offset) : { bytesRead: 0 };
      return { bytes: bytes.subarray(0, bytesRead), size: info.size, mtimeMs: info.mtimeMs, inode: info.ino };
    } finally {
      await handle.close();
    }
  }

  async grepLines(path: string, needles: readonly string[], maxBytes: number): Promise<string[]> {
    const lines: string[] = [];
    let remaining = maxBytes;
    const overlap = Math.max(0, ...needles.map((needle) => needle.length - 1));
    let tail = "", line = "", size = 0, matched = false;
    const consume = (part: string, atEnd: boolean): boolean => {
      if (!matched) {
        const text = tail + part;
        matched = needles.some((needle) => text.includes(needle));
        if (!atEnd && overlap) tail = text.slice(-overlap);
      }
      size += Buffer.byteLength(part);
      line = size <= remaining ? line + part : "";
      if (matched && size > remaining) return false;
      if (atEnd) {
        if (matched) {
          // A short slice of a stream chunk would otherwise keep the whole chunk alive.
          lines.push(Buffer.from(line).toString("utf8"));
          remaining -= size;
        }
        tail = ""; line = ""; size = 0; matched = false;
      }
      return true;
    };
    let endedWithCR = false;
    for await (const chunk of createReadStream(path, { encoding: "utf8" }) as AsyncIterable<string>) {
      let start = endedWithCR && chunk.startsWith("\n") ? 1 : 0;
      endedWithCR = chunk.endsWith("\r");
      const delimiters = /\r\n?|\n/g;
      delimiters.lastIndex = start;
      for (let match = delimiters.exec(chunk); match; match = delimiters.exec(chunk)) {
        if (!consume(chunk.slice(start, match.index), true)) return lines;
        start = delimiters.lastIndex;
      }
      if (start < chunk.length && !consume(chunk.slice(start), false)) return lines;
    }
    if (size) consume("", true);
    return lines;
  }
}

/**
 * One small Python program per call, as the phone's chat view already runs on hosts
 * (agent-transcript-reader.ts): argv only, JSON out, file bytes as base64. Python 3.6+.
 */
export const PLUGIN_FILE_SCRIPT = String.raw`
import os,sys,json,stat,base64
op=sys.argv[1]
def out(v):
    sys.stdout.write(json.dumps(v)); sys.stdout.flush(); sys.exit(0)
def kind(m):
    return "file" if stat.S_ISREG(m) else "dir" if stat.S_ISDIR(m) else "other"
def entry(p,s):
    return {"path":p,"size":s.st_size,"mtimeMs":s.st_mtime*1000,"inode":s.st_ino,"kind":kind(s.st_mode)}
if op=="home":
    h=os.path.expanduser("~"); out({"home":h,"realHome":os.path.realpath(h)})
path=sys.argv[2]
if op=="realpath":
    out({"path":os.path.realpath(path) if os.path.lexists(path) else None})
if op=="stat":
    try: out({"entry":entry(path,os.stat(path))})
    except OSError: out({"entry":None})
if op=="list":
    recursive=sys.argv[3]=="1"; since=float(sys.argv[4]) if sys.argv[4] else None; limit=int(sys.argv[5])
    entries=[]; pending=[path]
    while pending:
        cur=pending.pop(0)
        try: names=sorted(os.listdir(cur))
        except OSError: continue
        for n in names:
            p=os.path.join(cur,n)
            try: s=os.lstat(p)
            except OSError: continue
            if stat.S_ISLNK(s.st_mode): continue
            k=kind(s.st_mode)
            if k=="other": continue
            if k=="dir" and recursive: pending.append(p)
            if since is not None and k=="file" and s.st_mtime*1000<=since: continue
            if len(entries)>=limit: out({"entries":entries,"truncated":True})
            entries.append(entry(p,s))
    out({"entries":entries,"truncated":False})
if op=="read":
    offset=int(sys.argv[3]); size=int(sys.argv[4])
    with open(path,"rb") as f:
        s=os.fstat(f.fileno())
        if not stat.S_ISREG(s.st_mode): out({"error":"not a file"})
        f.seek(offset); data=f.read(max(0,size))
    out({"data":base64.b64encode(data).decode("ascii"),"size":s.st_size,"mtimeMs":s.st_mtime*1000,"inode":s.st_ino})
if op=="grep":
    limit=int(sys.argv[3]); needles=[n.encode("utf-8","surrogateescape") for n in sys.argv[4:]]
    lines=[]; total=0; overlap=max([len(n)-1 for n in needles]+[0])
    with open(path,"rb") as f:
        while True:
            line=f.readline(limit-total+1)
            if not line: break
            matched=any(n in line for n in needles)
            if len(line)<=limit-total:
                if matched:
                    total+=len(line)
                    lines.append(line.rstrip(b"\r\n").decode("utf-8","replace"))
                continue
            # An oversized match stops the original grep. Scan the rest without retaining it.
            while not matched and line and not line.endswith(b"\n"):
                tail=line[-overlap:] if overlap else b""
                part=f.readline(65536)
                if not part: break
                line=tail+part
                matched=any(n in line for n in needles)
            if matched: break
    out({"lines":lines})
out({"error":"unknown op"})
`;

export class SshFileAccess implements PluginFileAccess {
  private cachedHome?: Promise<{ home: string; realHome: string }>;

  constructor(private readonly runner: RemoteCommandRunner, private readonly host: HostRecord) {}

  home(): Promise<{ home: string; realHome: string }> {
    this.cachedHome ??= this.call(["home"]).then((value) => {
      const home = text(value.home), realHome = text(value.realHome);
      if (!posix.isAbsolute(home) || !posix.isAbsolute(realHome)) throw new Error("读不到主机的主目录");
      return { home, realHome };
    });
    this.cachedHome.catch(() => { this.cachedHome = undefined; });
    return this.cachedHome;
  }

  async realpath(path: string): Promise<string | undefined> {
    const value = await this.call(["realpath", path]);
    return typeof value.path === "string" ? value.path : undefined;
  }

  async stat(path: string): Promise<PluginFileStat | undefined> {
    const value = await this.call(["stat", path]);
    return value.entry ? fileStat(value.entry) : undefined;
  }

  async list(directory: string, options: { recursive: boolean; sinceMtimeMs?: number; limit: number }): Promise<{ entries: PluginFileStat[]; truncated: boolean }> {
    const value = await this.call(["list", directory, options.recursive ? "1" : "0", options.sinceMtimeMs === undefined ? "" : String(options.sinceMtimeMs), String(options.limit)], 60_000);
    return { entries: (Array.isArray(value.entries) ? value.entries : []).map(fileStat), truncated: value.truncated === true };
  }

  async read(path: string, offset: number, maxBytes: number): Promise<PluginFileRead> {
    const value = await this.call(["read", path, String(offset), String(maxBytes)], 120_000);
    if (typeof value.error === "string") throw new Error("不是普通文件");
    return {
      bytes: Buffer.from(text(value.data), "base64"), size: number(value.size), mtimeMs: number(value.mtimeMs),
      ...(typeof value.inode === "number" ? { inode: value.inode } : {}),
    };
  }

  async grepLines(path: string, needles: readonly string[], maxBytes: number): Promise<string[]> {
    const value = await this.call(["grep", path, String(maxBytes), ...needles], 120_000);
    return Array.isArray(value.lines) ? value.lines.filter((line): line is string => typeof line === "string") : [];
  }

  private async call(args: string[], timeoutMs = 20_000): Promise<Record<string, unknown>> {
    const result = await this.runner.run(this.host, ["python3", "-c", PLUGIN_FILE_SCRIPT, ...args], { timeoutMs });
    let value: unknown;
    try { value = JSON.parse(result.stdout); } catch { throw new Error("主机返回的内容无法识别（需要 python3）"); }
    if (typeof value !== "object" || value === null) throw new Error("主机返回的内容无法识别");
    return value as Record<string, unknown>;
  }
}

function fileStat(value: unknown): PluginFileStat {
  const entry = (value ?? {}) as Record<string, unknown>;
  const kind = entry.kind === "file" || entry.kind === "dir" ? entry.kind : "other";
  return {
    path: text(entry.path), size: number(entry.size), mtimeMs: number(entry.mtimeMs),
    ...(typeof entry.inode === "number" && Number.isSafeInteger(entry.inode) ? { inode: entry.inode } : {}), kind,
  };
}

function text(value: unknown): string {
  if (typeof value !== "string") throw new Error("主机返回的内容无法识别");
  return value;
}

function number(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("主机返回的内容无法识别");
  return value;
}
