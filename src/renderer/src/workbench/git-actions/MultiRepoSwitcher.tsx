import type { Language } from "../../../../shared/contracts";

/** Matches `MultiRepoStatus` from `crates/elo-workspace/src/multi_repo.rs` with optional display name. */
export interface MultiRepoSwitcherItem {
  path: string;
  name?: string;
  branch?: string | null;
  dirtyCount: number;
  ahead?: number | null;
  behind?: number | null;
}

export interface MultiRepoSwitcherProps {
  repositories: readonly MultiRepoSwitcherItem[];
  activePath?: string;
  onSelectRepository(path: string): void;
  language?: Language;
  disabled?: boolean;
  className?: string;
}

const copy = {
  "zh-CN": {
    ariaLabel: "多仓库切换",
    detached: "分离 HEAD",
    dirtyTitle: (count: number) => `${count} 个未提交更改`,
    aheadTitle: (count: number) => `领先上游 ${count} 个提交`,
    behindTitle: (count: number) => `落后上游 ${count} 个提交`,
  },
  en: {
    ariaLabel: "Switch repository",
    detached: "detached",
    dirtyTitle: (count: number) => `${count} dirty ${count === 1 ? "file" : "files"}`,
    aheadTitle: (count: number) => `${count} ahead of upstream`,
    behindTitle: (count: number) => `${count} behind upstream`,
  },
} as const;

function repoBasename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/u, "");
  const parts = trimmed.split(/[\\/]/u).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** Compact repository selector pill bar for multi-repo workspaces in the Git/Diff panel. */
export function MultiRepoSwitcher({
  repositories,
  activePath,
  onSelectRepository,
  language = "zh-CN",
  disabled = false,
  className = "",
}: MultiRepoSwitcherProps): React.JSX.Element | null {
  if (repositories.length === 0) return null;
  const c = copy[language === "en" ? "en" : "zh-CN"];

  return (
    <div
      className={`multi-repo-switcher${className ? ` ${className}` : ""}`}
      role="tablist"
      aria-label={c.ariaLabel}
    >
      {repositories.map((repo) => {
        const isActive = repo.path === activePath;
        const label = repo.name?.trim() || repoBasename(repo.path);
        const branchLabel = repo.branch?.trim() || c.detached;
        const dirty = repo.dirtyCount > 0 ? repo.dirtyCount : 0;
        const ahead = repo.ahead && repo.ahead > 0 ? repo.ahead : 0;
        const behind = repo.behind && repo.behind > 0 ? repo.behind : 0;

        return (
          <button
            key={repo.path}
            type="button"
            role="tab"
            aria-selected={isActive}
            disabled={disabled}
            title={repo.path}
            className={`multi-repo-switcher__pill${isActive ? " multi-repo-switcher__pill--active" : ""}`}
            onClick={() => onSelectRepository(repo.path)}
          >
            <span className="multi-repo-switcher__name">{label}</span>
            <span className="multi-repo-switcher__branch">{branchLabel}</span>
            {dirty > 0 ? (
              <span
                className="multi-repo-switcher__dirty"
                title={c.dirtyTitle(dirty)}
                aria-label={c.dirtyTitle(dirty)}
              >
                {dirty}
              </span>
            ) : null}
            {ahead > 0 ? (
              <span
                className="multi-repo-switcher__sync multi-repo-switcher__sync--ahead"
                title={c.aheadTitle(ahead)}
                aria-label={c.aheadTitle(ahead)}
              >
                ↑{ahead}
              </span>
            ) : null}
            {behind > 0 ? (
              <span
                className="multi-repo-switcher__sync multi-repo-switcher__sync--behind"
                title={c.behindTitle(behind)}
                aria-label={c.behindTitle(behind)}
              >
                ↓{behind}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
