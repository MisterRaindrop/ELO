import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open, opendir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { hostConnectionKey, isLocalHost } from "../../shared/session-keeper";
import { currentLocalUser } from "../local-user";
import { REMOTE_PREVIEW_READ } from "../surface-workbench/preview-asset";

import type {
  HostRecord,
  RemoteDirectoryEntry,
  RemoteDirectoryListing,
  RemoteEntryDeleteResult,
  RemoteFileContent,
} from "../../shared/contracts";
import type { RemoteCommandRunner } from "../remote";

export const REMOTE_TEXT_FILE_LIMIT_BYTES = 2 * 1024 * 1024;
export const REMOTE_DIRECTORY_ENTRY_LIMIT = 5_000;
const directoryOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const cursorPattern = /^(?:[1-9]\d{0,3}:[a-f0-9]{64}|[01]:[a-f0-9-]{1,100}:[a-zA-Z0-9+/]{1,1024}={0,2})$/u;
interface DirectoryOptions { pageSize?: number; cursor?: string; signal?: AbortSignal }

const LIST_DIRECTORY_SCRIPT = String.raw`
root=$1
if [ -z "$root" ]; then root=$HOME; fi
if ! CDPATH= cd -- "$root" 2>/dev/null; then
  printf 'ERROR\tNOT_DIRECTORY\n'
  exit 0
fi
if command -v python3 >/dev/null 2>&1; then
  python3 -I -S - "${"${2:-0}"}" "${"${3:-}"}" <<'PY'
import base64, hashlib, heapq, itertools, os, re, stat, sys
if not hasattr(os, "scandir") or sys.version_info < (3, 6):
    sys.exit(125)
def encoded(value):
    return base64.b64encode(os.fsencode(value)).decode("ascii")
def version():
    s = os.stat(".")
    return "%x-%x-%x" % (s.st_dev, s.st_ino, s.st_mtime_ns)
page = int(sys.argv[1])
limit = page or ${REMOTE_DIRECTORY_ENTRY_LIMIT}
cursor = sys.argv[2].split(":") if sys.argv[2] else None
def sort_key(not_dir, name):
    natural = [int(p) if i % 2 else p for i, p in enumerate(re.split("([0-9]+)", name.casefold()))]
    return (not_dir, natural, name)
linked_dirs = 0
def candidates(entries, after):
    global linked_dirs
    for item in entries:
        try:
            directory = item.is_dir()
        except OSError:
            directory = False
        # Targets outside this directory can change the sort order without
        # touching its mtime. Include the set before applying the keyset filter,
        # in constant space and independently of scandir order.
        if page and directory and item.is_symlink():
            linked_dirs ^= int.from_bytes(hashlib.blake2b(os.fsencode(item.name), digest_size=16).digest(), "big")
        key = sort_key(not directory, item.name) if page else (not directory,)
        if not after or key > after:
            yield key, item
try:
    initial = version()
    if cursor and len(cursor) != 3:
        print("ERROR\tCHANGED")
        sys.exit(0)
    after = sort_key(int(cursor[0]), os.fsdecode(base64.b64decode(cursor[2]))) if cursor else None
    with os.scandir(".") as entries:
        stream = candidates(entries, after)
        # Keyset paging bounds memory even beyond the legacy 5,000-entry cap.
        items = heapq.nsmallest(limit + 1, stream) if page else list(itertools.islice(stream, limit + 1))
    revision = "%s-%x" % (initial, linked_dirs)
    if cursor and cursor[1] != revision:
        print("ERROR\tCHANGED")
        sys.exit(0)
    truncated = len(items) > limit
    if truncated:
        items.pop()
    rows = ["OK\t" + encoded(os.getcwd()) + ("\tPAGED" if page else "")]
    for key, item in items:
        not_dir = key[0]
        info = item.stat(follow_symlinks=False)
        link = stat.S_ISLNK(info.st_mode)
        kind = "directory" if not not_dir else "other"
        if not_dir:
            try:
                if item.is_file():
                    kind = "file"
            except OSError:
                pass
        rows.append("ENTRY\t%s\t%s\t%d\t%d\t%d" % (encoded(item.name), kind, info.st_size, info.st_mtime, link))
    if page and truncated:
        rows.append("NEXT\t%d:%s:%s" % (not_dir, revision, encoded(item.name)))
    elif truncated:
        rows.append("LIMIT")
    print("\n".join(rows) if not page or initial == version() else "ERROR\tCHANGED")
except FileNotFoundError:
    print("ERROR\tCHANGED")
except OSError:
    print("ERROR\tNOT_DIRECTORY")
PY
  case $? in 125|126|127) ;; *) exit $? ;; esac
fi
resolved=$(pwd -P)
printf 'OK\t'
printf '%s' "$resolved" | base64 | tr -d '\r\n'
printf '\n'
count=0
for entry in ./* ./.[!.]* ./..?*; do
  if [ ! -e "$entry" ] && [ ! -L "$entry" ]; then continue; fi
  count=$((count + 1))
  if [ "$count" -gt ${REMOTE_DIRECTORY_ENTRY_LIMIT} ]; then
    printf 'LIMIT\n'
    break
  fi
  name=${"${entry#./}"}
  if [ -d "$entry" ]; then kind=directory
  elif [ -f "$entry" ]; then kind=file
  else kind=other
  fi
  if [ -L "$entry" ]; then link=1; else link=0; fi
  size=$(stat -c '%s' -- "$entry" 2>/dev/null || stat -f '%z' "$entry" 2>/dev/null || printf '0')
  modified=$(stat -c '%Y' -- "$entry" 2>/dev/null || stat -f '%m' "$entry" 2>/dev/null || printf '0')
  printf 'ENTRY\t'
  printf '%s' "$name" | base64 | tr -d '\r\n'
  printf '\t%s\t%s\t%s\t%s\n' "$kind" "$size" "$modified" "$link"
done
`;

/**
 * $1 is the directory relative paths start from (the home directory when it is gone); the rest
 * are paths as a terminal shows them. Prints "as written<TAB>absolute path" for each regular file.
 */
const RESOLVE_FILES_SCRIPT = String.raw`
cd -- "$1" 2>/dev/null || cd || exit 0
shift
tab=$(printf '\t')
for written do
  case $written in
    "~/"*) path="$HOME/${"${written#??}"}" ;;
    *) path=$written ;;
  esac
  [ -f "$path" ] || continue
  dir=$(cd -- "$(dirname -- "$path")" 2>/dev/null && pwd -P) || continue
  [ "$dir" = / ] && dir=
  printf '%s%s%s/%s\n' "$written" "$tab" "$dir" "$(basename -- "$path")"
done
`;

const READ_FILE_SCRIPT = String.raw`
file=$1
limit=$2
if [ ! -f "$file" ] || [ ! -r "$file" ]; then
  printf 'ERROR\tNOT_READABLE\n'
  exit 0
fi
size=$(stat -c '%s' -- "$file" 2>/dev/null || stat -f '%z' "$file" 2>/dev/null || printf '0')
modified=$(stat -c '%Y' -- "$file" 2>/dev/null || stat -f '%m' "$file" 2>/dev/null || printf '0')
if [ "$size" -gt "$limit" ] 2>/dev/null; then
  printf 'TOO_LARGE\t%s\t%s\n' "$size" "$modified"
  exit 0
fi
printf 'OK\t%s\t%s\n' "$size" "$modified"
base64 < "$file" | tr -d '\r\n'
`;

const DELETE_ENTRY_SCRIPT = String.raw`
target=$1
if [ "$target" = "/" ]; then
  printf 'ERROR\tPROTECTED\n'
  exit 0
fi
if [ ! -e "$target" ] && [ ! -L "$target" ]; then
  printf 'ERROR\tNOT_FOUND\n'
  exit 0
fi
if [ -L "$target" ]; then
  kind=other
  rm -f -- "$target"
elif [ -d "$target" ]; then
  kind=directory
  rm -rf -- "$target"
elif [ -f "$target" ]; then
  kind=file
  rm -f -- "$target"
else
  kind=other
  rm -f -- "$target"
fi
if [ ! -e "$target" ] && [ ! -L "$target" ]; then
  printf 'OK\t%s\n' "$kind"
else
  printf 'ERROR\tPERMISSION\n'
fi
`;

export class RemoteFileService {
  private readonly pending = new Map<string, Promise<RemoteDirectoryListing>>();
  constructor(private readonly runner: RemoteCommandRunner, private readonly localUser = currentLocalUser()) {}

  async list(host: HostRecord, path?: string, options: DirectoryOptions = {}): Promise<RemoteDirectoryListing> {
    const optionalPath = optionalRemotePath(path);
    const requestedPath = optionalPath ?? "";
    const { signal, cursor } = options;
    signal?.throwIfAborted();
    const pageSize = options.pageSize ?? (cursor ? 200 : undefined);
    if (pageSize !== undefined && (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > REMOTE_DIRECTORY_ENTRY_LIMIT)) {
      throw new Error("Invalid directory page size");
    }
    if (cursor !== undefined && (typeof cursor !== "string" || !cursorPattern.test(cursor))) {
      throw new Error("Invalid directory cursor");
    }
    if (isLocalHost(host, this.localUser)) {
      const listing = await listLocalDirectory(localPath(optionalPath), signal);
      signal?.throwIfAborted();
      if (!pageSize) return listing;
      const version = createHash("sha256").update(JSON.stringify(listing.entries)).digest("hex");
      if (cursor && (cursor.split(":").length !== 2 || cursor.split(":")[1] !== version)) {
        throw new Error("Remote directory changed, refresh the listing");
      }
      const offset = cursor ? Number(cursor.split(":")[0]) : 0;
      const end = offset + pageSize;
      return {
        ...listing,
        entries: listing.entries.slice(offset, end),
        ...(end < listing.entries.length ? { nextCursor: `${end}:${version}`, truncated: true } : {}),
      };
    }
    // Cancellable reads own their process, so an abort never kills another window's read.
    const key = JSON.stringify([hostConnectionKey(host), host.updatedAt, requestedPath, pageSize, cursor]);
    if (!signal && this.pending.has(key)) return this.pending.get(key)!;
    const read = this.readDirectory(host, requestedPath, { pageSize, cursor, signal });
    if (signal) return read;
    this.pending.set(key, read);
    try { return await read; } finally { this.pending.delete(key); }
  }

  private async readDirectory(host: HostRecord, path: string, { pageSize, cursor, signal }: DirectoryOptions): Promise<RemoteDirectoryListing> {
    const result = await this.runner.run(
      host,
      ["sh", "-c", LIST_DIRECTORY_SCRIPT, "moshi-hub-list", path, ...(pageSize ? [String(pageSize), cursor ?? ""] : [])],
      { timeoutMs: 20_000, signal },
    );
    signal?.throwIfAborted();
    if (result.exitCode !== 0) throw new Error("Remote directory listing failed");
    const listing = parseDirectoryListing(result.stdout);
    // Older hosts emit no directory revision. Page the bounded legacy response
    // locally, checking its content before serving the next slice.
    if (!pageSize || result.stdout.split("\n", 1)[0].endsWith("\tPAGED")) return listing;
    const version = createHash("sha256").update(result.stdout).digest("hex");
    if (cursor && (cursor.split(":").length !== 2 || cursor.split(":")[1] !== version)) {
      throw new Error("Remote directory changed, refresh the listing");
    }
    const offset = cursor ? Number(cursor.split(":")[0]) : 0;
    const end = offset + pageSize;
    return {
      ...listing,
      entries: listing.entries.slice(offset, end),
      ...(end < listing.entries.length ? { nextCursor: `${end}:${version}`, truncated: true } : {}),
    };
  }

  async read(host: HostRecord, path: string): Promise<RemoteFileContent> {
    const safePath = requiredRemotePath(path, "file path");
    if (isLocalHost(host, this.localUser)) return readLocalFile(localPath(safePath));
    const result = await this.runner.run(
      host,
      [
        "sh",
        "-c",
        READ_FILE_SCRIPT,
        "moshi-hub-read",
        safePath,
        String(REMOTE_TEXT_FILE_LIMIT_BYTES),
      ],
      { timeoutMs: 20_000 },
    );
    return parseFileContent(safePath, result.stdout);
  }

  async resolvePreviewRoot(host: HostRecord, filePath: string): Promise<string> {
    const path = requiredRemoteAbsolutePath(filePath, "preview file");
    const result = await this.runner.run(host, ["sh", "-c", 'cd -P -- "$1" && pwd -P', "moshi-preview-root", posix.dirname(path)], { timeoutMs: 20_000 });
    if (result.exitCode !== 0) throw new Error("Preview directory not readable");
    return requiredRemoteAbsolutePath(result.stdout.replace(/\r?\n$/u, ""), "preview root");
  }

  /** Binary-safe preview reads; every descendant symlink is rejected before reading. */
  async readPreviewAsset(host: HostRecord, root: string, relativePath: string, limit: number): Promise<Buffer> {
    const safeRoot = requiredRemoteAbsolutePath(root, "preview root");
    if (!relativePath || relativePath.split("/").some((part) => !part || part === "." || part === "..") || /[\\\0\r\n]/u.test(relativePath)) {
      throw new Error("Invalid preview asset path");
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 8 * 1024 * 1024) throw new Error("Invalid preview limit");
    const result = await this.runner.run(host, ["python3", "-c", REMOTE_PREVIEW_READ, safeRoot, relativePath, String(limit)], { timeoutMs: 20_000 });
    if (result.exitCode !== 0) throw new Error("Preview asset not readable");
    const bytes = decodeBase64(result.stdout, "preview asset");
    if (bytes.length > limit) throw new Error("Preview asset too large");
    return bytes;
  }

  /** Which of `paths` are regular files on the host, resolved against `cwd` and `~`. */
  async resolveFiles(host: HostRecord, cwd: string | undefined, paths: readonly string[]): Promise<Record<string, string>> {
    const written = [...new Set(paths)].filter((path) =>
      typeof path === "string" && path.length > 0 && path.length <= 4_096 && !/[\0\r\n\t]/u.test(path)).slice(0, 64);
    if (written.length === 0) return {};
    const directory = typeof cwd === "string" && cwd.startsWith("/") && !/[\0\r\n]/u.test(cwd) ? cwd : "";
    if (isLocalHost(host, this.localUser)) {
      const base = directory && await stat(directory).then((info) => info.isDirectory(), () => false)
        ? directory : homedir();
      const found: [string, string][] = [];
      for (const path of written) {
        const absolute = localPath(path, base);
        if (await stat(absolute).then((info) => info.isFile(), () => false)) found.push([path, absolute]);
      }
      return Object.fromEntries(found);
    }
    const result = await this.runner.run(
      host,
      ["sh", "-c", RESOLVE_FILES_SCRIPT, "moshi-hub-resolve", directory, ...written],
      { timeoutMs: 10_000 },
    );
    const found: Record<string, string> = {};
    for (const line of result.stdout.split("\n")) {
      const tab = line.indexOf("\t");
      if (tab <= 0) continue;
      const path = line.slice(0, tab);
      const absolute = line.slice(tab + 1);
      if (written.includes(path) && absolute.startsWith("/")) found[path] = absolute;
    }
    return found;
  }

  async remove(host: HostRecord, path: string): Promise<RemoteEntryDeleteResult> {
    const safePath = requiredRemoteAbsolutePath(path, "entry path");
    if (safePath === "/") throw new Error("The remote root directory cannot be deleted");
    const result = await this.runner.run(
      host,
      ["sh", "-c", DELETE_ENTRY_SCRIPT, "moshi-hub-delete", safePath],
      { timeoutMs: 60_000 },
    );
    const [status, detail] = result.stdout.trimEnd().split("\t");
    if (status === "OK" && (detail === "directory" || detail === "file" || detail === "other")) {
      return { remotePath: safePath, kind: detail };
    }
    if (detail === "NOT_FOUND") throw new Error("Remote entry no longer exists");
    if (detail === "PROTECTED") throw new Error("The remote root directory cannot be deleted");
    if (detail === "PERMISSION") throw new Error("Remote entry could not be deleted; check its permissions");
    throw new Error("Remote entry could not be deleted");
  }
}

// Use the host user's home for empty/relative paths, never Electron's launch directory.
function localPath(path = "", base = homedir()): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return resolve(homedir(), `./${path.slice(2)}`);
  return resolve(base, path);
}

function localKind(info?: Stats): RemoteDirectoryEntry["kind"] {
  return info?.isDirectory() ? "directory" : info?.isFile() ? "file" : "other";
}

async function listLocalDirectory(path: string, signal?: AbortSignal): Promise<RemoteDirectoryListing> {
  const root = await realpath(path);
  signal?.throwIfAborted();
  const names: string[] = [];
  let truncated = false;
  for await (const entry of await opendir(root)) {
    signal?.throwIfAborted();
    if (names.length >= REMOTE_DIRECTORY_ENTRY_LIMIT) {
      truncated = true;
      break;
    }
    names.push(entry.name);
  }
  const entries: RemoteDirectoryEntry[] = [];
  // Bound concurrent metadata reads. A file can disappear while its directory is being listed.
  for (let i = 0; i < names.length; i += 32) {
    signal?.throwIfAborted();
    await Promise.all(names.slice(i, i + 32).map(async (name) => {
      signal?.throwIfAborted();
      const path = join(root, name);
      const info = await lstat(path).catch(() => undefined);
      signal?.throwIfAborted();
      if (!info) return;
      const symbolicLink = info.isSymbolicLink();
      const target = symbolicLink ? await stat(path).catch(() => undefined) : info;
      entries.push({ name, path, kind: localKind(target), symbolicLink, size: info.size, modifiedAt: info.mtime.toISOString() });
    }));
  }
  return directoryListing(root, dirname(root), entries, truncated);
}

async function readLocalFile(path: string): Promise<RemoteFileContent> {
  // Resolve explicit symlinks, then check the open handle again in case the file was replaced.
  const target = await realpath(path);
  if (!(await stat(target)).isFile()) throw new Error("Not a regular file");
  const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("Not a regular file");
    const { size } = info;
    const modifiedAt = info.mtime.toISOString();
    if (size > REMOTE_TEXT_FILE_LIMIT_BYTES) {
      return { path, size, modifiedAt, kind: "too-large", limitBytes: REMOTE_TEXT_FILE_LIMIT_BYTES };
    }
    // Do not let a growing file bypass the preview limit.
    const bytes = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, null);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== size) throw new Error("File changed while it was being read");
    return fileContent(path, bytes.subarray(0, size), modifiedAt);
  } finally {
    await handle.close();
  }
}

export function parseDirectoryListing(source: string): RemoteDirectoryListing {
  const lines = source.split("\n");
  const header = lines.shift()?.split("\t") ?? [];
  if (header[0] === "ERROR" && header[1] === "CHANGED") throw new Error("Remote directory changed, refresh the listing");
  if (header[0] === "ERROR") throw new Error("Remote directory does not exist or is not accessible");
  if (header[0] !== "OK" || !header[1]) throw new Error("Remote directory returned an invalid response");
  const resolvedPath = decodeBase64Text(header[1], "directory path");
  if (!resolvedPath.startsWith("/")) throw new Error("Remote directory returned a relative path");

  const entries: RemoteDirectoryEntry[] = [];
  let truncated = false;
  let nextCursor: string | undefined;
  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith("NEXT\t")) {
      nextCursor = line.slice(5);
      if (!cursorPattern.test(nextCursor)) throw new Error("Invalid directory cursor");
      truncated = true;
      continue;
    }
    if (line === "LIMIT") {
      truncated = true;
      continue;
    }
    const [marker, encodedName, kind, sizeText, modifiedText, linkText] = line.split("\t");
    if (
      marker !== "ENTRY" ||
      !encodedName ||
      (kind !== "directory" && kind !== "file" && kind !== "other")
    ) {
      throw new Error("Remote directory returned an invalid entry");
    }
    const name = decodeBase64Text(encodedName, "entry name");
    if (!name || name === "." || name === ".." || name.includes("/")) {
      throw new Error("Remote directory returned an invalid entry name");
    }
    const size = parseNonNegativeInteger(sizeText, "entry size");
    const modifiedAt = parseTimestamp(modifiedText);
    entries.push({
      name,
      path: posix.join(resolvedPath, name),
      kind,
      symbolicLink: linkText === "1",
      size,
      ...(modifiedAt ? { modifiedAt } : {}),
    });
  }
  return directoryListing(resolvedPath, posix.dirname(resolvedPath), entries, truncated, {
    sort: header[2] !== "PAGED",
    nextCursor,
  });
}

function directoryListing(
  path: string,
  parentPath: string,
  entries: RemoteDirectoryEntry[],
  truncated: boolean,
  options: { sort?: boolean; nextCursor?: string } = {},
): RemoteDirectoryListing {
  // Keep the server's global page order across page boundaries.
  if (options.sort !== false) entries.sort((left, right) => {
    if (left.kind === "directory" && right.kind !== "directory") return -1;
    if (left.kind !== "directory" && right.kind === "directory") return 1;
    // Numeric and case-insensitive collation can tie distinct names. Metadata
    // reads finish out of order, so ties must not influence the page revision.
    return directoryOrder.compare(left.name, right.name) || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
  });
  return {
    path,
    ...(parentPath === path ? {} : { parentPath }),
    entries,
    ...(truncated ? { truncated: true } : {}),
    ...(options.nextCursor ? { nextCursor: options.nextCursor } : {}),
  };
}

export function parseFileContent(path: string, source: string): RemoteFileContent {
  const separator = source.indexOf("\n");
  const headerSource = separator === -1 ? source : source.slice(0, separator);
  const payload = separator === -1 ? "" : source.slice(separator + 1);
  const [status, sizeText, modifiedText] = headerSource.split("\t");
  if (status === "ERROR") throw new Error("Remote file does not exist or is not readable");
  const size = parseNonNegativeInteger(sizeText, "file size");
  const modifiedAt = parseTimestamp(modifiedText);
  if (status === "TOO_LARGE") {
    return {
      path,
      size,
      ...(modifiedAt ? { modifiedAt } : {}),
      kind: "too-large",
      limitBytes: REMOTE_TEXT_FILE_LIMIT_BYTES,
    };
  }
  if (status !== "OK") throw new Error("Remote file returned an invalid response");
  const bytes = decodeBase64(payload, "file content");
  if (bytes.byteLength !== size) throw new Error("Remote file changed while it was being read");
  return fileContent(path, bytes, modifiedAt);
}

function fileContent(path: string, bytes: Buffer, modifiedAt?: string): RemoteFileContent {
  const size = bytes.byteLength;
  if (bytes.includes(0)) {
    return {
      path,
      size,
      ...(modifiedAt ? { modifiedAt } : {}),
      kind: "binary",
      limitBytes: REMOTE_TEXT_FILE_LIMIT_BYTES,
    };
  }
  try {
    const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return {
      path,
      size,
      ...(modifiedAt ? { modifiedAt } : {}),
      kind: "text",
      content,
      limitBytes: REMOTE_TEXT_FILE_LIMIT_BYTES,
    };
  } catch {
    return {
      path,
      size,
      ...(modifiedAt ? { modifiedAt } : {}),
      kind: "binary",
      limitBytes: REMOTE_TEXT_FILE_LIMIT_BYTES,
    };
  }
}

function optionalRemotePath(value: string | undefined): string | undefined {
  if (value === undefined || value === "") return undefined;
  return requiredRemotePath(value, "directory path");
}

function requiredRemotePath(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 4_096 || /[\0\r\n]/u.test(value)) {
    throw new Error(`Invalid remote ${label}`);
  }
  return value;
}

function requiredRemoteAbsolutePath(value: unknown, label: string): string {
  const path = requiredRemotePath(value, label);
  if (
    !path.startsWith("/")
    || posix.normalize(path) !== path
    || (path.length > 1 && path.endsWith("/"))
  ) {
    throw new Error(`Invalid remote ${label}`);
  }
  return path;
}

function decodeBase64Text(value: string, label: string): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(decodeBase64(value, label));
}

function decodeBase64(value: string, label: string): Buffer {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)) {
    throw new Error(`Remote ${label} is not valid base64`);
  }
  return Buffer.from(value, "base64");
}

function parseNonNegativeInteger(value: string | undefined, label: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`Remote ${label} is invalid`);
  return parsed;
}

function parseTimestamp(value: string | undefined): string | undefined {
  const seconds = Number(value);
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return undefined;
  return new Date(seconds * 1_000).toISOString();
}
