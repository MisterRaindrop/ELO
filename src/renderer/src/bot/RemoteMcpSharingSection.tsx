import { useEffect, useId, useState, type ReactNode } from "react";
import type { Language } from "../../../shared/contracts";
import type {
  AgentHubClientId,
  LocalMcpTargetStatus,
  LocalSkillAssetStatus,
  McpConfigInstallState,
  RemoteHostShareStatus,
  RemoteMcpProbeSummary,
  RemoteRelayState,
  SkillSyncState,
} from "../../../shared/settings/agent-hub-channels";
import { SettingsGroupCard, SettingsSwitchRowControl } from "../forms/orca-settings-controls";
import { SettingsIcon } from "../forms/settings-icons";
import { AgentGlyph } from "../shell/icons";

/*
 * The first half of this file is what the Agent-hub views share: tones, the status chip, the
 * running-aware button, the section heading and a few formatters. The overview matrix, the global
 * instructions section and the provisioning wizard import them from here; the settings page
 * imports all of those, so nothing here may import them back.
 */
export type Tone = "ok" | "info" | "warn" | "error" | "off";

export const RELAY_TONE: Record<RemoteRelayState, Tone> = {
  connected: "ok",
  connecting: "info",
  upgrade_required: "warn",
  error: "error",
  unsupported: "off",
  disabled: "off",
};

export const MCP_TONE: Record<McpConfigInstallState, Tone> = {
  installed: "ok",
  outdated: "info",
  other_profile: "warn",
  conflict: "warn",
  not_installed: "off",
  cli_missing: "off",
  parse_error: "error",
};

export const SKILL_TONE: Record<SkillSyncState, Tone> = {
  installed: "ok",
  update_available: "info",
  modified: "warn",
  conflict: "warn",
  not_installed: "off",
};

export const CHIP_TONE: Record<Tone, string> = {
  ok: " settings-chip--ok",
  info: " settings-chip--blue",
  warn: " settings-chip--warn",
  error: " settings-chip--error",
  off: "",
};

const HAN = /\p{Script=Han}/u;
const HOME_PREFIX = /^(?:\/Users\/[^/]+|\/home\/[^/]+|\/root|[A-Za-z]:\\Users\\[^\\]+)(?=[\\/]|$)/u;

/** Hub diagnostics carry no language tag, so the English page drops one written in Chinese rather than mix languages. */
export function readable(text: string | undefined, language: Language): string | undefined {
  const value = text?.trim();
  if (!value) return undefined;
  return language === "en" && HAN.test(value) ? undefined : value;
}

export function remotePlatform(probe: RemoteMcpProbeSummary): string {
  const os = probe.os === "Darwin" ? "macOS" : probe.os;
  return [os, probe.arch].filter(Boolean).join(" / ") || "—";
}

export function remoteUnsupportedReason(probe: RemoteMcpProbeSummary | undefined, language: Language): string | undefined {
  const reason = probe?.unsupportedReason;
  const message = readable(reason, language);
  if (message || !reason) return message;

  // Older probes described missing macOS binaries in Chinese even on an English desktop.
  const target = reason.match(/\bdarwin-(?:x64|arm64)\b/iu)?.[0];
  if (target) return `This build is missing the remote daemon for macOS (${target}).`;
  if (reason.includes("未包含远程 macOS 守护进程")) return "This build is missing the remote daemon for macOS (Darwin).";
}

/** `~/…`, with the middle of a long path folded; the full path stays in the tooltip. */
export function compactPath(path: string): string {
  const short = path.replace(HOME_PREFIX, "~");
  const parts = short.split("/");
  return short.length <= 44 || parts.length <= 4 ? short : `${parts[0]}/…/${parts.slice(-2).join("/")}`;
}

/** Formats internal `address:port:user` targetKey into familiar `user@address` / `user@address:port`. */
export function formatTargetKey(targetKey: string): string {
  const lastColon = targetKey.lastIndexOf(":");
  if (lastColon <= 0) return targetKey;
  const user = targetKey.slice(lastColon + 1);
  const hostPort = targetKey.slice(0, lastColon);
  const portColon = hostPort.lastIndexOf(":");
  if (portColon <= 0) return `${user}@${hostPort}`;
  const host = hostPort.slice(0, portColon);
  const port = hostPort.slice(portColon + 1);
  return port === "22" ? `${user}@${host}` : `${user}@${host}:${port}`;
}

export const CLIENT_LABEL: Record<AgentHubClientId, string> = { claude: "Claude Code", codex: "Codex", agy: "Antigravity" };

export function skillDisplayName(skill: Pick<LocalSkillAssetStatus, "name" | "nameEn" | "slug">, language: Language): string {
  return (language === "en" ? readable(skill.nameEn, language) : skill.name || skill.nameEn) || skill.slug;
}

export function skillDescription(skill: Pick<LocalSkillAssetStatus, "description" | "descriptionEn">, language: Language): string | undefined {
  return language === "en" ? readable(skill.descriptionEn, language) : skill.description || skill.descriptionEn || undefined;
}

/** A Skill written from a knowledge-base entry rather than shipped with Moshi: its body is somebody's text, not ours. */
export function isCustomSkill(skill: Pick<LocalSkillAssetStatus, "source">): boolean {
  return skill.source.kind === "kb-entry";
}

/** Chip with a status dot: the one status mark every Agent-hub list uses. */
export function StatusBadge({ tone, children }: { tone: Tone; children: ReactNode }): React.JSX.Element {
  return (
    <span className={`settings-chip${CHIP_TONE[tone]} agent-access-settings__badge`}>
      <i className="agent-access-settings__dot" data-tone={tone} aria-hidden="true" />
      {children}
    </span>
  );
}

/**
 * While its own action runs the button stays focusable (aria-disabled, not disabled), so the
 * keyboard keeps its place; every other action is really disabled until that one settles.
 */
export function RunButton({ label, ariaLabel, variant = "default", icon, title, describedBy, running = false, blocked = false, onClick }: {
  label: string;
  ariaLabel?: string;
  variant?: "default" | "primary" | "ghost" | "danger";
  icon?: ReactNode;
  title?: string;
  describedBy?: string;
  running?: boolean;
  blocked?: boolean;
  onClick(): void;
}): React.JSX.Element {
  return (
    <button
      type="button"
      className={`settings-button settings-button--small${variant === "default" ? "" : ` settings-button--${variant}`} agent-access-settings__action`}
      aria-label={ariaLabel}
      aria-describedby={describedBy}
      aria-busy={running || undefined}
      aria-disabled={running || undefined}
      data-running={running || undefined}
      disabled={blocked && !running}
      title={title}
      onClick={() => { if (!running) onClick(); }}
    >
      {running ? <span className="agent-access-settings__spinner" aria-hidden="true" /> : null}
      <span className="agent-access-settings__action-label">{icon}{label}</span>
    </button>
  );
}

/** One of the page's four areas: its name, what it covers, and the one action that belongs to all of it. */
export function SectionHead({ id, title, description, action }: {
  id: string;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
}): React.JSX.Element {
  return (
    <header className="agent-access-settings__section-head">
      <div className="agent-access-settings__section-copy">
        <h2 id={id}>{title}</h2>
        {description ? <p>{description}</p> : null}
      </div>
      {action ? <div className="agent-access-settings__section-actions">{action}</div> : null}
    </header>
  );
}

const zh = {
  title: "远程服务器知识库共享",
  desc: "经现有 SSH 后台通道直连本机知识库：零公网端口、零远端明文令牌、Mac 重连自动恢复。远程默认仅暴露知识库工具，绝不开放终端屏幕与全局聊天记录。",
  empty: "在「远程主机 › SSH 主机」添加远程主机后，可在此一键开启知识库共享。",
  keeperTmux: "tmux 独立中继",
  keeperRust: "Rust 后台",
  keeperNode: "Node 后台",
  keeperDaemon: "后台模式",
  offlineTag: "主机离线",
  summaryReadOnly: "只读",
  summaryReadWrite: "受限写",
  summaryCliProgress: (connected: number, total: number) => `${connected}/${total} CLI 已接入`,
  relayState: {
    disabled: "未开启",
    connecting: "连接中",
    connected: "已连通",
    upgrade_required: "需升级后台",
    unsupported: "暂不支持",
    error: "通道异常",
  } satisfies Record<RemoteRelayState, string>,
  relayEnabledIdle: "已开启 · 待连中继",
  reconnect: "重连中继",
  enable: "开启共享",
  upgradeEnable: "升级并开启",
  disable: "停用",
  probe: "检查环境",
  reprobe: "重新检查",
  duplicateWarn: (other: string) => `另一条指向同一账号的主机「${other}」已开启共享，请先停用那一条以免重复注册。`,
  upgradeWarn: "检测到旧版远程后台进程不支持反向 MCP。点击「升级并开启」将并行部署新版 Rust 后台，不会中断运行中的终端。",
  offlineEnabledHint: "这台主机当前未连接 SSH。连上后会自动恢复知识库通道。",
  offlineDisabledHint: "主机当前离线，请先连接 SSH 后再检查环境或开启共享。",
  relayErrorFallback: "远程知识库通道连接失败，请确认主机 SSH 在线后重试。",
  unsupportedFallback: "这台主机当前不支持远程知识库中继（仅支持 Linux / macOS x64 与 arm64）。",
  probeTitle: "环境预检",
  probeEmpty: "尚未检查，点击「检查环境」只读探测远程架构与已安装的 CLI（不写入任何文件）。",
  probeNoCli: "未检测到 Claude Code、Codex 或 Antigravity",
  cliTitle: "远端 CLI 接入（零明文令牌）",
  cliHint: "将固定路径 ~/.moshi/bin/moshi-mcp-stdio 写入远端配置，重启远端 Claude Code / Codex / Antigravity 后生效。",
  cliEnableFirst: "请先在上方开启知识库共享，再写入远端 CLI 配置。",
  cliEmptyNotChecked: "点击「开启共享」或「检查环境」后，将自动识别远端 Claude Code、Codex 与 Antigravity 配置文件。",
  cliEmptyNoneFound: "这台服务器上尚未检测到 Claude Code、Codex 或 Antigravity，安装后点击「重新检查」。",
  policyTitle: "远程权限边界（kb-remote）",
  allowWrite: "允许远程提交经验草稿与交接文档",
  allowWriteHint: "默认只读。打开后仅放行带正文的经验草稿与交接文档保存，绝不开放跨主机工作总结或全局会话工具。",
  allowCrossHostRaw: "允许跨主机读取原始会话",
  allowCrossHostRawHint: "默认关闭：已审核的知识层跨主机共享，原始层会话原文与交接文档仅限各自所属主机访问。",
  policyOfflineNote: "主机离线期间保存的权限更改，将在 SSH 重连后自动生效。",
  mcpState: {
    installed: "已接入",
    outdated: "可升级",
    other_profile: "已绑定其他配置",
    conflict: "配置冲突",
    not_installed: "未接入",
    cli_missing: "未检测到 CLI",
    parse_error: "配置解析失败",
  } satisfies Record<McpConfigInstallState, string>,
  noteOutdated: "检测到旧版接入配置，升级后切换为固定私有 stdio 垫片。",
  noteOtherProfile: (profile: string) => `当前绑定到另一个 ELO 配置「${profile}」，确认后才会改绑。`,
  noteOtherProfileUnknown: "当前绑定到另一个 ELO 配置，确认后才会改绑。",
  noteConflict: "已存在非 ELO 写入的同名 moshi 配置，ELO 不会自动覆盖。",
  noteCliMissing: (command: string) => `未检测到 ${command} 命令，安装后点击「重新检查」。`,
  noteParseError: "配置文件无法解析，ELO 未做修改，请修正语法后重新检查。",
  installCli: "写入配置",
  upgradeCli: "升级配置",
  removeCli: "撤回配置",
  reviewCli: "查看并覆盖…",
  clientLabel: { claude: "Claude Code", codex: "Codex", agy: "Antigravity" } satisfies Record<AgentHubClientId, string>,
  toggleDetails: "展开或收起主机详情",
  provision: "装配向导…",
  skillsTitle: "远端 Skills",
  skillsHint: "经校验的压缩包传到这台主机的 ~/.agents/skills/，并软链到 ~/.claude/skills/ 与 ~/.gemini/config/skills/；不会覆盖远端手工改过的同名目录。",
  skillsNotChecked: "点击上方的「检查环境」或「装配向导…」后，这里会列出可以同步到这台主机的 Skills。",
  skillsNone: "暂无可以同步到远程主机的 Skill。",
  skillsSharingOff: "这台主机还没有开启知识库共享：Skill 可以先同步，开启共享后 Agent 才调得到知识库工具。",
  syncBuiltin: "同步内置 Skills",
  syncBuiltinIdle: "没有需要同步的内置 Skill",
  skillState: {
    installed: "已同步",
    update_available: "可更新",
    modified: "已修改",
    conflict: "冲突",
    not_installed: "未安装",
  } satisfies Record<SkillSyncState, string>,
  customSkill: "自定义 Skill",
  needsWrite: "需写权限",
  needsWriteHint: "这个 Skill 要用到写工具，需要先打开下方的「允许远程提交经验草稿与交接文档」。",
  installSkill: "安装",
  upgradeSkill: "升级",
  overwriteSkill: "覆盖…",
  uninstallSkill: "卸载",
  noteCustomSkill: "来自知识库条目，不是 ELO 内置内容。分发前会请你核对正文并单独确认。",
  noteSkillModified: "远端的这个 Skill 被手工改过，同步时会跳过它。",
  noteSkillConflict: "远端已有同名目录，且不是 ELO 安装的。为保护内容，ELO 不会覆盖；改名或移走后再同步。",
  protectedSkill: "为保护远端已有的目录，ELO 不会覆盖它",
  provenanceRemote: (host: string) => `由远程主机「${host}」提交`,
  provenanceBy: (label: string) => `由 ${label} 提交`,
  reviewWarn: "这个 Skill 来自知识库条目，不是 ELO 内置内容。分发后，那台主机上的 Agent 会把它的正文当作指令执行，请先确认下面的内容里没有你不认可的指令。",
  reviewRemote: (host: string) => `它最初由远程主机「${host}」上的 Agent 提交。分发到其他主机前请格外留意。`,
  reviewBy: (label: string) => `提交者：${label}`,
  reviewSource: "来源条目",
  reviewPreview: "正文预览（开头部分）",
  reviewNoPreview: "没有可预览的正文。请先在知识库里核对这个 Skill，再决定是否分发。",
};

type RemoteCopy = typeof zh;

const en: RemoteCopy = {
  title: "Remote server knowledge sharing",
  desc: "Connects remote Agents to this Mac’s knowledge base over your existing SSH channel—with no public ports, no plaintext tokens on the server, and automatic recovery after this Mac goes offline. Remote hosts only see knowledge-base tools, never terminal screens or session transcripts.",
  empty: "Add a remote host in Remote hosts › SSH hosts to enable one-click knowledge-base sharing here.",
  keeperTmux: "tmux relay",
  keeperRust: "Rust daemon",
  keeperNode: "Node daemon",
  keeperDaemon: "Daemon",
  offlineTag: "Offline",
  summaryReadOnly: "Read-only",
  summaryReadWrite: "Limited write",
  summaryCliProgress: (connected, total) => `${connected}/${total} CLIs connected`,
  relayState: {
    disabled: "Off",
    connecting: "Connecting",
    connected: "Connected",
    upgrade_required: "Upgrade needed",
    unsupported: "Unsupported",
    error: "Channel error",
  },
  relayEnabledIdle: "Enabled · Relay idle",
  reconnect: "Reconnect relay",
  enable: "Enable sharing",
  upgradeEnable: "Upgrade & enable",
  disable: "Disable",
  probe: "Check environment",
  reprobe: "Re-check",
  duplicateWarn: (other) => `Another host record (“${other}”) targeting the same SSH account already has sharing enabled. Disable it first to avoid duplicate registration.`,
  upgradeWarn: "An older remote daemon does not support reverse MCP yet. Choose Upgrade & enable to deploy the new Rust daemon alongside it without interrupting running terminals.",
  offlineEnabledHint: "This host is currently disconnected. The knowledge channel recovers automatically once SSH reconnects.",
  offlineDisabledHint: "Connect this host over SSH before checking the environment or enabling sharing.",
  relayErrorFallback: "Could not connect the remote knowledge channel. Verify SSH connectivity and try again.",
  unsupportedFallback: "Remote knowledge relay is not supported on this host (requires Linux or macOS on x64 or arm64).",
  probeTitle: "Environment",
  probeEmpty: "Not checked yet. Run Check environment for a read-only inspection (writes nothing).",
  probeNoCli: "No Claude Code, Codex, or Antigravity found",
  cliTitle: "Remote CLI setup (zero plaintext token)",
  cliHint: "Writes ~/.moshi/bin/moshi-mcp-stdio into the server’s global config. Restart remote Claude Code / Codex / Antigravity to pick it up.",
  cliEnableFirst: "Enable knowledge sharing above before writing remote CLI configs.",
  cliEmptyNotChecked: "Enable sharing or run Check environment to inspect remote Claude Code, Codex, and Antigravity configs.",
  cliEmptyNoneFound: "No Claude Code, Codex, or Antigravity was found on this server. Install one, then choose Re-check.",
  policyTitle: "Remote permission scope (kb-remote)",
  allowWrite: "Allow proposing drafts & saving handoff docs",
  allowWriteHint: "Read-only by default. When on, allows only explicit-body experience drafts and handoff doc saves—never cross-host reports or global session tools.",
  allowCrossHostRaw: "Allow reading raw sessions from other hosts",
  allowCrossHostRawHint: "Off by default: approved knowledge entries are shared across hosts, while raw session transcripts and handoff docs stay isolated to their own host.",
  policyOfflineNote: "Permission changes saved while offline apply automatically when SSH reconnects.",
  mcpState: {
    installed: "Connected",
    outdated: "Upgrade available",
    other_profile: "Bound to another profile",
    conflict: "Config conflict",
    not_installed: "Not connected",
    cli_missing: "CLI not found",
    parse_error: "Config unreadable",
  },
  noteOutdated: "Older config detected. Upgrading switches to the private managed stdio shim.",
  noteOtherProfile: (profile) => `Currently bound to another ELO profile (“${profile}”). Confirm to rebind.`,
  noteOtherProfileUnknown: "Currently bound to another ELO profile. Confirm to rebind.",
  noteConflict: "An existing moshi entry was not written by ELO and will not be overwritten automatically.",
  noteCliMissing: (command) => `The ${command} command was not found on this server. Install it, then choose Re-check.`,
  noteParseError: "Config file could not be parsed and was left untouched. Fix its syntax, then choose Re-check.",
  installCli: "Install config",
  upgradeCli: "Upgrade",
  removeCli: "Remove",
  reviewCli: "Review & overwrite…",
  clientLabel: { claude: "Claude Code", codex: "Codex", agy: "Antigravity" },
  toggleDetails: "Toggle host details",
  provision: "Provision…",
  skillsTitle: "Remote Skills",
  skillsHint: "Sent as a verified archive into ~/.agents/skills/ on this host and symlinked into ~/.claude/skills/ and ~/.gemini/config/skills/. Same-named folders edited on the server are never overwritten.",
  skillsNotChecked: "Run Check environment or Provision… above to list the Skills that can be synced to this host.",
  skillsNone: "No Skills can be synced to remote hosts yet.",
  skillsSharingOff: "Knowledge sharing is off for this host. Skills can be synced now, but Agents only reach the knowledge-base tools once sharing is on.",
  syncBuiltin: "Sync built-in",
  syncBuiltinIdle: "No built-in Skill is waiting to be synced",
  skillState: {
    installed: "Synced",
    update_available: "Update available",
    modified: "Modified",
    conflict: "Conflict",
    not_installed: "Not installed",
  },
  customSkill: "Custom Skill",
  needsWrite: "Needs write access",
  needsWriteHint: "This Skill uses write tools. Turn on “Allow proposing drafts & saving handoff docs” below first.",
  installSkill: "Install",
  upgradeSkill: "Upgrade",
  overwriteSkill: "Overwrite…",
  uninstallSkill: "Uninstall",
  noteCustomSkill: "Written from a knowledge-base entry, not shipped with ELO. Distributing it asks you to review its body and confirm separately.",
  noteSkillModified: "This Skill was edited on the server, so syncing skips it.",
  noteSkillConflict: "A folder with this name already exists on the server and was not installed by ELO. To protect it, ELO will not overwrite it. Rename or move it, then sync again.",
  protectedSkill: "ELO will not overwrite the existing folder on the server",
  provenanceRemote: (host) => `Proposed from remote host “${host}”`,
  provenanceBy: (label) => `Proposed by ${label}`,
  reviewWarn: "This Skill was written from a knowledge-base entry and is not shipped with ELO. Once distributed, Agents on that host follow its body as instructions, so check that nothing below is an instruction you would not give.",
  reviewRemote: (host) => `It was first proposed by an Agent on remote host “${host}”. Take extra care before sending it to other hosts.`,
  reviewBy: (label) => `Proposed by ${label}`,
  reviewSource: "Source entry",
  reviewPreview: "Body preview (beginning)",
  reviewNoPreview: "No body preview is available. Review this Skill in the knowledge base before distributing it.",
};

const copy: Record<Language, RemoteCopy> = { "zh-CN": zh, en };

/** The state and source wording for remote hosts, for the sibling views that list the same things. */
export const remoteSharingCopy = copy;

/** How Moshi reaches a host: a relay beside tmux, or the daemon that already keeps its sessions. */
export function keeperLabel(host: Pick<RemoteHostShareStatus, "sessionKeeper" | "engine">, language: Language): string {
  const t = copy[language];
  if (host.sessionKeeper === "tmux") return t.keeperTmux;
  return host.engine === "rust" ? t.keeperRust : host.engine === "node" ? t.keeperNode : t.keeperDaemon;
}

export interface SkillProvenance {
  /** Proposed by an Agent on a remote host: the case to look at twice before it spreads to other hosts. */
  remote: boolean;
  text: string;
}

/** `remote:<hostId>` is written by the Mac when a remote Agent proposed the entry; anything else is the caller's own label. */
export function skillProvenance(
  proposedBy: string | undefined,
  hosts: ReadonlyArray<Pick<RemoteHostShareStatus, "hostId" | "hostName">>,
  language: Language,
): SkillProvenance | undefined {
  const value = proposedBy?.trim();
  if (!value) return undefined;
  const t = copy[language];
  if (value.startsWith("remote:")) {
    const hostId = value.slice("remote:".length);
    return { remote: true, text: t.provenanceRemote(hosts.find((host) => host.hostId === hostId)?.hostName ?? hostId) };
  }
  const label = readable(value, language);
  return label ? { remote: false, text: t.provenanceBy(label) } : undefined;
}

/**
 * What a custom Skill would put in front of another host's Agents, shown before it is sent there:
 * where it came from and the start of its body. The body is shown as written, whatever its
 * language, because it is the thing being approved.
 */
export function CustomSkillReview({ skill, snippet, hosts, language }: {
  skill: LocalSkillAssetStatus;
  /** A fresher preview than the one in the snapshot, when the hub sent one along with its question. */
  snippet?: string;
  hosts: ReadonlyArray<Pick<RemoteHostShareStatus, "hostId" | "hostName">>;
  language: Language;
}): React.JSX.Element {
  const t = copy[language];
  const captionId = useId();
  const body = (snippet ?? skill.previewSnippet)?.trim();
  const proposedBy = skill.proposedBy?.trim();
  const remoteHostId = proposedBy?.startsWith("remote:") ? proposedBy.slice("remote:".length) : undefined;
  const proposer = remoteHostId === undefined ? readable(proposedBy, language) : undefined;
  const entryId = skill.source.kind === "kb-entry" ? readable(skill.source.entryId, language) : undefined;
  return (
    <div className="agent-access-settings__review">
      <p>{t.reviewWarn}</p>
      {remoteHostId !== undefined ? (
        <p className="agent-access-settings__row-note" data-tone="warn">
          {t.reviewRemote(hosts.find((host) => host.hostId === remoteHostId)?.hostName ?? remoteHostId)}
        </p>
      ) : proposer ? (
        <p className="agent-access-settings__row-note" data-tone="off">{t.reviewBy(proposer)}</p>
      ) : null}
      {entryId ? (
        <p className="agent-access-settings__row-entry"><span>{t.reviewSource}</span><code>{entryId}</code></p>
      ) : null}
      <figure className="agent-access-settings__pane">
        <figcaption id={captionId}>{t.reviewPreview}</figcaption>
        {body ? (
          <pre role="region" aria-labelledby={captionId} tabIndex={0}>{body}</pre>
        ) : (
          <p className="agent-access-settings__row-note" data-tone="warn">{t.reviewNoPreview}</p>
        )}
      </figure>
    </div>
  );
}

/** What 同步内置 Skills would act on: Moshi's own Skills that this host may use and does not have current. */
export function pendingBuiltinSkills(skills: readonly LocalSkillAssetStatus[] | undefined): LocalSkillAssetStatus[] {
  return (skills ?? []).filter((skill) =>
    skill.remoteSupported
    && !isCustomSkill(skill)
    && !skill.needsWritePermission
    && (skill.state === "not_installed" || skill.state === "update_available"));
}

export interface RemoteMcpSharingSectionProps {
  hosts: readonly RemoteHostShareStatus[];
  language: Language;
  running: string | undefined;
  busy: boolean;
  noticeAt: (scope: string) => ReactNode;
  onProbe: (host: RemoteHostShareStatus) => void;
  onEnable: (host: RemoteHostShareStatus) => void;
  onDisable: (host: RemoteHostShareStatus) => void;
  onReconnect?: (host: RemoteHostShareStatus) => void;
  onUpdatePolicy: (host: RemoteHostShareStatus, patch: { allowWrite?: boolean; allowCrossHostRaw?: boolean }) => void;
  onInstallCli: (host: RemoteHostShareStatus, target: LocalMcpTargetStatus) => void;
  onRemoveCli: (host: RemoteHostShareStatus, target: LocalMcpTargetStatus) => void;
  onReviewCli: (host: RemoteHostShareStatus, target: LocalMcpTargetStatus) => void;
  /** Opens the three-step provisioning wizard for this host. */
  onProvision: (host: RemoteHostShareStatus) => void;
  onSyncSkills: (host: RemoteHostShareStatus) => void;
  /** Install or upgrade. A custom Skill is confirmed by the page before anything is sent. */
  onInstallSkill: (host: RemoteHostShareStatus, skill: LocalSkillAssetStatus) => void;
  /** Replace a Skill that was edited on the server; always confirmed first. */
  onOverwriteSkill: (host: RemoteHostShareStatus, skill: LocalSkillAssetStatus) => void;
  onRemoveSkill: (host: RemoteHostShareStatus, skill: LocalSkillAssetStatus) => void;
}

export function RemoteMcpSharingSection(props: RemoteMcpSharingSectionProps): React.JSX.Element {
  const { hosts, language } = props;
  const t = copy[language];
  return (
    <SettingsGroupCard title={t.title} description={t.desc}>
      {hosts.length === 0 ? (
        <p className="agent-access-settings__empty">{t.empty}</p>
      ) : (
        <ul className="agent-access-settings__rows">
          {hosts.map((host) => (
            <RemoteHostRow
              key={host.hostId}
              host={host}
              t={t}
              defaultExpanded={
                host.relayState === "upgrade_required"
                || (hosts.length === 1 && host.enabled)
              }
              {...props}
            />
          ))}
        </ul>
      )}
    </SettingsGroupCard>
  );
}

function RemoteHostRow({
  host,
  hosts,
  t,
  language,
  defaultExpanded,
  running,
  busy,
  noticeAt,
  onProbe,
  onEnable,
  onDisable,
  onReconnect,
  onUpdatePolicy,
  onInstallCli,
  onRemoveCli,
  onReviewCli,
  onProvision,
  onSyncSkills,
  onInstallSkill,
  onOverwriteSkill,
  onRemoveSkill,
}: RemoteMcpSharingSectionProps & {
  host: RemoteHostShareStatus;
  t: RemoteCopy;
  defaultExpanded: boolean;
}): React.JSX.Element {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const panelId = useId();
  const primaryNoteId = useId();

  useEffect(() => {
    if (host.relayState === "upgrade_required") setExpanded(true);
  }, [host.relayState]);

  const hostScope = `remote:${host.hostId}`;
  const enableKey = `remote-enable:${host.hostId}`;
  const disableKey = `remote-disable:${host.hostId}`;
  const reconnectKey = `remote-reconnect:${host.hostId}`;
  const probeKey = `remote-probe:${host.hostId}`;

  const skillsKey = `remote-skills:${host.hostId}`;
  const eligibleSkills = host.skills?.filter((skill) => skill.remoteSupported);
  const canSyncSkills = host.connected && pendingBuiltinSkills(host.skills).length > 0;

  const enabledIdle = host.enabled && host.connected && host.relayState === "disabled";
  const tone: Tone = enabledIdle ? "info" : RELAY_TONE[host.relayState];
  const relayBadgeLabel = enabledIdle ? t.relayEnabledIdle : t.relayState[host.relayState];
  const primaryRunning = running === enableKey || running === disableKey;
  const reconnectRunning = running === reconnectKey;
  const probeRunning = running === probeKey;
  const duplicateBlocked = !host.enabled && Boolean(host.duplicateTargetHostName);
  const unsupported = host.relayState === "unsupported" || host.probe?.supported === false;
  const relayError = host.relayState === "error"
    ? (readable(host.relayError, language) ?? t.relayErrorFallback)
    : readable(host.relayError, language);
  const unsupportedReason = unsupported
    ? (remoteUnsupportedReason(host.probe, language) ?? t.unsupportedFallback)
    : undefined;

  const detectedTargets = host.mcpTargets.filter((target) => target.state !== "cli_missing");
  const connectedTargets = detectedTargets.filter((target) => target.state === "installed");
  const summaryParts = [
    formatTargetKey(host.targetKey),
    ...(host.enabled ? [host.policy.allowWrite ? t.summaryReadWrite : t.summaryReadOnly] : []),
    ...(detectedTargets.length > 0 ? [t.summaryCliProgress(connectedTargets.length, detectedTargets.length)] : []),
  ];

  const detectedClis = host.probe
    ? [
        host.probe.claudeDetected ? "Claude Code" : null,
        host.probe.codexDetected ? "Codex" : null,
        host.probe.agyDetected ? "Antigravity" : null,
      ].filter(Boolean)
    : [];

  const offlineDisabledNote = !host.enabled && !host.connected ? t.offlineDisabledHint : undefined;
  const primaryHint = host.duplicateTargetHostName
    ? t.duplicateWarn(host.duplicateTargetHostName)
    : unsupportedReason ?? offlineDisabledNote;

  const primaryLabel = host.enabled
    ? t.disable
    : host.relayState === "upgrade_required"
      ? t.upgradeEnable
      : t.enable;

  return (
    <li className="agent-access-settings__row agent-access-settings__row--remote" data-state={host.relayState}>
      <div className="agent-access-settings__row-main">
        <div className="agent-access-settings__row-title">
          <button
            type="button"
            className="agent-access-settings__twist"
            aria-expanded={expanded}
            aria-controls={panelId}
            title={t.toggleDetails}
            onClick={() => setExpanded((open) => !open)}
          >
            <span className={`orca-disclosure__chevron${expanded ? " orca-disclosure__chevron--open" : ""}`} aria-hidden="true">▶</span>
            <strong>{host.hostName}</strong>
          </button>
          <span className="settings-chip">{keeperLabel(host, language)}</span>
          {!host.connected ? <span className="settings-chip">{t.offlineTag}</span> : null}
        </div>
        <div className="agent-access-settings__row-body">
          <span className="agent-access-settings__path" title={host.targetKey}>
            {summaryParts.join(" · ")}
          </span>
          {host.duplicateTargetHostName ? (
            <p className="agent-access-settings__row-note" id={primaryNoteId} data-tone="warn">
              {t.duplicateWarn(host.duplicateTargetHostName)}
            </p>
          ) : null}
          {host.relayState === "upgrade_required" ? (
            <p className="agent-access-settings__row-note" data-tone="warn">{t.upgradeWarn}</p>
          ) : null}
          {host.enabled && !host.connected ? (
            <p className="agent-access-settings__row-note" data-tone="off">{t.offlineEnabledHint}</p>
          ) : null}
          {!host.enabled && !host.connected && !host.duplicateTargetHostName ? (
            <p className="agent-access-settings__row-note" id={primaryNoteId} data-tone="off">{t.offlineDisabledHint}</p>
          ) : null}
          {unsupportedReason ? (
            <p className="agent-access-settings__row-note" id={!host.duplicateTargetHostName && host.connected ? primaryNoteId : undefined} data-tone="off">
              {unsupportedReason}
            </p>
          ) : null}
          {relayError ? (
            <p className="agent-access-settings__row-note" data-tone="error">{relayError}</p>
          ) : null}
          {noticeAt(hostScope)}
        </div>
      </div>

      <span className={`settings-chip${CHIP_TONE[tone]} agent-access-settings__badge`}>
        <i className="agent-access-settings__dot" data-tone={tone} aria-hidden="true" />
        {relayBadgeLabel}
      </span>
      <button
        type="button"
        className={`settings-button settings-button--small${host.enabled ? " settings-button--ghost" : host.connected && !duplicateBlocked && !unsupported ? " settings-button--primary" : ""} agent-access-settings__action`}
        aria-label={`${primaryLabel} · ${host.hostName}`}
        aria-busy={primaryRunning || undefined}
        aria-disabled={primaryRunning || undefined}
        aria-describedby={primaryHint ? primaryNoteId : undefined}
        title={primaryHint}
        data-running={primaryRunning || undefined}
        disabled={
          (busy && !primaryRunning)
          || (!host.enabled && (!host.connected || duplicateBlocked || unsupported))
        }
        onClick={() => {
          if (primaryRunning) return;
          if (host.enabled) onDisable(host);
          else {
            setExpanded(true);
            onEnable(host);
          }
        }}
      >
        {primaryRunning ? <span className="agent-access-settings__spinner" aria-hidden="true" /> : null}
        <span className="agent-access-settings__action-label">{primaryLabel}</span>
      </button>

      {expanded ? (
        <div className="agent-access-settings__remote-panel" id={panelId}>
          {/* 1. Compact Environment Bar */}
          <div className="agent-access-settings__remote-env">
            <div className="agent-access-settings__remote-env-copy">
              <strong>{t.probeTitle}</strong>
              {host.probe ? (
                <span className="agent-access-settings__remote-env-meta">
                  <code>{remotePlatform(host.probe)}</code>
                  {host.probe.daemonEngine ? (
                    <code>{host.probe.daemonEngine === "rust" ? t.keeperRust : t.keeperNode}</code>
                  ) : null}
                  <span>{detectedClis.length ? detectedClis.join(", ") : t.probeNoCli}</span>
                </span>
              ) : (
                <span className="agent-access-settings__remote-env-meta">{t.probeEmpty}</span>
              )}
            </div>
            <div className="agent-access-settings__remote-env-actions">
              {onReconnect && host.enabled && host.connected && (host.relayState === "disabled" || host.relayState === "error" || host.relayState === "upgrade_required") ? (
                <RunButton
                  label={t.reconnect}
                  ariaLabel={`${t.reconnect} · ${host.hostName}`}
                  variant="primary"
                  running={reconnectRunning}
                  blocked={busy && !reconnectRunning}
                  onClick={() => onReconnect(host)}
                />
              ) : null}
              <button
                type="button"
                className="settings-button settings-button--small agent-access-settings__action"
                aria-label={`${host.probe ? t.reprobe : t.probe} · ${host.hostName}`}
                aria-busy={probeRunning || undefined}
                aria-disabled={probeRunning || undefined}
                title={!host.connected ? t.offlineDisabledHint : undefined}
                data-running={probeRunning || undefined}
                disabled={(busy && !probeRunning) || !host.connected}
                onClick={() => { if (!probeRunning) onProbe(host); }}
              >
                {probeRunning ? <span className="agent-access-settings__spinner" aria-hidden="true" /> : null}
                <span className="agent-access-settings__action-label">
                  <SettingsIcon name="sync" size={12} />
                  {host.probe ? t.reprobe : t.probe}
                </span>
              </button>
              <RunButton
                label={t.provision}
                ariaLabel={`${t.provision} · ${host.hostName}`}
                title={!host.connected ? t.offlineDisabledHint : undefined}
                blocked={busy || !host.connected}
                onClick={() => onProvision(host)}
              />
            </div>
          </div>

          {/* 2. Remote CLI Auto-setup (most frequent action right after enabling) */}
          <div className="agent-access-settings__remote-block">
            <div className="agent-access-settings__remote-block-head">
              <strong>{t.cliTitle}</strong>
            </div>
            <p className="agent-access-settings__row-desc">{t.cliHint}</p>
            {host.mcpTargets.length === 0 ? (
              <p className="agent-access-settings__row-note" data-tone="off">
                {host.probe ? t.cliEmptyNoneFound : t.cliEmptyNotChecked}
              </p>
            ) : (
              <ul className="agent-access-settings__remote-clis">
                {host.mcpTargets.map((target) => {
                  const cliKey = `remote-cli:${host.hostId}:${target.client}`;
                  const cliRunning = running === cliKey;
                  const cliTone = MCP_TONE[target.state];
                  const cliLabel = t.clientLabel[target.client];
                  const detectedProfile = readable(target.detectedProfile, language);
                  const cliNote = target.state === "outdated" ? t.noteOutdated
                    : target.state === "other_profile" ? (detectedProfile ? t.noteOtherProfile(detectedProfile) : t.noteOtherProfileUnknown)
                    : target.state === "conflict" ? t.noteConflict
                    : target.state === "cli_missing" ? t.noteCliMissing(target.client)
                    : target.state === "parse_error" ? t.noteParseError
                    : undefined;
                  const cliDetail = target.state === "conflict" || target.state === "parse_error"
                    ? readable(target.detail, language)
                    : undefined;
                  const needsEnable = !host.enabled && target.state !== "installed";
                  const unavailable = !host.connected || needsEnable || target.state === "cli_missing" || target.state === "parse_error";
                  const cliAction = target.state === "installed"
                    ? { label: t.removeCli, variant: "ghost" as const, onClick: () => onRemoveCli(host, target) }
                    : target.state === "outdated"
                      ? { label: t.upgradeCli, variant: "default" as const, onClick: () => onInstallCli(host, target) }
                      : target.state === "conflict" || target.state === "other_profile"
                        ? { label: t.reviewCli, variant: "default" as const, onClick: () => onReviewCli(host, target) }
                        : { label: t.installCli, variant: "default" as const, onClick: () => onInstallCli(host, target) };
                  return (
                    <li key={target.targetId} className="agent-access-settings__remote-cli-row">
                      <div className="agent-access-settings__remote-cli-lead">
                        <AgentGlyph agent={target.client} size="sm" showTitle={false} />
                        <div className="agent-access-settings__remote-cli-info">
                          <strong>{cliLabel}</strong>
                          <span className="agent-access-settings__path" title={target.configPath}>
                            {compactPath(target.configPath)}
                          </span>
                          {cliNote ? (
                            <p className="agent-access-settings__row-note" data-tone={cliTone}>{cliNote}</p>
                          ) : null}
                          {cliDetail ? <p className="agent-access-settings__row-detail">{cliDetail}</p> : null}
                          {noticeAt(cliKey)}
                        </div>
                      </div>
                      <div className="agent-access-settings__remote-cli-controls">
                        <span className={`settings-chip${CHIP_TONE[cliTone]} agent-access-settings__badge`}>
                          <i className="agent-access-settings__dot" data-tone={cliTone} aria-hidden="true" />
                          {t.mcpState[target.state]}
                        </span>
                        <button
                          type="button"
                          className={`settings-button settings-button--small${cliAction.variant === "ghost" ? " settings-button--ghost" : ""} agent-access-settings__action`}
                          aria-label={`${cliAction.label} · ${host.hostName} · ${cliLabel}`}
                          aria-busy={cliRunning || undefined}
                          aria-disabled={cliRunning || undefined}
                          title={!host.connected ? t.offlineDisabledHint : needsEnable ? t.cliEnableFirst : undefined}
                          data-running={cliRunning || undefined}
                          disabled={unavailable || (busy && !cliRunning)}
                          onClick={() => { if (!cliRunning) cliAction.onClick(); }}
                        >
                          {cliRunning ? <span className="agent-access-settings__spinner" aria-hidden="true" /> : null}
                          <span className="agent-access-settings__action-label">{cliAction.label}</span>
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* 3. Remote Skills */}
          <div className="agent-access-settings__remote-block">
            <div className="agent-access-settings__remote-block-head">
              <strong>{t.skillsTitle}</strong>
              <RunButton
                label={t.syncBuiltin}
                ariaLabel={`${t.syncBuiltin} · ${host.hostName}`}
                title={!host.connected ? t.offlineDisabledHint : canSyncSkills ? undefined : t.syncBuiltinIdle}
                running={running === skillsKey}
                blocked={!canSyncSkills || (busy && running !== skillsKey)}
                onClick={() => onSyncSkills(host)}
              />
            </div>
            <p className="agent-access-settings__row-desc">{t.skillsHint}</p>
            {noticeAt(skillsKey)}
            {eligibleSkills === undefined ? (
              <p className="agent-access-settings__row-note" data-tone="off">{t.skillsNotChecked}</p>
            ) : eligibleSkills.length === 0 ? (
              <p className="agent-access-settings__row-note" data-tone="off">{t.skillsNone}</p>
            ) : (
              <>
                {!host.enabled ? <p className="agent-access-settings__row-note" data-tone="off">{t.skillsSharingOff}</p> : null}
                <ul className="agent-access-settings__remote-skills">
                  {eligibleSkills.map((skill) => {
                    const skillKey = `remote-skill:${host.hostId}:${skill.slug}`;
                    return (
                      <RemoteSkillRow
                        key={skill.slug}
                        host={host}
                        hosts={hosts}
                        skill={skill}
                        t={t}
                        language={language}
                        running={running === skillKey}
                        blocked={busy && running !== skillKey}
                        notice={noticeAt(skillKey)}
                        onInstall={() => onInstallSkill(host, skill)}
                        onOverwrite={() => onOverwriteSkill(host, skill)}
                        onRemove={() => onRemoveSkill(host, skill)}
                      />
                    );
                  })}
                </ul>
              </>
            )}
          </div>

          {/* 4. Permission Scope Switches */}
          <div className="agent-access-settings__remote-block">
            <div className="agent-access-settings__remote-block-head">
              <strong>{t.policyTitle}</strong>
            </div>
            <div className="agent-access-settings__remote-switches">
              <SettingsSwitchRowControl
                label={t.allowWrite}
                ariaLabel={`${t.allowWrite} · ${host.hostName}`}
                description={t.allowWriteHint}
                checked={host.policy.allowWrite}
                disabled={!host.enabled || busy}
                onChange={(checked) => onUpdatePolicy(host, { allowWrite: checked })}
              />
              <SettingsSwitchRowControl
                label={t.allowCrossHostRaw}
                ariaLabel={`${t.allowCrossHostRaw} · ${host.hostName}`}
                description={t.allowCrossHostRawHint}
                checked={host.policy.allowCrossHostRaw}
                disabled={!host.enabled || busy}
                onChange={(checked) => onUpdatePolicy(host, { allowCrossHostRaw: checked })}
              />
            </div>
            {host.enabled && !host.connected ? (
              <p className="agent-access-settings__row-note" data-tone="off">{t.policyOfflineNote}</p>
            ) : null}
          </div>
        </div>
      ) : null}
    </li>
  );
}

/** One Skill as it stands on a remote host. One action per state, the same way the local list works. */
function RemoteSkillRow({ host, hosts, skill, t, language, running, blocked, notice, onInstall, onOverwrite, onRemove }: {
  host: RemoteHostShareStatus;
  hosts: readonly RemoteHostShareStatus[];
  skill: LocalSkillAssetStatus;
  t: RemoteCopy;
  language: Language;
  running: boolean;
  blocked: boolean;
  notice: ReactNode;
  onInstall(): void;
  onOverwrite(): void;
  onRemove(): void;
}): React.JSX.Element {
  const noteId = useId();
  const name = skillDisplayName(skill, language);
  const description = skillDescription(skill, language);
  const custom = isCustomSkill(skill);
  const provenance = custom ? skillProvenance(skill.proposedBy, hosts, language) : undefined;
  const note = skill.state === "conflict" ? t.noteSkillConflict
    : skill.state === "modified" ? t.noteSkillModified
    : custom && skill.state !== "installed" ? t.noteCustomSkill
    : undefined;
  const detail = skill.state === "conflict" || skill.state === "modified" ? readable(skill.detail, language) : undefined;
  const action = skill.state === "installed" ? { label: t.uninstallSkill, variant: "ghost" as const, onClick: onRemove }
    : skill.state === "update_available" ? { label: t.upgradeSkill, variant: "default" as const, onClick: onInstall }
    : skill.state === "modified" ? { label: t.overwriteSkill, variant: "default" as const, onClick: onOverwrite }
    : { label: t.installSkill, variant: "default" as const, onClick: onInstall };
  // A same-named folder Moshi did not install belongs to whoever put it there: there is no force past it.
  const guarded = skill.state === "conflict";
  const tone = SKILL_TONE[skill.state];
  return (
    <li className="agent-access-settings__remote-skill-row" data-state={skill.state}>
      <div className="agent-access-settings__remote-cli-lead">
        <span className="agent-access-settings__remote-skill-mark" aria-hidden="true"><SettingsIcon name={custom ? "book" : "spark"} size={14} /></span>
        <div className="agent-access-settings__remote-cli-info">
          <div className="agent-access-settings__remote-skill-title">
            <strong>{name}</strong>
            <code className="agent-access-settings__slug">{skill.slug}</code>
            {custom ? <span className="settings-chip">{t.customSkill}</span> : null}
            {skill.needsWritePermission ? (
              <span className="settings-chip settings-chip--warn agent-access-settings__needs-write" title={t.needsWriteHint}>{t.needsWrite}</span>
            ) : null}
          </div>
          {description ? <p className="agent-access-settings__row-desc">{description}</p> : null}
          {provenance ? <p className="agent-access-settings__row-note" data-tone={provenance.remote ? "warn" : "off"}>{provenance.text}</p> : null}
          {note ? <p className="agent-access-settings__row-note" id={noteId} data-tone={tone}>{note}</p> : null}
          {detail ? <p className="agent-access-settings__row-detail">{detail}</p> : null}
          {notice}
        </div>
      </div>
      <StatusBadge tone={tone}>{t.skillState[skill.state] ?? skill.state}</StatusBadge>
      <RunButton
        label={action.label}
        ariaLabel={`${action.label} · ${host.hostName} · ${name}`}
        variant={action.variant}
        title={!host.connected ? t.offlineDisabledHint : guarded ? t.protectedSkill : undefined}
        describedBy={note ? noteId : undefined}
        running={running}
        blocked={blocked || guarded || !host.connected}
        onClick={action.onClick}
      />
    </li>
  );
}
