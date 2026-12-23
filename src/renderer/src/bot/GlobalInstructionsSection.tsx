import { Fragment, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import type { Language } from "../../../shared/contracts";
import type {
  AgentHubClientId,
  GlobalInstructionsConfig,
  HostClientInstructionsMap,
  InstructionPreviewResult,
  InstructionSyncState,
  InstructionTargetStatus,
  InstructionsSaveRequest,
  RemoteHostShareStatus,
} from "../../../shared/settings/agent-hub-channels";
import { SettingsDisclosure, SettingsGroupCard, SettingsSegmented } from "../forms/orca-settings-controls";
import { AgentGlyph } from "../shell/icons";
import {
  CLIENT_LABEL,
  RunButton,
  SectionHead,
  StatusBadge,
  compactPath,
  formatTargetKey,
  readable,
  type Tone,
} from "./RemoteMcpSharingSection";

const zh = {
  title: "全局指令",
  desc: (claude: ReactNode, codex: ReactNode, agy: ReactNode): ReactNode => <>只管理用户级的 {claude}、{codex} 与 {agy}：ELO 把下面的内容写成一个受管块，块外的内容保持原样。绝不碰项目 Git 仓库，经软链落进任何仓库的文件会被自动拦截。</>,

  editorTitle: "指令内容",
  editorDesc: "先选作用域（全局或单台主机）再选对象，保存后可直接应用到对应目标。",
  placement: "插入位置",
  placementBottom: "底部",
  placementTop: "顶部",
  scopeLabel: "作用域",
  scopeGlobal: "全局（所有主机）",
  scopeLocal: "本机 Mac",
  scopeOfflineSuffix: "（离线）",
  scopeConfiguredSuffix: " · 已配置",
  cliLabel: "对象",
  cliAll: "通用",
  hintGlobalAll: "写入所有主机的 Claude Code、Codex 与 Antigravity 受管块。",
  hintGlobalClient: (client: string) => `追加到所有主机的 ${client} 受管块，接在全局通用指令之后；留空表示仅用全局通用。`,
  hintHostAll: (host: string) => `仅追加到「${host}」的 Claude Code、Codex 与 Antigravity，接在全局指令之后；留空表示继承全局。`,
  hintHostClient: (host: string, client: string) => `仅追加到「${host}」的 ${client}，接在全局与该主机通用指令之后；留空表示继承全局。`,
  commonLabel: "通用指令",
  commonPlaceholder: "写给所有 Agent 的长期约定，例如：\n- 回答使用中文\n- 提交前先跑测试\n- 不要直接推送到 main",
  overridePlaceholder: "留空则继承全局指令；填写内容会追加在全局指令之后",
  chars: (count: number) => `${count} 字符`,
  configuredCount: (count: number) => `已配置 ${count} 处`,
  dirty: "有未保存的修改",
  revert: "还原",
  revertConfirmTitle: "放弃未保存的指令修改？",
  revertConfirmDesc: "还原后会丢弃当前尚未保存的编辑内容，恢复为上次已保存的版本。",
  revertConfirmAction: "放弃修改",
  applyGlobalTitle: "应用到全局（本机 + 所有在线远程主机）？",
  applyGlobalDesc: (count: number) => `这会把当前全局指令写入本机 Mac 以及 ${count} 台在线远程主机的 CLI 指令文件。`,
  applyGlobalConfirm: "确认应用到全局",
  cancel: "取消",
  save: "保存配置",
  saveIdle: "没有需要保存的修改",
  applyScope: "应用",
  saveAndApply: "保存并应用",
  applyScopeEmpty: "当前作用域没有可应用的指令内容",
  applyScopeOffline: "所选主机当前离线，连接 SSH 后才能应用",
  appliedScopeGlobal: "已同步本机及所有在线远程主机的全局指令。有漂移或被拦截的保持原样。",
  appliedScopeHost: (host: string) => `已将全局指令应用到「${host}」。重启正在运行的 Agent 后生效。`,

  targetsTitle: "同步目标",
  targetsDesc: "受管块写进这些文件。每个文件都可以单独预览、同步或移除。",
  groupLocal: "本机 Mac",
  offlineTag: "主机离线",
  syncLocal: "同步本机默认",
  syncLocalIdle: "本机默认的指令文件已是最新",
  syncAll: "全部同步",
  syncAllIdle: "没有需要同步的目标",
  saveFirst: "先保存上方的修改",
  dirtyNote: "上方有未保存的修改：同步和预览用的仍是已保存的版本。",
  defaultAccount: "系统默认",
  managed: (count: number) => `托管账号的指令文件（${count}）`,
  uninspected: (count: number) => `还有 ${count} 台远程主机尚未检查。在上方「远程服务器知识库共享」里检查环境或运行装配向导后，会显示在这里。`,
  noTargets: "没有读取到可以同步的指令文件。",
  hostOffline: "主机离线，连接 SSH 后才能操作",
  state: {
    installed: "已同步",
    update_available: "可更新",
    drift: "已漂移",
    other_profile: "属于其他配置",
    malformed_fence: "标记损坏",
    git_repo_blocked: "已拦截",
    not_installed: "未同步",
    empty_source: "未填写指令",
  } satisfies Record<InstructionSyncState, string>,
  noteUpdate: "已保存的指令比文件里的受管块新。",
  noteDrift: "文件里的受管块被手工改过，ELO 不会静默覆盖它。",
  noteOtherProfile: (profile: string) => `这个受管块是另一个 ELO 配置「${profile}」写入的，确认后才会改写。`,
  noteOtherProfileUnknown: "这个受管块是另一个 ELO 配置写入的，确认后才会改写。",
  noteMalformed: "受管块的起止标记重复或不成对，ELO 不会改动这个文件。手工修正后点「刷新状态」。",
  noteGitBlocked: "这个文件经软链落在一个 Git 仓库里。ELO 不写入项目仓库，所以不会同步它。",
  noteEmpty: "还没有保存任何指令内容，先在上方填写并保存。",
  noteNewFile: "文件还不存在，同步时会创建。",
  blockedGit: "已拦截：文件位于 Git 仓库内",
  blockedMalformed: "标记损坏：先手工修正这个文件",
  blockedEmpty: "先填写并保存指令内容",
  preview: "预览",
  apply: "应用",
  update: "更新",
  reviewDrift: "查看漂移并覆盖…",
  reviewRebind: "查看并改写…",
  remove: "移除受管块",

  saved: "已保存。目标状态已刷新，点「应用」可立即写入对应主机。",
  syncedLocal: "本机默认的指令文件已同步。有漂移或被拦截的保持原样。",
  applied: (name: string) => `${name} 的全局指令已同步。重启正在运行的 Agent 后生效。`,
  removed: (name: string) => `已从 ${name} 移除受管块，文件里的其他内容保持原样。`,
  previewFailed: "没有读到预览，请重试。",

  previewTitle: (name: string) => `预览 ${name} 的全局指令`,
  driftTitle: (name: string) => `覆盖 ${name} 里被改过的受管块？`,
  rebindTitle: (name: string) => `改写 ${name} 里另一个配置的受管块？`,
  removeTitle: (name: string) => `移除 ${name} 里被改过的受管块？`,
  leadApply: "会把下面这个受管块写进文件，文件里的其他内容保持原样。",
  leadUpdate: "文件里的受管块是旧版本。更新后，左侧的内容会被右侧替换。",
  leadDrift: "文件里的受管块和 ELO 上次写入的不一样，说明它被手工改过。覆盖后，左侧的改动会被右侧的内容替换；块外的内容不受影响。",
  leadRebind: "这个受管块属于另一个 ELO 配置。改写后它归当前配置管理，另一个 ELO 之后会把它视为漂移。",
  leadInstalled: "文件里的受管块与已保存的指令一致。",
  leadUnsaved: "这是已保存版本的预览。上方还有未保存的修改，保存后才能同步。",
  removeRisk: "这个受管块被手工改过。移除后，块里的改动会一起删除；块外的内容保持原样。",
  paneCurrent: "文件里现在的受管块",
  paneExpected: "将写入的受管块",
  paneEmpty: "（空）",
  resulting: "查看写入后的完整文件",
  factFile: "文件",
  factState: "状态",
  factBound: "当前归属",
  factDetail: "诊断",
  close: "关闭",
  confirmOverwrite: "确认覆盖",
  confirmRebind: "确认改写",
  confirmRemove: "确认移除",
};

type InstructionsCopy = typeof zh;

const en: InstructionsCopy = {
  title: "Global instructions",
  desc: (claude, codex, agy) => <>Manages only the user-level {claude}, {codex}, and {agy}. ELO writes the text below as one managed block and leaves everything outside it alone. It never touches a project’s Git repository: a file that resolves through a symlink into any repository is blocked automatically.</>,

  editorTitle: "Instructions",
  editorDesc: "Choose a scope (Global or a specific host) and CLI, then save or apply directly.",
  placement: "Placement",
  placementBottom: "Bottom",
  placementTop: "Top",
  scopeLabel: "Scope",
  scopeGlobal: "Global (all hosts)",
  scopeLocal: "This Mac",
  scopeOfflineSuffix: " (offline)",
  scopeConfiguredSuffix: " · configured",
  cliLabel: "Client",
  cliAll: "All CLIs",
  hintGlobalAll: "Written into Claude Code, Codex, and Antigravity managed blocks on every host.",
  hintGlobalClient: (client: string) => `Appended to ${client} on every host after the global common instructions. Leave empty to use global common only.`,
  hintHostAll: (host: string) => `Appended only on “${host}” for CLAUDE.md, AGENTS.md, and GEMINI.md after global instructions. Leave empty to inherit global.`,
  hintHostClient: (host: string, client: string) => `Appended only to ${client} on “${host}” after global and host common instructions. Leave empty to inherit global.`,
  commonLabel: "Common instructions",
  commonPlaceholder: "Standing instructions for every Agent, for example:\n- Reply in English\n- Run the tests before committing\n- Never push straight to main",
  overridePlaceholder: "Leave empty to inherit global instructions; any text here is appended after global instructions",
  chars: (count) => `${count} ${count === 1 ? "character" : "characters"}`,
  configuredCount: (count) => `${count} configured`,
  dirty: "Unsaved changes",
  revert: "Revert",
  revertConfirmTitle: "Discard unsaved instruction changes?",
  revertConfirmDesc: "Reverting will discard your unsaved edits and restore the last saved version.",
  revertConfirmAction: "Discard changes",
  applyGlobalTitle: "Apply to Global (this Mac + all online remote hosts)?",
  applyGlobalDesc: (count) => `This will write global instructions to this Mac and ${count} online remote ${count === 1 ? "host" : "hosts"}.`,
  applyGlobalConfirm: "Apply to Global",
  cancel: "Cancel",
  save: "Save",
  saveIdle: "Nothing to save",
  applyScope: "Apply",
  saveAndApply: "Save & Apply",
  applyScopeEmpty: "No instruction content to apply for this scope",
  applyScopeOffline: "This host is offline. Connect it over SSH first.",
  appliedScopeGlobal: "Synced global instructions to this Mac and all online remote hosts. Drifted or blocked files were left as they are.",
  appliedScopeHost: (host) => `Applied global instructions to “${host}”. Restart running Agents to pick them up.`,

  targetsTitle: "Sync targets",
  targetsDesc: "The managed block goes into these files. Each one can be previewed, synced or removed on its own.",
  groupLocal: "This Mac",
  offlineTag: "Offline",
  syncLocal: "Sync local defaults",
  syncLocalIdle: "The default instruction files on this Mac are up to date",
  syncAll: "Sync all",
  syncAllIdle: "No targets need syncing",
  saveFirst: "Save the changes above first",
  dirtyNote: "There are unsaved changes above. Syncing and previews still use the saved version.",
  defaultAccount: "System default",
  managed: (count) => `Managed account instruction files (${count})`,
  uninspected: (count) => `${count} more remote ${count === 1 ? "host has" : "hosts have"} not been checked yet. Check the environment or run the provisioning wizard under Remote server knowledge sharing above to list ${count === 1 ? "it" : "them"} here.`,
  noTargets: "No instruction files to sync were found.",
  hostOffline: "This host is offline. Connect it over SSH first.",
  state: {
    installed: "Synced",
    update_available: "Update available",
    drift: "Drifted",
    other_profile: "Other profile",
    malformed_fence: "Malformed block",
    git_repo_blocked: "Blocked",
    not_installed: "Not synced",
    empty_source: "No content",
  },
  noteUpdate: "The saved instructions are newer than the managed block in this file.",
  noteDrift: "The managed block in this file was edited by hand, so ELO will not overwrite it silently.",
  noteOtherProfile: (profile) => `This managed block was written by another ELO profile, “${profile}”. It is only rewritten after you confirm.`,
  noteOtherProfileUnknown: "This managed block was written by another ELO profile. It is only rewritten after you confirm.",
  noteMalformed: "The block’s begin and end markers are duplicated or unpaired, so ELO will not change this file. Fix it by hand, then choose Refresh status.",
  noteGitBlocked: "This file resolves through a symlink into a Git repository. ELO does not write into project repositories, so it is not synced.",
  noteEmpty: "No instructions are saved yet. Write and save them above first.",
  noteNewFile: "The file does not exist yet and is created on sync.",
  blockedGit: "Blocked: the file is inside a Git repository",
  blockedMalformed: "Malformed block: fix this file by hand first",
  blockedEmpty: "Write and save the instructions first",
  preview: "Preview",
  apply: "Apply",
  update: "Update",
  reviewDrift: "Review drift…",
  reviewRebind: "Review & rewrite…",
  remove: "Remove",

  saved: "Saved and refreshed target status. Choose Apply to write directly to the selected scope.",
  syncedLocal: "The default instruction files on this Mac are synced. Drifted or blocked ones were left as they are.",
  applied: (name) => `Global instructions are synced for ${name}. Restart running Agents to pick them up.`,
  removed: (name) => `The managed block was removed from ${name}. The rest of the file is untouched.`,
  previewFailed: "Could not read the preview. Try again.",

  previewTitle: (name) => `Preview global instructions for ${name}`,
  driftTitle: (name) => `Overwrite the edited managed block for ${name}?`,
  rebindTitle: (name) => `Rewrite another profile’s managed block for ${name}?`,
  removeTitle: (name) => `Remove the edited managed block for ${name}?`,
  leadApply: "The managed block below is written into the file. Everything else in the file stays as it is.",
  leadUpdate: "The managed block in the file is an older version. Updating replaces the left side with the right.",
  leadDrift: "The managed block in the file differs from what ELO last wrote, so it was edited by hand. Overwriting replaces the edits on the left with the content on the right. Nothing outside the block changes.",
  leadRebind: "This managed block belongs to another ELO profile. Rewriting hands it to this profile, and the other ELO will then see it as drifted.",
  leadInstalled: "The managed block in the file matches the saved instructions.",
  leadUnsaved: "This previews the saved version. There are unsaved changes above; save them before syncing.",
  removeRisk: "This managed block was edited by hand. Removing it deletes those edits with it. Nothing outside the block changes.",
  paneCurrent: "Current on disk",
  paneExpected: "Expected",
  paneEmpty: "(empty)",
  resulting: "Show the whole file after writing",
  factFile: "File",
  factState: "Status",
  factBound: "Belongs to",
  factDetail: "Details",
  close: "Close",
  confirmOverwrite: "Overwrite",
  confirmRebind: "Rewrite",
  confirmRemove: "Remove",
};

/** The section's wording, also read by the page (for the dialogs it hosts) and by the provisioning wizard. */
export const instructionsCopy: Record<Language, InstructionsCopy> = { "zh-CN": zh, en };

export const INSTRUCTION_TONE: Record<InstructionSyncState, Tone> = {
  installed: "ok",
  update_available: "info",
  drift: "warn",
  other_profile: "warn",
  malformed_fence: "error",
  git_repo_blocked: "warn",
  not_installed: "off",
  empty_source: "off",
};

/** Where an action's outcome is shown, and the key it runs under; the page and the rows must agree on both. */
export function instructionScope(target: Pick<InstructionTargetStatus, "targetId">): string {
  return `instruction:${target.targetId}`;
}

export function instructionRunKey(verb: "preview" | "apply" | "remove", target: Pick<InstructionTargetStatus, "targetId">): string {
  return `instruction-${verb}:${target.targetId}`;
}

/** `Claude Code`, `Claude Code · Work`, or `gpu-01 · Claude Code` for a file on a remote host. */
export function instructionTargetName(target: InstructionTargetStatus, hostName?: string): string {
  const client = CLIENT_LABEL[target.client] ?? target.client;
  if (hostName) return `${hostName} · ${client}`;
  return target.isDefaultAccount ? client : `${client} · ${target.accountLabel}`;
}

/** Why Moshi will not write to this target, if it will not. */
export function instructionBlockedReason(state: InstructionSyncState, language: Language): string | undefined {
  const t = instructionsCopy[language];
  return state === "git_repo_blocked" ? t.blockedGit
    : state === "malformed_fence" ? t.blockedMalformed
    : state === "empty_source" ? t.blockedEmpty
    : undefined;
}

export type InstructionDialogAction = "none" | "apply" | "update" | "overwrite" | "rebind";

/** What the preview sheet offers to do next. Overwriting and rewriting are the two that need `force`. */
export function instructionDialogAction(state: InstructionSyncState, mayApply: boolean): InstructionDialogAction {
  if (!mayApply) return "none";
  return state === "not_installed" ? "apply"
    : state === "update_available" ? "update"
    : state === "drift" ? "overwrite"
    : state === "other_profile" ? "rebind"
    : "none";
}

type EditorCliTab = "all" | AgentHubClientId;

export interface InstructionsDraft {
  placement: "top" | "bottom";
  common: string;
  claude: string;
  codex: string;
  agy: string;
  /** Per-host additions, keyed `local` or by host id. Keys the page does not list are carried along untouched. */
  hosts: Record<string, string>;
  /** Per-(host, client) additions, keyed by host id (`local` or remote host id) then `claude`/`codex`/`agy`. */
  hostClients: HostClientInstructionsMap;
}

export interface InstructionsEditorState {
  draft: InstructionsDraft;
  baseline: string;
}

type Draft = InstructionsDraft;

function cloneHostClients(raw: HostClientInstructionsMap | undefined): HostClientInstructionsMap {
  const out: HostClientInstructionsMap = {};
  if (!raw) return out;
  for (const [hostKey, clients] of Object.entries(raw)) {
    const next: Partial<Record<AgentHubClientId, string>> = {};
    if (typeof clients?.claude === "string") next.claude = clients.claude;
    if (typeof clients?.codex === "string") next.codex = clients.codex;
    if (typeof clients?.agy === "string") next.agy = clients.agy;
    if (Object.keys(next).length > 0) out[hostKey] = next;
  }
  return out;
}

function draftOf(config: GlobalInstructionsConfig | undefined): Draft {
  return {
    placement: config?.placement === "top" ? "top" : "bottom",
    common: config?.common ?? "",
    claude: config?.byClient?.claude ?? "",
    codex: config?.byClient?.codex ?? "",
    agy: config?.byClient?.agy ?? "",
    hosts: { ...(config?.byHost ?? {}) },
    hostClients: cloneHostClients(config?.byHostClient),
  };
}

function hostOverrides(draft: Draft): Array<[string, string]> {
  return Object.entries(draft.hosts).filter(([, text]) => text.trim() !== "").sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

function hostClientOverrides(draft: Draft): Array<[string, Array<[AgentHubClientId, string]>]> {
  return Object.entries(draft.hostClients)
    .map(([hostKey, clients]): [string, Array<[AgentHubClientId, string]>] => {
      const entries: Array<[AgentHubClientId, string]> = [];
      if (clients.claude?.trim()) entries.push(["claude", clients.claude]);
      if (clients.codex?.trim()) entries.push(["codex", clients.codex]);
      if (clients.agy?.trim()) entries.push(["agy", clients.agy]);
      return [hostKey, entries];
    })
    .filter(([, entries]) => entries.length > 0)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Two drafts are the same when they would save the same thing: an empty override is no override. */
function signature(draft: Draft): string {
  return JSON.stringify([
    draft.placement,
    draft.common,
    draft.claude.trim() ? draft.claude : "",
    draft.codex.trim() ? draft.codex : "",
    draft.agy.trim() ? draft.agy : "",
    hostOverrides(draft),
    hostClientOverrides(draft),
  ]);
}

/** Maps are always sent in full, so that clearing an override clears it in the hub as well. */
function requestOf(draft: Draft): InstructionsSaveRequest {
  const byClient: Partial<Record<AgentHubClientId, string>> = {};
  if (draft.claude.trim()) byClient.claude = draft.claude;
  if (draft.codex.trim()) byClient.codex = draft.codex;
  if (draft.agy.trim()) byClient.agy = draft.agy;
  const hostClientList = hostClientOverrides(draft);
  const byHostClient: HostClientInstructionsMap = {};
  for (const [hostKey, entries] of hostClientList) {
    byHostClient[hostKey] = Object.fromEntries(entries) as Partial<Record<AgentHubClientId, string>>;
  }
  return {
    placement: draft.placement,
    common: draft.common,
    byClient,
    byHost: Object.fromEntries(hostOverrides(draft)),
    ...(hostClientList.length > 0 ? { byHostClient } : {}),
  };
}

function readEditorValue(draft: Draft, scope: string, cli: EditorCliTab): string {
  if (scope === "global") {
    if (cli === "all") return draft.common;
    return cli === "claude" ? draft.claude : cli === "codex" ? draft.codex : draft.agy;
  }
  if (cli === "all") return draft.hosts[scope] ?? "";
  return draft.hostClients[scope]?.[cli] ?? "";
}

function writeEditorValue(draft: Draft, scope: string, cli: EditorCliTab, value: string): Draft {
  if (scope === "global") {
    if (cli === "all") return { ...draft, common: value };
    return cli === "claude" ? { ...draft, claude: value } : cli === "codex" ? { ...draft, codex: value } : { ...draft, agy: value };
  }
  if (cli === "all") return { ...draft, hosts: { ...draft.hosts, [scope]: value } };
  const currentHostClients = draft.hostClients[scope] ?? {};
  return {
    ...draft,
    hostClients: {
      ...draft.hostClients,
      [scope]: { ...currentHostClients, [cli]: value },
    },
  };
}

function scopeHasOverrides(draft: Draft, scope: string): boolean {
  if (scope === "global") {
    return Boolean(draft.common.trim() || draft.claude.trim() || draft.codex.trim() || draft.agy.trim());
  }
  return Boolean(
    draft.hosts[scope]?.trim()
    || draft.hostClients[scope]?.claude?.trim()
    || draft.hostClients[scope]?.codex?.trim()
    || draft.hostClients[scope]?.agy?.trim(),
  );
}

function scopeHasEffectiveContent(draft: Draft, scope: string): boolean {
  if (scopeHasOverrides(draft, "global")) return true;
  if (scope === "global") {
    return hostOverrides(draft).length > 0 || hostClientOverrides(draft).length > 0;
  }
  return scopeHasOverrides(draft, scope);
}

function countConfiguredEntries(draft: Draft): number {
  let count = 0;
  if (draft.common.trim()) count += 1;
  if (draft.claude.trim()) count += 1;
  if (draft.codex.trim()) count += 1;
  if (draft.agy.trim()) count += 1;
  count += hostOverrides(draft).length;
  for (const [, entries] of hostClientOverrides(draft)) count += entries.length;
  return count;
}

export interface GlobalInstructionsSectionProps {
  language: Language;
  /** Currently selected host from Host Overview (`"local"` or remote `hostId`). */
  selectedHostId?: string;
  /** Optional parent-managed editor draft state so tab switches never discard unsaved edits. */
  persistedEditor?: InstructionsEditorState;
  onPersistedEditorChange?(updater: (current: InstructionsEditorState | undefined) => InstructionsEditorState): void;
  /** Undefined until something has been saved: the editor then starts from the defaults. */
  config: GlobalInstructionsConfig | undefined;
  localTargets: readonly InstructionTargetStatus[];
  remoteHosts: readonly RemoteHostShareStatus[];
  running: string | undefined;
  busy: boolean;
  noticeAt(scope: string): ReactNode;
  /** Resolves true once the hub has stored the request. */
  onSave(request: InstructionsSaveRequest): Promise<boolean>;
  /** Saves unsaved edits if `request` is non-null, then applies instructions to the selected scope. */
  onApplyScope(request: InstructionsSaveRequest | null, scope: string, scopeLabel: string): Promise<boolean>;
  onSyncLocal(): void;
  /** Syncs instructions for a scope (`global` for all online hosts + local, or a specific host). */
  onSyncScope(scope: string, scopeLabel: string): void;
  /** Reads what would be written. `mayApply` is false while the editor holds unsaved text: the preview is of the saved version. */
  onPreview(target: InstructionTargetStatus, mayApply: boolean): void;
  onApply(target: InstructionTargetStatus): void;
  onRemove(target: InstructionTargetStatus): void;
}

/**
 * One source of user-level instructions and the files it is written to. The editor keeps its own
 * draft; every read and write of a file goes through the page, which runs one action at a time.
 */
export function GlobalInstructionsSection({
  language,
  selectedHostId,
  persistedEditor,
  onPersistedEditorChange,
  config,
  localTargets,
  remoteHosts,
  running,
  busy,
  noticeAt,
  onSave,
  onApplyScope,
  onSyncLocal,
  onSyncScope,
  onPreview,
  onApply,
  onRemove,
}: GlobalInstructionsSectionProps): React.JSX.Element {
  const t = instructionsCopy[language];
  const headId = useId();
  const scopeSelectId = useId();
  const saved = useMemo(() => draftOf(config), [config]);
  const savedKey = signature(saved);
  const [internalEditor, setInternalEditor] = useState<InstructionsEditorState>(() => ({ draft: saved, baseline: savedKey }));
  const editor = persistedEditor ?? internalEditor;
  const setEditor = (
    updater: InstructionsEditorState | ((current: InstructionsEditorState) => InstructionsEditorState),
  ): void => {
    if (onPersistedEditorChange) {
      onPersistedEditorChange((current) => {
        const base = current ?? { draft: saved, baseline: savedKey };
        return typeof updater === "function" ? updater(base) : updater;
      });
    } else {
      setInternalEditor(updater);
    }
  };
  // Initialize from the active host so opening Instructions never silently targets Global.
  const [selectedScope, setSelectedScope] = useState<string>(() => selectedHostId ?? "local");
  const [selectedCli, setSelectedCli] = useState<EditorCliTab>("all");
  const [confirmRevert, setConfirmRevert] = useState(false);
  const [confirmGlobalApply, setConfirmGlobalApply] = useState(false);
  const prevSelectedHost = useRef<string | undefined>(selectedHostId);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  // Sync editor scope when the user clicks a different host in Host Overview.
  useEffect(() => {
    if (selectedHostId && selectedHostId !== prevSelectedHost.current) {
      prevSelectedHost.current = selectedHostId;
      setSelectedScope(selectedHostId);
    }
  }, [selectedHostId]);

  // The hub's copy replaces the editor's only while the editor holds nothing unsaved.
  useEffect(() => {
    setEditor((current) => (
      current.baseline === savedKey || signature(current.draft) !== current.baseline ? current : { draft: saved, baseline: savedKey }
    ));
  }, [savedKey]);

  const effectiveScope = selectedScope === "global" || selectedScope === "local"
    || remoteHosts.some((host) => host.hostId === selectedScope)
    ? selectedScope
    : "local";

  const { draft } = editor;
  const dirty = signature(draft) !== editor.baseline;
  const patch = (change: Partial<Draft>): void => setEditor((current) => ({ ...current, draft: { ...current.draft, ...change } }));
  const saving = running === "instructions-save";
  const applyingScope = running === "instructions-apply-scope";
  const syncing = running === "instructions-sync";

  const selectedRemoteHost = effectiveScope !== "global" && effectiveScope !== "local"
    ? remoteHosts.find((host) => host.hostId === effectiveScope)
    : undefined;
  const selectedScopeLabel = effectiveScope === "global"
    ? t.scopeGlobal
    : effectiveScope === "local"
      ? t.scopeLocal
      : selectedRemoteHost?.hostName ?? effectiveScope;

  const currentText = readEditorValue(draft, effectiveScope, selectedCli);
  const configuredCount = countConfiguredEntries(draft);
  const scopeOffline = selectedRemoteHost !== undefined && !selectedRemoteHost.connected;
  const hasScopeContent = scopeHasEffectiveContent(draft, effectiveScope);

  const save = (): void => {
    const sent = signature(draft);
    void onSave(requestOf(draft)).then((stored) => {
      if (stored && alive.current) setEditor((current) => ({ ...current, baseline: sent }));
    });
  };

  const onlineRemoteCount = remoteHosts.filter((host) => host.connected).length;

  const executeApplyCurrentScope = (): void => {
    const sent = signature(draft);
    const savePayload = dirty ? requestOf(draft) : null;
    void onApplyScope(savePayload, effectiveScope, selectedScopeLabel).then((stored) => {
      if (stored && alive.current) setEditor((current) => ({ ...current, baseline: sent }));
    });
  };

  const applyCurrentScope = (): void => {
    if (effectiveScope === "global" && onlineRemoteCount > 0) {
      setConfirmGlobalApply(true);
      return;
    }
    executeApplyCurrentScope();
  };

  const defaults = localTargets.filter((target) => target.isDefaultAccount);
  const managed = localTargets.filter((target) => !target.isDefaultAccount);
  const inspected = remoteHosts.filter((host) => host.instructions !== undefined);
  const uninspected = remoteHosts.length - inspected.length;
  const hasRemoteHosts = remoteHosts.length > 0;
  const canSyncLocal = !dirty && defaults.some((target) => target.state === "not_installed" || target.state === "update_available");
  const hasOnlineRemote = remoteHosts.some((host) => host.connected);
  const canSyncAll = !dirty && (
    canSyncLocal
    || (hasOnlineRemote && scopeHasEffectiveContent(draft, "global"))
  );

  const editorAriaLabel = effectiveScope === "global" && selectedCli === "all"
    ? t.commonLabel
    : `${selectedScopeLabel} · ${selectedCli === "all" ? t.cliAll : CLIENT_LABEL[selectedCli]}`;

  const editorHint = effectiveScope === "global"
    ? selectedCli === "all"
      ? t.hintGlobalAll
      : t.hintGlobalClient(CLIENT_LABEL[selectedCli])
    : selectedCli === "all"
      ? t.hintHostAll(selectedScopeLabel)
      : t.hintHostClient(selectedScopeLabel, CLIENT_LABEL[selectedCli]);

  const cliTabLabel = (tab: EditorCliTab): string => {
    const base = tab === "all" ? t.cliAll : CLIENT_LABEL[tab];
    return readEditorValue(draft, effectiveScope, tab).trim() ? `${base} •` : base;
  };

  const applyScopeDisabledReason = scopeOffline
    ? t.applyScopeOffline
    : !hasScopeContent
      ? t.applyScopeEmpty
      : undefined;

  const row = (target: InstructionTargetStatus, host?: RemoteHostShareStatus): React.JSX.Element => (
    <InstructionRow
      key={target.targetId}
      target={target}
      host={host}
      t={t}
      language={language}
      dirty={dirty}
      running={running}
      busy={busy}
      notice={noticeAt(instructionScope(target))}
      onPreview={() => onPreview(target, !dirty)}
      onApply={() => onApply(target)}
      onRemove={() => onRemove(target)}
    />
  );

  return (
    <section className="agent-access-settings__section" aria-labelledby={headId}>
      <SectionHead
        id={headId}
        title={t.title}
        description={t.desc(<code>~/.claude/CLAUDE.md</code>, <code>~/.codex/AGENTS.md</code>, <code>~/.gemini/config/GEMINI.md</code>)}
      />

      <SettingsGroupCard
        title={t.editorTitle}
        description={t.editorDesc}
        action={(
          <div className="agent-access-settings__placement">
            <span aria-hidden="true">{t.placement}</span>
            <SettingsSegmented
              ariaLabel={t.placement}
              value={draft.placement}
              options={[{ value: "bottom", label: t.placementBottom }, { value: "top", label: t.placementTop }]}
              onChange={(placement) => patch({ placement })}
            />
          </div>
        )}
      >
        <div className="agent-access-settings__editor-bar">
          <label className="agent-access-settings__scope-picker" htmlFor={scopeSelectId}>
            <span>{t.scopeLabel}</span>
            <select
              id={scopeSelectId}
              className="agent-access-settings__scope-select"
              aria-label={t.scopeLabel}
              value={effectiveScope}
              onChange={(event) => setSelectedScope(event.currentTarget.value)}
            >
              <option value="global">
                {t.scopeGlobal}{scopeHasOverrides(draft, "global") ? t.scopeConfiguredSuffix : ""}
              </option>
              <option value="local">
                {t.scopeLocal}{scopeHasOverrides(draft, "local") ? t.scopeConfiguredSuffix : ""}
              </option>
              {remoteHosts.map((host) => (
                <option key={host.hostId} value={host.hostId}>
                  {host.hostName}
                  {host.connected ? "" : t.scopeOfflineSuffix}
                  {scopeHasOverrides(draft, host.hostId) ? t.scopeConfiguredSuffix : ""}
                </option>
              ))}
            </select>
          </label>
          <SettingsSegmented<EditorCliTab>
            ariaLabel={t.cliLabel}
            value={selectedCli}
            options={[
              { value: "all", label: cliTabLabel("all") },
              { value: "claude", label: cliTabLabel("claude") },
              { value: "codex", label: cliTabLabel("codex") },
              { value: "agy", label: cliTabLabel("agy") },
            ]}
            onChange={(next) => setSelectedCli(next)}
          />
        </div>
        <p className="agent-access-settings__editor-hint">{editorHint}</p>
        <textarea
          className="agent-access-settings__editor-text"
          aria-label={editorAriaLabel}
          value={currentText}
          placeholder={effectiveScope === "global" && selectedCli === "all" ? t.commonPlaceholder : t.overridePlaceholder}
          rows={8}
          spellCheck={false}
          onChange={(event) => {
            const value = event.currentTarget.value;
            setEditor((current) => ({ ...current, draft: writeEditorValue(current.draft, effectiveScope, selectedCli, value) }));
          }}
        />
        <div className="agent-access-settings__editor-foot">
          <span className="agent-access-settings__editor-meta">
            <span>{t.chars([...currentText].length)}</span>
            {configuredCount > 0 ? <span>{t.configuredCount(configuredCount)}</span> : null}
            {dirty ? <span className="agent-access-settings__dirty" role="status">{t.dirty}</span> : null}
          </span>
          <span className="agent-access-settings__actions">
            {dirty ? (
              <button
                type="button"
                className="settings-button settings-button--small settings-button--ghost"
                disabled={saving || applyingScope}
                onClick={() => setConfirmRevert(true)}
              >
                {t.revert}
              </button>
            ) : null}
            <RunButton
              label={t.save}
              variant="default"
              title={dirty ? undefined : t.saveIdle}
              running={saving}
              blocked={!dirty || (busy && !saving)}
              onClick={save}
            />
            <RunButton
              label={dirty ? t.saveAndApply : t.applyScope}
              ariaLabel={`${dirty ? t.saveAndApply : t.applyScope} · ${selectedScopeLabel}`}
              variant="primary"
              title={applyScopeDisabledReason}
              running={applyingScope}
              blocked={applyScopeDisabledReason !== undefined || (busy && !applyingScope)}
              onClick={applyCurrentScope}
            />
          </span>
        </div>
        {noticeAt("instructions") ? <div className="agent-access-settings__strip">{noticeAt("instructions")}</div> : null}

        <div className="agent-access-settings__targets-divider">
          <div className="agent-access-settings__targets-divider-copy">
            <strong>{t.targetsTitle}</strong>
            <span>{t.targetsDesc}</span>
          </div>
          {hasRemoteHosts ? (
            <RunButton
              label={t.syncAll}
              title={dirty ? t.saveFirst : canSyncAll ? undefined : t.syncAllIdle}
              running={syncing}
              blocked={!canSyncAll || (busy && !syncing)}
              onClick={() => onSyncScope("global", t.scopeGlobal)}
            />
          ) : (
            <RunButton
              label={t.syncLocal}
              title={dirty ? t.saveFirst : canSyncLocal ? undefined : t.syncLocalIdle}
              running={syncing}
              blocked={!canSyncLocal || (busy && !syncing)}
              onClick={onSyncLocal}
            />
          )}
        </div>
        {dirty ? <div className="agent-access-settings__strip"><p className="agent-access-settings__row-note" data-tone="warn">{t.dirtyNote}</p></div> : null}
        {noticeAt("instructions-sync") ? <div className="agent-access-settings__strip">{noticeAt("instructions-sync")}</div> : null}
        {localTargets.length === 0 && inspected.length === 0 ? <p className="agent-access-settings__empty">{t.noTargets}</p> : null}
        {/* One grid under every group, so a status reads down the whole card and not just its own list. */}
        <div className="agent-access-settings__targets">
          {inspected.length && defaults.length ? <GroupHead name={t.groupLocal} /> : null}
          {defaults.length ? <ul className="agent-access-settings__rows">{defaults.map((target) => row(target))}</ul> : null}
          {managed.length ? (
            <SettingsDisclosure label={t.managed(managed.length)}>
              <ul className="agent-access-settings__rows">{managed.map((target) => row(target))}</ul>
            </SettingsDisclosure>
          ) : null}
          {inspected.map((host) => (
            <Fragment key={host.hostId}>
              <GroupHead name={host.hostName} address={formatTargetKey(host.targetKey)} tag={host.connected ? undefined : t.offlineTag} />
              {host.instructions?.length ? (
                <ul className="agent-access-settings__rows">{host.instructions.map((target) => row(target, host))}</ul>
              ) : (
                <p className="agent-access-settings__empty">{t.noTargets}</p>
              )}
            </Fragment>
          ))}
        </div>
        {uninspected > 0 ? <p className="agent-access-settings__empty agent-access-settings__empty--foot">{t.uninspected(uninspected)}</p> : null}
      </SettingsGroupCard>

      {confirmRevert ? (
        <div className="agent-access-settings__backdrop" role="presentation">
          <div
            className="agent-access-settings__confirm"
            role="alertdialog"
            aria-modal="true"
            aria-label={t.revertConfirmTitle}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === "Escape") { event.preventDefault(); setConfirmRevert(false); }
            }}
          >
            <h3>{t.revertConfirmTitle}</h3>
            <div className="agent-access-settings__confirm-body">
              <p>{t.revertConfirmDesc}</p>
            </div>
            <div className="agent-access-settings__confirm-actions">
              <button type="button" className="settings-button" onClick={() => setConfirmRevert(false)}>{t.cancel}</button>
              <button
                type="button"
                className="settings-button settings-button--danger"
                onClick={() => {
                  setConfirmRevert(false);
                  setEditor({ draft: saved, baseline: savedKey });
                }}
              >
                {t.revertConfirmAction}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {confirmGlobalApply ? (
        <div className="agent-access-settings__backdrop" role="presentation">
          <div
            className="agent-access-settings__confirm"
            role="alertdialog"
            aria-modal="true"
            aria-label={t.applyGlobalTitle}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === "Escape") { event.preventDefault(); setConfirmGlobalApply(false); }
            }}
          >
            <h3>{t.applyGlobalTitle}</h3>
            <div className="agent-access-settings__confirm-body">
              <p>{t.applyGlobalDesc(onlineRemoteCount)}</p>
            </div>
            <div className="agent-access-settings__confirm-actions">
              <button type="button" className="settings-button" onClick={() => setConfirmGlobalApply(false)}>{t.cancel}</button>
              <button
                type="button"
                className="settings-button settings-button--primary"
                onClick={() => {
                  setConfirmGlobalApply(false);
                  executeApplyCurrentScope();
                }}
              >
                {t.applyGlobalConfirm}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}

function GroupHead({ name, address, tag }: { name: string; address?: string; tag?: string }): React.JSX.Element {
  return (
    <div className="agent-access-settings__group-head">
      <strong>{name}</strong>
      {address ? <span className="agent-access-settings__path">{address}</span> : null}
      {tag ? <span className="settings-chip">{tag}</span> : null}
    </div>
  );
}

function InstructionRow({ target, host, t, language, dirty, running, busy, notice, onPreview, onApply, onRemove }: {
  target: InstructionTargetStatus;
  /** Set for a file on a remote host, which has to be connected for anything to be read or written. */
  host?: RemoteHostShareStatus;
  t: InstructionsCopy;
  language: Language;
  dirty: boolean;
  running: string | undefined;
  busy: boolean;
  notice: ReactNode;
  onPreview(): void;
  onApply(): void;
  onRemove(): void;
}): React.JSX.Element {
  const noteId = useId();
  const name = instructionTargetName(target, host?.hostName);
  const previewKey = instructionRunKey("preview", target);
  const applyKey = instructionRunKey("apply", target);
  const removeKey = instructionRunKey("remove", target);
  const offline = host !== undefined && !host.connected;
  const profile = readable(target.detectedProfile, language);
  const note = target.state === "update_available" ? t.noteUpdate
    : target.state === "drift" ? t.noteDrift
    : target.state === "other_profile" ? (profile ? t.noteOtherProfile(profile) : t.noteOtherProfileUnknown)
    : target.state === "malformed_fence" ? t.noteMalformed
    : target.state === "git_repo_blocked" ? t.noteGitBlocked
    : target.state === "empty_source" ? t.noteEmpty
    : target.state === "not_installed" && !target.fileExists ? t.noteNewFile
    : undefined;
  const detail = target.state === "malformed_fence" || target.state === "git_repo_blocked" || target.state === "drift"
    ? readable(target.detail, language)
    : undefined;
  // Nothing can be written past these three; the note says why, and the tooltip repeats it on the button.
  const refused = instructionBlockedReason(target.state, language);
  const held = offline ? t.hostOffline : refused ?? (dirty ? t.saveFirst : undefined);
  const reviews = target.state === "drift" || target.state === "other_profile";
  const primary = target.state === "installed" ? undefined
    : target.state === "update_available" ? { key: applyKey, label: t.update, onClick: onApply }
    : target.state === "drift" ? { key: previewKey, label: t.reviewDrift, onClick: onPreview }
    : target.state === "other_profile" ? { key: previewKey, label: t.reviewRebind, onClick: onPreview }
    : { key: applyKey, label: t.apply, onClick: onApply };
  // A block that is in the file can be taken out again, also once the source has been emptied.
  const removable = target.state === "installed" || target.state === "update_available" || target.state === "drift"
    || (target.state === "empty_source" && Boolean(target.currentRev));
  const tone = INSTRUCTION_TONE[target.state] ?? "off";
  const blockedBy = (key: string): boolean => busy && running !== key;
  return (
    <li className="agent-access-settings__row" data-state={target.state}>
      <AgentGlyph agent={target.client} size="md" showTitle={false} />
      <div className="agent-access-settings__row-main">
        <div className="agent-access-settings__row-title">
          <strong>{CLIENT_LABEL[target.client] ?? target.client}</strong>
          {host ? null : <span>{target.isDefaultAccount ? t.defaultAccount : target.accountLabel}</span>}
        </div>
        <span className="agent-access-settings__path" title={target.filePath}>{compactPath(target.filePath)}</span>
        {note ? <p className="agent-access-settings__row-note" id={noteId} data-tone={tone}>{note}</p> : null}
        {detail ? <p className="agent-access-settings__row-detail">{detail}</p> : null}
        {notice}
      </div>
      <StatusBadge tone={tone}>{t.state[target.state] ?? target.state}</StatusBadge>
      <div className="agent-access-settings__actions">
        {reviews ? null : (
          <RunButton
            label={t.preview}
            ariaLabel={`${t.preview} · ${name}`}
            variant="ghost"
            title={offline ? t.hostOffline : refused}
            describedBy={refused && note ? noteId : undefined}
            running={running === previewKey}
            blocked={offline || refused !== undefined || blockedBy(previewKey)}
            onClick={onPreview}
          />
        )}
        {removable ? (
          <RunButton
            label={t.remove}
            ariaLabel={`${t.remove} · ${name}`}
            variant="ghost"
            title={offline ? t.hostOffline : undefined}
            running={running === removeKey}
            blocked={offline || blockedBy(removeKey)}
            onClick={onRemove}
          />
        ) : null}
        {primary ? (
          <RunButton
            label={primary.label}
            ariaLabel={`${primary.label} · ${name}`}
            title={held}
            describedBy={note ? noteId : undefined}
            running={running === primary.key}
            blocked={held !== undefined || blockedBy(primary.key)}
            onClick={primary.onClick}
          />
        ) : null}
      </div>
    </li>
  );
}

interface DiffLine {
  text: string;
  /** No counterpart on the other side. */
  changed: boolean;
}

/** Past this many line pairs the table is not worth building: both sides are then shown unmarked. */
const DIFF_LIMIT = 250_000;

/** A line-level comparison by longest common subsequence; instruction files are short, so the plain table does. */
function diffLines(before: string, after: string): [DiffLine[], DiffLine[]] {
  const a = before.split("\n");
  const b = after.split("\n");
  if (a.length * b.length > DIFF_LIMIT) {
    return [a.map((text) => ({ text, changed: false })), b.map((text) => ({ text, changed: false }))];
  }
  const common = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      common[i][j] = a[i] === b[j] ? common[i + 1][j + 1] + 1 : Math.max(common[i + 1][j], common[i][j + 1]);
    }
  }
  const left: DiffLine[] = [];
  const right: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      left.push({ text: a[i], changed: false });
      right.push({ text: b[j], changed: false });
      i += 1;
      j += 1;
    } else if (common[i + 1][j] >= common[i][j + 1]) {
      left.push({ text: a[i], changed: true });
      i += 1;
    } else {
      right.push({ text: b[j], changed: true });
      j += 1;
    }
  }
  for (; i < a.length; i += 1) left.push({ text: a[i], changed: true });
  for (; j < b.length; j += 1) right.push({ text: b[j], changed: true });
  return [left, right];
}

function unixLines(text: string | undefined): string {
  return (text ?? "").replace(/\r\n?/gu, "\n").replace(/\n+$/u, "");
}

/**
 * The body of the preview sheet: the block that would be written and, when the file already holds
 * a different one, that block beside it with the differing lines marked. Both are shown exactly as
 * they are, in whatever language they were written; only the wording around them is the page's.
 */
export function InstructionPreview({ preview, target, action, unsaved, language }: {
  preview: InstructionPreviewResult;
  target: InstructionTargetStatus;
  action: InstructionDialogAction;
  /** The editor holds unsaved text, so this is a preview of the saved version and nothing can be applied from it. */
  unsaved: boolean;
  language: Language;
}): React.JSX.Element {
  const t = instructionsCopy[language];
  const currentId = useId();
  const expectedId = useId();
  const current = unixLines(preview.existingManaged);
  const expected = unixLines(preview.composedBody);
  const compares = current !== "" && current !== expected;
  const [left, right] = useMemo(
    () => (compares ? diffLines(current, expected) : [[], expected.split("\n").map((text) => ({ text, changed: false }))]),
    [compares, current, expected],
  );
  const profile = readable(target.detectedProfile, language);
  const detail = readable(target.detail, language);
  const lead = action === "overwrite" || target.state === "drift" ? t.leadDrift
    : action === "rebind" || target.state === "other_profile" ? t.leadRebind
    : target.state === "update_available" ? t.leadUpdate
    : target.state === "installed" ? t.leadInstalled
    : t.leadApply;
  const tone = INSTRUCTION_TONE[target.state] ?? "off";
  return (
    <>
      <p>{lead}</p>
      {unsaved ? <p className="agent-access-settings__row-note" data-tone="warn">{t.leadUnsaved}</p> : null}
      <dl className="agent-access-settings__facts">
        <div><dt>{t.factFile}</dt><dd><code title={target.filePath}>{compactPath(target.filePath)}</code></dd></div>
        <div><dt>{t.factState}</dt><dd><StatusBadge tone={tone}>{t.state[target.state] ?? target.state}</StatusBadge></dd></div>
        {target.state === "other_profile" && profile ? <div><dt>{t.factBound}</dt><dd><code>{profile}</code></dd></div> : null}
        {detail ? <div><dt>{t.factDetail}</dt><dd>{detail}</dd></div> : null}
      </dl>
      <div className="agent-access-settings__panes" data-compare={compares || undefined}>
        {compares ? (
          <figure className="agent-access-settings__pane" data-side="current">
            <figcaption id={currentId}>{t.paneCurrent}</figcaption>
            <pre role="region" aria-labelledby={currentId} tabIndex={0}><PaneLines lines={left} empty={t.paneEmpty} /></pre>
          </figure>
        ) : null}
        <figure className="agent-access-settings__pane" data-side="expected">
          <figcaption id={expectedId}>{t.paneExpected}</figcaption>
          <pre role="region" aria-labelledby={expectedId} tabIndex={0}><PaneLines lines={right} empty={t.paneEmpty} /></pre>
        </figure>
      </div>
      {preview.resultingPreview ? (
        <details className="agent-access-settings__pane-more">
          <summary>{t.resulting}</summary>
          <pre tabIndex={0}>{preview.resultingPreview}</pre>
        </details>
      ) : null}
    </>
  );
}

function PaneLines({ lines, empty }: { lines: readonly DiffLine[]; empty: string }): React.JSX.Element {
  if (lines.every((line) => line.text === "")) return <span className="agent-access-settings__pane-line" data-empty="true">{empty}</span>;
  return (
    <>
      {lines.map((line, index) => (
        <span key={index} className="agent-access-settings__pane-line" data-changed={line.changed || undefined}>{line.text || " "}</span>
      ))}
    </>
  );
}
