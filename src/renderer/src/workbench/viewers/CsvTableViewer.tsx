import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ipcChannels, type Language } from "../../../../shared/contracts";
import {
  buildCsvViewRows,
  deleteCsvColumn,
  deleteCsvRow,
  insertCsvColumn,
  insertCsvRow,
  isWholeCellHttpUrl,
  parseDelimitedText,
  reorderCsvColumn,
  serializeDelimitedTable,
  updateCsvCell,
  type CsvDelimiterChoice,
  type CsvDocument,
} from "./csv-engine";
import "./viewers.css";

export interface CsvTableViewerProps {
  text: string;
  /** Optional last-saved text baseline (preserves dirty state across remounts). */
  savedText?: string;
  filePath?: string;
  language?: Language;
  readOnly?: boolean;
  saving?: boolean;
  onSave?: (serializedText: string) => void | Promise<void>;
  onDirtyChange?: (dirty: boolean, serializedText: string) => void;
  onOpenUrl?: (url: string) => void;
  onViewRawSource?: () => void;
}

type EditingCell = {
  rowIndex: number;
  columnIndex: number;
  draft: string;
};

const DEFAULT_VISIBLE_ROW_LIMIT = 500;

export function CsvTableViewer({
  text,
  savedText,
  filePath,
  language = "en",
  readOnly = false,
  saving = false,
  onSave,
  onDirtyChange,
  onOpenUrl,
  onViewRawSource,
}: CsvTableViewerProps): React.JSX.Element {
  const isZh = language === "zh-CN";
  const initialBaseline = savedText ?? text;
  const [delimiterChoice, setDelimiterChoice] = useState<CsvDelimiterChoice>("auto");
  const [doc, setDoc] = useState<CsvDocument>(() =>
    parseDelimitedText(text, { delimiter: "auto", filePath }),
  );
  const docRef = useRef<CsvDocument>(doc);
  docRef.current = doc;
  const [baselineText, setBaselineText] = useState<string>(initialBaseline);
  const [dirty, setDirty] = useState<boolean>(text !== initialBaseline);
  const [hasHeader, setHasHeader] = useState<boolean>(true);
  const [filterQuery, setFilterQuery] = useState<string>("");
  const [sortColumn, setSortColumn] = useState<number | null>(null);
  const [sortDirection, setSortDirection] = useState<"asc" | "desc">("asc");
  const [viewMode, setViewMode] = useState<"table" | "raw">("table");
  const [editingCell, setEditingCell] = useState<EditingCell | null>(null);
  const [openColumnMenu, setOpenColumnMenu] = useState<number | null>(null);
  const [internalSaving, setInternalSaving] = useState<boolean>(false);
  const [visibleRowLimit, setVisibleRowLimit] = useState<number>(DEFAULT_VISIBLE_ROW_LIMIT);
  const skipNextBlurCommitRef = useRef<boolean>(false);
  const lastEmittedTextRef = useRef<string | null>(null);

  // Sync external `text` or `filePath` changes (ignoring our own dirty-echoed text)
  const prevExternalRef = useRef<{ text: string; filePath?: string }>({ text, filePath });
  useEffect(() => {
    const prev = prevExternalRef.current;
    if (prev.text === text && prev.filePath === filePath) return;
    prevExternalRef.current = { text, filePath };
    if (prev.filePath === filePath && lastEmittedTextRef.current === text) {
      return;
    }
    lastEmittedTextRef.current = null;
    const nextBaseline = savedText ?? text;
    const parsed = parseDelimitedText(text, { delimiter: delimiterChoice, filePath });
    docRef.current = parsed;
    setBaselineText(nextBaseline);
    setDoc(parsed);
    setDirty(text !== nextBaseline);
    setEditingCell(null);
    setOpenColumnMenu(null);
    setSortColumn(null);
    setVisibleRowLimit(DEFAULT_VISIBLE_ROW_LIMIT);
  }, [text, savedText, filePath, delimiterChoice]);

  // Close column menu on outside click or Escape
  useEffect(() => {
    if (openColumnMenu === null) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("[data-csv-col-menu]")) return;
      setOpenColumnMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpenColumnMenu(null);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [openColumnMenu]);

  const effectiveReadOnly = readOnly || doc.readOnly;
  const isSaving = saving || internalSaving;

  const serializedText = useMemo(
    () => (viewMode === "raw" ? serializeDelimitedTable(doc) : ""),
    [doc, viewMode],
  );

  const commitDocMutation = useCallback(
    (updater: (prev: CsvDocument) => CsvDocument) => {
      const prev = docRef.current;
      const next = updater(prev);
      if (next === prev) return;
      docRef.current = next;
      const nextText = serializeDelimitedTable(next);
      const nextDirty = nextText !== baselineText;
      lastEmittedTextRef.current = nextText;
      setDoc(next);
      setDirty(nextDirty);
      onDirtyChange?.(nextDirty, nextText);
    },
    [baselineText, onDirtyChange],
  );

  const handleDelimiterChange = useCallback(
    (nextChoice: CsvDelimiterChoice) => {
      setDelimiterChoice(nextChoice);
      setSortColumn(null);
      setEditingCell(null);
      setOpenColumnMenu(null);
      const sourceText = dirty ? serializeDelimitedTable(doc) : baselineText;
      setDoc(parseDelimitedText(sourceText, { delimiter: nextChoice, filePath }));
    },
    [baselineText, dirty, doc, filePath],
  );

  const { headers, visibleRowIndices } = useMemo(
    () =>
      buildCsvViewRows(doc.rows, {
        hasHeader,
        filterQuery,
        sortColumn,
        sortDirection,
      }),
    [doc.rows, hasHeader, filterQuery, sortColumn, sortDirection],
  );

  const columnCount = headers.length;
  const totalDataRows = hasHeader ? Math.max(0, doc.rows.length - 1) : doc.rows.length;
  const renderedRowIndices = useMemo(
    () =>
      visibleRowIndices.length > visibleRowLimit
        ? visibleRowIndices.slice(0, visibleRowLimit)
        : visibleRowIndices,
    [visibleRowIndices, visibleRowLimit],
  );
  const hiddenRowCount = visibleRowIndices.length - renderedRowIndices.length;

  const handleSortColumn = useCallback((colIndex: number) => {
    setSortColumn((prevCol) => {
      if (prevCol !== colIndex) {
        setSortDirection("asc");
        return colIndex;
      }
      if (sortDirection === "asc") {
        setSortDirection("desc");
        return colIndex;
      }
      setSortDirection("asc");
      return null;
    });
  }, [sortDirection]);

  const startCellEdit = useCallback(
    (rowIndex: number, columnIndex: number) => {
      if (effectiveReadOnly) return;
      const currentValue = doc.rows[rowIndex]?.[columnIndex] ?? "";
      setEditingCell({ rowIndex, columnIndex, draft: currentValue });
    },
    [doc.rows, effectiveReadOnly],
  );

  const commitCellEdit = useCallback(
    (target: EditingCell) => {
      setEditingCell(null);
      commitDocMutation((prev) => {
        const nextRows = updateCsvCell(prev.rows, target.rowIndex, target.columnIndex, target.draft);
        return nextRows === prev.rows ? prev : { ...prev, rows: nextRows };
      });
    },
    [commitDocMutation],
  );

  const handleAddRow = useCallback(() => {
    if (effectiveReadOnly) return;
    commitDocMutation((prev) => ({
      ...prev,
      rows: insertCsvRow(prev.rows, prev.rows.length),
    }));
  }, [commitDocMutation, effectiveReadOnly]);

  const handleDeleteRow = useCallback(
    (rowIndex: number) => {
      if (effectiveReadOnly) return;
      setEditingCell(null);
      commitDocMutation((prev) => ({
        ...prev,
        rows: deleteCsvRow(prev.rows, rowIndex),
      }));
    },
    [commitDocMutation, effectiveReadOnly],
  );

  const handleAddColumn = useCallback(() => {
    if (effectiveReadOnly) return;
    commitDocMutation((prev) => {
      if (prev.rows.length === 0) {
        return { ...prev, rows: [[""]] };
      }
      return { ...prev, rows: insertCsvColumn(prev.rows, columnCount) };
    });
  }, [columnCount, commitDocMutation, effectiveReadOnly]);

  const handleInsertColumnAt = useCallback(
    (index: number) => {
      if (effectiveReadOnly) return;
      setOpenColumnMenu(null);
      setSortColumn(null);
      commitDocMutation((prev) => ({
        ...prev,
        rows: insertCsvColumn(prev.rows, index),
      }));
    },
    [commitDocMutation, effectiveReadOnly],
  );

  const handleDeleteColumn = useCallback(
    (colIndex: number) => {
      if (effectiveReadOnly) return;
      setOpenColumnMenu(null);
      setEditingCell(null);
      setSortColumn((prev) => {
        if (prev === null) return null;
        if (prev === colIndex) return null;
        return prev > colIndex ? prev - 1 : prev;
      });
      commitDocMutation((prev) => ({
        ...prev,
        rows: deleteCsvColumn(prev.rows, colIndex),
      }));
    },
    [commitDocMutation, effectiveReadOnly],
  );

  const handleReorderColumn = useCallback(
    (fromIndex: number, toIndex: number) => {
      if (effectiveReadOnly) return;
      setOpenColumnMenu(null);
      setEditingCell(null);
      setSortColumn((prev) => {
        if (prev === fromIndex) return toIndex;
        if (prev === toIndex) return fromIndex;
        return prev;
      });
      commitDocMutation((prev) => ({
        ...prev,
        rows: reorderCsvColumn(prev.rows, fromIndex, toIndex),
      }));
    },
    [commitDocMutation, effectiveReadOnly],
  );

  const handleSave = useCallback(async () => {
    if (!dirty || effectiveReadOnly || !onSave || isSaving) return;
    const output = serializeDelimitedTable(doc);
    setInternalSaving(true);
    try {
      await onSave(output);
      setBaselineText(output);
      setDirty(false);
      onDirtyChange?.(false, output);
    } finally {
      setInternalSaving(false);
    }
  }, [dirty, doc, effectiveReadOnly, isSaving, onDirtyChange, onSave]);

  const openHttpUrl = useCallback(
    (url: string) => {
      const trimmed = url.trim();
      if (!isWholeCellHttpUrl(trimmed)) return;
      if (onOpenUrl) {
        onOpenUrl(trimmed);
        return;
      }
      if (window.moshi?.invoke) {
        void window.moshi.invoke(ipcChannels.externalOpen, { url: trimmed }).catch(() => undefined);
        return;
      }
      window.open(trimmed, "_blank", "noopener,noreferrer");
    },
    [onOpenUrl],
  );

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void handleSave();
      }
    },
    [handleSave],
  );

  return (
    <div
      className="elo-viewer elo-csv"
      onKeyDown={handleKeyDown}
      data-testid="csv-table-viewer"
    >
      <div className="elo-viewer__toolbar" role="toolbar" aria-label={isZh ? "表格工具栏" : "CSV table controls"}>
        <div className="elo-viewer__group">
          <select
            className="elo-viewer__select"
            aria-label={isZh ? "分隔符" : "Delimiter"}
            value={delimiterChoice}
            onChange={(event) => handleDelimiterChange(event.target.value as CsvDelimiterChoice)}
          >
            <option value="auto">{isZh ? "自动" : "Auto"}</option>
            <option value=",">{isZh ? "逗号 (,)" : "Comma (,)"}</option>
            <option value=";">{isZh ? "分号 (;)" : "Semicolon (;)"}</option>
            <option value={"\t"}>{isZh ? "制表符 (Tab)" : "Tab"}</option>
          </select>

          <label className="elo-viewer__checkbox">
            <input
              type="checkbox"
              checked={hasHeader}
              onChange={(event) => setHasHeader(event.target.checked)}
            />
            <span>{isZh ? "首行为表头" : "Header row"}</span>
          </label>
        </div>

        <input
          type="search"
          className="elo-viewer__input elo-viewer__input--search"
          aria-label={isZh ? "筛选行" : "Filter rows"}
          placeholder={isZh ? "搜索 / 筛选..." : "Filter rows..."}
          value={filterQuery}
          onChange={(event) => setFilterQuery(event.target.value)}
        />

        <div className="elo-viewer__group">
          <button
            type="button"
            className="elo-viewer__btn"
            disabled={effectiveReadOnly}
            onClick={handleAddRow}
          >
            {isZh ? "+ 添加行" : "+ Row"}
          </button>
          <button
            type="button"
            className="elo-viewer__btn"
            disabled={effectiveReadOnly}
            onClick={handleAddColumn}
          >
            {isZh ? "+ 添加列" : "+ Column"}
          </button>
        </div>

        <span className="elo-viewer__badge" data-testid="csv-row-count">
          {filterQuery
            ? `${visibleRowIndices.length} / ${totalDataRows} ${isZh ? "行" : "rows"}`
            : `${totalDataRows} ${isZh ? "行" : "rows"} × ${columnCount} ${isZh ? "列" : "cols"}`}
        </span>

        {doc.readOnly ? (
          <span className="elo-viewer__badge elo-viewer__badge--warn" data-testid="csv-readonly-badge">
            {isZh ? "只读 (>1 MiB)" : "Read-only (>1 MiB)"}
          </span>
        ) : readOnly ? (
          <span className="elo-viewer__badge elo-viewer__badge--warn" data-testid="csv-readonly-badge">
            {isZh ? "只读" : "Read-only"}
          </span>
        ) : null}

        <span className="elo-viewer__spacer" />

        <div className="elo-viewer__group">
          <button
            type="button"
            className={`elo-viewer__btn${viewMode === "raw" ? " elo-viewer__btn--active" : ""}`}
            onClick={() => setViewMode((prev) => (prev === "table" ? "raw" : "table"))}
          >
            {viewMode === "table"
              ? isZh ? "纯文本" : "Raw Text"
              : isZh ? "表格视图" : "Table"}
          </button>

          {onViewRawSource ? (
            <button
              type="button"
              className="elo-viewer__btn elo-viewer__btn--ghost"
              onClick={onViewRawSource}
            >
              {isZh ? "查看源码" : "View Raw Source"}
            </button>
          ) : null}

          {onSave ? (
            <button
              type="button"
              className="elo-viewer__btn elo-viewer__btn--primary"
              disabled={!dirty || effectiveReadOnly || isSaving}
              onClick={() => void handleSave()}
            >
              {isSaving
                ? isZh ? "保存中..." : "Saving..."
                : isZh ? "保存" : "Save"}
            </button>
          ) : null}
        </div>
      </div>

      {viewMode === "raw" ? (
        <pre className="elo-csv__raw" data-testid="csv-raw-view">
          {serializedText}
        </pre>
      ) : columnCount === 0 ? (
        <div className="elo-viewer__empty">
          <p>{isZh ? "空表格" : "Empty table"}</p>
          {!effectiveReadOnly ? (
            <button type="button" className="elo-viewer__btn elo-viewer__btn--primary" onClick={handleAddRow}>
              {isZh ? "添加第一行" : "Add first row"}
            </button>
          ) : null}
        </div>
      ) : (
        <div className="elo-csv__body">
          <table className="elo-csv__table">
            <thead>
              <tr>
                <th className="elo-csv__gutter-th" aria-label={isZh ? "行号" : "Row"}>
                  #
                </th>
                {headers.map((header, colIndex) => {
                  const isSorted = sortColumn === colIndex;
                  const ariaSort = isSorted
                    ? sortDirection === "asc"
                      ? "ascending"
                      : "descending"
                    : "none";
                  return (
                    <th key={colIndex} scope="col" aria-sort={ariaSort}>
                      <div className="elo-csv__th-inner" data-csv-col-menu>
                        <button
                          type="button"
                          className="elo-csv__sort-btn"
                          onClick={() => handleSortColumn(colIndex)}
                          title={isZh ? `按 ${header} 排序` : `Sort by ${header}`}
                        >
                          <span className="elo-csv__th-label">{header || `Column ${colIndex + 1}`}</span>
                          {isSorted ? (
                            <span className="elo-csv__sort-indicator" aria-hidden="true">
                              {sortDirection === "asc" ? "↑" : "↓"}
                            </span>
                          ) : null}
                        </button>

                        {!effectiveReadOnly ? (
                          <button
                            type="button"
                            className="elo-csv__col-menu-trigger"
                            aria-label={isZh ? `列操作 ${header}` : `Column actions for ${header}`}
                            aria-expanded={openColumnMenu === colIndex}
                            onClick={(event) => {
                              event.stopPropagation();
                              setOpenColumnMenu((prev) => (prev === colIndex ? null : colIndex));
                            }}
                          >
                            ⋯
                          </button>
                        ) : null}

                        {openColumnMenu === colIndex ? (
                          <div className="elo-csv__col-menu" role="menu">
                            <button
                              type="button"
                              role="menuitem"
                              className="elo-csv__col-menu-item"
                              disabled={colIndex === 0}
                              onClick={() => handleReorderColumn(colIndex, colIndex - 1)}
                            >
                              {isZh ? "向左移动列" : "Move column left"}
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              className="elo-csv__col-menu-item"
                              disabled={colIndex >= columnCount - 1}
                              onClick={() => handleReorderColumn(colIndex, colIndex + 1)}
                            >
                              {isZh ? "向右移动列" : "Move column right"}
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              className="elo-csv__col-menu-item"
                              onClick={() => handleInsertColumnAt(colIndex)}
                            >
                              {isZh ? "在左侧插入列" : "Insert column left"}
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              className="elo-csv__col-menu-item"
                              onClick={() => handleInsertColumnAt(colIndex + 1)}
                            >
                              {isZh ? "在右侧插入列" : "Insert column right"}
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              className="elo-csv__col-menu-item elo-csv__col-menu-item--danger"
                              onClick={() => handleDeleteColumn(colIndex)}
                            >
                              {isZh ? "删除列" : "Delete column"}
                            </button>
                          </div>
                        ) : null}
                      </div>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {renderedRowIndices.map((actualRowIndex, displayIndex) => {
                const row = doc.rows[actualRowIndex] ?? [];
                return (
                  <tr key={actualRowIndex}>
                    <td className="elo-csv__gutter-td">
                      <div className="elo-csv__gutter-cell">
                        <span>{displayIndex + 1}</span>
                        {!effectiveReadOnly ? (
                          <button
                            type="button"
                            className="elo-csv__row-delete"
                            aria-label={isZh ? `删除第 ${displayIndex + 1} 行` : `Delete row ${displayIndex + 1}`}
                            title={isZh ? "删除行" : "Delete row"}
                            onClick={() => handleDeleteRow(actualRowIndex)}
                          >
                            ×
                          </button>
                        ) : null}
                      </div>
                    </td>
                    {headers.map((_, colIndex) => {
                      const value = row[colIndex] ?? "";
                      const isEditing =
                        editingCell?.rowIndex === actualRowIndex &&
                        editingCell?.columnIndex === colIndex;
                      const isUrl = !isEditing && isWholeCellHttpUrl(value);
                      return (
                        <td
                          key={colIndex}
                          onClick={() => {
                            if (!isEditing) startCellEdit(actualRowIndex, colIndex);
                          }}
                        >
                          {isEditing ? (
                            <input
                              type="text"
                              className="elo-csv__cell-input"
                              aria-label={isZh ? "编辑单元格" : "Edit cell"}
                              autoFocus
                              value={editingCell.draft}
                              onChange={(event) =>
                                setEditingCell((prev) =>
                                  prev ? { ...prev, draft: event.target.value } : null,
                                )
                              }
                              onKeyDown={(event) => {
                                if (event.key === "Enter") {
                                  event.preventDefault();
                                  skipNextBlurCommitRef.current = true;
                                  commitCellEdit(editingCell);
                                } else if (event.key === "Escape") {
                                  event.preventDefault();
                                  skipNextBlurCommitRef.current = true;
                                  setEditingCell(null);
                                }
                              }}
                              onBlur={() => {
                                if (skipNextBlurCommitRef.current) {
                                  skipNextBlurCommitRef.current = false;
                                  return;
                                }
                                commitCellEdit(editingCell);
                              }}
                            />
                          ) : (
                            <div
                              className={`elo-csv__cell${effectiveReadOnly ? " elo-csv__cell--readonly" : ""}`}
                            >
                              {isUrl ? (
                                <a
                                  className="elo-csv__cell-link"
                                  href={value.trim()}
                                  rel="noopener noreferrer"
                                  onClick={(event) => {
                                    event.preventDefault();
                                    event.stopPropagation();
                                    openHttpUrl(value);
                                  }}
                                >
                                  {value.trim()}
                                </a>
                              ) : (
                                value
                              )}
                            </div>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
          {hiddenRowCount > 0 ? (
            <div className="elo-viewer__toolbar" style={{ justifyContent: "center" }}>
              <span className="elo-viewer__badge">
                {isZh
                  ? `已显示 ${renderedRowIndices.length} / ${visibleRowIndices.length} 行`
                  : `Showing ${renderedRowIndices.length} of ${visibleRowIndices.length} rows`}
              </span>
              <button
                type="button"
                className="elo-viewer__btn"
                onClick={() => setVisibleRowLimit((prev) => prev + DEFAULT_VISIBLE_ROW_LIMIT)}
              >
                {isZh
                  ? `加载更多 (+${Math.min(DEFAULT_VISIBLE_ROW_LIMIT, hiddenRowCount)})`
                  : `Load more (+${Math.min(DEFAULT_VISIBLE_ROW_LIMIT, hiddenRowCount)})`}
              </button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
