import { describe, expect, it } from "vitest";
import { ShellMarks } from "./shell-marks";

describe("shell marks", () => {
  it("reads prompt, command and end marks with either terminator, also split across chunks", () => {
    const marks = new ShellMarks();
    expect(marks.scan("hello", 1, 1)).toEqual([]);
    expect(marks.scan("\x1b]133;D;0\x07\x1b]7;file://h/x\x07\x1b]13", 2, 2)).toEqual(["D"]);
    expect(marks.last).toBe("D");
    expect(marks.scan("3;A\x07$ ", 3, 3)).toEqual(["A"]);
    expect(marks).toMatchObject({ last: "A", lastPromptAtMs: 3 });
    expect(marks.scan("ls\r\n\x1b]133;C\x1b\\", 4, 4)).toEqual(["C"]);
    expect(marks).toMatchObject({ last: "C", lastPromptAtMs: 3 });
    // Other OSC sequences and other escapes are not marks.
    expect(marks.scan("\x1b]0;title\x07\x1b[2J\x1b", 5, 5)).toEqual([]);
    expect(marks.scan("[0m]133;A\x07", 6, 6)).toEqual([]);
    expect(marks.last).toBe("C");
    // A mark split right after its escape still counts.
    expect(marks.scan("\x1b", 7, 7)).toEqual([]);
    expect(marks.scan("]133;A\x07", 8, 8)).toEqual(["A"]);
  });
});
