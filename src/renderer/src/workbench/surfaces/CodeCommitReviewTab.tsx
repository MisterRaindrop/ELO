import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ipcChannels, type Language, type RemoteGitCommitContent, type RemoteGitCommitFile, type RemoteGitDiff } from "../../../../shared/contracts";
import { surfaceWorkbenchChannels as ch } from "../../../../shared/surface-workbench";
import { CommitFilesTree, FileDiffStats } from "../CommitFilesTree";
import { parseReviewDiff, splitReviewDiff, type ReviewDiffLine, type SplitDiffLine } from "./commit-review-diff";
import { PageFailure, PageSkeleton } from "../../app/PageBoundary";
import "./CodeCommitReviewTab.css";

export interface CommitReviewRequest {
  revision: string;
  baseRevision?: string;
  subject?: string;
  authorName?: string;
  authoredAt?: string;
  files?: RemoteGitCommitFile[];
}
export interface CodeCommitReviewTabProps extends Omit<CommitReviewRequest, "files"> {
  hostId?: string;
  repositoryPath: string;
  initialFiles?: RemoteGitCommitFile[];
  language: Language;
  isActive?: boolean;
  onOpenCommitFile(path: string, revision: string, baseRevision?: string, originalPath?: string): void;
}
interface DiffEntry { loading?: boolean; diff?: RemoteGitDiff; error?: string }
const MAX_CONCURRENT = 3;
const INITIAL_FILES = 8;
const MAX_RENDER_LINES = 6000;
const BLOCK_ROWS = 64;
const OVERSCAN = 400;
type BlockListener = (visible: boolean, height: number) => void;
type ObserveBlock = (block: HTMLElement, listener: BlockListener) => () => void;

export const CodeCommitReviewTab = memo(function CodeCommitReviewTab(props: CodeCommitReviewTabProps) {
  return <CommitReview key={JSON.stringify([props.hostId, props.repositoryPath, props.revision, props.baseRevision])} {...props} />;
});
function CommitReview({ hostId, repositoryPath, revision, baseRevision, subject, authorName, authoredAt, initialFiles, language, isActive = true, onOpenCommitFile }: CodeCommitReviewTabProps) {
  const zh = language === "zh-CN";
  const [files, setFiles] = useState<RemoteGitCommitFile[] | undefined>(initialFiles);
  const [manifestError, setManifestError] = useState<string>();
  const [manifestAttempt, setManifestAttempt] = useState(0);
  const [entries, setEntries] = useState<Record<string, DiffEntry>>({});
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [viewed, setViewed] = useState<ReadonlySet<string>>(new Set());
  const [collapsedDirs, setCollapsedDirs] = useState<ReadonlySet<string>>(new Set());
  const [activeFile, setActiveFile] = useState<string>();
  const [sidebar, setSidebar] = useState(true);
  const [mode, setMode] = useState<"unified" | "split">("unified");
  const [filter, setFilter] = useState("");
  const [copyState, setCopyState] = useState("");
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [activated, setActivated] = useState(isActive);
  const streamRef = useRef<HTMLDivElement>(null);
  const cards = useRef(new Map<string, HTMLElement>());
  const blocks = useRef(new Map<Element, BlockListener>());
  const viewport = useRef<IntersectionObserver | null>(null);
  const observeBlock = useCallback<ObserveBlock>((block, listener) => {
    blocks.current.set(block, listener);
    viewport.current?.observe(block);
    return () => {
      viewport.current?.unobserve?.(block);
      blocks.current.delete(block);
    };
  }, []);
  const scrollPosition = useRef({ top: 0, left: 0 });
  const alive = useRef(true);
  const queue = useRef<RemoteGitCommitFile[]>([]);
  const requested = useRef(new Set<string>());
  const inFlight = useRef(0);
  const pinnedPath = useRef<string | undefined>(undefined);

  useEffect(() => { if (isActive) setActivated(true); }, [isActive]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; clearTimeout(copyTimer.current); queue.current.forEach(file => requested.current.delete(file.path)); queue.current = []; }; }, []);
  useEffect(() => {
    if (!activated || initialFiles !== undefined) return;
    let current = true;
    setManifestError(undefined);
    const manifest = baseRevision
      ? window.moshi.invoke<RemoteGitCommitFile[]>(ch.gitCompareCommits, { hostId, repositoryPath, fromRevision: baseRevision, toRevision: revision })
      : window.moshi.invoke<RemoteGitCommitContent>(ipcChannels.remoteGitCommitRead, { hostId, repositoryPath, revision }).then(result => result.files);
    void manifest.then(result => { if (current) setFiles(result); }).catch((error: unknown) => { if (current) setManifestError(message(error)); });
    return () => { current = false; };
  }, [hostId, repositoryPath, revision, baseRevision, initialFiles, manifestAttempt, activated]);

  const enqueue = useCallback((file: RemoteGitCommitFile, priority = false, pin = false) => {
    if (!alive.current || file.isBinary) return;
    if (pin) pinnedPath.current = file.path;
    const insert = (item: RemoteGitCommitFile) => {
      if (!priority) queue.current.push(item);
      else queue.current.splice(queue.current[0]?.path === pinnedPath.current && item.path !== pinnedPath.current ? 1 : 0, 0, item);
    };
    if (requested.current.has(file.path)) {
      if (priority) {
        const index = queue.current.findIndex(item => item.path === file.path);
        if (index >= 0) insert(queue.current.splice(index, 1)[0]);
      }
      return;
    }
    requested.current.add(file.path);
    insert(file);
    const pump = () => {
      if (!alive.current) return;
      while (inFlight.current < MAX_CONCURRENT && queue.current.length) {
        const next = queue.current.shift()!;
        if (next.path === pinnedPath.current) pinnedPath.current = undefined;
        inFlight.current++;
        setEntries(previous => ({ ...previous, [next.path]: { loading: true } }));
        void window.moshi.invoke<RemoteGitDiff>(ipcChannels.remoteGitDiffRead, {
          hostId, repositoryPath, path: next.path, revision, baseRevision, originalPath: next.originalPath,
        }).then(diff => {
          if (alive.current) setEntries(previous => ({ ...previous, [next.path]: { diff } }));
        }).catch((error: unknown) => {
          if (alive.current) setEntries(previous => ({ ...previous, [next.path]: { error: message(error) } }));
        }).finally(() => { inFlight.current--; pump(); });
      }
    };
    pump();
  }, [hostId, repositoryPath, revision, baseRevision]);

  const filtered = useMemo(() => files?.filter(file => `${file.path}\n${file.originalPath ?? ""}`.toLocaleLowerCase().includes(filter.toLocaleLowerCase())) ?? [], [files, filter]);
  useEffect(() => { if (activated) filtered.slice(0, INITIAL_FILES).forEach(file => enqueue(file)); }, [filtered, enqueue, activated]);
  useEffect(() => {
    if (!isActive || typeof IntersectionObserver === "undefined") return;
    const fileIndex = new Map(filtered.map((file, index) => [cards.current.get(file.path), index]));
    const observer = new IntersectionObserver(items => {
      const hits: number[] = [];
      for (const item of items) {
        const listener = blocks.current.get(item.target);
        if (listener) {
          listener(item.isIntersecting, item.boundingClientRect.height);
          continue;
        }
        const index = fileIndex.get(item.target as HTMLElement);
        if (item.isIntersecting && index !== undefined) hits.push(index);
      }
      for (const index of hits.sort((a, b) => b - a)) enqueue(filtered[index], true);
    }, { root: streamRef.current, rootMargin: `${OVERSCAN}px` });
    viewport.current = observer;
    cards.current.forEach(card => observer.observe(card));
    blocks.current.forEach((_, block) => observer.observe(block));
    return () => { viewport.current = null; observer.disconnect(); };
  }, [files, filtered, enqueue, isActive]);
  useLayoutEffect(() => {
    if (isActive && streamRef.current) {
      streamRef.current.scrollTop = scrollPosition.current.top;
      streamRef.current.scrollLeft = scrollPosition.current.left;
    }
  }, [isActive]);

  const syncFallbackViewport = useCallback(() => {
    if (!isActive || typeof IntersectionObserver !== "undefined" || !streamRef.current) return;
    const viewport = streamRef.current.getBoundingClientRect();
    if (viewport.height <= 0) return;
    for (const [block, listener] of blocks.current) {
      const rect = block.getBoundingClientRect();
      listener(rect.bottom > viewport.top - OVERSCAN && rect.top < viewport.bottom + OVERSCAN, rect.height);
    }
    const hits = filtered.filter(file => {
      const rect = cards.current.get(file.path)?.getBoundingClientRect();
      return !!rect && rect.bottom > viewport.top && rect.top < viewport.bottom + OVERSCAN;
    });
    for (let index = hits.length - 1; index >= 0; index--) enqueue(hits[index], true);
  }, [isActive, filtered, enqueue]);
  // A tall viewport may never scroll. Also re-evaluate newly mounted blocks
  // after a mode change, a file load or a resize at the same scroll offset.
  useLayoutEffect(syncFallbackViewport, [syncFallbackViewport, entries, mode, collapsed, sidebar]);
  useEffect(() => {
    if (!isActive || typeof IntersectionObserver !== "undefined" || !streamRef.current) return;
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(syncFallbackViewport);
    resize?.observe(streamRef.current);
    window.addEventListener("resize", syncFallbackViewport);
    return () => { resize?.disconnect(); window.removeEventListener("resize", syncFallbackViewport); };
  }, [isActive, syncFallbackViewport]);

  const toggle = (path: string) => setCollapsed(previous => toggled(previous, path));
  const openFile = useCallback((file: RemoteGitCommitFile) => {
    onOpenCommitFile(file.path, revision, baseRevision, file.originalPath);
  }, [onOpenCommitFile, revision, baseRevision]);
  const totals = (files ?? []).reduce((sum, file) => ({ additions: sum.additions + (file.additions ?? 0), deletions: sum.deletions + (file.deletions ?? 0) }), { additions: 0, deletions: 0 });
  const badge = baseRevision ? `${baseRevision.slice(0, 8)}..${revision.slice(0, 8)}` : revision.slice(0, 8);
  const copy = async () => {
    try {
      const value = baseRevision ? `${baseRevision}..${revision}` : revision;
      try { await navigator.clipboard.writeText(value); } catch { await window.moshi.invoke(ipcChannels.clipboardWriteText, { text: value }); }
      if (alive.current) setCopyState(zh ? "已复制" : "Copied");
    } catch (error) { if (alive.current) setCopyState(message(error)); }
    if (alive.current) {
      clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopyState(""), 1800);
    }
  };
  return <div className="code-commit-review">
    <header className="code-commit-review__toolbar">
      <div className="code-commit-review__summary"><code title={baseRevision ? `${baseRevision}..${revision}` : revision}>{badge}</code>
        <button type="button" aria-label={zh ? "复制 Hash" : "Copy hash"} title={copyState || (zh ? "复制完整 Hash" : "Copy full hash")} onClick={() => void copy()}>⧉</button>
        <strong title={subject}>{subject}</strong><span>{authorName}</span>{authoredAt && <time dateTime={authoredAt}>{new Date(authoredAt).toLocaleString(language)}</time>}
      </div>
      <div className="code-commit-review__controls">
        <span>{files?.length ?? 0} {zh ? "个文件" : "files"}</span>
        <span className="commit-files-tree__add">+{totals.additions}</span><span className="commit-files-tree__del">-{totals.deletions}</span>
        <span role="status">{viewed.size} / {files?.length ?? 0} {zh ? "已审阅" : "viewed"}</span>
        <button type="button" aria-pressed={sidebar} onClick={() => setSidebar(value => !value)}>{zh ? "文件树" : "File tree"}</button>
        <button type="button" aria-pressed={mode === "unified"} onClick={() => setMode("unified")}>{zh ? "统一" : "Unified"}</button>
        <button type="button" aria-pressed={mode === "split"} onClick={() => setMode("split")}>{zh ? "分栏" : "Split"}</button>
        <button type="button" onClick={() => setCollapsed(new Set())}>{zh ? "全部展开" : "Expand All"}</button>
        <button type="button" onClick={() => setCollapsed(new Set(files?.map(file => file.path)))}>{zh ? "全部折叠" : "Collapse All"}</button>
        <input type="search" aria-label={zh ? "筛选文件" : "Filter files"} placeholder={zh ? "筛选文件路径…" : "Filter file paths…"} value={filter} onChange={event => setFilter(event.target.value)} />
      </div>
    </header>
    {manifestError && <PageFailure language={language} label="Diff" error={manifestError} retry={() => setManifestAttempt(value => value + 1)} />}
    {files === undefined && !manifestError && <PageSkeleton language={language} label="Diff" />}
    <div className="code-commit-review__body">
      {sidebar && <aside className="code-commit-review__sidebar" aria-label={zh ? "文件树" : "File tree"}>
        <CommitFilesTree files={filtered} language={language} collapsedDirs={collapsedDirs} onToggleDir={path => setCollapsedDirs(previous => toggled(previous, path))}
          activeFilePath={activeFile} viewedFiles={viewed} onOpenFile={path => {
            const file = files?.find(file => file.path === path);
            setActiveFile(path);
            setCollapsed(previous => { const next = new Set(previous); next.delete(path); return next; });
            if (file) enqueue(file, true, true);
            cards.current.get(path)?.scrollIntoView?.({ block: "start", behavior: "auto" });
          }} />
      </aside>}
      <div className="code-commit-review__stream" ref={streamRef} onScroll={event => {
        if (!isActive) return;
        scrollPosition.current = { top: event.currentTarget.scrollTop, left: event.currentTarget.scrollLeft };
        syncFallbackViewport();
      }}>
        {files !== undefined && !filtered.length && <p>{zh ? "没有匹配的文件变更" : "No matching file changes"}</p>}
        {filtered.map(file => {
          const closed = collapsed.has(file.path);
          const entry = entries[file.path];
          return <section key={file.path} className="code-commit-review__card" aria-label={file.path}
            ref={node => { if (node) cards.current.set(file.path, node); else cards.current.delete(file.path); }}>
            <header className="code-commit-review__file-header">
              <button type="button" aria-expanded={!closed} aria-label={`${zh ? "展开或折叠" : "Toggle"} ${file.path}`} onClick={() => { toggle(file.path); if (closed) enqueue(file, true); }}>{closed ? "▸" : "▾"}</button>
              <span className={`commit-files-tree__status commit-files-tree__status--${file.status[0]}`}>{file.status[0]}</span>
              <strong title={file.originalPath ? `${file.originalPath} → ${file.path}` : file.path}>{file.originalPath ? `${file.originalPath} → ` : ""}{file.path}</strong>
              <FileDiffStats file={file} language={language} />
              <label><input type="checkbox" checked={viewed.has(file.path)} onChange={event => {
                const checked = event.target.checked;
                setViewed(previous => { const next = new Set(previous); checked ? next.add(file.path) : next.delete(file.path); return next; });
                setCollapsed(previous => { const next = new Set(previous); checked ? next.add(file.path) : next.delete(file.path); return next; });
                if (!checked) enqueue(file, true);
              }} />{zh ? "已审阅" : "Viewed"}</label>
              <button type="button" onClick={() => openFile(file)}>{zh ? "单独打开" : "Open Diff"}</button>
            </header>
            {!closed && <div className="code-commit-review__file-body">
              {file.isBinary ? <p>{zh ? "二进制文件，无法显示文本差异。" : "Binary file; no text diff available."}</p>
                : entry?.error ? <div role="alert">{entry.error} <button className="code-commit-review__retry-btn" type="button" onClick={() => { requested.current.delete(file.path); enqueue(file, true); }}>{zh ? "重试" : "Retry"}</button></div>
                : entry?.diff ? <ReviewDiff file={file} diff={entry.diff} mode={mode} language={language} onOpen={openFile} observeBlock={observeBlock} />
                : <p>{entry?.loading ? (zh ? "正在加载差异…" : "Loading diff…") : (zh ? "滚动至此处加载差异" : "Scroll here to load diff")}</p>}
            </div>}
          </section>;
        })}
      </div>
    </div>
  </div>;
}
const ReviewDiff = memo(function ReviewDiff({ file, diff, mode, language, onOpen, observeBlock }: {
  file: RemoteGitCommitFile; diff: RemoteGitDiff; mode: "unified" | "split"; language: Language;
  onOpen(file: RemoteGitCommitFile): void; observeBlock: ObserveBlock;
}) {
  const zh = language === "zh-CN";
  const parsed = useMemo(() => parseReviewDiff(diff.content, MAX_RENDER_LINES + 1), [diff.content]);
  const visible = useMemo(() => parsed.slice(0, MAX_RENDER_LINES), [parsed]);
  const split = useMemo(() => mode === "split" ? splitReviewDiff(visible) : [], [mode, visible]);
  const count = mode === "split" ? split.length : visible.length;
  const binary = file.isBinary ?? parsed.some(line => line.kind === "meta" && /^(?:Binary files .+ differ|GIT binary patch)$/u.test(line.text));
  const noText = !parsed.some(line => line.kind === "hunk");
  return <>
    {(diff.truncated || parsed.length > MAX_RENDER_LINES) && <p className="code-commit-review__notice">{zh ? "差异过大，当前仅显示部分内容。" : "Large diff; only part of the content is shown."} <button type="button" onClick={() => onOpen(file)}>{zh ? "单独打开" : "Open Diff"}</button></p>}
    {binary ? <p>{zh ? "二进制文件，无法显示文本差异。" : "Binary file; no text diff available."}</p>
      : noText ? <p>{/^[AD]/u.test(file.status) ? (zh ? "空文件" : "Empty file") : (zh ? "内容未变更（重命名或仅权限更改）" : "No text changes (renamed or mode change only)")}</p>
      : Array.from({ length: Math.ceil(count / BLOCK_ROWS) }, (_, index) =>
        <DiffBlock key={`${mode}-${index}`} start={index * BLOCK_ROWS} count={count}
          visible={visible} split={split} mode={mode} language={language} observeBlock={observeBlock} />)}
  </>;
});

function DiffBlock({ start, count, visible, split, mode, language, observeBlock }: {
  start: number; count: number; visible: ReviewDiffLine[]; split: SplitDiffLine[];
  mode: "unified" | "split"; language: Language; observeBlock: ObserveBlock;
}) {
  const end = Math.min(start + BLOCK_ROWS, count);
  const ref = useRef<HTMLDivElement>(null);
  // Retain observed height, including wrapped split lines and no-newline markers,
  // so that recycling a block above the viewport does not shift the scroll position.
  const [placeholder, setPlaceholder] = useState<number | null>(
    count <= BLOCK_ROWS || (start === 0 && typeof IntersectionObserver === "undefined")
      ? null : (end - start) * 11 * 1.6,
  );
  useLayoutEffect(() => observeBlock(ref.current!, (show, height) => {
    if (show) setPlaceholder(null);
    else if (height > 0) setPlaceholder(height);
  }), [observeBlock]);
  if (placeholder !== null) return <div ref={ref} data-diff-block={start} style={{ height: placeholder }} aria-hidden="true" />;
  return <div ref={ref} data-diff-block={start}>
    <table className={`code-commit-review__diff is-${mode}`} aria-label={language === "zh-CN" ? "文件差异" : "File diff"}>
        {mode === "split" && <colgroup><col className="line-number" /><col /><col className="line-number" /><col /></colgroup>}
        <tbody>
        {mode === "unified" ? visible.slice(start, end).map((line, index) => <tr key={index} className={`is-${line.kind}`}>
          <td className="line-number">{line.oldLine}</td><td className="line-number">{line.newLine}</td>
          <td className="line-prefix">{line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}</td><td><pre>{line.text}</pre>{line.noNewline && <NoNewline language={language} />}</td>
        </tr>) : split.slice(start, end).map((line, index) => line.meta ? <tr key={index} className={`is-${line.meta.kind}`}><td colSpan={4}><pre>{line.meta.text}</pre></td></tr>
          : <tr key={index}><td className={`line-number is-${line.left?.kind ?? "empty"}`}>{line.left?.oldLine}</td><td className={`is-${line.left?.kind ?? "empty"}`}><pre>{line.left?.text}</pre>{line.left?.noNewline && <NoNewline language={language} />}</td><td className={`line-number is-${line.right?.kind ?? "empty"}`}>{line.right?.newLine}</td><td className={`is-${line.right?.kind ?? "empty"}`}><pre>{line.right?.text}</pre>{line.right?.noNewline && <NoNewline language={language} />}</td></tr>)}
      </tbody></table>
  </div>;
}
function NoNewline({ language }: { language: Language }) {
  return <small className="code-commit-review__no-newline">{language === "zh-CN" ? "行尾无换行符" : "No newline at end of file"}</small>;
}
function toggled(previous: ReadonlySet<string>, path: string): ReadonlySet<string> { const next = new Set(previous); if (!next.delete(path)) next.add(path); return next; }
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
