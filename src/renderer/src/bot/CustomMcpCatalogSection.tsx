import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { Language } from "../../../shared/contracts";
import {
  AGENT_HUB_CLIENTS,
  type AgentHubClientId,
  type CustomMcpCatalogSnapshot,
  type CustomMcpDeleteRequest,
  type CustomMcpSaveRequest,
  type CustomMcpScope,
  type CustomMcpServerRecord,
  type CustomMcpSyncRequest,
  type CustomMcpTargetState,
  type CustomMcpTargetSyncStatus,
  type CustomMcpToolPolicy,
  type CustomMcpTransport,
  type RemoteHostShareStatus,
} from "../../../shared/settings/agent-hub-channels";
import { SettingsGroupCard, SettingsSegmented } from "../forms/orca-settings-controls";
import { AgentGlyph } from "../shell/icons";
import {
  CLIENT_LABEL,
  RunButton,
  SectionHead,
  StatusBadge,
  compactPath,
  readable,
  type Tone,
} from "./RemoteMcpSharingSection";

const zh = {
  title: "第三方 MCP 服务",
  desc: "统一纳管外部 Stdio 与 Streamable HTTP MCP 服务，按作用域分发到本机与远程主机的 Claude Code、Codex 与 Antigravity；密钥保存于本机钥匙串（不写入 ELO 元数据与回执），同步时以 0600 私有权限写入目标 CLI 配置。",
  add: "添加 MCP",
  syncAll: "全部同步",
  syncAllIdle: "没有可同步的第三方 MCP 服务",
  syncAllOffline: "当前选中主机离线，无法同步",
  empty: "尚未添加第三方 MCP 服务。点击右上角「添加 MCP」，即可跨主机、跨 CLI 统一配置与同步。",
  transport: { stdio: "Stdio", http: "HTTP" } satisfies Record<CustomMcpTransport, string>,
  policy: {
    read_only: "旧策略（需改为客户端控制）",
    approve_writes: "旧策略（需改为客户端控制）",
    full: "跟随 CLI 审批",
  } satisfies Record<CustomMcpToolPolicy, string>,
  scope: {
    global: "全局（本机 + 远程）",
    local: "仅本机 Mac",
    selected: "指定主机",
  } satisfies Record<CustomMcpScope, string>,
  scopeSelectedCount: (count: number) => `指定主机（${count}）`,
  secretCount: (count: number) => `${count} 个钥匙串密钥`,
  disabledTag: "已停用",
  targetState: {
    installed: "已同步",
    outdated: "可更新",
    conflict: "同名冲突",
    not_installed: "未同步",
    cli_missing: "未检测到 CLI",
    disabled: "已停用",
    error: "同步异常",
  } satisfies Record<CustomMcpTargetState, string>,
  summarySynced: (done: number, total: number) => `已同步 ${done}/${total}`,
  summaryConflict: (count: number) => `${count} 处冲突`,
  summaryError: (count: number) => `${count} 处异常`,
  summaryPending: (count: number) => `${count} 处待同步`,
  summaryDisabled: "已停用",
  summaryNoTargets: "无匹配目标",
  sync: "同步",
  forceSync: "强制覆盖",
  installOnHost: (host: string) => `安装到 ${host}`,
  uninstallFromHost: "从此主机卸载",
  groupInstalled: (host: string, count: number) => `已安装在 ${host}（${count}）`,
  groupInstalledHint: "置顶高亮 · 按所选 CLI 自动写入配置",
  groupAvailable: (host: string, count: number) => `未安装在 ${host} · 来自其他主机 / MCP 库（${count}）`,
  groupAvailableHint: "置灰显示 · 点击安装到此主机",
  groupEmptyInstalled: (host: string) => `「${host}」暂未安装任何第三方 MCP，可从下方点击安装。`,
  groupEmptyAvailable: (host: string) => `库中所有第三方 MCP 都已安装到「${host}」。`,
  usedOnHosts: (hosts: string) => `已用于：${hosts}`,
  edit: "编辑",
  remove: "删除",
  toggleDetails: "展开或收起分发状态",
  targetsHeading: "各主机与 CLI 同步状态",
  targetsEmpty: "当前作用域下还没有检测到可写入的 CLI 目标。",
  disabledToolsLabel: "禁用工具",

  modalAddTitle: "添加第三方 MCP 服务",
  modalEditTitle: (name: string) => `编辑 MCP · ${name}`,
  fieldName: "服务标识（写入配置键名）",
  fieldNameHint: "仅限字母、数字、点、下划线与连字符；保留名 moshi 不可使用。",
  fieldDisplayName: "显示名称",
  fieldDescription: "简介（可选）",
  fieldEnabled: "启用此服务并参与同步",
  fieldTransport: "传输协议",
  fieldCommand: "启动命令（command）",
  fieldArgs: "命令参数（每行一个参数，可选）",
  fieldEnv: "普通环境变量（每行 KEY=VALUE，请勿填密钥）",
  fieldSecretEnv: "敏感环境变量（存入钥匙串；不落盘 ELO 元数据，同步时以 0600 写入目标 CLI 配置）",
  fieldUrl: "服务地址（Streamable HTTP URL，请勿在 URL 中嵌入密钥）",
  fieldHeaders: "普通请求头（每行 Header: Value，请勿填密钥）",
  fieldSecretHeaders: "敏感请求头（存入钥匙串；不落盘 ELO 元数据，同步时以 0600 写入目标 CLI 配置）",
  secretSavedBadge: "已存钥匙串",
  secretMarkDelete: "移除密钥",
  secretUndoDelete: "撤销移除",
  secretPendingDelete: "保存后移除",
  secretKeyPlaceholder: "键名（例如 API_KEY 或 Authorization）",
  secretValPlaceholder: "密钥值（输入以新增或覆盖）",
  secretAddRow: "新增密钥项",
  secretRemoveRow: "删除",
  secretReuseConfirm: "目标地址或启动命令已变更：我确认继续将已有钥匙串密钥复用给新的目标服务",
  errSecretReuseConfirm: "目标地址或启动命令已变更，请勾选确认复用已有密钥，或先移除/替换密钥后再保存。",
  fieldScope: "分发作用域",
  fieldHosts: "选择目标主机",
  localMac: "本机 Mac",
  offlineSuffix: "（离线）",
  fieldClients: "目标 CLI",
  fieldPolicy: "工具权限说明",
  fieldPolicyNote: "第三方 MCP 直连目标 CLI，工具调用权限遵循各 CLI 自身审批策略。如需禁用特定工具，可在下方配置（仅 Codex 与 Antigravity 原生支持）。",
  fieldDisabledTools: "禁用工具列表（仅 Codex / Antigravity 原生支持，逗号或换行分隔，可选）",
  errDisabledToolsClaude: "Claude Code 不支持按服务配置禁用工具；请取消勾选 Claude Code 或清空禁用工具列表。",
  cancel: "取消",
  save: "保存",
  saving: "保存中…",

  errNameRequired: "请填写服务标识。",
  errNameReserved: "moshi 为 ELO 内置保留名，请使用其他名称。",
  errNameInvalid: "服务标识须以字母或数字开头，仅允许字母、数字、.、_、-（最多 64 字符）。",
  errCommandRequired: "Stdio 模式必须填写启动命令。",
  errUrlRequired: "HTTP 模式必须填写有效的 http:// 或 https:// 地址。",
  errClientsRequired: "请至少选择一个目标 CLI。",
  errHostsRequired: "「指定主机」作用域至少需要选择一台主机。",

  forceTitle: (serverName: string, hostName: string, clientLabel: string) =>
    `覆盖「${hostName}」上 ${clientLabel} 的「${serverName}」配置？`,
  forceDesc: (configPath: string | undefined) =>
    configPath
      ? `仅会强制覆盖该目标配置文件中的同名条目（${configPath}），不影响其他主机或 CLI。`
      : "仅会强制覆盖该目标 CLI 中的同名条目，不影响其他主机或 CLI。",
  forceConfirm: "确认覆盖",

  deleteTitle: (name: string) => `删除第三方 MCP「${name}」？`,
  deleteDesc: "这会从 ELO 纳管目录移除该服务，并清除它在钥匙串中保存的所有敏感密钥。",
  deleteUninstall: "同时从本机与在线远程主机的 CLI 配置文件中移除 ELO 受管条目",
  deleteConfirm: "确认删除",
};

type CustomMcpCopy = typeof zh;

const en: CustomMcpCopy = {
  title: "Third-party MCP servers",
  desc: "Manage external Stdio and Streamable HTTP MCP servers in one catalog and distribute them across Claude Code, Codex, and Antigravity on this Mac and remote hosts. Secrets stay in Keychain (never in ELO metadata or receipts) and are written to target CLI configs with 0600 permissions when synced.",
  add: "Add MCP",
  syncAll: "Sync all",
  syncAllIdle: "No third-party MCP servers to sync",
  syncAllOffline: "Selected host is offline",
  empty: "No third-party MCP servers added yet. Choose Add MCP to configure and distribute external servers across hosts and CLIs.",
  transport: { stdio: "Stdio", http: "HTTP" },
  policy: {
    read_only: "Legacy policy (edit required)",
    approve_writes: "Legacy policy (edit required)",
    full: "Client approval policy",
  },
  scope: {
    global: "Global (local + remote)",
    local: "This Mac only",
    selected: "Selected hosts",
  },
  scopeSelectedCount: (count) => `Selected hosts (${count})`,
  secretCount: (count) => `${count} Keychain ${count === 1 ? "secret" : "secrets"}`,
  disabledTag: "Disabled",
  targetState: {
    installed: "Synced",
    outdated: "Update available",
    conflict: "Name conflict",
    not_installed: "Not synced",
    cli_missing: "CLI not found",
    disabled: "Disabled",
    error: "Sync error",
  },
  summarySynced: (done, total) => `${done}/${total} synced`,
  summaryConflict: (count) => `${count} ${count === 1 ? "conflict" : "conflicts"}`,
  summaryError: (count) => `${count} ${count === 1 ? "error" : "errors"}`,
  summaryPending: (count) => `${count} pending`,
  summaryDisabled: "Disabled",
  summaryNoTargets: "No matching targets",
  sync: "Sync",
  forceSync: "Force overwrite",
  installOnHost: (host) => `Install on ${host}`,
  uninstallFromHost: "Uninstall here",
  groupInstalled: (host, count) => `Installed on ${host} (${count})`,
  groupInstalledHint: "Active on this host across selected CLIs",
  groupAvailable: (host, count) => `Not installed on ${host} · From catalog (${count})`,
  groupAvailableHint: "Dimmed · Click to install on this host",
  groupEmptyInstalled: (host) => `No third-party MCP servers installed on “${host}” yet. Install one below.`,
  groupEmptyAvailable: (host) => `Every catalog MCP server is already installed on “${host}”.`,
  usedOnHosts: (hosts) => `Used on: ${hosts}`,
  edit: "Edit",
  remove: "Delete",
  toggleDetails: "Toggle distribution status",
  targetsHeading: "Host & CLI sync status",
  targetsEmpty: "No eligible CLI targets found in this scope yet.",
  disabledToolsLabel: "Disabled tools",

  modalAddTitle: "Add third-party MCP server",
  modalEditTitle: (name) => `Edit MCP · ${name}`,
  fieldName: "Server key (written into CLI configs)",
  fieldNameHint: "Letters, numbers, dots, underscores, and hyphens only. Reserved name “moshi” is not allowed.",
  fieldDisplayName: "Display name",
  fieldDescription: "Description (optional)",
  fieldEnabled: "Enable this server for syncing",
  fieldTransport: "Transport",
  fieldCommand: "Command",
  fieldArgs: "Arguments (one per line, optional)",
  fieldEnv: "Plain environment variables (KEY=VALUE per line, no secrets)",
  fieldSecretEnv: "Secret environment variables (stored in Keychain; materialized with 0600 into target CLI config on sync)",
  fieldUrl: "Endpoint URL (Streamable HTTP, no credentials in URL)",
  fieldHeaders: "Plain HTTP headers (Header: Value per line, no secrets)",
  fieldSecretHeaders: "Secret HTTP headers (stored in Keychain; materialized with 0600 into target CLI config on sync)",
  secretSavedBadge: "In Keychain",
  secretMarkDelete: "Remove secret",
  secretUndoDelete: "Keep secret",
  secretPendingDelete: "Removed on save",
  secretKeyPlaceholder: "Key (e.g. API_KEY or Authorization)",
  secretValPlaceholder: "Secret value (enter to add or replace)",
  secretAddRow: "Add secret entry",
  secretRemoveRow: "Remove",
  secretReuseConfirm: "Endpoint or command changed: I confirm reusing existing Keychain secrets with this new destination",
  errSecretReuseConfirm: "Endpoint or command changed. Confirm reusing existing Keychain secrets or remove/replace them before saving.",
  fieldScope: "Distribution scope",
  fieldHosts: "Target hosts",
  localMac: "This Mac",
  offlineSuffix: " (offline)",
  fieldClients: "Target CLIs",
  fieldPolicy: "Tool permission policy",
  fieldPolicyNote: "Third-party MCP servers connect directly to each CLI, so tool permissions follow each CLI's own approval policy. Use Disabled tools below to block specific tools (natively supported on Codex and Antigravity only).",
  fieldDisabledTools: "Disabled tools (Codex & Antigravity only, comma or newline separated, optional)",
  errDisabledToolsClaude: "Claude Code does not support per-server disabled tools. Uncheck Claude Code or clear Disabled tools.",
  cancel: "Cancel",
  save: "Save",
  saving: "Saving…",

  errNameRequired: "Enter a server key.",
  errNameReserved: "“moshi” is reserved by ELO. Choose another key.",
  errNameInvalid: "Must start with a letter or digit and use only letters, digits, ., _, or - (max 64 chars).",
  errCommandRequired: "Command is required for Stdio transport.",
  errUrlRequired: "Enter a valid http:// or https:// URL.",
  errClientsRequired: "Select at least one target CLI.",
  errHostsRequired: "Select at least one host for the Selected hosts scope.",

  forceTitle: (serverName, hostName, clientLabel) =>
    `Overwrite “${serverName}” for ${clientLabel} on ${hostName}?`,
  forceDesc: (configPath) =>
    configPath
      ? `Only the conflicting entry in ${configPath} will be overwritten. Other hosts and CLIs are not affected.`
      : "Only this conflicting CLI entry will be overwritten. Other hosts and CLIs are not affected.",
  forceConfirm: "Overwrite entry",

  deleteTitle: (name) => `Delete third-party MCP “${name}”?`,
  deleteDesc: "Removes this server from the ELO catalog and deletes all associated Keychain secrets.",
  deleteUninstall: "Also remove ELO-managed entries from local and online remote CLI configs",
  deleteConfirm: "Delete",
};

const copy: Record<Language, CustomMcpCopy> = { "zh-CN": zh, en };

const TARGET_TONE: Record<CustomMcpTargetState, Tone> = {
  installed: "ok",
  outdated: "info",
  conflict: "warn",
  not_installed: "off",
  cli_missing: "off",
  disabled: "off",
  error: "error",
};

const SERVER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u;
const SENSITIVE_ARG_FLAG_RE = /^(--?(?:token|api[-_]?key|secret|password|passwd|auth|bearer|credential|access[-_]?token|private[-_]?key)=)(.+)$/iu;
const SENSITIVE_LITERAL_RE = /^(?:Bearer\s+\S+|sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{12,}|gho_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[0-9A-Za-z_-]{16,})$/iu;

function redactEndpointSummary(server: CustomMcpServerRecord): string {
  if (server.transport === "http") {
    const raw = (server.url ?? "").trim();
    if (!raw) return "";
    try {
      const parsed = new URL(raw);
      const redactedUser = parsed.username || parsed.password ? "***@" : "";
      const redactedQuery = parsed.search ? "?…" : "";
      return `${parsed.protocol}//${redactedUser}${parsed.host}${parsed.pathname}${redactedQuery}`;
    } catch {
      return raw.replace(/\/\/[^/@]+@/u, "//***@").replace(/\?.*$/u, "?…");
    }
  }
  const safeArgs = (server.args ?? []).map((arg) => {
    const flagMatch = SENSITIVE_ARG_FLAG_RE.exec(arg);
    if (flagMatch) return `${flagMatch[1]}***`;
    if (SENSITIVE_LITERAL_RE.test(arg.trim())) return "***";
    return arg;
  });
  return [server.command, ...safeArgs].filter(Boolean).join(" ");
}

function destinationIdentity(
  transport: CustomMcpTransport,
  command: string,
  args: readonly string[],
  url: string,
): string {
  if (transport === "http") {
    try {
      const parsed = new URL(url.trim());
      return `http:${parsed.origin.toLowerCase()}`;
    } catch {
      return `http:${url.trim().toLowerCase()}`;
    }
  }
  return `stdio:${command.trim()}|${JSON.stringify(args)}`;
}

function isServerInstalledOnHost(
  server: CustomMcpServerRecord,
  targets: readonly CustomMcpTargetSyncStatus[],
  hostId: string,
): boolean {
  const hostTargets = targets.filter((t) => t.serverId === server.id && t.hostId === hostId);
  if (hostTargets.some((t) => t.state === "installed" || t.state === "outdated")) return true;
  return isServerAssignedToHost(server, hostId);
}

export interface CustomMcpCatalogSectionProps {
  language: Language;
  catalog: CustomMcpCatalogSnapshot;
  remoteHosts: readonly RemoteHostShareStatus[];
  /** Currently selected host in Host Overview (`"local"` or remote `hostId`). */
  selectedHostId?: "local" | string;
  selectedHostName?: string;
  selectedHostOnline?: boolean;
  running: string | undefined;
  busy: boolean;
  noticeAt(scope: string): ReactNode;
  onSave(request: CustomMcpSaveRequest): Promise<boolean>;
  onDelete(request: CustomMcpDeleteRequest): Promise<boolean>;
  onSync(request?: CustomMcpSyncRequest): void;
}

function isServerAssignedToHost(server: CustomMcpServerRecord, hostId: string): boolean {
  if (!server.enabled) return false;
  if (server.scope === "global") return true;
  if (server.scope === "local") return hostId === "local";
  return (server.hostIds ?? []).includes(hostId);
}

function toSaveRequest(server: CustomMcpServerRecord, patch: Partial<CustomMcpSaveRequest>): CustomMcpSaveRequest {
  return {
    id: server.id,
    name: server.name,
    displayName: server.displayName,
    ...(server.description ? { description: server.description } : {}),
    enabled: server.enabled,
    transport: server.transport,
    ...(server.transport === "stdio"
      ? { command: server.command, args: server.args ?? [], env: server.env ?? {} }
      : { url: server.url, headers: server.headers ?? {} }),
    scope: server.scope,
    ...(server.hostIds ? { hostIds: server.hostIds } : {}),
    clients: server.clients,
    toolPolicy: server.toolPolicy,
    disabledTools: server.disabledTools ?? [],
    ...patch,
  };
}

function summarizeTargets(
  server: CustomMcpServerRecord,
  targets: readonly CustomMcpTargetSyncStatus[],
  t: CustomMcpCopy,
): { tone: Tone; label: string } {
  if (!server.enabled) return { tone: "off", label: t.summaryDisabled };
  const active = targets.filter((item) => item.state !== "cli_missing");
  if (active.length === 0) return { tone: "off", label: t.summaryNoTargets };
  const errors = active.filter((item) => item.state === "error").length;
  if (errors > 0) return { tone: "error", label: t.summaryError(errors) };
  const conflicts = active.filter((item) => item.state === "conflict").length;
  if (conflicts > 0) return { tone: "warn", label: t.summaryConflict(conflicts) };
  const pending = active.filter((item) => item.state === "not_installed" || item.state === "outdated").length;
  if (pending > 0) return { tone: "info", label: t.summaryPending(pending) };
  const done = active.filter((item) => item.state === "installed").length;
  return { tone: done === active.length ? "ok" : "off", label: t.summarySynced(done, active.length) };
}

export function CustomMcpCatalogSection({
  language,
  catalog,
  remoteHosts,
  selectedHostId = "local",
  selectedHostName,
  selectedHostOnline = true,
  running,
  busy,
  noticeAt,
  onSave,
  onDelete,
  onSync,
}: CustomMcpCatalogSectionProps): React.JSX.Element {
  const t = copy[language];
  const headId = useId();
  const [editing, setEditing] = useState<CustomMcpServerRecord | "new">();
  const [deleting, setDeleting] = useState<CustomMcpServerRecord>();
  const [uninstallOnDelete, setUninstallOnDelete] = useState(true);
  const [forceTarget, setForceTarget] = useState<{ server: CustomMcpServerRecord; target: CustomMcpTargetSyncStatus }>();
  const deleteDialogRef = useRef<HTMLDivElement | null>(null);
  const forceDialogRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!deleting) return;
    const opener = document.activeElement;
    deleteDialogRef.current?.focus();
    return () => { if (opener instanceof HTMLElement && opener.isConnected) opener.focus(); };
  }, [deleting]);

  useEffect(() => {
    if (!forceTarget) return;
    const opener = document.activeElement;
    forceDialogRef.current?.focus();
    return () => { if (opener instanceof HTMLElement && opener.isConnected) opener.focus(); };
  }, [forceTarget]);

  const hostLabel = selectedHostName
    ?? (selectedHostId === "local" ? t.localMac : remoteHosts.find((h) => h.hostId === selectedHostId)?.hostName ?? selectedHostId);
  const syncingAll = running === "custom-mcp-sync:all";
  const hasServers = catalog.servers.length > 0;
  const installedServers = catalog.servers.filter((server) => isServerInstalledOnHost(server, catalog.targets, selectedHostId));
  const availableServers = catalog.servers.filter((server) => !isServerInstalledOnHost(server, catalog.targets, selectedHostId));

  const installOnSelectedHost = async (server: CustomMcpServerRecord): Promise<void> => {
    const allHostIds = ["local", ...remoteHosts.map((h) => h.hostId)];
    const currentHosts = server.scope === "global"
      ? allHostIds
      : server.scope === "local"
        ? ["local"]
        : [...(server.hostIds ?? [])];
    const nextHosts = [...new Set([...currentHosts, selectedHostId])];
    const nextScope: CustomMcpScope = nextHosts.length === 1 && nextHosts[0] === "local" ? "local" : "selected";
    const ok = await onSave(toSaveRequest(server, {
      enabled: true,
      scope: nextScope,
      ...(nextScope === "selected" ? { hostIds: nextHosts } : { hostIds: undefined }),
    }));
    if (ok && selectedHostOnline) onSync({ serverId: server.id, hostId: selectedHostId });
  };

  const uninstallFromSelectedHost = async (server: CustomMcpServerRecord): Promise<void> => {
    const allHostIds = ["local", ...remoteHosts.map((h) => h.hostId)];
    const currentHosts = server.scope === "global"
      ? allHostIds
      : server.scope === "local"
        ? ["local"]
        : [...(server.hostIds ?? [])];
    const remaining = currentHosts.filter((id) => id !== selectedHostId);
    // `onSave` already reconciles and removes uninstalled targets from CLI configs.
    await onSave(toSaveRequest(
      server,
      remaining.length === 0
        ? { enabled: false }
        : remaining.length === 1 && remaining[0] === "local"
          ? { scope: "local", hostIds: undefined }
          : { scope: "selected", hostIds: remaining },
    ));
  };

  return (
    <section className="agent-access-settings__section" aria-labelledby={headId}>
      <SectionHead
        id={headId}
        title={t.title}
        description={t.desc}
        action={(
          <>
            <RunButton
              label={t.syncAll}
              title={!selectedHostOnline ? t.syncAllOffline : (hasServers ? undefined : t.syncAllIdle)}
              running={syncingAll}
              blocked={!hasServers || !selectedHostOnline || (busy && !syncingAll)}
              onClick={() => onSync({ hostId: selectedHostId })}
            />
            <RunButton
              label={t.add}
              variant="primary"
              blocked={busy}
              onClick={() => setEditing("new")}
            />
          </>
        )}
      />

      <SettingsGroupCard>
        {noticeAt("custom-mcp") ? <div className="agent-access-settings__strip">{noticeAt("custom-mcp")}</div> : null}
        {catalog.servers.length === 0 ? (
          <p className="agent-access-settings__empty">{t.empty}</p>
        ) : (
          <>
            <div className="agent-access-settings__group-divider">
              <span>{t.groupInstalled(hostLabel, installedServers.length)}</span>
              <span>{t.groupInstalledHint}</span>
            </div>
            {installedServers.length === 0 ? (
              <p className="agent-access-settings__empty">{t.groupEmptyInstalled(hostLabel)}</p>
            ) : (
              <ul className="agent-access-settings__rows">
                {installedServers.map((server) => {
                  const serverTargets = catalog.targets.filter((target) => target.serverId === server.id);
                  return (
                    <CustomMcpServerRow
                      key={server.id}
                      server={server}
                      targets={serverTargets}
                      dimmed={false}
                      hostLabel={hostLabel}
                      hostOnline={selectedHostOnline}
                      language={language}
                      t={t}
                      running={running}
                      busy={busy}
                      notice={noticeAt(`custom-mcp:${server.id}`)}
                      onSync={() => onSync({ serverId: server.id, hostId: selectedHostId })}
                      onRequestForceTarget={(target) => setForceTarget({ server, target })}
                      onToggleHost={() => { void uninstallFromSelectedHost(server); }}
                      onEdit={() => setEditing(server)}
                      onDelete={() => {
                        setUninstallOnDelete(true);
                        setDeleting(server);
                      }}
                    />
                  );
                })}
              </ul>
            )}

            {availableServers.length > 0 ? (
              <>
                <div className="agent-access-settings__group-divider">
                  <span>{t.groupAvailable(hostLabel, availableServers.length)}</span>
                  <span>{t.groupAvailableHint}</span>
                </div>
                <ul className="agent-access-settings__rows">
                  {availableServers.map((server) => {
                    const serverTargets = catalog.targets.filter((target) => target.serverId === server.id);
                    const usedHosts = [
                      ...(isServerAssignedToHost(server, "local") ? [t.localMac] : []),
                      ...remoteHosts.filter((h) => isServerAssignedToHost(server, h.hostId)).map((h) => h.hostName),
                    ];
                    return (
                      <CustomMcpServerRow
                        key={server.id}
                        server={server}
                        targets={serverTargets}
                        dimmed
                        usedHosts={usedHosts}
                        hostLabel={hostLabel}
                        hostOnline={selectedHostOnline}
                        language={language}
                        t={t}
                        running={running}
                        busy={busy}
                        notice={noticeAt(`custom-mcp:${server.id}`)}
                        onSync={() => onSync({ serverId: server.id, hostId: selectedHostId })}
                        onRequestForceTarget={(target) => setForceTarget({ server, target })}
                        onToggleHost={() => { void installOnSelectedHost(server); }}
                        onEdit={() => setEditing(server)}
                        onDelete={() => {
                          setUninstallOnDelete(true);
                          setDeleting(server);
                        }}
                      />
                    );
                  })}
                </ul>
              </>
            ) : null}
          </>
        )}
      </SettingsGroupCard>

      {editing ? (
        <CustomMcpEditorModal
          language={language}
          t={t}
          initial={editing === "new" ? undefined : editing}
          remoteHosts={remoteHosts}
          saving={running === "custom-mcp-save"}
          onCancel={() => setEditing(undefined)}
          onSubmit={async (request) => {
            const ok = await onSave(request);
            if (ok) setEditing(undefined);
          }}
        />
      ) : null}

      {forceTarget ? (
        <div className="agent-access-settings__backdrop" role="presentation">
          <div
            ref={forceDialogRef}
            tabIndex={-1}
            className="agent-access-settings__confirm"
            role="alertdialog"
            aria-modal="true"
            aria-label={t.forceTitle(
              forceTarget.server.displayName || forceTarget.server.name,
              forceTarget.target.hostName,
              CLIENT_LABEL[forceTarget.target.client] ?? forceTarget.target.client,
            )}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === "Escape") { event.preventDefault(); setForceTarget(undefined); }
            }}
          >
            <h3>
              {t.forceTitle(
                forceTarget.server.displayName || forceTarget.server.name,
                forceTarget.target.hostName,
                CLIENT_LABEL[forceTarget.target.client] ?? forceTarget.target.client,
              )}
            </h3>
            <div className="agent-access-settings__confirm-body">
              <p>{t.forceDesc(forceTarget.target.configPath)}</p>
            </div>
            <div className="agent-access-settings__confirm-actions">
              <button type="button" className="settings-button" onClick={() => setForceTarget(undefined)}>{t.cancel}</button>
              <button
                type="button"
                className="settings-button settings-button--primary"
                disabled={busy}
                onClick={() => {
                  const { server, target } = forceTarget;
                  setForceTarget(undefined);
                  onSync({ serverId: server.id, hostId: target.hostId, client: target.client, force: true });
                }}
              >
                {t.forceConfirm}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {deleting ? (
        <div className="agent-access-settings__backdrop" role="presentation">
          <div
            ref={deleteDialogRef}
            tabIndex={-1}
            className="agent-access-settings__confirm"
            role="alertdialog"
            aria-modal="true"
            aria-label={t.deleteTitle(deleting.displayName || deleting.name)}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === "Escape") { event.preventDefault(); setDeleting(undefined); }
            }}
          >
            <h3>{t.deleteTitle(deleting.displayName || deleting.name)}</h3>
            <div className="agent-access-settings__confirm-body">
              <p>{t.deleteDesc}</p>
              <label className="agent-access-settings__plan-ack">
                <input
                  type="checkbox"
                  checked={uninstallOnDelete}
                  onChange={(event) => setUninstallOnDelete(event.currentTarget.checked)}
                />
                <span>{t.deleteUninstall}</span>
              </label>
            </div>
            <div className="agent-access-settings__confirm-actions">
              <button type="button" className="settings-button" onClick={() => setDeleting(undefined)}>{t.cancel}</button>
              <button
                type="button"
                className="settings-button settings-button--danger"
                disabled={busy}
                onClick={() => {
                  const id = deleting.id;
                  setDeleting(undefined);
                  void onDelete({ id, uninstallTargets: uninstallOnDelete });
                }}
              >
                {t.deleteConfirm}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}

function CustomMcpServerRow({
  server,
  targets,
  dimmed,
  usedHosts,
  hostLabel,
  hostOnline,
  language,
  t,
  running,
  busy,
  notice,
  onSync,
  onRequestForceTarget,
  onToggleHost,
  onEdit,
  onDelete,
}: {
  server: CustomMcpServerRecord;
  targets: readonly CustomMcpTargetSyncStatus[];
  dimmed: boolean;
  usedHosts?: readonly string[];
  hostLabel: string;
  hostOnline: boolean;
  language: Language;
  t: CustomMcpCopy;
  running: string | undefined;
  busy: boolean;
  notice: ReactNode;
  onSync(): void;
  onRequestForceTarget(target: CustomMcpTargetSyncStatus): void;
  onToggleHost(): void;
  onEdit(): void;
  onDelete(): void;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const syncKey = `custom-mcp-sync:${server.id}`;
  const isSyncing = running === syncKey;
  const summary = summarizeTargets(server, targets, t);
  const secretCount = (server.secretEnvKeys?.length ?? 0) + (server.secretHeaderKeys?.length ?? 0);
  const scopeLabel = server.scope === "selected"
    ? t.scopeSelectedCount(server.hostIds?.length ?? 0)
    : t.scope[server.scope];
  const endpointSummary = redactEndpointSummary(server);
  const clientLabels = server.clients.map((client) => CLIENT_LABEL[client] ?? client).join(language === "en" ? ", " : "、");

  return (
    <li className="agent-access-settings__row agent-access-settings__row--skill" data-state={server.enabled ? "enabled" : "disabled"} data-dimmed={dimmed ? "true" : undefined}>
      <div className="agent-access-settings__row-main">
        <div className="agent-access-settings__row-title">
          <button
            type="button"
            className="agent-access-settings__twist"
            aria-expanded={open}
            aria-controls={panelId}
            title={t.toggleDetails}
            onClick={() => setOpen((shown) => !shown)}
          >
            <span className={`orca-disclosure__chevron${open ? " orca-disclosure__chevron--open" : ""}`} aria-hidden="true">▶</span>
            <strong>{server.displayName || server.name}</strong>
          </button>
          <code className="agent-access-settings__slug">{server.name}</code>
          <span className="settings-chip">{t.transport[server.transport]}</span>
          <span className="settings-chip">{t.policy[server.toolPolicy]}</span>
          {secretCount > 0 ? <span className="settings-chip">{t.secretCount(secretCount)}</span> : null}
          {dimmed && usedHosts && usedHosts.length > 0 ? (
            <span className="settings-chip">{t.usedOnHosts(usedHosts.join(language === "en" ? ", " : "、"))}</span>
          ) : null}
          {!server.enabled ? <span className="settings-chip">{t.disabledTag}</span> : null}
        </div>
        <div className="agent-access-settings__row-body">
          {server.description ? <p className="agent-access-settings__row-desc">{server.description}</p> : null}
          <span className="agent-access-settings__path" title={endpointSummary}>
            {[scopeLabel, clientLabels, endpointSummary].filter(Boolean).join(" · ")}
          </span>
          {server.disabledTools?.length ? (
            <p className="agent-access-settings__row-entry">
              <span>{t.disabledToolsLabel}</span>
              <code>{server.disabledTools.join(", ")}</code>
            </p>
          ) : null}
          {notice}
          {open ? (
            <div className="agent-access-settings__custom-targets" id={panelId}>
              <strong className="agent-access-settings__custom-targets-head">{t.targetsHeading}</strong>
              {targets.length === 0 ? (
                <p className="agent-access-settings__row-note" data-tone="off">{t.targetsEmpty}</p>
              ) : (
                <ul className="agent-access-settings__custom-target-list">
                  {targets.map((target) => {
                    const tone = TARGET_TONE[target.state] ?? "off";
                    const detail = readable(target.detail, language);
                    return (
                      <li key={`${target.hostId}:${target.client}`} className="agent-access-settings__custom-target-item">
                        <div className="agent-access-settings__custom-target-lead">
                          <AgentGlyph agent={target.client} size="sm" showTitle={false} />
                          <div className="agent-access-settings__custom-target-copy">
                            <strong>{target.hostName} · {CLIENT_LABEL[target.client] ?? target.client}</strong>
                            {target.configPath ? (
                              <span className="agent-access-settings__path" title={target.configPath}>
                                {compactPath(target.configPath)}
                              </span>
                            ) : null}
                            {detail ? <span className="agent-access-settings__row-detail">{detail}</span> : null}
                          </div>
                        </div>
                        <div className="agent-access-settings__custom-target-end">
                          <StatusBadge tone={tone}>{t.targetState[target.state] ?? target.state}</StatusBadge>
                          {target.state === "conflict" ? (
                            <RunButton
                              label={t.forceSync}
                              ariaLabel={`${t.forceSync} · ${server.name} · ${target.hostName} · ${CLIENT_LABEL[target.client] ?? target.client}`}
                              blocked={busy}
                              onClick={() => onRequestForceTarget(target)}
                            />
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          ) : null}
        </div>
      </div>

      <StatusBadge tone={dimmed ? "off" : summary.tone}>{dimmed ? t.targetState.not_installed : summary.label}</StatusBadge>
      <div className="agent-access-settings__actions">
        {dimmed ? (
          <RunButton
            label={t.installOnHost(hostLabel)}
            ariaLabel={`${t.installOnHost(hostLabel)} · ${server.name}`}
            variant="primary"
            blocked={busy || !hostOnline}
            onClick={onToggleHost}
          />
        ) : (
          <>
            <RunButton
              label={t.sync}
              ariaLabel={`${t.sync} · ${server.name}`}
              running={isSyncing}
              blocked={!hostOnline || (busy && !isSyncing)}
              onClick={() => onSync()}
            />
            <RunButton
              label={t.uninstallFromHost}
              ariaLabel={`${t.uninstallFromHost} · ${server.name}`}
              variant="ghost"
              blocked={busy || !hostOnline}
              onClick={onToggleHost}
            />
          </>
        )}
        <RunButton
          label={t.edit}
          ariaLabel={`${t.edit} · ${server.name}`}
          variant="ghost"
          blocked={busy}
          onClick={onEdit}
        />
        <RunButton
          label={t.remove}
          ariaLabel={`${t.remove} · ${server.name}`}
          variant="ghost"
          blocked={busy}
          onClick={onDelete}
        />
      </div>
    </li>
  );
}

interface SecretRowDraft {
  id: string;
  key: string;
  value: string;
}

function serializePairs(record: Record<string, string> | undefined, separator: "=" | ": "): string {
  if (!record) return "";
  return Object.entries(record)
    .map(([key, value]) => `${key}${separator}${value}`)
    .join("\n");
}

function parsePairs(raw: string, separator: "=" | ":"): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const index = trimmed.indexOf(separator);
    if (index <= 0) continue;
    const key = trimmed.slice(0, index).trim();
    const value = trimmed.slice(index + 1).trim();
    if (key) out[key] = value;
  }
  return out;
}

function CustomMcpEditorModal({
  language,
  t,
  initial,
  remoteHosts,
  saving,
  onCancel,
  onSubmit,
}: {
  language: Language;
  t: CustomMcpCopy;
  initial?: CustomMcpServerRecord;
  remoteHosts: readonly RemoteHostShareStatus[];
  saving: boolean;
  onCancel(): void;
  onSubmit(request: CustomMcpSaveRequest): Promise<void>;
}): React.JSX.Element {
  const titleId = useId();
  const dialogRef = useRef<HTMLElement | null>(null);
  const [name, setName] = useState(initial?.name ?? "");
  const [displayName, setDisplayName] = useState(initial?.displayName ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  const [transport, setTransport] = useState<CustomMcpTransport>(initial?.transport ?? "stdio");
  const [command, setCommand] = useState(initial?.command ?? "");
  const [argsText, setArgsText] = useState((initial?.args ?? []).join("\n"));
  const [envText, setEnvText] = useState(serializePairs(initial?.env, "="));
  const [url, setUrl] = useState(initial?.url ?? "");
  const [headersText, setHeadersText] = useState(serializePairs(initial?.headers, ": "));
  const [scope, setScope] = useState<CustomMcpScope>(initial?.scope ?? "global");
  const [selectedHosts, setSelectedHosts] = useState<string[]>(() => [...(initial?.hostIds ?? ["local"])]);
  const [clients, setClients] = useState<AgentHubClientId[]>(() =>
    initial?.clients?.length ? [...initial.clients] : ["claude", "codex", "agy"],
  );
  const [disabledToolsText, setDisabledToolsText] = useState((initial?.disabledTools ?? []).join(", "));

  const [deletedSecretEnvKeys, setDeletedSecretEnvKeys] = useState<Record<string, boolean>>({});
  const [deletedSecretHeaderKeys, setDeletedSecretHeaderKeys] = useState<Record<string, boolean>>({});
  const [newSecretEnvRows, setNewSecretEnvRows] = useState<SecretRowDraft[]>([]);
  const [newSecretHeaderRows, setNewSecretHeaderRows] = useState<SecretRowDraft[]>([]);
  const [confirmReuseSecrets, setConfirmReuseSecrets] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    const opener = document.activeElement;
    dialogRef.current?.focus();
    return () => { if (opener instanceof HTMLElement && opener.isConnected) opener.focus(); };
  }, []);

  const parsedArgs = argsText.split(/\r?\n/u).map((item) => item.trim()).filter(Boolean);
  const initialIdentity = initial
    ? destinationIdentity(initial.transport, initial.command ?? "", initial.args ?? [], initial.url ?? "")
    : undefined;
  const currentIdentity = destinationIdentity(transport, command, parsedArgs, url);
  const existingKeysForTransport = initial && initial.transport === transport
    ? (transport === "stdio" ? (initial.secretEnvKeys ?? []) : (initial.secretHeaderKeys ?? []))
    : [];
  const deletedMapForTransport = transport === "stdio" ? deletedSecretEnvKeys : deletedSecretHeaderKeys;
  const replacedKeySet = new Set(
    (transport === "stdio" ? newSecretEnvRows : newSecretHeaderRows)
      .filter((row) => row.key.trim() && row.value.length > 0)
      .map((row) => row.key.trim()),
  );
  const hasRetainedExistingSecrets = existingKeysForTransport.some(
    (key) => deletedMapForTransport[key] !== true && !replacedKeySet.has(key),
  );
  const destinationChangedWithRetainedSecrets = Boolean(
    initial && initialIdentity !== currentIdentity && hasRetainedExistingSecrets,
  );

  const toggleClient = (client: AgentHubClientId, checked: boolean): void => {
    setClients((current) => (checked ? [...new Set([...current, client])] : current.filter((item) => item !== client)));
  };

  const toggleHost = (hostId: string, checked: boolean): void => {
    setSelectedHosts((current) => (checked ? [...new Set([...current, hostId])] : current.filter((item) => item !== hostId)));
  };

  const handleSubmit = (event: React.FormEvent): void => {
    event.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) { setError(t.errNameRequired); return; }
    if (trimmedName.toLowerCase() === "moshi") { setError(t.errNameReserved); return; }
    if (!SERVER_NAME_RE.test(trimmedName)) { setError(t.errNameInvalid); return; }
    if (transport === "stdio" && !command.trim()) { setError(t.errCommandRequired); return; }
    if (transport === "http") {
      try {
        const parsed = new URL(url.trim());
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") { setError(t.errUrlRequired); return; }
      } catch {
        setError(t.errUrlRequired);
        return;
      }
    }
    if (clients.length === 0) { setError(t.errClientsRequired); return; }
    if (scope === "selected" && selectedHosts.length === 0) { setError(t.errHostsRequired); return; }
    const disabledTools = disabledToolsText.split(/[,\r\n]+/u).map((item) => item.trim()).filter(Boolean);
    if (disabledTools.length > 0 && clients.includes("claude")) {
      setError(t.errDisabledToolsClaude);
      return;
    }
    if (destinationChangedWithRetainedSecrets && !confirmReuseSecrets) {
      setError(t.errSecretReuseConfirm);
      return;
    }
    setError(undefined);

    const secretEnvValues: Record<string, string> = {};
    for (const key of initial?.secretEnvKeys ?? []) {
      if (deletedSecretEnvKeys[key]) secretEnvValues[key] = "";
    }
    for (const row of newSecretEnvRows) {
      const k = row.key.trim();
      if (k && row.value.length > 0) secretEnvValues[k] = row.value;
    }

    const secretHeaderValues: Record<string, string> = {};
    for (const key of initial?.secretHeaderKeys ?? []) {
      if (deletedSecretHeaderKeys[key]) secretHeaderValues[key] = "";
    }
    for (const row of newSecretHeaderRows) {
      const k = row.key.trim();
      if (k && row.value.length > 0) secretHeaderValues[k] = row.value;
    }

    const request: CustomMcpSaveRequest = {
      ...(initial?.id ? { id: initial.id } : {}),
      name: trimmedName,
      displayName: displayName.trim() || trimmedName,
      ...(description.trim() ? { description: description.trim() } : {}),
      enabled,
      transport,
      ...(transport === "stdio"
        ? {
            command: command.trim(),
            args: parsedArgs,
            env: parsePairs(envText, "="),
            ...(Object.keys(secretEnvValues).length > 0 ? { secretEnvValues } : {}),
          }
        : {
            url: url.trim(),
            headers: parsePairs(headersText, ":"),
            ...(Object.keys(secretHeaderValues).length > 0 ? { secretHeaderValues } : {}),
          }),
      scope,
      ...(scope === "selected" ? { hostIds: selectedHosts } : {}),
      clients,
      toolPolicy: "full",
      disabledTools,
      ...(destinationChangedWithRetainedSecrets && confirmReuseSecrets ? { confirmReuseSecrets: true } : {}),
    };
    void onSubmit(request);
  };

  const existingSecretKeys = transport === "stdio" ? (initial?.secretEnvKeys ?? []) : (initial?.secretHeaderKeys ?? []);
  const deletedSecrets = transport === "stdio" ? deletedSecretEnvKeys : deletedSecretHeaderKeys;
  const setDeletedSecrets = transport === "stdio" ? setDeletedSecretEnvKeys : setDeletedSecretHeaderKeys;
  const newSecretRows = transport === "stdio" ? newSecretEnvRows : newSecretHeaderRows;
  const setNewSecretRows = transport === "stdio" ? setNewSecretEnvRows : setNewSecretHeaderRows;

  return (
    <div className="agent-access-settings__backdrop" role="presentation">
      <section
        ref={dialogRef}
        tabIndex={-1}
        className="agent-access-settings__wizard agent-access-settings__custom-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Escape" && !saving) { event.preventDefault(); onCancel(); }
        }}
      >
        <header className="agent-access-settings__wizard-head">
          <div className="agent-access-settings__wizard-title">
            <h2 id={titleId}>{initial ? t.modalEditTitle(initial.displayName || initial.name) : t.modalAddTitle}</h2>
            <button type="button" className="settings-icon-button" aria-label={t.cancel} disabled={saving} onClick={onCancel}>
              <svg aria-hidden="true" viewBox="0 0 24 24" width={15} height={15} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round">
                <path d="m6 6 12 12M18 6 6 18" />
              </svg>
            </button>
          </div>
        </header>

        <form className="agent-access-settings__custom-form" onSubmit={handleSubmit}>
          <div className="agent-access-settings__wizard-body">
            {error ? <p className="agent-access-settings__notice" data-tone="error" role="alert">{error}</p> : null}

            <div className="agent-access-settings__custom-grid">
              <label className="agent-access-settings__custom-field">
                <span>{t.fieldName}</span>
                <input
                  type="text"
                  value={name}
                  placeholder="context7"
                  disabled={saving}
                  onChange={(event) => setName(event.currentTarget.value)}
                />
                <small>{t.fieldNameHint}</small>
              </label>
              <label className="agent-access-settings__custom-field">
                <span>{t.fieldDisplayName}</span>
                <input
                  type="text"
                  value={displayName}
                  placeholder="Context7 Docs"
                  disabled={saving}
                  onChange={(event) => setDisplayName(event.currentTarget.value)}
                />
              </label>
            </div>

            <label className="agent-access-settings__custom-field">
              <span>{t.fieldDescription}</span>
              <input
                type="text"
                value={description}
                disabled={saving}
                onChange={(event) => setDescription(event.currentTarget.value)}
              />
            </label>

            <label className="agent-access-settings__plan-ack">
              <input
                type="checkbox"
                checked={enabled}
                disabled={saving}
                onChange={(event) => setEnabled(event.currentTarget.checked)}
              />
              <span>{t.fieldEnabled}</span>
            </label>

            <div className="agent-access-settings__custom-inline">
              <span>{t.fieldTransport}</span>
              <SettingsSegmented<CustomMcpTransport>
                ariaLabel={t.fieldTransport}
                value={transport}
                options={[
                  { value: "stdio", label: t.transport.stdio },
                  { value: "http", label: t.transport.http },
                ]}
                onChange={(next) => setTransport(next)}
              />
            </div>

            {transport === "stdio" ? (
              <>
                <label className="agent-access-settings__custom-field">
                  <span>{t.fieldCommand}</span>
                  <input
                    type="text"
                    value={command}
                    placeholder="npx"
                    disabled={saving}
                    onChange={(event) => setCommand(event.currentTarget.value)}
                  />
                </label>
                <label className="agent-access-settings__custom-field">
                  <span>{t.fieldArgs}</span>
                  <textarea
                    rows={3}
                    value={argsText}
                    placeholder={"-y\n@upstash/context7-mcp"}
                    spellCheck={false}
                    disabled={saving}
                    onChange={(event) => setArgsText(event.currentTarget.value)}
                  />
                </label>
                <label className="agent-access-settings__custom-field">
                  <span>{t.fieldEnv}</span>
                  <textarea
                    rows={2}
                    value={envText}
                    placeholder="LOG_LEVEL=info"
                    spellCheck={false}
                    disabled={saving}
                    onChange={(event) => setEnvText(event.currentTarget.value)}
                  />
                </label>
              </>
            ) : (
              <>
                <label className="agent-access-settings__custom-field">
                  <span>{t.fieldUrl}</span>
                  <input
                    type="url"
                    value={url}
                    placeholder="https://mcp.example.com/mcp"
                    disabled={saving}
                    onChange={(event) => setUrl(event.currentTarget.value)}
                  />
                </label>
                <label className="agent-access-settings__custom-field">
                  <span>{t.fieldHeaders}</span>
                  <textarea
                    rows={2}
                    value={headersText}
                    placeholder="X-Client: ELO"
                    spellCheck={false}
                    disabled={saving}
                    onChange={(event) => setHeadersText(event.currentTarget.value)}
                  />
                </label>
              </>
            )}

            <div className="agent-access-settings__custom-secrets">
              <div className="agent-access-settings__custom-secrets-head">
                <span>{transport === "stdio" ? t.fieldSecretEnv : t.fieldSecretHeaders}</span>
                <button
                  type="button"
                  className="settings-button settings-button--small"
                  disabled={saving}
                  onClick={() => setNewSecretRows((rows) => [...rows, { id: `${Date.now()}-${rows.length}`, key: "", value: "" }])}
                >
                  {t.secretAddRow}
                </button>
              </div>
              {existingSecretKeys.length > 0 ? (
                <ul className="agent-access-settings__custom-secret-chips">
                  {existingSecretKeys.map((key) => {
                    const marked = deletedSecrets[key] === true;
                    return (
                      <li key={key}>
                        <code>{key}</code>
                        <span className={`settings-chip${marked ? " settings-chip--warn" : " settings-chip--ok"}`}>
                          {marked ? t.secretPendingDelete : t.secretSavedBadge}
                        </span>
                        <button
                          type="button"
                          className="settings-button settings-button--small settings-button--ghost"
                          disabled={saving}
                          onClick={() => setDeletedSecrets((current) => ({ ...current, [key]: !marked }))}
                        >
                          {marked ? t.secretUndoDelete : t.secretMarkDelete}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              ) : null}
              {newSecretRows.map((row) => (
                <div key={row.id} className="agent-access-settings__custom-secret-row">
                  <input
                    type="text"
                    aria-label={t.secretKeyPlaceholder}
                    placeholder={t.secretKeyPlaceholder}
                    value={row.key}
                    disabled={saving}
                    onChange={(event) => {
                      const nextKey = event.currentTarget.value;
                      setNewSecretRows((rows) => rows.map((item) => (item.id === row.id ? { ...item, key: nextKey } : item)));
                    }}
                  />
                  <input
                    type="password"
                    aria-label={t.secretValPlaceholder}
                    placeholder={t.secretValPlaceholder}
                    value={row.value}
                    disabled={saving}
                    onChange={(event) => {
                      const nextValue = event.currentTarget.value;
                      setNewSecretRows((rows) => rows.map((item) => (item.id === row.id ? { ...item, value: nextValue } : item)));
                    }}
                  />
                  <button
                    type="button"
                    className="settings-button settings-button--small settings-button--ghost"
                    disabled={saving}
                    onClick={() => setNewSecretRows((rows) => rows.filter((item) => item.id !== row.id))}
                  >
                    {t.secretRemoveRow}
                  </button>
                </div>
              ))}
              {destinationChangedWithRetainedSecrets ? (
                <label className="agent-access-settings__plan-ack">
                  <input
                    type="checkbox"
                    checked={confirmReuseSecrets}
                    disabled={saving}
                    onChange={(event) => setConfirmReuseSecrets(event.currentTarget.checked)}
                  />
                  <span>{t.secretReuseConfirm}</span>
                </label>
              ) : null}
            </div>

            <div className="agent-access-settings__custom-inline">
              <span>{t.fieldScope}</span>
              <SettingsSegmented<CustomMcpScope>
                ariaLabel={t.fieldScope}
                value={scope}
                options={[
                  { value: "global", label: t.scope.global },
                  { value: "local", label: t.scope.local },
                  { value: "selected", label: t.scope.selected },
                ]}
                onChange={(next) => setScope(next)}
              />
            </div>

            {scope === "selected" ? (
              <fieldset className="agent-access-settings__custom-checks">
                <legend>{t.fieldHosts}</legend>
                <label>
                  <input
                    type="checkbox"
                    checked={selectedHosts.includes("local")}
                    disabled={saving}
                    onChange={(event) => toggleHost("local", event.currentTarget.checked)}
                  />
                  <span>{t.localMac}</span>
                </label>
                {remoteHosts.map((host) => (
                  <label key={host.hostId}>
                    <input
                      type="checkbox"
                      checked={selectedHosts.includes(host.hostId)}
                      disabled={saving}
                      onChange={(event) => toggleHost(host.hostId, event.currentTarget.checked)}
                    />
                    <span>{host.hostName}{host.connected ? "" : t.offlineSuffix}</span>
                  </label>
                ))}
              </fieldset>
            ) : null}

            <fieldset className="agent-access-settings__custom-checks">
              <legend>{t.fieldClients}</legend>
              {AGENT_HUB_CLIENTS.map((client) => (
                <label key={client}>
                  <input
                    type="checkbox"
                    checked={clients.includes(client)}
                    disabled={saving}
                    onChange={(event) => toggleClient(client, event.currentTarget.checked)}
                  />
                  <span>{CLIENT_LABEL[client]}</span>
                </label>
              ))}
            </fieldset>

            <div className="agent-access-settings__custom-field">
              <span>{t.fieldPolicy}</span>
              <small>{t.fieldPolicyNote}</small>
            </div>

            <label className="agent-access-settings__custom-field">
              <span>{t.fieldDisabledTools}</span>
              <input
                type="text"
                value={disabledToolsText}
                placeholder={language === "en" ? "delete_repo, force_push" : "例如：delete_repo, force_push"}
                disabled={saving}
                onChange={(event) => setDisabledToolsText(event.currentTarget.value)}
              />
            </label>
          </div>

          <footer className="agent-access-settings__wizard-foot">
            <div className="agent-access-settings__confirm-actions">
              <button type="button" className="settings-button" disabled={saving} onClick={onCancel}>{t.cancel}</button>
              <button type="submit" className="settings-button settings-button--primary" disabled={saving}>
                {saving ? t.saving : t.save}
              </button>
            </div>
          </footer>
        </form>
      </section>
    </div>
  );
}
