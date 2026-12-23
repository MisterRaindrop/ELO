import { useMemo, useState } from "react";
import type { Language, RemoteGitCommitFile } from "../../../shared/contracts";
import "./CommitFilesTree.css";

interface TreeNode { name: string; path: string; children: Map<string, TreeNode>; file?: RemoteGitCommitFile }
export function buildCommitFilesTree(files: readonly RemoteGitCommitFile[]): TreeNode[] {
  const root: TreeNode = { name: "", path: "", children: new Map() };
  for (const file of files) {
    let node = root;
    const parts = file.path.split("/");
    parts.forEach((part, i) => {
      const key = `${i === parts.length - 1 ? "file" : "dir"}:${part}`;
      let child = node.children.get(key);
      if (!child) {
        child = { name: part, path: parts.slice(0, i + 1).join("/"), children: new Map() };
        node.children.set(key, child);
      }
      node = child;
      if (i === parts.length - 1) node.file = file;
    });
  }
  return [...root.children.values()];
}
export interface CommitFilesTreeProps {
  files: readonly RemoteGitCommitFile[];
  language: Language;
  collapsedDirs?: ReadonlySet<string>;
  onToggleDir?(dirPath: string): void;
  activeFilePath?: string;
  viewedFiles?: ReadonlySet<string>;
  onOpenFile(path: string, originalPath?: string): void;
}
export function CommitFilesTree({ files, language, collapsedDirs, onToggleDir, activeFilePath, viewedFiles, onOpenFile }: CommitFilesTreeProps) {
  const root = useMemo(() => buildCommitFilesTree(files), [files]);
  const [internalCollapsed, setInternalCollapsed] = useState<ReadonlySet<string>>(new Set());
  const collapsed = collapsedDirs ?? internalCollapsed;
  const toggle = (path: string) => {
    onToggleDir?.(path);
    if (collapsedDirs === undefined) setInternalCollapsed(previous => { const next = new Set(previous); if (!next.delete(path)) next.add(path); return next; });
  };
  const render = (nodes: TreeNode[]) => nodes.slice().sort((a, b) => Number(!!a.file) - Number(!!b.file) || a.name.localeCompare(b.name, language, { sensitivity: "base" })).map(original => {
    let node = original;
    const labels = [node.name];
    while (!node.file && node.children.size === 1) {
      const child = [...node.children.values()][0];
      if (child.file) break;
      node = child;
      labels.push(node.name);
    }
    const { file } = node;
    const expanded = !collapsed.has(node.path);
    return <li key={`${file ? "file" : "dir"}:${node.path}`} role="treeitem" aria-expanded={file ? undefined : expanded} aria-selected={file ? activeFilePath === file.path : undefined}>
      <button type="button" className={`commit-files-tree__row${file && activeFilePath === file.path ? " is-active" : ""}`}
        title={file ? (file.originalPath ? `${file.originalPath} → ${file.path}` : file.path) : node.path}
        onClick={() => file ? onOpenFile(file.path, file.originalPath) : toggle(node.path)}>
        <span aria-hidden="true" className="commit-files-tree__icon">
          {!file && <span>{expanded ? "▾" : "▸"}</span>}
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2">
            {file ? <path d="M4 1.5h5l3 3v10H4z M9 1.5v3h3 M6 8h4 M6 10.5h4" />
              : expanded ? <path d="M1.5 12.5v-9h5l1.5 2h6v2 M1.5 12.5l2-5h11l-2 5z" />
                : <path d="M1.5 12.5v-9h5l1.5 2h6v7z" />}
          </svg>
        </span>
        {file && <span className={`commit-files-tree__status commit-files-tree__status--${file.status[0]}`}>{file.status[0]}</span>}
        <span className="commit-files-tree__name">{labels.join(" / ")}</span>
        {file?.originalPath && <small className="commit-files-tree__rename">← {file.originalPath}</small>}
        {file && <FileDiffStats file={file} language={language} />}
        {file && viewedFiles?.has(file.path) && <span aria-label={language === "zh-CN" ? "已审阅" : "Viewed"}>✓</span>}
      </button>
      {!file && expanded && <ul role="group">{render([...node.children.values()])}</ul>}
    </li>;
  });
  return <ul className="commit-files-tree" role="tree" aria-label={language === "zh-CN" ? "变更文件" : "Changed files"}
    onKeyDown={event => {
      const target = event.target;
      if (!(target instanceof HTMLButtonElement)) return;
      const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button"));
      const index = buttons.indexOf(target);
      if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
        event.preventDefault();
        buttons[event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : Math.max(0, Math.min(buttons.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)))]?.focus();
      }
      const item = target.closest('[role="treeitem"]');
      const expanded = item?.getAttribute("aria-expanded");
      if ((event.key === "ArrowRight" && expanded === "false") || (event.key === "ArrowLeft" && expanded === "true")) { event.preventDefault(); target.click(); }
    }}>{render(root)}</ul>;
}
export function FileDiffStats({ file, language }: { file: RemoteGitCommitFile; language: Language }) {
  if (file.isBinary) return <small className="commit-files-tree__stats">{language === "zh-CN" ? "二进制" : "Binary"}</small>;
  if (file.additions === undefined && file.deletions === undefined) return null;
  return <small className="commit-files-tree__stats">(<span className="commit-files-tree__add">+{file.additions ?? 0}</span> | <span className="commit-files-tree__del">-{file.deletions ?? 0}</span>)</small>;
}
