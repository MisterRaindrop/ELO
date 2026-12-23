import { describe, expect, it } from "vitest";
import {
  buildCsvViewRows,
  classifyRichViewerKind,
  CSV_EDITABLE_MAX_BYTES,
  decodeBase64ToBytes,
  deleteCsvColumn,
  deleteCsvRow,
  detectDelimiter,
  insertCsvColumn,
  insertCsvRow,
  isWholeCellHttpUrl,
  mimeTypeForRichViewerPath,
  parseDelimitedText,
  reorderCsvColumn,
  serializeDelimitedTable,
  toDataUrl,
  updateCsvCell,
} from "./index";

describe("rich viewer file types", () => {
  it.each([
    ["PDF", "pdf", "application/pdf"],
    ["CSV", "csv", "text/csv"],
    ["TSV", "tsv", "text/tab-separated-values"],
    ["PNG", "image", "image/png"],
    ["JPG", "image", "image/jpeg"],
    ["JPEG", "image", "image/jpeg"],
    ["GIF", "image", "image/gif"],
    ["WEBP", "image", "image/webp"],
    ["SVG", "image", "image/svg+xml"],
    ["BMP", "image", "image/bmp"],
    ["ICO", "image", "image/vnd.microsoft.icon"],
    ["AVIF", "image", "image/avif"],
  ])("classifies .%s paths", (extension, kind, mimeType) => {
    const path = `C:\\preview.v1\\file.${extension}`;
    expect(classifyRichViewerKind(path)).toBe(kind);
    expect(mimeTypeForRichViewerPath(path)).toBe(mimeType);
  });

  it.each(["/folder.csv/file", "/folder.pdf/", "archive.pdf.gz", "memo", "file.constructor"])(
    "uses the unknown type for %s",
    (path) => {
      expect(classifyRichViewerKind(path)).toBeNull();
      expect(mimeTypeForRichViewerPath(path)).toBe("application/octet-stream");
    },
  );

  it("decodes binary base64 and builds a typed data URL", () => {
    expect(decodeBase64ToBytes("AAH+/w==")).toEqual(Uint8Array.of(0, 1, 254, 255));
    expect(decodeBase64ToBytes("")).toEqual(new Uint8Array());
    expect(toDataUrl("AAH+/w==", "image/png")).toBe("data:image/png;base64,AAH+/w==");
  });
});

describe("detectDelimiter", () => {
  it("ignores the BOM, leading blank lines and separators inside quoted fields", () => {
    expect(detectDelimiter('\uFEFF\r\n \t \r\n\t\r\nname;"a,b,c\r\nnext,d"')).toBe(";");
    expect(detectDelimiter('name,"say ""yes;or;no"""')).toBe(",");
    expect(detectDelimiter('name\t"a,b;c"\nother\tvalue')).toBe("\t");
    expect(detectDelimiter('"a,b;c\td"')).toBe(",");
    expect(detectDelimiter("\t\n\t")).toBe("\t");
  });

  it("prefers consistent columns, honors TSV paths and accepts explicit overrides", () => {
    expect(detectDelimiter("name;price\ncoffee;1,200\ntea;2,000")).toBe(";");
    expect(detectDelimiter("single column", "auto", "/tmp/data.TsV")).toBe("\t");
    expect(detectDelimiter("a;b", ";", "/tmp/data.tsv")).toBe(";");
    expect(detectDelimiter("a;b", ",")).toBe(",");
  });
});

describe("CSV parsing and serialization", () => {
  it("round-trips BOM, CRLF records, quoted line breaks and escaped quotes", () => {
    const source = '\uFEFFname,note,empty\r\nJia,"one, two\r\nsaid ""yes""",\r\n';
    const doc = parseDelimitedText(source);
    expect(doc).toEqual({
      rows: [
        ["name", "note", "empty"],
        ["Jia", 'one, two\r\nsaid "yes"', ""],
      ],
      delimiter: ",",
      hasBom: true,
      lineEnding: "\r\n",
      trailingNewline: true,
      readOnly: false,
      totalBytes: new TextEncoder().encode(source).byteLength,
    });
    expect(serializeDelimitedTable(doc)).toBe(source);
  });

  it("round-trips TSV with LF records and no final newline", () => {
    const source = 'name\tnote\nJia\t"a\tb\nnext line"';
    const doc = parseDelimitedText(source, { filePath: "/tmp/data.TSV" });
    expect(doc.rows).toEqual([
      ["name", "note"],
      ["Jia", "a\tb\nnext line"],
    ]);
    expect(doc.delimiter).toBe("\t");
    expect(doc.lineEnding).toBe("\n");
    expect(doc.trailingNewline).toBe(false);
    expect(serializeDelimitedTable(doc)).toBe(source);
  });

  it("uses the first record ending even when a quoted field contains an earlier newline", () => {
    const doc = parseDelimitedText('"first\nline";x\r\nsecond;y\n');
    expect(doc.rows).toEqual([
      ["first\nline", "x"],
      ["second", "y"],
    ]);
    expect(doc.lineEnding).toBe("\r\n");
    expect(serializeDelimitedTable(doc)).toBe('"first\nline";x\r\nsecond;y\r\n');
  });

  it("retains empty fields and blank records without adding a phantom final row", () => {
    expect(parseDelimitedText("").rows).toEqual([]);
    expect(parseDelimitedText("\uFEFF").rows).toEqual([]);
    expect(parseDelimitedText("\n\na,,\n").rows).toEqual([[""], [""], ["a", "", ""]]);
    expect(parseDelimitedText("a,").rows).toEqual([["a", ""]]);
    expect(parseDelimitedText('""\n').rows).toEqual([[""]]);
  });

  it("round-trips a final empty record, a literal initial BOM character and a quoted CR", () => {
    const emptyFinalRow = parseDelimitedText('a\n""');
    expect(serializeDelimitedTable(emptyFinalRow)).toBe('a\n""');
    const source = '"\uFEFFliteral";"a\rb"';
    const doc = parseDelimitedText(source);
    expect(doc.hasBom).toBe(false);
    expect(doc.rows).toEqual([["\uFEFFliteral", "a\rb"]]);
    expect(serializeDelimitedTable(doc)).toBe(source);
  });

  it("preserves an empty table after deletion of its final row", () => {
    const doc = parseDelimitedText("\uFEFFname\n");
    const serialized = serializeDelimitedTable({ ...doc, rows: deleteCsvRow(doc.rows, 0) });
    expect(serialized).toBe("\uFEFF");
    expect(parseDelimitedText(serialized).rows).toEqual([]);
  });

  it("measures the inclusive read-only threshold in UTF-8 bytes including the BOM", () => {
    const belowLimit = `\uFEFF${"é".repeat((CSV_EDITABLE_MAX_BYTES - 4) / 2)}`;
    const editable = parseDelimitedText(belowLimit, { delimiter: "," });
    expect(editable.totalBytes).toBe(CSV_EDITABLE_MAX_BYTES - 1);
    expect(editable.readOnly).toBe(false);

    const atLimit = parseDelimitedText(`${belowLimit}a`, { delimiter: "," });
    expect(atLimit.totalBytes).toBe(CSV_EDITABLE_MAX_BYTES);
    expect(atLimit.readOnly).toBe(true);
  });

  it("caps complete records without losing source metadata and reports actual truncation", () => {
    const source = 'a,b\r\n"first\r\nrow",x\r\nlast,y\r\n';
    const doc = parseDelimitedText(source, { maxRows: 2 });
    expect(doc).toMatchObject({
      rows: [
        ["a", "b"],
        ["first\r\nrow", "x"],
      ],
      truncated: true,
      readOnly: false,
      totalBytes: source.length,
      lineEnding: "\r\n",
      trailingNewline: true,
    });
    expect(parseDelimitedText(source, { maxRows: 3 }).truncated).toBeUndefined();
    expect(parseDelimitedText("a,b\nc,d", { maxRows: 1 }).trailingNewline).toBe(false);
    expect(parseDelimitedText(source, { maxRows: 0 })).toMatchObject({ rows: [], truncated: true });
    expect(parseDelimitedText("", { maxRows: 0 }).truncated).toBeUndefined();
  });
});

describe("CSV table edits", () => {
  const rows = [["a", "b", "c"], ["1"], ["x", "y", "z"]];

  it("updates the original row index and fills missing cells without mutating input", () => {
    const updated = updateCsvCell(rows, 1, 2, "3");
    expect(updated).toEqual([
      ["a", "b", "c"],
      ["1", "", "3"],
      ["x", "y", "z"],
    ]);
    expect(updated[0]).toBe(rows[0]);
    expect(rows[1]).toEqual(["1"]);
  });

  it("inserts a blank row at a table position and deletes rows immutably", () => {
    const inserted = insertCsvRow(rows, 1);
    expect(inserted).toEqual([["a", "b", "c"], ["", "", ""], ["1"], ["x", "y", "z"]]);
    expect(deleteCsvRow(inserted, 1)).toEqual(rows);
    expect(insertCsvRow([], 0)).toEqual([[""]]);
    expect(rows).toHaveLength(3);
  });

  it("inserts, deletes and moves columns across ragged rows without mutating input", () => {
    expect(insertCsvColumn(rows, 2)).toEqual([
      ["a", "b", "", "c"],
      ["1", "", ""],
      ["x", "y", "", "z"],
    ]);
    expect(deleteCsvColumn(rows, 1)).toEqual([["a", "c"], ["1"], ["x", "z"]]);
    expect(reorderCsvColumn(rows, 0, 2)).toEqual([
      ["b", "c", "a"],
      ["", "", "1"],
      ["y", "z", "x"],
    ]);
    expect(reorderCsvColumn(rows, 2, 0)).toEqual([
      ["c", "a", "b"],
      ["", "1"],
      ["z", "x", "y"],
    ]);
    expect(rows).toEqual([["a", "b", "c"], ["1"], ["x", "y", "z"]]);
  });

  it("leaves the input reference intact for invalid indices and unchanged edits", () => {
    expect(updateCsvCell(rows, 0, 0, "a")).toBe(rows);
    expect(updateCsvCell(rows, 0, 3, "d")).toBe(rows);
    expect(insertCsvRow(rows, -1)).toBe(rows);
    expect(deleteCsvRow(rows, 1.5)).toBe(rows);
    expect(insertCsvColumn(rows, 4)).toBe(rows);
    expect(deleteCsvColumn(rows, -1)).toBe(rows);
    expect(reorderCsvColumn(rows, 0, 6)).toBe(rows);
    expect(reorderCsvColumn(rows, 1, 1)).toBe(rows);
  });
});

describe("buildCsvViewRows", () => {
  it("filters case-insensitively and sorts numeric values while keeping source indices", () => {
    const rows = [
      ["Label", "Value"],
      ["Apples", "10"],
      ["PEARS", "-2.5"],
      ["Grapes", "2"],
      ["Plums", "20"],
    ];
    expect(buildCsvViewRows(rows, { hasHeader: true, filterQuery: "ES", sortColumn: 1 })).toEqual({
      headers: ["Label", "Value"],
      visibleRowIndices: [3, 1],
    });
    expect(buildCsvViewRows(rows, { hasHeader: true, sortColumn: 1, sortDirection: "desc" }).visibleRowIndices).toEqual(
      [4, 1, 3, 2],
    );
    expect(rows.map((row) => row[1])).toEqual(["Value", "10", "-2.5", "2", "20"]);
  });

  it("uses locale-aware natural text ordering and preserves the source order of ties", () => {
    const rows = [["Item 10"], ["ÍTEM 2"], ["item 2", "extra"]];
    expect(buildCsvViewRows(rows, { hasHeader: false, sortColumn: 0 })).toEqual({
      headers: ["Column 1", "Column 2"],
      visibleRowIndices: [1, 2, 0],
    });
    expect(buildCsvViewRows(rows, { hasHeader: true, sortColumn: 4 })).toEqual({
      headers: ["Item 10", "Column 2"],
      visibleRowIndices: [1, 2],
    });
  });
});

describe("isWholeCellHttpUrl", () => {
  it.each(["https://example.com/path?q=one%20two#x", " HTTP://localhost:8080/ ", "https://[::1]:8443/"])(
    "recognizes %s",
    (value) => expect(isWholeCellHttpUrl(value)).toBe(true),
  );

  it.each([
    "see https://example.com",
    "https://example.com and more",
    "https://example.com\nhttps://other.example",
    "https:///example.com",
    "https://",
    "https://example.com:invalid",
    "//example.com",
    "ftp://example.com",
  ])("rejects %s", (value) => expect(isWholeCellHttpUrl(value)).toBe(false));
});
