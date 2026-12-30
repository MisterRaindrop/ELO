import type { IPty } from "node-pty";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ShellMarks } from "../terminal/shell-marks";
import { Session } from "./session";

describe("ordering a shell's prompt and terminal input", () => {
  it.each(["A", "C", "D"] as const)("recognizes OSC 133;%s across every BEL and ST split", (kind) => {
    for (const terminator of ["\x07", "\x1b\\"]) {
      for (const suffix of ["", ";0"]) {
        const frame = "\x1b]133;" + kind + suffix + terminator;
        for (let split = 0; split <= frame.length; split++) {
          const marks = new ShellMarks();
          const first = marks.scan("text" + frame.slice(0, split), 10, 1);
          const second = marks.scan(frame.slice(split) + "text", 20, 2);
          expect([...first, ...second]).toEqual([kind]);
          expect(marks.last).toBe(kind);
          expect(marks.lastPromptSeq).toBe(kind === "A" ? (split === frame.length ? 1 : 2) : 0);
        }
      }
    }
  });

  it("discards oversized incomplete marks and recovers at the next frame", () => {
    const marks = new ShellMarks();
    marks.scan("\x1b]133;A;" + "x".repeat(128) + "\x1b", 10, 1);
    expect(marks.scan("\\", 20, 2)).toEqual([]);
    expect(marks.scan("\x1b]133;C\x07", 30, 3)).toEqual(["C"]);
  });

  function shell() {
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    let output!: (data: string) => void;
    let exit!: () => void;
    const terminal = {
      pid: 9001,
      onData: (run: typeof output) => { output = run; },
      onExit: (run: (event: { exitCode: number }) => void) => { exit = () => run({ exitCode: 0 }); },
      write: vi.fn(),
    } as unknown as IPty;
    const session = new Session({ id: "ordered", name: "ordered", cwd: ".", cols: 80, rows: 24,
      daemonSocketPath: "/unused", spawnPty: () => terminal });
    onTestFinished(() => {
      exit();
      session.dispose();
      now.mockRestore();
    });
    return { session, output, now };
  }

  it("samples daemon time on each snapshot without advancing terminal activity", () => {
    const { session, output, now } = shell();
    output("\x1b]133;A\x07");
    expect(session.info().daemonNowMs).toBe(1000);
    now.mockReturnValue(1150);
    expect(session.info()).toMatchObject({ daemonNowMs: 1150, lastActivityAtMs: 1000 });
  });

  it("clears readiness on split and inline RIS and respects the order of later prompt marks", () => {
    const { session, output } = shell();
    output("\x1b]133;A\x07");
    expect(session.info().shellPromptReady).toBe(true);
    output("\x1b");
    output("c");
    expect(session.info().shellPromptReady).toBe(false);
    output("\x1bc\x1b]133;A\x1b");
    output("\\");
    expect(session.info().shellPromptReady).toBe(true);
    output("\x1b]133;A\x07\x1bc");
    expect(session.info().shellPromptReady).toBe(false);
  });

  it("orders prompt, input and the next prompt even when the clock never advances", () => {
    const { session, output } = shell();
    output("~ 22:29:20\n> ");
    expect(session.info().shellPromptReady).toBe(false);
    output("\x1b]133;A\x07");
    const first = session.shellMarks.lastPromptSeq;
    expect(first).toBeGreaterThan(0);
    expect(session.info().shellPromptReady).toBe(true);
    session.write("fresh input");
    const input = session.lastInputSeq;
    expect(input).toBeGreaterThan(first);
    expect(session.info().shellPromptReady).toBe(false);
    output("unrelated output");
    expect(session.shellMarks.lastPromptSeq).toBe(first);
    expect(session.info().shellPromptReady).toBe(false);
    output("\x1b]133;A\x07");
    expect(session.shellMarks.lastPromptSeq).toBeGreaterThan(input);
    expect(session.lastInputAtMs).toBe(session.shellMarks.lastPromptAtMs);
    expect(session.info().shellPromptReady).toBe(true);
  });
});
