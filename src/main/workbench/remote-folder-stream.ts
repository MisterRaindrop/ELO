import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import type { HostRecord } from "../../shared/contracts";
import type { RemoteProcessSpawner } from "../providers/ccmux/ssh-runner";

// A depth-first manifest interleaved with exact-length file payloads. The
// receiver never interprets an archive path, mode, symlink or shell fragment.
const STREAM_FOLDER = String.raw`
if ! command -v python3 >/dev/null 2>&1; then printf 'UNSUPPORTED\n'; exit 0; fi
exec python3 -I -S - "$1" <<'PY'
import base64, os, stat, sys
if (sys.version_info < (3, 7) or os.scandir not in os.supports_fd
        or not hasattr(os, "O_NOFOLLOW") or not hasattr(os, "O_DIRECTORY")):
    print("UNSUPPORTED")
    sys.exit(0)
out = sys.stdout.buffer
def check(expected, current):
    if (not os.path.samestat(expected, current) or expected.st_mode != current.st_mode
            or expected.st_size != current.st_size or expected.st_mtime_ns != current.st_mtime_ns):
        raise OSError("entry changed")
def send(directory):
    original = os.fstat(directory)
    with os.scandir(directory) as items:
        for entry in items:
            info = entry.stat(follow_symlinks=False)
            kind = ("file" if stat.S_ISREG(info.st_mode) else "directory" if stat.S_ISDIR(info.st_mode)
                    else "link" if stat.S_ISLNK(info.st_mode) else "other")
            size = info.st_size if kind == "file" else 0
            name = base64.b64encode(os.fsencode(entry.name)).decode("ascii")
            out.write(("ENTRY\t%s\t%s\t%d\n" % (name, kind, size)).encode("ascii"))
            if kind not in ("file", "directory"):
                sys.exit(1)
            flags = os.O_RDONLY | os.O_NOFOLLOW | (os.O_DIRECTORY if kind == "directory" else os.O_NONBLOCK)
            fd = os.open(entry.name, flags, dir_fd=directory)
            try:
                check(info, os.fstat(fd))
                if kind == "directory":
                    send(fd)
                    out.write(b"UP\n")
                else:
                    remaining = size
                    while remaining:
                        chunk = os.read(fd, min(remaining, 128 * 1024))
                        if not chunk:
                            raise OSError("truncated file")
                        out.write(chunk)
                        remaining -= len(chunk)
                    check(info, os.fstat(fd))
            finally:
                os.close(fd)
    check(original, os.fstat(directory))
root = os.open(sys.argv[1], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
try:
    send(root)
    out.write(b"DONE\n")
finally:
    os.close(root)
PY
`;

type FileEntry = { name: string; kind: "file" | "directory"; size: number };

/** Returns false only on a clean capability miss, before any local write. */
export async function streamFolder(
  spawn: RemoteProcessSpawner["spawnStream"],
  host: HostRecord,
  source: string,
  target: string,
  accept: (line: string, depth: number, count: number) => FileEntry,
  signal?: AbortSignal,
): Promise<boolean> {
  const child = await spawn(host, ["sh", "-c", STREAM_FOLDER, "moshi-hub-download-stream", source], { signal });
  const exited = new Promise<number | null>(resolve => {
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  });
  child.stderr.resume();
  child.stdin.on("error", () => undefined);
  child.stdin.end();
  const kill = () => { if (child.exitCode === null) child.kill("SIGKILL"); };
  const idle = setTimeout(kill, 60_000);
  signal?.addEventListener("abort", kill, { once: true });
  const reader = child.stdout[Symbol.asyncIterator]();
  let pending: Buffer = Buffer.alloc(0);
  async function refill(): Promise<void> {
    if (pending.length) return;
    const next = await reader.next();
    if (next.done) throw new Error("Remote folder changed or the transfer was interrupted");
    idle.refresh();
    pending = next.value;
  }
  async function header(): Promise<string> {
    let line = "";
    while (true) {
      await refill();
      const end = pending.indexOf(10);
      const length = end < 0 ? pending.length : end;
      if (line.length + length > 4096) throw new Error("Remote folder header is too large");
      line += pending.toString("latin1", 0, length);
      pending = pending.subarray(length + 1);
      if (end >= 0) return line;
    }
  }
  const stack = [{ path: target, count: 0 }];
  try {
    signal?.throwIfAborted();
    while (true) {
      const line = await header();
      const current = stack[stack.length - 1];
      if (line === "DONE" || line === "UNSUPPORTED") {
        const unsupported = line === "UNSUPPORTED";
        if (stack.length !== 1 || (unsupported && current.count > 0) || pending.length ||
            !(await reader.next()).done || await exited !== 0) throw new Error("Invalid remote folder transfer");
        signal?.throwIfAborted();
        return !unsupported;
      }
      if (line === "UP") {
        if (stack.length === 1) throw new Error("Invalid remote folder parent");
        stack.pop();
        continue;
      }
      const entry = accept(line, stack.length, ++current.count);
      const path = join(current.path, entry.name);
      if (entry.kind === "directory") {
        await mkdir(path, { mode: 0o700 });
        stack.push({ path, count: 0 });
        continue;
      }
      const file = await open(path, "wx", 0o600);
      try {
        for (let remaining = entry.size; remaining > 0;) {
          await refill();
          const data = pending.subarray(0, remaining);
          await file.writeFile(data);
          pending = pending.subarray(data.length);
          remaining -= data.length;
        }
      } finally {
        await file.close();
      }
    }
  } finally {
    clearTimeout(idle);
    signal?.removeEventListener("abort", kill);
    child.stdout.destroy();
    kill();
    await exited;
  }
}
