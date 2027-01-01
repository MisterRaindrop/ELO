// Which catalog Agent CLIs each host has: one short script per host, run on this Mac directly and
// on other hosts over ssh, cached until refreshed.
//
// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// After src/main/preflight/installed-agent-detection.ts and agent-command-detection.ts (probe every
// detection command and alias once, an agent counts when its command and its required commands are
// all found), src/main/ipc/command-path/agent-detection-shell-path.ts (the login shell's PATH, since
// an ssh or daemon PATH misses agents the user's shell has) and
// src/shared/shell/command-resolution/node-cli-command-resolution.ts (the usual install folders).
import { z } from "zod";
import { agentDetectionSchema } from "../../shared/model-catalog-cache";
import { CatalogCacheFile } from "../catalog-cache-file";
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
  cacheFile?: string;
  staleWhileRevalidate?: boolean;
  onUpdated?: (detection: AgentDetection) => void;
  onForgotten?: (hostId: string) => void;
}

const detectionCacheSchema = z.strictObject({
  version: z.literal(1),
  hosts: z.record(agentDetectionSchema.shape.hostId, z.strictObject({ result: agentDetectionSchema, at: z.number() })),
});

export class AgentDetectionService {
  private readonly cache = new Map<string, { result: AgentDetection; at: number }>();
  private readonly running = new Map<string, Promise<AgentDetection>>();
  private readonly disk: CatalogCacheFile<z.infer<typeof detectionCacheSchema>>;
  private loading?: Promise<void>;
  private restoring?: Map<string, number>;
  private readonly failed = new Set<string>();

  constructor(private readonly options: AgentDetectionOptions) {
    this.disk = new CatalogCacheFile(options.cacheFile, detectionCacheSchema);
  }

  private restore(): Promise<void> {
    const forgotten = this.restoring = new Map<string, number>();
    return this.disk.read().then((saved) => {
      if (!saved) return;
      for (const [id, entry] of Object.entries(saved.hosts)) {
        if (entry.result.hostId === id && !forgotten.has(id) && !this.cache.has(id)) this.cache.set(id, entry);
      }
    }).finally(() => { this.restoring = undefined; });
  }

  async warmup(hostId: string): Promise<void> {
    await this.detect(hostId).catch(() => undefined);
  }

  /** The picker and mobile RPC never join a CLI or SSH probe, even on a forced refresh. */
  snapshot(hostId: string, refresh = false): Promise<AgentDetection> {
    return this.read(hostId, refresh, true);
  }

  /** Mobile has no push channel. Also mark a usable stale result while a new check runs. */
  async mobileSnapshot(hostId: string, refresh = false): Promise<AgentDetection> {
    const result = await this.snapshot(hostId, refresh);
    return this.running.has(hostId) ? { ...result, pending: true } : result;
  }

  /** Callers that need an actual check (e.g. Bot execution) may wait for it. */
  async detect(hostId: string, refresh = false): Promise<AgentDetection> {
    const result = await this.read(hostId, refresh, false);
    // A host can be removed or repointed during an execution check. Bot callers
    // treat a successful empty result as proof the requested CLI is absent.
    return result.pending ? { hostId, installed: [], checkedAt: "", error: "主机信息已变更，请重新检测" } : result;
  }

  private async read(hostId: string, refresh: boolean, snapshot: boolean): Promise<AgentDetection> {
    if (this.options.cacheFile && (!this.loading || this.restoring)) {
      const loading = this.loading ??= this.restore();
      const restored = this.restoring;
      const version = restored?.get(hostId);
      await loading;
      if (version !== restored?.get(hostId)) return { hostId, installed: [], checkedAt: "", pending: true };
    }
    const cached = this.cache.get(hostId);
    const age = cached && (this.options.now ?? Date.now)() - cached.at;
    if (cached && !refresh && age !== undefined && age >= 0 && age < FRESH_MS) return structuredClone(cached.result);
    const pending = this.running.get(hostId) ?? this.start(hostId);
    if (snapshot || (cached && !refresh && this.options.staleWhileRevalidate)) {
      void pending.catch(() => undefined);
      return cached ? structuredClone(cached.result) : { hostId, installed: [], checkedAt: "", pending: true };
    }
    return structuredClone(await pending);
  }

  private start(hostId: string): Promise<AgentDetection> {
    const run: Promise<AgentDetection> = this.run(hostId).then(async (result): Promise<AgentDetection> => {
      if (this.running.get(hostId) !== run) return { hostId, installed: [], checkedAt: "", pending: true };
      if (result.error) {
        // Do not broadcast runner output, command arguments or connection details.
        if (this.cache.has(hostId)) this.failed.add(hostId);
        this.options.onUpdated?.({ hostId, installed: [], checkedAt: result.checkedAt, error: "未能检测这台主机上的 Agent" });
        return result;
      }
      const previous = this.cache.get(hostId)?.result;
      this.cache.set(hostId, { result, at: (this.options.now ?? Date.now)() });
      const saved = this.disk.write({ version: 1, hosts: Object.fromEntries(this.cache) });
      if (this.failed.delete(hostId) || JSON.stringify(previous?.installed) !== JSON.stringify(result.installed)) {
        this.options.onUpdated?.(structuredClone(result));
      }
      await saved;
      return this.running.get(hostId) === run ? result : { hostId, installed: [], checkedAt: "", pending: true };
    }).finally(() => {
      if (this.running.get(hostId) === run) this.running.delete(hostId);
    });
    this.running.set(hostId, run);
    return run;
  }

  /** A probe started against the old machine must not repopulate this host. */
  forget(hostId: string): void {
    this.cache.delete(hostId);
    this.failed.delete(hostId);
    this.running.delete(hostId);
    this.restoring?.set(hostId, (this.restoring.get(hostId) ?? 0) + 1);
    void this.disk.update((saved) => { delete saved.hosts[hostId]; });
    this.options.onForgotten?.(hostId);
  }

  private async run(hostId: string): Promise<AgentDetection> {
    const now = this.options.now ?? Date.now;
    const checkedAt = new Date(now()).toISOString();
    const host = await this.options.host(hostId).catch(() => undefined);
    if (!host) return { hostId, installed: [], checkedAt, error: "找不到这台主机" };
    const commands = detectionCommands().filter((name) => COMMAND_NAME.test(name));
    try {
      const result = await this.options.runner.run(host, ["sh", "-c", detectionScript, "sh", ...commands], { timeoutMs: 25_000 });
      if (result.exitCode !== 0) throw new Error("检测命令运行失败");
      const found = parseDetectionOutput(result.stdout);
      if (!found) throw new Error("检测输出不完整");
      return { hostId, installed: agentsFromCommands(found), checkedAt };
    } catch (error) {
      // A failed check is not "nothing installed": it is not cached, and says why.
      return { hostId, installed: [], checkedAt, error: `没能检查 ${host.displayName} 上装了哪些 Agent：${error instanceof Error ? error.message : String(error)}` };
    }
  }
}
