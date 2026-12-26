import { describe, expect, it } from "vitest";
import { ScreenHistory } from "./ScreenHistory";

describe("ScreenHistory", () => {
  it("joins overlapping full-screen pages in both directions", () => {
    const history = new ScreenHistory();
    history.record(["first line of output", "second line of output", "third line of output"]);
    history.expectMovement("down");
    history.record(["second line of output", "third line of output", "fourth line of output"]);
    expect(history.text).toBe("first line of output\nsecond line of output\nthird line of output\nfourth line of output");
    history.expectMovement("up");
    history.record(["first line of output", "second line of output", "third line of output"]);
    history.expectMovement("up");
    history.record(["zero line of output", "first line of output", "second line of output"]);
    expect(history.text).toBe("zero line of output\nfirst line of output\nsecond line of output\nthird line of output\nfourth line of output");
  });

  it("updates in place and ignores repeated frames", () => {
    const history = new ScreenHistory();
    history.record(["fixed header line here", "fixed body line here", "working"]);
    history.record(["fixed header line here", "fixed body line here", "complete"]);
    history.record(["fixed header line here", "fixed body line here", "complete"]);
    expect(history.text).toBe("fixed header line here\nfixed body line here\ncomplete");
  });

  it("preserves the last unique row when a long passive scroll overlaps only separators", () => {
    const history = new ScreenHistory();
    const separator = "----------------";
    const previous = [
      ...Array<string>(3).fill(separator),
      ...Array.from({ length: 10 }, (_, i) => `old-content-${i}`),
      ...Array<string>(11).fill(separator),
    ];
    const next = Array.from({ length: 13 }, (_, i) => `new-content-${i}`);
    history.recordTrimmed(previous);
    history.recordTrimmed([...previous.slice(13), ...next]);
    expect(history.currentPageStart).toBe(13);
    expect(history.text.split("\n")).toEqual([...previous, ...next]);
    expect(history.hasGaps).toBe(false);
  });

  it("archives tied displacements with a gap instead of overwriting either page", () => {
    const history = new ScreenHistory();
    const a = "repeated line A", b = "repeated line B";
    history.record([a, b, a, b, a]);
    history.record([b, a, b, a, b]);
    expect(history.hasGaps).toBe(true);
    expect(history.text.split("\n").slice(0, 5)).toEqual([a, b, a, b, a]);
    expect(history.text.split("\n").slice(-5)).toEqual([b, a, b, a, b]);
  });

  it("keeps repeated separators stable on a hot redraw and follows an explicit page turn", () => {
    const history = new ScreenHistory();
    const rows = Array<string>(60).fill("----------------");
    rows[59] = "progress 0";
    history.recordTrimmed(rows);
    for (let frame = 1; frame <= 60; frame++) {
      rows[59] = `progress ${frame}`;
      history.recordTrimmed(rows);
    }
    expect(history.lineCount).toBe(60);
    expect(history.text.split("\n").at(-1)).toBe("progress 60");
    history.expectMovement("down");
    history.record([...rows.slice(9), ...Array.from({ length: 9 }, (_, i) => `next page ${i}`)]);
    expect(history.currentPageStart).toBe(9);
    expect(history.selectedText(59, 0, 60, 11)).toBe("progress 60\nnext page 0");
  });

  it("marks discontinuities instead of fabricating missing content", () => {
    const history = new ScreenHistory();
    history.record(["first old line here", "second old line here"]);
    history.expectMovement("down");
    history.record(["first new line here", "second new line here"]);
    expect(history.hasGaps).toBe(true);
    expect(history.text).toContain("first old line here");
    expect(history.text).toContain("first new line here");
  });

  it("keeps a selected line on screen when the rest of a live page redraws", () => {
    const history = new ScreenHistory();
    history.record(["busy 1", "你好 COPY", "time 1"]);
    const offset = history.record(["busy 2", "你好 COPY", "time 2"], undefined, 1);
    expect(offset + 1).toBe(history.currentPageStart + 1);
    expect(history.selectedText(offset + 1, 5, offset + 1, 9)).toBe("COPY");
    expect(history.hasGaps).toBe(true);
    history.expectMovement("down");
    expect(history.record(["new 1", "你好 COPY", "new 2"], undefined, 1)).toBe(0);
  });

  it("revisiting a retained page does not duplicate it", () => {
    const history = new ScreenHistory();
    const first = ["first old line here", "second old line here"];
    const second = ["first new line here", "second new line here"];
    history.record(first);
    history.expectMovement("down");
    history.record(second);
    const length = history.lineCount;
    history.expectMovement("up");
    history.record(first);
    expect(history.lineCount).toBe(length);
  });

  it("keeps page direction through unchanged redraw frames", () => {
    const history = new ScreenHistory();
    const current = ["current first line", "current second line"];
    history.record(current);
    history.expectMovement("up");
    history.record(current);
    history.record(["older first line", "older second line"]);
    expect(history.text.startsWith("older first line\nolder second line")).toBe(true);
  });

  it("bounds the retained screen archive", () => {
    const history = new ScreenHistory(5);
    history.record(["first old line here", "second old line here"]);
    history.record(["first new line here", "second new line here", "third new line here"]);
    expect(history.lineCount).toBeLessThanOrEqual(5);
    history.record(["another new first line", "another new second line"]);
    expect(history.text).toContain("本地缓存上限");
  });

  it("copies an exact range across captured pages in either drag direction", () => {
    const history = new ScreenHistory();
    history.record(["alpha one", "beta two", "gamma three"]);
    history.record(["beta two", "gamma three", "delta four"]);
    expect(history.selectedText(0, 6, 3, 5)).toBe("one\nbeta two\ngamma three\ndelta");
    expect(history.selectedText(3, 5, 0, 6)).toBe("one\nbeta two\ngamma three\ndelta");
  });

  it("uses terminal cells when clipping a wide Chinese character", () => {
    const history = new ScreenHistory();
    history.record(["甲B"], [["甲", "", "B"]]);
    expect(history.selectedText(0, 0, 0, 2)).toBe("甲");
    expect(history.selectedText(0, 0, 0, 3)).toBe("甲B");
  });
  it.each([true, false])("copies display columns with CJK and internal blanks (captured cells: %s)", (captured) => {
    const history = new ScreenHistory();
    history.record(["甲  B  ", "乙 C   "], captured ? [["甲", "", " ", " ", "B", " ", " "], ["乙", "", " ", "C", " ", " ", " "]] : undefined);
    expect(history.selectedText(0, 2, 0, 7)).toBe("  B");
    expect(history.selectedText(0, 0, 1, 7)).toBe("甲  B\n乙 C");
    expect(history.selectedText(1, 7, 0, 0)).toBe("甲  B\n乙 C");
    expect(history.selectedText(0, 0, 0, 1)).toBe("甲");
    expect(history.selectedText(0, 1, 0, 5)).toBe("甲  B");
  });

});
