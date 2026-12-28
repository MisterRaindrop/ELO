import { describe, expect, it } from "vitest";
import type { ChatEvent } from "./chat-feed";
import {
  applyRows,
  buildEventToRowKeyMap,
  chatRows,
  computeTurnEndRowKeys,
  latestTurnStartIndex,
  projectChatRows,
  rowKey,
  summarizeToolRun,
  summarizeProcessRow,
  classifyProcessPhase,
  toolFileTarget,
  toolInlineDiff,
  toolInputText,
  toolSummary,
} from "./chat-rows";

describe("chat rows", () => {
  const user: ChatEvent = { id: "u", kind: "user", text: "go" };
  const thought: ChatEvent = { id: "k", kind: "thinking", text: "hmm" };
  const tool: ChatEvent = { id: "t", kind: "tool", name: "Read", text: "a", callID: "x" };
  const working = { status: "working", activeTurn: { id: "turn", userEventId: "u", startedAt: 100 } } as const;

  it("keeps the user anchor through placeholder, reasoning, tool execution and settlement", () => {
    expect(chatRows([], working)).toMatchObject([{ id: "process:turn", placeholder: true }]);
    expect(chatRows([user], working)[1]).toMatchObject({ id: "process:u", placeholder: true, startedAt: 100 });
    expect(chatRows([user])).toHaveLength(1);
    expect(chatRows([user, thought], working)[1]).toMatchObject({ id: "process:u", thinkingCount: 1, phase: "thinking" });
    const active = chatRows([user, thought, tool], working)[1]!;
    expect(active).toMatchObject({ id: "process:u", phase: "exploring", running: true, toolCount: 1 });
    if (active.kind === "process") expect(summarizeProcessRow(active, "en")).toBe("Exploring");
    const reply: ChatEvent = { id: "a", kind: "assistant", text: "progress" };
    const rows = chatRows([user, thought, tool, reply, { ...tool, id: "t2" }, { ...reply, id: "done" }], working);
    expect(rows.map(rowKey)).toEqual(["u", "process:u", "a", "process:a", "done"]);
    expect(rows[1]).toMatchObject({ running: false, items: [{ kind: "thinking" }, { running: false }] });
    expect(chatRows([user, reply], working)).toHaveLength(2);
  });

  it("uses explicit lifecycle before partial results and isolates reused call IDs", () => {
    const result: ChatEvent = { id: "r", kind: "result", text: "partial", callID: "x" };
    expect(chatRows([tool, { ...user }, result])).toMatchObject([{ items: [{ running: false }] }, { kind: "message" }, { kind: "result" }]);
    expect(chatRows([tool, { ...result, turnId: "other" }].map((e) => ({ turnId: "first", ...e })))).toHaveLength(2);
    expect(chatRows([user, { ...tool, toolStatus: "running" }, result], working)[1]).toMatchObject({ items: [{ running: true }] });
    expect(chatRows([user, { ...tool, toolStatus: "completed" }], working)[1]).toMatchObject({ items: [{ running: false }], phase: "processing" });
    expect(chatRows([user, { ...tool, toolStatus: "failed" }])[1]).toMatchObject({ failedCount: 1 });
    expect(chatRows([user, tool], { status: "waiting" })[1]).toMatchObject({ waiting: true, running: false });
  });

  it("classifies protocol aliases and prioritizes explicit kinds", () => {
    for (const name of ["execute", "commandExecution"]) expect(classifyProcessPhase({ ...tool, name })).toBe("running");
    for (const name of ["move", "delete", "fileChange"]) expect(classifyProcessPhase({ ...tool, name })).toBe("editing");
    for (const name of ["web_search", "webSearch", "imageView"]) expect(classifyProcessPhase({ ...tool, name })).toBe("exploring");
    expect(classifyProcessPhase({ ...tool, name: "mcpToolCall" })).toBe("calling");
    expect(classifyProcessPhase({ ...tool, toolKind: "execute" })).toBe("running");
    expect(toolSummary("commandExecution", '{"command":"make"}', "en").target).toBe("make");
  });

  it("keeps segment IDs unique across notices and reports failures and step totals", () => {
    const events: ChatEvent[] = [
      { ...tool, turnId: "turn", toolStatus: "failed" },
      { id: "n", kind: "notice", text: "retry" },
      { ...tool, turnId: "turn", id: "again" },
      { ...tool, turnId: "turn", id: "other" },
    ];
    const rows = chatRows(events);
    expect(rows.map(rowKey)).toEqual(["process:turn", "n", "process:again"]);
    expect(rows[0]).toMatchObject({ failedCount: 1 });
    const last = rows.at(-1);
    expect(last?.kind === "process" && summarizeProcessRow(last, "en")).toBe("Explored · 2 steps");
    expect(last?.kind === "process" && summarizeProcessRow(last, "zh-CN")).toBe("已探索 · 2 步");
  });

  it("puts each result under its call, keeps a result whose call is not loaded, and leaves out empty turns", () => {
    const rows = chatRows([
      { id: "r0", kind: "result", text: "from before", callID: "old" },
      { id: "t", kind: "tool", name: "Read", text: '{"file_path":"/a.ts"}', callID: "c" },
      { id: "u", kind: "user", text: "  " },
      { id: "r", kind: "result", text: "contents", callID: "c" },
      { id: "n", kind: "notice", text: "已中断" },
    ]);
    expect(rows.map((row) => [row.kind, rowKey(row)])).toEqual([["result", "r0"], ["process", "process:t"], ["notice", "n"]]);
    expect(rows[1]).toMatchObject({ items: [{ result: { id: "r" } }] });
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
    expect(tail && tail.kind !== "process" ? tail.event.text : undefined).toBe("ab");
    expect(events[1]!.text).toBe("a");
    const paired = applyRows(streamed, { upsert: [{ id: "reply", kind: "result", text: "ok", callID: "call" }] });
    expect(chatRows(paired)).toMatchObject([{ kind: "process", items: [{ kind: "tool", event: events[0], result: paired[1] }] }]);
    const changed = applyRows(streamed, { prepend: [{ id: "old", kind: "notice", text: "old" }], remove: ["tool"] });
    expect(chatRows(changed).map((row) => rowKey(row))).toEqual(["old", "reply"]);
    const edited = applyRows(streamed, { upsert: [{ id: "tool", kind: "thinking", text: "edited" }] });
    expect(projectChatRows(edited).history[0]).toMatchObject({ kind: "process", items: [{ kind: "thinking", event: { text: "edited" } }] });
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

  it("summarizes literal code-mode calls with the usual command and path formatters", () => {
    const source = 'text(await tools.exec_command({cmd:"curl -sI https://example.com"}))';
    const input = JSON.stringify({ code: source });
    expect(toolSummary("code_mode", input, "zh-CN")).toEqual({ verb: "运行", target: "curl -sI https://example.com" });
    expect(chatRows([{ ...tool, name: "code_mode", text: input }])[0]).toMatchObject({ activeDetail: "curl -sI https://example.com" });
    expect(JSON.parse(toolInputText("code_mode", input))).toEqual({ code: source });
    const summary = (code: string) => toolSummary("unknown", code, "en", { cwd: "/repo" });
    expect(summary("await tools.shell({ command: 'cd /repo && ls /repo/src' })")).toEqual({ verb: "Ran", target: "ls src" });
    expect(summary(String.raw`tools.run_command({"command":"echo \"hello\""})`)).toEqual({ verb: "Ran", target: 'echo "hello"' });
    expect(summary('text(await tools.read_file({ offset: 1, path: "/repo/a.ts" }))')).toEqual({ verb: "Read", target: "a.ts" });
    expect(summary('tools.apply_patch({path:"/repo/b.ts"})')).toEqual({ verb: "Edited", target: "b.ts" });
    expect(summary("tools.apply_patch(`*** Begin Patch\n*** Add File: /repo/new.ts\n*** End Patch`)"))
      .toEqual({ verb: "Edited", target: "new.ts" });
    expect(summary(String.raw`await tools.apply_patch("*** Begin Patch\n*** Update File: /repo/c.ts\n*** End Patch")`))
      .toEqual({ verb: "Edited", target: "c.ts" });
  });

  it("labels tool discovery and keeps unfamiliar scripts out of collapsed rows", () => {
    const source = "text(ALL_TOOLS.filter(x=>/plan|status/.test(x.name)))";
    expect(toolSummary("codex", source, "zh-CN")).toEqual({ verb: "检查", target: "可用工具" });
    expect(toolSummary(undefined, JSON.stringify({ language: "js", code: source }), "en")).toEqual({ verb: "Inspect", target: "available tools" });
    for (const script of [
      "await doWork()", "items.map(x => x.name)", "function() { return 42 }", "const x = 1",
      "first();\nsecond();", "await tools.exec_command({cmd: getCommand()})", 'text(await tools.shell({cmd:"unfinished',
      "await tools.exec_command({cmd: `echo ${secret}`})",
    ]) {
      expect(toolSummary("unknown", script, "en").target).toBe("");
      const input = JSON.stringify({ script });
      expect(chatRows([{ ...tool, name: "unknown", text: input }])[0]).toMatchObject({ activeDetail: "" });
      expect(toolInputText("unknown", input)).toBe(JSON.stringify({ script }, null, 2));
    }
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
    expect(rows.map((r) => r.kind)).toEqual(["message", "process", "message"]);
    const run = rows[1]!;
    expect(run.kind).toBe("process");
    if (run.kind === "process") {
      expect(run.toolCount).toBe(2);
      expect(run.running).toBe(false);
      expect(run.items.length).toBe(3);
      expect(run.items[0]?.kind === "tool" ? run.items[0].approvalReceipt?.answer : undefined).toBe("允许一次");
      expect(summarizeToolRun(run, "zh-CN")).toContain("执行了 2 步");
    }
    const keyMap = buildEventToRowKeyMap(rows);
    expect(keyMap.get("n1")).toBe(rowKey(run));
    expect(keyMap.get("r1")).toBe(rowKey(run));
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

describe("turn boundaries", () => {
  const user: ChatEvent = { id: "u1", kind: "user", text: "go" };
  const reply: ChatEvent = { id: "a1", kind: "assistant", text: "progress" };
  const tool: ChatEvent = { id: "t", kind: "tool", name: "shell", text: "ls" };
  const next: ChatEvent = { ...user, id: "u2" };
  const done: ChatEvent = { ...reply, id: "a2", text: "done" };

  it("anchors a settled turn once, ignoring pending messages and trailing process rows", () => {
    const rows = chatRows([user, reply, tool, done, { ...reply, id: "draft", pending: true }, { ...tool, id: "last" }]);
    for (const status of ["idle", "stopped", "error"] as const) {
      expect([...computeTurnEndRowKeys(rows, status)]).toEqual(["a2"]);
    }
    expect(computeTurnEndRowKeys(chatRows([user, { ...reply, pending: true }]), "idle").size).toBe(0);
  });

  it("defers only the latest footer while working or waiting", () => {
    const rows = chatRows([user, reply, tool, done, next, { ...reply, id: "progress" }, { ...tool, id: "t2" }, { ...done, id: "final" }]);
    for (const status of ["working", "waiting"] as const) {
      expect([...computeTurnEndRowKeys(rows, status)]).toEqual(["a2"]);
      expect(computeTurnEndRowKeys(chatRows([user, reply]), status).size).toBe(0);
    }
    expect([...computeTurnEndRowKeys(rows, "idle")]).toEqual(["a2", "final"]);
    expect([...computeTurnEndRowKeys(chatRows([reply, user, tool, next]), "working")]).toEqual(["a1"]);
  });

  it("finds the last user row in projected rows, including empty and partial histories", () => {
    expect(latestTurnStartIndex([])).toBe(-1);
    expect(latestTurnStartIndex(chatRows([reply, tool]))).toBe(-1);
    expect(latestTurnStartIndex(chatRows([user]))).toBe(0);
    expect(latestTurnStartIndex(chatRows([user, reply, tool, done, next, { ...tool, id: "t2" }]))).toBe(4);
  });
});

describe("artifact rows", () => {
  const plan = {
    id: "plan", revision: "1", title: "Test Plan", kind: "markdown", mimeType: "text/markdown", requestFeedback: true,
  } as const;
  const tool: ChatEvent = {
    id: "edit", kind: "tool", text: "write", callID: "call",
    artifacts: [plan, { ...plan, id: "private", requestFeedback: false }],
  };

  it("keeps paired results and the active process alongside public cards", () => {
    const rows = chatRows([tool, { id: "result", kind: "result", text: "ok", callID: "call" }]);
    expect(rows.map(rowKey)).toEqual(["process:edit", "artifact:plan"]);
    expect(rows[1]).toEqual({ kind: "artifact", eventId: "edit", id: "artifact:plan", artifact: plan });
    const map = buildEventToRowKeyMap(rows);
    expect(map.get("edit")).toBe("process:edit");
    expect(map.get("result")).toBe("process:edit");
    expect(map.get("artifact:plan")).toBe("artifact:plan");
    expect(chatRows([tool], { status: "waiting" })[0]).toMatchObject({ waiting: true });
  });

  it("projects the latest version after the reply even on a cached tail replacement", () => {
    const reply: ChatEvent = { id: "reply", kind: "assistant", text: "Ready" };
    const events = [tool, reply];
    expect(chatRows(events).map(rowKey)).toEqual(["process:edit", "artifact:plan", "reply"]);
    const updated = { ...plan, revision: "2", requestFeedback: false, userFacing: true };
    const rows = chatRows(applyRows(events, { upsert: [{ ...reply, artifacts: [updated] }] }));
    expect(rows.map(rowKey)).toEqual(["process:edit", "reply", "artifact:plan"]);
    expect(rows[2]).toMatchObject({ eventId: "reply", artifact: updated });
    expect(buildEventToRowKeyMap(rows).get("reply")).toBe("reply");
    const only = chatRows([{ ...reply, text: "", artifacts: [updated] }]);
    expect(only.map(rowKey)).toEqual(["artifact:plan"]);
    expect(buildEventToRowKeyMap(only).get("reply")).toBe("artifact:plan");
  });
});
