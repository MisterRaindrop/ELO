import { describe, expect, it } from "vitest";
import type { ChatEvent } from "./chat-feed";
import {
  applyRows,
  buildEventToRowKeyMap,
  chatRows,
  projectChatRows,
  rowKey,
  summarizeToolRun,
  toolFileTarget,
  toolInlineDiff,
  toolInputText,
  toolSummary,
} from "./chat-rows";

describe("chat rows", () => {
  it("puts each result under its call, keeps a result whose call is not loaded, and leaves out empty turns", () => {
    const rows = chatRows([
      { id: "r0", kind: "result", text: "from before", callID: "old" },
      { id: "t", kind: "tool", name: "Read", text: '{"file_path":"/a.ts"}', callID: "c" },
      { id: "u", kind: "user", text: "  " },
      { id: "r", kind: "result", text: "contents", callID: "c" },
      { id: "n", kind: "notice", text: "已中断" },
    ]);
    expect(rows.map((row) => [row.kind, rowKey(row)])).toEqual([["result", "r0"], ["tool", "t"], ["notice", "n"]]);
    expect(rows[1]).toMatchObject({ result: { id: "r" } });
  });

  it("reuses history for token replacements and re-pairs it after a result, prepend or edit", () => {
    const events: ChatEvent[] = [
      { id: "tool", kind: "tool", text: "read", callID: "call" },
      { id: "reply", kind: "assistant", text: "a" },
    ];
    const initial = projectChatRows(events);
    expect(applyRows(events, {})).toBe(events);
    const streamed = applyRows(events, { upsert: [{ ...events[1]!, text: "ab" }] });
    expect(projectChatRows(streamed).history).toBe(initial.history);
    const tail = projectChatRows(streamed).tail;
    expect(tail && tail.kind !== "tool-run" ? tail.event.text : undefined).toBe("ab");
    expect(events[1]!.text).toBe("a");
    const paired = applyRows(streamed, { upsert: [{ id: "reply", kind: "result", text: "ok", callID: "call" }] });
    expect(chatRows(paired)).toEqual([{ kind: "tool", event: events[0], result: paired[1] }]);
    const changed = applyRows(streamed, { prepend: [{ id: "old", kind: "notice", text: "old" }], remove: ["tool"] });
    expect(chatRows(changed).map((row) => rowKey(row))).toEqual(["old", "reply"]);
    const edited = applyRows(streamed, { upsert: [{ id: "tool", kind: "thinking", text: "edited" }] });
    expect(projectChatRows(edited).history[0]).toMatchObject({ kind: "thinking", event: { text: "edited" } });
  });

  it("says what a tool call did and on what, for Claude Code's tools, Codex's and MCP's", () => {
    const zh = (name: string, input: unknown) => toolSummary(name, typeof input === "string" ? input : JSON.stringify(input), "zh-CN");
    expect(zh("Bash", { command: "npm test\nnpm run build", description: "test" })).toEqual({ verb: "运行", target: "npm test" });
    expect(zh("Edit", { file_path: "/srv/app.ts", old_string: "a", new_string: "b" })).toEqual({ verb: "编辑", target: "/srv/app.ts" });
    expect(zh("Grep", { pattern: "TODO", path: "src" })).toEqual({ verb: "搜索", target: "TODO  src" });
    expect(zh("mcp__moshi__session_screen", { session: "x" })).toEqual({ verb: "调用", target: "moshi · session_screen" });
    expect(zh("shell", JSON.stringify({ command: ["bash", "-lc", "make test"] }))).toEqual({ verb: "运行", target: "make test" });
    expect(zh("终端", { type: "exec", command: ["ls", "-la"] })).toEqual({ verb: "运行", target: "ls -la" });
    expect(zh("apply_patch", "*** Begin Patch\n*** Update File: src/a.ts\n@@\n*** Add File: src/b.ts\n*** End Patch")).toEqual({ verb: "编辑", target: "src/a.ts, src/b.ts" });
    expect(toolSummary("Read", '{"file_path":"/a"}', "en")).toEqual({ verb: "Read", target: "/a" });
    expect(zh("SomethingNew", { query: "x" })).toEqual({ verb: "SomethingNew", target: "x" });
  });

  it("shows a command as it is and other input laid out", () => {
    expect(toolInputText("Bash", '{"command":"ls -la"}')).toBe("ls -la");
    expect(toolInputText("shell", '{"command":["bash","-lc","make"]}')).toBe("make");
    expect(toolInputText("execute", '{"CommandLine":"find src -maxdepth 4"}')).toBe("find src -maxdepth 4");
    expect(toolInputText("Read", '{"file_path":"/a"}')).toBe('{\n  "file_path": "/a"\n}');
    expect(toolInputText("apply_patch", "*** Begin Patch")).toBe("*** Begin Patch");
  });

  it("handles ACP tool kinds and deduplicates long commands sent as tool titles", () => {
    const cmd = "find src/shared/orca -maxdepth 4 -type f | head -n 100";
    expect(toolSummary("execute", cmd, "zh-CN")).toEqual({ verb: "运行", target: cmd });
    expect(toolSummary("run_command", JSON.stringify({ CommandLine: cmd }), "zh-CN")).toEqual({ verb: "运行", target: cmd });
    expect(toolSummary("read_file", JSON.stringify({ Path: "/repo/a.ts" }), "en")).toEqual({ verb: "Read", target: "/repo/a.ts" });
    // Even if an ACP agent sends the entire command as tool.name AND in rawInput.CommandLine, never duplicate it.
    expect(toolSummary(cmd, JSON.stringify({ CommandLine: cmd }), "zh-CN")).toEqual({ verb: "调用", target: cmd });
    // Long unknown tool names collapse cleanly into verb + truncated target.
    expect(toolSummary(cmd, "", "en")).toEqual({ verb: "Called", target: cmd });
  });

  it("groups consecutive tool calls into a ToolRun, binds inline approval receipts, shortens cwd paths, and builds diffs", () => {
    const events: ChatEvent[] = [
      { id: "u1", kind: "user", text: "Fix bug" },
      { id: "t1", kind: "tool", name: "execute", callID: "c1", text: JSON.stringify({ CommandLine: "cd /repo/app && ls -la /repo/app/src" }) },
      { id: "n1", kind: "notice", text: "已批准：允许一次", approvalReceipt: { toolCallId: "c1", title: "运行命令", answer: "允许一次" } },
      { id: "r1", kind: "result", name: "execute", callID: "c1", text: "index.ts" },
      { id: "th1", kind: "thinking", text: "Let me edit index.ts" },
      { id: "t2", kind: "tool", name: "Edit", callID: "c2", text: JSON.stringify({ file_path: "/repo/app/src/index.ts", old_string: "const a = 1;", new_string: "const a = 2;" }) },
      { id: "r2", kind: "result", name: "Edit", callID: "c2", text: "ok" },
      { id: "a1", kind: "assistant", text: "Done." },
    ];
    const rows = chatRows(events);
    expect(rows.map((r) => r.kind)).toEqual(["message", "tool-run", "message"]);
    const run = rows[1]!;
    expect(run.kind).toBe("tool-run");
    if (run.kind === "tool-run") {
      expect(run.toolCount).toBe(2);
      expect(run.running).toBe(false);
      expect(run.items.length).toBe(3);
      expect(run.items[0]?.kind === "tool" ? run.items[0].approvalReceipt?.answer : undefined).toBe("允许一次");
      expect(summarizeToolRun(run, "zh-CN")).toContain("执行了 2 步");
    }
    const keyMap = buildEventToRowKeyMap(rows);
    expect(keyMap.get("t2")).toBe(rowKey(run));
    expect(keyMap.get("th1")).toBe(rowKey(run));

    expect(toolSummary("execute", events[1]!.text, "zh-CN", { cwd: "/repo/app" })).toEqual({ verb: "运行", target: "ls -la src" });
    expect(toolSummary("Edit", events[5]!.text, "zh-CN", { cwd: "/repo/app" })).toEqual({ verb: "编辑", target: "src/index.ts" });
    expect(toolFileTarget("Edit", events[5]!.text, "/repo/app")).toEqual({
      absolutePath: "/repo/app/src/index.ts",
      displayPath: "src/index.ts",
    });
    expect(toolInlineDiff("Edit", events[5]!.text, "/repo/app")).toEqual({
      path: "src/index.ts",
      oldText: "const a = 1;",
      newText: "const a = 2;",
    });
  });
});
