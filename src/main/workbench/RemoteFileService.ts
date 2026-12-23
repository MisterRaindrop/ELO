import { posix } from "node:path";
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

const LIST_DIRECTORY_SCRIPT = String.raw`
root=$1
if [ -z "$root" ]; then root=$HOME; fi
if ! cd "$root" 2>/dev/null; then
  printf 'ERROR\tNOT_DIRECTORY\n'
  exit 0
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
  constructor(private readonly runner: RemoteCommandRunner) {}

  async list(host: HostRecord, path?: string): Promise<RemoteDirectoryListing> {
    const requestedPath = optionalRemotePath(path);
    const result = await this.runner.run(
      host,
      ["sh", "-c", LIST_DIRECTORY_SCRIPT, "moshi-hub-list", requestedPath ?? ""],
      { timeoutMs: 20_000 },
    );
    return parseDirectoryListing(result.stdout);
  }

  async read(host: HostRecord, path: string): Promise<RemoteFileContent> {
    const safePath = requiredRemotePath(path, "file path");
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

export function parseDirectoryListing(source: string): RemoteDirectoryListing {
  const lines = source.split("\n");
  const header = lines.shift()?.split("\t") ?? [];
  if (header[0] === "ERROR") throw new Error("Remote directory does not exist or is not accessible");
  if (header[0] !== "OK" || !header[1]) throw new Error("Remote directory returned an invalid response");
  const resolvedPath = decodeBase64Text(header[1], "directory path");
  if (!resolvedPath.startsWith("/")) throw new Error("Remote directory returned a relative path");

  const entries: RemoteDirectoryEntry[] = [];
  let truncated = false;
  for (const line of lines) {
    if (!line) continue;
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
  entries.sort((left, right) => {
    if (left.kind === "directory" && right.kind !== "directory") return -1;
    if (left.kind !== "directory" && right.kind === "directory") return 1;
    return left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: "base" });
  });
  return {
    path: resolvedPath,
    ...(resolvedPath === "/" ? {} : { parentPath: posix.dirname(resolvedPath) }),
    entries,
    ...(truncated ? { truncated: true } : {}),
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
  return new TextDecoder("utf-8", { fatal: true }).decode(decodeBase64(value, label));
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
