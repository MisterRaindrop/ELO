import { randomBytes } from "node:crypto";
import { AGENT_CLI_UPDATE_AGENTS, type AgentCliUpdateAgent } from "../../shared/agent-cli-update";
import { startupUpdateSuppressionArgs, startupUpdateSuppressionEnv } from "../../shared/agent-startup-update-prompt";
import type { HostRecord } from "../../shared/contracts";
import { serializeRemoteArgv, type RemoteCommandRunner } from "../remote";
import { LocalCommandRunner } from "../remote/local-runner";
import { remoteExecutablePath } from "../remote-environment";
import { agentCliUpdateEntry, canonicalInstallTarget, computeInstallId, parseCliVersion } from "./agent-cli-update-registry";
import type { AgentCliProbeProvider, DiscoveredAgentCli, HostProbeResult } from "./types";

const BEGIN = "__MOSHI_CLI_PROBE_BEGIN__";
const END = "__MOSHI_CLI_PROBE_END__";
const VERSION_TIMEOUT_SECONDS = 8;
const DISCOVERY_TIMEOUT_MS = 25_000;
const VERSION_FAILURE_COOLDOWN_MS = 10 * 60_000;
const STAMP = /^\d+:\d+:\d+$/u;

const shellHelpers = `
encode() { printf '%s' "$1" | base64 | tr -d '\\n'; }
begin_frame() { printf '\\n%s\\n%s\\n' '${BEGIN}' "$token"; }
end_frame() { printf '%s\\n%s\\n' '${END}' "$token"; }

choose_timeout() {
  if command -v timeout >/dev/null 2>&1; then
    limit=timeout
  elif command -v gtimeout >/dev/null 2>&1; then
    limit=gtimeout
  elif command -v perl >/dev/null 2>&1; then
    limit=perl
  else
    limit=none
  fi
}

bounded() {
  case "$limit" in
    timeout|gtimeout) "$limit" -k 1 ${VERSION_TIMEOUT_SECONDS} "$@" ;;
    perl) perl -e 'alarm ${VERSION_TIMEOUT_SECONDS}; exec @ARGV or exit 127' "$@" ;;
    none) "$@" ;;
  esac
}
`;

const discoveryScript = `${shellHelpers}
token=$1
shift
export PATH='${remoteExecutablePath}':"$PATH"
choose_timeout

# Match AgentDetectionService: login PATH first, then the remote PATH and installer directories.
login=
shell=$SHELL
case "$shell" in */bash|*/zsh|*/sh|*/ksh|*/dash|*/fish) ;; *) shell=;; esac
if [ -n "$shell" ] && [ -x "$shell" ]; then
  path_begin="__MOSHI_LOGIN_PATH_BEGIN_$token"
  path_end="__MOSHI_LOGIN_PATH_END_$token"
  path_output=$(MOSHI_PATH_BEGIN="$path_begin" MOSHI_PATH_END="$path_end" bounded "$shell" -lc \\
    'printf "%s%s%s" "$MOSHI_PATH_BEGIN" "$PATH" "$MOSHI_PATH_END"' </dev/null 2>/dev/null)
  case "$path_output" in
    *"$path_begin"*"$path_end"*)
      login=\${path_output##*"$path_begin"}
      login=\${login%%"$path_end"*}
      ;;
  esac
fi
if [ -n "$login" ]; then export PATH="$login:$PATH"; fi
h=$HOME
dirs="$PATH"
if [ -n "$h" ]; then
  dirs="$dirs:$h/.local/bin:$h/.npm-global/bin:$h/.volta/bin:$h/.asdf/shims:$h/.local/share/mise/shims:$h/.bun/bin:$h/.yarn/bin:$h/Library/pnpm:$h/.local/share/pnpm:$h/.cargo/bin:$h/go/bin:$h/bin"
  for d in "$h"/.nvm/versions/node/*/bin; do [ -d "$d" ] && dirs="$dirs:$d"; done
fi

python_available=
if command -v python3 >/dev/null 2>&1 && python3 -c 'import os, sys' >/dev/null 2>&1; then
  python_available=1
fi
resolve_path() {
  if [ -n "$python_available" ]; then
    python3 -c 'import os,sys; p=os.path.realpath(sys.argv[1]); os.stat(p); sys.stdout.buffer.write(os.fsencode(p))' "$1" && return
  fi
  # Preserve newlines belonging to the filename; remove readlink's own newline.
  resolved=$(readlink -f "$1" && printf '.') || return
  resolved=\${resolved%.}
  printf '%s' "\${resolved%?}"
}

file_stamp() {
  if [ -n "$python_available" ]; then
    python3 -c 'import os,sys; s=os.stat(sys.argv[1]); print("%s:%s:%s" % (s.st_mtime_ns,s.st_size,s.st_ino))' "$1" && return
  fi
  if value=$(stat -Lf '%m:%z:%i' "$1"); then
    printf '%s' "$value"
  else
    stat -Lc '%Y:%s:%i' "$1"
  fi
}

set -f
begin_frame
printf 'path\\t%s\\n' "$(encode "$dirs")"
for command do
  IFS=:
  for d in $dirs; do
    unset IFS
    [ -n "$d" ] || continue
    case "$d" in /*) ;; *) d="$PWD/$d";; esac
    program="$d/$command"
    if [ -f "$program" ] && [ -x "$program" ]; then
      real=$(resolve_path "$program" 2>/dev/null && printf '.') || real=
      real=\${real%.}
      stamp=$(file_stamp "\${real:-$program}" 2>/dev/null) || stamp=
      printf 'cli\\t%s\\t%s\\t%s\\t%s\\n' "$command" "$(encode "$program")" "$(encode "$real")" "$stamp"
      break
    fi
  done
  unset IFS
done
end_frame
`;

const versionScriptPreamble = `${shellHelpers}
token=$1
export PATH="$2"
shift 2

python_available=
if command -v python3 >/dev/null 2>&1 && python3 -c 'import base64, subprocess, sys' >/dev/null 2>&1; then
  python_available=1
fi
choose_timeout

probe_version() {
  id=$1
  shift
  if [ -n "$python_available" ]; then
    python3 -c '
import base64, subprocess, sys
try:
    result = subprocess.run(sys.argv[2:], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=${VERSION_TIMEOUT_SECONDS})
    code, timed, output = result.returncode, 0, result.stdout
except subprocess.TimeoutExpired as error:
    code, timed, output = 124, 1, error.output or b""
except OSError:
    code, timed, output = 127, 0, b""
print("%s\\t%s\\t%s\\t%s" % (sys.argv[1], code, timed, base64.b64encode(output[:65536]).decode("ascii")))
' "$id" "$@"
    return
  fi
  output=$(bounded "$@" </dev/null 2>&1)
  code=$?
  timed=0
  case "$limit:$code" in timeout:124|gtimeout:124|timeout:137|gtimeout:137|perl:142) timed=1;; esac
  output=$(printf '%s' "$output" | head -c 65536)
  printf '%s\\t%s\\t%s\\t%s\\n' "$id" "$code" "$timed" "$(encode "$output")"
}

begin_frame
`;

interface VersionReading {
  version: string | null;
  failed: boolean;
}

interface CachedVersion extends VersionReading {
  canonicalTarget: string;
  installId: string;
  stamp: string | null;
  readAt: number;
}

interface HostVersionCache {
  versions: Map<string, CachedVersion>;
  pending: Map<string, object>;
}

type ProbeOptions = Parameters<AgentCliProbeProvider["probeHost"]>[2];

export interface AgentCliProbeOptions {
  runner: RemoteCommandRunner;
  now?: () => number;
  platform?: NodeJS.Platform;
  localRunner?: RemoteCommandRunner;
}

function frameLines(stdout: string, token: string): string[] {
  const lines = stdout.split(/\r?\n/u);
  const start = lines.findIndex((line, index) => line === BEGIN && lines[index + 1] === token);
  if (start < 0) throw new Error("CLI 探测输出不完整");
  const end = lines.findIndex((line, index) => index > start && line === END && lines[index + 1] === token);
  if (end < 0) throw new Error("CLI 探测输出不完整");
  return lines.slice(start + 2, end);
}

function decode(field: string): string | undefined {
  const bytes = Buffer.from(field, "base64");
  if (bytes.toString("base64") !== field) return undefined;
  const value = bytes.toString("utf8");
  if (!Buffer.from(value).equals(bytes)) return undefined;
  return value;
}

function decodePath(field: string): string | undefined {
  const value = decode(field);
  return value?.includes("\0") ? undefined : value;
}

function parseDiscovery(
  lines: string[],
  entries: ReadonlyMap<string, AgentCliUpdateAgent>,
): { path: string; discovered: DiscoveredAgentCli[] } {
  const [header, ...rows] = lines;
  const [label, encodedPath = ""] = header?.split("\t") ?? [];
  const path = decodePath(encodedPath);
  if (label !== "path" || !path) throw new Error("CLI 探测缺少 PATH");

  const byAgent = new Map<AgentCliUpdateAgent, DiscoveredAgentCli>();
  for (const row of rows) {
    const [kind, command, encodedProgram, encodedReal, rawStamp] = row.split("\t");
    const agent = entries.get(command);
    if (kind !== "cli" || !agent || byAgent.has(agent) || rawStamp === undefined) continue;
    const programPath = decodePath(encodedProgram);
    const resolved = decodePath(encodedReal);
    if (!programPath?.startsWith("/")) continue;
    const realPath = resolved?.startsWith("/") ? resolved : null;
    const canonicalTarget = canonicalInstallTarget(programPath, realPath);
    byAgent.set(agent, {
      agent, command, programPath, realPath, canonicalTarget,
      stamp: STAMP.test(rawStamp) ? rawStamp : null,
      installId: computeInstallId(programPath, realPath, canonicalTarget),
      installedVersion: null,
    });
  }
  return { path, discovered: [...byAgent.values()] };
}

function makeVersionScript(installs: readonly DiscoveredAgentCli[]): string {
  const probes = installs.map(({ agent }) => {
    const entry = agentCliUpdateEntry(agent);
    const env = Object.entries(startupUpdateSuppressionEnv(agent)).map(([key, value]) => `${key}=${value}`);
    // CLIs that self-update outside their launcher (e.g. Copilot) use --no-auto-update to pin
    // to the launcher binary rather than running the newer cached copy, so omit suppression flags
    // when probing their effective installed version.
    const args = entry.updatesOutsideLauncher ? ["--version"] : [...startupUpdateSuppressionArgs(agent), "--version"];
    return `probe_version ${serializeRemoteArgv([agent, "env", ...env])} "$1" ${serializeRemoteArgv(args)}; shift`;
  });
  return [versionScriptPreamble, ...probes, "end_frame"].join("\n");
}

function parseVersions(
  lines: string[],
  installs: readonly DiscoveredAgentCli[],
): Map<AgentCliUpdateAgent, VersionReading> {
  const byAgent = new Map(installs.map(({ agent }) => [agent, agentCliUpdateEntry(agent)]));
  const readings = new Map<AgentCliUpdateAgent, VersionReading>();
  for (const line of lines) {
    const [id, status, timedOut, encodedOutput] = line.split("\t");
    const entry = byAgent.get(id as AgentCliUpdateAgent);
    if (!entry || readings.has(entry.agent) || !/^-?\d+$/u.test(status) || !/^[01]$/u.test(timedOut) || encodedOutput === undefined) continue;
    const failed = status !== "0" || timedOut === "1";
    const output = failed ? undefined : decode(encodedOutput);
    if (!failed && output === undefined) continue;
    const version = output === undefined ? null : (entry.parseVersion ?? parseCliVersion)(output);
    readings.set(entry.agent, { version, failed });
  }
  return readings;
}

function applyReading(install: DiscoveredAgentCli, reading: VersionReading): void {
  install.installedVersion = reading.version;
  if (reading.failed) install.versionReadFailed = true;
}

export class AgentCliProbeService implements AgentCliProbeProvider {
  private readonly versionCache = new Map<string, HostVersionCache>();
  private readonly now: () => number;
  private readonly platform: NodeJS.Platform;
  private readonly localRunner: RemoteCommandRunner;

  constructor(private readonly options: AgentCliProbeOptions) {
    this.now = options.now ?? Date.now;
    this.platform = options.platform ?? process.platform;
    this.localRunner = options.localRunner ?? new LocalCommandRunner();
  }

  async probeHost(host: HostRecord, connectionKey: string, options?: ProbeOptions): Promise<HostProbeResult> {
    const result: HostProbeResult = {
      hostId: host.id,
      connectionKey,
      probedAt: new Date(this.now()).toISOString(),
      discovered: [],
    };
    if (options?.isLocal && this.platform === "win32") return result;
    const entries = new Map<string, AgentCliUpdateAgent>();
    for (const agent of options?.agents ?? AGENT_CLI_UPDATE_AGENTS) {
      if (!options?.skipAgents?.has(agent)) entries.set(agentCliUpdateEntry(agent).command, agent);
    }
    if (entries.size === 0) return result;

    const runner = options?.isLocal ? this.localRunner : this.options.runner;
    const cache = this.hostCache(connectionKey);
    let path: string;
    try {
      const token = randomBytes(12).toString("hex");
      const { stdout, exitCode } = await runner.run(
        host, ["sh", "-c", discoveryScript, "sh", token, ...entries.keys()],
        { timeoutMs: DISCOVERY_TIMEOUT_MS },
      );
      if (exitCode !== 0) throw new Error("CLI 探测命令执行失败");
      ({ path, discovered: result.discovered } = parseDiscovery(frameLines(stdout, token), entries));
      result.searchPath = path;
    } catch (error) {
      result.error = error instanceof Error ? error.message : "CLI 探测失败";
      return result;
    }

    const pending = result.discovered.filter((install) => {
      const cached = cache.versions.get(install.programPath);
      const entry = agentCliUpdateEntry(install.agent);
      if (!cached || cached.installId !== install.installId || cached.stamp !== install.stamp
        || entry.updatesOutsideLauncher || options?.recheckVersions?.has(install.agent)) return true;
      const hit = cached.version === null
        ? this.now() - cached.readAt < VERSION_FAILURE_COOLDOWN_MS
        : install.stamp !== null;
      if (hit) applyReading(install, cached);
      return !hit;
    });
    if (pending.length === 0) return result;

    const read = {};
    for (const { programPath } of pending) cache.pending.set(programPath, read);
    try {
      const token = randomBytes(12).toString("hex");
      const { stdout, exitCode } = await runner.run(
        host, ["sh", "-c", makeVersionScript(pending), "sh", token, path, ...pending.map(({ programPath }) => programPath)],
        { timeoutMs: 20_000 + (VERSION_TIMEOUT_SECONDS + 1) * 1000 * pending.length },
      );
      if (exitCode !== 0) throw new Error("CLI 版本检测命令执行失败");
      const readings = parseVersions(frameLines(stdout, token), pending);
      if (readings.size !== pending.length) result.error = "CLI 版本检测输出不完整";
      for (const install of pending) {
        const reading = readings.get(install.agent);
        if (!reading) {
          install.versionReadFailed = true;
          continue;
        }
        applyReading(install, reading);
        if (cache.pending.get(install.programPath) !== read) continue;
        cache.versions.set(install.programPath, {
          ...reading, canonicalTarget: install.canonicalTarget,
          installId: install.installId, stamp: install.stamp, readAt: this.now(),
        });
      }
    } catch (error) {
      for (const install of pending) install.versionReadFailed = true;
      result.error = error instanceof Error ? error.message : "CLI 版本检测失败";
    } finally {
      for (const { programPath } of pending) {
        if (cache.pending.get(programPath) === read) cache.pending.delete(programPath);
      }
    }
    return result;
  }

  invalidateVersionCache(connectionKey: string, canonicalTarget?: string): void {
    const cache = this.versionCache.get(connectionKey);
    if (!cache) return;
    if (canonicalTarget === undefined) {
      this.forgetHost(connectionKey);
      return;
    }
    const versions = new Map([...cache.versions].filter(([, entry]) => entry.canonicalTarget !== canonicalTarget));
    this.versionCache.set(connectionKey, { versions, pending: new Map() });
  }

  forgetHost(connectionKey: string): void {
    this.versionCache.delete(connectionKey);
  }

  private hostCache(connectionKey: string): HostVersionCache {
    let cache = this.versionCache.get(connectionKey);
    if (!cache) {
      cache = { versions: new Map(), pending: new Map() };
      this.versionCache.set(connectionKey, cache);
    }
    return cache;
  }
}
