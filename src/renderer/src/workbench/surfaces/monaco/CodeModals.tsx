import React, { useCallback, useEffect, useRef } from "react";
import type { Language } from "../../../../../shared/contracts";
import type { WorkspaceIndexStatus, WorkspaceSymbol } from "../../../../../shared/surface-workbench";
import { CodeCommitReviewTab } from "../CodeCommitReviewTab";
import { FileTypeIcon } from "../code-file-icons";
import { monaco, type OutlineSymbol } from "../monaco-setup";
import { outlineKindTag, type MonacoCodeCopy } from "./copy";
import { getBaseName, joinPosix } from "./helpers";
import type {
  DiffReviewComposerState,
  JumpLocation,
  OpenCommitReviewTab,
} from "./types";

export const StoredCommitReviewTab = React.memo(function StoredCommitReviewTab({
  tab,
  language,
  isActive,
  onOpenCommitFile,
}: {
  tab: OpenCommitReviewTab;
  language: Language;
  isActive: boolean;
  onOpenCommitFile(
    path: string,
    revision: string,
    baseRevision: string | undefined,
    originalPath: string | undefined,
    scope: { hostId?: string; repositoryPath: string },
  ): void;
}) {
  const openFile = useCallback(
    (path: string, revision: string, baseRevision?: string, originalPath?: string) => {
      onOpenCommitFile(path, revision, baseRevision, originalPath, tab);
    },
    [onOpenCommitFile, tab],
  );
  return (
    <CodeCommitReviewTab
      hostId={tab.hostId}
      repositoryPath={tab.repositoryPath}
      revision={tab.revision}
      baseRevision={tab.baseRevision}
      subject={tab.subject}
      authorName={tab.authorName}
      authoredAt={tab.authoredAt}
      initialFiles={tab.initialFiles}
      language={language}
      isActive={isActive}
      onOpenCommitFile={openFile}
    />
  );
});

export function DiskComparison({
  disk,
  model,
}: {
  disk: string;
  model: monaco.editor.ITextModel;
}): React.JSX.Element {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!host.current) return;
    const original = monaco.editor.createModel(disk, model.getLanguageId());
    const editor = monaco.editor.createDiffEditor(host.current, {
      readOnly: true,
      automaticLayout: true,
      originalEditable: false,
      minimap: { enabled: false },
    });
    editor.setModel({ original, modified: model });
    return () => {
      editor.setModel(null);
      editor.dispose();
      original.dispose();
    };
  }, [disk, model]);
  return <div className="monaco-code__disk-diff" ref={host} />;
}

export interface DiffReviewComposerOverlayProps {
  composer: DiffReviewComposerState;
  position: { top: number; left: number; width: number };
  body: string;
  language: Language;
  t: MonacoCodeCopy;
  onBodyChange(value: string): void;
  onClose(): void;
  onSubmit(): void;
}

export function DiffReviewComposerOverlay({
  composer,
  position,
  body,
  language,
  t,
  onBodyChange,
  onClose,
  onSubmit,
}: DiffReviewComposerOverlayProps): React.JSX.Element {
  return (
    <div
      key={composer.nonce}
      className="monaco-code__review-composer"
      style={{
        top: `${position.top}px`,
        left: `${position.left}px`,
        width: `${position.width}px`,
      }}
    >
      <div className="monaco-code__review-composer-head">
        <span className="monaco-code__review-composer-loc">
          {composer.relativePath}:L{composer.startLine}
          {composer.endLine > composer.startLine ? `–${composer.endLine}` : ""}
          {composer.side === "original" ? " (HEAD)" : ""}
        </span>
        <button
          type="button"
          className="monaco-code__icon-btn monaco-code__icon-btn--xs"
          title={t.close}
          aria-label={t.close}
          onClick={onClose}
        >
          ×
        </button>
      </div>
      <textarea
        autoFocus
        rows={3}
        className="monaco-code__review-composer-input"
        value={body}
        placeholder={
          language === "zh-CN"
            ? "输入审查批注或修改要求…（⌘Enter 加入待发队列，Esc 取消）"
            : "Write review comment… (⌘Enter to queue, Esc to cancel)"
        }
        onChange={(e) => onBodyChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
            e.preventDefault();
            onSubmit();
          }
        }}
      />
      <div className="monaco-code__review-composer-foot">
        <span className="monaco-code__review-composer-hint">⌘⏎</span>
        <button type="button" className="monaco-code__btn" onClick={onClose}>
          {language === "zh-CN" ? "取消" : "Cancel"}
        </button>
        <button
          type="button"
          className="monaco-code__btn monaco-code__btn--primary"
          disabled={!body.trim()}
          onClick={onSubmit}
        >
          {composer.editingCommentId
            ? language === "zh-CN"
              ? "保存修改"
              : "Save"
            : language === "zh-CN"
              ? "加入待发队列"
              : "Queue Comment"}
        </button>
      </div>
    </div>
  );
}

export interface QuickOpenModalProps {
  query: string;
  selectedIndex: number;
  loading: boolean;
  filteredFiles: string[];
  rootPath?: string;
  t: MonacoCodeCopy;
  onQueryChange(value: string): void;
  onSelectedIndexChange(updater: number | ((prev: number) => number)): void;
  onClose(): void;
  onNavigate(location: JumpLocation, pushHistory?: boolean): void;
}

export function QuickOpenModal({
  query,
  selectedIndex,
  loading,
  filteredFiles,
  rootPath,
  t,
  onQueryChange,
  onSelectedIndexChange,
  onClose,
  onNavigate,
}: QuickOpenModalProps): React.JSX.Element {
  return (
    <div className="monaco-code__modal-backdrop" onMouseDown={onClose}>
      <div
        className="monaco-code__palette"
        role="dialog"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <input
          type="text"
          autoFocus
          className="monaco-code__palette-input"
          value={query}
          placeholder={t.quickOpenPlaceholder}
          onChange={(e) => {
            onQueryChange(e.target.value);
            onSelectedIndexChange(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              onSelectedIndexChange((i) =>
                filteredFiles.length ? (i + 1) % filteredFiles.length : 0,
              );
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              onSelectedIndexChange((i) =>
                filteredFiles.length
                  ? (i - 1 + filteredFiles.length) % filteredFiles.length
                  : 0,
              );
            } else if (e.key === "Enter") {
              e.preventDefault();
              const chosen = filteredFiles[selectedIndex];
              if (chosen && rootPath) {
                onClose();
                onNavigate({ path: joinPosix(rootPath, chosen), line: 1, mode: "source" }, true);
              }
            } else if (e.key === "Escape") {
              e.preventDefault();
              onClose();
            }
          }}
        />
        <div className="monaco-code__palette-list">
          {loading ? (
            <div className="monaco-code__drawer-empty">{t.loading}</div>
          ) : filteredFiles.length === 0 ? (
            <div className="monaco-code__drawer-empty">{t.quickOpenEmpty}</div>
          ) : (
            filteredFiles.map((relFile, idx) => {
              const base = getBaseName(relFile);
              const dir = relFile.includes("/")
                ? relFile.slice(0, relFile.lastIndexOf("/"))
                : "";
              return (
                <button
                  key={relFile}
                  type="button"
                  className={`monaco-code__palette-item${idx === selectedIndex ? " active" : ""}`}
                  onMouseEnter={() => onSelectedIndexChange(idx)}
                  onClick={() => {
                    onClose();
                    if (rootPath) {
                      onNavigate({ path: joinPosix(rootPath, relFile), line: 1, mode: "source" }, true);
                    }
                  }}
                >
                  <FileTypeIcon name={base} />
                  <span className="monaco-code__palette-name">{base}</span>
                  {dir ? <span className="monaco-code__palette-dir">{dir}</span> : null}
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}

export interface SymbolOutlineModalProps {
  query: string;
  selectedIndex: number;
  filteredSymbols: OutlineSymbol[];
  t: MonacoCodeCopy;
  onQueryChange(value: string): void;
  onSelectedIndexChange(updater: number | ((prev: number) => number)): void;
  onClose(): void;
  onRevealLine(line: number): void;
}

export function SymbolOutlineModal({
  query,
  selectedIndex,
  filteredSymbols,
  t,
  onQueryChange,
  onSelectedIndexChange,
  onClose,
  onRevealLine,
}: SymbolOutlineModalProps): React.JSX.Element {
  return (
    <div className="monaco-code__modal-backdrop" onMouseDown={onClose}>
      <div
        className="monaco-code__palette"
        role="dialog"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <input
          type="text"
          autoFocus
          className="monaco-code__palette-input"
          value={query}
          placeholder={t.symbolModalPlaceholder}
          onChange={(e) => {
            onQueryChange(e.target.value);
            onSelectedIndexChange(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              onSelectedIndexChange((i) =>
                filteredSymbols.length ? (i + 1) % filteredSymbols.length : 0,
              );
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              onSelectedIndexChange((i) =>
                filteredSymbols.length
                  ? (i - 1 + filteredSymbols.length) % filteredSymbols.length
                  : 0,
              );
            } else if (e.key === "Enter") {
              e.preventDefault();
              const chosen = filteredSymbols[selectedIndex];
              if (chosen) {
                onClose();
                onRevealLine(chosen.line);
              }
            } else if (e.key === "Escape") {
              e.preventDefault();
              onClose();
            }
          }}
        />
        <div className="monaco-code__palette-list">
          {filteredSymbols.length === 0 ? (
            <div className="monaco-code__drawer-empty">{t.noOutline}</div>
          ) : (
            filteredSymbols.map((sym, idx) => (
              <button
                key={`${sym.name}:${sym.line}:${idx}`}
                type="button"
                className={`monaco-code__palette-item${idx === selectedIndex ? " active" : ""}`}
                onMouseEnter={() => onSelectedIndexChange(idx)}
                onClick={() => {
                  onClose();
                  onRevealLine(sym.line);
                }}
              >
                <span className={`monaco-code__sym-badge monaco-code__sym-badge--${sym.kind}`}>
                  {sym.detail ?? outlineKindTag(sym.kind)}
                </span>
                <span className="monaco-code__palette-name">{sym.name}</span>
                <span className="monaco-code__palette-dir">:{sym.line}</span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

export interface GoToLineModalProps {
  value: string;
  t: MonacoCodeCopy;
  onValueChange(value: string): void;
  onClose(): void;
  onRevealLine(line: number): void;
}

export function GoToLineModal({
  value,
  t,
  onValueChange,
  onClose,
  onRevealLine,
}: GoToLineModalProps): React.JSX.Element {
  return (
    <div className="monaco-code__modal-backdrop" onMouseDown={onClose}>
      <div
        className="monaco-code__palette monaco-code__palette--compact"
        role="dialog"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <input
          type="text"
          autoFocus
          className="monaco-code__palette-input"
          value={value}
          placeholder={t.goToLinePlaceholder}
          onChange={(e) => onValueChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              const parsed = Number.parseInt(value.replace(/^:/u, "").trim(), 10);
              onClose();
              if (Number.isFinite(parsed) && parsed > 0) {
                onRevealLine(parsed);
              }
            } else if (e.key === "Escape") {
              e.preventDefault();
              onClose();
            }
          }}
        />
      </div>
    </div>
  );
}

export interface WorkspaceSymbolsDialogProps {
  language: Language;
  query: string;
  selectedIndex: number;
  results: WorkspaceSymbol[];
  indexStatus: WorkspaceIndexStatus | null;
  onQueryChange(value: string): void;
  onSelectedIndexChange(updater: number | ((prev: number) => number)): void;
  onClose(): void;
  onNavigate(location: JumpLocation): void;
}

export function WorkspaceSymbolsDialog({
  language,
  query,
  selectedIndex,
  results,
  indexStatus,
  onQueryChange,
  onSelectedIndexChange,
  onClose,
  onNavigate,
}: WorkspaceSymbolsDialogProps): React.JSX.Element {
  return (
    <div
      className="monaco-code__workspace-symbols"
      role="dialog"
      aria-label={language === "zh-CN" ? "工作区符号" : "Workspace Symbols"}
    >
      <input
        autoFocus
        value={query}
        placeholder={language === "zh-CN" ? "搜索工作区符号…" : "Search workspace symbols…"}
        onChange={(event) => onQueryChange(event.target.value)}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Escape") onClose();
          if (event.key === "ArrowDown") {
            event.preventDefault();
            onSelectedIndexChange((index) => Math.min(results.length - 1, index + 1));
          }
          if (event.key === "ArrowUp") {
            event.preventDefault();
            onSelectedIndexChange((index) => Math.max(0, index - 1));
          }
          if (event.key === "Enter") {
            const symbol = results[selectedIndex];
            if (symbol) {
              onClose();
              onNavigate({ ...symbol, mode: "source" });
            }
          }
        }}
      />
      {results.map((symbol, index) => (
        <button
          key={`${symbol.path}:${symbol.line}:${symbol.name}`}
          type="button"
          className={`monaco-code__def-item${index === selectedIndex ? " active" : ""}`}
          onClick={() => {
            onClose();
            onNavigate({ ...symbol, mode: "source" });
          }}
        >
          <strong>{symbol.name}</strong>{" "}
          <small>
            {symbol.symbolKind} · {symbol.relativePath}:{symbol.line}
          </small>
        </button>
      ))}
      {!results.length ? (
        <div className="monaco-code__drawer-empty">
          {indexStatus?.state === "indexing"
            ? language === "zh-CN"
              ? "索引中…"
              : "Indexing…"
            : language === "zh-CN"
              ? "无匹配符号"
              : "No matching symbols"}
        </div>
      ) : null}
    </div>
  );
}
