// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// After src/renderer/src/components/bots/BotComputerPicker.tsx, bot-create-hosts.ts and
// bot-create-host-rows.ts: the computer a Bot's work runs on. Orca's Bots live on a paired computer
// that runs its own Orca; Moshi drives every computer from this Mac, so a Bot's computer is this Mac or
// one of the ssh hosts it may use, and its Agent runs there over Moshi's ssh runner. A Bot without one
// works where its conversation's workspace is, as before.
//
// Where a Bot with a computer works: in the conversation's project when the project is on that
// computer, otherwise in a temporary workspace of its own there. So a group room can hold Bots on
// different machines, each working on its own.
import type { BotRecord, ConversationWorkspace } from "../../shared/bot-contracts";
import type { BotComputerBlock, BotComputerChoices, BotComputerPin, BotComputerRow } from "../../shared/bot-package";
import type { AgentDetection } from "../../shared/agent-launch-defaults";
import type { HostRecord } from "../../shared/contracts";
import { agentBackendLabel, coreHostId, type AgentBackendCapabilities } from "../../shared/execution-contracts";
import type { CoreDatabase } from "../core/database";
import type { RemoteCommandRunner } from "../remote";

export const THIS_MAC_LABEL = "本机";
/** Where a Bot's own temporary workspaces live on another host, under its home folder. */
export const REMOTE_WORKSPACE_ROOT = ".moshi/bot-workspaces";

/** Each Bot's chosen computer in the Core database; no row follows the workspace. */
export class BotComputerStore {
  constructor(private readonly core: CoreDatabase, private readonly now: () => Date = () => new Date()) {}

  get(botId: string): string | undefined {
    const row = this.core.db.prepare("SELECT host_id FROM bot_computers WHERE bot_id = ?").get(botId) as { host_id: string } | undefined;
    return row?.host_id;
  }

  all(): Array<{ botId: string; hostId: string }> {
    return (this.core.db.prepare("SELECT bot_id, host_id FROM bot_computers ORDER BY bot_id").all() as Array<{ bot_id: string; host_id: string }>).map((row) => ({ botId: row.bot_id, hostId: row.host_id }));
  }

  set(botId: string, hostId: string | null): void {
    if (hostId === null) {
      this.core.db.prepare("DELETE FROM bot_computers WHERE bot_id = ?").run(botId);
      return;
    }
    this.core.db.prepare(`
      INSERT INTO bot_computers (bot_id, host_id, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(bot_id) DO UPDATE SET host_id = excluded.host_id, updated_at = excluded.updated_at
    `).run(botId, hostId, this.now().toISOString());
  }
}

/** Where one Bot's work runs now: `own` when that is not the conversation's workspace but a workspace of its own; `pinned` when the Bot has a computer. */
export type BotPlace = { hostId: string; own: boolean; label: string; pinned?: boolean } | { blocked: string };

export interface BotComputersDeps {
  store: BotComputerStore;
  bot(botId: string): BotRecord | undefined;
  bots(): readonly BotRecord[];
  /** Every host this Mac knows. */
  hosts(): readonly HostRecord[];
  /** A host record that is this Mac: its commands run here, never over ssh (ssh can't read the login keychain). */
  runsHere(host: HostRecord): boolean;
  /** Runs commands on other hosts over ssh (for a Bot's own workspace there). */
  runner?: RemoteCommandRunner;
  /** Which catalog Agents a host has (cached by the detection service). */
  detect?(hostId: string, refresh?: boolean): Promise<AgentDetection>;
  /** The Agents Moshi can drive, with where each can run. */
  backends?(): ReadonlyArray<{ id: string; label: string; capabilities: Pick<AgentBackendCapabilities, "locations"> }>;
}

/** The Agents a Bot without a default runs on, first that can. */
const AUTO_AGENTS = ["claude", "codex"];

export class BotComputers {
  constructor(private readonly deps: BotComputersDeps) {}

  pinned(botId: string): string | undefined {
    return this.deps.store.get(botId);
  }

  /** Whether `bot` may use the host: its hosts when it lists any, every host when it lists none. */
  allowed(bot: Pick<BotRecord, "hostIds">, hostId: string): boolean {
    return hostId === coreHostId || !bot.hostIds?.length || bot.hostIds.includes(hostId);
  }

  label(hostId: string): string {
    if (hostId === coreHostId) return THIS_MAC_LABEL;
    return this.deps.hosts().find((host) => host.id === hostId)?.displayName ?? hostId;
  }

  /** The machine a host id names: this Mac for `moshi-core` and for a host record that is this Mac. */
  private machine(hostId: string): string {
    if (hostId === coreHostId) return coreHostId;
    const host = this.deps.hosts().find((candidate) => candidate.id === hostId);
    return host && this.deps.runsHere(host) ? coreHostId : hostId;
  }

  /**
   * Where `bot` works for a conversation with `workspace`, checked now (a host removed or no longer
   * allowed since it was picked blocks the work rather than moving it elsewhere).
   */
  place(bot: BotRecord, workspace: ConversationWorkspace): BotPlace {
    const pinned = this.pinned(bot.id);
    if (!pinned) return { hostId: workspace.hostId, own: false, label: this.label(workspace.hostId) };
    let effective = coreHostId;
    if (pinned !== coreHostId) {
      const host = this.deps.hosts().find((candidate) => candidate.id === pinned);
      if (!host) return { blocked: `${bot.name} 的电脑（${pinned}）已经不在主机列表里了，请在 Bot 设置里重新选一台电脑。` };
      if (!this.allowed(bot, pinned)) return { blocked: `${bot.name} 的电脑 ${host.displayName} 不在它可以用的主机里，请在 Bot 设置里重新选。` };
      effective = this.deps.runsHere(host) ? coreHostId : host.id;
    }
    // The project is on the Bot's computer: work there in it, reached the way that computer is (this
    // Mac directly even when the project names a host record that is this Mac).
    const same = this.machine(workspace.hostId) === effective;
    if (same) return { hostId: effective, own: false, label: this.label(effective), pinned: true };
    return { hostId: effective, own: true, label: this.label(effective), pinned: true };
  }

  /** Every Bot with a computer of its own, for a group room's line. */
  pins(): BotComputerPin[] {
    const bots = new Map(this.deps.bots().map((bot) => [bot.id, bot]));
    return this.deps.store.all().filter((pin) => bots.has(pin.botId)).map((pin) => ({ ...pin, label: this.label(pin.hostId) }));
  }

  /** Picks the computer (`null`: follow the workspace); a host must exist, be allowed and able to run the Bot's Agent. */
  set(botId: string, hostId: unknown): void {
    const bot = this.deps.bot(botId);
    if (!bot) throw new Error("Bot 不存在");
    if (hostId === null || hostId === undefined || hostId === "") { this.deps.store.set(bot.id, null); return; }
    if (typeof hostId !== "string" || hostId.length > 200) throw new Error("无效的电脑");
    if (hostId !== coreHostId) {
      const host = this.deps.hosts().find((candidate) => candidate.id === hostId);
      if (!host) throw new Error("找不到这台主机，请刷新后再试");
      if (!this.allowed(bot, hostId)) throw new Error(`${host.displayName} 不在 ${bot.name} 可以用的主机里`);
      const backend = bot.defaultAgent ? this.deps.backends?.().find((entry) => entry.id === bot.defaultAgent) : undefined;
      if (backend && !this.deps.runsHere(host) && !backend.capabilities.locations.includes("ssh")) throw new Error(`${backend.label} 只能在这台 Mac 上运行`);
    }
    this.deps.store.set(bot.id, hostId);
  }

  /**
   * The picker's rows: this Mac, then each host the Bot may use; ready ones first, the rest with why.
   * Without `check` no host is asked (a quick first answer while the check runs).
   */
  async choices(botId: string, refresh = false, check = true): Promise<BotComputerChoices> {
    const bot = this.deps.bot(botId);
    if (!bot) throw new Error("Bot 不存在");
    const current = this.pinned(bot.id) ?? null;
    const backend = bot.defaultAgent ? this.deps.backends?.().find((entry) => entry.id === bot.defaultAgent) : undefined;
    const agentLabel = bot.defaultAgent ? backend?.label ?? agentBackendLabel(bot.defaultAgent) : "自动（Claude Code、Codex）";
    const agentLabelEn = bot.defaultAgent ? agentLabel : "Auto (Claude Code, Codex)";
    const wanted = bot.defaultAgent ? [bot.defaultAgent] : AUTO_AGENTS;
    const hosts = this.deps.hosts().filter((host) => this.allowed(bot, host.id) || host.id === current);
    const rows: BotComputerRow[] = [{ hostId: coreHostId, label: THIS_MAC_LABEL, labelEn: "This Mac", group: "ready" }];
    const blocked = (row: Omit<BotComputerRow, "group">, block: BotComputerBlock, hint: string, hintEn: string): BotComputerRow => ({ ...row, group: "unavailable", blocked: block, hint, hintEn });
    rows.push(...await Promise.all(hosts.map(async (host): Promise<BotComputerRow> => {
      const row = { hostId: host.id, label: host.displayName, detail: `${host.username}@${host.address}${host.sshPort === 22 ? "" : `:${host.sshPort}`}` };
      if (!this.allowed(bot, host.id)) return blocked(row, "not-allowed", `${host.displayName} 不在 ${bot.name} 可以用的主机里`, `${host.displayName} is not allowed for ${bot.name}`);
      if (this.deps.runsHere(host)) return { ...row, group: "ready", isThisMac: true, hint: "就是这台 Mac：命令直接在本机运行", hintEn: "This Mac: commands run locally" };
      if (backend && !backend.capabilities.locations.includes("ssh")) return blocked(row, "local-only", `${agentLabel} 只能在这台 Mac 上运行`, `${agentLabelEn} can only run on this Mac`);
      if (!this.deps.detect) return { ...row, group: "ready" };
      if (!check) return { ...row, group: "ready", hint: "正在检查装了哪些 Agent…", hintEn: "Checking installed Agents…" };
      const detection = await this.deps.detect(host.id, refresh).catch((error: unknown) => ({ hostId: host.id, installed: [], checkedAt: "", error: error instanceof Error ? error.message : String(error) }) as AgentDetection);
      if (detection.error) return blocked(row, "offline", `连不上 ${host.displayName}，没能检查它装了哪些 Agent`, `Cannot reach ${host.displayName} to check installed Agents`);
      if (!wanted.some((id) => (detection.installed as readonly string[]).includes(id))) return blocked(row, "not-installed", `${host.displayName} 上没有装 ${agentLabel}`, `${agentLabelEn} is not installed on ${host.displayName}`);
      return { ...row, group: "ready" };
    })));
    return { botId: bot.id, current, agentLabel, agentLabelEn, rows: [...rows.filter((row) => row.group === "ready"), ...rows.filter((row) => row.group === "unavailable")] };
  }

  /**
   * A Bot's own temporary workspace on another host, made there when missing: `~/.moshi/bot-workspaces/<conversation>`.
   * The conversation id goes as an argument, never into the script, and the path that comes back is checked.
   */
  async remoteWorkspace(hostId: string, ownerId: string): Promise<string> {
    const host = this.deps.hosts().find((candidate) => candidate.id === hostId);
    if (!host) throw new Error("所选主机不存在，请刷新主机后重试");
    if (!this.deps.runner) throw new Error("这个版本不能在其他主机上建工作区");
    if (!/^[A-Za-z0-9_-]{1,120}$/u.test(ownerId)) throw new Error("无效的对话");
    const result = await this.deps.runner.run(host, ["sh", "-c", `umask 077; d="$HOME/${REMOTE_WORKSPACE_ROOT}/$1"; mkdir -p "$d" && cd "$d" && pwd -P`, "sh", ownerId], { timeoutMs: 20_000 });
    const path = result.stdout.trim().split("\n").at(-1)?.trim() ?? "";
    if (!path.startsWith("/") || /[\u0000-\u001f\u007f]/u.test(path) || !path.endsWith(`/${ownerId}`)) throw new Error(`没能在 ${host.displayName} 上建临时工作区`);
    return path;
  }

  /** Whether a host has a catalog Agent: undefined when that can't be told now (no check, or the check failed). */
  async installed(hostId: string, agentId: string): Promise<boolean | undefined> {
    if (!this.deps.detect) return undefined;
    const detection = await this.deps.detect(hostId).catch(() => undefined);
    if (!detection || detection.error) return undefined;
    return (detection.installed as readonly string[]).includes(agentId);
  }
}
