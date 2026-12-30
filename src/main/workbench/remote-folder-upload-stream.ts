import { constants, type Stats } from "node:fs";
import { lstat, open, opendir } from "node:fs/promises";
import { basename, join, posix } from "node:path";
import { pipeline } from "node:stream/promises";
import type { HostRecord } from "../../shared/contracts";
import type { RemoteProcessSpawner } from "../providers/ccmux/ssh-runner";

export const REMOTE_FILE_TRANSFER_LIMIT_BYTES = 4 * 1024 * 1024 * 1024;
export const REMOTE_FOLDER_ENTRY_LIMIT = 100_000;
const MAX_DEPTH = 64;
const INSPECTION_LIMIT = 10_000;

export type UploadProgress = (sent: number, total: number, processed: number, entries: number) => void;

export interface LocalTreeEntry {
  localPath: string;
  relativePath: string;
  kind: "file" | "directory";
  size: number;
  ino: number;
  dev: number;
  mtimeMs: number;
}

export interface FolderStats {
  sizeBytes: number;
  entryCount: number;
  fileCount: number;
  sampleEntries: string[];
  skippedCount: number;
}

export interface FolderPlan {
  entries: LocalTreeEntry[];
  stats: FolderStats;
  truncated: boolean;
  streamable: boolean;
}

/** Keep one depth-first manifest for stats, the stream, and hosts without Python. */
export async function scanUploadFolder(
  root: string,
  mode: "inspect" | "attachment" | "workbench",
  signal?: AbortSignal,
): Promise<FolderPlan> {
  const stats: FolderStats = { sizeBytes: 0, entryCount: 0, fileCount: 0, sampleEntries: [], skippedCount: 0 };
  const entries: LocalTreeEntry[] = [];
  let truncated = false;
  let streamable = true;
  let visited = 0;
  signal?.throwIfAborted();
  if (!(await lstat(root.replace(/\/+$/u, ""))).isDirectory()) throw new Error("Invalid upload folder");
  const visit = async (directory: string, relative: string, depth: number): Promise<void> => {
    signal?.throwIfAborted();
    for await (const item of await opendir(directory)) {
      signal?.throwIfAborted();
      if (mode === "inspect" && (++visited > INSPECTION_LIMIT || depth > MAX_DEPTH)) {
        truncated = true;
        return;
      }
      const { name } = item;
      if (mode !== "workbench" && (name === ".DS_Store" || name.startsWith("._") || name.toLowerCase() === "thumbs.db"
        || name === ".git" || name === "node_modules")) {
        stats.skippedCount++;
        continue;
      }
      const localPath = join(directory, name);
      const relativePath = posix.join(relative, name);
      const info = await lstat(localPath);
      if ((!info.isFile() && !info.isDirectory()) || /[\0\r\n]/u.test(name)) {
        if (mode === "workbench") {
          if (info.isSymbolicLink()) throw new Error(`Folder contains a symbolic link: ${relativePath}`);
          throw new Error(`Folder contains an unsupported entry: ${relativePath}`);
        }
        stats.skippedCount++;
        continue;
      }
      if (++stats.entryCount > REMOTE_FOLDER_ENTRY_LIMIT) throw new Error(`Folder exceeds the ${REMOTE_FOLDER_ENTRY_LIMIT} entry transfer limit`);
      if (depth > MAX_DEPTH) {
        if (mode === "attachment") throw new Error(`文件夹层级超过 ${MAX_DEPTH} 层`);
        streamable = false;
      }
      const kind = info.isDirectory() ? "directory" : "file";
      const size = kind === "file" ? info.size : 0;
      if (mode !== "inspect" && size > REMOTE_FILE_TRANSFER_LIMIT_BYTES) throw new Error("File exceeds the 4 GB transfer limit");
      stats.sizeBytes += size;
      if (!Number.isSafeInteger(stats.sizeBytes)) throw new Error("Folder transfer size is too large");
      if (stats.sampleEntries.length < 16) stats.sampleEntries.push(relativePath);
      if (mode !== "inspect") {
        entries.push({ localPath, relativePath, kind, size, ino: info.ino, dev: info.dev, mtimeMs: info.mtimeMs });
      }
      if (kind === "directory") await visit(localPath, relativePath, depth + 1);
      else stats.fileCount++;
      if (truncated) return;
    }
  };
  await visit(root, "", 1);
  signal?.throwIfAborted();
  return { stats, entries, truncated, streamable };
}

// No archive extraction and no shell expansion of names. Open each component relative to an
// already-open directory, never following links, and create each entry exactly once.
const RECEIVE = String.raw`
import base64, os, sys
if (sys.version_info < (3, 7) or not hasattr(os, "O_NOFOLLOW") or not hasattr(os, "O_DIRECTORY")
        or os.open not in os.supports_dir_fd or os.mkdir not in os.supports_dir_fd):
    print("UNSUPPORTED")
    sys.exit(0)
def require(ok):
    if not ok:
        raise ValueError("invalid folder frame")
flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY
path = os.fsencode(sys.argv[1])
require(path.startswith(b"/") and path != b"/")
root = os.open(b"/", flags)
for component in path.split(b"/")[1:]:
    require(component not in (b"", b".", b".."))
    parent = root
    root = os.open(component, flags, dir_fd=parent)
    os.close(parent)
stack = [root]
count = 0
src = sys.stdin.buffer
print("READY", flush=True)
while True:
    line = src.readline(4097)
    require(len(line) <= 4096 and line.endswith(b"\n"))
    if line == b"DONE\n":
        require(len(stack) == 1 and not src.read(1))
        os.close(root)
        print("OK", flush=True)
        break
    if line == b"UP\n":
        require(len(stack) > 1)
        os.close(stack.pop())
        continue
    count += 1
    require(count <= ${REMOTE_FOLDER_ENTRY_LIMIT} and len(stack) <= ${MAX_DEPTH})
    parts = line[:-1].split(b" ")
    require((parts[0] == b"DIR" and len(parts) == 2) or (parts[0] == b"FILE" and len(parts) == 3))
    name = base64.b64decode(parts[1], validate=True)
    require(name not in (b"", b".", b"..") and not any(c in name for c in b"/\x00\n\r"))
    if parts[0] == b"DIR":
        os.mkdir(name, 0o700, dir_fd=stack[-1])
        stack.append(os.open(name, flags, dir_fd=stack[-1]))
    else:
        require(parts[2].isdigit() and len(parts[2]) <= 10)
        remaining = int(parts[2])
        require(remaining <= ${REMOTE_FILE_TRANSFER_LIMIT_BYTES})
        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=stack[-1])
        with os.fdopen(fd, "wb") as out:
            while remaining:
                chunk = src.read(min(remaining, 128 * 1024))
                require(chunk)
                out.write(chunk)
                remaining -= len(chunk)
`;

const START = String.raw`
if ! command -v python3 >/dev/null 2>&1; then printf 'UNSUPPORTED\n'; exit 0; fi
exec python3 -I -S -c "$1" "$2"
`;

function checkEntryInfo(entry: LocalTreeEntry, current: Stats): void {
  if (current.ino !== entry.ino || current.dev !== entry.dev ||
      (entry.kind === "directory" ? !current.isDirectory() : !current.isFile() || current.size !== entry.size || current.mtimeMs !== entry.mtimeMs)) {
    throw new Error(`Local entry changed while it was being uploaded: ${entry.relativePath}`);
  }
}

export async function checkUploadEntry(entry: LocalTreeEntry): Promise<void> {
  checkEntryInfo(entry, await lstat(entry.localPath));
}

async function* frames(plan: FolderPlan, refresh: () => void, signal?: AbortSignal, progress?: UploadProgress) {
  const { entries, stats } = plan;
  let sent = 0;
  let processed = 0;
  let depth = 1;
  const report = () => progress?.(sent, stats.sizeBytes, processed, entries.length);
  report();
  const bufferSize = 128 * 1024;
  for (const entry of entries) {
    signal?.throwIfAborted();
    refresh();
    const next = entry.relativePath.split("/").length;
    while (depth > next) {
      yield "UP\n";
      depth--;
    }
    const encoded = Buffer.from(basename(entry.localPath)).toString("base64");
    if (entry.kind === "directory") {
      await checkUploadEntry(entry);
      yield `DIR ${encoded}\n`;
      depth++;
    } else {
      const file = await open(entry.localPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        checkEntryInfo(entry, await file.stat());
        yield `FILE ${encoded} ${entry.size}\n`;
        for (let remaining = entry.size; remaining > 0;) {
          signal?.throwIfAborted();
          const { bytesRead, buffer } = await file.read(Buffer.allocUnsafe(Math.min(bufferSize, remaining)));
          if (!bytesRead) throw new Error("Local file was truncated");
          yield buffer.subarray(0, bytesRead);
          refresh();
          remaining -= bytesRead;
          sent += bytesRead;
          report();
        }
        checkEntryInfo(entry, await file.stat());
      } finally {
        await file.close();
      }
    }
    processed++;
    report();
  }
  signal?.throwIfAborted();
  while (depth-- > 1) yield "UP\n";
  yield "DONE\n";
}

/** Only an explicit clean UNSUPPORTED before READY can fall back to another writer. */
export async function streamFolderUpload(
  spawn: RemoteProcessSpawner["spawnStream"], host: HostRecord, target: string, plan: FolderPlan,
  signal?: AbortSignal, progress?: UploadProgress,
): Promise<boolean> {
  signal?.throwIfAborted();
  const child = await spawn(host, ["sh", "-c", START, "moshi-hub-upload-stream", RECEIVE, target], { signal });
  const exited = new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  });
  child.stderr.resume();
  child.stdin.on("error", () => undefined);
  const kill = () => { if (child.exitCode === null) child.kill("SIGKILL"); };
  const idle = setTimeout(kill, 60_000);
  signal?.addEventListener("abort", kill, { once: true });
  let reply = "";
  let started = false;
  try {
    signal?.throwIfAborted();
    for await (const chunk of child.stdout) {
      signal?.throwIfAborted();
      reply += chunk.toString("latin1");
      if (reply.length > 16) throw new Error("Invalid remote upload response");
      if (!started && reply.includes("\n")) {
        if (reply === "UNSUPPORTED\n") child.stdin.end();
        else if (reply === "READY\n") {
          started = true;
          await pipeline(frames(plan, () => idle.refresh(), signal, progress), child.stdin, { signal });
        } else throw new Error("Invalid remote upload handshake");
      }
    }
    const code = await exited;
    signal?.throwIfAborted();
    if (code === 0 && reply === "UNSUPPORTED\n") return false;
    if (code !== 0 || reply !== "READY\nOK\n") throw new Error("远端文件夹上传中断或校验失败");
    return true;
  } finally {
    clearTimeout(idle);
    signal?.removeEventListener("abort", kill);
    child.stdin.destroy();
    kill();
    await exited;
  }
}
