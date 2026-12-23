// Which catalog Agent CLIs each host has: one short script per host, run on this Mac directly and
// on other hosts over ssh, cached until refreshed.
//
// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// After src/main/preflight/installed-agent-detection.ts and agent-command-detection.ts (probe every
// detection command and alias once, an agent counts when its command and its required commands are
// all found), src/main/ipc/command-path/agent-detection-shell-path.ts (the login shell's PATH, since
// an ssh or daemon PATH misses agents the user's shell has) and
// src/shared/shell/command-resolution/node-cli-command-resolution.ts (the usual install folders).
import { agentsFromCommands, detectionCommands } from "../../shared/agent-catalog";
import type { AgentDetection } from "../../shared/agent-launch-defaults";
import type { HostRecord } from "../../shared/contracts";
import { remoteExecutablePath } from "../remote-environment";
import type { RemoteCommandRunner } from "../remote";

const DONE = "__MOSHI_AGENTS_DONE__";
const COMMAND_NAME = /^[A-Za-z0-9._-]{1,64}$/u;
/** A result this old is checked again when asked for; the page can also refresh at once. */
const FRESH_MS = 10 * 60_000;

/**
 * Prints `FOUND <name>` for each argument found as an executable file in the login shell's PATH,
 * Moshi's own remote PATH, or the folders installers use (~/.local/bin, nvm, volta, bun, …). The
 * login shell runs with no input and its output is read only between markers, so a chatty profile
 * cannot add a name; `timeout` bounds it where the host has one (the runner's own timeout otherwise).
 * Names arrive as arguments and are compared as strings, never run.
 */
export const detectionScript = [
  `export PATH='${remoteExecutablePath}':"$PATH"`,
  'login=""; s="${SHELL:-}"',
  'case "$s" in */bash|*/zsh|*/sh|*/ksh|*/dash|*/fish) ;; *) s="";; esac',
  'if [ -n "$s" ] && [ -x "$s" ]; then',
  '  t=""; command -v timeout >/dev/null 2>&1 && t="timeout 8"',
  `  login=$($t "$s" -lc 'printf "\\n__MOSHI_PATH__%s\\n" "$PATH"' </dev/null 2>/dev/null | sed -n 's/^__MOSHI_PATH__//p' | tail -n 1)`,
  "fi",
  'h="${HOME:-}"',
  'dirs="$login:$PATH:$h/.local/bin:$h/.npm-global/bin:$h/.volta/bin:$h/.asdf/shims:$h/.local/share/mise/shims:$h/.bun/bin:$h/.yarn/bin:$h/Library/pnpm:$h/.local/share/pnpm:$h/.cargo/bin:$h/go/bin:$h/bin"',
  'for d in "$h"/.nvm/versions/node/*/bin; do [ -d "$d" ] && dirs="$dirs:$d"; done',
  "set -f",
  'for c in "$@"; do',
  "  IFS=:",
  '  for d in $dirs; do',
  '    if [ -n "$d" ] && [ -f "$d/$c" ] && [ -x "$d/$c" ]; then printf "FOUND %s\\n" "$c"; break; fi',
  "  done",
  "  unset IFS",
  "done",
  `printf '%s\\n' '${DONE}'`,
].join("\n");

/** The executables a detection run reported, or undefined when its output is incomplete. */
export function parseDetectionOutput(stdout: string): Set<string> | undefined {
  if (!stdout.includes(DONE)) return undefined;
  const found = new Set<string>();
  for (const line of stdout.slice(0, stdout.indexOf(DONE)).split("\n")) {
    const match = /^FOUND (\S+)\r?$/u.exec(line);
    if (match) found.add(match[1]);
  }
  return found;
}

export interface AgentDetectionOptions {
  /** This Mac's commands run here, other hosts' over ssh (see `hostRoutedRunner`). */
  runner: RemoteCommandRunner;
  host(hostId: string): Promise<HostRecord | undefined>;
  now?: () => number;
}

export class AgentDetectionService {
  private readonly cache = new Map<string, { result: AgentDetection; at: number }>();
  private readonly running = new Map<string, Promise<AgentDetection>>();

  constructor(private readonly options: AgentDetectionOptions) {}

  /** The host's installed Agents: cached unless `refresh` or older than ten minutes; one run at a time per host. */
  async detect(hostId: string, refresh = false): Promise<AgentDetection> {
    const now = this.options.now ?? Date.now;
    const cached = this.cache.get(hostId);
    if (cached && !refresh && now() - cached.at < FRESH_MS) return cached.result;
    const pending = this.running.get(hostId);
    if (pending) return pending;
    const run = this.run(hostId).finally(() => this.running.delete(hostId));
    this.running.set(hostId, run);
    return run;
  }

  /** Forgets a host's result (it was edited or removed). */
  forget(hostId: string): void {
    this.cache.delete(hostId);
  }

  private async run(hostId: string): Promise<AgentDetection> {
    const now = this.options.now ?? Date.now;
    const checkedAt = new Date(now()).toISOString();
    const host = await this.options.host(hostId);
    if (!host) return { hostId, installed: [], checkedAt, error: "找不到这台主机" };
    const commands = detectionCommands().filter((name) => COMMAND_NAME.test(name));
    try {
      const result = await this.options.runner.run(host, ["sh", "-c", detectionScript, "sh", ...commands], { timeoutMs: 25_000 });
      const found = parseDetectionOutput(result.stdout);
      if (!found) throw new Error("检测输出不完整");
      const detection: AgentDetection = { hostId, installed: agentsFromCommands(found), checkedAt };
      this.cache.set(hostId, { result: detection, at: now() });
      return detection;
    } catch (error) {
      // A failed check is not "nothing installed": it is not cached, and says why.
      return { hostId, installed: [], checkedAt, error: `没能检查 ${host.displayName} 上装了哪些 Agent：${error instanceof Error ? error.message : String(error)}` };
    }
  }
}
