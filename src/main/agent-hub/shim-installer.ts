import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { writePrivateFile } from "../../daemon/agent/private-files";
import { resolveMoshiPath } from "../moshi-home";

export interface LocalShimInstallOptions {
  homeDir: string;
  profile: string;
  socketPath: string;
  cachePath?: string;
  /** Native executable (e.g. Rust `moshi-daemon`) supporting `mcp-stdio`; bypasses Electron/Node when supplied. */
  nativeExecutable?: string;
  nodeExecPath?: string;
  entryPath?: string;
  runAsNode?: boolean;
}

const WRAPPER = `#!/bin/sh
set -eu

if [ "$#" -ne 2 ] || [ "$1" != --profile ]; then
  printf '%s\\n' 'Usage: moshi-mcp-stdio --profile <name>' >&2
  exit 1
fi
profile=$2
case "$profile" in
  ''|.|..|*[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-]*)
    printf '%s\\n' 'Invalid Moshi MCP profile name' >&2
    exit 1
    ;;
esac

runtime=\${0%/*}/mcp-stdio-runtime.$profile.env
if [ ! -f "$runtime" ] || [ -L "$runtime" ] || [ ! -r "$runtime" ]; then
  printf 'Moshi MCP runtime pointer is missing or unreadable for profile %s\\n' "$profile" >&2
  exit 1
fi

socket= cache= bin= node= entry= as_node=
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in
    MOSHI_MCP_SOCKET=*) socket=\${line#*=} ;;
    MOSHI_MCP_CACHE=*) cache=\${line#*=} ;;
    MOSHI_MCP_BINARY=*) bin=\${line#*=} ;;
    MOSHI_MCP_NODE=*) node=\${line#*=} ;;
    MOSHI_MCP_RUN_AS_NODE=*) as_node=\${line#*=} ;;
    MOSHI_MCP_ENTRY=*) entry=\${line#*=} ;;
  esac
done < "$runtime"

for path in "$socket" "$cache"; do
  case "$path" in
    /*) ;;
    *) printf 'Invalid Moshi MCP runtime pointer for profile %s\\n' "$profile" >&2; exit 1 ;;
  esac
done

if [ -n "$bin" ]; then
  case "$bin" in
    /*) ;;
    *) printf 'Invalid Moshi MCP runtime pointer for profile %s\\n' "$profile" >&2; exit 1 ;;
  esac
  unset ELECTRON_RUN_AS_NODE
  exec "$bin" mcp-stdio --socket "$socket" --cache "$cache" --profile "$profile" --mode local
fi

for path in "$node" "$entry"; do
  case "$path" in
    /*) ;;
    *) printf 'Invalid Moshi MCP runtime pointer for profile %s\\n' "$profile" >&2; exit 1 ;;
  esac
done

case "$as_node" in
  1) export ELECTRON_RUN_AS_NODE=1 ;;
  0) unset ELECTRON_RUN_AS_NODE ;;
  *) printf 'Invalid Moshi MCP runtime pointer for profile %s\\n' "$profile" >&2; exit 1 ;;
esac
exec "$node" "$entry" mcp-stdio --socket "$socket" --cache "$cache" --profile "$profile" --mode local
`;

export function sanitizeProfileName(profile: string): string {
  if (!profile || profile === "." || profile === ".." || /[^A-Za-z0-9._-]/.test(profile)) {
    throw new Error("Invalid Moshi MCP profile name");
  }
  return profile;
}

export function localShimCommandPath(homeDir: string): string {
  return resolveMoshiPath(["bin", "moshi-mcp-stdio"], { homeDir });
}

export function localShimArgs(profile: string): ["--profile", string] {
  return ["--profile", sanitizeProfileName(profile)];
}

function ensureInstallDir(path: string, uid: number): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const entry = lstatSync(path);
  if (!entry.isDirectory() || entry.uid !== uid || (entry.mode & 0o022) !== 0) {
    throw new Error(`Untrusted Moshi MCP installation directory: ${path}`);
  }
}

export function ensureLocalShimInstalled(options: LocalShimInstallOptions): {
  commandPath: string;
  runtimePath: string;
  cachePath: string;
} {
  const profile = sanitizeProfileName(options.profile);
  const commandPath = localShimCommandPath(options.homeDir);
  const binDir = dirname(commandPath);
  const runtimePath = join(binDir, `mcp-stdio-runtime.${profile}.env`);
  const cachePath = options.cachePath ?? join(binDir, `mcp-stdio-tools.${profile}.local.json`);
  const useNative = options.nativeExecutable !== undefined;
  let runtimeEntries: [string, string][];
  if (useNative) {
    const paths = {
      MOSHI_MCP_SOCKET: options.socketPath,
      MOSHI_MCP_CACHE: cachePath,
      MOSHI_MCP_BINARY: options.nativeExecutable!,
    };
    for (const [key, path] of Object.entries(paths)) {
      if (!isAbsolute(path) || /[\r\n\0]/.test(path)) throw new Error(`Invalid absolute path for ${key}`);
    }
    runtimeEntries = Object.entries(paths);
  } else {
    const nodeExecPath = options.nodeExecPath ?? "";
    const entryPath = options.entryPath ?? "";
    const paths = {
      MOSHI_MCP_SOCKET: options.socketPath,
      MOSHI_MCP_CACHE: cachePath,
      MOSHI_MCP_NODE: nodeExecPath,
      MOSHI_MCP_ENTRY: entryPath,
    };
    for (const [key, path] of Object.entries(paths)) {
      if (!isAbsolute(path) || /[\r\n\0]/.test(path)) throw new Error(`Invalid absolute path for ${key}`);
    }
    const runAsNode = options.runAsNode ?? (/^electron$/i.test(basename(nodeExecPath)) ||
      (nodeExecPath === process.execPath && Boolean(process.versions.electron)));
    runtimeEntries = Object.entries({ ...paths, MOSHI_MCP_RUN_AS_NODE: runAsNode ? "1" : "0" });
  }
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("Local MCP shim installation requires POSIX file permissions");
  ensureInstallDir(dirname(binDir), uid);
  ensureInstallDir(binDir, uid);

  writePrivateFile(runtimePath, runtimeEntries.map(([key, value]) => `${key}=${value}\n`).join(""));

  const temporary = `${commandPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, WRAPPER, { flag: "wx", mode: 0o700 });
    chmodSync(temporary, 0o700);
    renameSync(temporary, commandPath);
  } finally {
    rmSync(temporary, { force: true });
  }
  return { commandPath, runtimePath, cachePath };
}
