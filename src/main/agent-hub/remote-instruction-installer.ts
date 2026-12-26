import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { HostRecord } from "../../shared/contracts";
import { AGENT_HUB_CLIENTS } from "../../shared/settings/agent-hub-channels";
import type {
  AgentHubClientId,
  GlobalInstructionsConfig,
  InstructionPreviewResult,
  InstructionTargetStatus,
} from "../../shared/settings/agent-hub-channels";
import type { RemoteCommandRunner } from "../remote";
import { remotePathPreamble } from "../remote-environment";
import { withFileLock } from "./file-mutex";
import {
  applyManagedFence,
  gitRepoBlockedMessage,
  inspectInstructionText,
  instructionRelativePath as relativePath,
  previewInstructionText,
  removeManagedFence,
  type InstructionMutationResult,
} from "./instruction-editor";
import { composeInstructionBody } from "./instruction-store";

export interface RemoteInstructionInstallerOptions {
  runner: RemoteCommandRunner;
  profile: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const clients = AGENT_HUB_CLIENTS;
const readError = "无法安全读取远端全局指令文件，请检查文件、权限和符号链接。";
const concurrentChange = "远端全局指令文件持续被其他进程修改，请稍后重试。";

type Snapshot =
  | { state: "read"; path: string; hash: string; text: string | null }
  | { state: "blocked"; repo: string; exists: boolean }
  | { state: "unreadable" | "changed"; exists: boolean };

const shellPreamble = `set -eu
${remotePathPreamble}
export LC_ALL=C
case "\${HOME-}" in
  /*) home=$HOME ;;
  *) exit 1 ;;
esac
case "$home" in
  *'
'*|*"$(printf '\\r')"*) exit 1 ;;
esac
[ -d "$home" ] || exit 1
while [ "\${home%/}" != "$home" ] && [ "$home" != / ]; do home=\${home%/}; done

physical_path() (
  [ "$2" -lt 40 ] || exit 1
  if [ -L "$1" ] || [ -e "$1" ]; then
    if readlink -fn "$1" 2>/dev/null; then exit 0; fi
  fi
  if [ -L "$1" ]; then
    # Plain readlink emits a newline. Preserve any newlines in the destination itself.
    newline='
'
    link=$(readlink "$1" && printf '.') || exit 1
    link=\${link%.}
    link=\${link%"$newline"}
    case "$link" in /*) ;; *) link="\${1%/*}/$link" ;; esac
    physical_path "$link" "$(($2 + 1))"
  elif [ -d "$1" ]; then
    CDPATH= cd -P "$1" || exit 1
    printf '%s' "$PWD"
  else
    parent=\${1%/*}
    name=\${1##*/}
    resolved=$(physical_path "\${parent:-/}" "$2" && printf '.') || exit 1
    resolved=\${resolved%.}
    case "$name" in
      ''|.) printf '%s' "$resolved" ;;
      ..) grandparent=\${resolved%/*}; printf '%s' "\${grandparent:-/}" ;;
      *) printf '%s/%s' "\${resolved%/}" "$name" ;;
    esac
  fi
)

enclosing_repo() (
  dir=\${1%/*}
  dir=\${dir:-/}
  while :; do
    marker="\${dir%/}/.git"
    if [ -e "$marker" ] || [ -L "$marker" ]; then
      printf '%s' "$dir"
      exit 0
    fi
    if [ "$dir" = / ]; then exit 1; fi
    dir=\${dir%/*}
    dir=\${dir:-/}
  done
)

sha256_file() (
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

encode() (
  data=$(base64) || exit 1
  printf '%s' "$data" | tr -d '\\r\\n'
)
`;

const probeScript = shellPreamble + `
snapshot() (
  path="\${home%/}/$1"
  target=$(physical_path "$path" 0 && printf '.') || target=
  target=\${target%.}
  path64=$(printf '%s' "$target" | encode)
  hash=error data= exists=0
  if [ -n "$target" ] && [ ! -L "$target" ]; then
    if [ -e "$target" ]; then exists=1; fi
    if repo=$(enclosing_repo "$target" && printf '.'); then
      hash=blocked
      data=$(printf '%s' "\${repo%.}" | encode)
    elif [ -f "$target" ]; then
      if ! hash=$(sha256_file "$target") || ! data=$(encode < "$target"); then hash=error; data=; fi
    elif [ "$exists" = 0 ]; then
      hash=missing
    fi
  fi
  printf '%s\\t%s\\t%s\\t%s\\n' "$path64" "$hash" "$data" "$exists"
)

printf '%s\\n' MOSHI_INSTRUCTIONS_V1 "$(printf '%s' "$home" | encode)"
for relative in "$@"; do snapshot "$relative"; done
printf '%s\\n' MOSHI_INSTRUCTIONS_END
`;

const commitScript = shellPreamble + `
umask 077
path="\${home%/}/$1"
expected_target=$2
before_hash=$3
after_hash=$4

conflict() { printf '%s\\n' MOSHI_INSTRUCTIONS_CONFLICT; exit 0; }
check_destination() {
  target=$(physical_path "$path" 0 && printf '.') || conflict
  target=\${target%.}
  [ "$target" = "$expected_target" ] && [ ! -L "$target" ] || conflict
  if repo=$(enclosing_repo "$target" && printf '.'); then
    printf 'MOSHI_INSTRUCTIONS_BLOCKED %s\\n' "$(printf '%s' "\${repo%.}" | encode)"
    exit 0
  fi
}
matches() {
  check_destination
  if [ "$before_hash" = missing ]; then
    [ ! -e "$target" ] || conflict
  else
    [ -f "$target" ] && [ "$(sha256_file "$target")" = "$before_hash" ] || conflict
  fi
}

[ "$home" = "$5" ] || conflict
matches
directory=\${target%/*}
directory=\${directory:-/}
if [ "$6" = apply ]; then mkdir -p "$directory"; fi

# Where flock is available, cooperating writers share a lock on the directory inode.
if command -v flock >/dev/null 2>&1; then
  exec 9< "$directory"
  flock -x 9
fi
matches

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
    printf '%s\\n' MOSHI_INSTRUCTIONS_UNSAFE_BACKUP
    exit 0
  fi
}
check_backup

config_tmp=$(mktemp "$directory/.moshi-instructions.XXXXXXXX")
if printf '' | base64 -d >/dev/null 2>&1; then
  base64 -d > "$config_tmp"
else
  base64 -D > "$config_tmp"
fi
# Verify the complete decoded payload before touching the destination or backup.
[ "$(sha256_file "$config_tmp")" = "$after_hash" ] || exit 1
matches

platform=$(uname -s)
if [ "$before_hash" != missing ]; then
  if [ ! -f "$backup" ]; then
    backup_tmp=$(mktemp "$directory/.moshi-backup.XXXXXXXX")
    cat < "$target" > "$backup_tmp"
    chmod 600 "$backup_tmp"
    [ "$(sha256_file "$backup_tmp")" = "$before_hash" ] || conflict
    matches
    # A hard link publishes the complete backup once, even without flock.
    if [ "$platform" = Linux ]; then
      ln -T "$backup_tmp" "$backup" 2>/dev/null || { check_backup; [ -f "$backup" ]; }
    else
      ln -h "$backup_tmp" "$backup" 2>/dev/null || { check_backup; [ -f "$backup" ]; }
    fi
  fi
  if [ "$platform" = Linux ]; then
    chmod --reference="$target" "$config_tmp"
  else
    chmod "$(stat -f '%Lp' "$target")" "$config_tmp"
  fi
else
  chmod 600 "$config_tmp"
fi
check_backup
matches
# Treat the destination as a file even if another process swaps it for a directory.
if [ "$platform" = Linux ]; then mv -fT "$config_tmp" "$target"; else mv -fh "$config_tmp" "$target"; fi
printf '%s\\n' MOSHI_INSTRUCTIONS_OK
`;


function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function unbase64(value: string): Buffer {
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) throw new Error("Invalid remote instructions encoding");
  return bytes;
}

function decode(bytes: Buffer): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

function decodePath(encoded: string): string {
  const path = decode(unbase64(encoded));
  if (!posix.isAbsolute(path) || path.includes("\0")) throw new Error("Invalid remote instruction path");
  return path;
}

function parseSnapshot(line: string): Snapshot {
  const [path64, hash, data, presence, ...extra] = line.split("\t");
  if (extra.length || (presence !== "0" && presence !== "1")) {
    throw new Error("Invalid remote instructions response");
  }
  const exists = presence === "1";
  try {
    if (hash === "blocked") return { state: "blocked", repo: decodePath(data), exists };
    if (hash === "error") return { state: "unreadable", exists };
    const path = decodePath(path64);
    if (!exists && hash === "missing" && data === "") return { state: "read", path, hash, text: null };
    if (!exists || !/^[0-9a-f]{64}$/u.test(hash)) return { state: "unreadable", exists };
    const bytes = unbase64(data);
    if (sha256(bytes) !== hash) return { state: "changed", exists };
    return { state: "read", path, hash, text: decode(bytes) };
  } catch {
    return { state: "unreadable", exists };
  }
}

async function runScript(
  host: HostRecord, options: RemoteInstructionInstallerOptions, script: string, args: string[], stdin?: string,
): Promise<string> {
  const result = await options.runner.run(host, ["sh", "-c", script, "moshi-remote-instructions", ...args], {
    signal: options.signal,
    timeoutMs: options.timeoutMs ?? 20_000,
    stdin,
  });
  if (result.exitCode !== 0) throw new Error("Remote instructions command failed");
  return result.stdout;
}

async function probe(host: HostRecord, options: RemoteInstructionInstallerOptions, selection: readonly AgentHubClientId[]) {
  const stdout = await runScript(host, options, probeScript, selection.map(relativePath));
  const lines = stdout.split("\n");
  const start = lines.lastIndexOf("MOSHI_INSTRUCTIONS_V1");
  if (start < 0 || lines[start + selection.length + 2] !== "MOSHI_INSTRUCTIONS_END") {
    throw new Error("Invalid remote instructions response");
  }
  return {
    home: decodePath(lines[start + 1]),
    snapshots: lines.slice(start + 2, start + 2 + selection.length).map(parseSnapshot),
  };
}

function editOptions(host: HostRecord, client: AgentHubClientId, config: GlobalInstructionsConfig, profile: string) {
  return { profile, placement: config.placement, composedBody: composeInstructionBody(config, client, host.id) };
}

function targetStatus(
  host: HostRecord, client: AgentHubClientId, home: string, snapshot: Snapshot,
  options: ReturnType<typeof editOptions>,
): InstructionTargetStatus {
  const target = {
    targetId: `remote:${host.id}:${client}`, hostId: host.id, client, isDefaultAccount: true,
    accountLabel: host.displayName, filePath: posix.join(home, relativePath(client)),
    fileExists: snapshot.state === "read" ? snapshot.text !== null : snapshot.exists,
  };
  if (snapshot.state === "blocked") {
    return { ...target, state: "git_repo_blocked", detail: gitRepoBlockedMessage(snapshot.repo) };
  }
  if (snapshot.state !== "read") {
    return { ...target, state: "malformed_fence", detail: snapshot.state === "changed" ? concurrentChange : readError };
  }
  const { existingManaged: _existingManaged, ...inspection } = inspectInstructionText(snapshot.text, options);
  return { ...target, ...inspection };
}

export async function inspectRemoteInstructions(
  host: HostRecord, config: GlobalInstructionsConfig, options: RemoteInstructionInstallerOptions,
): Promise<InstructionTargetStatus[]> {
  const { home, snapshots } = await probe(host, options, clients);
  return clients.map((client, index) => targetStatus(host, client, home, snapshots[index],
    editOptions(host, client, config, options.profile)));
}

export async function previewRemoteInstruction(
  host: HostRecord, client: AgentHubClientId, config: GlobalInstructionsConfig, options: RemoteInstructionInstallerOptions,
): Promise<InstructionPreviewResult> {
  try {
    const { home, snapshots: [snapshot] } = await probe(host, options, [client]);
    const edit = editOptions(host, client, config, options.profile);
    const target = targetStatus(host, client, home, snapshot, edit);
    return previewInstructionText(target, snapshot.state === "read" ? snapshot.text : null, edit);
  } catch {
    return { ok: false, message: readError };
  }
}

type MutationOptions = RemoteInstructionInstallerOptions & { force?: boolean };

export function applyRemoteInstruction(
  host: HostRecord, client: AgentHubClientId, config: GlobalInstructionsConfig, options: MutationOptions,
): Promise<InstructionMutationResult> {
  return editRemoteInstruction(host, client, config, options, "apply");
}

export function removeRemoteInstruction(
  host: HostRecord, client: AgentHubClientId, config: GlobalInstructionsConfig, options: MutationOptions,
): Promise<InstructionMutationResult> {
  return editRemoteInstruction(host, client, config, options, "remove");
}

async function editRemoteInstruction(
  host: HostRecord, client: AgentHubClientId, config: GlobalInstructionsConfig, options: MutationOptions,
  action: "apply" | "remove",
): Promise<InstructionMutationResult> {
  const relative = relativePath(client);
  return withFileLock(`remote:${host.id}\0${relative}`, async () => {
    try {
      const settings = { ...editOptions(host, client, config, options.profile), force: options.force };
      // On a CAS conflict, refresh both the path and contents before computing another edit.
      for (let attempt = 0; attempt <= 3; attempt++) {
        const { home, snapshots: [snapshot] } = await probe(host, options, [client]);
        if (snapshot.state === "changed") continue;
        if (snapshot.state === "blocked") return { ok: false, message: gitRepoBlockedMessage(snapshot.repo) };
        if (snapshot.state !== "read") return { ok: false, message: readError };

        const edit = action === "apply"
          ? applyManagedFence(snapshot.text, settings)
          : removeManagedFence(snapshot.text, settings);
        if (!edit.ok) return edit;
        if (!edit.changed) return { ok: true, changed: false };

        const bytes = Buffer.from(edit.nextText, "utf8");
        const stdout = await runScript(host, options, commitScript,
          [relative, snapshot.path, snapshot.hash, sha256(bytes), home, action], bytes.toString("base64"));
        const marker = stdout.trimEnd().split("\n").at(-1) ?? "";
        if (marker === "MOSHI_INSTRUCTIONS_CONFLICT") continue;
        if (marker === "MOSHI_INSTRUCTIONS_OK") return { ok: true, changed: true };
        if (marker.startsWith("MOSHI_INSTRUCTIONS_BLOCKED ")) {
          return { ok: false, message: gitRepoBlockedMessage(decodePath(marker.slice("MOSHI_INSTRUCTIONS_BLOCKED ".length))) };
        }
        if (marker === "MOSHI_INSTRUCTIONS_UNSAFE_BACKUP") {
          return { ok: false, message: "远端全局指令备份路径必须是普通文件，请检查 .moshi-backup。" };
        }
        throw new Error("Invalid remote instructions commit response");
      }
      return { ok: false, message: concurrentChange };
    } catch {
      return { ok: false, message: "无法完成远端全局指令操作，请检查 SSH 连接、文件和权限。" };
    }
  });
}
