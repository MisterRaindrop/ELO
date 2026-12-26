import type {
  RemoteDirectoryEntry,
  RemoteGitChange,
} from "../../../../../shared/contracts";
import type { LspDiagnosticItem } from "../../../../../shared/surface-workbench";
import { monaco } from "../monaco-setup";
import {
  GIT_GRAPH_TAB_ID,
  GIT_SORT_MODE_STORAGE_KEY,
  GIT_VIEW_MODE_STORAGE_KEY,
  MAX_PERSISTED_TABS,
  NOISE_NAMES,
  SIDEBAR_VIEW_ID_SET,
  WORKSPACE_SESSION_STORAGE_PREFIX,
  type CodeSurfaceTransfer,
  type CodeViewState,
  type EditorMode,
  type GitChangeTreeDirNode,
  type GitChangeTreeFileNode,
  type GitChangeTreeNode,
  type GitSortMode,
  type GitViewMode,
  type OpenFileTab,
  type OpenTab,
  type PersistedCodeTabSpec,
  type PersistedCodeWorkspaceSession,
  type SidebarPanelView,
} from "./types";

export function readSurfaceTransfer(key: string): Pick<CodeSurfaceTransfer, "time" | "drafts"> | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const transfer = JSON.parse(raw) as CodeSurfaceTransfer;
    if (!Number.isFinite(transfer.time) || !Array.isArray(transfer.drafts)) return null;
    window.localStorage.removeItem(key);
    return {
      time: transfer.time,
      drafts: transfer.drafts.filter(
        (draft) =>
          draft &&
          typeof draft.path === "string" &&
          typeof draft.content === "string" &&
          typeof draft.savedContent === "string",
      ),
    };
  } catch {
    return null;
  }
}

export function normalizePath(value: string): string {
  const trimmed = value.trim().replace(/\/+$/u, "");
  return trimmed || "/";
}

export function getBaseName(filePath: string): string {
  const parts = filePath.replace(/\/+$/u, "").split("/");
  return parts[parts.length - 1] || filePath;
}

export function getRelativePath(absPath: string, rootPath?: string): string {
  if (!rootPath) return absPath;
  const normRoot = normalizePath(rootPath);
  const normAbs = normalizePath(absPath);
  if (normAbs === normRoot) return getBaseName(normAbs);
  if (normRoot === "/") return normAbs.replace(/^\//u, "");
  if (normAbs.startsWith(`${normRoot}/`)) {
    return normAbs.slice(normRoot.length + 1);
  }
  return absPath;
}

export function joinPosix(base: string, rel: string): string {
  if (rel.startsWith("/")) return rel;
  const normBase = base.replace(/\/+$/u, "");
  const normRel = rel.replace(/^\/+/u, "");
  return `${normBase}/${normRel}`;
}

export function getBufferKey(tabHostId: string | undefined, filePath: string): string {
  return `${tabHostId ?? "local"}::${normalizePath(filePath)}`;
}

export function makeTabId(
  filePath: string,
  mode: EditorMode,
  revision?: string,
  baseRevision?: string,
  tabHostId?: string,
): string {
  const baseKey = getBufferKey(tabHostId, filePath);
  if (revision && baseRevision) {
    return `${baseKey}@${baseRevision.slice(0, 8)}..${revision.slice(0, 8)}`;
  }
  if (revision) {
    return `${baseKey}@${revision.slice(0, 10)}`;
  }
  if (mode === "diff") {
    return `${baseKey}::working-tree`;
  }
  return baseKey;
}

// Monaco normalizes mixed line endings and normally omits a BOM when returning a string.
export const diskSnapshots = new WeakMap<monaco.editor.ITextModel, { version: number; text: string }>();

export function bufferText(model: monaco.editor.ITextModel): string {
  const snapshot = diskSnapshots.get(model);
  return snapshot?.version === model.getVersionId() ? snapshot.text : model.getValue(undefined, true);
}

export function replaceBufferText(model: monaco.editor.ITextModel, text: string): void {
  if (bufferText(model) !== text) model.setValue(text);
  diskSnapshots.set(model, { version: model.getVersionId(), text });
}

export function getSourceModelKey(tab: OpenFileTab): string {
  return tab.revision ? tab.id : getBufferKey(tab.hostId, tab.path);
}

export function isFileTab(tab: OpenTab | null | undefined): tab is OpenFileTab {
  return Boolean(tab && tab.kind === "file");
}

const directoryNames = new Intl.Collator(undefined, { sensitivity: "base" });

export function sortDirectoryEntries(entries: RemoteDirectoryEntry[]): RemoteDirectoryEntry[] {
  return entries
    .filter((entry) => !NOISE_NAMES.has(entry.name))
    .sort((a, b) => {
      const aDir = a.kind === "directory" ? 0 : 1;
      const bDir = b.kind === "directory" ? 0 : 1;
      if (aDir !== bDir) return aDir - bDir;
      const aHidden = a.name.startsWith(".") ? 1 : 0;
      const bHidden = b.name.startsWith(".") ? 1 : 0;
      if (aHidden !== bHidden) return aHidden - bHidden;
      return directoryNames.compare(a.name, b.name);
    });
}

export function getGitBadge(
  change: RemoteGitChange,
  section: "staged" | "unstaged",
): { code: string; tone: "mod" | "add" | "del" | "untracked" } {
  const idx = change.indexStatus.trim();
  const wt = change.worktreeStatus.trim();
  if (idx === "?" || wt === "?") return { code: "?", tone: "untracked" };
  const raw = section === "staged" ? idx : wt || idx;
  if (raw === "D") return { code: "D", tone: "del" };
  if (raw === "A") return { code: "A", tone: "add" };
  if (raw === "R") return { code: "R", tone: "mod" };
  return { code: "M", tone: "mod" };
}

export const GIT_STATUS_SORT_RANK: Record<string, number> = {
  M: 0,
  A: 1,
  R: 2,
  D: 3,
  "?": 4,
};

export function sortGitChanges(
  changes: RemoteGitChange[],
  sortMode: GitSortMode,
  section: "staged" | "unstaged",
): RemoteGitChange[] {
  return changes.slice().sort((a, b) => {
    if (sortMode === "name") {
      const cmpName = getBaseName(a.path).localeCompare(getBaseName(b.path), undefined, {
        sensitivity: "base",
      });
      if (cmpName !== 0) return cmpName;
    } else if (sortMode === "status") {
      const rankA = GIT_STATUS_SORT_RANK[getGitBadge(a, section).code] ?? 9;
      const rankB = GIT_STATUS_SORT_RANK[getGitBadge(b, section).code] ?? 9;
      if (rankA !== rankB) return rankA - rankB;
    }
    return a.path.localeCompare(b.path, undefined, { sensitivity: "base" });
  });
}

export function buildGitChangeTree(
  changes: RemoteGitChange[],
  sortMode: GitSortMode,
  section: "staged" | "unstaged",
): GitChangeTreeNode[] {
  interface MutableDir {
    name: string;
    relPath: string;
    dirs: Map<string, MutableDir>;
    files: GitChangeTreeFileNode[];
  }
  const root: MutableDir = { name: "", relPath: "", dirs: new Map(), files: [] };

  for (const change of changes) {
    const parts = change.path.split("/").filter(Boolean);
    if (parts.length === 0) continue;
    let cur = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i];
      const nextRel = cur.relPath ? `${cur.relPath}/${seg}` : seg;
      let child = cur.dirs.get(seg);
      if (!child) {
        child = { name: seg, relPath: nextRel, dirs: new Map(), files: [] };
        cur.dirs.set(seg, child);
      }
      cur = child;
    }
    cur.files.push({
      kind: "file",
      name: parts[parts.length - 1],
      change,
    });
  }

  const finalize = (dir: MutableDir): GitChangeTreeNode[] => {
    const dirNodes: GitChangeTreeDirNode[] = [];
    for (const sub of dir.dirs.values()) {
      // Compact single-child directory chains (e.g. src/main/surface-workbench)
      let compacted = sub;
      let displayName = sub.name;
      while (compacted.files.length === 0 && compacted.dirs.size === 1) {
        const onlyChild = compacted.dirs.values().next().value as MutableDir;
        displayName = `${displayName}/${onlyChild.name}`;
        compacted = onlyChild;
      }
      const children = finalize(compacted);
      const fileCount = children.reduce(
        (sum, item) => sum + (item.kind === "file" ? 1 : item.fileCount),
        0,
      );
      dirNodes.push({
        kind: "dir",
        name: displayName,
        relPath: compacted.relPath,
        children,
        fileCount,
      });
    }

    dirNodes.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));

    const sortedFiles = sortGitChanges(
      dir.files.map((f) => f.change),
      sortMode,
      section,
    ).map((change) => ({
      kind: "file" as const,
      name: getBaseName(change.path),
      change,
    }));

    return [...dirNodes, ...sortedFiles];
  };

  return finalize(root);
}

export function loadStoredGitViewMode(): GitViewMode {
  try {
    const v = globalThis.window?.localStorage?.getItem(GIT_VIEW_MODE_STORAGE_KEY);
    return v === "tree" ? "tree" : "list";
  } catch {
    return "list";
  }
}

export function loadStoredGitSortMode(): GitSortMode {
  try {
    const v = globalThis.window?.localStorage?.getItem(GIT_SORT_MODE_STORAGE_KEY);
    return v === "name" || v === "status" ? v : "path";
  } catch {
    return "path";
  }
}

export function getWorkspaceSessionStorageKey(
  hostId: string | undefined,
  workspacePath: string,
): string {
  return `${WORKSPACE_SESSION_STORAGE_PREFIX}${hostId ?? "local"}::${normalizePath(workspacePath)}`;
}

export function isPathWithinWorkspaceRoot(dirPath: string, rootPath: string): boolean {
  const normDir = normalizePath(dirPath);
  const normRoot = normalizePath(rootPath);
  if (normDir === normRoot) return true;
  if (normRoot === "/") return normDir.startsWith("/");
  return normDir.startsWith(`${normRoot}/`);
}

export function isValidSidebarPanelView(value: unknown): value is SidebarPanelView {
  return typeof value === "string" && value !== "git-graph" && SIDEBAR_VIEW_ID_SET.has(value);
}

export function loadPersistedWorkspaceSession(
  hostId: string | undefined,
  workspacePath: string,
): PersistedCodeWorkspaceSession | null {
  try {
    const storageKey = getWorkspaceSessionStorageKey(hostId, workspacePath);
    const raw = globalThis.window?.localStorage?.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedCodeWorkspaceSession> | null;
    if (!parsed || typeof parsed !== "object") return null;

    const tabs: PersistedCodeTabSpec[] = [];
    const seenTabKeys = new Set<string>();
    if (Array.isArray(parsed.tabs)) {
      for (const item of parsed.tabs) {
        if (!item || typeof item !== "object") continue;
        if (item.kind === "git-graph") {
          if (seenTabKeys.has(GIT_GRAPH_TAB_ID)) continue;
          seenTabKeys.add(GIT_GRAPH_TAB_ID);
          tabs.push({
            kind: "git-graph",
            repositoryPath: typeof item.repositoryPath === "string" ? item.repositoryPath : undefined,
            selectedHash: typeof item.selectedHash === "string" ? item.selectedHash : undefined,
            compareHash: typeof item.compareHash === "string" ? item.compareHash : undefined,
          });
        } else if (
          item.kind === "commit-review" &&
          typeof item.repositoryPath === "string" &&
          item.repositoryPath.startsWith("/") &&
          typeof item.revision === "string" &&
          /^[0-9a-f]{40}$/iu.test(item.revision) &&
          (item.baseRevision === undefined || /^[0-9a-f]{40}$/iu.test(item.baseRevision))
        ) {
          const key = JSON.stringify(["commit-review", hostId, item.repositoryPath, item.revision, item.baseRevision]);
          if (seenTabKeys.has(key)) continue;
          seenTabKeys.add(key);
          tabs.push({
            kind: "commit-review",
            repositoryPath: item.repositoryPath,
            revision: item.revision,
            baseRevision: item.baseRevision,
            subject: typeof item.subject === "string" ? item.subject : undefined,
            authorName: typeof item.authorName === "string" ? item.authorName : undefined,
            authoredAt: typeof item.authoredAt === "string" ? item.authoredAt : undefined,
          });
        } else if (item.kind === "file" && typeof item.path === "string" && item.path.trim()) {
          const normPath = normalizePath(item.path);
          const revision =
            typeof item.revision === "string" && item.revision.trim()
              ? item.revision.trim()
              : undefined;
          const baseRevision =
            typeof item.baseRevision === "string" && item.baseRevision.trim()
              ? item.baseRevision.trim()
              : undefined;
          const mode: EditorMode = revision ? "diff" : item.mode === "diff" ? "diff" : "source";
          const dedupeKey = makeTabId(normPath, mode, revision, baseRevision, hostId);
          if (seenTabKeys.has(dedupeKey)) continue;
          seenTabKeys.add(dedupeKey);
          tabs.push({
            kind: "file",
            path: normPath,
            originalRelativePath: typeof item.originalRelativePath === "string" ? item.originalRelativePath : undefined,
            repositoryPath: typeof item.repositoryPath === "string" ? item.repositoryPath : undefined,
            ...(item.viewState &&
            Number.isInteger(item.viewState.lineNumber) &&
            item.viewState.lineNumber > 0 &&
            Number.isInteger(item.viewState.column) &&
            item.viewState.column > 0 &&
            Number.isFinite(item.viewState.scrollTop) &&
            item.viewState.scrollTop >= 0
              ? { viewState: item.viewState }
              : {}),
            mode,
            ...(revision ? { revision } : {}),
            ...(baseRevision ? { baseRevision } : {}),
          });
        }
        if (tabs.length >= MAX_PERSISTED_TABS) break;
      }
    }

    const activeIndex =
      typeof parsed.activeIndex === "number" &&
      Number.isInteger(parsed.activeIndex) &&
      parsed.activeIndex >= 0 &&
      parsed.activeIndex < tabs.length
        ? parsed.activeIndex
        : tabs.length > 0
          ? 0
          : -1;

    const expandedDirs: string[] = [];
    const seenDirs = new Set<string>();
    if (Array.isArray(parsed.expandedDirs)) {
      for (const dir of parsed.expandedDirs) {
        if (typeof dir !== "string" || !dir.trim()) continue;
        const normDir = normalizePath(dir);
        if (!isPathWithinWorkspaceRoot(normDir, workspacePath)) continue;
        if (seenDirs.has(normDir)) continue;
        seenDirs.add(normDir);
        expandedDirs.push(normDir);
      }
    }

    const sidebarView: SidebarPanelView = isValidSidebarPanelView(parsed.sidebarView)
      ? parsed.sidebarView
      : "files";

    return { tabs, activeIndex, expandedDirs, sidebarView };
  } catch {
    return null;
  }
}

export function persistedCodeTab(tab: OpenTab, views: Map<string, CodeViewState>): PersistedCodeTabSpec {
  if (tab.kind === "git-graph") {
    return {
      kind: "git-graph",
      repositoryPath: tab.repositoryPath,
      selectedHash: tab.selectedHash,
      compareHash: tab.compareHash,
    };
  }
  if (tab.kind === "commit-review") {
    return {
      kind: "commit-review",
      repositoryPath: tab.repositoryPath,
      revision: tab.revision,
      baseRevision: tab.baseRevision,
      subject: tab.subject,
      authorName: tab.authorName,
      authoredAt: tab.authoredAt,
    };
  }
  return {
    kind: "file",
    repositoryPath: tab.repositoryPath,
    originalRelativePath: tab.originalRelativePath,
    path: normalizePath(tab.path),
    viewState: views.get(tab.id),
    mode: tab.mode,
    ...(tab.revision ? { revision: tab.revision } : {}),
    ...(tab.baseRevision ? { baseRevision: tab.baseRevision } : {}),
  };
}

export function savePersistedWorkspaceSession(
  hostId: string | undefined,
  workspacePath: string | undefined,
  tabs: OpenTab[],
  activeTabId: string | null,
  expandedDirs: Record<string, boolean>,
  sidebarView: SidebarPanelView,
  views: Map<string, CodeViewState>,
): void {
  if (!workspacePath) return;
  try {
    const expectedHost = hostId ?? "local";
    const scopedTabs = tabs.filter((tab) => {
      if (tab.kind === "git-graph") return true;
      return (tab.hostId ?? "local") === expectedHost;
    });

    let limitedTabs = scopedTabs;
    if (scopedTabs.length > MAX_PERSISTED_TABS) {
      const fullActiveIdx = activeTabId
        ? scopedTabs.findIndex((tab) => tab.id === activeTabId)
        : -1;
      if (fullActiveIdx >= MAX_PERSISTED_TABS) {
        limitedTabs = [...scopedTabs.slice(0, MAX_PERSISTED_TABS - 1), scopedTabs[fullActiveIdx]];
      } else {
        limitedTabs = scopedTabs.slice(0, MAX_PERSISTED_TABS);
      }
    }

    const serializedTabs = limitedTabs.map(tab => persistedCodeTab(tab, views));

    const activeIndex = activeTabId
      ? limitedTabs.findIndex((tab) => tab.id === activeTabId)
      : -1;

    const expandedList: string[] = [];
    const seenDirs = new Set<string>();
    for (const [dir, isOpen] of Object.entries(expandedDirs)) {
      if (!isOpen) continue;
      const normDir = normalizePath(dir);
      if (!isPathWithinWorkspaceRoot(normDir, workspacePath)) continue;
      if (seenDirs.has(normDir)) continue;
      seenDirs.add(normDir);
      expandedList.push(normDir);
    }

    const session: PersistedCodeWorkspaceSession = {
      tabs: serializedTabs,
      activeIndex,
      expandedDirs: expandedList,
      sidebarView,
    };

    const storageKey = getWorkspaceSessionStorageKey(hostId, workspacePath);
    globalThis.window?.localStorage?.setItem(storageKey, JSON.stringify(session));
  } catch {
    // ignore storage quota / serialization errors
  }
}

export function fuzzyScore(query: string, candidate: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const c = candidate.toLowerCase();
  const base = getBaseName(candidate).toLowerCase();
  if (base === q) return 1000;
  if (base.startsWith(q)) return 600 - base.length;
  const baseIdx = base.indexOf(q);
  if (baseIdx >= 0) return 400 - baseIdx * 2 - base.length * 0.2;
  const fullIdx = c.indexOf(q);
  if (fullIdx >= 0) return 250 - fullIdx * 0.5;
  let qi = 0;
  let score = 0;
  let streak = 0;
  for (let i = 0; i < c.length && qi < q.length; i += 1) {
    if (c[i] === q[qi]) {
      qi += 1;
      streak += 1;
      score += 5 + streak * 3;
      if (i === 0 || c[i - 1] === "/" || c[i - 1] === "." || c[i - 1] === "-" || c[i - 1] === "_") {
        score += 8;
      }
    } else {
      streak = 0;
    }
  }
  return qi === q.length ? score - c.length * 0.1 : -1;
}

export function parentDirectory(path: string): string {
  return path.slice(0, path.lastIndexOf("/")) || "/";
}

export function splitGlobs(patterns: string): string[] {
  return patterns.split(",").map((value) => value.trim()).filter(Boolean);
}

export function serverLanguageFor(language: string): string {
  if (["c", "objective-c", "objective-cpp", "cuda-cpp"].includes(language)) return "cpp";
  if (["javascript", "javascriptreact", "typescriptreact"].includes(language)) return "typescript";
  return language;
}

export function lspCompletionKind(kind?: number) {
  const k = monaco.languages.CompletionItemKind;
  return [
    k.Text, k.Text, k.Method, k.Function, k.Constructor, k.Field, k.Variable, k.Class, k.Interface,
    k.Module, k.Property, k.Unit, k.Value, k.Enum, k.Keyword, k.Snippet, k.Color, k.File, k.Reference,
    k.Folder, k.EnumMember, k.Constant, k.Struct, k.Event, k.Operator, k.TypeParameter,
  ][kind ?? 1] ?? k.Text;
}

export function editorRange(range: { startLine: number; startColumn: number; endLine: number; endColumn: number }) {
  return new monaco.Range(range.startLine, range.startColumn, range.endLine, range.endColumn);
}

export function applyDiagnostics(model: monaco.editor.ITextModel, items: LspDiagnosticItem[]) {
  const severity = {
    error: monaco.MarkerSeverity.Error,
    warning: monaco.MarkerSeverity.Warning,
    info: monaco.MarkerSeverity.Info,
    hint: monaco.MarkerSeverity.Hint,
  };
  monaco.editor.setModelMarkers(
    model,
    "moshi-lsp",
    items.map((item) => ({
      startLineNumber: item.startLine,
      startColumn: item.startColumn,
      endLineNumber: item.endLine,
      endColumn: item.endColumn,
      severity: severity[item.severity],
      message: item.message,
      code: item.code,
      source: item.source,
    })),
  );
}

export function extractSymbolAndImport(
  model: monaco.editor.ITextModel,
  position: monaco.Position,
): { symbol: string; importSpecifier?: string } {
  const word = model.getWordAtPosition(position)?.word ?? "";
  const lineText = model.getLineContent(position.lineNumber);

  let importSpecifier: string | undefined;
  const importRegex = /(?:from\s+|import\s+|require\s*\(\s*)["']([^"']+)["']/gu;
  let match: RegExpExecArray | null;
  while ((match = importRegex.exec(lineText)) !== null) {
    const spec = match[1];
    const startCol = match.index + match[0].indexOf(spec) + 1;
    const endCol = startCol + spec.length;
    if (position.column >= startCol - 1 && position.column <= endCol + 1) {
      importSpecifier = spec;
      break;
    }
    if (!importSpecifier && /^\.{1,2}\//u.test(spec)) {
      importSpecifier = spec;
    }
  }

  const include = /^\s*#\s*include\s*[<"]([^>"]+)[>"]/u.exec(lineText);
  const javaImport = /^\s*import\s+(?:static\s+)?([\w.]+)\s*;/u.exec(lineText);
  const pythonFrom = /^\s*from\s+([\w.]+)\s+import\s+/u.exec(lineText);
  const pythonImport = /^\s*import\s+([\w.]+)/u.exec(lineText);
  importSpecifier ??= include?.[1] ?? javaImport?.[1] ?? pythonFrom?.[1] ?? pythonImport?.[1];
  return { symbol: word, importSpecifier };
}

export function isEditableInputElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.closest(".monaco-editor")) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}
