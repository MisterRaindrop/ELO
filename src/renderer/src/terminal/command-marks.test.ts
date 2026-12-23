import { describe, expect, it } from "vitest";
import headless from "@xterm/headless";
import type { Terminal } from "@xterm/xterm";
import { CommandMarks } from "./command-marks";

const A = "\x1b]133;A\x07";
const C = "\x1b]133;C\x07";
const D = (code: number): string => `\x1b]133;D;${code}\x07`;

async function shell(): Promise<{ terminal: Terminal; marks: CommandMarks; write(data: string): Promise<void> }> {
  const terminal = new headless.Terminal({ cols: 40, rows: 5, scrollback: 500, allowProposedApi: true }) as unknown as Terminal;
  const marks = new CommandMarks(terminal);
  const write = (data: string): Promise<void> => new Promise((resolve) => terminal.write(data, resolve));
  return { terminal, marks, write };
}

/** A prompt, a typed command, Enter, its output, and the shell's next prompt — as zsh prints them. */
const command = (typed: string, output: string[], code = 0): string =>
  `${A}$ ${typed}\r\n${C}${output.map((line) => `${line}\r\n`).join("")}${D(code)}`;

describe("command marks", () => {
  it("copies the newest finished command's output", async () => {
    const { marks, write } = await shell();
    await write(command("ls", ["a.txt", "b.txt"]) + command("echo hi", ["hi"]) + `${A}$ `);
    expect(marks.count).toBe(3);
    expect(marks.outputText()).toBe("hi");
  });

  it("steps to earlier prompts and copies the output of the one stepped to", async () => {
    const { terminal, marks, write } = await shell();
    const long = Array.from({ length: 12 }, (_, index) => `line ${index}`);
    await write(command("first", long) + command("second", ["two"]) + command("third", long) + `${A}$ `);
    expect(marks.step("previous")).toBe(true);
    expect(terminal.buffer.active.getLine(terminal.buffer.active.viewportY)?.translateToString(true)).toBe("$ third");
    expect(marks.step("previous")).toBe(true);
    expect(terminal.buffer.active.getLine(terminal.buffer.active.viewportY)?.translateToString(true)).toBe("$ second");
    expect(marks.outputText()).toBe("two");
    expect(marks.step("previous")).toBe(true);
    expect(marks.outputText()).toBe(long.join("\n"));
    expect(marks.step("next")).toBe(true);
    expect(terminal.buffer.active.getLine(terminal.buffer.active.viewportY)?.translateToString(true)).toBe("$ second");
  });

  it("has nothing to copy before any command ran", async () => {
    const { marks, write } = await shell();
    await write(`${A}$ `);
    expect(marks.outputText()).toBeUndefined();
    expect(marks.step("previous")).toBe(false);
  });
});
