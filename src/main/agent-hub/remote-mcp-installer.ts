import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { HostRecord } from "../../shared/contracts";
import { AGENT_HUB_CLIENTS } from "../../shared/settings/agent-hub-channels";
import type { AgentHubClientId, LocalMcpTargetStatus } from "../../shared/settings/agent-hub-channels";
import type { RemoteCommandRunner } from "../remote";
import { remotePathPreamble } from "../remote-environment";
import {
  applyAgyMcpInstall,
  applyClaudeMcpInstall,
  applyClaudeMcpUninstall,
  applyCodexMcpInstall,
  applyCodexMcpUninstall,
  inspectClaudeMcpConfig,
  inspectCodexMcpConfig,
} from "./config-editor";
import { privateMcpConfig } from "./mcp-backup";
import { withFileLock } from "./file-mutex";
import { localShimArgs, sanitizeProfileName } from "./shim-installer";

export interface RemoteMcpInstallerOptions {
  runner: RemoteCommandRunner;
  profile: string;
  knownHostedUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** Ephemeral input for additional inspections. Never store these file contents in a snapshot. */
export interface RemoteConfigRead {
  client: AgentHubClientId;
  path: string;
  detected: boolean;
  text: string | null | undefined;
}

export interface RemoteMcpHostInspection {
  remoteHome: string;
  shimPath: string;
  claudeDetected: boolean;
  codexDetected: boolean;
  agyDetected: boolean;
  mcpTargets: LocalMcpTargetStatus[];
}

/** Paths from the current daemon deployment, including the relay runtime directory on tmux hosts. */
export type RemoteShimInstallOptions = Pick<RemoteMcpInstallerOptions, "runner" | "profile" | "timeoutMs"> & {
  remoteHome?: string;
  execPath: string;
  runtimeDir: string;
} & ({ engine: "rust"; entryPath?: never } | { engine: "node"; entryPath: string });

export type RemoteMcpActionResult =
  | { ok: true; changed: boolean }
  | { ok: false; message: string; needsConfirmation?: true; confirmationReason?: "conflict" | "other_profile" };

const editors = {
  agy: { relativePath: ".gemini/config/mcp_config.json", inspect: inspectClaudeMcpConfig, install: applyAgyMcpInstall, uninstall: applyClaudeMcpUninstall },
  claude: {
    relativePath: ".claude.json", inspect: inspectClaudeMcpConfig,
    install: applyClaudeMcpInstall, uninstall: applyClaudeMcpUninstall,
  },
  codex: {
    relativePath: ".codex/config.toml", inspect: inspectCodexMcpConfig,
    install: applyCodexMcpInstall, uninstall: applyCodexMcpUninstall,
  },
};
const clients = AGENT_HUB_CLIENTS;
const wrapperRelativePath = ".moshi/bin/moshi-mcp-stdio";
const configReadError = "无法安全读取远端 MCP 配置，请检查文件、权限和符号链接。";
const configChanged = "远端配置持续被其他进程修改，请稍后重试。";

type ConfigSnapshot =
  | ({ state: "read"; realPath: string } & (
    | { exists: true; beforeHash: string; text: string }
    | { exists: false; text: null }
  ))
  | { state: "unreadable" | "changed" };

const shellPreamble = `set -eu
login_path=\${PATH-}
${remotePathPreamble}
export LC_ALL=C
case "\${HOME-}" in
  /*) home=$HOME ;;
  *) printf '%s\\n' 'Remote HOME must be absolute' >&2; exit 1 ;;
esac
case "$home" in
  *'
'*|*"$(printf '\\r')"*) printf '%s\\n' 'Invalid remote HOME' >&2; exit 1 ;;
esac
[ -d "$home" ] || exit 1
while [ "\${home%/}" != "$home" ] && [ "$home" != / ]; do home=\${home%/}; done
`;

const configHelpers = `
# readlink resolves the entire chain. For a new config, resolve the nearest existing parent.
# The final dot keeps command substitution from trimming a newline in any path component.
physical_path() (
  if [ -L "$1" ] || [ -e "$1" ]; then
    readlink -fn "$1"
  else
    parent=\${1%/*}
    resolved=$(physical_path "\${parent:-/}" && printf '.') || exit 1
    resolved=\${resolved%.}
    printf '%s/%s' "\${resolved%/}" "\${1##*/}"
  fi
)

sha256_file() (
  # Read from stdin so the tool's checksum field cannot depend on the filename.
  if command -v sha256sum >/dev/null 2>&1; then
    output=$(sha256sum < "$1") || exit 1
    printf '%s' "\${output%% *}"
  elif command -v shasum >/dev/null 2>&1; then
    output=$(shasum -a 256 < "$1") || exit 1
    printf '%s' "\${output%% *}"
  else
    output=$(openssl dgst -sha256 < "$1") || exit 1
    printf '%s' "\${output##* }"
  fi
)
`;

const probeScript = shellPreamble + configHelpers + `
encode() (
  encoded=$(base64) || exit 1
  printf '%s' "$encoded" | tr -d '\\r\\n'
)

snapshot() (
  client=$1
  path="\${home%/}/$2"
  detected=0
  directory=$client
  if [ "$client" = agy ]; then
    directory=gemini/antigravity-cli
    if [ -f "$path" ]; then detected=1; fi
  fi
  if [ -d "\${home%/}/.$directory" ] || PATH="$PATH\${login_path:+:$login_path}" command -v "$client" >/dev/null 2>&1; then
    detected=1
  fi

  target=$(physical_path "$path" && printf '.') || target=
  target=\${target%.}
  path64=$(printf '%s' "$target" | encode)
  hash=error
  data=
  if [ -n "$target" ] && [ ! -L "$target" ]; then
    if [ -f "$target" ]; then
      if ! hash=$(sha256_file "$target") || ! data=$(encode < "$target"); then hash=error; data=; fi
    elif [ ! -e "$target" ]; then
      hash=missing
    fi
  fi
  printf '%s\\t%s\\t%s\\t%s\\n' "$detected" "$path64" "$hash" "$data"
)

printf '%s\\n' MOSHI_MCP_PROBE_V1 "$(printf '%s' "$home" | encode)"
while [ "$#" -ge 2 ]; do
  snapshot "$1" "$2"
  shift 2
done
printf '%s\\n' MOSHI_MCP_PROBE_END
`;

const atomicHelpers = `
umask 077
platform=$(uname -s)
publish() {
  # Treat the destination as a filename even if it is swapped for a directory.
  if [ "$platform" = Linux ]; then mv -fT "$1" "$2"; else mv -fh "$1" "$2"; fi
}
`;

const commitScript = shellPreamble + configHelpers + atomicHelpers + `
path="\${home%/}/$1"
expected_target=$2
before_hash=$3
after_hash=$4

conflict() { printf '%s\\n' MOSHI_CFG_CONFLICT; exit 0; }
matches() {
  target=$(physical_path "$path" && printf '.') || return 1
  target=\${target%.}
  [ "$target" = "$expected_target" ] && [ ! -L "$target" ] || return 1
  if [ "$before_hash" = missing ]; then
    [ ! -e "$target" ]
  else
    [ -f "$target" ] && [ "$(sha256_file "$target")" = "$before_hash" ]
  fi
}

[ "$home" = "$5" ] && matches || conflict
directory=\${target%/*}
directory=\${directory:-/}
mkdir -p "$directory"

# Cooperating SSH writers on Linux can lock the directory inode without a lock file.
if command -v flock >/dev/null 2>&1; then
  exec 9< "$directory"
  flock -x 9
fi
matches || conflict

backup=$target.moshi-backup
backup_tmp= config_tmp=
cleanup() {
  if [ -n "$backup_tmp" ]; then rm -f "$backup_tmp"; fi
  if [ -n "$config_tmp" ]; then rm -f "$config_tmp"; fi
}
trap cleanup 0
trap 'exit 1' HUP INT TERM
check_backup() {
  if [ -L "$backup" ] || { [ -e "$backup" ] && [ ! -f "$backup" ]; }; then
    printf '%s\\n' MOSHI_CFG_UNSAFE_BACKUP
    exit 0
  fi
}
check_backup

config_tmp=$(mktemp "$directory/.moshi-config.XXXXXXXX")
cat > "$config_tmp"
# A dropped stdin stream can look like EOF to cat. Check the full payload before publishing.
[ "$(sha256_file "$config_tmp")" = "$after_hash" ] || exit 1
matches || conflict

if [ "$before_hash" != missing ] && [ "\${6-}" != private ]; then
  if [ ! -f "$backup" ]; then
    backup_tmp=$(mktemp "$directory/.moshi-backup.XXXXXXXX")
    cat < "$target" > "$backup_tmp"
    chmod 600 "$backup_tmp"
    [ "$(sha256_file "$backup_tmp")" = "$before_hash" ] || conflict
    matches || conflict
    # Publish only once, and never follow or overwrite a backup symlink.
    if [ "$platform" = Linux ]; then
      ln -T "$backup_tmp" "$backup" 2>/dev/null || { check_backup; [ -f "$backup" ]; }
    else
      ln -h "$backup_tmp" "$backup" 2>/dev/null || { check_backup; [ -f "$backup" ]; }
    fi
  fi
  if [ "$platform" = Linux ]; then
    chmod --reference="$target" "$config_tmp"
  else
    mode=$(stat -f '%Lp' "$target")
    chmod "$mode" "$config_tmp"
  fi
else
  chmod 600 "$config_tmp"
fi
check_backup
matches || conflict
publish "$config_tmp" "$target"
printf '%s\\n' MOSHI_CFG_OK
`;

const profileCheck = `
case "$profile" in
  ''|.|..|*[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-]*)
    printf '%s\\n' 'Invalid Moshi MCP profile name' >&2
    exit 1
    ;;
esac
`;

const wrapper = `#!/bin/sh
set -eu

if [ "$#" -ne 2 ] || [ "$1" != --profile ]; then
  printf '%s\\n' 'Usage: moshi-mcp-stdio --profile <name>' >&2
  exit 1
fi
profile=$2
` + profileCheck + `
case "$0" in
  */*) bindir=\${0%/*} ;;
  *) bindir=\${HOME%/}/.moshi/bin ;;
esac
runtime=$bindir/mcp-stdio-runtime.$profile.env
invalid_pointer() { printf '%s\\n' 'Invalid Moshi MCP runtime pointer' >&2; exit 1; }
[ -f "$runtime" ] && [ ! -L "$runtime" ] && [ -r "$runtime" ] || invalid_pointer

engine= exec_bin= entry= proxy_dir= cache=
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in
    MOSHI_MCP_ENGINE=*) engine=\${line#*=} ;;
    MOSHI_MCP_EXEC=*) exec_bin=\${line#*=} ;;
    MOSHI_MCP_ENTRY=*) entry=\${line#*=} ;;
    MOSHI_MCP_PROXY_DIR=*) proxy_dir=\${line#*=} ;;
    MOSHI_MCP_CACHE=*) cache=\${line#*=} ;;
  esac
done < "$runtime"

for path in "$exec_bin" "$proxy_dir" "$cache"; do
  case "$path" in /*) ;; *) invalid_pointer ;; esac
done
case "$engine" in
  rust)
    [ -z "$entry" ] || invalid_pointer
    set --
    ;;
  node)
    case "$entry" in /*) ;; *) invalid_pointer ;; esac
    set -- "$entry"
    ;;
  *) invalid_pointer ;;
esac
exec "$exec_bin" "$@" mcp-stdio --proxy-dir "$proxy_dir" --cache "$cache" --profile "$profile" --mode remote
`;

const installShimScript = shellPreamble + atomicHelpers + `
profile=$1
` + profileCheck + `
expected_home=$2
while [ "\${expected_home%/}" != "$expected_home" ] && [ "$expected_home" != / ]; do
  expected_home=\${expected_home%/}
done
[ -z "$expected_home" ] || [ "$home" = "$expected_home" ] || exit 1
[ -f "$4" ] && [ -x "$4" ] || exit 1
case "$3" in
  rust) [ -z "$5" ] || exit 1 ;;
  node) [ -f "$5" ] && [ -r "$5" ] || exit 1 ;;
  *) exit 1 ;;
esac

moshi="\${home%/}/.moshi"
bin=$moshi/bin
private_dir() {
  [ ! -L "$1" ] || return 1
  if [ ! -d "$1" ]; then mkdir -m 700 "$1" 2>/dev/null || [ -d "$1" ] || return 1; fi
  [ ! -L "$1" ] && chmod 700 "$1"
}
private_dir "$moshi"
private_dir "$bin"

command_path=$bin/moshi-mcp-stdio
runtime=$bin/mcp-stdio-runtime.$profile.env
for path in "$command_path" "$runtime"; do
  [ ! -L "$path" ] && { [ ! -e "$path" ] || [ -f "$path" ]; } || exit 1
done

pointer_tmp= wrapper_tmp=
cleanup() {
  if [ -n "$pointer_tmp" ]; then rm -f "$pointer_tmp"; fi
  if [ -n "$wrapper_tmp" ]; then rm -f "$wrapper_tmp"; fi
}
trap cleanup 0
trap 'exit 1' HUP INT TERM
pointer_tmp=$(mktemp "$bin/.moshi-pointer.XXXXXXXX")
wrapper_tmp=$(mktemp "$bin/.moshi-wrapper.XXXXXXXX")

printf 'MOSHI_MCP_ENGINE=%s\\nMOSHI_MCP_EXEC=%s\\nMOSHI_MCP_ENTRY=%s\\nMOSHI_MCP_PROXY_DIR=%s\\nMOSHI_MCP_CACHE=%s\\n' \\
  "$3" "$4" "$5" "$6" "$7" > "$pointer_tmp"
printf '%s' "$8" > "$wrapper_tmp"
chmod 600 "$pointer_tmp"
chmod 700 "$wrapper_tmp"
publish "$pointer_tmp" "$runtime"
publish "$wrapper_tmp" "$command_path"
printf 'MOSHI_MCP_SHIM_V1\\n%s\\nMOSHI_MCP_SHIM_END\\n' "$home"
`;

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function decode(bytes: Buffer): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

function unbase64(value: string): Buffer {
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) throw new Error("Invalid remote probe encoding");
  return bytes;
}

function validatePath(path: string, label: string, lineSafe = true): string {
  if (!posix.isAbsolute(path) || path.includes("\0") || (lineSafe && /[\r\n]/u.test(path))) {
    throw new Error(`Invalid absolute remote path for ${label}`);
  }
  return path;
}

function frame(stdout: string, marker: string, end: string, length: number): string[] {
  const lines = stdout.split("\n");
  const start = lines.lastIndexOf(marker);
  if (start < 0 || lines[start + length + 1] !== end) throw new Error("Invalid remote MCP response");
  return lines.slice(start + 1, start + length + 1);
}

async function runScript(
  host: HostRecord,
  options: Pick<RemoteMcpInstallerOptions, "runner" | "timeoutMs" | "signal">,
  script: string,
  args: readonly string[],
  stdin?: string,
): Promise<string> {
  const result = await options.runner.run(host, ["sh", "-c", script, "moshi-remote-mcp", ...args], {
    signal: options.signal,
    timeoutMs: options.timeoutMs ?? 20_000,
    stdin,
  });
  if (result.exitCode !== 0) throw new Error("Remote MCP command failed");
  return result.stdout;
}

function parseSnapshot(path: string, hash: string, data: string): ConfigSnapshot {
  if (hash === "error") return { state: "unreadable" };
  try {
    const realPath = validatePath(decode(unbase64(path)), "config", false);
    if (hash === "missing" && data === "") return { state: "read", realPath, exists: false, text: null };
    if (!/^[0-9a-f]{64}$/u.test(hash)) return { state: "unreadable" };
    const bytes = unbase64(data);
    if (sha256(bytes) !== hash) return { state: "changed" };
    return { state: "read", realPath, exists: true, beforeHash: hash, text: decode(bytes) };
  } catch {
    return { state: "unreadable" };
  }
}

async function probe(host: HostRecord, options: Pick<RemoteMcpInstallerOptions, "runner" | "timeoutMs" | "signal">, selection: readonly AgentHubClientId[]) {
  const stdout = await runScript(host, options, probeScript,
    selection.flatMap((client) => [client, editors[client].relativePath]));
  const [encodedHome, ...lines] = frame(stdout, "MOSHI_MCP_PROBE_V1", "MOSHI_MCP_PROBE_END", selection.length + 1);
  const remoteHome = validatePath(decode(unbase64(encodedHome)), "HOME");
  const configs = lines.map((line) => {
    const [detected, path, hash, data, ...extra] = line.split("\t");
    if ((detected !== "0" && detected !== "1") || data === undefined || extra.length) {
      throw new Error("Invalid remote MCP config response");
    }
    return { detected: detected === "1", config: parseSnapshot(path, hash, data) };
  });
  return { remoteHome, configs };
}

function underPath(directory: string, relativePath: string): string {
  return `${directory.replace(/\/+$/u, "")}/${relativePath}`;
}

function expectedEntry(remoteHome: string, profile: string) {
  const args = localShimArgs(profile);
  return { command: underPath(remoteHome, wrapperRelativePath), args, profile: args[1] };
}

export async function inspectRemoteHost(
  host: HostRecord, options: RemoteMcpInstallerOptions,
  onRead?: (files: RemoteConfigRead[]) => void,
): Promise<RemoteMcpHostInspection> {
  const profile = sanitizeProfileName(options.profile);
  const { remoteHome, configs } = await probe(host, options, clients);
  const expected = expectedEntry(remoteHome, profile);
  onRead?.(clients.map((client, index) => {
    const { detected, config } = configs[index];
    return { client, detected, path: underPath(remoteHome, editors[client].relativePath), text: config.state === "read" ? config.text : undefined };
  }));
  const mcpTargets = clients.map((client, index): LocalMcpTargetStatus => {
    const { detected, config } = configs[index];
    const target = {
      targetId: `remote:${host.id}:${client}`, client, isDefaultAccount: true, accountLabel: host.displayName,
      configPath: underPath(remoteHome, editors[client].relativePath), cliInstalled: detected,
    };
    if (!detected) return { ...target, state: "cli_missing" };
    if (config.state !== "read") {
      return { ...target, state: "parse_error", detail: config.state === "changed" ? configChanged : configReadError };
    }
    return { ...target, ...editors[client].inspect(config.text, expected, options.knownHostedUrl) };
  });
  return { remoteHome, shimPath: expected.command, claudeDetected: configs[0].detected, codexDetected: configs[1].detected, agyDetected: configs[2].detected, mcpTargets };
}

export async function ensureRemoteShimInstalled(host: HostRecord, options: RemoteShimInstallOptions): Promise<{
  commandPath: string; runtimePath: string; proxyDir: string; cachePath: string;
}> {
  const profile = sanitizeProfileName(options.profile);
  const home = options.remoteHome === undefined ? "" : validatePath(options.remoteHome, "HOME");
  const execPath = validatePath(options.execPath, "daemon executable");
  const runtimeDir = validatePath(options.runtimeDir, "daemon runtime directory");
  const entry = options.engine === "node" ? validatePath(options.entryPath, "daemon entry") : "";
  const proxyDir = underPath(runtimeDir, "mcp-proxies");
  const cachePath = underPath(runtimeDir, "mcp-tools-cache.json");
  const stdout = await runScript(host, options, installShimScript,
    [profile, home, options.engine, execPath, entry, proxyDir, cachePath, wrapper]);
  const [remoteHome] = frame(stdout, "MOSHI_MCP_SHIM_V1", "MOSHI_MCP_SHIM_END", 1);
  validatePath(remoteHome, "HOME");
  const commandPath = expectedEntry(remoteHome, profile).command;
  const runtimePath = underPath(posix.dirname(commandPath), `mcp-stdio-runtime.${profile}.env`);
  return { commandPath, runtimePath, proxyDir, cachePath };
}

export function installRemoteMcp(
  host: HostRecord, client: AgentHubClientId, options: RemoteMcpInstallerOptions & { force?: boolean },
): Promise<RemoteMcpActionResult> {
  return editRemoteMcp(host, client, options, "install", options.force);
}

export function uninstallRemoteMcp(
  host: HostRecord, client: AgentHubClientId, options: RemoteMcpInstallerOptions,
): Promise<RemoteMcpActionResult> {
  return editRemoteMcp(host, client, options, "uninstall");
}

async function editRemoteMcp(
  host: HostRecord, client: AgentHubClientId, options: RemoteMcpInstallerOptions,
  action: "install" | "uninstall", force = false,
): Promise<RemoteMcpActionResult> {
  const editor = editors[client];
  return withFileLock(`${host.id}\0${editor.relativePath}`, async () => {
    try {
      const profile = sanitizeProfileName(options.profile);
      // Try once, then make at most three fresh reads and edits after a CAS conflict.
      for (let attempt = 0; attempt <= 3; attempt++) {
        const { remoteHome, configs: [{ config }] } = await probe(host, options, [client]);
        if (config.state === "changed") continue;
        if (config.state !== "read") return { ok: false, message: configReadError };
        const expected = expectedEntry(remoteHome, profile);
        const edit = editor[action](config.text, expected, { force, knownHostedUrl: options.knownHostedUrl });
        if (!edit.ok) {
          if (edit.reason === "parse_error") return { ok: false, message: edit.detail ?? configReadError };
          const message = edit.reason === "other_profile" ? "此 MCP 条目属于另一个 Moshi profile。" : "已有自定义 moshi MCP 条目。";
          return edit.needsConfirmation
            ? { ok: false, message, needsConfirmation: true, confirmationReason: edit.reason }
            : { ok: false, message };
        }
        if (edit.text === config.text || edit.text === null) return { ok: true, changed: false };
        const beforeHash = config.exists ? config.beforeHash : "missing";
        const stdout = await runScript(host, options, commitScript,
          [editor.relativePath, config.realPath, beforeHash, sha256(edit.text), remoteHome, privateMcpConfig(config.text) ? "private" : "backup"], edit.text);
        const marker = stdout.trimEnd().split("\n").at(-1);
        if (marker === "MOSHI_CFG_CONFLICT") continue;
        if (marker === "MOSHI_CFG_OK") return { ok: true, changed: true };
        if (marker === "MOSHI_CFG_UNSAFE_BACKUP") {
          return { ok: false, message: "远端配置备份路径必须是普通文件，请检查 .moshi-backup。" };
        }
        throw new Error("Invalid remote MCP commit response");
      }
      return { ok: false, message: configChanged };
    } catch {
      return { ok: false, message: "无法完成远端 MCP 配置操作，请检查 SSH 连接、配置路径和权限。" };
    }
  });
}

/** Custom entries share the shim's SSH lock and atomic writer. Config contents only travel over stdin. */
export async function withRemoteMcpConfig<T>(
  host: HostRecord, client: AgentHubClientId, runner: RemoteCommandRunner,
  edit: (raw: string | null, detected: boolean, path: string) => Promise<{ result: T; text?: string }>,
  signal?: AbortSignal,
): Promise<T> {
  const { relativePath } = editors[client];
  return withFileLock(`${host.id}\0${relativePath}`, async () => {
    signal?.throwIfAborted();
    const options = { runner, timeoutMs: 8_000, signal };
    const { remoteHome, configs: [{ config, detected }] } = await probe(host, options, [client]);
    if (config.state !== "read") throw new Error(configReadError);
    const { result, text } = await edit(config.text, detected, underPath(remoteHome, relativePath));
    if (text !== undefined && text !== config.text) {
      const stdout = await runScript(host, options, commitScript,
        [relativePath, config.realPath, config.exists ? config.beforeHash : "missing", sha256(text), remoteHome, "private"], text);
      if (stdout.trimEnd().split("\n").at(-1) !== "MOSHI_CFG_OK") throw new Error(configChanged);
    }
    return result;
  });
}
