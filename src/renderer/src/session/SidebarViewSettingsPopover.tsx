import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useFocusScope } from "../focus-scope";
import { createPortal } from "react-dom";
import type { HostRecord, Language } from "../../../shared/contracts";
import type { SidebarViewSettings } from "../../../shared/worktrees";
import { SlidersIcon } from "../shell/icons";
import { hasActiveSidebarViewSettings } from "./sidebar-view";
import "./sidebar-view.css";

const copy = {
  "zh-CN": { title: "侧栏视图设置", scope: "选择范围", hosts: "主机", projects: "项目", allHosts: "所有主机", allProjects: "所有项目", group: "分组依据", groups: ["项目", "状态", "无分组"], sort: "排序方式", sorts: ["最近活跃", "手动排序", "名称"], depth: "目录路径层级", depths: ["自动", "1 级", "2 级", "3 级"], filters: "筛选条件", showHost: "显示主机", worktrees: "显示 Worktree", sleeping: "隐藏休眠项", main: "隐藏默认分支", detached: "隐藏游离 HEAD", hidden: "隐藏「隐藏的 worktree」入口", emptyWorktrees: "折叠久未用的空 worktree", inactive: "隐藏不活跃项", off: "关闭", reset: "重置筛选", days: (n: number) => `${n}天`, selected: (n: number) => `已选 ${n} 个` },
  en: { title: "Sidebar view settings", scope: "Scope", hosts: "Hosts", projects: "Projects", allHosts: "All hosts", allProjects: "All projects", group: "Group by", groups: ["Project", "Status", "None"], sort: "Sort by", sorts: ["Recent activity", "Manual", "Name"], depth: "Folder path depth", depths: ["Auto", "1 level", "2 levels", "3 levels"], filters: "Filters", showHost: "Show host", worktrees: "Show worktrees", sleeping: "Hide sleeping", main: "Hide default branch", detached: "Hide detached HEAD", hidden: "Hide hidden-worktrees row", emptyWorktrees: "Fold stale empty worktrees", inactive: "Hide inactive", off: "Off", reset: "Reset", days: (n: number) => `${n}d`, selected: (n: number) => `${n} selected` },
} as const;

const iconProps = {
  "aria-hidden": true as const,
  viewBox: "0 0 24 24",
  width: 14,
  height: 14,
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.8,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
};

const FilterIcons = {
  showHost: <svg {...iconProps}><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" /></svg>,
  showWorktrees: <svg {...iconProps}><circle cx="6" cy="6" r="2" /><circle cx="18" cy="6" r="2" /><circle cx="6" cy="18" r="2" /><path d="M6 8v8M18 8c0 4-4 5-12 5" /></svg>,
  hideSleeping: <svg {...iconProps}><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" /></svg>,
  hideMainCheckout: <svg {...iconProps}><circle cx="6" cy="5" r="2" /><circle cx="6" cy="19" r="2" /><circle cx="18" cy="7" r="2" /><path d="M6 7v10M18 9c0 5-6 4-11 8" /></svg>,
  hideDetachedHead: <svg {...iconProps}><circle cx="12" cy="12" r="3" /><path d="M3 12h6M15 12h6" /></svg>,
  hideHiddenWorktreesSection: <svg {...iconProps}><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z" /><path d="m3 3 18 18" /></svg>,
} as const;

function normalizePatch(next: SidebarViewSettings): SidebarViewSettings {
  const clean: SidebarViewSettings = {};
  if (next.hostIds?.length) clean.hostIds = next.hostIds;
  if (next.repoKeys?.length) clean.repoKeys = next.repoKeys;
  if (next.groupBy === "status" || next.groupBy === "none") clean.groupBy = next.groupBy;
  if (next.sortBy === "manual" || next.sortBy === "name") clean.sortBy = next.sortBy;
  if (next.directoryPathDepth === "auto" || next.directoryPathDepth === 2 || next.directoryPathDepth === 3) clean.directoryPathDepth = next.directoryPathDepth;
  if (next.showHost) clean.showHost = true;
  if (next.hideWorktrees) clean.hideWorktrees = true;
  if (next.hideSleeping) clean.hideSleeping = true;
  if (next.hideMainCheckout) clean.hideMainCheckout = true;
  if (next.hideDetachedHead) clean.hideDetachedHead = true;
  if (next.hideHiddenWorktreesSection) clean.hideHiddenWorktreesSection = true;
  if (next.hideInactiveDays) clean.hideInactiveDays = next.hideInactiveDays;
  if (next.hideEmptyWorktreesDays) clean.hideEmptyWorktreesDays = next.hideEmptyWorktreesDays;
  return clean;
}

function Segments<T extends string | number>({ label, values, labels, value, onChange }: { label: string; values: readonly T[]; labels: readonly string[]; value: T; onChange(value: T): void }): React.JSX.Element {
  return <div className="sidebar-view__field"><span>{label}</span><div className="sidebar-view__segments" role="group" aria-label={label}>{values.map((item, index) => <button key={item} type="button" aria-pressed={value === item} onClick={() => onChange(item)}>{labels[index]}</button>)}</div></div>;
}

export function SidebarViewSettingsPopover({ language, value, hosts, projects, onChange }: {
  language: Language; value: SidebarViewSettings; hosts: readonly HostRecord[]; projects: readonly { key: string; label: string; detail?: string }[]; onChange(value: SidebarViewSettings): void;
}): React.JSX.Element {
  const t = copy[language];
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const active = hasActiveSidebarViewSettings(value);
  useFocusScope(panel, { kind: "popover", enabled: open, returnFocus: trigger, onEscape: () => setOpen(false) });
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event): void => {
      if (event.target instanceof Node && !panel.current?.contains(event.target) && !trigger.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("mousedown", outside, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("mousedown", outside, true);
    };
  }, [open]);
  useLayoutEffect(() => {
    const element = panel.current;
    if (!open || !element) return;
    const positionPanel = () => {
      const rect = trigger.current?.getBoundingClientRect();
      if (!rect) return;
      const top = Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - element.offsetHeight - 8));
      const anchor = top < rect.bottom ? rect.right + 6 : rect.left;
      const left = Math.max(8, Math.min(anchor, window.innerWidth - element.offsetWidth - 8));
      element.style.top = `${top}px`;
      element.style.left = `${left}px`;
    };
    positionPanel();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(positionPanel);
    observer?.observe(element);
    const header = trigger.current?.closest(".sidebar-workspaces-head");
    if (header) observer?.observe(header);
    window.addEventListener("resize", positionPanel);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", positionPanel);
    };
  }, [open]);

  const patch = (next: Partial<SidebarViewSettings>): void => onChange(normalizePatch({ ...value, ...next }));
  const scope = (key: "hostIds" | "repoKeys", options: readonly { key: string; label: string; detail?: string }[], label: string, all: string): React.JSX.Element => <details className="sidebar-view__scope">
    <summary>{label}<span className="sidebar-view__scope-value">{value[key]?.length ? t.selected(value[key]!.length) : all}</span></summary>
    <div className="sidebar-view__options"><button type="button" onClick={() => patch({ [key]: undefined })}>{all}</button>{options.map((option) => <label key={option.key} title={option.detail}><input type="checkbox" checked={value[key]?.includes(option.key) ?? false} onChange={(event) => patch({ [key]: event.target.checked ? [...(value[key] ?? []), option.key] : value[key]?.filter((id) => id !== option.key) })} /><span>{option.label}</span></label>)}</div>
  </details>;
  return <>
    <button ref={trigger} type="button" className={`sidebar-icon-button sidebar-view-trigger${active || open ? " sidebar-icon-button--on" : ""}`} aria-label={t.title} title={t.title} aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen(!open)}>
      <SlidersIcon size={15} />{active ? <i className="sidebar-view-trigger__dot" /> : null}
    </button>
    {open ? createPortal(<div ref={panel} className="sidebar-menu sidebar-menu--popover sidebar-view" role="dialog" aria-label={t.title} tabIndex={-1} style={{ maxHeight: "calc(100vh - 16px)" }}>
      <div className="sidebar-view__heading">{t.scope}</div>
      {hosts.length ? scope("hostIds", hosts.map((host) => ({ key: host.id, label: host.displayName })), t.hosts, t.allHosts) : null}
      {scope("repoKeys", projects, t.projects, t.allProjects)}
      <hr className="sidebar-view__sep" />
      <Segments label={t.group} values={["project", "status", "none"] as const} labels={t.groups} value={value.groupBy ?? "project"} onChange={(groupBy) => patch({ groupBy })} />
      <Segments label={t.sort} values={["recent", "manual", "name"] as const} labels={t.sorts} value={value.sortBy ?? "recent"} onChange={(sortBy) => patch({ sortBy })} />
      <Segments label={t.depth} values={["auto", 1, 2, 3] as const} labels={t.depths} value={value.directoryPathDepth ?? 1} onChange={(directoryPathDepth) => patch({ directoryPathDepth })} />
      <hr className="sidebar-view__sep" />
      <div className="sidebar-view__heading">{t.filters}</div>
      <label className="sidebar-view__switch"
        title={language === "zh-CN" ? "在侧栏项目右侧显示或隐藏主机标签（如 ☁ host）" : "Show or hide the host badge on sidebar project rows"}>
        <span className="sidebar-view__switch-icon">{FilterIcons.showHost}</span>
        <span>{t.showHost}</span>
        <input type="checkbox" role="switch" aria-label={t.showHost} checked={value.showHost === true}
          onChange={(event) => patch({ showHost: event.target.checked ? true : undefined })} />
      </label>
      <label className="sidebar-view__switch"
        title={language === "zh-CN" ? "在侧栏会话行右侧显示或隐藏 worktree 分支与未提交标记" : "Show or hide worktree branch and dirty indicators on sidebar rows"}>
        <span className="sidebar-view__switch-icon">{FilterIcons.showWorktrees}</span>
        <span>{t.worktrees}</span>
        <input type="checkbox" role="switch" aria-label={t.worktrees} checked={value.hideWorktrees !== true}
          onChange={(event) => patch({ hideWorktrees: event.target.checked ? undefined : true })} />
      </label>
      {([["hideSleeping", t.sleeping], ["hideMainCheckout", t.main], ["hideDetachedHead", t.detached], ["hideHiddenWorktreesSection", t.hidden]] as const).map(([key, label]) => (
        <label key={key} className="sidebar-view__switch"
          title={key === "hideMainCheckout" ? (language === "zh-CN" ? "隐藏主 checkout 的分支标签，保留会话" : "Hide the main checkout label and branch, keeping its sessions") : undefined}>
          <span className="sidebar-view__switch-icon">{FilterIcons[key]}</span>
          <span>{label}</span>
          <input type="checkbox" role="switch" aria-label={label} checked={value[key] === true}
            onChange={(event) => patch({ [key]: event.target.checked })} />
        </label>
      ))}
      <Segments label={t.emptyWorktrees} values={[0, 3, 7, 14, 30] as const} labels={[t.off, ...[3, 7, 14, 30].map(t.days)]} value={value.hideEmptyWorktreesDays ?? 0} onChange={(days) => patch({ hideEmptyWorktreesDays: days === 0 ? undefined : days })} />
      <Segments label={t.inactive} values={[0, 3, 7, 14, 30] as const} labels={[t.off, ...[3, 7, 14, 30].map(t.days)]} value={value.hideInactiveDays ?? 0} onChange={(days) => patch({ hideInactiveDays: days === 0 ? undefined : days })} />
      {active ? <button className="sidebar-view__reset" type="button" onClick={() => onChange({})}>{t.reset}</button> : null}
    </div>, document.body) : null}
  </>;
}
