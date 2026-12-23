import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ipcChannels } from "../../../../shared/contracts";
import type { Language, RemoteFileContent } from "../../../../shared/contracts";
import type { SurfaceSymbolLocation } from "../../../../shared/surface-workbench";
import { FileTypeIcon } from "./code-file-icons";
import {
  MOSHI_DARK_THEME,
  MOSHI_LIGHT_THEME,
  detectMonacoLanguage,
  ensureMonacoSetup,
  monaco,
} from "./monaco-setup";
import "./CodePeekReferencesView.css";

export interface CodePeekReferencesViewProps {
  title: string;
  symbol: string;
  hostId: string;
  locations: SurfaceSymbolLocation[];
  durationMs: number;
  language: Language;
  colorScheme: "dark" | "light";
  fontSize: number;
  tabSize: number;
  workspacePath?: string;
  getOpenContent?: (path: string) => string | null;
  onJump: (location: SurfaceSymbolLocation) => void;
  onClose: () => void;
}

interface FileGroup {
  path: string;
  relativePath: string;
  baseName: string;
  dirPath: string;
  items: Array<{ loc: SurfaceSymbolLocation; flatIndex: number }>;
}

const copy = {
  "zh-CN": {
    refsWord: "引用",
    defsWord: "定义",
    prev: "上一处 (↑)",
    next: "下一处 (↓)",
    openInEditor: "在编辑器中打开 (Enter / 双击)",
    close: "关闭 (Esc)",
    loading: "正在加载代码预览…",
    binary: "无法预览二进制文件",
    unavailable: "无法读取文件预览",
  },
  en: {
    refsWord: "References",
    defsWord: "Definitions",
    prev: "Previous (↑)",
    next: "Next (↓)",
    openInEditor: "Open in Editor (Enter / Double-click)",
    close: "Close (Esc)",
    loading: "Loading preview…",
    binary: "Binary file preview unavailable",
    unavailable: "Unable to read file preview",
  },
} as const;

function splitBaseAndDir(path: string): { baseName: string; dirPath: string } {
  const clean = path.replace(/\/+$/u, "");
  const slash = clean.lastIndexOf("/");
  if (slash < 0) return { baseName: clean, dirPath: "" };
  return { baseName: clean.slice(slash + 1), dirPath: clean.slice(0, slash) };
}

function highlightSymbol(lineText: string, symbol: string): React.ReactNode {
  const text = lineText.trim();
  if (!text) return null;
  if (!symbol) return text;
  const parts = text.split(symbol);
  if (parts.length <= 1) return text;
  return parts.map((part, idx) => (
    <React.Fragment key={idx}>
      {idx > 0 ? <mark className="code-peek-ref__mark">{symbol}</mark> : null}
      {part}
    </React.Fragment>
  ));
}

export function CodePeekReferencesView({
  title,
  symbol,
  hostId,
  locations,
  durationMs,
  language,
  colorScheme,
  fontSize,
  tabSize,
  getOpenContent,
  onJump,
  onClose,
}: CodePeekReferencesViewProps): React.JSX.Element {
  const t = copy[language];
  const containerRef = useRef<HTMLDivElement | null>(null);
  const editorHostRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const modelRef = useRef<monaco.editor.ITextModel | null>(null);
  const decorationsRef = useRef<monaco.editor.IEditorDecorationsCollection | null>(null);
  const activeItemBtnRef = useRef<HTMLButtonElement | null>(null);
  const fileCacheRef = useRef<Map<string, { status: "ok" | "binary" | "error"; content: string; lines: string[] }>>(new Map());
  const inFlightRef = useRef<Set<string>>(new Set());

  const [selectedIndex, setSelectedIndex] = useState(0);
  const [heightPx, setHeightPx] = useState(300);
  const [listWidthPx, setListWidthPx] = useState(320);
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({});
  const [cacheVersion, setCacheVersion] = useState(0);

  // Clamp selected index when locations change
  useEffect(() => {
    setSelectedIndex(0);
    setCollapsedDirs({});
  }, [locations, symbol]);

  const safeIndex = Math.max(0, Math.min(selectedIndex, Math.max(0, locations.length - 1)));
  const activeLoc = locations[safeIndex] ?? locations[0];

  const groups = useMemo<FileGroup[]>(() => {
    const byPath = new Map<string, FileGroup>();
    locations.forEach((loc, flatIndex) => {
      let group = byPath.get(loc.path);
      if (!group) {
        const { baseName, dirPath } = splitBaseAndDir(loc.relativePath || loc.path);
        group = {
          path: loc.path,
          relativePath: loc.relativePath || loc.path,
          baseName,
          dirPath,
          items: [],
        };
        byPath.set(loc.path, group);
      }
      group.items.push({ loc, flatIndex });
    });
    return [...byPath.values()];
  }, [locations]);

  const isSingleFile = groups.length === 1;
  const isDefinitionMode = useMemo(
    () =>
      locations.length > 0 &&
      locations.every((l) => l.kind === "definition" || l.kind === "import") &&
      /定义|Definition/iu.test(title),
    [locations, title],
  );

  // Helper to fetch a file's text (live Monaco buffer first, else IPC remoteFileRead)
  const ensureFileLoaded = useCallback(
    async (filePath: string) => {
      const cacheKey = `${hostId}::${filePath}`;
      if (fileCacheRef.current.has(cacheKey) || inFlightRef.current.has(cacheKey)) return;

      const openContent = getOpenContent?.(filePath);
      if (typeof openContent === "string") {
        fileCacheRef.current.set(cacheKey, {
          status: "ok",
          content: openContent,
          lines: openContent.split(/\r?\n/u),
        });
        setCacheVersion((v) => v + 1);
        return;
      }

      if (!window.moshi?.invoke) return;
      inFlightRef.current.add(cacheKey);
      try {
        const res = await window.moshi.invoke<RemoteFileContent>(ipcChannels.remoteFileRead, {
          hostId,
          path: filePath,
        });
        if (res && res.kind === "text" && typeof res.content === "string") {
          fileCacheRef.current.set(cacheKey, {
            status: "ok",
            content: res.content,
            lines: res.content.split(/\r?\n/u),
          });
        } else {
          fileCacheRef.current.set(cacheKey, {
            status: res?.kind === "binary" ? "binary" : "error",
            content: "",
            lines: [],
          });
        }
      } catch {
        fileCacheRef.current.set(cacheKey, { status: "error", content: "", lines: [] });
      } finally {
        inFlightRef.current.delete(cacheKey);
        setCacheVersion((v) => v + 1);
      }
    },
    [getOpenContent, hostId],
  );

  // Load active file + hydrate any files that came back from LSP with empty preview snippets
  useEffect(() => {
    if (activeLoc) {
      void ensureFileLoaded(activeLoc.path);
    }
    const missingPreviewPaths = new Set<string>();
    for (const loc of locations) {
      if (!loc.preview.trim()) missingPreviewPaths.add(loc.path);
      if (missingPreviewPaths.size >= 16) break;
    }
    for (const p of missingPreviewPaths) {
      void ensureFileLoaded(p);
    }
  }, [activeLoc, ensureFileLoaded, locations]);

  // Keep active row scrolled into view in right tree
  useEffect(() => {
    activeItemBtnRef.current?.scrollIntoView({ block: "nearest" });
  }, [safeIndex]);

  // Mount live read-only Monaco editor in left pane
  const activeLocRef = useRef(activeLoc);
  activeLocRef.current = activeLoc;
  const onJumpRef = useRef(onJump);
  onJumpRef.current = onJump;

  useEffect(() => {
    const hostEl = editorHostRef.current;
    if (!hostEl) return;
    ensureMonacoSetup();
    const editor = monaco.editor.create(hostEl, {
      value: "",
      readOnly: true,
      domReadOnly: true,
      theme: colorScheme === "light" ? MOSHI_LIGHT_THEME : MOSHI_DARK_THEME,
      fontSize: Math.max(11, fontSize - 0.5),
      tabSize,
      lineNumbers: "on",
      lineNumbersMinChars: 4,
      glyphMargin: false,
      folding: false,
      minimap: { enabled: false },
      overviewRulerLanes: 2,
      renderLineHighlight: "line",
      scrollBeyondLastLine: false,
      automaticLayout: true,
      scrollbar: { verticalScrollbarSize: 8, horizontalScrollbarSize: 8 },
      padding: { top: 6, bottom: 6 },
      contextmenu: false,
    });
    editorRef.current = editor;
    decorationsRef.current = editor.createDecorationsCollection();

    const dblClickDisp = editor.onMouseDown((event) => {
      if (event.event.detail >= 2 && activeLocRef.current) {
        const pos = event.target.position;
        const target = activeLocRef.current;
        onJumpRef.current(
          pos
            ? { ...target, line: pos.lineNumber, column: pos.column }
            : target,
        );
      }
    });

    return () => {
      dblClickDisp.dispose();
      decorationsRef.current?.clear();
      decorationsRef.current = null;
      modelRef.current?.dispose();
      modelRef.current = null;
      editor.dispose();
      editorRef.current = null;
    };
  }, []);

  // Sync theme & font options
  useEffect(() => {
    monaco.editor.setTheme(colorScheme === "light" ? MOSHI_LIGHT_THEME : MOSHI_DARK_THEME);
    editorRef.current?.updateOptions({
      fontSize: Math.max(11, fontSize - 0.5),
      tabSize,
    });
  }, [colorScheme, fontSize, tabSize]);

  // Sync left Monaco preview content & warm amber symbol highlights whenever activeLoc or cache updates
  const activeCached = activeLoc ? fileCacheRef.current.get(`${hostId}::${activeLoc.path}`) : undefined;

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !activeLoc) return;
    const entry = fileCacheRef.current.get(`${hostId}::${activeLoc.path}`);
    if (!entry || entry.status !== "ok") return;

    const langId = detectMonacoLanguage(activeLoc.path);
    const prevModel = modelRef.current;
    const nextModel = monaco.editor.createModel(entry.content, langId);
    editor.setModel(nextModel);
    modelRef.current = nextModel;
    prevModel?.dispose();

    const lineCount = nextModel.getLineCount();
    const targetLine = Math.max(1, Math.min(activeLoc.line, lineCount));
    const lineContent = nextModel.getLineContent(targetLine);
    const maxCol = nextModel.getLineMaxColumn(targetLine);

    const newDecorations: monaco.editor.IModelDeltaDecoration[] = [];

    // Highlight every match in the same file subtly, and emphasize the selected line strongly
    const sameFileMatches = locations.filter((l) => l.path === activeLoc.path);
    for (const loc of sameFileMatches) {
      const ln = Math.max(1, Math.min(loc.line, lineCount));
      const text = nextModel.getLineContent(ln);
      const isSelected = loc.line === activeLoc.line && loc.column === activeLoc.column;

      if (isSelected) {
        newDecorations.push({
          range: new monaco.Range(ln, 1, ln, Math.max(1, nextModel.getLineMaxColumn(ln))),
          options: {
            isWholeLine: true,
            className: "code-peek-ref__editor-line-active",
          },
        });
      }

      if (symbol) {
        let colStart = Math.max(1, loc.column);
        if (text.slice(colStart - 1, colStart - 1 + symbol.length) !== symbol) {
          const foundIdx = text.indexOf(symbol);
          if (foundIdx >= 0) colStart = foundIdx + 1;
        }
        const colEnd = Math.min(nextModel.getLineMaxColumn(ln), colStart + symbol.length);
        if (colEnd > colStart) {
          newDecorations.push({
            range: new monaco.Range(ln, colStart, ln, colEnd),
            options: {
              inlineClassName: isSelected
                ? "code-peek-ref__editor-token-active"
                : "code-peek-ref__editor-token",
              overviewRuler: {
                color: isSelected ? "#ea963e" : "rgba(234, 150, 62, 0.55)",
                position: monaco.editor.OverviewRulerLane.Right,
              },
            },
          });
        }
      }
    }

    decorationsRef.current?.set(newDecorations);
    const focusCol = Math.max(1, Math.min(activeLoc.column, maxCol));
    if (lineContent !== undefined) {
      editor.setPosition({ lineNumber: targetLine, column: focusCol });
      editor.revealLineInCenter(targetLine, monaco.editor.ScrollType.Immediate);
    }
  }, [activeLoc, cacheVersion, hostId, locations, symbol]);

  // Keyboard navigation (Up/Down/Enter/Esc)
  const stepSelection = useCallback(
    (delta: number) => {
      if (locations.length === 0) return;
      setSelectedIndex((prev) => (prev + delta + locations.length) % locations.length);
    },
    [locations.length],
  );

  useEffect(() => {
    containerRef.current?.focus();
  }, []);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      stepSelection(1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      stepSelection(-1);
    } else if (event.key === "Enter" && activeLoc) {
      event.preventDefault();
      event.stopPropagation();
      onJump(activeLoc);
    }
  };

  // Drag top border to resize Peek height
  const startVerticalResize = (event: React.MouseEvent) => {
    event.preventDefault();
    const startY = event.clientY;
    const startH = heightPx;
    const onMove = (moveEvent: MouseEvent) => {
      const parentH = containerRef.current?.parentElement?.clientHeight ?? 680;
      const next = Math.max(170, Math.min(Math.round(parentH * 0.72), startH + (startY - moveEvent.clientY)));
      setHeightPx(next);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  // Drag vertical sash between left preview and right reference list
  const startHorizontalResize = (event: React.MouseEvent) => {
    event.preventDefault();
    const startX = event.clientX;
    const startW = listWidthPx;
    const onMove = (moveEvent: MouseEvent) => {
      const totalW = containerRef.current?.clientWidth ?? 900;
      const next = Math.max(200, Math.min(Math.round(totalW * 0.62), startW + (startX - moveEvent.clientX)));
      setListWidthPx(next);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  // Resolve display text for each match row (prefer loc.preview, fallback to cached source line!)
  const resolveSnippet = (loc: SurfaceSymbolLocation): string => {
    if (loc.preview.trim()) return loc.preview.trim();
    const cached = fileCacheRef.current.get(`${hostId}::${loc.path}`);
    const fromFile = cached?.status === "ok" ? (cached.lines[loc.line - 1] ?? "").trim() : "";
    if (fromFile) return fromFile;
    return `${symbol || "match"}  (L${loc.line}:${loc.column})`;
  };

  const activeMeta = activeLoc ? splitBaseAndDir(activeLoc.relativePath || activeLoc.path) : { baseName: symbol, dirPath: "" };
  const kindWord = isDefinitionMode ? t.defsWord : t.refsWord;

  return (
    <div
      ref={containerRef}
      className="code-peek-ref"
      style={{ height: `${heightPx}px` }}
      role="dialog"
      aria-label={title}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
    >
      {/* Top draggable resize handle (VS Code Peek blue border) */}
      <div
        className="code-peek-ref__top-resizer"
        role="separator"
        aria-orientation="horizontal"
        onMouseDown={startVerticalResize}
      />

      {/* VS Code Peek Header Bar: filename  dirPath  - 引用 (N)      ↑ ↓ ↗ × */}
      <div className="code-peek-ref__header">
        <div className="code-peek-ref__title">
          <span className="code-peek-ref__file-name">{activeMeta.baseName}</span>
          {activeMeta.dirPath ? (
            <span className="code-peek-ref__dir-path" title={activeLoc?.path}>
              {activeMeta.dirPath}
            </span>
          ) : null}
          <span className="code-peek-ref__count-label">
            - {kindWord} ({locations.length})
          </span>
          {durationMs > 0 ? <span className="code-peek-ref__ms">{durationMs}ms</span> : null}
        </div>

        <div className="code-peek-ref__actions">
          <button
            type="button"
            className="code-peek-ref__btn"
            title={t.prev}
            aria-label={t.prev}
            disabled={locations.length <= 1}
            onClick={() => stepSelection(-1)}
          >
            ↑
          </button>
          <button
            type="button"
            className="code-peek-ref__btn"
            title={t.next}
            aria-label={t.next}
            disabled={locations.length <= 1}
            onClick={() => stepSelection(1)}
          >
            ↓
          </button>
          {activeLoc ? (
            <button
              type="button"
              className="code-peek-ref__btn"
              title={t.openInEditor}
              aria-label={t.openInEditor}
              onClick={() => onJump(activeLoc)}
            >
              ↗
            </button>
          ) : null}
          <button
            type="button"
            className="code-peek-ref__btn code-peek-ref__btn--close"
            title={t.close}
            aria-label={t.close}
            onClick={onClose}
          >
            ×
          </button>
        </div>
      </div>

      {/* Two-Column VS Code Peek Body */}
      <div className="code-peek-ref__body">
        {/* Left: Live Syntax-Highlighted Read-Only Monaco Preview */}
        <div className="code-peek-ref__preview">
          <div
            ref={editorHostRef}
            className={`code-peek-ref__editor-host${activeCached?.status === "ok" ? "" : " is-hidden"}`}
          />
          {!activeCached ? (
            <div className="code-peek-ref__preview-state">{t.loading}</div>
          ) : activeCached.status === "binary" ? (
            <div className="code-peek-ref__preview-state">{t.binary}</div>
          ) : activeCached.status === "error" ? (
            <div className="code-peek-ref__preview-state">{t.unavailable}</div>
          ) : null}
        </div>

        {/* Draggable vertical splitter */}
        <div
          className="code-peek-ref__v-sash"
          role="separator"
          aria-orientation="vertical"
          onMouseDown={startHorizontalResize}
        />

        {/* Right: Compact VS Code References Tree */}
        <div
          className="code-peek-ref__tree"
          style={{ width: `${listWidthPx}px`, flexBasis: `${listWidthPx}px` }}
          role="listbox"
          aria-label={title}
        >
          {groups.map((group) => {
            const collapsed = Boolean(collapsedDirs[group.path]);
            return (
              <div key={group.path} className="code-peek-ref__group">
                {!isSingleFile ? (
                  <button
                    type="button"
                    className="code-peek-ref__group-head"
                    title={group.relativePath}
                    onClick={() =>
                      setCollapsedDirs((prev) => ({ ...prev, [group.path]: !prev[group.path] }))
                    }
                  >
                    <span className="code-peek-ref__caret" aria-hidden="true">
                      {collapsed ? "▸" : "▾"}
                    </span>
                    <FileTypeIcon name={group.baseName} />
                    <span className="code-peek-ref__group-name">{group.baseName}</span>
                    {group.dirPath ? (
                      <span className="code-peek-ref__group-dir">{group.dirPath}</span>
                    ) : null}
                    <span className="code-peek-ref__group-count">{group.items.length}</span>
                  </button>
                ) : null}

                {!collapsed
                  ? group.items.map(({ loc, flatIndex }) => {
                      const isActive = flatIndex === safeIndex;
                      const snippet = resolveSnippet(loc);
                      return (
                        <button
                          key={`${loc.path}:${loc.line}:${loc.column}:${flatIndex}`}
                          ref={isActive ? activeItemBtnRef : undefined}
                          type="button"
                          role="option"
                          aria-selected={isActive}
                          className={`code-peek-ref__row${isActive ? " is-active" : ""}${
                            isSingleFile ? " code-peek-ref__row--flat" : ""
                          }`}
                          title={`${group.relativePath}:${loc.line}:${loc.column}\n${snippet}`}
                          onClick={() => setSelectedIndex(flatIndex)}
                          onDoubleClick={() => onJump(loc)}
                        >
                          <span className="code-peek-ref__snippet">
                            {highlightSymbol(snippet, symbol)}
                          </span>
                          <span className="code-peek-ref__ln">:{loc.line}</span>
                        </button>
                      );
                    })
                  : null}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
