import { classifyRichViewerKind, CSV_EDITABLE_MAX_BYTES } from "./viewer-types";

export type CsvDelimiter = "," | ";" | "\t";
export type CsvDelimiterChoice = "auto" | CsvDelimiter;

type CsvLineEnding = "\r\n" | "\n";

export type CsvDocument = {
  rows: string[][];
  delimiter: CsvDelimiter;
  hasBom: boolean;
  lineEnding: CsvLineEnding;
  trailingNewline: boolean;
  readOnly: boolean;
  totalBytes: number;
  truncated?: boolean;
};

type CsvRecord = {
  cells: string[];
  lineEnding?: CsvLineEnding;
  separatorCounts?: Record<CsvDelimiter, number>;
};

const BOM = "\uFEFF";
const DELIMITERS: readonly CsvDelimiter[] = [",", ";", "\t"];
const DELIMITER_SAMPLE_ROWS = 20;
const cellCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function isDelimiter(character: string): character is CsvDelimiter {
  return character === "," || character === ";" || character === "\t";
}

// With no chosen delimiter, count each candidate outside quotes in the same scan.
function* readRecords(text: string, delimiter?: CsvDelimiter): Generator<CsvRecord> {
  let cells: string[] = [];
  let separatorCounts = delimiter === undefined ? { ",": 0, ";": 0, "\t": 0 } : undefined;
  let recordStart = 0;
  let fieldStart = 0;
  let chunkStart = 0;
  let fieldPrefix = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const character = text[i];
    if (inQuotes) {
      if (character === '"') {
        fieldPrefix += text.slice(chunkStart, i);
        if (text[i + 1] === '"') {
          fieldPrefix += '"';
          i++;
        } else {
          inQuotes = false;
        }
        chunkStart = i + 1;
      }
      continue;
    }
    if (character === '"' && i === fieldStart) {
      inQuotes = true;
      chunkStart = i + 1;
      continue;
    }

    const isSeparator = isDelimiter(character) && (delimiter === undefined || character === delimiter);
    if (!isSeparator && character !== "\r" && character !== "\n") continue;

    cells.push(fieldPrefix + text.slice(chunkStart, i));
    if (isSeparator) {
      if (separatorCounts) separatorCounts[character]++;
    } else {
      const lineEnding = character === "\r" && text[i + 1] === "\n" ? "\r\n" : "\n";
      if (lineEnding === "\r\n") i++;
      yield { cells, lineEnding, separatorCounts };
      cells = [];
      separatorCounts = delimiter === undefined ? { ",": 0, ";": 0, "\t": 0 } : undefined;
      recordStart = i + 1;
    }
    fieldStart = i + 1;
    chunkStart = fieldStart;
    fieldPrefix = "";
  }

  if (recordStart < text.length) {
    cells.push(fieldPrefix + text.slice(chunkStart));
    yield { cells, separatorCounts };
  }
}

export function detectDelimiter(text: string, preferred: CsvDelimiterChoice = "auto", filePath?: string): CsvDelimiter {
  if (preferred !== "auto") return preferred;
  if (filePath !== undefined && classifyRichViewerKind(filePath) === "tsv") return "\t";

  const samples: Record<CsvDelimiter, number>[] = [];
  const content = text.startsWith(BOM) ? text.slice(1) : text;
  let hasBlankTabRecords = false;
  for (const { cells, separatorCounts } of readRecords(content)) {
    if (!separatorCounts) continue;
    if (separatorCounts[","] === 0 && separatorCounts[";"] === 0 && cells.every((cell) => cell.trim() === "")) {
      hasBlankTabRecords ||= separatorCounts["\t"] > 0;
      continue;
    }
    samples.push(separatorCounts);
    if (samples.length === DELIMITER_SAMPLE_ROWS) break;
  }

  if (samples.length === 0 && hasBlankTabRecords) return "\t";

  // Prefer a consistent number of columns, then the greater number of columns.
  let bestDelimiter: CsvDelimiter = ",";
  let bestFrequency = 0;
  let bestCount = 0;
  for (const candidate of DELIMITERS) {
    const frequencies = new Map<number, number>();
    for (const sample of samples) {
      const count = sample[candidate];
      if (count === 0) continue;
      const frequency = (frequencies.get(count) ?? 0) + 1;
      frequencies.set(count, frequency);
      if (frequency > bestFrequency || (frequency === bestFrequency && count > bestCount)) {
        bestDelimiter = candidate;
        bestFrequency = frequency;
        bestCount = count;
      }
    }
  }
  return bestDelimiter;
}

export function parseDelimitedText(
  text: string,
  options: { delimiter?: CsvDelimiterChoice; filePath?: string; maxRows?: number } = {},
): CsvDocument {
  const hasBom = text.startsWith(BOM);
  const content = hasBom ? text.slice(1) : text;
  const delimiter = detectDelimiter(text, options.delimiter, options.filePath);
  const totalBytes = new TextEncoder().encode(text).byteLength;
  const maxRows = Math.max(0, Math.trunc(options.maxRows ?? Infinity));
  const rows: string[][] = [];
  let lineEnding: CsvLineEnding | undefined;
  let trailingNewline = false;
  let truncated = false;

  for (const record of readRecords(content, delimiter)) {
    lineEnding ??= record.lineEnding;
    if (rows.length >= maxRows) {
      truncated = true;
      trailingNewline = content.endsWith("\n") || content.endsWith("\r");
      break;
    }
    rows.push(record.cells);
    trailingNewline = record.lineEnding !== undefined;
  }

  return {
    rows,
    delimiter,
    hasBom,
    lineEnding: lineEnding ?? "\n",
    trailingNewline,
    readOnly: totalBytes >= CSV_EDITABLE_MAX_BYTES,
    totalBytes,
    ...(truncated ? { truncated } : {}),
  };
}

export function serializeDelimitedTable(doc: CsvDocument): string {
  const { rows, delimiter, lineEnding, hasBom, trailingNewline } = doc;
  const records = rows.map((row, index) => {
    // An empty final record needs quotes to survive parsing without a record terminator.
    if (index === rows.length - 1 && !trailingNewline && (row.length === 0 || (row.length === 1 && row[0] === ""))) {
      return '""';
    }
    return row
      .map((cell, column) => {
        const startsWithBom = !hasBom && index === 0 && column === 0 && cell.startsWith(BOM);
        return startsWithBom || cell.includes(delimiter) || /["\r\n]/u.test(cell)
          ? `"${cell.replaceAll('"', '""')}"`
          : cell;
      })
      .join(delimiter);
  });
  const finalNewline = trailingNewline && records.length > 0 ? lineEnding : "";
  return (hasBom ? BOM : "") + records.join(lineEnding) + finalNewline;
}

function countColumns(rows: string[][]): number {
  return rows.reduce((width, row) => Math.max(width, row.length), 0);
}

function isIndex(index: number, length: number): boolean {
  return Number.isInteger(index) && index >= 0 && index < length;
}

export function updateCsvCell(rows: string[][], rowIndex: number, columnIndex: number, value: string): string[][] {
  if (!isIndex(rowIndex, rows.length) || !isIndex(columnIndex, countColumns(rows))) return rows;
  const row = rows[rowIndex];
  if (row[columnIndex] === value) return rows;

  const updatedRow = row.slice();
  while (updatedRow.length < columnIndex) updatedRow.push("");
  updatedRow[columnIndex] = value;
  const updatedRows = rows.slice();
  updatedRows[rowIndex] = updatedRow;
  return updatedRows;
}

export function insertCsvRow(rows: string[][], rowIndex: number): string[][] {
  if (!isIndex(rowIndex, rows.length + 1)) return rows;
  const row: string[] = Array.from({ length: Math.max(1, countColumns(rows)) }, () => "");
  return [...rows.slice(0, rowIndex), row, ...rows.slice(rowIndex)];
}

export function deleteCsvRow(rows: string[][], rowIndex: number): string[][] {
  if (!isIndex(rowIndex, rows.length)) return rows;
  return [...rows.slice(0, rowIndex), ...rows.slice(rowIndex + 1)];
}

export function insertCsvColumn(rows: string[][], columnIndex: number): string[][] {
  if (!isIndex(columnIndex, countColumns(rows) + 1)) return rows;
  return rows.map((row) => {
    const updatedRow = row.slice();
    while (updatedRow.length < columnIndex) updatedRow.push("");
    updatedRow.splice(columnIndex, 0, "");
    return updatedRow;
  });
}

export function deleteCsvColumn(rows: string[][], columnIndex: number): string[][] {
  if (!isIndex(columnIndex, countColumns(rows))) return rows;
  return rows.map((row) => {
    if (columnIndex >= row.length) return row;
    return [...row.slice(0, columnIndex), ...row.slice(columnIndex + 1)];
  });
}

export function reorderCsvColumn(rows: string[][], fromIndex: number, toIndex: number): string[][] {
  const width = countColumns(rows);
  if (!isIndex(fromIndex, width) || !isIndex(toIndex, width) || fromIndex === toIndex) return rows;
  return rows.map((row) => {
    if (row.length <= Math.min(fromIndex, toIndex)) return row;
    const updatedRow = row.slice();
    const [cell = ""] = updatedRow.splice(fromIndex, 1);
    while (updatedRow.length < toIndex) updatedRow.push("");
    updatedRow.splice(toIndex, 0, cell);
    return updatedRow;
  });
}

function numericCellValue(cell: string): number | undefined {
  if (cell.trim() === "") return undefined;
  const value = Number(cell);
  return Number.isFinite(value) ? value : undefined;
}

function compareCells(left: string, right: string): number {
  const leftNumber = numericCellValue(left);
  const rightNumber = numericCellValue(right);
  if (leftNumber !== undefined) return rightNumber === undefined ? -1 : leftNumber - rightNumber;
  if (rightNumber !== undefined) return 1;
  return cellCollator.compare(left, right);
}

export function buildCsvViewRows(
  rows: string[][],
  options: { hasHeader: boolean; filterQuery?: string; sortColumn?: number | null; sortDirection?: "asc" | "desc" },
): { headers: string[]; visibleRowIndices: number[] } {
  const { hasHeader, filterQuery = "", sortColumn, sortDirection = "asc" } = options;
  const width = countColumns(rows);
  const headerRow = hasHeader ? rows[0] : undefined;
  const headers = Array.from({ length: width }, (_, column) => headerRow?.[column] ?? `Column ${column + 1}`);
  const query = filterQuery.toLowerCase();
  const visibleRowIndices: number[] = [];
  for (let i = hasHeader ? 1 : 0; i < rows.length; i++) {
    if (!query || rows[i].some((cell) => cell.toLowerCase().includes(query))) visibleRowIndices.push(i);
  }
  if (sortColumn != null && isIndex(sortColumn, width)) {
    const direction = sortDirection === "desc" ? -1 : 1;
    visibleRowIndices.sort(
      (left, right) => direction * compareCells(rows[left][sortColumn] ?? "", rows[right][sortColumn] ?? ""),
    );
  }
  return { headers, visibleRowIndices };
}

export function isWholeCellHttpUrl(value: string): boolean {
  const target = value.trim();
  if (!/^https?:\/\/[^/?#\s]\S*$/iu.test(target) || target.includes("\\")) return false;
  try {
    return new URL(target).hostname !== "";
  } catch {
    return false;
  }
}
