import { useCallback, useLayoutEffect, useMemo, useRef, useState, type JSX, type KeyboardEvent } from "react";
import type { RemoteDirectoryEntry } from "../../../../../shared/contracts";
import { normalizePath } from "./helpers";

interface TreeProps {
  root: string;
  dirListings: Record<string, RemoteDirectoryEntry[]>;
  expandedDirs: Record<string, boolean>;
  loadingDirs: Record<string, boolean>;
  treeErrors: Record<string, string>;
  emptyLabel: string;
  locatePath?: string;
  onLocate(path: string | undefined): void;
  renderRow(entry: RemoteDirectoryEntry, path: string, depth: number): JSX.Element;
  renderError(path: string, reason: string): JSX.Element;
}

interface Row {
  path: string;
  depth: number;
  top: number;
  entry?: RemoteDirectoryEntry;
  error?: string;
}

const rowHeight = 23;
const errorHeight = 4 * rowHeight;
const overscan = 10;
const fallbackHeight = 640;

function flattenTree({ root, dirListings, expandedDirs, loadingDirs, treeErrors }:
  Pick<TreeProps, "root" | "dirListings" | "expandedDirs" | "loadingDirs" | "treeErrors">) {
  const rows: Row[] = [];
  let height = 0;
  if (treeErrors[root]) {
    rows.push({ path: root, depth: 0, top: 0, error: treeErrors[root] });
    return { rows, height: errorHeight };
  }
  const stack = [{ entries: dirListings[root] ?? [], cursor: 0 }];
  const visited = new Set([root]);
  while (stack.length) {
    const depth = stack.length - 1;
    const level = stack[depth];
    const entry = level.entries[level.cursor++];
    if (!entry) {
      stack.pop();
      continue;
    }
    const path = normalizePath(entry.path);
    rows.push({ entry, path, depth, top: height });
    height += rowHeight;
    if (entry.kind !== "directory" || !expandedDirs[path] || visited.has(path)) continue;
    visited.add(path);
    const children = dirListings[path];
    if (treeErrors[path]) {
      rows.push({ path, depth, top: height, error: treeErrors[path] });
      height += errorHeight;
    } else if (children?.length) stack.push({ entries: children, cursor: 0 });
    else if (children && !loadingDirs[path]) {
      rows.push({ path, depth, top: height });
      height += rowHeight;
    }
  }
  return { rows, height };
}

// A failed subtree occupies more than one line. Use its actual offset for
// windowing and keyboard jumps without scanning all rows on every scroll.
function rowAt(rows: Row[], top: number): number {
  let low = 0, high = rows.length;
  while (low + 1 < high) {
    const mid = (low + high) >>> 1;
    if (rows[mid].top <= top) low = mid;
    else high = mid;
  }
  return low;
}

/** Keep scroll updates local to the explorer, even while a large Monaco editor is mounted. */
export function ExplorerTree({
  root, dirListings, expandedDirs, loadingDirs, treeErrors, emptyLabel, locatePath, onLocate, renderRow, renderError,
}: TreeProps): JSX.Element {
  const tree = useRef<HTMLDivElement>(null);
  const { rows, height: totalHeight } = useMemo(() => flattenTree({ root, dirListings, expandedDirs, loadingDirs, treeErrors }),
    [root, dirListings, expandedDirs, loadingDirs, treeErrors]);
  const [viewport, setViewport] = useState({ top: 0, height: fallbackHeight });
  const sync = useCallback(() => {
    const node = tree.current;
    if (!node) return;
    const height = node.clientHeight || fallbackHeight;
    const top = Math.floor(node.scrollTop / rowHeight);
    setViewport(previous => previous.top === top && previous.height === height ? previous : { top, height });
  }, []);
  const windowed = rows.length > 128;
  const count = Math.ceil(viewport.height / rowHeight) + 1;
  const topRow = totalHeight === rows.length * rowHeight ? viewport.top : rowAt(rows, viewport.top * rowHeight);
  const first = windowed ? Math.max(0, Math.min(topRow, rows.length - count) - overscan) : 0;
  const end = windowed ? Math.min(rows.length, first + count + overscan * 2) : rows.length;

  useLayoutEffect(() => {
    if (!windowed || !tree.current) return;
    sync();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(sync) : undefined;
    observer?.observe(tree.current);
    window.addEventListener("resize", sync);
    return () => { observer?.disconnect(); window.removeEventListener("resize", sync); };
  }, [windowed, sync]);

  useLayoutEffect(() => {
    const node = tree.current;
    if (!node || !locatePath) return;
    const index = rows.findIndex(row => row.entry && row.path === locatePath);
    if (index < 0) return;
    const top = rows[index].top;
    const height = node.clientHeight || fallbackHeight;
    if (top < node.scrollTop) node.scrollTop = top;
    else if (top + rowHeight + 3 > node.scrollTop + height) node.scrollTop = top + rowHeight + 3 - height;
    if (index < first || index >= end) {
      sync();
      return;
    }
    const button = Array.from(node.querySelectorAll<HTMLButtonElement>("[data-entry]"))
      .find(candidate => candidate.dataset.entry === locatePath);
    if (button) {
      button.focus({ preventScroll: true });
      onLocate(undefined);
    }
  }, [rows, locatePath, onLocate, first, end, sync]);

  const navigate = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const key = event.key;
    if (key !== "ArrowDown" && key !== "ArrowUp" && key !== "Home" && key !== "End" && key !== "Tab") return;
    const path = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-entry]")?.dataset.entry;
    if (!path) return;
    const current = rows.findIndex(row => row.entry && row.path === path);
    const step = key === "ArrowUp" || key === "End" || (key === "Tab" && event.shiftKey) ? -1 : 1;
    let next = key === "Home" ? 0 : key === "End" ? rows.length - 1 : current + step;
    while (rows[next] && !rows[next].entry) next += step;
    if (!rows[next] || (key === "Tab" && next >= first && next < end)) return;
    event.preventDefault();
    onLocate(rows[next].path);
  };

  return (
    <div className="monaco-code__tree" ref={tree} onScroll={windowed ? sync : undefined} onKeyDown={navigate}>
      {first > 0 && <div aria-hidden="true" style={{ height: rows[first].top }} />}
      {rows.slice(first, end).map(({ entry, path, depth, error }) => entry ? renderRow(entry, path, depth) : error ? (
        <div key={path + "::__error"} className="monaco-code__drawer-empty monaco-code__tree-error"
          role="alert" style={{ height: errorHeight }}>
          {renderError(path, error)}
        </div>
      ) : (
        <div key={path + "::__empty"} className="monaco-code__tree-empty" style={{ paddingLeft: 28 + depth * 14 }}>
          {emptyLabel}
        </div>
      ))}
      {end < rows.length && <div aria-hidden="true" style={{ height: totalHeight - rows[end].top }} />}
    </div>
  );
}
