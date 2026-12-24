import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdtemp, open, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative } from "node:path";
import { promisify } from "node:util";
import type { HostRecord } from "../../shared/contracts";
import { coreHostId } from "../../shared/execution-contracts";
import { MOSHI_HOME_RELATIVE } from "../../shared/moshi-paths";
import { isLocalHost } from "../../shared/session-keeper";
import { currentLocalUser } from "../local-user";
import type { RemoteCommandRunner } from "../remote";

export const MOBILE_FILE_WRITE_BYTES = 512 * 1024;
const IMAGE_BYTES = 10 * 1024 * 1024;
const RAW_THUMB_BYTES = 96 * 1024;
const CACHE_ENTRIES = 128;
const extensions = new Set([".png", ".jpg", ".jpeg", ".webp", ".heic", ".heif", ".gif"]);
const rawMimeTypes: Record<string, string> = { jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };
const openFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const sips = promisify(execFile);

interface Thumbnail {
  mimeType: string;
  width: number;
  height: number;
  data: string;
  sha256: string;
}

export class MobileFileConflictError extends Error {
  readonly code = "file_conflict";
  constructor() { super("文件已被外部修改，请重新加载后再保存"); }
}

// Input is sent over stdin and paths as argv words. Neither becomes Python code.
const remoteFileScript = String.raw`
import base64, hashlib, json, os, stat, sys, tempfile

action, requested, argument = sys.argv[1:]
path = os.path.expanduser(requested)
read_flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK

def version(info):
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns) if info else None

def entry(path):
    try:
        return os.lstat(path)
    except FileNotFoundError:
        return None

def regular(fd):
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode):
        raise ValueError("Expected a regular file")
    return info

def write():
    target = os.path.realpath(path)
    before = entry(target)
    if argument and (before is None or not stat.S_ISREG(before.st_mode)):
        return {"code": "file_conflict"}
    if before is None and os.path.lexists(path):
        raise ValueError("File symlink has no target")
    if before is not None:
        with os.fdopen(os.open(target, read_flags), "rb") as file:
            if version(regular(file.fileno())) != version(before):
                return {"code": "file_conflict"}
            digest = hashlib.sha256()
            for chunk in iter(lambda: file.read(65536), b""):
                digest.update(chunk)
            if argument and digest.hexdigest() != argument:
                return {"code": "file_conflict"}
    content = base64.b64decode(sys.stdin.buffer.read(), validate=True)
    fd, temporary = tempfile.mkstemp(prefix=".moshi-edit-", dir=os.path.dirname(target))
    try:
        with os.fdopen(fd, "wb") as output:
            output.write(content)
            output.flush()
            if before is not None:
                os.fchmod(output.fileno(), stat.S_IMODE(before.st_mode))
            os.fsync(output.fileno())
        if os.path.realpath(path) != target or version(entry(target)) != version(before):
            return {"code": "file_conflict"}
        os.replace(temporary, target)
        return {}
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)

def open_canonical(path):
    # Walk from / with directory descriptors so replacing a parent with a
    # symlink cannot redirect the open outside the checked path.
    parent = os.open("/", os.O_RDONLY | os.O_DIRECTORY)
    names = path[1:].split("/")
    try:
        for name in names[:-1]:
            child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
            os.close(parent)
            parent = child
        return os.open(names[-1], read_flags, dir_fd=parent)
    finally:
        os.close(parent)

def image():
    target = os.path.realpath(path)
    roots = [os.path.realpath(os.path.expanduser(root)) for root in json.load(sys.stdin)]
    if not any(root != "/" and target.startswith(root + "/") and os.path.isdir(root) for root in roots):
        raise ValueError("Image is outside the allowed session directories")
    with os.fdopen(open_canonical(target), "rb") as file:
        info = regular(file.fileno())
        limit = int(argument)
        if info.st_size > limit:
            raise ValueError("Image exceeds 10 MiB")
        result = {"path": target, "version": ":".join(map(str, version(info)))}
        if action == "image-read":
            data = file.read(limit + 1)
            if len(data) > limit:
                raise ValueError("Image exceeds 10 MiB")
            if version(regular(file.fileno())) != version(info):
                raise ValueError("Image changed while being read")
            result["data"] = base64.b64encode(data).decode("ascii")
        return result

try:
    print(json.dumps(write() if action == "write" else image()))
except (OSError, ValueError) as error:
    print(json.dumps({"error": str(error)}))
`;

function expandHome(path: string): string {
  return path.startsWith("~/") ? homedir() + path.slice(1) : path;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function entry(path: string): Promise<Stats | undefined> {
  try { return await lstat(path); }
  catch (error) { if (!isMissing(error)) throw error; }
}

function sameVersion(left: Stats | undefined, right: Stats | undefined): boolean {
  if (!left || !right) return left === right;
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size
    && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

function allowedPath(path: string, root: string): boolean {
  const child = relative(root, path);
  return root !== "/" && !!child && child !== ".." && !child.startsWith("../") && !isAbsolute(child);
}

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

async function imageProperties(path: string): Promise<{ width: number; height: number; format: string }> {
  const { stdout } = await sips("/usr/bin/sips", ["-g", "pixelWidth", "-g", "pixelHeight", "-g", "format", path], { timeout: 15_000 });
  const width = Number(/^\s*pixelWidth: (\d+)$/mu.exec(stdout)?.[1]);
  const height = Number(/^\s*pixelHeight: (\d+)$/mu.exec(stdout)?.[1]);
  const format = /^\s*format: (\w+)$/mu.exec(stdout)?.[1];
  if (!width || !height || !format) throw new Error("Unable to read image dimensions");
  return { width, height, format };
}

export class MobileFileEditor {
  private readonly thumbnails = new Map<string, Thumbnail>();
  private readonly pendingWrites = new Map<string, Promise<unknown>>();

  constructor(private readonly runner: RemoteCommandRunner,
    private readonly findHost: (id: string) => HostRecord | undefined,
    private readonly allowedRootsProvider: (hostId: string) => readonly string[]) {}

  async write(value: unknown): Promise<{ ok: true; path: string; sha256: string; bytes: number }> {
    const { input, host, path } = this.request(value);
    const { content, expectedSha256 } = input;
    if (typeof content !== "string" || content.includes("\0") || Buffer.byteLength(content) > MOBILE_FILE_WRITE_BYTES) {
      throw new Error("File content must be UTF-8 text of at most 512 KiB without NUL bytes");
    }
    if (expectedSha256 !== undefined && (typeof expectedSha256 !== "string" || !/^[0-9a-f]{64}$/iu.test(expectedSha256))) {
      throw new Error("Invalid expected SHA-256");
    }
    const data = Buffer.from(content), expected = expectedSha256?.toLowerCase();
    const local = this.isLocal(host);
    // Serialize the compare and replace steps, including different spellings
    // of the same file on a host.
    const key = local ? coreHostId : host.id;
    const task = (this.pendingWrites.get(key) ?? Promise.resolve()).then(async () => {
      if (local) await this.writeLocal(expandHome(path), data, expected);
      else await this.remote(host, ["write", path, expected ?? ""], data.toString("base64"));
    });
    const settled = task.catch(() => undefined);
    this.pendingWrites.set(key, settled);
    try { await task; }
    finally { if (this.pendingWrites.get(key) === settled) this.pendingWrites.delete(key); }
    return { ok: true, path, sha256: sha256(data), bytes: data.length };
  }

  async imageThumb(value: unknown): Promise<Thumbnail> {
    const { input, host, path } = this.request(value);
    const extension = extname(path).toLowerCase();
    if (!extensions.has(extension)) throw new Error("Unsupported image extension");
    const size = input.maxSize === undefined ? 640 : input.maxSize;
    if (typeof size !== "number" || !Number.isFinite(size)) throw new Error("Invalid thumbnail size");
    const maxSize = Math.max(128, Math.min(1024, Math.trunc(size)));
    const roots = [...new Set([`~/${MOSHI_HOME_RELATIVE.uploads}`, ...this.allowedRootsProvider(host.id)])]
      .filter((root) => (root.startsWith("/") || root.startsWith("~/")) && !root.includes("\0"));
    const local = this.isLocal(host);
    const info = local ? await this.localImage(expandHome(path), roots)
      : this.imageInfo(await this.remote(host, ["image-stat", path, String(IMAGE_BYTES)], JSON.stringify(roots)));
    const key = JSON.stringify([host.id, info.path, info.version, maxSize]);
    const cached = this.thumbnails.get(key);
    if (cached) {
      this.thumbnails.delete(key);
      this.thumbnails.set(key, cached);
      return cached;
    }

    const directory = await mkdtemp(join(tmpdir(), "moshi-thumbnail-"));
    const source = join(directory, "source" + extension);
    try {
      if (local) {
        const file = await open(info.path, openFlags);
        try {
          const before = await file.stat();
          if (!before.isFile() || !sameVersion(before, info.stat)) {
            throw new Error("Image changed while being read");
          }
          // Recheck the name and the opened inode before copying the bytes.
          // O_NOFOLLOW covers the last component; realpath checks its parents.
          const current = await this.localImage(expandHome(path), roots);
          if (current.path !== info.path || !sameVersion(before, current.stat)) throw new Error("Image changed while being read");
          const bytes = Buffer.alloc(before.size + 1);
          let length = 0;
          while (length < bytes.length) {
            const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
            if (!bytesRead) break;
            length += bytesRead;
          }
          if (length !== before.size || !sameVersion(before, await file.stat())) throw new Error("Image changed while being read");
          await writeFile(source, bytes.subarray(0, length), { flag: "wx", mode: 0o600 });
        } finally { await file.close(); }
      } else {
        const response = await this.remote(host, ["image-read", path, String(IMAGE_BYTES)], JSON.stringify(roots));
        const image = this.imageInfo(response);
        if (image.path !== info.path || image.version !== info.version || typeof response.data !== "string") {
          throw new Error("Image changed while being read");
        }
        const bytes = Buffer.from(response.data, "base64");
        if (bytes.length > IMAGE_BYTES) throw new Error("Image exceeds 10 MiB");
        await writeFile(source, bytes, { mode: 0o600 });
      }
      const result = await this.thumbnail(source, directory, maxSize);
      this.thumbnails.delete(key);
      this.thumbnails.set(key, result);
      if (this.thumbnails.size > CACHE_ENTRIES) this.thumbnails.delete(this.thumbnails.keys().next().value!);
      return result;
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  private request(value: unknown): { input: Record<string, unknown>; host: HostRecord; path: string } {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid file request");
    const input = value as Record<string, unknown>;
    const { hostId, path } = input;
    if (typeof hostId !== "string" || !hostId.trim() || hostId.includes("\0") || Buffer.byteLength(hostId) > 256) {
      throw new Error("Invalid host ID");
    }
    const host = this.findHost(hostId);
    if (!host) throw new Error("File host not found. Refresh the host list.");
    if (typeof path !== "string" || !(path.startsWith("/") || path.startsWith("~/")) || path.endsWith("/")
      || path.includes("\0") || Buffer.byteLength(path) > 4096) {
      throw new Error("Use a valid absolute file path or a path starting with ~/");
    }
    return { input, host, path };
  }

  private isLocal(host: HostRecord): boolean {
    return host.id === coreHostId || isLocalHost(host, currentLocalUser());
  }

  private async writeLocal(path: string, content: Buffer, expected?: string): Promise<void> {
    const resolveTarget = async () => {
      try { return await realpath(path); }
      catch (error) {
        if (!isMissing(error)) throw error;
        if (expected !== undefined) throw new MobileFileConflictError();
        if (await entry(path)) throw error;
        return join(await realpath(dirname(path)), basename(path));
      }
    };
    const target = await resolveTarget();
    const before = await entry(target);
    if (expected !== undefined && !before?.isFile()) throw new MobileFileConflictError();
    if (before) {
      const file = await open(target, openFlags);
      try {
        const info = await file.stat();
        if (!info.isFile()) throw new Error("Expected a regular file");
        if (!sameVersion(before, info)) throw new MobileFileConflictError();
        const digest = createHash("sha256");
        for await (const chunk of file.createReadStream({ autoClose: false })) digest.update(chunk);
        if (expected && digest.digest("hex") !== expected) throw new MobileFileConflictError();
      } finally { await file.close(); }
    }

    const temporary = join(dirname(target), `.moshi-edit-${randomUUID()}`);
    const file = await open(temporary, "wx", 0o600);
    try {
      try {
        await file.writeFile(content);
        if (before) await file.chmod(before.mode & 0o7777);
        await file.sync();
      } finally { await file.close(); }
      if (await resolveTarget() !== target || !sameVersion(before, await entry(target))) throw new MobileFileConflictError();
      await rename(temporary, target);
    } finally { await rm(temporary, { force: true }); }
  }

  private async remote(host: HostRecord, args: string[], stdin: string): Promise<Record<string, unknown>> {
    const { stdout, exitCode } = await this.runner.run(host, ["python3", "-I", "-B", "-c", remoteFileScript, ...args], { stdin, timeoutMs: 30_000 });
    if (exitCode !== 0) throw new Error("Remote file operation failed");
    const result = JSON.parse(stdout) as Record<string, unknown>;
    if (result.code === "file_conflict") throw new MobileFileConflictError();
    if (typeof result.error === "string") throw new Error(result.error);
    return result;
  }

  private imageInfo(value: Record<string, unknown>) {
    if (typeof value.path !== "string" || !value.path.startsWith("/") || typeof value.version !== "string") {
      throw new Error("Host returned invalid image metadata");
    }
    return { path: value.path, version: value.version, stat: undefined };
  }

  private async localImage(requested: string, roots: string[]) {
    const path = await realpath(requested);
    const canonicalRoots = await Promise.all(roots.map((root) => realpath(expandHome(root)).catch(() => undefined)));
    if (!canonicalRoots.some((root) => root && allowedPath(path, root))) {
      throw new Error("Image is outside the allowed session directories");
    }
    const stat = await lstat(path);
    if (!stat.isFile()) throw new Error("Expected a regular image file");
    if (stat.size > IMAGE_BYTES) throw new Error("Image exceeds 10 MiB");
    return { path, version: [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":"), stat };
  }

  private async thumbnail(source: string, directory: string, maxSize: number): Promise<Thumbnail> {
    const encode = (mimeType: string, width: number, height: number, bytes: Buffer): Thumbnail =>
      ({ mimeType, width, height, data: bytes.toString("base64"), sha256: sha256(bytes) });
    if ((await lstat(source)).size <= RAW_THUMB_BYTES) {
      const { width, height, format } = await imageProperties(source);
      const mimeType = rawMimeTypes[format];
      if (mimeType && Math.max(width, height) <= maxSize) return encode(mimeType, width, height, await readFile(source));
    }
    const jpeg = join(directory, "thumbnail.jpg");
    await sips("/usr/bin/sips", ["-Z", String(maxSize), "-s", "format", "jpeg", "-s", "formatOptions", "72", source, "--out", jpeg],
      { timeout: 30_000 });
    const { width, height, format } = await imageProperties(jpeg);
    if (format !== "jpeg" || Math.max(width, height) > maxSize) throw new Error("Unable to resize image");
    return encode("image/jpeg", width, height, await readFile(jpeg));
  }
}
