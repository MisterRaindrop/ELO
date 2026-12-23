import { describe, expect, it } from "vitest";
import { agentHistoryPage, agentHistoryText } from "./agent-history";

describe("agent history text", () => {
  it("marks failed output, leaves out metadata, and shows a call's JSON as its command", () => {
    expect(agentHistoryText([
      { kind: "metadata", text: "model: opus" },
      { kind: "tool", name: "exec_command", text: JSON.stringify({ cmd: ["ls", "-la"] }) },
      { kind: "tool", name: "Read", text: JSON.stringify({ file_path: "/src/a.ts" }) },
      { kind: "result", text: "no such file", failed: true },
      { kind: "notice", text: "上下文已压缩" },
    ], "zh-CN")).toBe("⏺ exec_command(ls -la)\n\n⏺ Read(/src/a.ts)\n  ⎿ （失败）no such file\n\n· 上下文已压缩");
  });

  it("treats a malformed reply as unavailable", () => {
    expect(agentHistoryPage(undefined)).toEqual({ available: false, reason: undefined });
    expect(agentHistoryPage({ available: true, identity: "x", events: [] })).toMatchObject({ available: false });
    expect(agentHistoryPage({ available: true, agent: "codex", identity: "x", start: 0, events: [{ kind: "bogus", text: "" }, { kind: "user", text: "hi" }] }))
      .toEqual({ available: true, agent: "codex", identity: "x", start: 0, events: [{ kind: "user", text: "hi" }] });
  });

  it("puts each parallel call's output under its own call", () => {
    const text = agentHistoryText([
      { kind: "tool", name: "Bash", text: JSON.stringify({ command: "ls a" }), callID: "A" },
      { kind: "tool", name: "Bash", text: JSON.stringify({ command: "ls b" }), callID: "B" },
      { kind: "result", text: "out-a", callID: "A" },
      { kind: "result", text: "out-b", callID: "B" },
    ], "zh-CN");
    expect(text).toBe("⏺ Bash(ls a)\n  ⎿ out-a\n\n⏺ Bash(ls b)\n  ⎿ out-b");
  });
});
