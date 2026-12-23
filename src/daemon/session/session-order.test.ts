import type { IPty } from "node-pty";
import { describe, expect, it, vi } from "vitest";
import { Session } from "./session";

describe("ordering a shell's prompt and terminal input", () => {
  it("orders prompt, input and the next prompt even when the clock never advances", () => {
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
    try {
      output("\x1b]133;A\x07");
      const first = session.shellMarks.lastPromptSeq;
      expect(first).toBeGreaterThan(0);
      session.write("fresh input");
      const input = session.lastInputSeq;
      expect(input).toBeGreaterThan(first);
      output("unrelated output");
      expect(session.shellMarks.lastPromptSeq).toBe(first);
      output("\x1b]133;A\x07");
      expect(session.shellMarks.lastPromptSeq).toBeGreaterThan(input);
      expect(session.lastInputAtMs).toBe(session.shellMarks.lastPromptAtMs);
    } finally {
      exit();
      session.dispose();
      now.mockRestore();
    }
  });
});
