import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import type { Language } from "../../../shared/contracts";
import { overlayRoot } from "../overlay-root";
import { MarkdownAssetCache } from "./asset-cache";
import {
  MarkdownDocumentController, workbenchMarkdownClient,
  type MarkdownDocumentClient, type MarkdownMode, type MarkdownTransfer,
} from "./document-controller";
import type { Heading } from "./headings";
import { previewField, setContext } from "./live-preview/decorations";
import { createMarkdownEditor, find, refreshDocument, restoreLine, toggleMode, topLine } from "./live-preview/editor";
import { MarkdownOutline } from "./MarkdownOutline";
import { resolveLink, type DocumentLink } from "./live-preview/links";
import type { ReadingStats } from "./reading-stats";
import "./markdown-theme.css";
import "./markdown-document.css";

export type MarkdownFlush = (() => MarkdownTransfer) & {
  busy(): boolean;
  save(): Promise<boolean>;
};
export interface MarkdownDocumentViewProps {
  hostId: string;
  filePath: string;
  workspaceRoot?: string;
  language: Language;
  colorScheme: "light" | "dark";
  active?: boolean;
  targetLine?: number;
  targetHeading?: string;
  onOpenDocument?(target: DocumentLink): void;
  onOpenExternal?(url: string): void | Promise<void>;
  targetNonce?: number;
  client?: MarkdownDocumentClient;
  initialTransfer?: MarkdownTransfer;
  transferring?: boolean;
  standalone?: { hostName: string; onReturn(): void };
  onRegisterFlushState?(flush: MarkdownFlush | null): void;
  onRequestPopout?(state: MarkdownTransfer): void;
  onDirtyChange?(dirty: boolean): void;
}

const paths = {
  outline: "M3 4h18v16H3z M10 4v16 M5.5 8h2 M5.5 12h2",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0 M15 15l6 6",
  reload: "M20 10a8 8 0 1 0-1 7 M20 4v6h-6",
  save: "M4 4h12l4 4v12H4z M8 4v6h7V4 M8 20v-6h8v6",
  popout: "M10 5H4v15h15v-6 M14 4h6v6 M20 4L10 14",
  close: "M6 6l12 12M18 6L6 18",
  auto: "M4 9a8.3 8.3 0 1 1 0 6M4 4v5h5m0 3 2.3 2.3L16 9.6",
  live: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Zm13 0a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
  source: "m7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16",
};

function Tool({ icon, label, action, pressed, disabled, text }: {
  icon: keyof typeof paths; label: string; action(): void; pressed?: boolean; disabled?: boolean; text?: string;
}) {
  return <button type="button" data-md-tool={icon} aria-label={label}
    title={icon === "popout" ? label + " (⌥⌘O / Ctrl+Alt+O)" : text ? label + " (⌘/)" : label}
    aria-keyshortcuts={icon === "popout" ? "Meta+Alt+O Control+Alt+O" : undefined}
    aria-pressed={pressed} disabled={disabled}
    onMouseDown={e => e.preventDefault()} onClick={action}>
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[icon]} /></svg>
    {text && <span>{text}</span>}
  </button>;
}

function ReadingBadge({ stats, language }: { stats: ReadingStats; language: Language }) {
  const [detail, setDetail] = useState(false);
  const en = language === "en";
  const format = (n: number) => n.toLocaleString(en ? "en-US" : "zh-CN");
  const unit = (n: number, label: string) => format(n) + " " + label + (n === 1 ? "" : "s");
  const summary = en ? `${unit(stats.words, "word")} · ${stats.minutes} min read` : `${format(stats.words)} 字 · 约 ${stats.minutes} 分钟`;
  const counts = en ? `${unit(stats.lines, "line")} · ${unit(stats.characters, "character")}` : `${format(stats.lines)} 行 · ${format(stats.characters)} 字符`;
  return <button className="md-reading" type="button" onClick={() => setDetail(!detail)} aria-pressed={detail}
    onMouseDown={event => event.preventDefault()} title={detail ? summary : counts}>
    {detail ? counts : summary}
  </button>;
}

export function MarkdownDocumentView(props: MarkdownDocumentViewProps) {
  return <DocumentSession key={JSON.stringify([props.hostId, props.filePath])} {...props} />;
}

function DocumentSession({
  hostId, filePath, language, workspaceRoot, colorScheme, active = true, targetLine, targetHeading, targetNonce, onOpenDocument, onOpenExternal,
  client = workbenchMarkdownClient, initialTransfer, transferring, standalone, onRegisterFlushState, onRequestPopout, onDirtyChange,
}: MarkdownDocumentViewProps) {
  const t = useCallback((zh: string, en: string) => language === "en" ? en : zh, [language]);
  const root = useRef<HTMLDivElement>(null);
  const parent = useRef<HTMLDivElement>(null);
  const editor = useRef<ReturnType<typeof createMarkdownEditor> | null>(null);
  const loadedRevision = useRef(0);
  const scroll = useRef(initialTransfer?.scrollLine ?? 1);
  const viewport = useRef({ scrollTop: initialTransfer?.scrollTop, viewportWidth: initialTransfer?.viewportWidth });
  const [controller] = useState(() => new MarkdownDocumentController(client, { hostId, filePath }, initialTransfer));
  const status = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const [mode, setMode] = useState<MarkdownMode>(initialTransfer?.mode ?? "live");
  const [autoSave, setAutoSave] = useState(false);
  const [stats, setStats] = useState<ReadingStats>();
  const [linkNotice, setLinkNotice] = useState("");
  const followLink = useRef<(href: string) => void>(() => {});
  const [anchor, setAnchor] = useState<{ slug: string }>();
  const [headings, setHeadings] = useState<Heading[]>();
  const [line, setLine] = useState(scroll.current);
  const [wide, setWide] = useState(false);
  const [outline, setOutline] = useState<boolean | undefined>(initialTransfer?.outlineOpen);
  const outlineOpen = outline ?? wide;
  const [expanded, setExpanded] = useState<{ url: string; alt: string }>();
  const [zoom, setZoom] = useState(1);
  const assets = useMemo(() => new MarkdownAssetCache(controller.client, controller.document, workspaceRoot), [controller, workspaceRoot]);
  const context = useMemo(() => ({
    theme: colorScheme, assets, language, t, expand(url: string, alt: string) { setZoom(1); setExpanded({ url, alt }); },
  }), [assets, language, t, colorScheme]);

  useEffect(() => {
    void controller.start();
    return () => controller.dispose();
  }, [controller]);
  useLayoutEffect(() => controller.setAutoSave(autoSave && !transferring), [controller, autoSave, transferring]);
  useEffect(() => { onDirtyChange?.(status.dirty); }, [status.dirty, onDirtyChange]);
  useLayoutEffect(() => {
    const node = root.current!;
    const resize = () => {
      const width = node.clientWidth;
      if (width) setWide(width >= 860);
    };
    resize();
    if (!window.ResizeObserver) return;
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => () => assets.clear(), [assets]);

  useLayoutEffect(() => {
    followLink.current = href => {
      if (!active || transferring) return;
      const target = resolveLink(href, filePath, workspaceRoot);
      if (!target) return;
      if ("url" in target) {
        void Promise.resolve(onOpenExternal?.(target.url)).catch(() => setLinkNotice(t("无法打开链接", "Could not open link")));
      } else if (filePath === target.filePath) {
        if (target.heading) setAnchor({ slug: target.heading });
        else editor.current?.jump(target.line ?? 1);
      } else if (onOpenDocument) onOpenDocument(target);
      else setLinkNotice(t("请返回侧边栏打开其他文档", "Return to the sidebar to open another document"));
    };
  }, [active, transferring, filePath, workspaceRoot, onOpenDocument, onOpenExternal, t]);
  useEffect(() => {
    if (!linkNotice) return;
    const timer = setTimeout(() => setLinkNotice(""), 2800);
    return () => clearTimeout(timer);
  }, [linkNotice]);
  useEffect(() => {
    if (!anchor || !active || !headings) return;
    const match = headings.find(item => item.slug === anchor.slug);
    if (match) editor.current?.jump(match.line);
    else setLinkNotice(t("未找到对应标题", "Heading not found"));
    setAnchor(undefined);
  }, [anchor, active, headings, t]);

  // One editor for the entire tab lifetime. Changes to theme, mode and visibility
  // are state transactions, so both selection and undo survive tab switches.
  useLayoutEffect(() => {
    if (!status.ready || !parent.current) return;
    loadedRevision.current = controller.getSnapshot().revision;
    const session = editor.current = createMarkdownEditor({
      parent: parent.current, doc: controller.content, initial: initialTransfer, active, context,
      edit: text => controller.edit(text), save: () => { void controller.save(); },
      onStats: setStats, onLink: href => followLink.current(href),
      onMode: setMode, onComposing: value => controller.setComposing(value), onOutline: setHeadings,
      onScroll: line => {
        scroll.current = line;
        const scroller = editor.current?.view.scrollDOM;
        if (scroller?.clientWidth) viewport.current = { scrollTop: Math.max(0, scroller.scrollTop), viewportWidth: scroller.clientWidth };
        setLine(line);
      },
    });
    return () => { session.destroy(); editor.current = null; };
  }, [status.ready, controller]);

  useLayoutEffect(() => {
    const view = editor.current?.view;
    if (!view) return;
    const previous = view.state.field(previewField).context;
    if (!active) {
      if (previous && view.scrollDOM.scrollTop > 0) scroll.current = topLine(view);
      view.dispatch({ effects: setContext.of(null) });
      assets.clear();
      setExpanded(undefined);
    } else if (context !== previous) {
      view.dispatch({ effects: setContext.of(context) });
      if (!previous) restoreLine(view, scroll.current);
      view.requestMeasure();
    }
  }, [active, status.ready, context, assets]);

  useLayoutEffect(() => {
    const view = editor.current?.view;
    if (!view || loadedRevision.current === status.revision) return;
    loadedRevision.current = status.revision;
    refreshDocument(view, controller.content);
  }, [status.revision, controller]);

  const lastTarget = useRef<string | undefined>(undefined);
  useEffect(() => {
    if ((!targetLine && !targetHeading) || !active || !editor.current) return;
    const id = JSON.stringify([targetLine, targetHeading, targetNonce]);
    if (id === lastTarget.current) return;
    lastTarget.current = id;
    if (targetHeading) setAnchor({ slug: targetHeading });
    else if (targetLine) editor.current.jump(targetLine, true);
  }, [status.ready, targetLine, targetHeading, targetNonce, active]);

  const flush = useMemo<MarkdownFlush>(() => Object.assign((): MarkdownTransfer => {
    const view = editor.current!.view;
    const { anchor, head } = view.state.selection.main;
    const { diskVersion, dirty } = controller.getSnapshot();
    return {
      draft: view.state.doc.toString(), diskVersion, dirty, mode: view.state.field(previewField).mode,
      ...(active && view.scrollDOM.clientWidth
        ? { scrollTop: Math.max(0, view.scrollDOM.scrollTop), viewportWidth: view.scrollDOM.clientWidth }
        : viewport.current.viewportWidth ? viewport.current : {}),
      outlineOpen, scrollLine: active ? topLine(view) : scroll.current, cursor: { anchor, head },
    };
  }, {
    busy: () => {
      const snapshot = controller.getSnapshot();
      const view = editor.current?.view;
      return !view || view.composing || !!view.state.field(previewField).locked || snapshot.loading || snapshot.saving;
    },
    save: async () => {
      await controller.save();
      return !controller.getSnapshot().dirty;
    },
  }), [controller, active, outlineOpen]);
  useLayoutEffect(() => {
    if (!status.ready || !onRegisterFlushState) return;
    onRegisterFlushState(flush);
    return () => onRegisterFlushState(null);
  }, [status.ready, onRegisterFlushState, flush]);

  useEffect(() => {
    if (!expanded) return;
    if (transferring) { setExpanded(undefined); return; }
    const close = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setExpanded(undefined); }
    };
    window.addEventListener("keydown", close, true);
    return () => window.removeEventListener("keydown", close, true);
  }, [expanded, transferring]);

  const reload = () => {
    if (!status.dirty || window.confirm(t("放弃未保存的修改并重新加载？", "Discard unsaved changes and reload?"))) void controller.reload();
  };
  const errors = {
    "too-large": t("文档超过 4 MiB 上限。", "Document exceeds the 4 MiB limit."),
    binary: t("无法编辑二进制文件。", "Cannot edit a binary file."),
    read: t("读取失败，请检查文件或连接。", "Could not read the file. Check the path or connection."),
    save: t("保存失败，修改已保留。", "Could not save. Your edits are still here."),
  };
  const live = mode === "live";
  return <div ref={root} className="md-document" inert={transferring} data-theme={colorScheme} data-mode={mode} hidden={!active}
    onKeyDown={e => {
      if (transferring || !(e.metaKey || e.ctrlKey) || e.nativeEvent.isComposing || !editor.current) return;
      if (e.altKey && !e.shiftKey && e.code === "KeyO" && onRequestPopout) {
        if (!e.repeat && !flush.busy()) onRequestPopout(flush());
      } else if (e.key.toLowerCase() === "f" || e.code === "KeyF") find(editor.current.view, e.altKey);
      else if (e.key.toLowerCase() === "s") void controller.save();
      else return;
      e.preventDefault();
      e.stopPropagation();
    }}>
    <div className="md-toolbar" role="toolbar" aria-label={t("文档工具", "Document tools")}>
      <Tool icon="outline" label={t("大纲", "Outline")} pressed={outlineOpen} action={() => setOutline(!outlineOpen)} />
      <div className="md-mode" role="group" aria-label={t("编辑模式", "Editing mode")}>
        <Tool icon="live" label={t("实时预览", "Live Preview")} text={t("预览", "Live")} pressed={live}
          disabled={!status.ready} action={() => !live && editor.current && toggleMode(editor.current.view)} />
        <Tool icon="source" label={t("源码", "Source")} text={t("源码", "Source")} pressed={!live}
          disabled={!status.ready} action={() => live && editor.current && toggleMode(editor.current.view)} />
      </div>
      <span className="md-status" role="status" title={standalone ? standalone.hostName + " · " + filePath : undefined}>
        {standalone && <span className="md-window-name">{filePath.split("/").pop()}</span>}
        {status.saving ? t("保存中…", "Saving…") : status.dirty ? <span className="md-dirty" aria-label={t("未保存", "Unsaved changes")}>●</span> : null}
      </span>
      <Tool icon="auto" label={t("自动保存", "Auto save")} pressed={autoSave} action={() => setAutoSave(!autoSave)} />
      <Tool icon="search" label={t("查找与替换", "Find and replace")} disabled={!status.ready} action={() => editor.current && find(editor.current.view)} />
      <Tool icon="reload" label={t("重新加载", "Reload")} disabled={status.saving || status.loading} action={reload} />
      <Tool icon="save" label={t("保存", "Save")} disabled={!status.dirty || status.saving || status.loading} action={() => { void controller.save(); }} />
      {standalone && <button type="button" className="md-return" onClick={standalone.onReturn}>
        <span aria-hidden="true">↩</span>{t("返回侧边栏", "Return to Sidebar")}
      </button>}
      {onRequestPopout && <Tool icon="popout" label={t("在独立窗口中打开", "Open in window")} disabled={!status.ready || status.saving || status.loading} action={() => { if (!flush.busy()) onRequestPopout(flush()); }} />}
    </div>
    {status.conflict && <div role="alert" className="md-message">
      <span>{t("磁盘文件已更改，本地修改已保留。", "The file changed on disk. Your edits are preserved.")}</span>
      <button type="button" onClick={reload}>{t("重新加载", "Reload")}</button>
      <button type="button" onClick={() => { void controller.save(true); }}>{t("强制覆盖保存", "Overwrite")}</button>
      <button type="button" onClick={() => controller.ignore()}>{t("忽略", "Ignore")}</button>
    </div>}
    {status.error && <div role="alert" className="md-message">{errors[status.error]}</div>}
    {status.watchFailed && <div className="md-message">{t("文件监听不可用，请手动刷新。", "File watching unavailable. Reload manually.")}</div>}
    {!status.ready && status.loading && <div className="md-loading">{t("正在打开文档…", "Opening document…")}</div>}
    <div className="md-workspace">
      {outlineOpen && status.ready && <>
        <button type="button" className="md-scrim" tabIndex={-1} aria-label={t("关闭大纲", "Close outline")} onClick={() => setOutline(false)} />
        <MarkdownOutline headings={headings ?? []} line={line} t={t} onClose={() => setOutline(false)} onJump={number => {
          if (!wide) setOutline(false);
          editor.current?.jump(number);
        }} />
      </>}
      <div ref={parent} className="md-editor">
        {stats && <ReadingBadge stats={stats} language={language} />}
        {linkNotice && <span role="status" className="md-link-notice">{linkNotice}</span>}
      </div>
    </div>
    {expanded && active && createPortal(<div className="md-lightbox" data-theme={colorScheme} role="dialog" aria-modal="true"
      aria-label={expanded.alt || t("放大查看", "Expanded image")} onClick={e => { if (e.target === e.currentTarget) setExpanded(undefined); }}>
      <div className="md-zoom">
        <button type="button" onClick={() => setZoom(Math.max(.25, zoom - .25))}>−</button>
        <button type="button" onClick={() => setZoom(1)}>{Math.round(zoom * 100)}%</button>
        <button type="button" onClick={() => setZoom(Math.min(5, zoom + .25))}>+</button>
        <Tool icon="close" label={t("关闭", "Close")} action={() => setExpanded(undefined)} />
      </div>
      <img src={expanded.url} alt={expanded.alt} style={{ zoom }} />
    </div>, overlayRoot())}
  </div>;
}
