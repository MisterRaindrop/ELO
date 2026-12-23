import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";

/**
 * Maximum number of discovered repositories that are auto-selected by default.
 * When a workspace has more than 8 repositories, none are pre-selected so the user picks a subset.
 */
export const MULTI_REPO_AUTO_SELECT_LIMIT = 8;

export interface MultiRepoDiscoveryItem {
  path: string;
  /** Optional display name; defaults to `relativePath` or the path's final segment. */
  name?: string;
  relativePath?: string | null;
  defaultBranch?: string | null;
  /** Whether this repository is a Git submodule (`submodule` alias matches Rust `DiscoveredRepo`). */
  isSubmodule?: boolean;
  submodule?: boolean;
  /** Uncommitted change count (`dirtyCount` alias matches Rust `MultiRepoStatus`). */
  dirty?: number;
  dirtyCount?: number;
}

export interface MultiRepoPickerProps {
  repositories: readonly MultiRepoDiscoveryItem[];
  /** Controlled selected repository paths. When omitted, initialized automatically (<=8 all, >8 none). */
  selectedPaths?: readonly string[];
  onChange?(selectedPaths: string[]): void;
  /** Triggered when the user clicks the `.code-workspace` import button. */
  onImportCodeWorkspace?(): void | Promise<void>;
  language?: Language;
  disabled?: boolean;
  importingWorkspace?: boolean;
  className?: string;
}

const copy = {
  "zh-CN": {
    title: "多仓库选择",
    selectedCount: (selected: number, total: number) => `已选 ${selected} / ${total}`,
    selectAll: "全选",
    clearAll: "清空",
    importWorkspace: "导入 .code-workspace",
    importingWorkspace: "正在导入…",
    searchAria: "搜索仓库",
    searchPlaceholder: "按名称、路径或默认分支筛选仓库…",
    subsetHint: (limit: number) => `检测到超过 ${limit} 个仓库，请勾选需要创建同步 worktree 的仓库子集。`,
    emptyRepos: "未发现 Git 仓库。",
    emptyFilter: "没有匹配的仓库。",
    submodule: "子模块",
    dirtyCount: (count: number) => `${count} 处更改`,
    detached: "HEAD",
  },
  en: {
    title: "Repositories",
    selectedCount: (selected: number, total: number) => `${selected} / ${total} selected`,
    selectAll: "Select All",
    clearAll: "Clear All",
    importWorkspace: "Import .code-workspace",
    importingWorkspace: "Importing…",
    searchAria: "Filter repositories",
    searchPlaceholder: "Filter repositories by name, path, or branch…",
    subsetHint: (limit: number) => `More than ${limit} repositories discovered — pick the subset to include in this worktree.`,
    emptyRepos: "No Git repositories discovered.",
    emptyFilter: "No repositories match your filter.",
    submodule: "Submodule",
    dirtyCount: (count: number) => `${count} dirty`,
    detached: "HEAD",
  },
} as const;

export function repoDisplayName(repo: MultiRepoDiscoveryItem): string {
  if (repo.name && repo.name.trim()) return repo.name.trim();
  if (repo.relativePath && repo.relativePath.trim() && repo.relativePath !== ".") return repo.relativePath.trim();
  const normalized = repo.path.replace(/[\\/]+$/u, "");
  const parts = normalized.split(/[\\/]/u).filter(Boolean);
  return parts[parts.length - 1] ?? repo.path;
}

export function repoDirtyCount(repo: MultiRepoDiscoveryItem): number {
  const count = repo.dirty ?? repo.dirtyCount ?? 0;
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

export function repoIsSubmodule(repo: MultiRepoDiscoveryItem): boolean {
  return Boolean(repo.isSubmodule ?? repo.submodule);
}

/**
 * Default repository selection matching T3 Code's UX:
 * auto-selects all repositories when `repositories.length <= 8`, otherwise starts empty so the user picks a subset.
 */
export function defaultSelectedRepoPaths(
  repositories: readonly MultiRepoDiscoveryItem[],
  autoSelectLimit = MULTI_REPO_AUTO_SELECT_LIMIT,
): string[] {
  if (repositories.length <= autoSelectLimit) {
    return repositories.map((repo) => repo.path);
  }
  return [];
}

/** Multi-repo repository selector with search filter, Select All / Clear All, and `.code-workspace` import. */
export function MultiRepoPicker({
  repositories,
  selectedPaths: controlledPaths,
  onChange,
  onImportCodeWorkspace,
  language = "zh-CN",
  disabled = false,
  importingWorkspace = false,
  className = "",
}: MultiRepoPickerProps): React.JSX.Element {
  const c = copy[language === "en" ? "en" : "zh-CN"];
  const searchId = useId();
  const isControlled = controlledPaths !== undefined;

  const repoSignature = useMemo(
    () => repositories.map((repo) => repo.path).join("\0"),
    [repositories],
  );

  const [internalSelected, setInternalSelected] = useState<string[]>(() =>
    defaultSelectedRepoPaths(repositories),
  );
  const [query, setQuery] = useState("");
  const lastSignatureRef = useRef(repoSignature);

  useEffect(() => {
    if (isControlled) return;
    if (lastSignatureRef.current !== repoSignature) {
      lastSignatureRef.current = repoSignature;
      const defaults = defaultSelectedRepoPaths(repositories);
      setInternalSelected(defaults);
      onChange?.(defaults);
    }
  }, [isControlled, repoSignature, repositories, onChange]);

  const activePaths = isControlled ? [...controlledPaths] : internalSelected;
  const selectedSet = useMemo(() => new Set(activePaths), [activePaths]);

  const commitSelection = (next: string[]): void => {
    if (!isControlled) {
      setInternalSelected(next);
    }
    onChange?.(next);
  };

  const filteredRepos = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return repositories;
    return repositories.filter((repo) => {
      const hay = [
        repoDisplayName(repo),
        repo.relativePath ?? "",
        repo.path,
        repo.defaultBranch ?? "",
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(needle);
    });
  }, [repositories, query]);

  const toggleRepo = (path: string, checked: boolean): void => {
    const next = checked
      ? (selectedSet.has(path) ? activePaths : [...activePaths, path])
      : activePaths.filter((item) => item !== path);
    commitSelection(next);
  };

  const handleSelectAll = (): void => {
    const target = query.trim() ? filteredRepos : repositories;
    const nextSet = new Set(activePaths);
    for (const repo of target) nextSet.add(repo.path);
    commitSelection(repositories.map((repo) => repo.path).filter((path) => nextSet.has(path)));
  };

  const handleClearAll = (): void => {
    if (!query.trim()) {
      commitSelection([]);
      return;
    }
    const visible = new Set(filteredRepos.map((repo) => repo.path));
    commitSelection(activePaths.filter((path) => !visible.has(path)));
  };

  const selectedCount = repositories.filter((repo) => selectedSet.has(repo.path)).length;
  const overAutoLimit = repositories.length > MULTI_REPO_AUTO_SELECT_LIMIT;

  return (
    <section
      className={`multi-repo-picker${className ? ` ${className}` : ""}`}
      aria-label={c.title}
    >
      <header className="multi-repo-picker__header">
        <div className="multi-repo-picker__title-group">
          <strong className="multi-repo-picker__title">{c.title}</strong>
          <span className="multi-repo-picker__count">
            {c.selectedCount(selectedCount, repositories.length)}
          </span>
        </div>
        <div className="multi-repo-picker__actions">
          <button
            type="button"
            className="multi-repo-picker__btn"
            disabled={disabled || filteredRepos.length === 0}
            onClick={handleSelectAll}
          >
            {c.selectAll}
          </button>
          <button
            type="button"
            className="multi-repo-picker__btn"
            disabled={disabled || selectedCount === 0}
            onClick={handleClearAll}
          >
            {c.clearAll}
          </button>
          {onImportCodeWorkspace ? (
            <button
              type="button"
              className="multi-repo-picker__btn multi-repo-picker__btn--import"
              disabled={disabled || importingWorkspace}
              onClick={() => void onImportCodeWorkspace()}
            >
              {importingWorkspace ? c.importingWorkspace : c.importWorkspace}
            </button>
          ) : null}
        </div>
      </header>

      <div className="multi-repo-picker__search">
        <input
          id={searchId}
          type="search"
          className="multi-repo-picker__search-input"
          aria-label={c.searchAria}
          placeholder={c.searchPlaceholder}
          value={query}
          disabled={disabled}
          onChange={(event) => setQuery(event.currentTarget.value)}
        />
      </div>

      {overAutoLimit && selectedCount === 0 ? (
        <p className="multi-repo-picker__hint" role="status">
          {c.subsetHint(MULTI_REPO_AUTO_SELECT_LIMIT)}
        </p>
      ) : null}

      {repositories.length === 0 ? (
        <p className="multi-repo-picker__empty">{c.emptyRepos}</p>
      ) : filteredRepos.length === 0 ? (
        <p className="multi-repo-picker__empty">{c.emptyFilter}</p>
      ) : (
        <ul className="multi-repo-picker__list" role="list">
          {filteredRepos.map((repo) => {
            const name = repoDisplayName(repo);
            const checked = selectedSet.has(repo.path);
            const dirty = repoDirtyCount(repo);
            const isSub = repoIsSubmodule(repo);
            const branch = repo.defaultBranch || c.detached;

            return (
              <li key={repo.path} className={`multi-repo-picker__item${checked ? " multi-repo-picker__item--selected" : ""}`}>
                <label className="multi-repo-picker__row">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={disabled}
                    onChange={(event) => toggleRepo(repo.path, event.currentTarget.checked)}
                  />
                  <span className="multi-repo-picker__info">
                    <span className="multi-repo-picker__row-top">
                      <strong className="multi-repo-picker__name">{name}</strong>
                      <span className="multi-repo-picker__badges">
                        <span className="multi-repo-picker__branch">{branch}</span>
                        {isSub ? (
                          <span className="multi-repo-picker__badge multi-repo-picker__badge--submodule">
                            {c.submodule}
                          </span>
                        ) : null}
                        {dirty > 0 ? (
                          <span className="multi-repo-picker__badge multi-repo-picker__badge--dirty">
                            {c.dirtyCount(dirty)}
                          </span>
                        ) : null}
                      </span>
                    </span>
                    <small className="multi-repo-picker__path" title={repo.path}>
                      {repo.path}
                    </small>
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
