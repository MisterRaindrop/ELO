import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import type { Language } from "../../../shared/contracts";
import type {
  CustomMcpScope,
  DiscoveredSkillCandidate,
  LocalSkillAssetStatus,
  RemoteHostShareStatus,
  SkillAdoptRequest,
  SkillDistributeRequest,
  SkillManagedDeleteRequest,
  SkillManagedPullRequest,
  SkillManagedUpdateConfigRequest,
  SkillMarketplaceDeleteRequest,
  SkillMarketplaceKind,
  SkillMarketplaceRecord,
  SkillMarketplaceSaveRequest,
  SkillOriginClient,
  SkillPlacementStatus,
  SkillSyncState,
} from "../../../shared/settings/agent-hub-channels";
import { SettingsGroupCard, SettingsSegmented } from "../forms/orca-settings-controls";
import { SettingsIcon } from "../forms/settings-icons";
import {
  RunButton,
  SKILL_TONE,
  SectionHead,
  StatusBadge,
  compactPath,
  isCustomSkill,
  readable,
  skillDescription,
  skillDisplayName,
  skillProvenance,
} from "./RemoteMcpSharingSection";

type MarketFilter = "external" | "internal" | string;

const zh = {
  title: "Skills 市场",
  desc: (host: string) => `以「${host}」为当前视角：已安装的外部 Skills 置顶高亮，未安装的置灰显示，点击即可一键安装、更新或跨主机同步。`,
  searchPlaceholder: "搜索 Skills（名称、slug、来源市场）…",
  scanAll: "扫描主机",
  checkUpdates: "检查市场更新",
  manageMarkets: (count: number) => `管理 Market（${count}）`,
  addMarket: "+ 添加 Market",
  syncInternalAll: "一键同步内置",
  syncAllIdle: "没有需要同步的 Skill",
  unsupported: "当前平台暂不支持 Skills 分发。",

  marketFilterLabel: "市场筛选：",
  filterExternalAll: "全部外部市场",
  filterInternal: "内部市场",
  moreMarkets: (count: number) => `更多 (+${count})`,
  internalHiddenHint: (count: number) => `已隐藏 ${count} 个内部 Skill（点「内部市场」查看）`,

  groupInstalled: (host: string, count: number) => `已安装在 ${host}（${count}）`,
  groupInstalledHint: "置顶高亮 · 自动软链 Claude / Codex / Antigravity",
  groupAvailable: (host: string, count: number) => `未安装在 ${host} · 来自 Market 与其他主机（${count}）`,
  groupAvailableHint: "置灰显示 · 点击「安装」立即启用并置顶",
  emptyInstalled: (host: string) => `「${host}」在当前筛选下尚未安装任何 Skill，可从下方列表一键安装。`,
  emptyAvailable: (host: string) => `当前筛选下的所有 Skill 都已安装到「${host}」。`,
  emptyExternal: "暂未发现外部 Skill。在任意机器安装 Skill 后点「扫描主机」，或点「+ 添加 Market」接入插件市场。",

  sourceBuiltin: "ELO 内置",
  sourceKb: "知识库技能",
  sourceManaged: "中心库",
  unmanagedTag: "未纳管",
  originLabel: {
    claude: "Claude Code",
    codex: "Codex",
    agy: "Antigravity",
    agents: "~/.agents",
    "claude-plugin": "Claude 插件",
    "codex-plugin": "Codex 插件",
    "agy-plugin": "AGY 插件",
    manual: "手工导入",
  } satisfies Record<SkillOriginClient, string>,
  scopeLabel: {
    global: "全局（本机 + 远程）",
    local: "仅本机 Mac",
    selected: "指定主机",
  } satisfies Record<CustomMcpScope, string>,
  marketKindLabel: {
    github: "GitHub 仓库",
    directory: "本地目录",
    "skills.sh": "skills.sh",
  } satisfies Record<SkillMarketplaceKind, string>,

  skillState: {
    installed: "已同步",
    update_available: "有更新",
    modified: "已修改",
    conflict: "同名冲突",
    not_installed: "未安装",
  } satisfies Record<SkillSyncState, string>,
  uncheckedBadge: "未检查",
  remoteUncheckedHint: (host: string) => `尚未检查「${host}」上的 Skills 状态；点击「扫描主机」或「装配主机」后可查看真实安装状态。`,
  latestTag: "最新",
  usedOnHosts: (hosts: string) => `已装于：${hosts}`,
  installedHostRatio: (done: number, total: number) => `已在 ${done}/${total} 台主机安装`,
  thisMac: "本机 Mac",
  offline: "离线",
  needsWrite: "需开启写权限",
  upstreamNew: (ver?: string) => (ver ? `可更新 → v${ver}` : "上游有更新"),
  pullUpstream: "拉取新版",
  distributeAll: "同步到全部主机",
  editScope: "范围…",
  deleteManaged: "取消纳管",
  install: "安装",
  update: "更新",
  overwrite: "覆盖…",
  uninstall: "卸载",
  pullToHub: "拉回并同步其他主机",
  adoptToHub: "收入中心库",
  adoptAndSync: "收入中心库…",
  protectedSkill: "为保护已有目录，ELO 不会覆盖它",
  noteModified: "此主机目录里有手工改动，可拉回中心库或覆盖。",
  noteConflict: "已存在非 ELO 安装的同名目录，ELO 不会自动覆盖。",
  placementAgent: { canonical: "通用目录", claude: "Claude Code", agy: "Antigravity" } satisfies Record<SkillPlacementStatus["agent"], string>,
  placementOk: "正常",
  placementMissing: "未就绪",
  placementPlanned: "安装后创建",
  tools: "依赖工具",
  toggleDetails: "展开或收起详情",

  adoptTitle: (name: string) => `安装并收录「${name}」？`,
  adoptRemoteWarn: (host: string) => `该 Skill 来自远程主机「${host}」。收录到中心库前，请核对下方文件清单与 SKILL.md 预览。`,
  adoptLocalNote: "收录后会在 ELO 中心库保存一份受管副本，原目录保持不变，不会被 ELO 覆盖或删除。",
  adoptFieldScope: "分发作用域",
  adoptFieldHosts: "选择目标主机",
  adoptSyncNow: (host: string) => `收录后立即同步到「${host}」及作用域内主机`,
  adoptFilesHeading: (count: number) => `将纳入中心库的文件清单（${count}）`,
  adoptExcludedHeading: (count: number) => `已自动排除的敏感 / 隐藏文件（${count}，不会分发）`,
  adoptPreviewHeading: "SKILL.md 预览",
  adoptNoPreview: "未读取到正文预览。",
  adoptConfirm: "确认收录",
  adoptSourceFact: "来源",
  adoptPathFact: "路径",
  adoptMarketFact: "市场 / 版本",

  scopeModalTitle: (name: string) => `配置分发范围 · ${name}`,
  save: "保存",
  cancel: "取消",
  close: "完成",
  errSelectHost: "请至少选择一台目标主机。",

  deleteTitle: (name: string) => `从中心库移除「${name}」？`,
  deleteDesc: "这会从 ELO 中心库删除该 Skill 副本，不再参与跨主机同步。",
  deleteUninstall: "同时卸载各主机上由 ELO 创建的托管副本（保留你原有的手工目录）",
  deleteConfirm: "确认移除",

  pullRemoteTitle: (name: string, host: string) => `从「${host}」拉取「${name}」到中心库？`,
  pullRemoteDesc: "这会用该远程主机上的 Skill 内容更新中心库；之后其余主机将自动标记为「有更新」。",
  pullRemoteConfirm: "确认拉回中心库",

  marketsModalTitle: "管理 Skill Markets",
  marketsModalDesc: "可随时开关各个插件市场，或添加本地目录市场。从任一市场收录的 Skill 都会通过 ELO 同步至 Claude Code、Codex 与 Antigravity。",
  marketsEmpty: "暂未配置或发现任何插件市场。",
  marketSourceClaude: "来源：Claude 市场",
  marketSourceSkillsSh: "来源：skills.sh",
  marketSourceCustom: "来源：自定义市场",
  marketAppliesAll: "适用：Claude / Codex / AGY",
  marketSkillCount: (count: number) => `${count} 个 Skill`,
  marketDelete: "删除",
  addMarketModalTitle: "添加本地 Skill Market",
  addMarketName: "市场名称",
  addMarketKind: "来源类型",
  addMarketSource: "本地目录路径（包含 Skill 子目录）",
  addMarketHint: "GitHub 仓库与 skills.sh 市场请通过 CLI（如 claude plugin marketplace add）检出到本地后，ELO 会自动发现，不会在扫描时静默联网下载。",
  addMarketErr: "请填写市场名称和本地目录路径。",
  addMarketConfirm: "添加市场",
};

type SkillsHubCopy = typeof zh;

const en: SkillsHubCopy = {
  title: "Skills Marketplace",
  desc: (host) => `Showing “${host}”: installed external Skills stay highlighted at the top; uninstalled ones are dimmed below for one-click install, update, or cross-host sync.`,
  searchPlaceholder: "Search Skills (name, slug, marketplace)…",
  scanAll: "Scan hosts",
  checkUpdates: "Check updates",
  manageMarkets: (count) => `Markets (${count})`,
  addMarket: "+ Add Market",
  syncInternalAll: "Sync built-in",
  syncAllIdle: "No Skills waiting to be synced",
  unsupported: "Skills cannot be distributed on this platform yet.",

  marketFilterLabel: "Marketplace:",
  filterExternalAll: "All external markets",
  filterInternal: "Internal market",
  moreMarkets: (count) => `More (+${count})`,
  internalHiddenHint: (count) => `${count} internal ${count === 1 ? "Skill" : "Skills"} hidden (open Internal market to view)`,

  groupInstalled: (host, count) => `Installed on ${host} (${count})`,
  groupInstalledHint: "Highlighted · Synced to Claude / Codex / Antigravity",
  groupAvailable: (host, count) => `Not installed on ${host} · From markets & other hosts (${count})`,
  groupAvailableHint: "Dimmed · Click Install to enable on this host",
  emptyInstalled: (host) => `No Skills installed on “${host}” for this filter yet. Install one from below.`,
  emptyAvailable: (host) => `Every Skill in this filter is already installed on “${host}”.`,
  emptyExternal: "No external Skills found yet. Choose Scan hosts or + Add Market to connect a marketplace.",

  sourceBuiltin: "Built-in",
  sourceKb: "KB skill",
  sourceManaged: "Central hub",
  unmanagedTag: "Unmanaged",
  originLabel: {
    claude: "Claude Code",
    codex: "Codex",
    agy: "Antigravity",
    agents: "~/.agents",
    "claude-plugin": "Claude plugin",
    "codex-plugin": "Codex plugin",
    "agy-plugin": "AGY plugin",
    manual: "Imported",
  },
  scopeLabel: {
    global: "Global (local + remote)",
    local: "This Mac only",
    selected: "Selected hosts",
  },
  marketKindLabel: {
    github: "GitHub repo",
    directory: "Local directory",
    "skills.sh": "skills.sh",
  },

  skillState: {
    installed: "Synced",
    update_available: "Update available",
    modified: "Modified",
    conflict: "Name conflict",
    not_installed: "Not installed",
  },
  uncheckedBadge: "Not checked",
  remoteUncheckedHint: (host) => `Skills on “${host}” have not been checked yet. Run Scan hosts or Provision host to inspect live status.`,
  latestTag: "Up to date",
  usedOnHosts: (hosts) => `Installed on: ${hosts}`,
  installedHostRatio: (done, total) => `Installed on ${done}/${total} hosts`,
  thisMac: "This Mac",
  offline: "Offline",
  needsWrite: "Needs write access",
  upstreamNew: (ver) => (ver ? `Update → v${ver}` : "Upstream update"),
  pullUpstream: "Pull latest",
  distributeAll: "Sync to all hosts",
  editScope: "Scope…",
  deleteManaged: "Remove",
  install: "Install",
  update: "Update",
  overwrite: "Overwrite…",
  uninstall: "Uninstall",
  pullToHub: "Pull & sync others",
  adoptToHub: "Adopt into hub",
  adoptAndSync: "Adopt into hub…",
  protectedSkill: "ELO will not overwrite an unmanaged folder",
  noteModified: "Manual edits detected on this host. Pull them back to the hub or overwrite.",
  noteConflict: "An unmanaged folder with the same name exists and will not be overwritten automatically.",
  placementAgent: { canonical: "Shared folder", claude: "Claude Code", agy: "Antigravity" },
  placementOk: "OK",
  placementMissing: "Not in place",
  placementPlanned: "Created on install",
  tools: "Uses tools",
  toggleDetails: "Toggle details",

  adoptTitle: (name) => `Adopt “${name}” into the hub?`,
  adoptRemoteWarn: (host) => `This Skill comes from remote host “${host}”. Review its file inventory and SKILL.md preview below before adopting it into the hub.`,
  adoptLocalNote: "Adopting stores a managed copy in ELO’s central hub and leaves your original directory untouched (never overwritten or removed by ELO).",
  adoptFieldScope: "Distribution scope",
  adoptFieldHosts: "Target hosts",
  adoptSyncNow: (host) => `Also sync to “${host}” and hosts in scope immediately`,
  adoptFilesHeading: (count) => `Included files (${count})`,
  adoptExcludedHeading: (count) => `Excluded sensitive / hidden files (${count}, not distributed)`,
  adoptPreviewHeading: "SKILL.md preview",
  adoptNoPreview: "No preview available.",
  adoptConfirm: "Adopt into hub",
  adoptSourceFact: "Source",
  adoptPathFact: "Path",
  adoptMarketFact: "Marketplace / version",

  scopeModalTitle: (name) => `Distribution scope · ${name}`,
  save: "Save",
  cancel: "Cancel",
  close: "Done",
  errSelectHost: "Select at least one target host.",

  deleteTitle: (name) => `Remove “${name}” from the central hub?`,
  deleteDesc: "Removes this Skill from ELO’s central hub so it is no longer synced across hosts.",
  deleteUninstall: "Also uninstall ELO-created copies from this Mac and online remote hosts (pre-existing directories are preserved)",
  deleteConfirm: "Remove",

  pullRemoteTitle: (name, host) => `Pull “${name}” from “${host}” into the hub?`,
  pullRemoteDesc: "Updates the central hub with this remote host’s copy. Other hosts will then show an available update.",
  pullRemoteConfirm: "Pull to hub",

  marketsModalTitle: "Manage Skill Markets",
  marketsModalDesc: "Toggle discovered or local directory marketplaces on and off, or add a local directory market. Skills adopted from any market sync across Claude Code, Codex, and Antigravity.",
  marketsEmpty: "No marketplaces discovered or added yet.",
  marketSourceClaude: "Source: Claude Market",
  marketSourceSkillsSh: "Source: skills.sh",
  marketSourceCustom: "Source: Custom Market",
  marketAppliesAll: "Applies to: Claude / Codex / AGY",
  marketSkillCount: (count) => `${count} ${count === 1 ? "Skill" : "Skills"}`,
  marketDelete: "Delete",
  addMarketModalTitle: "Add Local Skill Market",
  addMarketName: "Market name",
  addMarketKind: "Source type",
  addMarketSource: "Local directory path (containing Skill folders)",
  addMarketHint: "For GitHub repos or skills.sh marketplaces, check them out locally with your CLI (e.g. claude plugin marketplace add) so ELO can discover them without implicit network downloads.",
  addMarketErr: "Enter both a market name and a local directory path.",
  addMarketConfirm: "Add market",
};

const copy: Record<Language, SkillsHubCopy> = { "zh-CN": zh, en };

export interface SkillsHubSectionProps {
  language: Language;
  supported: boolean;
  mayWrite: boolean;
  selectedHostId: "local" | string;
  selectedHostName: string;
  selectedHostOnline: boolean;
  skills: readonly LocalSkillAssetStatus[];
  discoveredSkills: readonly DiscoveredSkillCandidate[];
  skillMarketplaces: readonly SkillMarketplaceRecord[];
  remoteHosts: readonly RemoteHostShareStatus[];
  running: string | undefined;
  busy: boolean;
  noticeAt(scope: string): ReactNode;
  onScan(includeRemotes: boolean): void;
  onCheckUpdates(refreshMarketplaces: boolean): void;
  onSyncAllLocal(): void;
  onSyncAllRemote?(host: RemoteHostShareStatus): void;
  onDistribute(request?: SkillDistributeRequest): void;
  onInstallLocal(skill: LocalSkillAssetStatus): void;
  onRemoveLocal(skill: LocalSkillAssetStatus): void;
  onOverwriteLocal(skill: LocalSkillAssetStatus): void;
  onInstallRemote(host: RemoteHostShareStatus, skill: LocalSkillAssetStatus): void;
  onOverwriteRemote(host: RemoteHostShareStatus, skill: LocalSkillAssetStatus): void;
  onRemoveRemote(host: RemoteHostShareStatus, skill: LocalSkillAssetStatus): void;
  onAdopt(request: SkillAdoptRequest): Promise<boolean>;
  onUpdateConfig(request: SkillManagedUpdateConfigRequest): Promise<boolean>;
  onPull(request: SkillManagedPullRequest): Promise<boolean>;
  onDeleteManaged(request: SkillManagedDeleteRequest): Promise<boolean>;
  onSaveMarketplace(request: SkillMarketplaceSaveRequest): Promise<boolean>;
  onDeleteMarketplace(request: SkillMarketplaceDeleteRequest): Promise<boolean>;
}

type UnifiedSkillEntry =
  | { kind: "asset"; skill: LocalSkillAssetStatus; hostState: SkillSyncState; installedHere: boolean; installedHosts: string[] }
  | { kind: "candidate"; candidate: DiscoveredSkillCandidate; installedHere: boolean; installedHosts: string[] };

function placementsOf(skill: LocalSkillAssetStatus, useTemplateFallback = true): readonly SkillPlacementStatus[] {
  if (skill.placements.length) return skill.placements;
  if (!useTemplateFallback) return [];
  return [
    { agent: "canonical", path: `~/.agents/skills/${skill.slug}`, mode: "canonical", ok: false },
    { agent: "claude", path: `~/.claude/skills/${skill.slug}`, mode: "symlink", ok: false },
    { agent: "agy", path: `~/.gemini/config/skills/${skill.slug}`, mode: "symlink", ok: false },
  ];
}

function candidateDisplayName(candidate: DiscoveredSkillCandidate, language: Language): string {
  return readable(candidate.name, language) ?? candidate.slug;
}

function candidateDisplayDesc(candidate: DiscoveredSkillCandidate, language: Language): string | undefined {
  return readable(candidate.description, language);
}

function isStateInstalledHere(state: SkillSyncState | undefined): boolean {
  return state === "installed" || state === "update_available" || state === "modified";
}

function isMarketplacePreviewOnly(
  candidate: DiscoveredSkillCandidate,
  marketplaces: readonly SkillMarketplaceRecord[],
): boolean {
  if (candidate.hostId !== "local" || candidate.originClient !== "claude-plugin") return false;
  const p = candidate.originPath.replace(/\\/gu, "/");
  if (p.includes("/.claude/plugins/cache/")) return false;
  if (p.includes("/.claude/plugins/marketplaces/")) return true;
  return marketplaces.some((m) => {
    if (m.kind !== "directory" || !m.source) return false;
    const norm = m.source.replace(/\\/gu, "/").replace(/\/+$/u, "");
    const suffix = norm.startsWith("~/") ? norm.slice(1) : norm;
    return p === norm || p.startsWith(`${norm}/`) || (norm.startsWith("~/") && p.includes(`${suffix}/`));
  });
}

export function SkillsHubSection({
  language,
  supported,
  mayWrite,
  selectedHostId,
  selectedHostName,
  selectedHostOnline,
  skills,
  discoveredSkills,
  skillMarketplaces,
  remoteHosts,
  running,
  busy,
  noticeAt,
  onScan,
  onCheckUpdates,
  onSyncAllLocal,
  onSyncAllRemote,
  onDistribute,
  onInstallLocal,
  onRemoveLocal,
  onOverwriteLocal,
  onInstallRemote,
  onOverwriteRemote,
  onRemoveRemote,
  onAdopt,
  onUpdateConfig,
  onPull,
  onDeleteManaged,
  onSaveMarketplace,
  onDeleteMarketplace,
}: SkillsHubSectionProps): React.JSX.Element {
  const t = copy[language];
  const headId = useId();
  const [search, setSearch] = useState("");
  const [marketFilter, setMarketFilter] = useState<MarketFilter>("external");
  const [adopting, setAdopting] = useState<DiscoveredSkillCandidate>();
  const [editingScope, setEditingScope] = useState<LocalSkillAssetStatus>();
  const [deleting, setDeleting] = useState<LocalSkillAssetStatus>();
  const [uninstallOnDelete, setUninstallOnDelete] = useState(false);
  const [pullConfirm, setPullConfirm] = useState<{ skill: LocalSkillAssetStatus; from: "upstream" | string; hostName: string }>();
  const [marketsModalOpen, setMarketsModalOpen] = useState(false);
  const [addMarketModalOpen, setAddMarketModalOpen] = useState(false);
  const deleteDialogRef = useRef<HTMLDivElement | null>(null);
  const pullDialogRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!deleting) return;
    const opener = document.activeElement;
    deleteDialogRef.current?.focus();
    return () => { if (opener instanceof HTMLElement && opener.isConnected) opener.focus(); };
  }, [deleting]);

  useEffect(() => {
    if (!pullConfirm) return;
    const opener = document.activeElement;
    pullDialogRef.current?.focus();
    return () => { if (opener instanceof HTMLElement && opener.isConnected) opener.focus(); };
  }, [pullConfirm]);

  const selectedRemoteHost = selectedHostId === "local"
    ? undefined
    : remoteHosts.find((host) => host.hostId === selectedHostId);
  const remoteUnchecked = selectedHostId !== "local" && selectedRemoteHost?.skills === undefined;

  const internalAssets = useMemo(
    () => skills.filter((s) => s.source.kind === "builtin" || s.source.kind === "kb-entry"),
    [skills],
  );
  const externalManagedAssets = useMemo(
    () => skills.filter((s) => s.source.kind === "managed"),
    [skills],
  );
  const enabledMarkets = useMemo(
    () => skillMarketplaces.filter((m) => m.enabled),
    [skillMarketplaces],
  );
  const marketSkillCounts = useMemo(() => {
    const counts = new Map<string, number>();
    const bump = (name: string | undefined): void => {
      if (!name) return;
      counts.set(name, (counts.get(name) ?? 0) + 1);
    };
    for (const s of externalManagedAssets) {
      bump(s.upstream?.marketplace ?? (s.source.kind === "managed" ? s.source.upstream.marketplace : undefined));
    }
    const seen = new Set<string>();
    for (const d of discoveredSkills) {
      if (d.alreadyManaged || seen.has(d.slug)) continue;
      seen.add(d.slug);
      bump(d.marketplace);
    }
    return counts;
  }, [discoveredSkills, externalManagedAssets]);

  // Rank enabled markets by skill count so the top 4 most useful ones sit inline; any extras tuck into a compact dropdown.
  const rankedEnabledMarkets = useMemo(() => {
    const countOf = (m: SkillMarketplaceRecord): number =>
      (marketSkillCounts.get(m.id) ?? 0) + (m.name !== m.id ? (marketSkillCounts.get(m.name) ?? 0) : 0);
    return [...enabledMarkets].sort((a, b) => countOf(b) - countOf(a) || a.name.localeCompare(b.name));
  }, [enabledMarkets, marketSkillCounts]);
  const MAX_INLINE_MARKETS = 2;
  const inlineMarkets = useMemo(() => {
    const top = rankedEnabledMarkets.slice(0, MAX_INLINE_MARKETS);
    if (marketFilter !== "external" && marketFilter !== "internal" && !top.some((m) => m.id === marketFilter)) {
      const active = rankedEnabledMarkets.find((m) => m.id === marketFilter);
      if (active) return [...top.slice(0, MAX_INLINE_MARKETS - 1), active];
    }
    return top;
  }, [marketFilter, rankedEnabledMarkets]);
  const overflowMarkets = useMemo(
    () => rankedEnabledMarkets.filter((m) => !inlineMarkets.some((item) => item.id === m.id)),
    [inlineMarkets, rankedEnabledMarkets],
  );
  const disabledMarketNames = useMemo(
    () => new Set(skillMarketplaces.filter((m) => !m.enabled).flatMap((m) => [m.id, m.name])),
    [skillMarketplaces],
  );

  // Build unified VS Code list for the active filter ("external" | "internal" | <marketId>) and search query.
  const { installedEntries, availableEntries } = useMemo(() => {
    const q = search.trim().toLowerCase();
    const matchesQuery = (text: string): boolean => !q || text.toLowerCase().includes(q);
    const items: UnifiedSkillEntry[] = [];

    if (marketFilter === "internal") {
      for (const skill of internalAssets) {
        if (selectedHostId !== "local" && !skill.remoteSupported) continue;
        if (!matchesQuery(`${skill.name} ${skill.nameEn} ${skill.slug} ${skill.description} ${skill.descriptionEn}`)) continue;
        const remoteRecord = selectedRemoteHost?.skills?.find((item) => item.slug === skill.slug);
        const hostState: SkillSyncState = selectedHostId === "local" ? skill.state : (remoteRecord?.state ?? "not_installed");
        const installedHosts = [
          ...(isStateInstalledHere(skill.state) ? [t.thisMac] : []),
          ...remoteHosts.filter((h) => isStateInstalledHere(h.skills?.find((rs) => rs.slug === skill.slug)?.state)).map((h) => h.hostName),
        ];
        items.push({ kind: "asset", skill, hostState, installedHere: isStateInstalledHere(hostState), installedHosts });
      }
    } else {
      const marketMatch = (marketName: string | undefined, previewOnly = false): boolean => {
        if (previewOnly && marketName && disabledMarketNames.has(marketName)) return false;
        if (marketFilter === "external") return true;
        const target = skillMarketplaces.find((m) => m.id === marketFilter);
        return Boolean(marketName && (marketName === marketFilter || (target && marketName === target.name)));
      };

      for (const skill of externalManagedAssets) {
        const up = skill.upstream ?? (skill.source.kind === "managed" ? skill.source.upstream : undefined);
        if (!marketMatch(up?.marketplace, false)) continue;
        if (!matchesQuery(`${skill.name} ${skill.slug} ${skill.description} ${up?.marketplace ?? ""} ${up?.originClient ?? ""}`)) continue;
        const remoteRecord = selectedRemoteHost?.skills?.find((item) => item.slug === skill.slug);
        const hostState: SkillSyncState = selectedHostId === "local" ? skill.state : (remoteRecord?.state ?? "not_installed");
        const installedHosts = [
          ...(isStateInstalledHere(skill.state) ? [t.thisMac] : []),
          ...remoteHosts.filter((h) => isStateInstalledHere(h.skills?.find((rs) => rs.slug === skill.slug)?.state)).map((h) => h.hostName),
        ];
        items.push({ kind: "asset", skill, hostState, installedHere: isStateInstalledHere(hostState), installedHosts });
      }

      // Deduplicate unmanaged discovered candidates by slug (preferring an actually-installed copy on selectedHostId).
      const bySlug = new Map<string, { primary: DiscoveredSkillCandidate; hosts: Set<string>; onSelectedHost: boolean }>();
      for (const candidate of discoveredSkills) {
        if (candidate.alreadyManaged) continue;
        const previewOnly = isMarketplacePreviewOnly(candidate, skillMarketplaces);
        if (!marketMatch(candidate.marketplace, previewOnly)) continue;
        if (!matchesQuery(`${candidate.name} ${candidate.slug} ${candidate.description} ${candidate.marketplace ?? ""} ${candidate.originClient}`)) continue;
        const hostLabel = candidate.hostId === "local" ? t.thisMac : candidate.hostName;
        const onThisHost = !previewOnly && candidate.hostId === selectedHostId;
        const existing = bySlug.get(candidate.slug);
        if (!existing) {
          bySlug.set(candidate.slug, {
            primary: candidate,
            hosts: previewOnly ? new Set() : new Set([hostLabel]),
            onSelectedHost: onThisHost,
          });
        } else {
          if (!previewOnly) existing.hosts.add(hostLabel);
          if (onThisHost) {
            existing.primary = candidate;
            existing.onSelectedHost = true;
          }
        }
      }

      for (const entry of bySlug.values()) {
        items.push({
          kind: "candidate",
          candidate: entry.primary,
          installedHere: entry.onSelectedHost,
          installedHosts: [...entry.hosts],
        });
      }
    }

    return {
      installedEntries: items.filter((item) => item.installedHere),
      availableEntries: items.filter((item) => !item.installedHere),
    };
  }, [
    disabledMarketNames,
    discoveredSkills,
    externalManagedAssets,
    internalAssets,
    marketFilter,
    remoteHosts,
    search,
    selectedHostId,
    selectedRemoteHost,
    skillMarketplaces,
    t.thisMac,
  ]);

  const builtinSkillsOnSelectedHost = selectedHostId === "local"
    ? internalAssets.filter((s) => s.source.kind === "builtin")
    : (selectedRemoteHost?.skills ?? []).filter((s) => s.source.kind === "builtin" && s.remoteSupported);
  const hasPendingInternal = builtinSkillsOnSelectedHost.some((s) => s.state === "not_installed" || s.state === "update_available");
  const syncInternalRunKey = selectedHostId === "local" ? "skills-all" : `remote-skills-all:${selectedHostId}`;
  const syncInternalBlocked = !hasPendingInternal
    || !selectedHostOnline
    || remoteUnchecked
    || (selectedHostId !== "local" && !onSyncAllRemote)
    || (busy && running !== syncInternalRunKey);

  const requestPullUpstream = (skill: LocalSkillAssetStatus): void => {
    const up = skill.upstream ?? (skill.source.kind === "managed" ? skill.source.upstream : undefined);
    if (up && up.originHostId && up.originHostId !== "local") {
      setPullConfirm({ skill, from: "upstream", hostName: up.originHostName || up.originHostId });
      return;
    }
    void onPull({ slug: skill.slug, from: "upstream" });
  };

  return (
    <section className="agent-access-settings__section" aria-labelledby={headId}>
      <SectionHead
        id={headId}
        title={t.title}
        description={t.desc(selectedHostName)}
      />

      {noticeAt("skills") ? <div className="agent-access-settings__strip">{noticeAt("skills")}</div> : null}
      {noticeAt("skills-discovered") ? <div className="agent-access-settings__strip">{noticeAt("skills-discovered")}</div> : null}

      <SettingsGroupCard>
        {!supported ? <p className="agent-access-settings__empty">{t.unsupported}</p> : (
          <>
            {/* Top Marketplace Search & Control Bar */}
            <div className="agent-access-settings__market-bar">
              <input
                type="search"
                className="agent-access-settings__market-search"
                aria-label={t.searchPlaceholder}
                placeholder={t.searchPlaceholder}
                value={search}
                onChange={(event) => setSearch(event.currentTarget.value)}
              />
              <RunButton
                label={t.scanAll}
                icon={<SettingsIcon name="sync" size={13} />}
                running={running === "skills-scan"}
                blocked={busy && running !== "skills-scan"}
                onClick={() => onScan(true)}
              />
              <RunButton
                label={t.checkUpdates}
                running={running === "skills-check-updates"}
                blocked={busy && running !== "skills-check-updates"}
                onClick={() => onCheckUpdates(true)}
              />
              <RunButton
                label={t.manageMarkets(enabledMarkets.length)}
                blocked={busy}
                onClick={() => setMarketsModalOpen(true)}
              />
              <RunButton
                label={t.addMarket}
                variant="primary"
                blocked={busy}
                onClick={() => setAddMarketModalOpen(true)}
              />
            </div>

            {/* Market Filter Pills: External All -> Internal -> Top 3 Markets -> Compact More select */}
            <div className="agent-access-settings__market-pills" role="group" aria-label={t.marketFilterLabel}>
              <span className="agent-access-settings__market-pills-label">{t.marketFilterLabel}</span>
              <button
                type="button"
                className="agent-access-settings__market-pill"
                aria-pressed={marketFilter === "external"}
                data-active={marketFilter === "external" || undefined}
                onClick={() => setMarketFilter("external")}
              >
                {t.filterExternalAll}
              </button>
              <button
                type="button"
                className="agent-access-settings__market-pill"
                aria-pressed={marketFilter === "internal"}
                data-active={marketFilter === "internal" || undefined}
                onClick={() => setMarketFilter("internal")}
              >
                {t.filterInternal} ({internalAssets.length})
              </button>
              {inlineMarkets.map((market) => (
                <button
                  key={market.id}
                  type="button"
                  className="agent-access-settings__market-pill"
                  aria-pressed={marketFilter === market.id}
                  data-active={marketFilter === market.id || undefined}
                  onClick={() => setMarketFilter(market.id)}
                >
                  {market.name}
                </button>
              ))}
              {overflowMarkets.length > 0 ? (
                <select
                  className="agent-access-settings__market-more"
                  aria-label={t.moreMarkets(overflowMarkets.length)}
                  value=""
                  onChange={(event) => {
                    const next = event.currentTarget.value;
                    if (next) setMarketFilter(next);
                  }}
                >
                  <option value="">{t.moreMarkets(overflowMarkets.length)}</option>
                  {overflowMarkets.map((market) => (
                    <option key={market.id} value={market.id}>{market.name}</option>
                  ))}
                </select>
              ) : null}

              {marketFilter === "internal" ? (
                <span className="agent-access-settings__market-pills-end">
                  <RunButton
                    label={t.syncInternalAll}
                    variant={hasPendingInternal && selectedHostOnline && !remoteUnchecked ? "primary" : "default"}
                    title={hasPendingInternal ? undefined : t.syncAllIdle}
                    running={running === syncInternalRunKey}
                    blocked={syncInternalBlocked}
                    onClick={() => {
                      if (selectedHostId === "local") onSyncAllLocal();
                      else if (selectedRemoteHost && onSyncAllRemote) onSyncAllRemote(selectedRemoteHost);
                    }}
                  />
                </span>
              ) : null}
            </div>

            {remoteUnchecked ? (
              <div className="agent-access-settings__strip">
                <p className="agent-access-settings__row-note" data-tone="off">{t.remoteUncheckedHint(selectedHostName)}</p>
              </div>
            ) : null}

            {/* Group 1: Installed on Current Selected Host (Bright, Top!) */}
            <div className="agent-access-settings__group-divider">
              <span>{t.groupInstalled(selectedHostName, installedEntries.length)}</span>
              <span>{t.groupInstalledHint}</span>
            </div>
            {installedEntries.length === 0 ? (
              <p className="agent-access-settings__empty">
                {availableEntries.length === 0 && marketFilter === "external" ? t.emptyExternal : t.emptyInstalled(selectedHostName)}
              </p>
            ) : (
              <ul className="agent-access-settings__rows">
                {installedEntries.map((entry) => (
                  entry.kind === "asset" ? (
                    <AssetSkillRow
                      key={`asset:${entry.skill.slug}`}
                      skill={entry.skill}
                      hostState={entry.hostState}
                      remoteUnchecked={remoteUnchecked}
                      installedHere
                      installedHosts={entry.installedHosts}
                      selectedHostId={selectedHostId}
                      selectedHostName={selectedHostName}
                      selectedHostOnline={selectedHostOnline}
                      selectedRemoteHost={selectedRemoteHost}
                      remoteHosts={remoteHosts}
                      language={language}
                      t={t}
                      mayWrite={mayWrite}
                      running={running}
                      busy={busy}
                      notice={selectedHostId === "local"
                        ? noticeAt(`skill:${entry.skill.slug}`)
                        : (noticeAt(`remote-skill:${selectedHostId}:${entry.skill.slug}`) ?? noticeAt(`skill:${entry.skill.slug}`))}
                      onInstallLocal={() => onInstallLocal(entry.skill)}
                      onRemoveLocal={() => onRemoveLocal(entry.skill)}
                      onOverwriteLocal={() => onOverwriteLocal(entry.skill)}
                      onInstallRemote={(host, rs) => onInstallRemote(host, rs)}
                      onOverwriteRemote={(host, rs) => onOverwriteRemote(host, rs)}
                      onRemoveRemote={(host, rs) => onRemoveRemote(host, rs)}
                      onDistribute={onDistribute}
                      onPullUpstream={() => requestPullUpstream(entry.skill)}
                      onPullLocal={() => { void onPull({ slug: entry.skill.slug, from: "local" }); }}
                      onPullRemote={(host) => setPullConfirm({ skill: entry.skill, from: host.hostId, hostName: host.hostName })}
                      onEditScope={() => setEditingScope(entry.skill)}
                      onDeleteManaged={() => { setUninstallOnDelete(false); setDeleting(entry.skill); }}
                    />
                  ) : (
                    <CandidateSkillRow
                      key={`cand:${entry.candidate.candidateId}`}
                      candidate={entry.candidate}
                      installedHere
                      installedHosts={entry.installedHosts}
                      selectedHostOnline={selectedHostOnline}
                      language={language}
                      t={t}
                      busy={busy}
                      onAdopt={() => setAdopting(entry.candidate)}
                    />
                  )
                ))}
              </ul>
            )}

            {/* Group 2: Not Installed on Current Selected Host (Dimmed, VS Code style!) */}
            {availableEntries.length > 0 ? (
              <>
                <div className="agent-access-settings__group-divider">
                  <span>{t.groupAvailable(selectedHostName, availableEntries.length)}</span>
                  <span>{t.groupAvailableHint}</span>
                </div>
                <ul className="agent-access-settings__rows">
                  {availableEntries.map((entry) => (
                    entry.kind === "asset" ? (
                      <AssetSkillRow
                        key={`asset:${entry.skill.slug}`}
                        skill={entry.skill}
                        hostState={entry.hostState}
                        remoteUnchecked={remoteUnchecked}
                        installedHere={false}
                        installedHosts={entry.installedHosts}
                        selectedHostId={selectedHostId}
                        selectedHostName={selectedHostName}
                        selectedHostOnline={selectedHostOnline}
                        selectedRemoteHost={selectedRemoteHost}
                        remoteHosts={remoteHosts}
                        language={language}
                        t={t}
                        mayWrite={mayWrite}
                        running={running}
                        busy={busy}
                        notice={selectedHostId === "local"
                          ? noticeAt(`skill:${entry.skill.slug}`)
                          : (noticeAt(`remote-skill:${selectedHostId}:${entry.skill.slug}`) ?? noticeAt(`skill:${entry.skill.slug}`))}
                        onInstallLocal={() => onInstallLocal(entry.skill)}
                        onRemoveLocal={() => onRemoveLocal(entry.skill)}
                        onOverwriteLocal={() => onOverwriteLocal(entry.skill)}
                        onInstallRemote={(host, rs) => onInstallRemote(host, rs)}
                        onOverwriteRemote={(host, rs) => onOverwriteRemote(host, rs)}
                        onRemoveRemote={(host, rs) => onRemoveRemote(host, rs)}
                        onDistribute={onDistribute}
                        onPullUpstream={() => requestPullUpstream(entry.skill)}
                        onPullLocal={() => { void onPull({ slug: entry.skill.slug, from: "local" }); }}
                        onPullRemote={(host) => setPullConfirm({ skill: entry.skill, from: host.hostId, hostName: host.hostName })}
                        onEditScope={() => setEditingScope(entry.skill)}
                        onDeleteManaged={() => { setUninstallOnDelete(false); setDeleting(entry.skill); }}
                      />
                    ) : (
                      <CandidateSkillRow
                        key={`cand:${entry.candidate.candidateId}`}
                        candidate={entry.candidate}
                        installedHere={false}
                        installedHosts={entry.installedHosts}
                        selectedHostOnline={selectedHostOnline}
                        language={language}
                        t={t}
                        busy={busy}
                        onAdopt={() => setAdopting(entry.candidate)}
                      />
                    )
                  ))}
                </ul>
              </>
            ) : null}
          </>
        )}
      </SettingsGroupCard>

      {/* Modals */}
      {adopting ? (
        <AdoptSkillModal
          candidate={adopting}
          selectedHostId={selectedHostId}
          selectedHostName={selectedHostName}
          remoteHosts={remoteHosts}
          language={language}
          t={t}
          saving={running === "skill-adopt"}
          onCancel={() => setAdopting(undefined)}
          onSubmit={async (request) => {
            const ok = await onAdopt(request);
            if (ok) setAdopting(undefined);
          }}
        />
      ) : null}

      {editingScope ? (
        <ScopeConfigModal
          skill={editingScope}
          remoteHosts={remoteHosts}
          language={language}
          t={t}
          saving={running === `skill-config:${editingScope.slug}`}
          onCancel={() => setEditingScope(undefined)}
          onSubmit={async (request) => {
            const ok = await onUpdateConfig(request);
            if (ok) setEditingScope(undefined);
          }}
        />
      ) : null}

      {marketsModalOpen ? (
        <ManageMarketsModal
          marketplaces={skillMarketplaces}
          marketSkillCounts={marketSkillCounts}
          t={t}
          busy={busy}
          onToggle={(market, enabled) => {
            void onSaveMarketplace({ id: market.id, name: market.name, kind: market.kind, source: market.source, enabled });
          }}
          onDelete={(market) => {
            void onDeleteMarketplace({ id: market.id });
          }}
          onAdd={() => { setMarketsModalOpen(false); setAddMarketModalOpen(true); }}
          onClose={() => setMarketsModalOpen(false)}
        />
      ) : null}

      {addMarketModalOpen ? (
        <AddMarketModal
          t={t}
          saving={running === "skill-marketplace-save"}
          onCancel={() => setAddMarketModalOpen(false)}
          onSubmit={async (request) => {
            const ok = await onSaveMarketplace(request);
            if (ok) setAddMarketModalOpen(false);
          }}
        />
      ) : null}

      {deleting ? (
        <div className="agent-access-settings__backdrop" role="presentation">
          <div
            ref={deleteDialogRef}
            tabIndex={-1}
            className="agent-access-settings__confirm"
            role="alertdialog"
            aria-modal="true"
            aria-label={t.deleteTitle(skillDisplayName(deleting, language))}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === "Escape") { event.preventDefault(); setDeleting(undefined); }
            }}
          >
            <h3>{t.deleteTitle(skillDisplayName(deleting, language))}</h3>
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
                  const slug = deleting.slug;
                  setDeleting(undefined);
                  void onDeleteManaged({ slug, uninstallTargets: uninstallOnDelete });
                }}
              >
                {t.deleteConfirm}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {pullConfirm ? (
        <div className="agent-access-settings__backdrop" role="presentation">
          <div
            ref={pullDialogRef}
            tabIndex={-1}
            className="agent-access-settings__confirm"
            role="alertdialog"
            aria-modal="true"
            aria-label={t.pullRemoteTitle(skillDisplayName(pullConfirm.skill, language), pullConfirm.hostName)}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === "Escape") { event.preventDefault(); setPullConfirm(undefined); }
            }}
          >
            <h3>{t.pullRemoteTitle(skillDisplayName(pullConfirm.skill, language), pullConfirm.hostName)}</h3>
            <div className="agent-access-settings__confirm-body">
              <p>{t.pullRemoteDesc}</p>
            </div>
            <div className="agent-access-settings__confirm-actions">
              <button type="button" className="settings-button" onClick={() => setPullConfirm(undefined)}>{t.cancel}</button>
              <button
                type="button"
                className="settings-button settings-button--primary"
                disabled={busy}
                onClick={() => {
                  const { skill, from } = pullConfirm;
                  setPullConfirm(undefined);
                  void onPull({ slug: skill.slug, from, confirmRemote: true });
                }}
              >
                {t.pullRemoteConfirm}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}

function AssetSkillRow({
  skill,
  hostState,
  remoteUnchecked,
  installedHere,
  installedHosts,
  selectedHostId,
  selectedHostName,
  selectedHostOnline,
  selectedRemoteHost,
  remoteHosts,
  language,
  t,
  mayWrite,
  running,
  busy,
  notice,
  onInstallLocal,
  onRemoveLocal,
  onOverwriteLocal,
  onInstallRemote,
  onOverwriteRemote,
  onRemoveRemote,
  onDistribute,
  onPullUpstream,
  onPullLocal,
  onPullRemote,
  onEditScope,
  onDeleteManaged,
}: {
  skill: LocalSkillAssetStatus;
  hostState: SkillSyncState;
  remoteUnchecked: boolean;
  installedHere: boolean;
  installedHosts: readonly string[];
  selectedHostId: "local" | string;
  selectedHostName: string;
  selectedHostOnline: boolean;
  selectedRemoteHost: RemoteHostShareStatus | undefined;
  remoteHosts: readonly RemoteHostShareStatus[];
  language: Language;
  t: SkillsHubCopy;
  mayWrite: boolean;
  running: string | undefined;
  busy: boolean;
  notice: ReactNode;
  onInstallLocal(): void;
  onRemoveLocal(): void;
  onOverwriteLocal(): void;
  onInstallRemote(host: RemoteHostShareStatus, remoteSkill: LocalSkillAssetStatus): void;
  onOverwriteRemote(host: RemoteHostShareStatus, remoteSkill: LocalSkillAssetStatus): void;
  onRemoveRemote(host: RemoteHostShareStatus, remoteSkill: LocalSkillAssetStatus): void;
  onDistribute(req: SkillDistributeRequest): void;
  onPullUpstream(): void;
  onPullLocal(): void;
  onPullRemote(host: RemoteHostShareStatus): void;
  onEditScope(): void;
  onDeleteManaged(): void;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const name = skillDisplayName(skill, language);
  const description = skillDescription(skill, language);
  const isManaged = skill.source.kind === "managed";
  const upstream = skill.upstream ?? (skill.source.kind === "managed" ? skill.source.upstream : undefined);
  const provenance = isCustomSkill(skill) ? skillProvenance(skill.proposedBy, remoteHosts, language)?.text : undefined;
  const remoteSkill = selectedRemoteHost?.skills?.find((item) => item.slug === skill.slug);
  const effectiveWriteAllowed = selectedHostId === "local" ? mayWrite : Boolean(selectedRemoteHost?.policy.allowWrite);
  const effectiveNeedsWrite = selectedHostId === "local"
    ? skill.needsWritePermission
    : (remoteSkill?.needsWritePermission ?? skill.needsWritePermission);
  const activePlacements = selectedHostId === "local"
    ? placementsOf(skill, true)
    : remoteSkill
      ? placementsOf(remoteSkill, true)
      : [];
  const totalHosts = 1 + remoteHosts.length;
  const localKey = `skill:${skill.slug}`;
  const remoteKey = selectedRemoteHost ? `remote-skill:${selectedRemoteHost.hostId}:${skill.slug}` : localKey;
  const activeKey = selectedHostId === "local" ? localKey : remoteKey;
  const distributeKey = `skill-distribute:${skill.slug}`;
  const pullUpstreamKey = `skill-pull:${skill.slug}:upstream`;

  const triggerInstallHere = (): void => {
    if (selectedHostId === "local") onInstallLocal();
    else if (selectedRemoteHost) onInstallRemote(selectedRemoteHost, remoteSkill ?? skill);
  };
  const triggerOverwriteHere = (): void => {
    if (selectedHostId === "local") onOverwriteLocal();
    else if (selectedRemoteHost) onOverwriteRemote(selectedRemoteHost, remoteSkill ?? skill);
  };
  const triggerUninstallHere = (): void => {
    if (selectedHostId === "local") onRemoveLocal();
    else if (selectedRemoteHost) onRemoveRemote(selectedRemoteHost, remoteSkill ?? skill);
  };

  return (
    <li
      className="agent-access-settings__row agent-access-settings__row--skill"
      data-state={hostState}
      data-dimmed={!installedHere ? "true" : undefined}
    >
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
            <strong>{name}</strong>
          </button>
          <code className="agent-access-settings__slug">{skill.slug}</code>
          {skill.source.kind === "builtin" ? <span className="settings-chip">{t.sourceBuiltin}</span> : null}
          {skill.source.kind === "kb-entry" ? <span className="settings-chip">{t.sourceKb}</span> : null}
          {upstream ? (
            <span className="settings-chip settings-chip--blue">
              {upstream.marketplace ?? (t.originLabel[upstream.originClient] ?? upstream.originClient)}
              {upstream.version ? ` v${upstream.version}` : ""}
            </span>
          ) : null}
          {upstream?.upstreamUpdateAvailable ? (
            <span className="settings-chip settings-chip--warn">{t.upstreamNew(upstream.latestUpstreamVersion)}</span>
          ) : null}
          {!installedHere && installedHosts.length > 0 ? (
            <span className="settings-chip">{t.usedOnHosts(installedHosts.join(language === "en" ? ", " : "、"))}</span>
          ) : null}
        </div>

        <div className="agent-access-settings__row-body">
          {description ? <p className="agent-access-settings__row-desc">{description}</p> : null}
          {provenance ? <p className="agent-access-settings__row-note" data-tone="off">{provenance}</p> : null}
          {installedHere ? (
            <span className="agent-access-settings__path">
              {t.installedHostRatio(installedHosts.length, totalHosts)}
            </span>
          ) : null}
          {effectiveNeedsWrite && !effectiveWriteAllowed ? (
            <span className="settings-chip settings-chip--warn agent-access-settings__needs-write">{t.needsWrite}</span>
          ) : null}
          {hostState === "conflict" ? (
            <p className="agent-access-settings__row-note" data-tone="warn">{t.noteConflict}</p>
          ) : hostState === "modified" ? (
            <p className="agent-access-settings__row-note" data-tone="warn">{t.noteModified}</p>
          ) : null}
          {notice}

          {open ? (
            <div className="agent-access-settings__custom-targets" id={panelId}>
              {activePlacements.length > 0 ? (
                <div className="agent-access-settings__skill-placements-inline">
                  {activePlacements.map((placement) => (
                    <code key={`${placement.agent}:${placement.path}`} title={placement.path}>
                      {t.placementAgent[placement.agent] ?? placement.agent}: {compactPath(placement.path)} ({placement.ok ? t.placementOk : hostState === "not_installed" ? t.placementPlanned : t.placementMissing})
                    </code>
                  ))}
                </div>
              ) : (
                <p className="agent-access-settings__row-note" data-tone="off">{t.remoteUncheckedHint(selectedHostName)}</p>
              )}
              {skill.requiresTools.length > 0 ? (
                <p className="agent-access-settings__row-entry">
                  <span>{t.tools}</span>
                  <span className="agent-access-settings__tools">
                    {skill.requiresTools.map((tool) => <code key={tool}>{tool}</code>)}
                  </span>
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      <StatusBadge tone={remoteUnchecked ? "off" : (SKILL_TONE[hostState] ?? "off")}>
        {remoteUnchecked ? t.uncheckedBadge : hostState === "installed" ? t.latestTag : (t.skillState[hostState] ?? hostState)}
      </StatusBadge>

      <div className="agent-access-settings__actions">
        {!installedHere ? (
          <RunButton
            label={t.install}
            ariaLabel={`${t.install} ${name}`}
            variant="primary"
            title={hostState === "conflict" ? t.protectedSkill : undefined}
            running={running === activeKey}
            blocked={!selectedHostOnline || hostState === "conflict" || (busy && running !== activeKey)}
            onClick={triggerInstallHere}
          />
        ) : (
          <>
            {upstream?.upstreamUpdateAvailable ? (
              <RunButton
                label={t.pullUpstream}
                ariaLabel={`${t.pullUpstream} · ${name}`}
                variant="primary"
                running={running === pullUpstreamKey}
                blocked={busy && running !== pullUpstreamKey}
                onClick={onPullUpstream}
              />
            ) : null}
            {hostState === "update_available" ? (
              <RunButton
                label={t.update}
                ariaLabel={`${t.update} ${name}`}
                variant="primary"
                running={running === activeKey}
                blocked={!selectedHostOnline || (busy && running !== activeKey)}
                onClick={triggerInstallHere}
              />
            ) : null}
            {hostState === "modified" ? (
              <>
                {isManaged ? (
                  <RunButton
                    label={t.pullToHub}
                    ariaLabel={`${t.pullToHub} · ${name} · ${selectedHostName}`}
                    variant="primary"
                    running={running === `skill-pull:${skill.slug}:${selectedHostId}`}
                    blocked={!selectedHostOnline || (busy && running !== `skill-pull:${skill.slug}:${selectedHostId}`)}
                    onClick={() => {
                      if (selectedHostId === "local") onPullLocal();
                      else if (selectedRemoteHost) onPullRemote(selectedRemoteHost);
                    }}
                  />
                ) : null}
                <RunButton
                  label={t.overwrite}
                  ariaLabel={`${t.overwrite} ${name}`}
                  running={running === activeKey}
                  blocked={!selectedHostOnline || (busy && running !== activeKey)}
                  onClick={triggerOverwriteHere}
                />
              </>
            ) : null}
            {isManaged && remoteHosts.length > 0 ? (
              <RunButton
                label={t.distributeAll}
                ariaLabel={`${t.distributeAll} · ${name}`}
                running={running === distributeKey}
                blocked={busy && running !== distributeKey}
                onClick={() => onDistribute({ slug: skill.slug })}
              />
            ) : null}
            <RunButton
              label={t.uninstall}
              ariaLabel={`${t.uninstall} ${name}`}
              variant="ghost"
              running={running === activeKey}
              blocked={!selectedHostOnline || (busy && running !== activeKey)}
              onClick={triggerUninstallHere}
            />
          </>
        )}
        {isManaged ? (
          <>
            <RunButton label={t.editScope} ariaLabel={`${t.editScope} · ${name}`} variant="ghost" blocked={busy} onClick={onEditScope} />
            <RunButton label={t.deleteManaged} ariaLabel={`${t.deleteManaged} · ${name}`} variant="ghost" blocked={busy} onClick={onDeleteManaged} />
          </>
        ) : null}
      </div>
    </li>
  );
}

function CandidateSkillRow({
  candidate,
  installedHere,
  installedHosts,
  selectedHostOnline,
  language,
  t,
  busy,
  onAdopt,
}: {
  candidate: DiscoveredSkillCandidate;
  installedHere: boolean;
  installedHosts: readonly string[];
  selectedHostOnline: boolean;
  language: Language;
  t: SkillsHubCopy;
  busy: boolean;
  onAdopt(): void;
}): React.JSX.Element {
  const displayName = candidateDisplayName(candidate, language);
  const displayDesc = candidateDisplayDesc(candidate, language);
  return (
    <li
      className="agent-access-settings__row agent-access-settings__row--skill"
      data-dimmed={!installedHere ? "true" : undefined}
    >
      <div className="agent-access-settings__row-main">
        <div className="agent-access-settings__row-title">
          <strong>{displayName}</strong>
          <code className="agent-access-settings__slug">{candidate.slug}</code>
          <span className="settings-chip settings-chip--blue">
            {candidate.marketplace ?? (t.originLabel[candidate.originClient] ?? candidate.originClient)}
            {candidate.version ? ` v${candidate.version}` : ""}
          </span>
          {installedHere ? (
            <span className="settings-chip">{t.unmanagedTag}</span>
          ) : installedHosts.length > 0 ? (
            <span className="settings-chip">{t.usedOnHosts(installedHosts.join(language === "en" ? ", " : "、"))}</span>
          ) : null}
        </div>
        <div className="agent-access-settings__row-body">
          {displayDesc ? <p className="agent-access-settings__row-desc">{displayDesc}</p> : null}
          <span className="agent-access-settings__path" title={candidate.originPath}>
            {compactPath(candidate.originPath)}
          </span>
        </div>
      </div>

      <StatusBadge tone={installedHere ? "ok" : "off"}>
        {installedHere ? t.skillState.installed : t.skillState.not_installed}
      </StatusBadge>

      <div className="agent-access-settings__actions">
        <RunButton
          label={installedHere ? t.adoptToHub : t.install}
          ariaLabel={`${installedHere ? t.adoptToHub : t.install} · ${candidate.slug}`}
          variant={installedHere ? "default" : "primary"}
          blocked={busy || !selectedHostOnline}
          onClick={onAdopt}
        />
      </div>
    </li>
  );
}

function AdoptSkillModal({
  candidate,
  selectedHostId,
  selectedHostName,
  remoteHosts,
  language,
  t,
  saving,
  onCancel,
  onSubmit,
}: {
  candidate: DiscoveredSkillCandidate;
  selectedHostId: "local" | string;
  selectedHostName: string;
  remoteHosts: readonly RemoteHostShareStatus[];
  language: Language;
  t: SkillsHubCopy;
  saving: boolean;
  onCancel(): void;
  onSubmit(request: SkillAdoptRequest): Promise<void>;
}): React.JSX.Element {
  const titleId = useId();
  const dialogRef = useRef<HTMLElement | null>(null);
  const [scope, setScope] = useState<CustomMcpScope>("local");
  const [hostIds, setHostIds] = useState<string[]>(() => [...new Set(["local", selectedHostId])]);
  const [syncAfterAdopt, setSyncAfterAdopt] = useState(false);
  const [error, setError] = useState<string>();
  const isRemote = candidate.hostId !== "local";
  const displayName = candidateDisplayName(candidate, language);
  const safePreview = readable(candidate.previewSnippet, language);

  useEffect(() => {
    const opener = document.activeElement;
    dialogRef.current?.focus();
    return () => { if (opener instanceof HTMLElement && opener.isConnected) opener.focus(); };
  }, []);

  const toggleHost = (id: string, checked: boolean): void => {
    setHostIds((current) => (checked ? [...new Set([...current, id])] : current.filter((item) => item !== id)));
  };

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
            <h2 id={titleId}>{t.adoptTitle(displayName)}</h2>
            <button type="button" className="settings-icon-button" aria-label={t.cancel} disabled={saving} onClick={onCancel}>
              <svg aria-hidden="true" viewBox="0 0 24 24" width={15} height={15} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round">
                <path d="m6 6 12 12M18 6 6 18" />
              </svg>
            </button>
          </div>
        </header>

        <div className="agent-access-settings__wizard-body">
          {error ? <p className="agent-access-settings__notice" data-tone="error" role="alert">{error}</p> : null}
          <p className="agent-access-settings__row-note" data-tone={isRemote ? "warn" : "off"}>
            {isRemote ? t.adoptRemoteWarn(candidate.hostName) : t.adoptLocalNote}
          </p>

          <dl className="agent-access-settings__facts">
            <div>
              <dt>{t.adoptSourceFact}</dt>
              <dd>{candidate.hostId === "local" ? t.thisMac : candidate.hostName} · {t.originLabel[candidate.originClient] ?? candidate.originClient}</dd>
            </div>
            <div>
              <dt>{t.adoptPathFact}</dt>
              <dd><code title={candidate.originPath}>{compactPath(candidate.originPath)}</code></dd>
            </div>
            {candidate.marketplace || candidate.version ? (
              <div>
                <dt>{t.adoptMarketFact}</dt>
                <dd><code>{[candidate.marketplace, candidate.version ? `v${candidate.version}` : undefined].filter(Boolean).join(" · ")}</code></dd>
              </div>
            ) : null}
          </dl>

          {candidate.files && candidate.files.length > 0 ? (
            <figure className="agent-access-settings__pane">
              <figcaption>{t.adoptFilesHeading(candidate.files.length)}</figcaption>
              <pre>{candidate.files.join("\n")}</pre>
            </figure>
          ) : null}

          {candidate.excludedSensitiveFiles && candidate.excludedSensitiveFiles.length > 0 ? (
            <figure className="agent-access-settings__pane">
              <figcaption>{t.adoptExcludedHeading(candidate.excludedSensitiveFiles.length)}</figcaption>
              <pre>{candidate.excludedSensitiveFiles.join("\n")}</pre>
            </figure>
          ) : null}

          <figure className="agent-access-settings__pane">
            <figcaption>{t.adoptPreviewHeading}</figcaption>
            {safePreview ? (
              <pre>{safePreview}</pre>
            ) : (
              <p className="agent-access-settings__row-note" data-tone="off">{t.adoptNoPreview}</p>
            )}
          </figure>

          <div className="agent-access-settings__custom-inline">
            <span>{t.adoptFieldScope}</span>
            <SettingsSegmented<CustomMcpScope>
              ariaLabel={t.adoptFieldScope}
              value={scope}
              options={[
                { value: "global", label: t.scopeLabel.global },
                { value: "local", label: t.scopeLabel.local },
                { value: "selected", label: t.scopeLabel.selected },
              ]}
              onChange={(next) => setScope(next)}
            />
          </div>

          {scope === "selected" ? (
            <fieldset className="agent-access-settings__custom-checks">
              <legend>{t.adoptFieldHosts}</legend>
              <label>
                <input type="checkbox" checked={hostIds.includes("local")} onChange={(e) => toggleHost("local", e.currentTarget.checked)} />
                <span>{t.thisMac}</span>
              </label>
              {remoteHosts.map((host) => (
                <label key={host.hostId}>
                  <input type="checkbox" checked={hostIds.includes(host.hostId)} onChange={(e) => toggleHost(host.hostId, e.currentTarget.checked)} />
                  <span>{host.hostName}{host.connected ? "" : ` (${t.offline})`}</span>
                </label>
              ))}
            </fieldset>
          ) : null}

          <label className="agent-access-settings__plan-ack">
            <input type="checkbox" checked={syncAfterAdopt} onChange={(e) => setSyncAfterAdopt(e.currentTarget.checked)} />
            <span>{t.adoptSyncNow(selectedHostName)}</span>
          </label>
        </div>

        <footer className="agent-access-settings__wizard-foot">
          <div className="agent-access-settings__confirm-actions">
            <button type="button" className="settings-button" disabled={saving} onClick={onCancel}>{t.cancel}</button>
            <button
              type="button"
              className="settings-button settings-button--primary"
              disabled={saving}
              onClick={() => {
                if (scope === "selected" && hostIds.length === 0) { setError(t.errSelectHost); return; }
                setError(undefined);
                void onSubmit({
                  hostId: candidate.hostId,
                  originClient: candidate.originClient,
                  originPath: candidate.originPath,
                  slug: candidate.slug,
                  scope,
                  ...(scope === "selected" ? { hostIds } : {}),
                  ...(isRemote ? { confirmRemote: true } : {}),
                  expectedDigest: candidate.digest,
                  syncAfterAdopt,
                });
              }}
            >
              {t.adoptConfirm}
            </button>
          </div>
        </footer>
      </section>
    </div>
  );
}

function ScopeConfigModal({
  skill,
  remoteHosts,
  language,
  t,
  saving,
  onCancel,
  onSubmit,
}: {
  skill: LocalSkillAssetStatus;
  remoteHosts: readonly RemoteHostShareStatus[];
  language: Language;
  t: SkillsHubCopy;
  saving: boolean;
  onCancel(): void;
  onSubmit(request: SkillManagedUpdateConfigRequest): Promise<void>;
}): React.JSX.Element {
  const titleId = useId();
  const dialogRef = useRef<HTMLElement | null>(null);
  const [scope, setScope] = useState<CustomMcpScope>(skill.scope ?? "global");
  const [hostIds, setHostIds] = useState<string[]>(() => (skill.hostIds?.length ? [...skill.hostIds] : ["local"]));
  const [error, setError] = useState<string>();

  useEffect(() => {
    const opener = document.activeElement;
    dialogRef.current?.focus();
    return () => { if (opener instanceof HTMLElement && opener.isConnected) opener.focus(); };
  }, []);

  const toggleHost = (id: string, checked: boolean): void => {
    setHostIds((current) => (checked ? [...new Set([...current, id])] : current.filter((item) => item !== id)));
  };

  return (
    <div className="agent-access-settings__backdrop" role="presentation">
      <section
        ref={dialogRef}
        tabIndex={-1}
        className="agent-access-settings__wizard"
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
            <h2 id={titleId}>{t.scopeModalTitle(skillDisplayName(skill, language))}</h2>
            <button type="button" className="settings-icon-button" aria-label={t.cancel} disabled={saving} onClick={onCancel}>
              <svg aria-hidden="true" viewBox="0 0 24 24" width={15} height={15} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round">
                <path d="m6 6 12 12M18 6 6 18" />
              </svg>
            </button>
          </div>
        </header>

        <div className="agent-access-settings__wizard-body">
          {error ? <p className="agent-access-settings__notice" data-tone="error" role="alert">{error}</p> : null}
          <div className="agent-access-settings__custom-inline">
            <span>{t.adoptFieldScope}</span>
            <SettingsSegmented<CustomMcpScope>
              ariaLabel={t.adoptFieldScope}
              value={scope}
              options={[
                { value: "global", label: t.scopeLabel.global },
                { value: "local", label: t.scopeLabel.local },
                { value: "selected", label: t.scopeLabel.selected },
              ]}
              onChange={(next) => setScope(next)}
            />
          </div>
          {scope === "selected" ? (
            <fieldset className="agent-access-settings__custom-checks">
              <legend>{t.adoptFieldHosts}</legend>
              <label>
                <input type="checkbox" checked={hostIds.includes("local")} onChange={(e) => toggleHost("local", e.currentTarget.checked)} />
                <span>{t.thisMac}</span>
              </label>
              {remoteHosts.map((host) => (
                <label key={host.hostId}>
                  <input type="checkbox" checked={hostIds.includes(host.hostId)} onChange={(e) => toggleHost(host.hostId, e.currentTarget.checked)} />
                  <span>{host.hostName}{host.connected ? "" : ` (${t.offline})`}</span>
                </label>
              ))}
            </fieldset>
          ) : null}
        </div>

        <footer className="agent-access-settings__wizard-foot">
          <div className="agent-access-settings__confirm-actions">
            <button type="button" className="settings-button" disabled={saving} onClick={onCancel}>{t.cancel}</button>
            <button
              type="button"
              className="settings-button settings-button--primary"
              disabled={saving}
              onClick={() => {
                if (scope === "selected" && hostIds.length === 0) { setError(t.errSelectHost); return; }
                setError(undefined);
                void onSubmit({
                  slug: skill.slug,
                  scope,
                  ...(scope === "selected" ? { hostIds } : {}),
                });
              }}
            >
              {t.save}
            </button>
          </div>
        </footer>
      </section>
    </div>
  );
}

function ManageMarketsModal({
  marketplaces,
  marketSkillCounts,
  t,
  busy,
  onToggle,
  onDelete,
  onAdd,
  onClose,
}: {
  marketplaces: readonly SkillMarketplaceRecord[];
  marketSkillCounts: ReadonlyMap<string, number>;
  t: SkillsHubCopy;
  busy: boolean;
  onToggle(market: SkillMarketplaceRecord, enabled: boolean): void;
  onDelete(market: SkillMarketplaceRecord): void;
  onAdd(): void;
  onClose(): void;
}): React.JSX.Element {
  const titleId = useId();
  const dialogRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const opener = document.activeElement;
    dialogRef.current?.focus();
    return () => { if (opener instanceof HTMLElement && opener.isConnected) opener.focus(); };
  }, []);

  return (
    <div className="agent-access-settings__backdrop" role="presentation">
      <section
        ref={dialogRef}
        tabIndex={-1}
        className="agent-access-settings__wizard"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Escape") { event.preventDefault(); onClose(); }
        }}
      >
        <header className="agent-access-settings__wizard-head">
          <div className="agent-access-settings__wizard-title">
            <h2 id={titleId}>{t.marketsModalTitle}</h2>
            <button type="button" className="settings-icon-button" aria-label={t.close} onClick={onClose}>
              <svg aria-hidden="true" viewBox="0 0 24 24" width={15} height={15} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round">
                <path d="m6 6 12 12M18 6 6 18" />
              </svg>
            </button>
          </div>
        </header>
        <div className="agent-access-settings__wizard-body">
          <p className="agent-access-settings__wizard-lead">{t.marketsModalDesc}</p>
          {marketplaces.length === 0 ? (
            <p className="agent-access-settings__empty">{t.marketsEmpty}</p>
          ) : (
            <ul className="agent-access-settings__custom-target-list">
              {marketplaces.map((market) => {
                const count = (marketSkillCounts.get(market.id) ?? 0)
                  + (market.name !== market.id ? (marketSkillCounts.get(market.name) ?? 0) : 0);
                const sourceBadge = market.kind === "skills.sh"
                  ? t.marketSourceSkillsSh
                  : market.discovered
                    ? t.marketSourceClaude
                    : t.marketSourceCustom;
                return (
                  <li key={market.id} className="agent-access-settings__market-modal-row">
                    <div className="agent-access-settings__custom-target-copy">
                      <div className="agent-access-settings__row-title">
                        <strong>{market.name}</strong>
                        <span className="settings-chip settings-chip--blue">{sourceBadge}</span>
                        <span className="settings-chip">{t.marketKindLabel[market.kind] ?? market.kind}</span>
                        {count > 0 ? <span className="settings-chip">{t.marketSkillCount(count)}</span> : null}
                      </div>
                      <div className="agent-access-settings__market-modal-meta">
                        <span className="agent-access-settings__path" title={market.source}>{compactPath(market.source)}</span>
                        <span className="agent-access-settings__market-applies">{t.marketAppliesAll}</span>
                      </div>
                    </div>
                    <div className="agent-access-settings__market-modal-controls">
                      {!market.discovered ? (
                        <button
                          type="button"
                          className="settings-button settings-button--small settings-button--ghost"
                          disabled={busy}
                          onClick={() => onDelete(market)}
                        >
                          {t.marketDelete}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        role="switch"
                        aria-checked={market.enabled}
                        aria-label={market.name}
                        className="agent-access-settings__compact-switch"
                        data-checked={market.enabled || undefined}
                        disabled={busy}
                        onClick={() => onToggle(market, !market.enabled)}
                      />
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        <footer className="agent-access-settings__wizard-foot">
          <div className="agent-access-settings__confirm-actions">
            <button type="button" className="settings-button" onClick={onAdd}>{t.addMarket}</button>
            <button type="button" className="settings-button settings-button--primary" onClick={onClose}>{t.close}</button>
          </div>
        </footer>
      </section>
    </div>
  );
}

function AddMarketModal({
  t,
  saving,
  onCancel,
  onSubmit,
}: {
  t: SkillsHubCopy;
  saving: boolean;
  onCancel(): void;
  onSubmit(request: SkillMarketplaceSaveRequest): Promise<void>;
}): React.JSX.Element {
  const titleId = useId();
  const dialogRef = useRef<HTMLElement | null>(null);
  const [name, setName] = useState("");
  const [source, setSource] = useState("");
  const [error, setError] = useState<string>();

  useEffect(() => {
    const opener = document.activeElement;
    dialogRef.current?.focus();
    return () => { if (opener instanceof HTMLElement && opener.isConnected) opener.focus(); };
  }, []);

  return (
    <div className="agent-access-settings__backdrop" role="presentation">
      <section
        ref={dialogRef}
        tabIndex={-1}
        className="agent-access-settings__wizard"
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
            <h2 id={titleId}>{t.addMarketModalTitle}</h2>
            <button type="button" className="settings-icon-button" aria-label={t.cancel} disabled={saving} onClick={onCancel}>
              <svg aria-hidden="true" viewBox="0 0 24 24" width={15} height={15} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round">
                <path d="m6 6 12 12M18 6 6 18" />
              </svg>
            </button>
          </div>
        </header>
        <form
          className="agent-access-settings__custom-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!name.trim() || !source.trim()) { setError(t.addMarketErr); return; }
            setError(undefined);
            void onSubmit({ name: name.trim(), kind: "directory", source: source.trim(), enabled: true });
          }}
        >
          <div className="agent-access-settings__wizard-body">
            {error ? <p className="agent-access-settings__notice" data-tone="error" role="alert">{error}</p> : null}
            <label className="agent-access-settings__custom-field">
              <span>{t.addMarketName}</span>
              <input type="text" value={name} placeholder="team-internal-skills" disabled={saving} onChange={(e) => setName(e.currentTarget.value)} />
            </label>
            <label className="agent-access-settings__custom-field">
              <span>{t.addMarketSource}</span>
              <input type="text" value={source} placeholder="~/github/my-skills" disabled={saving} onChange={(e) => setSource(e.currentTarget.value)} />
              <small>{t.addMarketHint}</small>
            </label>
          </div>
          <footer className="agent-access-settings__wizard-foot">
            <div className="agent-access-settings__confirm-actions">
              <button type="button" className="settings-button" disabled={saving} onClick={onCancel}>{t.cancel}</button>
              <button type="submit" className="settings-button settings-button--primary" disabled={saving}>{t.addMarketConfirm}</button>
            </div>
          </footer>
        </form>
      </section>
    </div>
  );
}
