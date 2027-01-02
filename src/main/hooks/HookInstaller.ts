import { realpath } from "node:fs/promises";
import { join } from "node:path";
import type { HostRecord, SessionKeeper } from "../../shared/contracts";
import { hostSessionKeeper, isLocalHost } from "../../shared/session-keeper";
import { withFileLock } from "../agent-hub/file-mutex";
import { currentLocalUser } from "../local-user";
import type { AgentHookStatus, HostHookStatus, HookTrustFailure } from "../../shared/hook-contracts";
import { remotePathPreamble } from "../remote-environment";
import type { RemoteCommandRunner } from "../remote";
import { MOSHI_ANTIGRAVITY_HOOK_KEY, addMoshiHooks, installedEvents, removeMoshiHooks, untrustedCodexEvents } from "./hook-config";
import { HOOK_RELATIVE_PATH, HOOK_SCRIPT, HOOK_SCRIPT_VERSION, HOOK_STATE_RELATIVE_DIR, hookEvents, type HookAgent } from "./hook-script";
import { MOSHI_HOME_RELATIVE } from "../../shared/moshi-paths";
import { CODEX_HASH_LOOKUP_SCRIPT, TRUST_EDIT_SCRIPT, codexHookEntries, codexLookupEntries } from "./codex-hook-trust";

const BEGIN = "__MOSHI_HOOK_PROBE_BEGIN__";
const END = "__MOSHI_HOOK_PROBE_END__";

// Prints $HOME, which agent directories exist, the installed script version,
// and base64 copies of the files Moshi edits. Read-only.
const PROBE_SCRIPT = String.raw`
printf '%s\n' '${BEGIN}'
printf 'home\t%s\n' "$HOME"
printf 'tmux\t%s\n' "$(tmux -V 2>/dev/null)"
[ -d "$HOME/.claude" ] && printf 'dir\tclaude\n'
[ -d "$HOME/.codex" ] && printf 'dir\tcodex\n'
if [ -d "$HOME/.gemini/config" ] || [ -d "$HOME/.gemini/antigravity-cli" ] || command -v agy >/dev/null 2>&1; then printf 'dir\tantigravity\n'; fi
moshi_codex_dir=$(CDPATH= cd "$HOME/.codex" 2>/dev/null && pwd -P)
[ -n "$moshi_codex_dir" ] && printf 'codex-path\t%s/hooks.json\n' "$moshi_codex_dir"
v=$(sed -n '2s/.*hook v\([0-9][0-9]*\).*/\1/p' "$HOME/${HOOK_RELATIVE_PATH}" 2>/dev/null)
[ -n "$v" ] && [ -x "$HOME/${HOOK_RELATIVE_PATH}" ] && printf 'script\t%s\n' "$v"
for f in .claude/settings.json .codex/hooks.json .codex/config.toml .gemini/config/hooks.json; do
  if [ -f "$HOME/$f" ]; then printf 'file\t%s\t' "$f"; base64 < "$HOME/$f" | tr -d '\n'; printf '\n'; fi
done
printf '%s\n' '${END}'
`;

// Writes stdin to $HOME/<relative path>, keeping a one-time backup of the
// original file next to it (<file>.moshi-backup).
// The new content goes to a temp file first and replaces the original with
// mv, so a dropped connection never leaves a half-written settings file.
// Symlinked files (dotfile repos) are written in place to keep the link.
const WRITE_SCRIPT = String.raw`
f="$HOME/$1"
mkdir -p "$(dirname "$f")" || exit 1
if [ -f "$f" ] && [ ! -e "$f.moshi-backup" ]; then cp -p "$f" "$f.moshi-backup" || exit 1; fi
if [ -L "$f" ]; then cat > "$f"; exit $?; fi
t="$f.moshi-tmp.$$"
if [ -f "$f" ]; then cp -p "$f" "$t" || exit 1; else (umask 077; : > "$t") || exit 1; fi
cat > "$t" && mv -f "$t" "$f" || { rm -f "$t"; exit 1; }
`;

const INSTALL_SCRIPT_SCRIPT = String.raw`
umask 077
mkdir -p "$HOME/$(dirname "$1")" "$HOME/${HOOK_STATE_RELATIVE_DIR}" || exit 1
cat > "$HOME/$1.tmp" && chmod 700 "$HOME/$1.tmp" && mv -f "$HOME/$1.tmp" "$HOME/$1"
`;

const REMOVE_SCRIPT_SCRIPT = String.raw`
rm -f "$HOME/${HOOK_RELATIVE_PATH}"
rm -rf "$HOME/${HOOK_STATE_RELATIVE_DIR}"
rmdir "$HOME/${MOSHI_HOME_RELATIVE.hooks}" "$HOME/${MOSHI_HOME_RELATIVE.root}" 2>/dev/null
exit 0
`;

const configPaths: Record<HookAgent, string> = {
  claude: ".claude/settings.json",
  codex: ".codex/hooks.json",
  antigravity: ".gemini/config/hooks.json",
};

interface Probe {
  home: string;
  hooksPath?: string;
  tmuxVersion?: string;
  dirs: Set<HookAgent>;
  scriptVersion?: number;
  files: Map<string, string>;
  trust?: Record<string, { trusted_hash?: string; enabled?: boolean }>;
  trustFailure?: HookTrustFailure;
  codexEnabled?: boolean;
}

export class HookInstaller {
  private readonly localUser: string | undefined;
  private readonly trustFailures = new Map<string, HookTrustFailure>();
  private readonly hashes = new Map<string, Map<string, string>>();
  private readonly onStatus?: (status: HostHookStatus) => void;

  /** `localUser`: the OS user this Mac's host record names (`isLocalHost`); defaults to Moshi's own. */
  constructor(private readonly runner: RemoteCommandRunner, options: { localUser?: string; onStatus?: (status: HostHookStatus) => void } = {}) {
    this.localUser = options.localUser ?? currentLocalUser();
    this.onStatus = options.onStatus;
  }

  async status(host: HostRecord): Promise<HostHookStatus> {
    const status = toStatus(host, await this.probe(host), hostSessionKeeper(host, this.localUser), this.hashes.get(host.id));
    this.onStatus?.(status);
    return status;
  }

  /** Installs the hook script and registers it for every agent present on the host. */
  async install(host: HostRecord): Promise<HostHookStatus> {
    const probe = await this.probe(host);
    if (!probe.trust && probe.trustFailure === "invalid-edit") return this.status(host);
    // A host whose sessions the Moshi daemon keeps reports state to the daemon, not to tmux.
    if (hostSessionKeeper(host, this.localUser) === "tmux" && !tmuxSupported(probe.tmuxVersion)) {
      throw new Error(`钩子需要 tmux 3.0 或更新版本，这台主机是 ${probe.tmuxVersion || "未安装 tmux"}。`);
    }
    if (probe.dirs.size === 0) throw new Error("这台主机上没有找到 Claude Code（~/.claude）、Codex（~/.codex）或 Antigravity（~/.gemini/config）。");
    // Validate both configurations before touching anything on the host.
    const updates = [...probe.dirs].map((agent) => {
      const path = configPaths[agent];
      try {
        return { path, before: probe.files.get(path), after: addMoshiHooks(probe.files.get(path), agent, probe.home) };
      } catch (error) {
        throw new Error(`~/${path} 无法解析，未做任何修改：${error instanceof Error ? error.message : String(error)}`);
      }
    });
    // A newer script from a newer Moshi on the same host is kept, never downgraded.
    if (!probe.scriptVersion || probe.scriptVersion <= HOOK_SCRIPT_VERSION) {
      await this.runner.run(host, ["sh", "-c", `${remotePathPreamble}; ${INSTALL_SCRIPT_SCRIPT}`, "sh", HOOK_RELATIVE_PATH], { stdin: HOOK_SCRIPT });
    }
    const codex = updates.find((update) => update.path === configPaths.codex);
    // Legacy spellings can move existing handlers. Settle positional approvals first;
    // a refusal must leave hooks in their old slots so the next attempt can map them.
    const migratingCodex = codex && installedEvents(codex.before, "codex", probe.home).length > 0;
    if (codex && migratingCodex) await this.approveCodex(host, probe, codex.before, codex.after);
    for (const update of updates) {
      if (update.path === configPaths.codex && migratingCodex && this.trustFailures.has(host.id)) continue;
      if (update.after !== update.before) await this.writeHomeFile(host, update.path, update.after);
    }
    if (codex && !migratingCodex) await this.approveCodex(host, probe, codex.before, codex.after);
    return this.status(host);
  }

  /**
   * Brings hooks installed earlier up to this Moshi's version: replaces an older script and adds the
   * events and newly supported agents detected on an already opted-in host. A host with no
   * Moshi script or no registered Moshi hooks is left alone. `updated` says whether anything on the host changed.
   */
  async update(host: HostRecord): Promise<HostHookStatus & { updated: boolean }> {
    const probe = await this.probe(host);
    const keeper = hostSessionKeeper(host, this.localUser);
    const unchanged = { ...toStatus(host, probe, keeper, this.hashes.get(host.id)), updated: false };
    this.onStatus?.(unchanged);
    if (!probe.trust && probe.trustFailure === "invalid-edit") return unchanged;
    if (!probe.scriptVersion) return unchanged;
    if (keeper === "tmux" && !tmuxSupported(probe.tmuxVersion)) return unchanged;
    if (![...probe.dirs].some((agent) => installedEvents(probe.files.get(configPaths[agent]), agent, probe.home).length > 0)) return unchanged;
    const updates = [...probe.dirs].flatMap((agent) => {
      const path = configPaths[agent];
      const before = probe.files.get(path);
      try {
        const after = addMoshiHooks(before, agent, probe.home);
        return after === before ? [] : [{ path, after }];
      } catch {
        // A file Moshi cannot parse is the user's to fix; the status still shows what is missing.
        return [];
      }
    });
    // A newer script from a newer Moshi on the same host is kept, never downgraded.
    const oldScript = probe.scriptVersion < HOOK_SCRIPT_VERSION;
    const codexBefore = probe.files.get(configPaths.codex);
    const hasCodex = probe.dirs.has("codex");
    if (oldScript) {
      await this.runner.run(host, ["sh", "-c", `${remotePathPreamble}; ${INSTALL_SCRIPT_SCRIPT}`, "sh", HOOK_RELATIVE_PATH], { stdin: HOOK_SCRIPT });
    }
    const trusted = hasCodex ? await this.approveCodex(host, probe, codexBefore, updates.find((update) => update.path === configPaths.codex)?.after ?? codexBefore) : false;
    const writableUpdates = updates.filter((update) => update.path !== configPaths.codex || !this.trustFailures.has(host.id));
    for (const update of writableUpdates) await this.writeHomeFile(host, update.path, update.after);
    if (!oldScript && !writableUpdates.length && !trusted && !hasCodex) return unchanged;
    return { ...(await this.status(host)), updated: oldScript || writableUpdates.length > 0 || trusted };
  }

  /** Removes Moshi's hook entries and script; ccmux and other hooks are left in place. */
  async uninstall(host: HostRecord): Promise<HostHookStatus> {
    const probe = await this.probe(host);
    // Validate both hook files and settle positional trust before removing the installed entries.
    // A failed cleanup keeps the original hooks identifiable so a later uninstall can retry.
    const updates = (["claude", "codex", "antigravity"] as const).map((agent) => {
      const path = configPaths[agent];
      const before = probe.files.get(path);
      try { return { agent, path, before, after: removeMoshiHooks(before, agent, probe.home) }; }
      catch { throw new Error(`~/${path} 无法解析，未做任何修改`); }
    });
    const codex = updates.find((update) => update.agent === "codex")!;
    // Without a TOML parser no retry can settle it either. The approvals left behind match no other
    // hook: at worst, Codex asks again about a hook that moved up.
    if (probe.trustFailure !== "parser-unavailable" && installedEvents(codex.before, "codex", probe.home).length) {
      await this.approveCodex(host, probe, codex.before, codex.after, false);
      if (this.trustFailures.has(host.id)) return this.status(host);
    }
    for (const { path, before, after } of updates) {
      if (after !== undefined && after !== before) await this.writeHomeFile(host, path, after);
    }
    await this.runner.run(host, ["sh", "-c", REMOVE_SCRIPT_SCRIPT]);
    const status = await this.status(host);
    return status;
  }

  private async trustCommand(host: HostRecord, script: string, input: unknown): Promise<unknown> {
    const result = await this.runner.run(host, ["sh", "-c", `${remotePathPreamble}; exec python3 -c "$1" "$HOME"`, "sh", script], { stdin: JSON.stringify(input), timeoutMs: 10_000 });
    if (result.exitCode !== 0) throw new Error("trust command failed");
    return JSON.parse(result.stdout);
  }

  private async approveCodex(host: HostRecord, probe: Probe, before: string | undefined, after: string | undefined, lookup = true): Promise<boolean> {
    if (!probe.trust && probe.trustFailure) { this.trustFailures.set(host.id, probe.trustFailure); return false; }
    try {
      const path = probe.hooksPath ?? `${probe.home}/${configPaths.codex}`;
      const entries = codexHookEntries(after, path, probe.home);
      if (lookup && entries.some((entry) => entry.own)) {
        try {
          const listed = await this.trustCommand(host, CODEX_HASH_LOOKUP_SCRIPT, codexLookupEntries(after, probe.home)) as { key: string; command: string; currentHash: string }[];
          for (const entry of entries.filter((entry) => entry.own)) {
            const label = entry.key.split(":").at(-3);
            const matches = listed.filter((item) => item.command === entry.command && item.key.split(":").at(-3) === label && /^sha256:[a-f0-9]{64}$/u.test(item.currentHash));
            if (matches.length && matches.every((item) => item.currentHash === matches[0].currentHash)) {
              entry.computedHash = entry.hash; entry.hash = matches[0].currentHash;
            }
          }
        } catch { /* Older/missing Codex: use the independently verified content derivation. */ }
      }
      this.hashes.set(host.id, new Map(entries.filter((entry) => entry.own).map((entry) => [entry.key, entry.hash])));
      const runTrustEdit = async () => this.trustCommand(host, TRUST_EDIT_SCRIPT, { before: codexHookEntries(before, path, probe.home), after: entries, sourcePaths: [path, `${probe.home}/${configPaths.codex}`], expected: probe.files.get(".codex/config.toml") ?? "" }) as Promise<{ ok: boolean; updated?: boolean; reason?: HookTrustFailure }>;
      const result = isLocalHost(host, this.localUser)
        ? await withFileLock(
            `local\0${await realpath(join(probe.home, ".codex", "config.toml")).catch(() => join(probe.home, ".codex", "config.toml"))}`,
            runTrustEdit,
          )
        : await runTrustEdit();
      if (!result.ok) { this.trustFailures.set(host.id, result.reason ?? "write-failed"); return false; }
      this.trustFailures.delete(host.id);
      return result.updated === true;
    } catch { this.trustFailures.set(host.id, "write-failed"); return false; }
  }

  private async writeHomeFile(host: HostRecord, relativePath: string, content: string): Promise<void> {
    await this.runner.run(host, ["sh", "-c", WRITE_SCRIPT, "sh", relativePath], { stdin: content });
  }

  private async probe(host: HostRecord): Promise<Probe> {
    const result = await this.runner.run(host, ["sh", "-c", `${remotePathPreamble}; ${PROBE_SCRIPT}`]);
    const probe = parseProbe(result.stdout);
    if (probe.dirs.has("codex")) {
      try {
        const inspected = await this.trustCommand(host, TRUST_EDIT_SCRIPT, { inspect: true }) as { ok: boolean; states?: Probe["trust"]; enabled?: boolean; reason?: HookTrustFailure };
        if (inspected.ok) { probe.trust = inspected.states; probe.codexEnabled = inspected.enabled; }
        else probe.trustFailure = inspected.reason ?? "unreadable-config";
      } catch { probe.trustFailure = "parser-unavailable"; }
      probe.trustFailure ??= this.trustFailures.get(host.id);
    }
    return probe;
  }
}

export function parseProbe(stdout: string): Probe {
  const begin = stdout.indexOf(BEGIN);
  const end = stdout.indexOf(END, begin);
  if (begin < 0 || end < 0) throw new Error("读取主机钩子状态失败");
  const probe: Probe = { home: "", dirs: new Set(), files: new Map() };
  for (const line of stdout.slice(begin + BEGIN.length, end).split("\n")) {
    const [kind, first, second] = line.replace(/\r$/u, "").split("\t");
    if (kind === "home") probe.home = first ?? "";
    else if (kind === "codex-path" && first?.startsWith("/")) probe.hooksPath = first;
    else if (kind === "tmux" && first) probe.tmuxVersion = first.trim();
    else if (kind === "dir" && (first === "claude" || first === "codex" || first === "antigravity")) probe.dirs.add(first);
    else if (kind === "script" && first) probe.scriptVersion = Number(first);
    else if (kind === "file" && first) probe.files.set(first, Buffer.from(second ?? "", "base64").toString("utf8"));
  }
  if (!probe.home.startsWith("/")) throw new Error("无法确定主机的用户目录");
  return probe;
}

function toStatus(host: Pick<HostRecord, "id">, probe: Probe, keeper: SessionKeeper, hashes?: Map<string, string>): HostHookStatus {
  const hostId = host.id;
  const agent = (name: HookAgent): AgentHookStatus => {
    const source = probe.files.get(configPaths[name]);
    const hooksPath = probe.hooksPath ?? `${probe.home}/${configPaths.codex}`;
    const events = installedEvents(source, name, probe.home);
    return {
      available: probe.dirs.has(name),
      installedEvents: events,
      complete: events.length === hookEvents[name].length,
      enabled: name === "codex"
        ? probe.codexEnabled
        : name === "antigravity"
          ? antigravityHooksEnabled(source)
          : claudeHooksEnabled(source),
      ...(name === "codex" ? { disabledEvents: disabledCodexEvents(source, hooksPath, probe.trust, probe.home) } : {}),
      untrustedEvents: name === "codex"
        ? untrustedCodexEvents(source, probe.trust, hooksPath, hashes, probe.home)
        : [],
      ...(name === "codex" && probe.dirs.has(name) && probe.trustFailure ? { trustFailure: probe.trustFailure } : {}),
    };
  };
  const scriptCurrent = (probe.scriptVersion ?? 0) >= HOOK_SCRIPT_VERSION;
  const tmuxOk = tmuxSupported(probe.tmuxVersion);
  const claude = agent("claude");
  const codex = agent("codex");
  const antigravity = agent("antigravity");
  return {
    hostId,
    ...(probe.scriptVersion ? { scriptVersion: probe.scriptVersion } : {}),
    scriptCurrent,
    expectedScriptVersion: HOOK_SCRIPT_VERSION,
    ...(probe.tmuxVersion ? { tmuxVersion: probe.tmuxVersion } : {}),
    tmuxSupported: tmuxOk,
    claude,
    codex,
    antigravity,
    // tmux is needed only where tmux keeps the sessions; the daemon keeps hook state itself.
    installed: (tmuxOk || keeper === "daemon") && scriptCurrent && [claude, codex, antigravity].some((status) => status.available && status.complete),
  };
}

function claudeHooksEnabled(source: string | undefined): boolean {
  try { return JSON.parse(source ?? "{}").disableAllHooks !== true; } catch { return false; }
}

function antigravityHooksEnabled(source: string | undefined): boolean {
  try {
    const entry = JSON.parse(source ?? "{}")[MOSHI_ANTIGRAVITY_HOOK_KEY];
    return !entry || typeof entry !== "object" || entry.enabled !== false;
  } catch {
    return false;
  }
}

/** Pane options (`set-option -p`) need tmux 3.0 or newer. */
export function tmuxSupported(version: string | undefined): boolean {
  const match = /(\d+)\.(\d+)/u.exec(version ?? "");
  return Boolean(match) && Number(match![1]) >= 3;
}


function disabledCodexEvents(source: string | undefined, path: string, trust: Probe["trust"], home: string): string[] {
  try { return codexHookEntries(source, path, home).filter((entry) => entry.own && trust?.[entry.key]?.enabled === false).map((entry) => entry.command.split(" ").at(-1)!); }
  catch { return []; }
}
