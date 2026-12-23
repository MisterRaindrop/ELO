import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { Language } from "../../../shared/contracts";
import { agentAccessChannels, type McpCopyTarget, type McpPublicStatus } from "../../../shared/settings/agent-access-channels";
import {
  agentHubChannels,
  type AgentHubActionResult,
  type AgentHubClientId,
  type AgentHubLocalSnapshot,
  type AgentHubStatusRequest,
  type CustomMcpActionResult,
  type CustomMcpDeleteRequest,
  type CustomMcpSaveRequest,
  type CustomMcpSyncRequest,
  type GlobalInstructionsConfig,
  type InstructionPreviewResult,
  type InstructionTargetRequest,
  type InstructionTargetStatus,
  type InstructionsSaveRequest,
  type InstructionsSyncScopeRequest,
  type LocalMcpTargetStatus,
  type LocalSkillAssetStatus,
  type McpConfigInstallState,
  type McpDiagnosticsResult,
  type McpTargetActionRequest,
  type RemoteHostRequest,
  type RemoteHostShareStatus,
  type RemoteMcpTargetActionRequest,
  type RemotePolicyUpdateRequest,
  type RemoteSkillActionRequest,
  type SkillActionRequest,
  type SkillAdoptRequest,
  type SkillDistributeRequest,
  type SkillDistributeResult,
  type SkillManagedCheckUpdatesRequest,
  type SkillManagedDeleteRequest,
  type SkillManagedPullRequest,
  type SkillManagedUpdateConfigRequest,
  type SkillMarketplaceActionResult,
  type SkillMarketplaceDeleteRequest,
  type SkillMarketplaceSaveRequest,
  type SkillPlacementStatus,
  type SkillsScanRequest,
} from "../../../shared/settings/agent-hub-channels";
import { SettingsDisclosure, SettingsGroupCard, SettingsSwitchRowControl } from "../forms/orca-settings-controls";
import { SettingsIcon } from "../forms/settings-icons";
import { AgentGlyph } from "../shell/icons";
import type { BotClient } from "./bot-client";
import { CustomMcpCatalogSection } from "./CustomMcpCatalogSection";
import { SkillsHubSection } from "./SkillsHubSection";
import {
  GlobalInstructionsSection,
  InstructionPreview,
  instructionDialogAction,
  instructionRunKey,
  instructionScope,
  instructionTargetName,
  instructionsCopy,
  type InstructionDialogAction,
  type InstructionsEditorState,
} from "./GlobalInstructionsSection";
import { HostOverviewMatrix, summarizeHub } from "./HostOverviewMatrix";
import {
  CustomSkillReview,
  MCP_TONE,
  RemoteMcpSharingSection,
  RunButton as ActionButton,
  SectionHead,
  StatusBadge as Badge,
  isCustomSkill,
  readable,
  skillDisplayName as skillName,
} from "./RemoteMcpSharingSection";
import { RemoteProvisionModal } from "./RemoteProvisionModal";
import type { SecretsUpdate } from "./SecretKeyField";
import "./agent-access-settings.css";

const zh = {
  cancel: "取消",
  loading: "正在读取本机状态…",
  hostsTitle: "主机总览",
  hostsDesc: "本机和每台远程 Linux 主机上，MCP 接入、Skills 与全局指令各到了哪一步。",
  accessTitle: "MCP 接入与权限",
  accessDesc: "哪些 Agent 能连上 ELO 的 MCP，以及连上之后可以做什么。",
  refresh: "刷新状态",
  refreshFailed: "没有刷新成功，请重试。",
  loadFailed: "无法读取 MCP 状态。",
  actionFailed: "没有完成，请重试。",
  autoOff: "自动接入暂不可用",
  autoOffHint: "ELO 没有返回 Agent 环境状态。仍可使用下方的手动 HTTP 接入。",

  connectAll: "一键全部接入",
  connectAllIdle: "默认 CLI 里没有可以自动接入的",
  allConnected: "可接入的默认 CLI 已全部接入。重启正在运行的 Agent 后生效。",

  mcpTitle: "本机 MCP 接入",
  mcpDesc: "把 ELO MCP 自动写入 Claude Code、Codex 与 Antigravity 的全局配置，经本机私有通道连接。改动在重启 Agent 后生效。",
  allowWrite: "允许插件写操作",
  allowWriteHint: "默认只读。打开后，本机 Agent 可以调用插件的写工具，例如向知识库提交草稿；Bot 的回复和执行仍使用各自的权限。",
  scopeFailed: "权限没有保存，请重试。",
  defaultAccount: "系统默认账号",
  managedAccounts: (count: number) => `托管多账号（${count}）`,
  mcpEmpty: "没有可以接入的本机 CLI。",
  mcpState: {
    installed: "已接入",
    outdated: "可升级",
    other_profile: "已绑定其他配置",
    conflict: "配置冲突",
    not_installed: "未接入",
    cli_missing: "未检测到 CLI",
    parse_error: "配置解析失败",
  } satisfies Record<McpConfigInstallState, string>,
  connect: "一键接入",
  upgrade: "升级为托管模式",
  disconnect: "撤回",
  review: "查看并覆盖…",
  noteOutdated: "检测到旧版接入方式。升级后改走本机私有通道，不再需要 NO_PROXY 和明文令牌。",
  noteOtherProfile: (profile: string) => `当前绑定的是另一个 ELO 配置「${profile}」，确认后才会改绑。`,
  noteOtherProfileUnknown: "当前绑定的是另一个 ELO 配置，确认后才会改绑。",
  noteConflict: "已有一个不是 ELO 写入的同名 moshi 配置，ELO 不会自动覆盖。",
  noteCliMissing: (command: string) => `未检测到 ${command} 命令。安装后点「刷新状态」。`,
  noteParseError: "配置文件无法解析，ELO 不会改动它。修正语法后点「刷新状态」。",
  currentEntry: "当前配置",
  mcpConnected: (name: string) => `${name} 已接入。重启正在运行的 Agent 后生效。`,
  mcpUpgraded: (name: string) => `${name} 已升级为托管模式。重启正在运行的 Agent 后生效。`,
  mcpRemoved: (name: string) => `已撤回 ${name} 的接入配置。`,
  unsupportedTitle: "当前平台暂不支持自动接入",
  unsupportedHint: "仍可用下方的「高级 · 手动 HTTP 接入」完成配置。",
  openManual: "打开手动接入",

  skillsSynced: "Skills 已同步。有冲突或手工改过的保持原样。",
  skillSynced: (name: string) => `「${name}」已同步。`,
  skillRemoved: (name: string) => `「${name}」已卸载。`,

  remoteEnabled: (name: string) => `已为「${name}」开启知识库共享。`,
  remoteDisabled: (name: string) => `已停用「${name}」的知识库共享，旧授权已立即失效。`,
  remoteReconnected: (name: string) => `已重新连通「${name}」的知识库中继。`,
  remoteProbed: (name: string) => `已完成「${name}」的环境检查。`,
  diagnoseBtn: "MCP 诊断",
  diagnoseTitle: "ELO MCP 实时诊断",
  diagnoseDesc: "实时检测本机私有通道、当前暴露的 MCP 工具列表，以及各远程主机的反向中继延迟。",
  diagnoseRun: "重新检测",
  diagnoseFailed: "未能完成 MCP 诊断，请确认 ELO 核心服务运行后重试。",
  diagnoseSocket: "本机私有通道",
  diagnoseShim: "本地 Shim",
  diagnoseShimReady: "就绪",
  diagnoseShimFailed: "异常",
  diagnoseTools: (count: number) => `已暴露工具（${count}）`,
  diagnoseToolsEmpty: "当前未读取到已注册的 MCP 工具。",
  diagnoseToolsErrorFallback: "读取 MCP 工具列表失败。",
  diagnoseRemoteErrorFallback: "中继连接存在异常。",
  diagnoseWriteTag: "写工具",
  diagnoseRemotes: "远程中继状态",
  diagnoseNoRemotes: "尚未配置远程 Linux 主机。",
  diagnoseLatency: (ms: number) => `${ms} ms`,
  diagnoseToolCount: (count: number) => `${count} 个工具`,
  diagnoseReconnect: "重连中继",
  diagnoseClose: "收起",
  customMcpSaved: (name: string) => `第三方 MCP「${name}」已保存。`,
  customMcpDeleted: "第三方 MCP 已删除。",
  customMcpSynced: (count: number) => `已同步 ${count} 个目标配置。重启运行中的 Agent 后生效。`,
  customMcpSyncedPartial: (ok: number, failed: number) => `同步完成：成功 ${ok} 个，失败 ${failed} 个。`,
  tabsAria: "Agent 环境与分发分类",
  currentHostLabel: "当前选中主机",
  hostOfflineReadOnly: "离线 · 仅查看",
  thisMac: "本机 Mac",
  tabMcp: "MCP 服务",
  tabSkills: "Skills 市场",
  tabInstructions: "全局指令",
  skillsScanned: (count: number) => (count > 0 ? `扫描完成，共发现 ${count} 个可纳管 Skill。` : "扫描完成，未发现新的未纳管 Skill。"),
  skillAdopted: (slug: string) => `已将「${slug}」收入中心库。`,
  skillConfigSaved: (slug: string) => `已更新「${slug}」的分发范围。`,
  skillPulled: (slug: string) => `已将「${slug}」最新版本拉回中心库。`,
  skillCheckedUpdates: "已完成上游更新检查。",
  skillManagedDeleted: "已从中心库移除该 Skill。",
  skillDistributed: (ok: number, failed: number) => (failed > 0 ? `分发完成：成功 ${ok} 项，失败 ${failed} 项。` : `已同步 ${ok} 项 Skill 目标。`),
  marketSaved: (name: string) => `已保存市场「${name}」。`,
  marketDeleted: "已删除自定义市场。",
  remoteCliConnected: (host: string, cli: string) => `已写入「${host}」的 ${cli} 托管配置，重启远端 Agent 后生效。`,
  remoteCliRemoved: (host: string, cli: string) => `已撤回「${host}」的 ${cli} 接入配置。`,
  existingCustomFallback: "已有自定义 moshi MCP 条目",
  remoteSkillSynced: (host: string, skill: string) => `「${skill}」已同步到「${host}」。`,
  remoteSkillRemoved: (host: string, skill: string) => `已从「${host}」卸载「${skill}」。`,
  remoteSkillsSynced: (host: string) => `内置 Skills 已同步到「${host}」。有冲突或手工改过的保持原样。`,

  advanced: "高级 · 手动 HTTP 接入与令牌管理",
  manualIntro: "本机的 Claude Code 与 Codex 在上方一键接入，不需要手动配置。这个 HTTP 地址只监听本机回环（127.0.0.1），留给用不了托管接入的本机 Agent 手动添加，添加后重启 Agent。远程主机不走这里：它们经上方「远程服务器知识库共享」的 SSH 反向通道接入。",
  manualOffline: "本机 MCP 服务未运行，暂时没有可复制的接入配置。",
  running: "运行中",
  stopped: "未运行",
  configured: "令牌已保存到钥匙串",
  missing: "令牌未配置",
  readOnly: "只读",
  readWrite: "已允许写操作",
  hidden: "<已隐藏>",
  claudeSnippet: "Claude Code",
  codexSnippet: "Codex（加到 ~/.codex/config.toml）",
  claudeCopy: "复制 Claude Code 命令",
  codexCopy: "复制 Codex 配置",
  copied: "已复制",
  copyFailed: "没有复制，请确认 MCP 正在运行后重试。",
  proxy: "终端设了 HTTP_PROXY 时，在 shell 配置里加入：",
  token: "访问令牌",
  tokenHint: "令牌只保存在本机钥匙串。重新生成后，旧令牌立即失效。",
  regenerate: "重新生成令牌",
  regenerateTitle: "重新生成 MCP 令牌？",
  regenerateWarning: "旧令牌会立即失效。用手动方式接入的现有 CLI 必须重新复制接入配置，并重启 Agent。",
  regenerateManaged: "托管模式接入的 CLI 不使用令牌，不受影响。",
  regenerateConfirm: "确认重新生成",
  regenerated: "令牌已重新生成，请重新复制现有 CLI 的接入配置。",
  regenerateFailed: "没有重新生成，请重试。",

  overwriteConfirm: "确认覆盖",
  conflictTitle: (name: string) => `覆盖 ${name} 里现有的 moshi 配置？`,
  conflictRisk: "这个同名配置不是 ELO 写入的。覆盖后它会被替换成 ELO 托管配置，ELO 无法帮你恢复原来的内容。",
  rebindTitle: (name: string) => `让 ${name} 改连当前这个 ELO？`,
  rebindRisk: (name: string) => `${name} 目前连接的是另一个 ELO 配置。覆盖后改为连接当前配置，那个 ELO 不再被它使用。`,
  skillTitle: (name: string) => `覆盖你改过的「${name}」？`,
  skillRisk: "这个 Skill 的目录里有你手工改动的内容。覆盖后这些改动会丢失，替换为 ELO 当前的版本。",
  skillRemoveTitle: (name: string) => `卸载你改过的「${name}」？`,
  skillRemoveRisk: "这个 Skill 的目录里有你手工改动的内容。卸载后会删除这个目录，这些改动无法恢复。",
  skillRemoveConfirm: "确认卸载",
  customTitle: (skill: string, host: string) => `把自定义 Skill「${skill}」分发到 ${host}？`,
  customConfirm: "确认分发",
  customOverwriteRisk: "这台主机上的同名 Skill 被手工改过，分发会覆盖那些改动。",
  customOverwriteConfirm: "确认覆盖并分发",
  remoteSkillTitle: (skill: string, host: string) => `覆盖 ${host} 上改过的「${skill}」？`,
  remoteSkillRisk: "远端这个 Skill 的目录里有手工改动的内容。覆盖后这些改动会丢失，替换为 ELO 当前的版本。",
  remoteSkillRemoveTitle: (skill: string, host: string) => `卸载 ${host} 上改过的「${skill}」？`,
  remoteSkillRemoveRisk: "远端这个 Skill 的目录里有手工改动的内容。卸载后会删除这个目录，这些改动无法恢复。",
  factHost: "主机",
  factFile: "配置文件",
  factFolder: "目录",
  factCurrent: "当前配置",
  factBound: "当前绑定",
  factAfter: "覆盖后",
  factAfterValue: (profile: string) => (profile ? `ELO 托管配置（${profile}）` : "ELO 托管配置"),
  factDetail: "诊断",

  providersAria: "模型 API 密钥与 AI 提供商账户",
  providersTitle: "模型 API 密钥与账户",
  providersHint: "DeepSeek、OpenAI 及各 AI 提供商的账户与 API 密钥已统一移至「AI 能力 › AI 提供商账户」管理，密钥仍仅保存在本机钥匙串。",
  openProviders: "前往 AI 提供商账户",
};

type Copy = typeof zh;

const en: Copy = {
  cancel: "Cancel",
  loading: "Reading this Mac's status…",
  hostsTitle: "Hosts at a glance",
  hostsDesc: "How far MCP access, Skills and global instructions have got on this Mac and on every remote Linux host.",
  accessTitle: "MCP access & permissions",
  accessDesc: "Which Agents can reach ELO’s MCP, and what they may do once connected.",
  refresh: "Refresh status",
  refreshFailed: "Could not refresh. Try again.",
  loadFailed: "Could not read MCP status.",
  actionFailed: "That did not go through. Try again.",
  autoOff: "Automatic setup is unavailable",
  autoOffHint: "ELO did not report the Agent environment. You can still use the manual HTTP setup below.",

  connectAll: "Connect all",
  connectAllIdle: "No default CLI is waiting to be connected",
  allConnected: "Every default CLI that was ready is now connected. Restart running Agents to pick it up.",

  mcpTitle: "Local MCP access",
  mcpDesc: "ELO writes its MCP entry into the global Claude Code, Codex, and Antigravity configs and connects over the private local channel. Restart running Agents to pick up changes.",
  allowWrite: "Allow plugin writes",
  allowWriteHint: "Read-only by default. When on, local Agents can call plugin write tools, such as proposing knowledge-base drafts. Bot replies and executions keep their own permissions.",
  scopeFailed: "Could not save permission. Try again.",
  defaultAccount: "System default",
  managedAccounts: (count) => `Managed accounts (${count})`,
  mcpEmpty: "No local CLIs to connect.",
  mcpState: {
    installed: "Connected",
    outdated: "Upgrade available",
    other_profile: "Bound to another profile",
    conflict: "Config conflict",
    not_installed: "Not connected",
    cli_missing: "CLI not found",
    parse_error: "Config unreadable",
  },
  connect: "Connect",
  upgrade: "Upgrade to managed",
  disconnect: "Disconnect",
  review: "Review & overwrite…",
  noteOutdated: "Found an older setup. Upgrading moves it to the private local channel, with no NO_PROXY or plaintext token.",
  noteOtherProfile: (profile) => `Currently bound to another ELO profile, “${profile}”. It only changes after you confirm.`,
  noteOtherProfileUnknown: "Currently bound to another ELO profile. It only changes after you confirm.",
  noteConflict: "An entry named moshi already exists and was not written by ELO, so ELO will not overwrite it on its own.",
  noteCliMissing: (command) => `The ${command} command was not found. Install it, then choose Refresh status.`,
  noteParseError: "This config file could not be parsed, so ELO left it untouched. Fix its syntax, then choose Refresh status.",
  currentEntry: "Current entry",
  mcpConnected: (name) => `${name} is connected. Restart running Agents to pick it up.`,
  mcpUpgraded: (name) => `${name} now uses the managed setup. Restart running Agents to pick it up.`,
  mcpRemoved: (name) => `ELO was removed from ${name}.`,
  unsupportedTitle: "Automatic setup is not available on this platform",
  unsupportedHint: "You can still finish with Advanced · Manual HTTP setup below.",
  openManual: "Open manual setup",

  skillsSynced: "Skills are synced. Conflicting or hand-edited ones were left as they are.",
  skillSynced: (name) => `“${name}” is synced.`,
  skillRemoved: (name) => `“${name}” was uninstalled.`,

  remoteEnabled: (name) => `Knowledge-base sharing is enabled for “${name}”.`,
  remoteDisabled: (name) => `Knowledge-base sharing disabled for “${name}”; previous access was revoked immediately.`,
  remoteReconnected: (name) => `Reconnected the knowledge relay for “${name}”.`,
  remoteProbed: (name) => `Environment check finished for “${name}”.`,
  diagnoseBtn: "MCP diagnostics",
  diagnoseTitle: "ELO MCP live diagnostics",
  diagnoseDesc: "Checks the local private channel, live exposed MCP tool list, and per-remote relay latency.",
  diagnoseRun: "Run check",
  diagnoseFailed: "Could not run MCP diagnostics. Check that ELO is running and try again.",
  diagnoseSocket: "Private local channel",
  diagnoseShim: "Local shim",
  diagnoseShimReady: "Ready",
  diagnoseShimFailed: "Error",
  diagnoseTools: (count) => `Exposed tools (${count})`,
  diagnoseToolsEmpty: "No registered MCP tools were reported.",
  diagnoseToolsErrorFallback: "Failed to query live MCP tools.",
  diagnoseRemoteErrorFallback: "Relay reported an error.",
  diagnoseWriteTag: "Write",
  diagnoseRemotes: "Remote relays",
  diagnoseNoRemotes: "No remote Linux hosts configured.",
  diagnoseLatency: (ms) => `${ms} ms`,
  diagnoseToolCount: (count) => `${count} ${count === 1 ? "tool" : "tools"}`,
  diagnoseReconnect: "Reconnect",
  diagnoseClose: "Hide",
  customMcpSaved: (name) => `Saved third-party MCP “${name}”.`,
  customMcpDeleted: "Deleted third-party MCP.",
  customMcpSynced: (count) => `Synced ${count} ${count === 1 ? "target" : "targets"}. Restart running Agents to pick up changes.`,
  customMcpSyncedPartial: (ok, failed) => `Sync finished: ${ok} succeeded, ${failed} failed.`,
  tabsAria: "Agent Hub categories",
  currentHostLabel: "Selected host",
  hostOfflineReadOnly: "Offline · View only",
  thisMac: "This Mac",
  tabMcp: "MCP servers",
  tabSkills: "Skills market",
  tabInstructions: "Global instructions",
  skillsScanned: (count) => (count > 0 ? `Scan finished: found ${count} unmanaged ${count === 1 ? "Skill" : "Skills"}.` : "Scan finished: no new unmanaged Skills found."),
  skillAdopted: (slug) => `Adopted “${slug}” into the central hub.`,
  skillConfigSaved: (slug) => `Updated distribution scope for “${slug}”.`,
  skillPulled: (slug) => `Pulled latest version of “${slug}” into the central hub.`,
  skillCheckedUpdates: "Finished checking upstream updates.",
  skillManagedDeleted: "Removed Skill from the central hub.",
  skillDistributed: (ok, failed) => (failed > 0 ? `Sync finished: ${ok} succeeded, ${failed} failed.` : `Synced ${ok} Skill ${ok === 1 ? "target" : "targets"}.`),
  marketSaved: (name) => `Saved marketplace “${name}”.`,
  marketDeleted: "Deleted custom marketplace.",
  remoteCliConnected: (host, cli) => `Wrote ELO’s managed ${cli} config on “${host}”. Restart remote Agents to pick it up.`,
  remoteCliRemoved: (host, cli) => `Removed ELO from ${cli} on “${host}”.`,
  existingCustomFallback: "Existing custom moshi entry",
  remoteSkillSynced: (host, skill) => `“${skill}” is synced to “${host}”.`,
  remoteSkillRemoved: (host, skill) => `“${skill}” was uninstalled from “${host}”.`,
  remoteSkillsSynced: (host) => `Built-in Skills are synced to “${host}”. Conflicting or hand-edited ones were left as they are.`,

  advanced: "Advanced · Manual HTTP setup & token",
  manualIntro: "Claude Code and Codex on this Mac connect with one click above and need nothing set up by hand. This HTTP endpoint listens on loopback (127.0.0.1) only, for local Agents that cannot use the managed setup: add the command or configuration below, then restart the Agent. Remote hosts do not use it. They connect through the SSH reverse channel under Remote server knowledge sharing above.",
  manualOffline: "The local MCP server is not running, so there is nothing to copy yet.",
  running: "Running",
  stopped: "Not running",
  configured: "Token saved in Keychain",
  missing: "Token not configured",
  readOnly: "Read-only",
  readWrite: "Writes allowed",
  hidden: "<hidden>",
  claudeSnippet: "Claude Code",
  codexSnippet: "Codex (add to ~/.codex/config.toml)",
  claudeCopy: "Copy for Claude Code",
  codexCopy: "Copy for Codex",
  copied: "Copied",
  copyFailed: "Could not copy. Check that MCP is running and try again.",
  proxy: "If your terminal sets HTTP_PROXY, add this to your shell configuration:",
  token: "Access token",
  tokenHint: "The token is stored only in this Mac’s Keychain. Regenerating revokes the old one immediately.",
  regenerate: "Regenerate token",
  regenerateTitle: "Regenerate the MCP token?",
  regenerateWarning: "The old token will stop working immediately. Existing CLI setups added by hand must be re-copied, then the Agents restarted.",
  regenerateManaged: "CLIs on the managed setup do not use the token and are not affected.",
  regenerateConfirm: "Confirm regeneration",
  regenerated: "Token regenerated. Re-copy your existing CLI setups.",
  regenerateFailed: "Could not regenerate. Try again.",

  overwriteConfirm: "Overwrite",
  conflictTitle: (name) => `Overwrite the existing moshi entry in ${name}?`,
  conflictRisk: "This entry was not written by ELO. Overwriting replaces it with the Moshi-managed entry, and ELO cannot restore the original.",
  rebindTitle: (name) => `Point ${name} at this ELO instead?`,
  rebindRisk: (name) => `${name} currently connects to another ELO profile. Overwriting points it at this one, and the other ELO will no longer be used by it.`,
  skillTitle: (name) => `Overwrite your edited “${name}”?`,
  skillRisk: "This Skill’s folder contains your manual edits. Overwriting discards them and installs ELO’s current version.",
  skillRemoveTitle: (name) => `Uninstall your edited “${name}”?`,
  skillRemoveRisk: "This Skill’s folder contains your manual edits. Uninstalling removes the folder and discards those edits.",
  skillRemoveConfirm: "Uninstall",
  customTitle: (skill, host) => `Distribute the custom Skill “${skill}” to ${host}?`,
  customConfirm: "Distribute",
  customOverwriteRisk: "The Skill of the same name on this host was edited by hand. Distributing overwrites those edits.",
  customOverwriteConfirm: "Overwrite & distribute",
  remoteSkillTitle: (skill, host) => `Overwrite the edited “${skill}” on ${host}?`,
  remoteSkillRisk: "This Skill’s folder on the server contains manual edits. Overwriting discards them and installs ELO’s current version.",
  remoteSkillRemoveTitle: (skill, host) => `Uninstall the edited “${skill}” from ${host}?`,
  remoteSkillRemoveRisk: "This Skill’s folder on the server contains manual edits. Uninstalling removes the folder and discards those edits.",
  factHost: "Host",
  factFile: "Config file",
  factFolder: "Folder",
  factCurrent: "Current entry",
  factBound: "Bound to",
  factAfter: "After overwrite",
  factAfterValue: (profile) => (profile ? `Moshi-managed (${profile})` : "Moshi-managed"),
  factDetail: "Details",

  providersAria: "Model API keys & AI provider accounts",
  providersTitle: "Model API keys & accounts",
  providersHint: "DeepSeek, OpenAI, and AI provider accounts and API keys now live in AI Capabilities › AI Provider Accounts. Keys stay in this Mac’s Keychain.",
  openProviders: "Open AI Provider Accounts",
};

const copy: Record<Language, Copy> = { "zh-CN": zh, en };

const CLIENTS: Record<AgentHubClientId, { label: string; command: string }> = {
  claude: { label: "Claude Code", command: "claude" },
  codex: { label: "Codex", command: "codex" },
  agy: { label: "Antigravity", command: "agy" },
};

/** How long a confirmation such as 已复制 stays up; a failure stays until the next action. */
const NOTICE_MS = 6_000;

type Phase = "loading" | "hub" | "legacy" | "failed";

/** `scope` is where the action was taken, so its outcome reads next to it. */
interface Notice {
  scope: string;
  tone: "ok" | "error";
  text: string;
}

type ConfirmRequest =
  | { kind: "regenerate" }
  | { kind: "mcp"; targetId: string; reason: "conflict" | "other_profile" }
  | { kind: "remote-mcp"; hostId: string; targetId: string; reason: "conflict" | "other_profile" }
  | { kind: "skill"; slug: string; action: "install" | "uninstall" }
  /** `custom`: somebody's text is about to reach another host's Agents. `force`: it replaces edits made on the server. */
  | { kind: "remote-skill"; hostId: string; slug: string; action: "install" | "uninstall"; force: boolean; custom: boolean; snippet?: string }
  /** The preview sheet. `action` is what it offers to do next; `unsaved` marks a preview of the saved version only. */
  | { kind: "instruction"; hostId: string; targetId: string; preview: InstructionPreviewResult; action: InstructionDialogAction; unsaved: boolean }
  | { kind: "instruction-remove"; hostId: string; targetId: string };

/** A failure whose words are safe to show: ours, or the hub's own message. Anything else thrown stays hidden. */
class Refusal extends Error {}

const HOME_PREFIX = /^(?:\/Users\/[^/]+|\/home\/[^/]+|\/root|[A-Za-z]:\\Users\\[^\\]+)(?=[\\/]|$)/u;

/** `~/…`, with the middle of a long path folded; the full path stays in the tooltip. */
function compactPath(path: string): string {
  const short = path.replace(HOME_PREFIX, "~");
  const parts = short.split("/");
  return short.length <= 46 || parts.length <= 4 ? short : `${parts[0]}/…/${parts.slice(-2).join("/")}`;
}

/** An old main process or a bare test stub answers this channel with nothing usable. */
function asSnapshot(value: unknown): AgentHubLocalSnapshot | undefined {
  if (!value || typeof value !== "object") return undefined;
  const snapshot = value as Partial<AgentHubLocalSnapshot>;
  return Array.isArray(snapshot.mcpTargets) && Array.isArray(snapshot.skills) ? (value as AgentHubLocalSnapshot) : undefined;
}

/** The instructions channel answers with the config itself; a hub that wraps it is read as well. */
function asInstructions(value: unknown): GlobalInstructionsConfig | undefined {
  if (!value || typeof value !== "object") return undefined;
  const config = value as Partial<GlobalInstructionsConfig> & { instructions?: unknown };
  if (typeof config.common === "string") return value as GlobalInstructionsConfig;
  return config.instructions === undefined ? undefined : asInstructions(config.instructions);
}

function clientOf(target: LocalMcpTargetStatus): { label: string; command: string } {
  return CLIENTS[target.client] ?? { label: target.client, command: target.client };
}

function targetName(target: LocalMcpTargetStatus): string {
  const { label } = clientOf(target);
  return target.isDefaultAccount ? label : `${label} · ${target.accountLabel}`;
}

/** Existing settings page id: agents. The renderer only ever holds public status, never a token. */
export function AgentAccessSettingsPage({
  client,
  language = "zh-CN",
  onOpenProviders,
}: {
  client: BotClient;
  agentSecrets?: Record<string, boolean>;
  onSecretsChange?: SecretsUpdate;
  language?: Language;
  onOpenProviders?: () => void;
}): React.JSX.Element {
  const t = copy[language];
  const ti = instructionsCopy[language];
  const [phase, setPhase] = useState<Phase>("loading");
  const [hub, setHub] = useState<AgentHubLocalSnapshot>();
  const [hosted, setHosted] = useState<McpPublicStatus>();
  const [running, setRunning] = useState<string>();
  const [notice, setNotice] = useState<Notice>();
  const [confirm, setConfirm] = useState<ConfirmRequest>();
  /** The host the provisioning wizard is open for. */
  const [provision, setProvision] = useState<Pick<RemoteHostShareStatus, "hostId" | "hostName">>();
  /** The instructions source as read on its own channel, for a hub whose snapshot does not carry it. */
  const [instructionsRead, setInstructionsRead] = useState<GlobalInstructionsConfig>();
  /** The switch answers at once; the saved value replaces this when the request settles. */
  const [writeDraft, setWriteDraft] = useState<boolean>();
  const [selectedHostId, setSelectedHostId] = useState<"local" | string>("local");
  const [activeTab, setActiveTab] = useState<"mcp" | "skills" | "instructions">("mcp");
  const [instructionsEditor, setInstructionsEditor] = useState<InstructionsEditorState>();
  const [diagnostics, setDiagnostics] = useState<McpDiagnosticsResult>();
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [manualSeed, setManualSeed] = useState(0);
  const hubRef = useRef<AgentHubLocalSnapshot | undefined>(undefined);
  const diagnosticsOpenRef = useRef(false);
  diagnosticsOpenRef.current = diagnosticsOpen;
  const runningRef = useRef<string | undefined>(undefined);
  const loadTicket = useRef(0);
  const instructionsAsked = useRef(false);
  const advanced = useRef<HTMLDivElement>(null);
  const hostsHeadId = useId();
  const accessHeadId = useId();
  const tabBaseId = useId();

  const apply = useCallback((snapshot: AgentHubLocalSnapshot): void => {
    hubRef.current = snapshot;
    setHub(snapshot);
    setHosted(snapshot.hostedMcp);
    setPhase("hub");
  }, []);

  /** Resolves false when nothing could be read. A snapshot already on screen is kept rather than degraded. */
  const load = useCallback(async (refreshRemotes = false): Promise<boolean> => {
    const ticket = ++loadTicket.current;
    const current = (): boolean => loadTicket.current === ticket;
    let snapshot: AgentHubLocalSnapshot | undefined;
    try {
      const raw = refreshRemotes
        ? await client.invoke<unknown>(agentHubChannels.status, { refreshRemotes: true } satisfies AgentHubStatusRequest)
        : await client.invoke<unknown>(agentHubChannels.status);
      snapshot = asSnapshot(raw);
    } catch {
      snapshot = undefined;
    }
    if (!current()) return true;
    if (snapshot) { apply(snapshot); return true; }
    if (hubRef.current) return false;
    try {
      const legacy = await client.invoke<McpPublicStatus | undefined>(agentAccessChannels.mcpStatus);
      if (current()) { setHosted(legacy ?? undefined); setPhase("legacy"); }
      return true;
    } catch {
      if (current()) setPhase("failed");
      return false;
    }
  }, [apply, client]);

  useEffect(() => {
    void load();
    return () => { loadTicket.current += 1; };
  }, [load]);

  useEffect(() => {
    if (notice?.tone !== "ok") return undefined;
    const timer = window.setTimeout(() => setNotice((shown) => (shown === notice ? undefined : shown)), NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    if (!manualSeed) return;
    advanced.current?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
    advanced.current?.querySelector<HTMLButtonElement>(".orca-disclosure__trigger")?.focus();
  }, [manualSeed]);

  // The editor must never open empty over instructions that exist: a hub that lists the files but
  // leaves the source out of its snapshot is asked for it once, on the channel made for that.
  const instructionsMissing = hub !== undefined && hub.instructions === undefined && hub.localInstructions !== undefined;
  useEffect(() => {
    if (!instructionsMissing || instructionsAsked.current) return;
    instructionsAsked.current = true;
    void client.invoke<unknown>(agentHubChannels.instructionsGet).then((value) => {
      const config = asInstructions(value);
      if (config) setInstructionsRead(config);
    }).catch(() => undefined);
  }, [client, instructionsMissing]);

  const busy = running !== undefined;
  const loading = phase === "loading";

  /** One action at a time. `work` resolves with what to confirm, or throws: a Refusal's words are shown, anything else becomes `failure`. */
  const run = async (key: string, scope: string, work: () => Promise<string | undefined>, failure: string): Promise<void> => {
    if (runningRef.current) return;
    runningRef.current = key;
    setRunning(key);
    setNotice(undefined);
    try {
      const done = await work();
      if (done) setNotice({ scope, tone: "ok", text: done });
    } catch (error) {
      setNotice({ scope, tone: "error", text: (error instanceof Refusal && error.message) || failure });
    } finally {
      runningRef.current = undefined;
      setRunning(undefined);
    }
  };

  /** Every hub action answers with the snapshot it left behind, whether or not it went through. */
  const settle = (result: AgentHubActionResult | undefined): AgentHubActionResult => {
    if (!result || typeof result !== "object") throw new Error("empty hub result");
    const snapshot = asSnapshot(result.snapshot);
    if (snapshot) apply(snapshot);
    return result;
  };
  const refused = (result: AgentHubActionResult): Refusal => new Refusal(readable(result.message, language) ?? "");

  const refresh = (): void => {
    void run("refresh", "hero", async () => {
      if (!(await load(true))) throw new Refusal(hubRef.current ? t.refreshFailed : t.loadFailed);
      return undefined;
    }, t.refreshFailed);
  };

  const runDiagnostics = (): void => {
    setDiagnosticsOpen(true);
    void run("mcp-diagnose", "diagnostics", async () => {
      const result = await client.invoke<McpDiagnosticsResult | undefined>(agentHubChannels.mcpDiagnose);
      if (!result || typeof result !== "object" || !Array.isArray(result.tools)) {
        throw new Refusal(t.diagnoseFailed);
      }
      setDiagnostics(result);
      return undefined;
    }, t.diagnoseFailed);
  };

  const connectAll = (): void => {
    void run("mcp-all", "hero", async () => {
      const result = settle(await client.invoke<AgentHubActionResult>(agentHubChannels.mcpInstallAll));
      if (!result.ok) throw refused(result);
      return t.allConnected;
    }, t.actionFailed);
  };

  const installTarget = (target: LocalMcpTargetStatus, force = false): void => {
    const key = `mcp:${target.targetId}`;
    void run(key, key, async () => {
      const request: McpTargetActionRequest = force ? { targetId: target.targetId, force: true } : { targetId: target.targetId };
      const result = settle(await client.invoke<AgentHubActionResult>(agentHubChannels.mcpInstall, request));
      if (result.needsConfirmation && !force) {
        setConfirm({ kind: "mcp", targetId: target.targetId, reason: result.confirmationReason === "other_profile" ? "other_profile" : "conflict" });
        return undefined;
      }
      if (!result.ok) throw refused(result);
      return target.state === "outdated" ? t.mcpUpgraded(targetName(target)) : t.mcpConnected(targetName(target));
    }, t.actionFailed);
  };

  const removeTarget = (target: LocalMcpTargetStatus): void => {
    const key = `mcp:${target.targetId}`;
    void run(key, key, async () => {
      const request: McpTargetActionRequest = { targetId: target.targetId };
      const result = settle(await client.invoke<AgentHubActionResult>(agentHubChannels.mcpUninstall, request));
      if (!result.ok) throw refused(result);
      return t.mcpRemoved(targetName(target));
    }, t.actionFailed);
  };

  const syncAll = (): void => {
    void run("skills-all", "skills", async () => {
      const result = settle(await client.invoke<AgentHubActionResult>(agentHubChannels.skillsSyncAll));
      if (!result.ok) throw refused(result);
      return t.skillsSynced;
    }, t.actionFailed);
  };

  const installSkill = (skill: LocalSkillAssetStatus, force = false): void => {
    const key = `skill:${skill.slug}`;
    void run(key, key, async () => {
      const request: SkillActionRequest = force ? { slug: skill.slug, force: true } : { slug: skill.slug };
      const result = settle(await client.invoke<AgentHubActionResult>(agentHubChannels.skillInstall, request));
      if (result.needsConfirmation && !force) { setConfirm({ kind: "skill", slug: skill.slug, action: "install" }); return undefined; }
      if (!result.ok) throw refused(result);
      return t.skillSynced(skillName(skill, language));
    }, t.actionFailed);
  };

  const removeSkill = (skill: LocalSkillAssetStatus, force = false): void => {
    const key = `skill:${skill.slug}`;
    void run(key, key, async () => {
      const request: SkillActionRequest = force ? { slug: skill.slug, force: true } : { slug: skill.slug };
      const result = settle(await client.invoke<AgentHubActionResult>(agentHubChannels.skillUninstall, request));
      if (result.needsConfirmation && !force) { setConfirm({ kind: "skill", slug: skill.slug, action: "uninstall" }); return undefined; }
      if (!result.ok) throw refused(result);
      return t.skillRemoved(skillName(skill, language));
    }, t.actionFailed);
  };

  const probeRemoteHost = (host: RemoteHostShareStatus): void => {
    void run(`remote-probe:${host.hostId}`, `remote:${host.hostId}`, async () => {
      const request: RemoteHostRequest = { hostId: host.hostId };
      const result = settle(await client.invoke<AgentHubActionResult>(agentHubChannels.remoteProbe, request));
      if (!result.ok) throw refused(result);
      return t.remoteProbed(host.hostName);
    }, t.actionFailed);
  };

  const enableRemoteHost = (host: RemoteHostShareStatus): void => {
    void run(`remote-enable:${host.hostId}`, `remote:${host.hostId}`, async () => {
      const request: RemoteHostRequest = { hostId: host.hostId };
      const result = settle(await client.invoke<AgentHubActionResult>(agentHubChannels.remoteEnable, request));
      if (!result.ok) throw refused(result);
      return t.remoteEnabled(host.hostName);
    }, t.actionFailed);
  };

  const disableRemoteHost = (host: RemoteHostShareStatus): void => {
    void run(`remote-disable:${host.hostId}`, `remote:${host.hostId}`, async () => {
      const request: RemoteHostRequest = { hostId: host.hostId };
      const result = settle(await client.invoke<AgentHubActionResult>(agentHubChannels.remoteDisable, request));
      if (!result.ok) throw refused(result);
      return t.remoteDisabled(host.hostName);
    }, t.actionFailed);
  };

  const reconnectRemoteHost = (host: RemoteHostShareStatus): void => {
    void run(`remote-reconnect:${host.hostId}`, `remote:${host.hostId}`, async () => {
      const request: RemoteHostRequest = { hostId: host.hostId };
      const result = settle(await client.invoke<AgentHubActionResult>(agentHubChannels.remoteReconnect, request));
      if (!result.ok) throw refused(result);
      if (diagnosticsOpenRef.current) {
        try {
          const diag = await client.invoke<McpDiagnosticsResult | undefined>(agentHubChannels.mcpDiagnose);
          if (diag && typeof diag === "object" && Array.isArray(diag.tools)) setDiagnostics(diag);
        } catch {
          // Best-effort diagnostics refresh after reconnect.
        }
      }
      return t.remoteReconnected(host.hostName);
    }, t.actionFailed);
  };

  const applyCustomMcpCatalog = (result: CustomMcpActionResult | undefined): CustomMcpActionResult => {
    if (!result || typeof result !== "object" || !result.catalog) throw new Error("empty custom mcp result");
    if (hubRef.current) {
      apply({ ...hubRef.current, customMcpCatalog: result.catalog });
    }
    return result;
  };

  const saveCustomMcp = (request: CustomMcpSaveRequest): Promise<boolean> => {
    let saved = false;
    return run("custom-mcp-save", "custom-mcp", async () => {
      const result = applyCustomMcpCatalog(
        await client.invoke<CustomMcpActionResult>(agentHubChannels.customMcpSave, request),
      );
      if (!result.ok) throw new Refusal(readable(result.message, language) ?? "");
      saved = true;
      return t.customMcpSaved(result.server?.displayName || request.displayName || request.name);
    }, t.actionFailed).then(() => saved);
  };

  const deleteCustomMcp = (request: CustomMcpDeleteRequest): Promise<boolean> => {
    let deleted = false;
    return run(`custom-mcp-delete:${request.id}`, "custom-mcp", async () => {
      const result = applyCustomMcpCatalog(
        await client.invoke<CustomMcpActionResult>(agentHubChannels.customMcpDelete, request),
      );
      if (!result.ok) throw new Refusal(readable(result.message, language) ?? "");
      deleted = true;
      return t.customMcpDeleted;
    }, t.actionFailed).then(() => deleted);
  };

  const syncCustomMcp = (request?: CustomMcpSyncRequest): void => {
    const key = request?.serverId ? `custom-mcp-sync:${request.serverId}` : "custom-mcp-sync:all";
    const scope = request?.serverId ? `custom-mcp:${request.serverId}` : "custom-mcp";
    void run(key, scope, async () => {
      const result = applyCustomMcpCatalog(
        await client.invoke<CustomMcpActionResult>(agentHubChannels.customMcpSync, request),
      );
      if (!result.ok) throw new Refusal(readable(result.message, language) ?? "");
      const synced = result.syncedCount ?? 0;
      const failed = result.failedCount ?? 0;
      if (failed > 0) return t.customMcpSyncedPartial(synced, failed);
      return t.customMcpSynced(synced);
    }, t.actionFailed);
  };

  const scanSkills = (includeRemotes: boolean): void => {
    void run("skills-scan", "skills-discovered", async () => {
      const request: SkillsScanRequest = { includeRemotes };
      const result = settle(await client.invoke<AgentHubActionResult>(agentHubChannels.skillsScan, request));
      if (!result.ok) throw refused(result);
      const discovered = (result.snapshot.discoveredSkills ?? []).filter((item) => !item.alreadyManaged).length;
      return t.skillsScanned(discovered);
    }, t.actionFailed);
  };

  const checkSkillUpdates = (refreshMarketplaces: boolean): void => {
    void run("skills-check-updates", "skills", async () => {
      const request: SkillManagedCheckUpdatesRequest = { refreshMarketplaces };
      const result = settle(await client.invoke<AgentHubActionResult>(agentHubChannels.skillManagedCheckUpdates, request));
      if (!result.ok) throw refused(result);
      return readable(result.message, language) ?? t.skillCheckedUpdates;
    }, t.actionFailed);
  };

  const adoptSkill = (request: SkillAdoptRequest): Promise<boolean> => {
    let ok = false;
    return run("skill-adopt", "skills-discovered", async () => {
      const result = settle(await client.invoke<AgentHubActionResult>(agentHubChannels.skillAdopt, request));
      if (!result.ok) throw refused(result);
      ok = true;
      return t.skillAdopted(request.slug ?? request.originPath.split(/[\\/]/u).pop() ?? "skill");
    }, t.actionFailed).then(() => ok);
  };

  const updateManagedSkillConfig = (request: SkillManagedUpdateConfigRequest): Promise<boolean> => {
    let ok = false;
    return run(`skill-config:${request.slug}`, `skill:${request.slug}`, async () => {
      const result = settle(await client.invoke<AgentHubActionResult>(agentHubChannels.skillManagedUpdateConfig, request));
      if (!result.ok) throw refused(result);
      ok = true;
      return t.skillConfigSaved(request.slug);
    }, t.actionFailed).then(() => ok);
  };

  const pullManagedSkill = (request: SkillManagedPullRequest): Promise<boolean> => {
    let ok = false;
    return run(`skill-pull:${request.slug}:${request.from}`, `skill:${request.slug}`, async () => {
      const result = settle(await client.invoke<AgentHubActionResult>(agentHubChannels.skillManagedPull, request));
      if (!result.ok) throw refused(result);
      ok = true;
      return t.skillPulled(request.slug);
    }, t.actionFailed).then(() => ok);
  };

  const deleteManagedSkill = (request: SkillManagedDeleteRequest): Promise<boolean> => {
    let ok = false;
    return run(`skill-delete:${request.slug}`, "skills", async () => {
      const result = settle(await client.invoke<AgentHubActionResult>(agentHubChannels.skillManagedDelete, request));
      if (!result.ok) throw refused(result);
      ok = true;
      return t.skillManagedDeleted;
    }, t.actionFailed).then(() => ok);
  };

  const distributeSkills = (request?: SkillDistributeRequest): void => {
    const key = request?.slug ? `skill-distribute:${request.slug}` : "skill-distribute:all";
    const scope = request?.slug ? `skill:${request.slug}` : "skills";
    void run(key, scope, async () => {
      const result = settle(
        await client.invoke<SkillDistributeResult>(agentHubChannels.skillDistribute, request),
      ) as SkillDistributeResult;
      if (!result.ok) throw refused(result);
      return readable(result.message, language) ?? t.skillDistributed(result.syncedCount ?? 0, result.failedCount ?? 0);
    }, t.actionFailed);
  };

  const saveMarketplace = (request: SkillMarketplaceSaveRequest): Promise<boolean> => {
    let ok = false;
    return run("skill-marketplace-save", "skills", async () => {
      const result = settle(
        await client.invoke<SkillMarketplaceActionResult>(agentHubChannels.skillMarketplaceSave, request),
      ) as SkillMarketplaceActionResult;
      if (!result.ok) throw refused(result);
      ok = true;
      return t.marketSaved(request.name);
    }, t.actionFailed).then(() => ok);
  };

  const deleteMarketplace = (request: SkillMarketplaceDeleteRequest): Promise<boolean> => {
    let ok = false;
    return run("skill-marketplace-delete", "skills", async () => {
      const result = settle(
        await client.invoke<SkillMarketplaceActionResult>(agentHubChannels.skillMarketplaceDelete, request),
      ) as SkillMarketplaceActionResult;
      if (!result.ok) throw refused(result);
      ok = true;
      return t.marketDeleted;
    }, t.actionFailed).then(() => ok);
  };

  const updateRemotePolicy = (host: RemoteHostShareStatus, patch: { allowWrite?: boolean; allowCrossHostRaw?: boolean }): void => {
    void run(`remote-policy:${host.hostId}`, `remote:${host.hostId}`, async () => {
      const request: RemotePolicyUpdateRequest = { hostId: host.hostId, ...patch };
      const result = settle(await client.invoke<AgentHubActionResult>(agentHubChannels.remoteUpdatePolicy, request));
      if (!result.ok) throw refused(result);
      return undefined;
    }, t.scopeFailed);
  };

  const installRemoteCli = (host: RemoteHostShareStatus, target: LocalMcpTargetStatus, force = false): void => {
    const key = `remote-cli:${host.hostId}:${target.client}`;
    void run(key, key, async () => {
      const request: RemoteMcpTargetActionRequest = force
        ? { hostId: host.hostId, client: target.client, force: true }
        : { hostId: host.hostId, client: target.client };
      const result = settle(await client.invoke<AgentHubActionResult>(agentHubChannels.remoteMcpInstall, request));
      if (result.needsConfirmation && !force) {
        setConfirm({
          kind: "remote-mcp",
          hostId: host.hostId,
          targetId: target.targetId,
          reason: result.confirmationReason === "other_profile" ? "other_profile" : "conflict",
        });
        return undefined;
      }
      if (!result.ok) throw refused(result);
      return t.remoteCliConnected(host.hostName, clientOf(target).label);
    }, t.actionFailed);
  };

  const removeRemoteCli = (host: RemoteHostShareStatus, target: LocalMcpTargetStatus): void => {
    const key = `remote-cli:${host.hostId}:${target.client}`;
    void run(key, key, async () => {
      const request: RemoteMcpTargetActionRequest = { hostId: host.hostId, client: target.client };
      const result = settle(await client.invoke<AgentHubActionResult>(agentHubChannels.remoteMcpUninstall, request));
      if (!result.ok) throw refused(result);
      return t.remoteCliRemoved(host.hostName, clientOf(target).label);
    }, t.actionFailed);
  };

  const remoteHostOf = (hostId: string): RemoteHostShareStatus | undefined => hub?.remoteHosts?.find((host) => host.hostId === hostId);
  const remoteSkillKey = (host: RemoteHostShareStatus, skill: LocalSkillAssetStatus): string => `remote-skill:${host.hostId}:${skill.slug}`;

  /** `flags` are what the user has already confirmed. The hub may still ask for the other one, never twice for the same. */
  const installRemoteSkill = (host: RemoteHostShareStatus, skill: LocalSkillAssetStatus, flags: { force?: boolean; confirmKbEntry?: boolean } = {}): void => {
    const key = remoteSkillKey(host, skill);
    void run(key, key, async () => {
      const request: RemoteSkillActionRequest = {
        hostId: host.hostId,
        slug: skill.slug,
        ...(flags.force ? { force: true } : {}),
        ...(flags.confirmKbEntry ? { confirmKbEntry: true } : {}),
        ...(skill.digest ? { expectedDigest: skill.digest } : {}),
      };
      const result = settle(await client.invoke<AgentHubActionResult>(agentHubChannels.remoteSkillInstall, request));
      if (result.needsConfirmation) {
        const custom = result.confirmationReason === "kb_entry_skill";
        if (custom ? !flags.confirmKbEntry : !flags.force) {
          setConfirm({
            kind: "remote-skill",
            hostId: host.hostId,
            slug: skill.slug,
            action: "install",
            force: !custom || Boolean(flags.force),
            custom: custom || Boolean(flags.confirmKbEntry),
            snippet: result.previewSnippet,
          });
          return undefined;
        }
      }
      if (!result.ok) throw refused(result);
      return t.remoteSkillSynced(host.hostName, skillName(skill, language));
    }, t.actionFailed);
  };

  /** Somebody else's text is never put in front of another host's Agents, and edits on a server never replaced, without a look first. */
  const requestRemoteSkill = (host: RemoteHostShareStatus, skill: LocalSkillAssetStatus, overwrite: boolean): void => {
    const custom = isCustomSkill(skill);
    if (custom || overwrite) setConfirm({ kind: "remote-skill", hostId: host.hostId, slug: skill.slug, action: "install", force: overwrite, custom });
    else installRemoteSkill(host, skill);
  };

  const removeRemoteSkill = (host: RemoteHostShareStatus, skill: LocalSkillAssetStatus, force = false): void => {
    const key = remoteSkillKey(host, skill);
    void run(key, key, async () => {
      const request: RemoteSkillActionRequest = force ? { hostId: host.hostId, slug: skill.slug, force: true } : { hostId: host.hostId, slug: skill.slug };
      const result = settle(await client.invoke<AgentHubActionResult>(agentHubChannels.remoteSkillUninstall, request));
      if (result.needsConfirmation && !force) {
        setConfirm({ kind: "remote-skill", hostId: host.hostId, slug: skill.slug, action: "uninstall", force: true, custom: false });
        return undefined;
      }
      if (!result.ok) throw refused(result);
      return t.remoteSkillRemoved(host.hostName, skillName(skill, language));
    }, t.actionFailed);
  };

  const syncRemoteSkills = (host: RemoteHostShareStatus): void => {
    const key = `remote-skills:${host.hostId}`;
    void run(key, key, async () => {
      const request: RemoteHostRequest = { hostId: host.hostId };
      const result = settle(await client.invoke<AgentHubActionResult>(agentHubChannels.remoteSkillsSyncAll, request));
      if (!result.ok) throw refused(result);
      return t.remoteSkillsSynced(host.hostName);
    }, t.actionFailed);
  };

  const instructionOf = (hostId: string, targetId: string): InstructionTargetStatus | undefined =>
    (hostId === "local" ? hub?.localInstructions : remoteHostOf(hostId)?.instructions)?.find((target) => target.targetId === targetId);
  const instructionName = (target: InstructionTargetStatus): string =>
    instructionTargetName(target, target.hostId === "local" ? undefined : remoteHostOf(target.hostId)?.hostName ?? target.hostId);

  /** Resolves true once the hub has stored it, so the editor knows its text is no longer unsaved. */
  const saveInstructions = (request: InstructionsSaveRequest): Promise<boolean> => {
    let stored = false;
    return run("instructions-save", "instructions", async () => {
      const result = settle(await client.invoke<AgentHubActionResult>(agentHubChannels.instructionsSave, request));
      if (!result.ok) throw refused(result);
      if (result.snapshot.instructions === undefined) {
        setInstructionsRead({
          schemaVersion: 1,
          placement: request.placement,
          common: request.common,
          byClient: { ...(request.byClient ?? {}) },
          byHost: { ...(request.byHost ?? {}) },
          ...(request.byHostClient ? { byHostClient: request.byHostClient } : {}),
        });
      }
      stored = true;
      return ti.saved;
    }, t.actionFailed).then(() => stored);
  };

  /** Saves unsaved edits if provided, then applies the selected scope (`global`, `local`, or a remote `hostId`). */
  const applyInstructionsScope = (
    saveRequest: InstructionsSaveRequest | null,
    scope: string,
    scopeLabel: string,
  ): Promise<boolean> => {
    let stored = saveRequest === null;
    return run("instructions-apply-scope", "instructions", async () => {
      if (saveRequest) {
        const saved = settle(await client.invoke<AgentHubActionResult>(agentHubChannels.instructionsSave, saveRequest));
        if (!saved.ok) throw refused(saved);
        if (saved.snapshot.instructions === undefined) {
          setInstructionsRead({
            schemaVersion: 1,
            placement: saveRequest.placement,
            common: saveRequest.common,
            byClient: { ...(saveRequest.byClient ?? {}) },
            byHost: { ...(saveRequest.byHost ?? {}) },
            ...(saveRequest.byHostClient ? { byHostClient: saveRequest.byHostClient } : {}),
          });
        }
        stored = true;
      }
      const syncRequest: InstructionsSyncScopeRequest = { scope };
      const synced = settle(await client.invoke<AgentHubActionResult>(agentHubChannels.instructionsSyncScope, syncRequest));
      if (!synced.ok) throw refused(synced);
      const serverNote = readable(synced.message, language);
      if (serverNote) return serverNote;
      return scope === "global" ? ti.appliedScopeGlobal : ti.appliedScopeHost(scopeLabel);
    }, t.actionFailed).then(() => stored);
  };

  const syncLocalInstructions = (): void => {
    void run("instructions-sync", "instructions-sync", async () => {
      const result = settle(await client.invoke<AgentHubActionResult>(agentHubChannels.instructionsSyncLocal));
      if (!result.ok) throw refused(result);
      return ti.syncedLocal;
    }, t.actionFailed);
  };

  const syncInstructionsScope = (scope: string, scopeLabel: string): void => {
    void run("instructions-sync", "instructions-sync", async () => {
      const request: InstructionsSyncScopeRequest = { scope };
      const result = settle(await client.invoke<AgentHubActionResult>(agentHubChannels.instructionsSyncScope, request));
      if (!result.ok) throw refused(result);
      const serverNote = readable(result.message, language);
      if (serverNote) return serverNote;
      return scope === "global" ? ti.appliedScopeGlobal : ti.appliedScopeHost(scopeLabel);
    }, t.actionFailed);
  };

  /** Reads what would be written and opens it. Nothing is changed; the sheet offers the next step when there is one. */
  const previewInstruction = (target: InstructionTargetStatus, mayApply: boolean): void => {
    void run(instructionRunKey("preview", target), instructionScope(target), async () => {
      const request: InstructionTargetRequest = { hostId: target.hostId, targetId: target.targetId };
      const preview = await client.invoke<InstructionPreviewResult | undefined>(agentHubChannels.instructionPreview, request);
      if (!preview || typeof preview !== "object") throw new Error("empty preview");
      if (!preview.ok) throw new Refusal(readable(preview.message, language) ?? "");
      setConfirm({
        kind: "instruction",
        hostId: target.hostId,
        targetId: target.targetId,
        preview,
        action: instructionDialogAction((preview.target ?? target).state, mayApply),
        unsaved: !mayApply,
      });
      return undefined;
    }, ti.previewFailed);
  };

  const applyInstruction = (target: InstructionTargetStatus, force = false): void => {
    void run(instructionRunKey("apply", target), instructionScope(target), async () => {
      const request: InstructionTargetRequest = force
        ? { hostId: target.hostId, targetId: target.targetId, force: true }
        : { hostId: target.hostId, targetId: target.targetId };
      const result = settle(await client.invoke<AgentHubActionResult>(agentHubChannels.instructionApply, request));
      if (result.needsConfirmation && !force) {
        // The file changed after it was last read: show what would be replaced before anything is.
        setConfirm({
          kind: "instruction",
          hostId: target.hostId,
          targetId: target.targetId,
          preview: { ok: true, existingManaged: result.existingManaged, composedBody: result.composedBody },
          action: result.confirmationReason === "other_profile" ? "rebind" : "overwrite",
          unsaved: false,
        });
        return undefined;
      }
      if (!result.ok) throw refused(result);
      return ti.applied(instructionName(target));
    }, t.actionFailed);
  };

  const removeInstruction = (target: InstructionTargetStatus, force = false): void => {
    void run(instructionRunKey("remove", target), instructionScope(target), async () => {
      const request: InstructionTargetRequest = force
        ? { hostId: target.hostId, targetId: target.targetId, force: true }
        : { hostId: target.hostId, targetId: target.targetId };
      const result = settle(await client.invoke<AgentHubActionResult>(agentHubChannels.instructionRemove, request));
      if (result.needsConfirmation && !force) {
        setConfirm({ kind: "instruction-remove", hostId: target.hostId, targetId: target.targetId });
        return undefined;
      }
      if (!result.ok) throw refused(result);
      return ti.removed(instructionName(target));
    }, t.actionFailed);
  };

  /** A block Moshi wrote can simply be taken out again; one that was edited by hand takes those edits with it. */
  const requestRemoveInstruction = (target: InstructionTargetStatus): void => {
    if (target.state === "drift") setConfirm({ kind: "instruction-remove", hostId: target.hostId, targetId: target.targetId });
    else removeInstruction(target);
  };

  const openProvision = (host: RemoteHostShareStatus): void => {
    if (!runningRef.current) setProvision({ hostId: host.hostId, hostName: host.hostName });
  };

  const setWrite = (mayWrite: boolean): void => {
    void run("write", "write", async () => {
      setWriteDraft(mayWrite);
      try {
        setHosted(await client.invoke<McpPublicStatus>(agentAccessChannels.mcpWriteAllow, mayWrite));
        // Which Skills still wait on this permission is the hub's to say.
        if (hubRef.current && !(await load())) throw new Refusal(t.refreshFailed);
      } finally {
        setWriteDraft(undefined);
      }
      return undefined;
    }, t.scopeFailed);
  };

  const copySetup = (target: McpCopyTarget): void => {
    void run(`copy:${target}`, "manual", async () => {
      const result = await client.invoke<{ ok: boolean } | undefined>(agentAccessChannels.mcpCopy, target);
      if (!result?.ok) throw new Error("not copied");
      return t.copied;
    }, t.copyFailed);
  };

  const regenerate = (): void => {
    void run("regenerate", "manual", async () => {
      setHosted(await client.invoke<McpPublicStatus>(agentAccessChannels.mcpRegenerate));
      return t.regenerated;
    }, t.regenerateFailed);
  };

  const sum = hub ? summarizeHub(hub) : undefined;
  const supported = hub?.supported ?? false;
  const mayWrite = hosted?.mayWrite ?? false;
  const noticeAt = (scope: string): React.JSX.Element | null => (notice?.scope === scope ? <NoticeLine notice={notice} /> : null);
  // Without automatic setup the manual one is the page's only way in, so it starts open.
  const manualOpen = phase === "legacy" || phase === "failed" || (hub !== undefined && !hub.supported);
  // A hub that reports instruction files, or their source, is one that manages them.
  const instructions = hub && (hub.instructions !== undefined || hub.localInstructions !== undefined)
    ? { config: hub.instructions ?? instructionsRead, targets: hub.localInstructions ?? [] }
    : undefined;

  const effectiveHostId = selectedHostId === "local"
    || (hub?.remoteHosts ?? []).some((host) => host.hostId === selectedHostId)
    ? selectedHostId
    : "local";
  const selectedRemoteHost = effectiveHostId === "local"
    ? undefined
    : hub?.remoteHosts?.find((host) => host.hostId === effectiveHostId);
  const selectedHostName = effectiveHostId === "local" ? t.thisMac : (selectedRemoteHost?.hostName ?? effectiveHostId);
  const selectedHostOnline = effectiveHostId === "local" ? true : Boolean(selectedRemoteHost?.connected);

  const canConnectAll = supported && (sum?.ready.length ?? 0) > 0;
  const externalSkillsCount = (hub?.skills.filter((item) => item.source.kind === "managed").length ?? 0)
    + (hub?.discoveredSkills?.filter((item) => {
      if (item.alreadyManaged) return false;
      const p = item.originPath.replace(/\\/gu, "/");
      const isMarketPreview = item.hostId === "local" && item.originClient === "claude-plugin"
        && !p.includes("/.claude/plugins/cache/")
        && (p.includes("/.claude/plugins/marketplaces/") || (hub?.skillMarketplaces ?? []).some((m) => m.kind === "directory" && p.startsWith(m.source.replace(/\\/gu, "/"))));
      return !isMarketPreview && item.hostId === effectiveHostId;
    }).length ?? 0);
  const instructionsAttentionCount = (hub?.localInstructions ?? []).filter(
    (item) => item.state === "not_installed" || item.state === "update_available" || item.state === "drift",
  ).length;
  const showTabs = loading || hub !== undefined;
  const visibleTab = showTabs ? activeTab : "mcp";

  const mcpRow = (target: LocalMcpTargetStatus): React.JSX.Element => {
    const key = `mcp:${target.targetId}`;
    return (
      <McpRow
        key={target.targetId}
        target={target}
        t={t}
        language={language}
        running={running === key}
        blocked={busy && running !== key}
        notice={noticeAt(key)}
        onInstall={() => installTarget(target)}
        onRemove={() => removeTarget(target)}
        onReview={() => setConfirm({ kind: "mcp", targetId: target.targetId, reason: target.state === "other_profile" ? "other_profile" : "conflict" })}
      />
    );
  };

  const snippets = hosted?.url ? [
    { id: "claude-command" as const, label: t.claudeSnippet, button: t.claudeCopy, text: `claude mcp add --scope user --transport http moshi ${hosted.url} --header "Authorization: Bearer ${t.hidden}"` },
    { id: "codex-config" as const, label: t.codexSnippet, button: t.codexCopy, text: `[mcp_servers.moshi]\nurl = "${hosted.url}"\nhttp_headers = { Authorization = "Bearer ${t.hidden}" }` },
  ] : [];

  const confirmTarget = confirm?.kind === "mcp" ? hub?.mcpTargets.find((target) => target.targetId === confirm.targetId) : undefined;
  const confirmRemoteHost = confirm?.kind === "remote-mcp" ? hub?.remoteHosts?.find((host) => host.hostId === confirm.hostId) : undefined;
  const confirmRemoteTarget = confirm?.kind === "remote-mcp"
    ? confirmRemoteHost?.mcpTargets.find((target) => target.targetId === confirm.targetId)
    : undefined;
  const confirmSkill = confirm?.kind === "skill" ? hub?.skills.find((skill) => skill.slug === confirm.slug) : undefined;
  const confirmSkillHost = confirm?.kind === "remote-skill" ? remoteHostOf(confirm.hostId) : undefined;
  const confirmRemoteSkill = confirm?.kind === "remote-skill" ? confirmSkillHost?.skills?.find((skill) => skill.slug === confirm.slug) : undefined;
  // The preview's own reading of the file is newer than the snapshot's.
  const confirmInstruction = confirm?.kind === "instruction" ? confirm.preview.target ?? instructionOf(confirm.hostId, confirm.targetId)
    : confirm?.kind === "instruction-remove" ? instructionOf(confirm.hostId, confirm.targetId)
    : undefined;
  const closeConfirm = (): void => setConfirm(undefined);
  const summaryOf = (target: LocalMcpTargetStatus): string | undefined =>
    readable(target.existingSummary, language) ?? (target.state === "conflict" && target.existingSummary ? t.existingCustomFallback : undefined);

  return (
    <div className="settings-core agent-access-settings" aria-busy={loading || busy}>
      {loading || hub ? (
        <section className="agent-access-settings__section" aria-labelledby={hostsHeadId}>
          <SectionHead
            id={hostsHeadId}
            title={t.hostsTitle}
            description={t.hostsDesc}
            action={(
              <>
                <ActionButton
                  label={t.diagnoseBtn}
                  running={running === "mcp-diagnose"}
                  blocked={loading || (busy && running !== "mcp-diagnose")}
                  onClick={runDiagnostics}
                />
                <ActionButton
                  label={t.refresh}
                  icon={<SettingsIcon name="sync" size={14} />}
                  running={running === "refresh"}
                  blocked={loading || (busy && running !== "refresh")}
                  onClick={refresh}
                />
              </>
            )}
          />
          {loading ? <span className="agent-access-settings__sr" role="status">{t.loading}</span> : null}
          <HostOverviewMatrix
            language={language}
            hub={hub}
            selectedHostId={effectiveHostId}
            busy={busy}
            reconnectingHostId={running?.startsWith("remote-reconnect:") ? running.slice("remote-reconnect:".length) : undefined}
            localAction={(
              <ActionButton
                label={t.connectAll}
                variant={canConnectAll ? "primary" : "default"}
                title={hub && !canConnectAll ? t.connectAllIdle : undefined}
                running={running === "mcp-all"}
                blocked={!canConnectAll || (busy && running !== "mcp-all")}
                onClick={connectAll}
              />
            )}
            onSelectHost={(hostId) => setSelectedHostId(hostId)}
            onProvision={openProvision}
            onReconnect={reconnectRemoteHost}
          />
          {noticeAt("hero")}
          {diagnosticsOpen ? (
            <McpDiagnosticsCard
              t={t}
              language={language}
              diagnostics={diagnostics}
              remoteHosts={hub?.remoteHosts ?? []}
              running={running}
              busy={busy}
              notice={noticeAt("diagnostics")}
              onRerun={runDiagnostics}
              onReconnect={reconnectRemoteHost}
              onClose={() => setDiagnosticsOpen(false)}
            />
          ) : null}
        </section>
      ) : (
        <section className="agent-access-settings__hero" aria-label={t.autoOff}>
          <div className="agent-access-settings__hero-fallback">
            <i className="agent-access-settings__dot" data-tone={phase === "failed" ? "error" : "off"} aria-hidden="true" />
            <div>
              <strong>{t.autoOff}</strong>
              {phase === "failed" && notice?.scope !== "hero" ? <p role="alert" data-tone="error">{t.loadFailed}</p> : <p>{t.autoOffHint}</p>}
            </div>
          </div>
          <div className="agent-access-settings__hero-actions">
            <ActionButton
              label={t.refresh}
              icon={<SettingsIcon name="sync" size={14} />}
              running={running === "refresh"}
              blocked={busy && running !== "refresh"}
              onClick={refresh}
            />
          </div>
          {noticeAt("hero")}
        </section>
      )}

      {showTabs ? (
        <div className="agent-access-settings__host-detail">
          <div className="agent-access-settings__context-bar">
            <div className="agent-access-settings__context-host">
              <span className="agent-access-settings__context-label">{t.currentHostLabel}</span>
              <div className="agent-access-settings__context-host-name">
                <strong>{selectedHostName}</strong>
                {!selectedHostOnline ? <span className="settings-chip settings-chip--warn">{t.hostOfflineReadOnly}</span> : null}
              </div>
            </div>
            <div
              className="agent-access-settings__tabs"
              role="tablist"
              aria-label={t.tabsAria}
              onKeyDown={(event) => {
                const order: ReadonlyArray<"mcp" | "skills" | "instructions"> = instructions
                  ? ["mcp", "skills", "instructions"]
                  : ["mcp", "skills"];
                const currentIndex = order.indexOf(visibleTab);
                if (currentIndex < 0) return;
                let nextIndex: number | undefined;
                if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % order.length;
                else if (event.key === "ArrowLeft") nextIndex = (currentIndex - 1 + order.length) % order.length;
                else if (event.key === "Home") nextIndex = 0;
                else if (event.key === "End") nextIndex = order.length - 1;
                if (nextIndex === undefined) return;
                event.preventDefault();
                const nextTab = order[nextIndex];
                setActiveTab(nextTab);
                document.getElementById(`${tabBaseId}-tab-${nextTab}`)?.focus();
              }}
            >
              <button
                id={`${tabBaseId}-tab-mcp`}
                type="button"
                role="tab"
                className="agent-access-settings__tab"
                aria-selected={visibleTab === "mcp"}
                aria-controls={`${tabBaseId}-panel-mcp`}
                tabIndex={visibleTab === "mcp" ? 0 : -1}
                data-active={visibleTab === "mcp" || undefined}
                onClick={() => setActiveTab("mcp")}
              >
                <span>{t.tabMcp}</span>
                {(sum?.ready.length ?? 0) + (sum?.held.length ?? 0) > 0 ? (
                  <span className="agent-access-settings__tab-badge">{(sum?.ready.length ?? 0) + (sum?.held.length ?? 0)}</span>
                ) : null}
              </button>
              <button
                id={`${tabBaseId}-tab-skills`}
                type="button"
                role="tab"
                className="agent-access-settings__tab"
                aria-selected={visibleTab === "skills"}
                aria-controls={`${tabBaseId}-panel-skills`}
                tabIndex={visibleTab === "skills" ? 0 : -1}
                data-active={visibleTab === "skills" || undefined}
                onClick={() => setActiveTab("skills")}
              >
                <span>{t.tabSkills}</span>
                {externalSkillsCount > 0 ? (
                  <span className="agent-access-settings__tab-badge">{externalSkillsCount}</span>
                ) : null}
              </button>
              {instructions ? (
                <button
                  id={`${tabBaseId}-tab-instructions`}
                  type="button"
                  role="tab"
                  className="agent-access-settings__tab"
                  aria-selected={visibleTab === "instructions"}
                  aria-controls={`${tabBaseId}-panel-instructions`}
                  tabIndex={visibleTab === "instructions" ? 0 : -1}
                  data-active={visibleTab === "instructions" || undefined}
                  onClick={() => setActiveTab("instructions")}
                >
                  <span>{t.tabInstructions}</span>
                  {instructionsAttentionCount > 0 ? (
                    <span className="agent-access-settings__tab-badge">{instructionsAttentionCount}</span>
                  ) : null}
                </button>
              ) : null}
            </div>
          </div>

          <div
            id={`${tabBaseId}-panel-${visibleTab}`}
            role="tabpanel"
            aria-labelledby={`${tabBaseId}-tab-${visibleTab}`}
            className="agent-access-settings__host-detail-body"
          >
            {visibleTab === "mcp" ? (
              <>
                <section className="agent-access-settings__section" aria-labelledby={accessHeadId}>
                  <SectionHead id={accessHeadId} title={t.accessTitle} description={t.accessDesc} />
                  {effectiveHostId === "local" ? (
                    <SettingsGroupCard title={t.mcpTitle} description={t.mcpDesc}>
                      <SettingsSwitchRowControl
                        label={t.allowWrite}
                        description={t.allowWriteHint}
                        checked={writeDraft ?? mayWrite}
                        disabled={!hosted?.configured || (busy && running !== "write")}
                        onChange={setWrite}
                      />
                      {notice?.scope === "write" ? <div className="agent-access-settings__strip"><NoticeLine notice={notice} /></div> : null}
                      {loading ? <ul className="agent-access-settings__rows" aria-hidden="true"><SkeletonRow /><SkeletonRow /></ul> : null}
                      {hub && !hub.supported ? (
                        <div className="agent-access-settings__callout">
                          <div>
                            <strong>{t.unsupportedTitle}</strong>
                            <p>{[readable(hub.unsupportedReason, language), t.unsupportedHint].filter(Boolean).join(" ")}</p>
                          </div>
                          <button type="button" className="settings-button settings-button--small" onClick={() => setManualSeed((seed) => seed + 1)}>{t.openManual}</button>
                        </div>
                      ) : null}
                      {hub?.supported && sum ? (
                        <>
                          {sum.defaults.length ? <ul className="agent-access-settings__rows">{sum.defaults.map(mcpRow)}</ul> : null}
                          {hub.mcpTargets.length === 0 ? <p className="agent-access-settings__empty">{t.mcpEmpty}</p> : null}
                          {sum.managed.length ? (
                            <SettingsDisclosure label={t.managedAccounts(sum.managed.length)}>
                              <ul className="agent-access-settings__rows">{sum.managed.map(mcpRow)}</ul>
                            </SettingsDisclosure>
                          ) : null}
                        </>
                      ) : null}
                    </SettingsGroupCard>
                  ) : null}

                  {hub && hub.remoteHosts !== undefined && (selectedRemoteHost || hub.remoteHosts.length > 0) ? (
                    <RemoteMcpSharingSection
                      hosts={selectedRemoteHost ? [selectedRemoteHost] : hub.remoteHosts}
                      language={language}
                      running={running}
                      busy={busy}
                      noticeAt={noticeAt}
                      onProbe={probeRemoteHost}
                      onEnable={enableRemoteHost}
                      onDisable={disableRemoteHost}
                      onReconnect={reconnectRemoteHost}
                      onUpdatePolicy={updateRemotePolicy}
                      onInstallCli={(host, target) => installRemoteCli(host, target)}
                      onRemoveCli={removeRemoteCli}
                      onReviewCli={(host, target) => setConfirm({
                        kind: "remote-mcp",
                        hostId: host.hostId,
                        targetId: target.targetId,
                        reason: target.state === "other_profile" ? "other_profile" : "conflict",
                      })}
                      onProvision={openProvision}
                      onSyncSkills={syncRemoteSkills}
                      onInstallSkill={(host, skill) => requestRemoteSkill(host, skill, false)}
                      onOverwriteSkill={(host, skill) => requestRemoteSkill(host, skill, true)}
                      onRemoveSkill={(host, skill) => removeRemoteSkill(host, skill)}
                    />
                  ) : null}

                  {effectiveHostId === "local" ? (
                    <div className="agent-access-settings__advanced" ref={advanced}>
                      <SettingsGroupCard>
                        <SettingsDisclosure key={manualOpen ? `open-${manualSeed}` : "closed"} label={t.advanced} defaultOpen={manualOpen}>
                          <div className="agent-access-settings__manual">
                            <p className="agent-access-settings__manual-intro">{t.manualIntro}</p>
                            <div className="agent-access-settings__manual-status">
                              <Badge tone={hosted?.running ? "ok" : "off"}>{hosted?.running ? t.running : t.stopped}</Badge>
                              <Badge tone={hosted?.configured ? "ok" : "off"}>{hosted?.configured ? t.configured : t.missing}</Badge>
                              <Badge tone={mayWrite ? "info" : "off"}>{mayWrite ? t.readWrite : t.readOnly}</Badge>
                              {hosted?.url ? <code className="agent-access-settings__url">{hosted.url}</code> : null}
                            </div>
                            {snippets.length === 0 ? <p className="agent-access-settings__manual-intro">{t.manualOffline}</p> : null}
                            {snippets.map((snippet) => (
                              <div key={snippet.id} className="agent-access-settings__snippet">
                                <div className="agent-access-settings__snippet-head">
                                  <span>{snippet.label}</span>
                                  <ActionButton
                                    label={snippet.button}
                                    running={running === `copy:${snippet.id}`}
                                    blocked={!hosted?.running || !hosted.configured || (busy && running !== `copy:${snippet.id}`)}
                                    onClick={() => copySetup(snippet.id)}
                                  />
                                </div>
                                <pre>{snippet.text}</pre>
                              </div>
                            ))}
                            <div className="agent-access-settings__snippet">
                              <div className="agent-access-settings__snippet-head"><span>{t.proxy}</span></div>
                              <pre>export NO_PROXY=127.0.0.1,localhost,$NO_PROXY</pre>
                            </div>
                            <div className="agent-access-settings__token">
                              <span>
                                <strong>{t.token}</strong>
                                <small>{t.tokenHint}</small>
                              </span>
                              <ActionButton
                                label={t.regenerate}
                                variant="danger"
                                running={running === "regenerate"}
                                blocked={!hosted?.configured || (busy && running !== "regenerate")}
                                onClick={() => setConfirm({ kind: "regenerate" })}
                              />
                            </div>
                            {noticeAt("manual")}
                          </div>
                        </SettingsDisclosure>
                      </SettingsGroupCard>
                    </div>
                  ) : null}
                </section>

                {hub && hub.customMcpCatalog !== undefined ? (
                  <CustomMcpCatalogSection
                    language={language}
                    catalog={hub.customMcpCatalog}
                    remoteHosts={hub.remoteHosts ?? []}
                    selectedHostId={effectiveHostId}
                    selectedHostName={selectedHostName}
                    selectedHostOnline={selectedHostOnline}
                    running={running}
                    busy={busy}
                    noticeAt={noticeAt}
                    onSave={saveCustomMcp}
                    onDelete={deleteCustomMcp}
                    onSync={syncCustomMcp}
                  />
                ) : null}
              </>
            ) : null}

            {visibleTab === "skills" ? (
              <SkillsHubSection
                language={language}
                supported={supported}
                mayWrite={mayWrite}
                selectedHostId={effectiveHostId}
                selectedHostName={selectedHostName}
                selectedHostOnline={selectedHostOnline}
                skills={hub?.skills ?? []}
                discoveredSkills={hub?.discoveredSkills ?? []}
                skillMarketplaces={hub?.skillMarketplaces ?? []}
                remoteHosts={hub?.remoteHosts ?? []}
                running={running}
                busy={busy}
                noticeAt={noticeAt}
                onScan={scanSkills}
                onCheckUpdates={checkSkillUpdates}
                onSyncAllLocal={syncAll}
                onSyncAllRemote={syncRemoteSkills}
                onDistribute={distributeSkills}
                onInstallLocal={(skill) => installSkill(skill)}
                onRemoveLocal={(skill) => removeSkill(skill)}
                onOverwriteLocal={(skill) => setConfirm({ kind: "skill", slug: skill.slug, action: "install" })}
                onInstallRemote={(host, skill) => requestRemoteSkill(host, skill, false)}
                onOverwriteRemote={(host, skill) => requestRemoteSkill(host, skill, true)}
                onRemoveRemote={(host, skill) => removeRemoteSkill(host, skill)}
                onAdopt={adoptSkill}
                onUpdateConfig={updateManagedSkillConfig}
                onPull={pullManagedSkill}
                onDeleteManaged={deleteManagedSkill}
                onSaveMarketplace={saveMarketplace}
                onDeleteMarketplace={deleteMarketplace}
              />
            ) : null}

            {visibleTab === "instructions" && hub && instructions ? (
              <GlobalInstructionsSection
                language={language}
                selectedHostId={effectiveHostId}
                persistedEditor={instructionsEditor}
                onPersistedEditorChange={(updater) => setInstructionsEditor(updater)}
                config={instructions.config}
                localTargets={instructions.targets}
                remoteHosts={hub.remoteHosts ?? []}
                running={running}
                busy={busy}
                noticeAt={noticeAt}
                onSave={saveInstructions}
                onApplyScope={applyInstructionsScope}
                onSyncLocal={syncLocalInstructions}
                onSyncScope={syncInstructionsScope}
                onPreview={previewInstruction}
                onApply={(target) => applyInstruction(target)}
                onRemove={requestRemoveInstruction}
              />
            ) : null}
          </div>
        </div>
      ) : (
        <section className="agent-access-settings__section" aria-labelledby={accessHeadId}>
          <SectionHead id={accessHeadId} title={t.accessTitle} description={t.accessDesc} />
          <SettingsGroupCard title={t.mcpTitle} description={t.mcpDesc}>
            <SettingsSwitchRowControl
              label={t.allowWrite}
              description={t.allowWriteHint}
              checked={writeDraft ?? mayWrite}
              disabled={!hosted?.configured || (busy && running !== "write")}
              onChange={setWrite}
            />
            {notice?.scope === "write" ? <div className="agent-access-settings__strip"><NoticeLine notice={notice} /></div> : null}
          </SettingsGroupCard>
          <div className="agent-access-settings__advanced" ref={advanced}>
            <SettingsGroupCard>
              <SettingsDisclosure key={manualOpen ? `open-${manualSeed}` : "closed"} label={t.advanced} defaultOpen={manualOpen}>
                <div className="agent-access-settings__manual">
                  <p className="agent-access-settings__manual-intro">{t.manualIntro}</p>
                  <div className="agent-access-settings__manual-status">
                    <Badge tone={hosted?.running ? "ok" : "off"}>{hosted?.running ? t.running : t.stopped}</Badge>
                    <Badge tone={hosted?.configured ? "ok" : "off"}>{hosted?.configured ? t.configured : t.missing}</Badge>
                    <Badge tone={mayWrite ? "info" : "off"}>{mayWrite ? t.readWrite : t.readOnly}</Badge>
                    {hosted?.url ? <code className="agent-access-settings__url">{hosted.url}</code> : null}
                  </div>
                  {snippets.length === 0 ? <p className="agent-access-settings__manual-intro">{t.manualOffline}</p> : null}
                  {snippets.map((snippet) => (
                    <div key={snippet.id} className="agent-access-settings__snippet">
                      <div className="agent-access-settings__snippet-head">
                        <span>{snippet.label}</span>
                        <ActionButton
                          label={snippet.button}
                          running={running === `copy:${snippet.id}`}
                          blocked={!hosted?.running || !hosted.configured || (busy && running !== `copy:${snippet.id}`)}
                          onClick={() => copySetup(snippet.id)}
                        />
                      </div>
                      <pre>{snippet.text}</pre>
                    </div>
                  ))}
                  <div className="agent-access-settings__snippet">
                    <div className="agent-access-settings__snippet-head"><span>{t.proxy}</span></div>
                    <pre>export NO_PROXY=127.0.0.1,localhost,$NO_PROXY</pre>
                  </div>
                  <div className="agent-access-settings__token">
                    <span>
                      <strong>{t.token}</strong>
                      <small>{t.tokenHint}</small>
                    </span>
                    <ActionButton
                      label={t.regenerate}
                      variant="danger"
                      running={running === "regenerate"}
                      blocked={!hosted?.configured || (busy && running !== "regenerate")}
                      onClick={() => setConfirm({ kind: "regenerate" })}
                    />
                  </div>
                  {noticeAt("manual")}
                </div>
              </SettingsDisclosure>
            </SettingsGroupCard>
          </div>
        </section>
      )}

      <section className="display-settings__section" aria-label={t.providersAria}>
        <div className="settings-row">
          <span>
            <strong>{t.providersTitle}</strong>
            <small>{t.providersHint}</small>
          </span>
          {onOpenProviders ? (
            <button type="button" className="settings-core__button" onClick={onOpenProviders}>
              {t.openProviders}
            </button>
          ) : null}
        </div>
      </section>

      {confirm?.kind === "regenerate" ? (
        <ConfirmDialog title={t.regenerateTitle} cancelLabel={t.cancel} confirmLabel={t.regenerateConfirm} onCancel={closeConfirm} onConfirm={() => { closeConfirm(); regenerate(); }}>
          <p>{t.regenerateWarning}</p>
          {hub ? <p>{t.regenerateManaged}</p> : null}
        </ConfirmDialog>
      ) : null}
      {confirm?.kind === "mcp" && confirmTarget ? (
        <ConfirmDialog
          title={confirm.reason === "other_profile" ? t.rebindTitle(targetName(confirmTarget)) : t.conflictTitle(targetName(confirmTarget))}
          cancelLabel={t.cancel}
          confirmLabel={t.overwriteConfirm}
          onCancel={closeConfirm}
          onConfirm={() => { closeConfirm(); installTarget(confirmTarget, true); }}
        >
          <p>{confirm.reason === "other_profile" ? t.rebindRisk(targetName(confirmTarget)) : t.conflictRisk}</p>
          <Facts rows={[
            [t.factFile, <code title={confirmTarget.configPath}>{compactPath(confirmTarget.configPath)}</code>],
            confirm.reason === "other_profile" && readable(confirmTarget.detectedProfile, language) ? [t.factBound, <code>{readable(confirmTarget.detectedProfile, language)}</code>] : undefined,
            summaryOf(confirmTarget) ? [t.factCurrent, <code>{summaryOf(confirmTarget)}</code>] : undefined,
            [t.factAfter, t.factAfterValue(hub?.profile ?? "")],
            readable(confirmTarget.detail, language) ? [t.factDetail, readable(confirmTarget.detail, language)] : undefined,
          ]} />
        </ConfirmDialog>
      ) : null}
      {confirm?.kind === "remote-mcp" && confirmRemoteHost && confirmRemoteTarget ? (
        <ConfirmDialog
          title={confirm.reason === "other_profile"
            ? t.rebindTitle(`${confirmRemoteHost.hostName} · ${clientOf(confirmRemoteTarget).label}`)
            : t.conflictTitle(`${confirmRemoteHost.hostName} · ${clientOf(confirmRemoteTarget).label}`)}
          cancelLabel={t.cancel}
          confirmLabel={t.overwriteConfirm}
          onCancel={closeConfirm}
          onConfirm={() => {
            closeConfirm();
            installRemoteCli(confirmRemoteHost, confirmRemoteTarget, true);
          }}
        >
          <p>{confirm.reason === "other_profile"
            ? t.rebindRisk(`${confirmRemoteHost.hostName} · ${clientOf(confirmRemoteTarget).label}`)
            : t.conflictRisk}</p>
          <Facts rows={[
            [t.factFile, <code title={confirmRemoteTarget.configPath}>{compactPath(confirmRemoteTarget.configPath)}</code>],
            confirm.reason === "other_profile" && readable(confirmRemoteTarget.detectedProfile, language)
              ? [t.factBound, <code>{readable(confirmRemoteTarget.detectedProfile, language)}</code>]
              : undefined,
            summaryOf(confirmRemoteTarget) ? [t.factCurrent, <code>{summaryOf(confirmRemoteTarget)}</code>] : undefined,
            [t.factAfter, t.factAfterValue(hub?.profile ?? "")],
            readable(confirmRemoteTarget.detail, language) ? [t.factDetail, readable(confirmRemoteTarget.detail, language)] : undefined,
          ]} />
        </ConfirmDialog>
      ) : null}
      {confirm?.kind === "skill" && confirmSkill ? (
        <ConfirmDialog
          title={confirm.action === "uninstall" ? t.skillRemoveTitle(skillName(confirmSkill, language)) : t.skillTitle(skillName(confirmSkill, language))}
          cancelLabel={t.cancel}
          confirmLabel={confirm.action === "uninstall" ? t.skillRemoveConfirm : t.overwriteConfirm}
          onCancel={closeConfirm}
          onConfirm={() => {
            const action = confirm.action;
            closeConfirm();
            if (action === "uninstall") removeSkill(confirmSkill, true);
            else installSkill(confirmSkill, true);
          }}
        >
          <p>{confirm.action === "uninstall" ? t.skillRemoveRisk : t.skillRisk}</p>
          <Facts rows={[
            [t.factFolder, <code>{compactPath(placementsOf(confirmSkill)[0]?.path ?? "")}</code>],
            readable(confirmSkill.detail, language) ? [t.factDetail, readable(confirmSkill.detail, language)] : undefined,
          ]} />
        </ConfirmDialog>
      ) : null}
      {confirm?.kind === "remote-skill" && confirmSkillHost && confirmRemoteSkill ? (
        <ConfirmDialog
          wide={confirm.custom && confirm.action === "install"}
          title={confirm.action === "uninstall" ? t.remoteSkillRemoveTitle(skillName(confirmRemoteSkill, language), confirmSkillHost.hostName)
            : confirm.custom ? t.customTitle(skillName(confirmRemoteSkill, language), confirmSkillHost.hostName)
            : t.remoteSkillTitle(skillName(confirmRemoteSkill, language), confirmSkillHost.hostName)}
          cancelLabel={t.cancel}
          confirmLabel={confirm.action === "uninstall" ? t.skillRemoveConfirm
            : !confirm.custom ? t.overwriteConfirm
            : confirm.force ? t.customOverwriteConfirm : t.customConfirm}
          // Sending a Skill somewhere new destroys nothing; replacing or deleting what is there does.
          confirmTone={confirm.force ? "danger" : "primary"}
          onCancel={closeConfirm}
          onConfirm={() => {
            const request = confirm;
            closeConfirm();
            if (request.action === "uninstall") removeRemoteSkill(confirmSkillHost, confirmRemoteSkill, true);
            else installRemoteSkill(confirmSkillHost, confirmRemoteSkill, { force: request.force, confirmKbEntry: request.custom });
          }}
        >
          {confirm.custom && confirm.action === "install" ? (
            <CustomSkillReview skill={confirmRemoteSkill} snippet={confirm.snippet} hosts={hub?.remoteHosts ?? []} language={language} />
          ) : null}
          {confirm.force ? (
            <p>{confirm.action === "uninstall" ? t.remoteSkillRemoveRisk : confirm.custom ? t.customOverwriteRisk : t.remoteSkillRisk}</p>
          ) : null}
          <Facts rows={[
            [t.factHost, confirmSkillHost.hostName],
            [t.factFolder, <code>{`~/.agents/skills/${confirmRemoteSkill.slug}`}</code>],
            confirm.force && readable(confirmRemoteSkill.detail, language) ? [t.factDetail, readable(confirmRemoteSkill.detail, language)] : undefined,
          ]} />
        </ConfirmDialog>
      ) : null}
      {confirm?.kind === "instruction" && confirmInstruction ? (
        <ConfirmDialog
          role="dialog"
          wide
          title={confirm.action === "overwrite" ? ti.driftTitle(instructionName(confirmInstruction))
            : confirm.action === "rebind" ? ti.rebindTitle(instructionName(confirmInstruction))
            : ti.previewTitle(instructionName(confirmInstruction))}
          cancelLabel={confirm.action === "none" ? ti.close : t.cancel}
          confirmLabel={confirm.action === "apply" ? ti.apply
            : confirm.action === "update" ? ti.update
            : confirm.action === "overwrite" ? ti.confirmOverwrite
            : confirm.action === "rebind" ? ti.confirmRebind
            : undefined}
          confirmTone={confirm.action === "overwrite" || confirm.action === "rebind" ? "danger" : "primary"}
          onCancel={closeConfirm}
          onConfirm={() => {
            const force = confirm.action === "overwrite" || confirm.action === "rebind";
            closeConfirm();
            applyInstruction(confirmInstruction, force);
          }}
        >
          <InstructionPreview preview={confirm.preview} target={confirmInstruction} action={confirm.action} unsaved={confirm.unsaved} language={language} />
        </ConfirmDialog>
      ) : null}
      {confirm?.kind === "instruction-remove" && confirmInstruction ? (
        <ConfirmDialog
          title={ti.removeTitle(instructionName(confirmInstruction))}
          cancelLabel={t.cancel}
          confirmLabel={ti.confirmRemove}
          onCancel={closeConfirm}
          onConfirm={() => { closeConfirm(); removeInstruction(confirmInstruction, true); }}
        >
          <p>{ti.removeRisk}</p>
          <Facts rows={[
            [ti.factFile, <code title={confirmInstruction.filePath}>{compactPath(confirmInstruction.filePath)}</code>],
            readable(confirmInstruction.detail, language) ? [t.factDetail, readable(confirmInstruction.detail, language)] : undefined,
          ]} />
        </ConfirmDialog>
      ) : null}
      {provision ? (
        <RemoteProvisionModal
          client={client}
          language={language}
          host={provision}
          hosts={hub?.remoteHosts ?? []}
          onSnapshot={(value) => {
            const snapshot = asSnapshot(value);
            if (snapshot) apply(snapshot);
            return snapshot !== undefined;
          }}
          onClose={(stale) => {
            setProvision(undefined);
            // The wizard looked at, or changed, the host without leaving a snapshot: read it again.
            if (stale) void load();
          }}
        />
      ) : null}
    </div>
  );
}

function NoticeLine({ notice }: { notice: Notice }): React.JSX.Element {
  return <p className="agent-access-settings__notice" data-tone={notice.tone} role={notice.tone === "error" ? "alert" : "status"}>{notice.text}</p>;
}

function SkeletonRow(): React.JSX.Element {
  return (
    <li className="agent-access-settings__row">
      <span className="agent-access-settings__bone agent-access-settings__bone--mark" />
      <div className="agent-access-settings__row-main">
        <span className="agent-access-settings__bone agent-access-settings__bone--title" />
        <span className="agent-access-settings__bone agent-access-settings__bone--hint" />
      </div>
    </li>
  );
}

function McpRow({ target, t, language, running, blocked, notice, onInstall, onRemove, onReview }: {
  target: LocalMcpTargetStatus;
  t: Copy;
  language: Language;
  running: boolean;
  blocked: boolean;
  notice: ReactNode;
  onInstall(): void;
  onRemove(): void;
  onReview(): void;
}): React.JSX.Element {
  const noteId = useId();
  const name = targetName(target);
  const detectedProfile = readable(target.detectedProfile, language);
  const note = target.state === "outdated" ? t.noteOutdated
    : target.state === "other_profile" ? (detectedProfile ? t.noteOtherProfile(detectedProfile) : t.noteOtherProfileUnknown)
    : target.state === "conflict" ? t.noteConflict
    : target.state === "cli_missing" ? t.noteCliMissing(clientOf(target).command)
    : target.state === "parse_error" ? t.noteParseError
    : undefined;
  const showsEntry = target.state === "outdated" || target.state === "other_profile" || target.state === "conflict";
  const detail = target.state === "conflict" || target.state === "parse_error" ? readable(target.detail, language) : undefined;
  const action = target.state === "installed" ? { label: t.disconnect, variant: "ghost" as const, onClick: onRemove }
    : target.state === "outdated" ? { label: t.upgrade, onClick: onInstall }
    : target.state === "other_profile" || target.state === "conflict" ? { label: t.review, onClick: onReview }
    : { label: t.connect, onClick: onInstall };
  // Nothing to write to until the CLI exists and its config parses; the note says what to do instead.
  const unavailable = target.state === "cli_missing" || target.state === "parse_error";
  const existingSummary = readable(target.existingSummary, language)
    ?? (target.state === "conflict" && target.existingSummary ? t.existingCustomFallback : undefined);
  return (
    <li className="agent-access-settings__row" data-state={target.state}>
      <AgentGlyph agent={target.client} size="md" showTitle={false} />
      <div className="agent-access-settings__row-main">
        <div className="agent-access-settings__row-title">
          <strong>{clientOf(target).label}</strong>
          <span>{target.isDefaultAccount ? t.defaultAccount : target.accountLabel}</span>
        </div>
        <span className="agent-access-settings__path" title={target.configPath}>{compactPath(target.configPath)}</span>
        {note ? <p className="agent-access-settings__row-note" id={noteId} data-tone={MCP_TONE[target.state]}>{note}</p> : null}
        {showsEntry && existingSummary ? (
          <p className="agent-access-settings__row-entry"><span>{t.currentEntry}</span><code>{existingSummary}</code></p>
        ) : null}
        {detail ? <p className="agent-access-settings__row-detail">{detail}</p> : null}
        {notice}
      </div>
      <Badge tone={MCP_TONE[target.state]}>{t.mcpState[target.state] ?? target.state}</Badge>
      <ActionButton
        label={action.label}
        ariaLabel={`${action.label} ${name}`}
        variant={action.variant}
        describedBy={note ? noteId : undefined}
        running={running}
        blocked={blocked || unavailable}
        onClick={action.onClick}
      />
    </li>
  );
}

/** Where a Skill sits, or will sit once installed, when the hub has not listed its placements yet. */
function placementsOf(skill: LocalSkillAssetStatus): readonly SkillPlacementStatus[] {
  if (skill.placements.length) return skill.placements;
  return [
    { agent: "canonical", path: `~/.agents/skills/${skill.slug}`, mode: "canonical", ok: false },
    { agent: "claude", path: `~/.claude/skills/${skill.slug}`, mode: "symlink", ok: false },
    { agent: "agy", path: `~/.gemini/config/skills/${skill.slug}`, mode: "symlink", ok: false },
  ];
}

function McpDiagnosticsCard({
  t,
  language,
  diagnostics,
  remoteHosts,
  running,
  busy,
  notice,
  onRerun,
  onReconnect,
  onClose,
}: {
  t: Copy;
  language: Language;
  diagnostics: McpDiagnosticsResult | undefined;
  remoteHosts: readonly RemoteHostShareStatus[];
  running: string | undefined;
  busy: boolean;
  notice: ReactNode;
  onRerun(): void;
  onReconnect(host: RemoteHostShareStatus): void;
  onClose(): void;
}): React.JSX.Element {
  const diagnosing = running === "mcp-diagnose";
  return (
    <SettingsGroupCard
      title={t.diagnoseTitle}
      description={t.diagnoseDesc}
      action={(
        <div className="agent-access-settings__actions">
          <ActionButton
            label={t.diagnoseRun}
            running={diagnosing}
            blocked={busy && !diagnosing}
            onClick={onRerun}
          />
          <button type="button" className="settings-button settings-button--small settings-button--ghost" onClick={onClose}>
            {t.diagnoseClose}
          </button>
        </div>
      )}
    >
      {notice ? <div className="agent-access-settings__strip">{notice}</div> : null}
      {diagnostics ? (
        <div className="agent-access-settings__diagnostics">
          <div className="agent-access-settings__diag-summary">
            <Badge tone={diagnostics.localSocketReady ? "ok" : "error"}>
              {t.diagnoseSocket}: {diagnostics.localSocketReady ? t.running : t.stopped}
            </Badge>
            {diagnostics.shimReady !== undefined || diagnostics.shimError ? (
              <Badge tone={diagnostics.shimReady !== false && !diagnostics.shimError ? "ok" : "error"}>
                {t.diagnoseShim}: {diagnostics.shimReady !== false && !diagnostics.shimError ? t.diagnoseShimReady : t.diagnoseShimFailed}
              </Badge>
            ) : null}
            {diagnostics.localSocketPath ? (
              <code className="agent-access-settings__url" title={diagnostics.localSocketPath}>
                {compactPath(diagnostics.localSocketPath)}
              </code>
            ) : null}
            {diagnostics.hostedUrl ? <code className="agent-access-settings__url">{diagnostics.hostedUrl}</code> : null}
          </div>
          {diagnostics.localSocketError ? (
            <p className="agent-access-settings__row-note" data-tone="error">
              {readable(diagnostics.localSocketError, language) ?? t.diagnoseFailed}
            </p>
          ) : null}
          {diagnostics.shimError ? (
            <p className="agent-access-settings__row-note" data-tone="error">
              {readable(diagnostics.shimError, language) ?? t.diagnoseShimFailed}
            </p>
          ) : null}

          <div className="agent-access-settings__diag-block">
            <strong>{t.diagnoseTools(diagnostics.tools.length)}</strong>
            {diagnostics.toolsError ? (
              <p className="agent-access-settings__row-note" data-tone="error">
                {readable(diagnostics.toolsError, language) ?? t.diagnoseToolsErrorFallback}
              </p>
            ) : diagnostics.tools.length === 0 ? (
              <p className="agent-access-settings__row-note" data-tone="off">{t.diagnoseToolsEmpty}</p>
            ) : (
              <ul className="agent-access-settings__diag-tools">
                {diagnostics.tools.map((tool) => (
                  <li key={tool.name}>
                    <code>{tool.name}</code>
                    {tool.writeAction ? <span className="settings-chip settings-chip--warn">{t.diagnoseWriteTag}</span> : null}
                    {readable(tool.description, language) ? <span>{readable(tool.description, language)}</span> : null}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="agent-access-settings__diag-block">
            <strong>{t.diagnoseRemotes}</strong>
            {diagnostics.remotes.length === 0 ? (
              <p className="agent-access-settings__row-note" data-tone="off">{t.diagnoseNoRemotes}</p>
            ) : (
              <ul className="agent-access-settings__diag-remotes">
                {diagnostics.remotes.map((remote) => {
                  const hostRecord = remoteHosts.find((item) => item.hostId === remote.hostId);
                  const hasError = Boolean(remote.error) || remote.relayState === "error";
                  const tone = !remote.connected ? "off"
                    : hasError ? "error"
                    : remote.relayState === "connected" ? "ok"
                    : remote.enabled ? "info" : "off";
                  const reconnectKey = `remote-reconnect:${remote.hostId}`;
                  return (
                    <li key={remote.hostId} className="agent-access-settings__diag-remote-row">
                      <div className="agent-access-settings__diag-remote-info">
                        <strong>{remote.hostName}</strong>
                        <Badge tone={tone}>{remote.relayState}</Badge>
                        {remote.latencyMs !== undefined ? <span className="settings-chip">{t.diagnoseLatency(remote.latencyMs)}</span> : null}
                        {remote.toolCount !== undefined ? <span className="settings-chip">{t.diagnoseToolCount(remote.toolCount)}</span> : null}
                        {remote.error ? (
                          <span className="agent-access-settings__row-note" data-tone="error">
                            {readable(remote.error, language) ?? t.diagnoseRemoteErrorFallback}
                          </span>
                        ) : null}
                      </div>
                      {hostRecord && remote.enabled && remote.connected && (remote.relayState !== "connected" || hasError) ? (
                        <ActionButton
                          label={t.diagnoseReconnect}
                          running={running === reconnectKey}
                          blocked={busy && running !== reconnectKey}
                          onClick={() => onReconnect(hostRecord)}
                        />
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      ) : null}
    </SettingsGroupCard>
  );
}

function Facts({ rows }: { rows: ReadonlyArray<readonly [string, ReactNode] | undefined> }): React.JSX.Element {
  return (
    <dl className="agent-access-settings__facts">
      {rows.map((row) => (row ? <div key={row[0]}><dt>{row[0]}</dt><dd>{row[1]}</dd></div> : null))}
    </dl>
  );
}

/**
 * A destructive step asks first. Focus opens on the safe button, so a held Enter cannot confirm,
 * stays inside while the sheet is up, and returns to what opened it. Keys stop here: the settings
 * window behind must not act on Escape or its own shortcuts.
 *
 * The same sheet shows a preview: then it is a plain dialog, wide enough for two columns of text,
 * and without a second button when there is nothing to do next.
 */
function ConfirmDialog({ title, cancelLabel, confirmLabel, children, onCancel, onConfirm, role = "alertdialog", wide = false, confirmTone = "danger" }: {
  title: string;
  cancelLabel: string;
  confirmLabel?: string;
  children: ReactNode;
  onCancel(): void;
  onConfirm(): void;
  role?: "alertdialog" | "dialog";
  wide?: boolean;
  /** `danger` replaces or deletes something; `primary` only adds. */
  confirmTone?: "danger" | "primary";
}): React.JSX.Element {
  const titleId = useId();
  const bodyId = useId();
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const opener = document.activeElement;
    cancel.current?.focus();
    return () => { if (opener instanceof HTMLElement && opener.isConnected) opener.focus(); };
  }, []);
  return (
    <div className="agent-access-settings__backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel(); }}>
      <section
        className={`agent-access-settings__confirm${wide ? " agent-access-settings__confirm--wide" : ""}`}
        role={role}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={role === "alertdialog" ? bodyId : undefined}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Escape") { event.preventDefault(); onCancel(); }
          if (event.key === "Tab") {
            event.preventDefault();
            // Buttons, and the scrolling text of a preview, excluding hidden elements inside closed <details>.
            const stops = [...event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), summary, [tabindex='0']")]
              .filter((el) => {
                const closed = el.closest("details:not([open])");
                return !closed || (el.tagName === "SUMMARY" && el.parentElement === closed);
              });
            const at = stops.indexOf(document.activeElement as HTMLElement);
            const next = at < 0 ? (event.shiftKey ? stops.length - 1 : 0) : (at + (event.shiftKey ? -1 : 1) + stops.length) % stops.length;
            stops[next]?.focus();
          }
        }}
      >
        <h2 id={titleId}>{title}</h2>
        <div className="agent-access-settings__confirm-body" id={bodyId}>{children}</div>
        <div className="agent-access-settings__confirm-actions">
          <button ref={cancel} type="button" className="settings-button" onClick={onCancel}>{cancelLabel}</button>
          {confirmLabel ? (
            <button
              type="button"
              className={`settings-button ${confirmTone === "danger" ? "agent-access-settings__destructive" : "settings-button--primary"}`}
              onClick={onConfirm}
            >
              {confirmLabel}
            </button>
          ) : null}
        </div>
      </section>
    </div>
  );
}
