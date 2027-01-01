// Claude Code structured chat over the real Agent SDK, with a fake `claude` on the other end of
// stdio replaying frames Orca recorded from Claude Code 2.1.280.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SpawnOptionsWithoutStdio } from "node:child_process";
import type { HostRecord } from "../../shared/contracts";
import { ClaudeChat, claudeExtraArgs } from "./claude-chat";
import type { ConnectionLaunch } from "./connection";
import { FakeClaude, foldCapture, permissionCapture, recordingSink, until } from "./structured-chat-test-support";

const HOST = { id: "mac", displayName: "Mac", address: "127.0.0.1", sshPort: 22, username: "me" } as HostRecord;

const open: ClaudeChat[] = [];
afterEach(() => { for (const chat of open.splice(0)) chat.close(0); });

function startClaude(launch: Partial<ConnectionLaunch> = {}, fakeOptions: { stalled?: boolean } = {}) {
  const sink = recordingSink();
  const fakes: FakeClaude[] = [];
  const spawns: SpawnOptionsWithoutStdio[] = [];
  const chat = new ClaudeChat({
    host: HOST, local: true, cwd: "/tmp/project", executable: "/opt/bin/claude",
    env: { PATH: "/usr/bin", HOME: "/Users/me", CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "parent" },
    ...launch,
    process: {
      spawnLocal: (command, args, options) => {
        const fake = new FakeClaude(command, args, fakeOptions);
        fakes.push(fake);
        spawns.push(options);
        return fake.asChild();
      },
      ...launch.process,
    },
  }, sink);
  open.push(chat);
  return { chat, sink, fakes, spawns, fake: () => fakes[0] };
}

const rows = (sink: ReturnType<typeof recordingSink>) => sink.timeline.events;

describe("Claude Code structured chat", () => {
  it("reports the latest main-chain sample, merges streaming deltas and discards cumulative tool usage", async () => {
    const { chat, sink, fake } = startClaude();
    const usage = vi.fn();
    sink.contextUsage = usage;
    await chat.send("run tools", []);
    await until(() => fake()?.users.length === 1);
    const assistant = (input: number, parent?: string) => fake().send({
      type: "assistant", parent_tool_use_id: parent, message: { model: "claude-main", content: [], usage: {
        input_tokens: input, cache_creation_input_tokens: 300, cache_read_input_tokens: 1000, output_tokens: 100,
      } },
    });
    const result = { type: "result", subtype: "success", usage: { input_tokens: 700_000 },
      modelUsage: { child: { contextWindow: 1_000_000 }, "claude-main": { contextWindow: 200_000 } } };
    assistant(3000);
    assistant(4000);
    assistant(100_000, "child");
    fake().send({ type: "assistant", message: { usage: { output_tokens: 99_000 }, content: [] } });
    fake().send(result);
    await until(() => sink.outcomes.length === 1);
    expect(usage).toHaveBeenLastCalledWith({ usedTokens: 5400, maxTokens: 200000, inputTokens: 4000, outputTokens: 100, cachedInputTokens: 1300 });
    await chat.send("next", []);
    fake().send({ type: "stream_event", event: { type: "message_start", message: { id: "m", usage: { input_tokens: 8800, cache_read_input_tokens: 100 } } } });
    fake().send({ type: "stream_event", event: { type: "message_delta", usage: { input_tokens: null, cache_read_input_tokens: null, output_tokens: 130 } } });
    fake().send({ type: "stream_event", parent_tool_use_id: "child", event: { type: "message_delta", usage: { output_tokens: 9999 } } });
    fake().send(result);
    await until(() => sink.outcomes.length === 2);
    expect(usage).toHaveBeenLastCalledWith(expect.objectContaining({ usedTokens: 9030, maxTokens: 200000 }));
    await chat.send("result only", []);
    fake().send(result);
    await until(() => sink.outcomes.length === 3);
    expect(usage).toHaveBeenLastCalledWith(expect.objectContaining({ usedTokens: 700000 }));
  });

  it("waits for the native /compact result without echoing a bubble or overwriting post_tokens", async () => {
    const { chat, sink, fake } = startClaude();
    const usage = vi.fn();
    sink.contextUsage = usage;
    const done = vi.fn();
    const pending = chat.compact("  keep tests  ").then(done);
    await until(() => fake()?.users.length === 1);
    expect(fake().users[0].message.content).toBe("/compact keep tests");
    fake().send(fake().users[0]);
    fake().send({ type: "system", subtype: "compact_boundary", compact_metadata: { pre_tokens: 86400, post_tokens: 12100 } });
    await until(() => usage.mock.calls.length > 0);
    expect(done).not.toHaveBeenCalled();
    expect(usage).toHaveBeenCalledWith({ usedTokens: 12100 });
    expect(sink.notices).toContain("上下文已压缩（86.4k → 12.1k tokens）");
    fake().send({ type: "result", subtype: "success", usage: { input_tokens: 98765 } });
    await pending;
    expect(done).toHaveBeenCalledWith(true);
    expect(usage).toHaveBeenLastCalledWith({ usedTokens: 12100 });
    expect(rows(sink).some((row) => row.kind === "user")).toBe(false);
    fake().send({ type: "system", subtype: "compact_boundary", compact_metadata: { pre_tokens: 86400 } });
    fake().send({ type: "system", subtype: "compact_boundary" });
    await until(() => sink.notices.length >= 3);
    expect(sink.notices.slice(-2)).toEqual(["上下文已压缩（压缩前 86.4k tokens）", "上下文已压缩。"]);
  });

  it("sends a host path and a vision block in the same request", async () => {
    const { chat, fake } = startClaude();
    const text = "<elo_attachments>\n- a.png (image): /host/a.png\n</elo_attachments>";
    await chat.send(text, [{ name: "a.png", mimeType: "image/png", data: "AA==" }]);
    await until(() => !!fake() && fake().users.length === 1);
    expect(fake().users[0].message.content).toEqual([
      { type: "text", text }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } },
    ]);
  });

  it("starts claude with stream-json, stdio permission prompts and Claude Code's own prompt and settings", async () => {
    const { fake, spawns } = startClaude({ model: "opus", effort: "high", permission: "auto" });
    await until(() => !!fake());
    expect(fake().command).toBe("/opt/bin/claude");
    expect(fake().args).toEqual(expect.arrayContaining([
      "--output-format", "stream-json", "--input-format", "stream-json", "--verbose",
      "--permission-prompt-tool=stdio", "--setting-sources=user,project,local", "--include-partial-messages",
    ]));
    // The new-session page's flags for the same choices (agent-launch.ts).
    const args = fake().args.join(" ");
    expect(args).toContain("--model opus");
    expect(args).toContain("--effort high");
    expect(args).toContain("--permission-mode auto");
    expect(args).not.toContain("--resume");
    const initialize = await fake().next((frame) => frame.request?.subtype === "initialize");
    // The preset leaves Claude Code's own system prompt in place (the SDK's default would empty it).
    expect(initialize.request.systemPrompt).toBeUndefined();
    expect(spawns[0]).toMatchObject({ cwd: "/tmp/project", detached: true });
    expect(spawns[0].env).toMatchObject({ PATH: "/usr/bin", CLAUDE_CODE_ENTRYPOINT: "sdk-ts" });
    expect(spawns[0].env?.CLAUDECODE).toBeUndefined();
    expect(spawns[0].env?.CLAUDE_CODE_SESSION_ID).toBeUndefined();
  });

  it("runs claude on a host through the ssh runner, with only the SDK's own variables sent along", async () => {
    const argvs: Array<readonly string[]> = [];
    const fakes: FakeClaude[] = [];
    const sink = recordingSink();
    const chat = new ClaudeChat({
      host: { ...HOST, id: "box", address: "10.0.0.2" } as HostRecord, local: false, cwd: "/srv/no-such-dir-here", resume: "0f0e0d0c-1111-4222-8333-444455556666",
      process: { remote: { spawnStream: async (_host, argv) => { argvs.push(argv); const fake = new FakeClaude("ssh", argv); fakes.push(fake); return fake.asRemote(); } } },
    }, sink);
    open.push(chat);
    await until(() => fakes.length === 1);
    const argv = argvs[0];
    expect(argv.slice(0, 2)).toEqual(["bash", "-lc"]);
    expect(argv[4]).toBe("/srv/no-such-dir-here");
    const command = argv.slice(argv.indexOf("env") + 1);
    const program = command.indexOf("claude");
    expect(command.slice(0, program).every((word) => /^(CLAUDE_CODE_ENTRYPOINT|CLAUDE_AGENT_SDK_VERSION|CLAUDE_CODE_SDK_READS_SESSION_STATE|BUN_ENABLE_CRASH_REPORTING)=/u.test(word))).toBe(true);
    expect(command.slice(0, program)).toContain("CLAUDE_CODE_ENTRYPOINT=sdk-ts");
    expect(command.slice(program + 1)).toEqual(expect.arrayContaining(["--input-format", "stream-json", "--resume=0f0e0d0c-1111-4222-8333-444455556666"]));
    await fakes[0].next((frame) => frame.request?.subtype === "initialize");
  });

  it("says it is running once Claude Code answers", async () => {
    const started = startClaude();
    await until(() => started.sink.starts === 1);
    // One that never answers (it does not even read its input) is not running.
    const silent = startClaude({}, { stalled: true });
    await until(() => !!silent.fake());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(silent.sink.starts).toBe(0);
    expect(started.sink.starts).toBe(1);
  });

  it("refuses a message while Claude Code has not read the ones before past the limit", async () => {
    const { chat, fake } = startClaude({ maxPendingInputBytes: 10_000 }, { stalled: true });
    await until(() => !!fake());
    await chat.send("x".repeat(6_000), []);
    await until(() => fake().stdin.writableLength >= 6_000);
    await expect(chat.send("y".repeat(6_000), [])).rejects.toThrow("还没读完前面的消息");
    // A small one still fits.
    await chat.send("ok", []);
  });

  it("retains streamed thinking and text starts across confirmation", async () => {
    const { chat, sink, fake } = startClaude();
    await chat.send("think", []);
    await until(() => !!fake() && fake().users.length === 1);
    fake().send({ type: "stream_event", event: { type: "message_start", message: { id: "msg" } } });
    for (const [index, type] of ["thinking", "text"].entries()) {
      fake().send({ type: "stream_event", event: { type: "content_block_start", index, content_block: { type } } });
      const delta = { type: `${type}_delta`, [type]: "draft" };
      fake().send({ type: "stream_event", event: { type: "content_block_delta", index, delta } });
      const id = `claude:msg:${index}`;
      await until(() => sink.timeline.has(id));
      const start = sink.timeline.get(id)?.startedAt;
      expect(start).toEqual(expect.any(Number));
      fake().send({ type: "assistant", message: { id: "msg", content: [{ type, [type]: "final" }] } });
      await until(() => sink.timeline.get(id)?.text === "final");
      expect(sink.timeline.get(id)).toMatchObject({ startedAt: start, endedAt: expect.any(Number) });
    }
  });

  it("confirms streamed tools in place and ends them on results", async () => {
    const { chat, sink, fake } = startClaude();
    await chat.send("run", []);
    await until(() => !!fake() && fake().users.length === 1);
    const block = { type: "tool_use", id: "id", name: "Bash", input: {} };
    fake().send({ type: "stream_event", event: { type: "message_start", message: { id: "m" } } });
    fake().send({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: block } });
    await until(() => sink.timeline.has("claude:m:0"));
    const first = sink.timeline.get("claude:m:0")!;
    expect(first).toMatchObject({ toolStatus: "running", toolKind: "execute", startedAt: expect.any(Number) });
    fake().send({ type: "assistant", uuid: "a", message: { id: "m", content: [{ ...block, input: { command: "false" } }] } });
    fake().send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "id", is_error: true, content: "error" }] } });
    await until(() => sink.timeline.has("claude:result:id"));
    expect(rows(sink).filter((event) => event.kind === "tool")).toEqual([
      expect.objectContaining({ id: first.id, text: expect.stringContaining("false"), startedAt: first.startedAt, endedAt: expect.any(Number), toolStatus: "failed" }),
    ]);
  });

  it("attaches only successful top-level file tool receipts to the final assistant message", async () => {
    const { chat, sink, fake } = startClaude();
    const receipts = vi.fn();
    sink.turnActivity = receipts;
    await chat.send("fix parser", []);
    await until(() => !!fake() && fake().users.length === 1);
    const session_id = "11111111-2222-3333-4444-555555555555";
    for (const [id, name, failed] of [["ok", "Edit", false], ["failed", "Write", true], ["read", "Read", false]] as const) {
      fake().send({ type: "assistant", uuid: "tool-" + id, message: { role: "assistant", content: [{ type: "tool_use", name, id, input: { file_path: "/tmp/project/parser.ts" } }] }, parent_tool_use_id: null, session_id });
      fake().send({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: failed, content: "tool result" }] },
        tool_use_result: { filePath: "/tmp/project/" + id + ".ts", type: "update", structuredPatch: [{ oldStart: 1, newStart: 1, oldLines: 1, newLines: 1, lines: ["-old", "+new"] }] }, parent_tool_use_id: null, session_id });
    }
    fake().send({ type: "assistant", uuid: "final-reply", message: { role: "assistant", content: [{ type: "text", text: "Done" }] }, parent_tool_use_id: null, session_id });
    fake().send({ type: "result", subtype: "success", is_error: false, session_id });
    await until(() => sink.outcomes.length === 1);
    expect(receipts).toHaveBeenCalledTimes(1);
    expect(receipts).toHaveBeenCalledWith("claude:final-reply", expect.objectContaining({
      edits: [{ path: "ok.ts", patch: "@@ -1,1 +1,1 @@\n-old\n+new", added: 1, removed: 1 }],
    }));
  });

  it("says how each turn ended: done, refused by the usage limit with its reset, or failed", async () => {
    const { chat, sink, fake } = startClaude();
    await chat.send("one", []);
    await until(() => !!fake() && fake().users.length === 1);
    fake().send({ type: "result", subtype: "success", is_error: false, session_id: "11111111-2222-3333-4444-555555555555" });
    await until(() => sink.outcomes.length === 1);
    await chat.send("two", []);
    await until(() => fake().users.length === 2);
    fake().send({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1_800_000_000 } });
    fake().send({ type: "assistant", error: "rate_limit", message: { role: "assistant", content: [{ type: "text", text: "You've hit your limit" }] }, parent_tool_use_id: null });
    fake().send({ type: "result", subtype: "success", is_error: true, session_id: "11111111-2222-3333-4444-555555555555" });
    await until(() => sink.outcomes.length === 2);
    await chat.send("three", []);
    await until(() => fake().users.length === 3);
    fake().send({ type: "result", subtype: "success", is_error: true, result: "API Error: 529", session_id: "11111111-2222-3333-4444-555555555555" });
    await until(() => sink.outcomes.length === 3);
    expect(sink.outcomes).toEqual([
      { kind: "completed" },
      { kind: "usage_limit", message: "Claude 用量已达上限", resetsAt: 1_800_000_000_000 },
      { kind: "failed", message: "API Error: 529" },
    ]);
  });

  it("maps the launch flags to the SDK's extra arguments, full access included", () => {
    expect(claudeExtraArgs({ permission: "full" })).toEqual({ "dangerously-skip-permissions": null });
    expect(claudeExtraArgs({ permission: "read-only", model: "sonnet" })).toEqual({ model: "sonnet", "permission-mode": "plan" });
    expect(claudeExtraArgs({ permission: "default" })).toEqual({});
  });

  it("isolates read-only daily chat and denies mutating, unknown and plan-exit tools", async () => {
    const { fake, sink } = startClaude({ dailyPolicy: "read-only", permission: "full" });
    await until(() => !!fake());
    const args = fake().args;
    expect(args).toContain("--setting-sources=");
    expect(args).toContain("--permission-mode=plan");
    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain("--disable-slash-commands");
    expect(args).not.toContain("--dangerously-skip-permissions");
    const blocked = ["Bash", "Write", "Edit", "MultiEdit", "NotebookEdit", "TodoWrite", "ExitPlanMode"];
    expect(args).toContain(`--disallowedTools=${blocked.join(",")}`);
    expect(args).toContain("--tools=Read,Glob,Grep,AskUserQuestion");
    expect(JSON.parse(args[args.indexOf("--settings") + 1])).toMatchObject({ disableAllHooks: true, autoMemoryEnabled: false });
    await fake().next((frame) => frame.request?.subtype === "initialize");

    const request = permissionCapture("fg-allow").find((frame) => frame.type === "control_request")!;
    for (const tool of [...blocked, "Agent", "mcp__test__unknown"]) {
      const [answer] = await fake().replay([{ ...request, request_id: tool, request: { ...request.request, tool_name: tool } }]);
      expect(answer.response.response).toMatchObject({ behavior: "deny" });
      expect(sink.prompts.size).toBe(0);
    }
    expect(fake().received.some((frame) => frame.request?.subtype === "set_permission_mode")).toBe(false);

    const reading = fake().replay([{ ...request, request_id: "read", request: { ...request.request, tool_name: "Read", input: { file_path: "notes.md" } } }]);
    await until(() => sink.prompts.size === 1);
    expect(sink.prompts.current!.prompt.options.map(({ id }) => id)).toEqual(["allow", "deny"]);
    sink.prompts.current!.answer(["allow"], undefined);
    expect((await reading)[0].response.response).toMatchObject({ behavior: "allow", updatedInput: { file_path: "notes.md" } });
  });

  it("bypasses daily tool approvals in full access while keeping settings isolated and user interactions explicit", async () => {
    const { fake, sink } = startClaude({ dailyPolicy: "full", permission: "read-only" });
    await until(() => !!fake());
    const args = fake().args;
    expect(args).toEqual(expect.arrayContaining([
      "--permission-mode=bypassPermissions", "--allow-dangerously-skip-permissions",
      "--setting-sources=", "--strict-mcp-config", "--disable-slash-commands",
      "--tools=Read,Glob,Grep,AskUserQuestion,Bash,Write,Edit,MultiEdit,NotebookEdit,TodoWrite",
      "--disallowedTools=ExitPlanMode",
    ]));
    expect(JSON.parse(args[args.indexOf("--settings") + 1])).toEqual({ disableAllHooks: true, autoMemoryEnabled: false });
    await fake().next((frame) => frame.request?.subtype === "initialize");
    const request = permissionCapture("fg-allow").find((frame) => frame.type === "control_request")!;
    const [answer] = await fake().replay([request]);
    expect(answer.response.response).toEqual({
      behavior: "allow", updatedInput: request.request.input, toolUseID: request.request.tool_use_id,
    });
    expect(sink.prompts.size).toBe(0);

    const question = fake().replay([{
      type: "control_request", request_id: "question",
      request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", tool_use_id: "ask",
        input: { questions: [{ question: "Which?", options: [{ label: "A" }] }] } },
    }]);
    await until(() => sink.prompts.size === 1);
    expect(sink.prompts.current!.prompt).toMatchObject({ kind: "question", title: "Which?" });
    sink.prompts.current!.answer(["option-0"], undefined);
    expect((await question)[0].response.response.updatedInput.answers).toEqual({ "Which?": "A" });

    for (const tool of ["ExitPlanMode", "Bash"]) {
      const pending = fake().replay([{
        type: "control_request", request_id: tool,
        request: { subtype: "can_use_tool", tool_name: tool, tool_use_id: tool, requires_user_interaction: tool === "Bash", input: {} },
      }]);
      await until(() => sink.prompts.size === 1);
      expect(sink.prompts.current!.prompt).toMatchObject({ kind: "permission", toolCallId: tool });
      sink.prompts.current!.answer(["deny"], undefined);
      expect((await pending)[0].response.response.behavior).toBe("deny");
    }
  });

  it("forces manual daily approvals without persisting the first allowance", async () => {
    const { fake, sink } = startClaude({ dailyPolicy: "approve-each", permission: "full" });
    await until(() => !!fake());
    const args = fake().args;
    expect(args).toContain("--permission-mode=default");
    expect(args).toContain("--setting-sources=");
    expect(args).not.toContain("--dangerously-skip-permissions");
    const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
    expect(settings).toMatchObject({
      disableAllHooks: true,
      permissions: { disableBypassPermissionsMode: "disable", ask: ["Bash", "Write", "Edit", "MultiEdit", "NotebookEdit", "TodoWrite"] },
      sandbox: { autoAllowBashIfSandboxed: false },
    });
    await fake().next((frame) => frame.request?.subtype === "initialize");

    const request = permissionCapture("fg-allow").find((frame) => frame.type === "control_request")!;
    for (const [requestId, choice, behavior] of [["first", "allow", "allow"], ["second", "deny", "deny"]]) {
      const reply = fake().replay([{ ...request, request_id: requestId, request: { ...request.request, tool_use_id: requestId } }]);
      await until(() => sink.prompts.size === 1);
      expect(sink.prompts.current!.prompt.options.map(({ id }) => id)).toEqual(["allow", "deny"]);
      expect(() => sink.prompts.current!.answer(["allow-session"], undefined)).toThrow("无效的选择");
      sink.prompts.current!.answer([choice], undefined);
      const [answer] = await reply;
      expect(answer.response.response).toMatchObject({ behavior });
      expect(answer.response.response.updatedPermissions).toBeUndefined();
    }
  });

  it("does not attribute the first turn's output to a follow-up until its own UUID is echoed", async () => {
    const { chat, sink, fake } = startClaude();
    sink.turnAccepted = vi.fn();
    sink.turnEnded = vi.fn();
    await chat.send("one", [], 1);
    await until(() => fake()?.users.length === 1);
    fake().send(fake().users[0]);
    await until(() => vi.mocked(sink.turnAccepted!).mock.calls.length > 0);
    await chat.send("two", [], 2);
    await until(() => fake().users.length === 2);
    fake().send({ type: "assistant", uuid: "a", message: { role: "assistant", content: [{ type: "text", text: "still working" }] } });
    await until(() => rows(sink).some((row) => row.text === "still working"));
    expect(sink.turnAccepted).toHaveBeenCalledExactlyOnceWith(1);
    fake().send(fake().users[1]);
    fake().send({ type: "result", subtype: "success", is_error: false });
    await until(() => sink.activities.at(-1) === "idle");
    expect(sink.turnAccepted).toHaveBeenCalledWith(2, 1);
    expect(sink.turnEnded).toHaveBeenCalledExactlyOnceWith({ kind: "completed" }, 1);
  });

  it("shows a recorded turn: streamed text kept as one row, tool calls paired with their results, a message sent mid-turn", async () => {
    const { chat, sink, fake } = startClaude();
    await until(() => !!fake());
    const turns = foldCapture();
    fake().onUser = async (_frame, index) => {
      await fake().replay(index === 0 ? [...turns[0], ...turns[1]] : turns[2]);
    };
    await chat.send("Use the Bash tool to run `sleep 8` two separate times", []);
    // As recorded: the second message was sent while the first `sleep 8` ran.
    await until(() => rows(sink).some((row) => row.kind === "tool"));
    await chat.send("Also say the word banana at the end of your reply.", []);
    await until(() => rows(sink).some((row) => row.text === "FIRST DONE banana") && sink.activities.at(-1) === "idle");

    const tools = rows(sink).filter((row) => row.kind === "tool");
    const results = rows(sink).filter((row) => row.kind === "result");
    expect(tools.map((row) => [row.name, row.callID])).toEqual([["Bash", "toolu_01GoyahVsaJSkqYZzb3ci9KQ"], ["Bash", "toolu_01MxJ1cYsSb1chARZ735hbRk"]]);
    expect(JSON.parse(tools[0].text)).toMatchObject({ command: "sleep 8" });
    expect(results.map((row) => [row.callID, row.text, row.failed ?? false])).toEqual([
      ["toolu_01GoyahVsaJSkqYZzb3ci9KQ", "(Bash completed with no output)", false],
      ["toolu_01MxJ1cYsSb1chARZ735hbRk", "(Bash completed with no output)", false],
    ]);
    // Streamed ("FIRST DONE ban" + "ana") and then confirmed: one row, not two.
    expect(rows(sink).filter((row) => row.text.includes("FIRST DONE"))).toHaveLength(1);
    expect(rows(sink).filter((row) => row.kind === "assistant")).toHaveLength(1);
    // The CLI's echo of what was sent is not a second copy of the user's message.
    expect(rows(sink).filter((row) => row.kind === "user")).toHaveLength(0);
    expect(rows(sink).map((row) => row.kind)).toEqual(["tool", "result", "tool", "result", "assistant"]);
    expect(sink.sessions).toContain("00000000-0000-4000-8000-00000000c1a0");
    expect(sink.models).toContain("claude-opus-5-5[1m]");
    expect(fake().users.map((frame) => frame.message.content)).toEqual([
      "Use the Bash tool to run `sleep 8` two separate times", "Also say the word banana at the end of your reply.",
    ]);
  });

  it("asks a recorded permission request and answers Claude Code's request with the user's choice", async () => {
    const { chat, sink, fake } = startClaude();
    await until(() => !!fake());
    const frames = permissionCapture("fg-allow");
    let answers: Array<Record<string, any>> = [];
    fake().onUser = async () => { answers = await fake().replay(frames); };
    await chat.send("Use the Agent tool once", []);
    await until(() => sink.prompts.size === 1);
    const prompt = sink.prompts.current!.prompt;
    expect(prompt).toMatchObject({ kind: "permission", allowsText: true });
    expect(prompt.detail).toContain("touch c9-probe-fg.txt");
    expect(prompt.options.map((option) => option.id)).toEqual(["allow", "allow-session", "deny"]);
    expect(() => sink.prompts.current!.answer(["nonsense"], undefined)).toThrow();
    sink.prompts.current!.answer(["allow"], undefined);
    expect(sink.prompts.size).toBe(0);
    await until(() => answers.length === 1 && rows(sink).some((row) => row.text === "done"));
    expect(answers[0].response).toMatchObject({
      subtype: "success", request_id: "f55de2cf-c186-4638-9e9c-b496e9c5724a",
      response: { behavior: "allow", updatedInput: { command: "touch c9-probe-fg.txt" }, toolUseID: "toolu_01FhwxeGHaF27KdU7vjJAxB5" },
    });
    // The subagent's own rows stay inside its tool call; its hand-back is the Agent tool's result.
    expect(rows(sink).filter((row) => row.kind === "tool").map((row) => row.name)).toEqual(["Agent"]);
    expect(rows(sink).find((row) => row.kind === "result")?.callID).toBe("toolu_01DF3UWnLKgEKcujFQZDvLHD");
  });

  it("in 完全访问 allows Claude Code's own asks at once, but still asks the person's questions and plans", async () => {
    const { chat, sink, fake } = startClaude({ permission: "full" });
    await until(() => !!fake());
    expect(fake().args).toContain("--dangerously-skip-permissions");
    const request = permissionCapture("fg-allow").find((frame) => frame.type === "control_request")!;
    const ask = { type: "control_request", request_id: "ask-full", request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", tool_use_id: "toolu_q", input: { questions: [{ question: "Go?", options: [{ label: "Yes" }] }] } } };
    let answers: Array<Record<string, any>> = [];
    fake().onUser = async () => { answers = await fake().replay([request, ask]); };
    await chat.send("go", []);
    await until(() => sink.prompts.size === 1);
    expect(answers).toHaveLength(0);
    expect(fake().received.find((frame) => frame.response?.request_id === request.request_id)?.response.response).toMatchObject({ behavior: "allow" });
    expect(sink.prompts.current!.prompt).toMatchObject({ kind: "question", title: "Go?" });
    sink.prompts.current!.answer(["option-0"], undefined);
    await until(() => answers.length === 2);
  });

  it("allows for the session only, and refuses with what the user typed", async () => {
    const { chat, sink, fake } = startClaude();
    await until(() => !!fake());
    const request = permissionCapture("fg-allow").find((frame) => frame.type === "control_request")!;
    const second = { ...request, request_id: "second", request: { ...request.request, tool_use_id: "toolu_second" } };
    let answers: Array<Record<string, any>> = [];
    fake().onUser = async () => { answers = await fake().replay([request, second]); };
    await chat.send("go", []);
    await until(() => sink.prompts.size === 1);
    expect(sink.prompts.current!.answer(["allow-session"], undefined)).toMatchObject({ effect: "allow", scope: "session" });
    await until(() => sink.prompts.size === 1);
    expect(sink.prompts.current!.answer([], "use mkdir instead")).toMatchObject({ effect: "deny", scope: "once" });
    await until(() => answers.length === 2);
    const session = answers[0].response.response;
    expect(session.behavior).toBe("allow");
    expect(session.updatedPermissions.length).toBeGreaterThan(0);
    expect(session.updatedPermissions.every((rule: { destination: string }) => rule.destination === "session")).toBe(true);
    expect(answers[1].response.response).toMatchObject({ behavior: "deny", message: expect.stringContaining("use mkdir instead") });
  });

  it("submits all AskUserQuestion pages together by question ID", async () => {
    const { chat, sink, fake } = startClaude();
    await until(() => !!fake());
    const ask = {
      type: "control_request", request_id: "ask-1",
      request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", tool_use_id: "toolu_ask", input: { questions: [
        { question: "Which database?", header: "DB", options: [{ label: "Postgres" }, { label: "SQLite", description: "file based" }], multiSelect: false },
        { question: "Which extras?", header: "Extras", options: [{ label: "Auth" }, { label: "Billing" }], multiSelect: true },
      ] } },
    };
    let answers: Array<Record<string, any>> = [];
    fake().onUser = async () => { answers = await fake().replay([ask]); };
    await chat.send("set it up", []);
    await until(() => sink.prompts.size === 1);
    const first = sink.prompts.current!.prompt;
    expect(first).toMatchObject({ kind: "question", title: "Which database?", allowsText: true });
    expect(first.options[1]).toMatchObject({ label: "SQLite", description: "file based" });
    expect(() => sink.prompts.current!.answer(["option-0", "option-1"], undefined)).toThrow("只能选一项");
    expect(first.interaction).toMatchObject({
      kind: "question", submission: "batch", canSkip: false,
      questions: [
        { id: "q-0", header: "DB", selection: "single", required: true, allowOther: true },
        { id: "q-1", header: "Extras", selection: "multiple", required: true },
      ],
    });
    const pending = sink.prompts.current!;
    expect(() => pending.answer([], undefined, { kind: "question", answers: [] })).toThrow();
    expect(sink.prompts.current).toBe(pending);
    expect(pending.answer([], undefined, { kind: "question", answers: [
      { questionId: "q-1", optionIds: ["option-0", "option-1"], otherText: "Search" },
      { questionId: "q-0", optionIds: ["option-1"] },
    ] })).toEqual({ effect: "allow", answerLabel: "SQLite；Auth, Billing, Search" });
    expect(sink.prompts.size).toBe(0);
    await until(() => answers.length === 1);
    expect(answers[0].response.response).toEqual({
      behavior: "allow", toolUseID: "toolu_ask",
      updatedInput: { ...ask.request.input, answers: { "Which database?": "SQLite", "Which extras?": "Auth, Billing, Search" } },
    });
  });

  it("leaves plan mode when a plan is approved (read-only starts in plan mode)", async () => {
    const { chat, sink, fake } = startClaude({ permission: "read-only" });
    await until(() => !!fake());
    expect(fake().args.join(" ")).toContain("--permission-mode plan");
    const plan = { type: "control_request", request_id: "plan-1", request: { subtype: "can_use_tool", tool_name: "ExitPlanMode", tool_use_id: "toolu_plan", input: { plan: "1. Edit\n2. Test" } } };
    let answers: Array<Record<string, any>> = [];
    fake().onUser = async () => { answers = await fake().replay([plan]); };
    await chat.send("plan it", []);
    await until(() => sink.prompts.size === 1);
    expect(sink.prompts.current!.prompt).toMatchObject({ title: "批准这个计划？", detail: "1. Edit\n2. Test" });
    sink.prompts.current!.answer(["allow"], undefined);
    await until(() => answers.length === 1);
    expect(chat.currentPermission).toBe("default");
    const mode = await fake().next((frame) => frame.request?.subtype === "set_permission_mode");
    expect(mode.request.mode).toBe("default");
    expect(fake().received.indexOf(mode)).toBeLessThan(fake().received.findIndex((frame) => frame.type === "control_response"));
  });

  it("keeps one prompt ID when legacy callers answer multiple pages", async () => {
    const { sink, fake } = startClaude();
    await until(() => !!fake());
    const reply = fake().replay([{
      type: "control_request", request_id: "legacy",
      request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", tool_use_id: "legacy",
        input: { questions: [
          { question: "DB?", options: [{ label: "SQLite" }] },
          { question: "Extras?", multiSelect: true, options: [{ label: "Auth" }] },
        ] } },
    }]);
    await until(() => sink.prompts.size === 1);
    const pending = sink.prompts.current!;
    expect(pending.answer(["option-0"], undefined)).toBe(false);
    expect(sink.prompts.current).toBe(pending);
    expect(pending.prompt.title).toBe("Extras?");
    expect(pending.answer(["option-0"], "Search")).toMatchObject({ effect: "allow" });
    expect((await reply)[0].response.response.updatedInput.answers).toEqual({ "DB?": "SQLite", "Extras?": "Auth, Search" });
  });

  it("preserves long question keys and labels and denies cancelled questionnaires", async () => {
    const { sink, fake } = startClaude();
    await until(() => !!fake());
    const question = "Q".repeat(1200);
    const label = "L".repeat(750);
    for (const action of ["accept", "cancel", "decline"] as const) {
      const reply = fake().replay([{
        type: "control_request", request_id: action,
        request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", tool_use_id: action,
          input: { questions: [{ question, options: [{ label }] }] } },
      }]);
      await until(() => sink.prompts.size === 1);
      const outcome = sink.prompts.current!.answer([], undefined, {
        kind: "question", action, answers: action === "accept" ? [{ questionId: "q-0", optionIds: ["option-0"] }] : [],
      });
      const result = (await reply)[0].response.response;
      if (action === "accept") {
        expect(outcome).toEqual({ effect: "allow", answerLabel: label });
        expect(result.updatedInput.answers).toEqual({ [question]: label });
      } else {
        expect(outcome).toEqual({ effect: "deny" });
        expect(result).toMatchObject({ behavior: "deny", message: "用户取消了问题回答" });
      }
    }
  });

  it("reviews the entire plan and forwards revision feedback in plan mode", async () => {
    const { chat, sink, fake } = startClaude({ permission: "full" });
    await until(() => !!fake());
    fake().send({ type: "system", subtype: "status", status: null, permissionMode: "plan" });
    await until(() => chat.currentPermission === "read-only");
    const plan = "# Plan\n" + "a".repeat(22000);
    const reply = fake().replay([{
      type: "control_request", request_id: "revision",
      request: { subtype: "can_use_tool", tool_name: "ExitPlanMode", tool_use_id: "review", input: { plan } },
    }]);
    await until(() => sink.prompts.size === 1);
    expect(sink.prompts.current!.prompt.interaction).toMatchObject({
      kind: "review", artifact: { kind: "markdown", inlineContent: plan, truncated: false },
      decisions: [{ id: "approve", effect: "continue" }, { id: "revise", effect: "revise" }],
    });
    expect(sink.prompts.current!.answer([], undefined, {
      kind: "review", decisionId: "revise", comment: "先补集成测试",
    })).toMatchObject({ effect: "revise" });
    expect((await reply)[0].response.response).toMatchObject({ behavior: "deny", message: "先补集成测试" });
    expect(chat.currentPermission).toBe("read-only");
  });

  it.each([
    ["Edit", { file_path: "a", old_string: "old", new_string: "new" }, { diffs: [{ path: "a", oldText: "old", newText: "new" }] }],
    ["MultiEdit", { file_path: "b", edits: [{ old_string: "a", new_string: "b" }, { old_string: "c", new_string: "d" }] },
      { diffs: [{ path: "b", newText: "b" }, { path: "b", newText: "d" }] }],
    ["Write", { file_path: "c", content: "created" }, { diffs: [{ path: "c", kind: "create", newText: "created" }] }],
    ["Write", { file_path: "src/main/structured-chat/claude-chat.ts", content: "replacement" },
      { diffs: [{ kind: "modify", newText: "replacement" }] }],
    ["Bash", { command: "pwd" }, { command: { display: "pwd" } }],
    ["WebFetch", { url: "https://example.org" }, { permissionsSummary: [{ entries: ["https://example.org"] }] }],
    ["mcp__demo__list", {}, { mcpServer: "demo", mcpTool: "list" }],
  ] as const)("previews %s and sends denial comments", async (tool, input, preview) => {
    const { sink, fake } = startClaude({ cwd: process.cwd() });
    await until(() => !!fake());
    const reply = fake().replay([{
      type: "control_request", request_id: "preview",
      request: { subtype: "can_use_tool", tool_name: tool, tool_use_id: "preview", input, default_to_no: true },
    }]);
    await until(() => sink.prompts.size === 1);
    expect(sink.prompts.current!.prompt.interaction).toMatchObject({
      kind: "permission", ...preview, allowApproveShortcut: false,
      decisions: [{ id: "allow", requiresConfirmation: true }, { id: "deny", defaultFocus: true, recommended: true }],
    });
    expect(sink.prompts.current!.answer([], undefined, {
      kind: "permission", decisionId: "deny", comment: "请先解释",
    })).toEqual({ effect: "deny", scope: "once", answerLabel: "拒绝：请先解释" });
    expect((await reply)[0].response.response).toMatchObject({ behavior: "deny", message: "请先解释" });
  });

  it.each(["auto_mode_unchecked", "suppress_always_allow_rule"])("blocks full access and session grants for %s", async (flag) => {
    const { sink, fake } = startClaude({ permission: "full" });
    await until(() => !!fake());
    const frame = permissionCapture("fg-allow").find((item) => item.type === "control_request")!;
    const reply = fake().replay([{ ...frame, request: { ...frame.request, [flag]: true } }]);
    await until(() => sink.prompts.size === 1);
    const pending = sink.prompts.current!;
    expect(pending.prompt.options.map(({ id }) => id)).toEqual(["allow", "deny"]);
    expect(() => pending.answer([], undefined, { kind: "permission", decisionId: "allow-session" })).toThrow();
    expect(pending.answer(["deny"], "stop")).toMatchObject({ effect: "deny", scope: "once" });
    expect((await reply)[0].response.response).toMatchObject({ behavior: "deny", message: "stop" });
  });

  it("publishes todos and reconciles parallel task IDs, failed updates and deletion", async () => {
    const { sink, fake } = startClaude();
    const plan = vi.fn();
    sink.plan = plan;
    await until(() => !!fake());
    const use = (id: string, name: string, input: object) => fake().send({
      type: "assistant", uuid: id, message: { id, content: [{ type: "tool_use", id, name, input }] },
    });
    const result = (id: string, taskId?: string, failed = false) => fake().send({
      type: "user", tool_use_result: taskId ? { task: { id: taskId } } : {},
      message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok", is_error: failed }] },
    });
    use("todos", "TodoWrite", { todos: [{ content: "Plan", status: "in_progress" }] });
    await until(() => plan.mock.calls.length === 1);
    expect(plan).toHaveBeenLastCalledWith([expect.objectContaining({ title: "Plan", status: "in_progress" })]);
    result("todos");
    use("clear", "TodoWrite", { todos: [] });
    result("clear");
    use("a", "TaskCreate", { subject: "Test" });
    use("b", "TaskCreate", { subject: "Ship" });
    result("b", "2");
    result("a", "1");
    use("edit", "TaskUpdate", { taskId: "1", subject: "Run tests", status: "completed" });
    result("edit");
    use("bad", "TaskUpdate", { taskId: "2", status: "completed" });
    result("bad", undefined, true);
    use("remove", "TaskUpdate", { taskId: "1", status: "deleted" });
    await until(() => plan.mock.calls.length >= 13);
    expect(plan).toHaveBeenCalledWith([
      { id: "1", title: "Run tests", status: "completed" }, { id: "2", title: "Ship", status: "pending" },
    ]);
    expect(plan).toHaveBeenLastCalledWith([{ id: "2", title: "Ship", status: "pending" }]);
  });

  it("links the pending timeline row to the SDK UUID and keeps interrupt receipts", async () => {
    const { chat, sink, fake } = startClaude();
    sink.timeline.upsert({ id: "user:test", kind: "user", text: "go", pending: true });
    await chat.send("go", []);
    await until(() => !!fake() && fake().users.length === 1);
    const uuid = fake().users[0].uuid;
    expect(sink.timeline.get("user:test")?.providerMessageId).toBe(uuid);
    const original = fake().onFrame;
    fake().onFrame = (frame) => {
      if (frame.request?.subtype === "interrupt") {
        fake().send({ type: "control_response", response: {
          subtype: "success", request_id: frame.request_id, response: { still_queued: [uuid] },
        } });
      } else original?.(frame);
    };
    await chat.interrupt();
    expect(chat.lastInterruptReceipt).toMatchObject({ still_queued: [uuid] });
    fake().onFrame = (frame) => {
      if (frame.request?.subtype === "interrupt") {
        fake().send({ type: "control_response", response: {
          subtype: "error", request_id: frame.request_id, error: "interrupt failed",
        } });
      } else original?.(frame);
    };
    await expect(chat.interrupt()).rejects.toThrow("interrupt failed");
    expect(chat.lastInterruptReceipt).toBeUndefined();
    expect(sink.notices.at(-1)).toContain("interrupt failed");
  });

  it("interrupts: Claude Code withdraws the open request, and the prompt goes", async () => {
    const { chat, sink, fake } = startClaude();
    await until(() => !!fake());
    const request = permissionCapture("fg-allow").find((frame) => frame.type === "control_request")!;
    fake().onUser = () => { fake().send(request); };
    fake().onInterrupt = () => {
      fake().send({ type: "control_cancel_request", request_id: request.request_id });
      fake().send({ type: "result", subtype: "error_during_execution", is_error: true, duration_ms: 1, duration_api_ms: 1, num_turns: 1, session_id: "s", total_cost_usd: 0,
        usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }, modelUsage: {}, permission_denials: [], errors: [], uuid: "r1" });
    };
    await chat.send("go", []);
    await until(() => sink.prompts.size === 1);
    await chat.interrupt();
    await until(() => sink.prompts.size === 0 && sink.activities.at(-1) === "idle");
    expect(sink.notices).toContain("已中断这一轮。");
    // A withdrawn request gets no answer.
    expect(fake().received.some((frame) => frame.type === "control_response" && frame.response?.request_id === request.request_id)).toBe(false);
  });

  it("reports the process dying with what it wrote to stderr; a resume passes the session id", async () => {
    const { chat, sink, fake } = startClaude();
    await until(() => !!fake());
    fake().onUser = () => {
      fake().stderr.write("Error: something broke\n");
      fake().exit(1);
    };
    await chat.send("hello", []);
    await until(() => sink.endings.length === 1);
    expect(sink.endings[0]).toContain("状态 1");
    expect(sink.endings[0]).toContain("something broke");
    expect(chat.ended).toBe(true);
    await expect(chat.send("again", [])).rejects.toThrow();

    const resumed = startClaude({ resume: "00000000-0000-4000-8000-00000000c1a0" });
    await until(() => !!resumed.fake());
    expect(resumed.fake().args).toContain("--resume=00000000-0000-4000-8000-00000000c1a0");
  });

  it("shows an unparsable line as a notice and reads a frame split across chunks", async () => {
    const { chat, sink, fake } = startClaude();
    await until(() => !!fake());
    fake().onUser = () => {
      fake().send({ type: "system", subtype: "init", session_id: "11111111-2222-3333-4444-555555555555", model: "m", permissionMode: "default", tools: [], cwd: "/tmp/project", uuid: "i" });
      fake().stdout.write("this is not json\n");
      const frame = Buffer.from(`${JSON.stringify({ type: "assistant", uuid: "u1", session_id: "s", parent_tool_use_id: null, message: { id: "msg_x", role: "assistant", content: [{ type: "text", text: "你好，世界" }] } })}\n`);
      // Cut inside a multi-byte character.
      const cut = frame.indexOf(Buffer.from("世")) + 1;
      fake().stdout.write(frame.subarray(0, cut));
      setTimeout(() => fake().stdout.write(frame.subarray(cut)), 20);
    };
    await chat.send("hi", []);
    await until(() => rows(sink).some((row) => row.text === "你好，世界"));
    expect(sink.notices.some((text) => text.includes("this is not json"))).toBe(true);
    expect(chat.ended).toBe(false);
  });

  it("closes by ending stdin, and the process is signalled when it does not exit", async () => {
    const { chat, sink, fake } = startClaude();
    await until(() => !!fake());
    chat.close(50);
    await until(() => fake().stdinEnded);
    await until(() => sink.endings.length === 1, 3_000);
    expect(sink.endings[0]).toBeUndefined();
    expect(fake().signals[0]).toBe("SIGTERM");
  });

  it("supports live setOptions (model & effort), live vs restart-required setPermission, waitExit, and result contextUsage", async () => {
    const { chat, sink, fake } = startClaude({ permission: "default" });
    const liveModels: string[] = [];
    const liveEfforts: string[] = [];
    const contextUsages: Array<{ usedTokens: number; maxTokens?: number }> = [];
    const origModel = sink.model;
    sink.model = (m) => { liveModels.push(m); origModel(m); };
    sink.effort = (e) => { liveEfforts.push(e); };
    sink.contextUsage = (u) => { contextUsages.push(u); };
    await until(() => !!fake());

    // Live model and effort updates send SDK control requests and report applied state.
    const optResult = await chat.setOptions({ model: "claude-opus-4-6", effort: "high" });
    expect(optResult).toMatchObject({
      model: "claude-opus-4-6",
      effort: "high",
      optionState: { model: "applied", effort: "applied" },
    });
    expect(liveModels).toContain("claude-opus-4-6");
    expect(liveEfforts).toContain("high");
    await expect(chat.setOptions({ model: "", effort: "auto" })).resolves.toMatchObject({
      model: "", effort: "auto", optionState: { model: "applied", effort: "applied" },
    });

    // Live permission change from default -> auto applies immediately via setPermissionMode.
    const permResult = await chat.setPermission("auto");
    expect(permResult).toEqual({ applied: "immediate" });

    // Result frame reports contextUsage when usage/modelUsage are present.
    await chat.send("usage check", []);
    await until(() => fake().users.length === 1);
    fake().send({
      type: "result",
      subtype: "success",
      is_error: false,
      session_id: "11111111-2222-3333-4444-555555555555",
      usage: { input_tokens: 8000, cache_read_input_tokens: 4000, output_tokens: 500 },
      modelUsage: { "claude-opus-4-6": { contextWindow: 200000 } },
    });
    await until(() => contextUsages.length === 1);
    expect(contextUsages[0]).toMatchObject({ usedTokens: 12500, maxTokens: 200000 });

    // waitExit resolves once closed.
    chat.close(50);
    await chat.waitExit(2_000);
    expect(chat.ended).toBe(true);

    // Downgrading launch-bound "full" (--dangerously-skip-permissions) requires restart.
    const fullChat = startClaude({ permission: "full" });
    await until(() => !!fullChat.fake());
    const downgrade = await fullChat.chat.setPermission("default");
    expect(downgrade).toEqual({ applied: "next_restart" });
  });

  it("ignores <synthetic> and error-frame models so API errors never overwrite the real model", async () => {
    const { chat, sink, fake } = startClaude();
    await until(() => !!fake());
    await chat.send("hello", []);
    await until(() => fake().users.length === 1);
    fake().send({
      type: "system",
      subtype: "init",
      session_id: "11111111-2222-3333-4444-555555555555",
      model: "claude-sonnet-4-6",
    });
    fake().send({
      type: "assistant",
      error: "unknown",
      uuid: "err-1",
      message: {
        id: "msg-err-1",
        model: "<synthetic>",
        content: [{ type: "text", text: "API Error: Request blocked (HTTP 403)" }],
      },
    });
    fake().send({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      session_id: "11111111-2222-3333-4444-555555555555",
      errors: ["API Error: Request blocked (HTTP 403)"],
      result: "API Error: Request blocked (HTTP 403)",
    });
    await until(() => sink.outcomes.length === 1);
    expect(sink.models).toEqual(["claude-sonnet-4-6"]);
    expect(sink.models).not.toContain("<synthetic>");
    expect(rows(sink).some((row) => row.text.includes("HTTP 403"))).toBe(true);
    expect(rows(sink).every((row) => row.model !== "<synthetic>")).toBe(true);
  });

  it("reports per-model supportedEfforts and filters terminal-only commands after init", async () => {
    let fake: FakeClaude | undefined;
    const { sink } = startClaude({
      process: {
        spawnLocal: (command, args) => {
          const child = new FakeClaude(command, args);
          const original = child.onFrame;
          child.onFrame = (frame) => {
            if (frame.type === "control_request" && frame.request?.subtype === "initialize") {
              child.send({
                type: "control_response",
                response: {
                  subtype: "success",
                  request_id: frame.request_id,
                  response: {
                    commands: ["doctor", "color", "reload-plugins", "review"].map((name) => ({ name, description: name })),
                    models: [
                      { value: "claude-opus-4-6", displayName: "Claude Opus 4.6", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "max"] },
                      { value: "claude-sonnet-4-6", displayName: "Claude Sonnet 4.6", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] },
                      { value: "claude-haiku-4-5", displayName: "Claude Haiku 4.5", supportsEffort: false },
                    ],
                  },
                },
              });
              return;
            }
            original?.(frame);
          };
          fake = child;
          return child.asChild();
        },
      },
    });
    const liveUpdates: Array<{ models?: readonly unknown[]; efforts?: readonly unknown[] }> = [];
    const commands = vi.fn();
    sink.commands = commands;
    sink.liveOptions = (live) => { liveUpdates.push(live); };
    await until(() => Boolean(fake));
    fake!.send({
      type: "system",
      subtype: "init",
      session_id: "11111111-2222-3333-4444-555555555555",
      model: "claude-sonnet-4-6",
      terminal_slash_commands: ["doctor", "/color", "reload-plugins"],
    });
    await until(() => liveUpdates.length >= 1 && commands.mock.calls.length > 0);
    expect(commands).toHaveBeenCalledWith([{ name: "review", description: "review" }]);
    expect(liveUpdates.at(-1)).toEqual({
      models: [
        { id: "claude-opus-4-6", label: "Claude Opus 4.6", supportedEfforts: ["low", "medium", "high", "max"] },
        { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", supportedEfforts: ["low", "medium", "high"] },
        { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", supportedEfforts: [] },
      ],
    });
  });
});
