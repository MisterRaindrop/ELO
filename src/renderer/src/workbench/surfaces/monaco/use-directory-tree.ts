import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RemoteDirectoryEntry } from "../../../../../shared/contracts";
import { DirectoryRefreshQueue, type DirectoryChange } from "./directory-refresh";
import {
  isPathWithinWorkspaceRoot,
  loadPersistedWorkspaceSession,
  normalizePath,
  parentDirectory,
  sortDirectoryEntries,
} from "./helpers";
import type { MonacoCodeSurfaceProps } from "./types";

interface TreeState {
  dirListings: Record<string, RemoteDirectoryEntry[]>;
  loadingDirs: Record<string, boolean>;
  treeErrors: Record<string, string>;
}

const emptyTree: TreeState = { dirListings: {}, loadingDirs: {}, treeErrors: {} };

function applyChanges(previous: TreeState, changes: DirectoryChange[]): TreeState {
  const loadingDirs = { ...previous.loadingDirs };
  let dirListings = previous.dirListings;
  const treeErrors = { ...previous.treeErrors };
  for (const { path, loading, entries, error } of changes) {
    if (loading) loadingDirs[path] = true;
    else delete loadingDirs[path];
    if (entries) {
      if (dirListings === previous.dirListings) dirListings = { ...previous.dirListings };
      dirListings[path] = entries;
      // A successful watch refresh can also recover a failed folder. Keep
      // other folders' retry controls, even when they share this paint.
      delete treeErrors[path];
    } else if (error != null) {
      treeErrors[path] = error || "Directory read failed";
    }
  }
  return { dirListings, loadingDirs, treeErrors };
}

// Keep descendants' expansion state when their parent closes, but skip hidden subtrees on watch and restore.
function visibleExpanded(root: string | undefined, expanded: Record<string, boolean>): Set<string> {
  const dirs = new Set<string>();
  if (!root) return dirs;
  dirs.add(root);
  for (const [dir, open] of Object.entries(expanded)) {
    if (!open || dir === root) continue;
    let parent = parentDirectory(dir);
    while (parent !== root && parent !== "/" && expanded[parent]) parent = parentDirectory(parent);
    if (parent === root) dirs.add(dir);
  }
  return dirs;
}

export function useDirectoryTree(
  hostId: string | undefined,
  workspacePath: string | undefined,
  read: MonacoCodeSurfaceProps["onReadRemoteDirectory"],
) {
  const root = workspacePath ? normalizePath(workspacePath) : undefined;
  const scope = useMemo(() => {
    const saved = root ? loadPersistedWorkspaceSession(hostId, root) : null;
    const expanded: Record<string, boolean> = {};
    if (root) {
      expanded[root] = true;
      for (const path of saved?.expandedDirs ?? []) {
        if (isPathWithinWorkspaceRoot(path, root)) expanded[normalizePath(path)] = true;
      }
    }
    return { root, saved, expanded };
  }, [hostId, root]);

  const [tree, setTree] = useState({ scope, ...emptyTree });
  const [expandedDirs, setExpandedDirs] = useState(scope.expanded);
  const expandedDirsRef = useRef(expandedDirs);
  const readRef = useRef(read);
  const active = useRef<{ scope: typeof scope; queue: DirectoryRefreshQueue } | null>(null);

  useLayoutEffect(() => {
    readRef.current = read;
    expandedDirsRef.current = expandedDirs;
  }, [read, expandedDirs]);

  useLayoutEffect(() => {
    const queue = new DirectoryRefreshQueue(
      (path, signal) => readRef.current(path, signal),
      changes => {
        for (const change of changes) {
          if (change.entries) change.entries = sortDirectoryEntries(change.entries);
        }
        setTree(previous => previous.scope === scope ? { scope, ...applyChanges(previous, changes) } : previous);
      },
    );
    active.current = { scope, queue };
    setTree(previous => previous.scope === scope ? previous : { scope, ...emptyTree });
    setExpandedDirs(scope.expanded);
    for (const path of visibleExpanded(scope.root, scope.expanded)) void queue.refresh(path, path !== scope.root);
    return () => {
      active.current = null;
      queue.dispose();
    };
  }, [scope]);

  const loadDirectory = useCallback((path: string, options?: { silent?: boolean }) => {
    const current = active.current;
    if (current?.scope !== scope || !scope.root || !isPathWithinWorkspaceRoot(path, scope.root)) {
      return Promise.resolve(false);
    }
    return current.queue.refresh(normalizePath(path), options?.silent);
  }, [scope]);

  const visibleDirectories = useCallback(
    () => visibleExpanded(scope.root, expandedDirsRef.current), [scope],
  );

  const toggleFolder = useCallback((path: string) => {
    const dir = normalizePath(path);
    const opening = !expandedDirsRef.current[dir];
    const next = { ...expandedDirsRef.current, [dir]: opening };
    expandedDirsRef.current = next;
    setExpandedDirs(next);
    if (!opening) {
      active.current?.queue.cancelSubtree(dir);
      return;
    }
    void loadDirectory(dir);
    for (const child of visibleDirectories()) {
      if (child.startsWith(dir + "/")) void loadDirectory(child, { silent: true });
    }
  }, [loadDirectory, visibleDirectories]);

  const collapseAll = useCallback(() => {
    if (!scope.root) return;
    active.current?.queue.cancelSubtree(scope.root, false);
    expandedDirsRef.current = { [scope.root]: true };
    setExpandedDirs(expandedDirsRef.current);
  }, [scope]);

  return {
    ...(tree.scope === scope ? tree : emptyTree), saved: scope.saved, expandedDirs, setExpandedDirs, expandedDirsRef,
    visibleDirectories, loadDirectory, toggleFolder, collapseAll,
  };
}
