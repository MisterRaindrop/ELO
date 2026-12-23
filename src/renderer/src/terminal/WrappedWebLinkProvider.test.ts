// @vitest-environment jsdom

import headless from "@xterm/headless";
import type { IBufferCell, IBufferLine, ILink, Terminal } from "@xterm/xterm";
import { describe, expect, it, vi } from "vitest";
import {
  normalizeCopiedWrappedUrl,
  resolveCopiedWebLink,
  WrappedWebLinkProvider,
} from "./WrappedWebLinkProvider";
import { modernUnicodeWidths } from "../../../shared/unicode-widths";

interface FakeLine {
  text: string;
  isWrapped: boolean;
}

function createTerminal(
  lines: FakeLine[],
  columns: number,
  selection?: { start: { x: number; y: number }; end: { x: number; y: number } },
): Terminal {
  const bufferLines = lines.map(({ text, isWrapped }) => {
    const cells = Array.from({ length: columns }, (_, index) => text[index] ?? "");
    return {
      isWrapped,
      length: columns,
      translateToString: (trimRight?: boolean) => (trimRight ? text.trimEnd() : text),
      getCell: (index: number, reusable?: IBufferCell) => {
        const character = cells[index] ?? "";
        const cell = reusable ?? ({} as IBufferCell);
        Object.assign(cell, {
          getChars: () => character,
          getWidth: () => 1,
        });
        return cell;
      },
    } as IBufferLine;
  });

  return {
    cols: columns,
    buffer: {
      active: {
        getLine: (index: number) => bufferLines[index],
      },
    },
    getSelectionPosition: () => selection,
  } as unknown as Terminal;
}

function linksAt(provider: WrappedWebLinkProvider, line: number): ILink[] | undefined {
  let result: ILink[] | undefined;
  provider.provideLinks(line, (links) => {
    result = links;
  });
  return result;
}

describe("WrappedWebLinkProvider", () => {
  it("treats a hard-wrapped URL as one clickable link from every row", () => {
    const terminal = createTerminal(
      [
        { text: "https://example.com/", isWrapped: false },
        { text: "a-very-long-url-part", isWrapped: false },
        { text: "?ref_type=heads", isWrapped: false },
      ],
      20,
    );
    const activate = vi.fn();
    const provider = new WrappedWebLinkProvider(terminal, activate);

    const firstRowLink = linksAt(provider, 1)?.[0];
    const secondRowLink = linksAt(provider, 2)?.[0];

    expect(firstRowLink?.text).toBe("https://example.com/a-very-long-url-part?ref_type=heads");
    expect(secondRowLink?.text).toBe(firstRowLink?.text);
    expect(secondRowLink?.range).toEqual({
      start: { x: 1, y: 1 },
      end: { x: 15, y: 3 },
    });

    const event = new MouseEvent("click");
    secondRowLink?.activate(event, secondRowLink.text);
    expect(activate).toHaveBeenCalledWith(event, firstRowLink?.text);
  });

  it("keeps supporting native terminal soft wraps", () => {
    const terminal = createTerminal(
      [
        { text: "Open https://example", isWrapped: false },
        { text: ".com/path", isWrapped: true },
      ],
      20,
    );
    const provider = new WrappedWebLinkProvider(terminal, vi.fn());

    expect(linksAt(provider, 2)?.[0]?.text).toBe("https://example.com/path");
  });

  it("joins copied URL rows without changing ordinary multiline text", () => {
    expect(
      normalizeCopiedWrappedUrl("https://example.com/a-very-\nlong-path?ref_type=heads"),
    ).toBe("https://example.com/a-very-long-path?ref_type=heads");
    expect(normalizeCopiedWrappedUrl("first line\nsecond line")).toBeUndefined();
  });

  it("copies the whole link when only one physical row can be selected", () => {
    const terminal = createTerminal(
      [
        { text: "https://example.com/", isWrapped: false },
        { text: "a-very-long-url-part", isWrapped: false },
        { text: "?ref_type=heads", isWrapped: false },
      ],
      20,
      { start: { x: 0, y: 0 }, end: { x: 20, y: 0 } },
    );

    expect(resolveCopiedWebLink(terminal, "https://example.com/")).toBe(
      "https://example.com/a-very-long-url-part?ref_type=heads",
    );
  });

  it("joins TUI hard-wrapped URLs with leading indent and excludes indent from clickable ranges", () => {
    const terminal = createTerminal(
      [
        { text: "https://example.test/ab", isWrapped: false },
        { text: "  cd?q=1#x", isWrapped: false },
      ],
      23,
    );
    const provider = new WrappedWebLinkProvider(terminal, vi.fn());

    const row1 = linksAt(provider, 1);
    const row2 = linksAt(provider, 2);

    expect(row1).toHaveLength(1);
    expect(row1![0].text).toBe("https://example.test/abcd?q=1#x");
    expect(row1![0].range).toEqual({
      start: { x: 1, y: 1 },
      end: { x: 23, y: 1 },
    });

    expect(row2).toHaveLength(1);
    expect(row2![0].text).toBe("https://example.test/abcd?q=1#x");
    // Columns 1..2 are the 2-space layout indent and must NOT be clickable.
    expect(row2![0].range).toEqual({
      start: { x: 3, y: 2 },
      end: { x: 10, y: 2 },
    });
  });

  it("handles 4-line and 33-line hard-wrapped URLs across every row", () => {
    const fourLineTerminal = createTerminal(
      [
        { text: "  https://example.te", isWrapped: false },
        { text: "  st/segment-one/seg", isWrapped: false },
        { text: "  ment-two/segment-3", isWrapped: false },
        { text: "  ?a=1&b=2 done", isWrapped: false },
      ],
      20,
    );
    const fourProvider = new WrappedWebLinkProvider(fourLineTerminal, vi.fn());
    for (let row = 1; row <= 4; row += 1) {
      expect(linksAt(fourProvider, row)?.[0]?.text).toBe(
        "https://example.test/segment-one/segment-two/segment-3?a=1&b=2",
      );
    }
    expect(linksAt(fourProvider, 4)?.[0]?.range).toEqual({
      start: { x: 3, y: 4 },
      end: { x: 10, y: 4 },
    });

    const parts = [
      "https://e.io/",
      ...Array.from({ length: 31 }, (_, i) => `seg${String(i).padStart(2, "0")}abcdefg/`),
      "end?ok=1",
    ];
    const thirtyThreeLineTerminal = createTerminal(
      parts.map((text) => ({ text, isWrapped: false })),
      13,
    );
    const longProvider = new WrappedWebLinkProvider(thirtyThreeLineTerminal, vi.fn());
    const expectedFull = parts.join("");
    expect(linksAt(longProvider, 1)?.[0]?.text).toBe(expectedFull);
    expect(linksAt(longProvider, 33)?.[0]?.text).toBe(expectedFull);
  });

  it("does not falsely join unrelated next-line prose, a second URL, or blank lines", () => {
    const nextWordTerminal = createTerminal(
      [
        { text: "https://example.test/ab", isWrapped: false },
        { text: "Next", isWrapped: false },
      ],
      23,
    );
    const nextWordProvider = new WrappedWebLinkProvider(nextWordTerminal, vi.fn());
    expect(linksAt(nextWordProvider, 1)?.[0]?.text).toBe("https://example.test/ab");
    expect(linksAt(nextWordProvider, 2)).toBeUndefined();

    const secondUrlTerminal = createTerminal(
      [
        { text: "https://example.test/ab", isWrapped: false },
        { text: "https://other.test/cd", isWrapped: false },
      ],
      23,
    );
    const secondUrlProvider = new WrappedWebLinkProvider(secondUrlTerminal, vi.fn());
    expect(linksAt(secondUrlProvider, 1)?.[0]?.text).toBe("https://example.test/ab");
    expect(linksAt(secondUrlProvider, 2)?.[0]?.text).toBe("https://other.test/cd");

    const blankLineTerminal = createTerminal(
      [
        { text: "https://example.test/ab", isWrapped: false },
        { text: "", isWrapped: false },
        { text: "cd?q=1", isWrapped: false },
      ],
      23,
    );
    const blankLineProvider = new WrappedWebLinkProvider(blankLineTerminal, vi.fn());
    expect(linksAt(blankLineProvider, 1)?.[0]?.text).toBe("https://example.test/ab");
    expect(linksAt(blankLineProvider, 3)).toBeUndefined();
  });

  it("stops URLs before CJK text/punctuation while preserving balanced parens and internal semicolons", () => {
    const cases: Array<[string, string]> = [
      ["https://example.test/a。现在启动", "https://example.test/a"],
      ["访问https://example.test/a现在启动", "https://example.test/a"],
      ["https://example.test/?x=(one)&y=2#part;", "https://example.test/?x=(one)&y=2#part"],
      ["https://en.wikipedia.org/wiki/Foo_(bar)", "https://en.wikipedia.org/wiki/Foo_(bar)"],
      ["(https://en.wikipedia.org/wiki/Foo_(bar)).", "https://en.wikipedia.org/wiki/Foo_(bar)"],
      ["[doc](https://example.test/?x=(one)&y=2#part)", "https://example.test/?x=(one)&y=2#part"],
      ["https://example.test/a;v=1?b=2;c=3;", "https://example.test/a;v=1?b=2;c=3"],
      ["https://example.test/café/Über", "https://example.test/café/Über"],
    ];

    for (const [line, expected] of cases) {
      const terminal = createTerminal([{ text: line, isWrapped: false }], 80);
      const provider = new WrappedWebLinkProvider(terminal, vi.fn());
      expect(linksAt(provider, 1)?.[0]?.text, `input: ${line}`).toBe(expected);
    }
  });

  it("rejects unsafe multiline joins in normalizeCopiedWrappedUrl and tiny partial selections in resolveCopiedWebLink", () => {
    expect(normalizeCopiedWrappedUrl("https://example.test/a\n\nb")).toBeUndefined();
    expect(normalizeCopiedWrappedUrl("https://a.test/1\nhttps://b.test/2")).toBeUndefined();
    expect(normalizeCopiedWrappedUrl("https://example.test/ab\nNext")).toBeUndefined();
    expect(normalizeCopiedWrappedUrl("https://example.test/ab\n#heading")).toBeUndefined();
    expect(normalizeCopiedWrappedUrl("https://example.test/a。\n现在启动")).toBeUndefined();
    expect(normalizeCopiedWrappedUrl("https://example.test/ab\n  cd?q=1#x")).toBe(
      "https://example.test/abcd?q=1#x",
    );

    // Tiny partial selection inside a wrapped URL must NOT expand into the full URL.
    const partialTerminal = createTerminal(
      [
        { text: "https://example.com/", isWrapped: false },
        { text: "a-very-long-url-part", isWrapped: false },
        { text: "?ref_type=heads", isWrapped: false },
      ],
      20,
      { start: { x: 0, y: 1 }, end: { x: 1, y: 1 } },
    );
    expect(resolveCopiedWebLink(partialTerminal, "a")).toBeUndefined();

    // Selection including prose before URL must NOT mutate selection into just the URL.
    const proseTerminal = createTerminal(
      [
        { text: "See https://ex.io/ab", isWrapped: false },
        { text: "  cd?q=1", isWrapped: false },
      ],
      20,
      { start: { x: 0, y: 0 }, end: { x: 20, y: 0 } },
    );
    expect(resolveCopiedWebLink(proseTerminal, "See https://ex.io/ab")).toBeUndefined();
  });

  it("clamps alternate-buffer reads to visible terminal.cols after narrowing", async () => {
    const term = new headless.Terminal({ cols: 40, rows: 4, allowProposedApi: true });
    term.unicode.register(modernUnicodeWidths);
    term.unicode.activeVersion = modernUnicodeWidths.version;
    try {
      await new Promise<void>((resolve) =>
        term.write("\x1b[?1049hhttps://example.test/very-long-tail", resolve),
      );
      term.resize(20, 4);
      const provider = new WrappedWebLinkProvider(term as unknown as Terminal, vi.fn());
      const found = linksAt(provider, 1);
      expect(found).toHaveLength(1);
      expect(found![0].text).toBe("https://example.test");
      expect(found![0].range.end.x).toBeLessThanOrEqual(20);
    } finally {
      term.dispose();
    }
  });
});
