import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HeadlessEmulator } from "../emulation/headless-emulator";
import { capturePane } from "./capture-pane";

// The .raw files are what a real program printed into a PTY; the .txt files are what tmux 3.6a's
// capture-pane gave for the same program on a private server (-S socket, -f /dev/null) at the
// same size. The daemon's capture must match tmux byte for byte.
const fixtures = join(__dirname, "__fixtures__");
const read = (name: string): string => readFileSync(join(fixtures, name), "utf8");

function screen(raw: string, cols: number, rows: number): HeadlessEmulator {
  const emulator = new HeadlessEmulator({ cols, rows });
  expect(emulator.writeSync(raw)).toBe(true);
  return emulator;
}

describe("capturePane", () => {
  it("matches tmux -J -e: SGR against the previous cell, carried across lines", () => {
    const emulator = screen(read("styles.raw"), 40, 12);
    expect(capturePane(emulator.xterm, { escapes: true, historyLines: 60 })).toBe(read("styles.tmux-J-e.txt"));
    emulator.dispose();
  });

  it("matches tmux -J: joins wrapped rows and keeps empty rows", () => {
    const emulator = screen(read("styles.raw"), 40, 12);
    expect(capturePane(emulator.xterm, { historyLines: 60 })).toBe(read("styles.tmux-J.txt"));
    emulator.dispose();
  });

  it("matches tmux with -S: rows above the screen, wide characters and background colour", () => {
    const emulator = screen(read("history.raw"), 30, 10);
    expect(capturePane(emulator.xterm)).toBe(read("history.tmux-J.txt"));
    expect(capturePane(emulator.xterm, { historyLines: 60 })).toBe(read("history.tmux-J-S60.txt"));
    expect(capturePane(emulator.xterm, { historyLines: 5, escapes: true })).toBe(read("history.tmux-J-e-S5.txt"));
    emulator.dispose();
  });

  it("captures the alternate screen without the normal buffer's history", () => {
    const emulator = screen("one\r\ntwo\r\nthree\r\nfour\r\n\x1b[?1049h\x1b[Hfull screen", 20, 3);
    expect(capturePane(emulator.xterm, { historyLines: 60 })).toBe("full screen\n\n\n");
    emulator.dispose();
  });
});
