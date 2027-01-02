import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, appendFile, readdir, rm, symlink, realpath, stat, utimes } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { mobileInteraction } from "./mobile-chat-interaction";
import { SessionCommandCatalog } from "./agent-transcript-commands";
import { readAgentTranscript } from "./agent-transcript-reader";
import { MobileSessionChat, mobileHostServices, normalizeAgentRecord } from "./mobile-session-chat";
import type { AppSnapshot, HostRecord } from "../../shared/contracts";
import type { PaneHookState } from "../../shared/hook-contracts";
import type { AgentTerminal } from "../executions/AgentTerminal";
import { paneForTarget } from "../hooks/pane-state";
import { CodexCloudInputBlockedError, type GuardTerminalAction } from "../sessions/codex-cloud-auto-reconnect";
import { isTmuxPaneId, tmuxStateKey } from "../sessions/tmux-ids";
import { DaemonBackend } from "../sessions/DaemonBackend";
import { SessionBackends } from "../sessions/SessionBackends";
import { TmuxBackend } from "../sessions/TmuxBackend";

/** What a tmux pane's terminal answers about its own ids, for the hand-made terminals below. */
const tmuxRules = { stateKey: tmuxStateKey, resolveTarget: paneForTarget, isTerminalId: isTmuxPaneId };

const execute = promisify(execFile);
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((p) => rm(p, { recursive: true, force: true }))); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "moshi-transcript-")); roots.push(root);
  const logs = join(root, ".claude/projects/example");
  await mkdir(logs, { recursive: true }); await mkdir(join(root, ".moshi/state"), { recursive: true });
  const path = join(logs, "test-session.jsonl");
  const identity = (file = path, pid = 42) => writeFile(join(root, ".moshi/state/pane-1.transcript.json"), JSON.stringify({
    panePid: pid, agent: "claude", payload: { session_id: "test-session", transcript_path: file },
  }));
  await identity();
  const read = async (cursor = "", env: NodeJS.ProcessEnv = {}) => JSON.parse((await execute("python3", ["-c", readAgentTranscript, "pane-1", "42", cursor],
    { env: { ...process.env, HOME: root, CLAUDE_CONFIG_DIR: join(root, ".claude"), ANTIGRAVITY_HOME: "", GEMINI_CLI_HOME: "", ...env }, maxBuffer: 4_000_000 })).stdout);
  return { root, path, identity, read };
}

const agySession = "1d35227f-1096-41f3-a511-331ef87bffd9";
const jsonl = (record: object) => `${JSON.stringify(record)}\n`;
async function antigravityLog(base: string, sid: string, content: string, name = "transcript_full.jsonl") {
  const logs = join(base, "brain", sid, ".system_generated", "logs");
  await mkdir(logs, { recursive: true });
  const path = join(logs, name);
  await writeFile(path, content);
  return path;
}

describe("live session context and commands", () => {
  const target = { hostId: "mac", sessionId: "s" };
  function setup(agent: string, home: string) {
    const session = { id: "s", provider: "tmux", remoteSessionId: "s", cwd: join(home, "workspace") };
    const host = { id: "mac", address: "127.0.0.1", username: userInfo().username };
    const snapshot = () => ({ hosts: [{ host, sessions: [session] }] }) as unknown as AppSnapshot;
    const terminal = { ...tmuxRules, panes: async () => [{ paneId: "%1", panePid: 42, agent, seq: 5,
      state: "idle", currentCommand: agent, sessionName: "s", active: true, windowActive: true }] } as unknown as AgentTerminal;
    let offset = 0;
    const run = vi.fn();
    const chat = new MobileSessionChat(snapshot, terminal, { run } as never, { skills: { home } });
    const push = (records: object[], identity = "session", extra: object = {}) => {
      const rows = records.map(value => ({ value, offset: offset++ }));
      run.mockResolvedValueOnce({ stdout: JSON.stringify({ available: true, agent, agentSessionID: "sid", identity,
        cursor: JSON.stringify({ identity, offset }), records: rows, ...extra }), stderr: "", exitCode: 0 });
    };
    const read = async (cursor = "") => {
      const page = await chat.read({ ...target, cursor });
      if (!("events" in page)) throw new Error(String(page.reason));
      return page;
    };
    return { read, push, chat, session };
  }

  it("uses only the newest main-chain Claude snapshot and shares it with terminal reads", async () => {
    const { root } = await fixture();
    const { push, read, chat } = setup("claude", root);
    const assistant = (usage: object) => ({ type: "assistant", message: { model: "claude-opus-5-5", usage } });
    push([assistant({ input_tokens: 6000 }), assistant({ input_tokens: 11, cache_read_input_tokens: 85,
      cache_creation_input_tokens: 4, output_tokens: 5 }), { ...assistant({ input_tokens: 100000 }), isSidechain: true },
      { ...assistant({ input_tokens: 99999 }), parent_tool_use_id: "sub" }]);
    const first = await read();
    expect(first.contextUsage).toEqual({ usedTokens: 105, maxTokens: 200000, inputTokens: 11, cachedInputTokens: 89, outputTokens: 5 });
    expect(first.availableCommands?.map(c => c.name)).toEqual(expect.arrayContaining(["compact", "clear", "security-review"]));
    push([]);
    expect(await chat.chatRead({ ...target, cursor: first.cursor })).toMatchObject({ record: {
      model: "claude-opus-5-5", contextUsage: first.contextUsage, events: [],
    } });
    push([{ type: "system", subtype: "compact_boundary", compact_metadata: { pre_tokens: 105, post_tokens: 31 } }]);
    const compact = await read(first.cursor);
    expect(compact.contextUsage).toEqual({ usedTokens: 31, maxTokens: 200000 });
    expect(compact.events).toMatchObject([{ kind: "notice", text: "上下文已压缩（105 → 31 tokens）" }]);
    expect(compact).not.toHaveProperty("availableCommands");
    push([assistant({ input_tokens: 999 })], "session", { mode: "older" });
    await read(compact.cursor);
    push([]);
    expect((await read(compact.cursor)).contextUsage).toEqual(compact.contextUsage);
    push([], "session", { reset: true });
    const reset = await read(compact.cursor);
    expect(reset.contextUsage).toBeUndefined();
    expect(reset.model).toBeUndefined();
    expect(reset.availableCommands).toEqual(first.availableCommands);
  });

  it("keeps Codex last_token_usage rather than cumulative counters and drops stale identity state", async () => {
    const { root } = await fixture();
    const { push, read } = setup("codex", root);
    const count = (info: object) => ({ type: "event_msg", payload: { type: "token_count",
      info: { total_token_usage: { total_tokens: 999000 }, ...info } } });
    push([{ type: "turn_context", payload: { model: "gpt-6" } },
      count({ model_context_window: 400000, last_token_usage: {
        input_tokens: 200, cached_input_tokens: 90, output_tokens: 50, reasoning_output_tokens: 12, total_tokens: 251,
      } })]);
    const first = await read();
    expect(first.contextUsage).toEqual({ usedTokens: 251, maxTokens: 400000, inputTokens: 200,
      cachedInputTokens: 90, outputTokens: 50, reasoningTokens: 12 });
    expect(first.availableCommands?.map(c => c.name)).toContain("review");
    push([count({ last_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 5 } })]);
    expect((await read(first.cursor)).contextUsage).toMatchObject({ usedTokens: 105, maxTokens: 258400 });
    push([], "other");
    const other = await read(first.cursor);
    expect(other.contextUsage).toBeUndefined();
    expect(other.model).toBeUndefined();
    expect(other.availableCommands).toEqual(first.availableCommands);
  });

  it("follows Antigravity's actual model and separate input, cache and output counters", async () => {
    const { root } = await fixture();
    const { push, read } = setup("antigravity", root);
    push([{ type: "PLANNER_RESPONSE", model: "claude-opus-5-5", input_tokens: 500, cache_read_tokens: 100, output_tokens: 60 }]);
    const first = await read();
    expect(first.contextUsage).toEqual({ usedTokens: 660, inputTokens: 500, cachedInputTokens: 100, outputTokens: 60, maxTokens: 200000 });
    push([{ type: "PLANNER_RESPONSE", model: "gemini-4-high" }]);
    expect(await read(first.cursor)).toMatchObject({ model: "gemini-4-high", contextUsage: { usedTokens: 660, maxTokens: 1000000 } });
    push([{ type: "PLANNER_RESPONSE", tokens: { input: 600, cached: 400, output: 23, thoughts: 7, tool: 5 } }]);
    expect((await read(first.cursor)).contextUsage).toEqual({ inputTokens: 205, cachedInputTokens: 400,
      outputTokens: 30, reasoningTokens: 7, usedTokens: 635, maxTokens: 1000000 });
    push([{ type: "PLANNER_RESPONSE", model: "claude-opus-5-5" }], "next");
    const fresh = await read();
    expect(fresh.model).toBe("claude-opus-5-5");
    expect(fresh.contextUsage).toBeUndefined();
  });

  it("reads remote skill headers on their own host, once per workspace, without transferring bodies", async () => {
    const { root } = await fixture();
    const workspace = join(root, "repo");
    const path = join(workspace, ".codex/skills/remote-review");
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "SKILL.md"), "---\nname: remote-review\ndescription: Remote tool\n---\nSECRET BODY");
    const host = { id: "remote", address: "example.invalid" } as HostRecord;
    const run = vi.fn(async (_host: unknown, argv: string[]) => {
      const result = await execute(argv[0], argv.slice(1), { env: { ...process.env, HOME: root } });
      expect(result.stdout).not.toContain("SECRET BODY");
      return result;
    });
    const catalog = new SessionCommandCatalog();
    const read = (cwd: string) => catalog.read({ run } as never, host, cwd, "codex");
    const [one, two] = await Promise.all([read(workspace), read(workspace)]);
    expect(one.commands).toContainEqual({ name: "remote-review", description: "Remote tool" });
    expect(two).toEqual(one);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0]).toBe(host);
    expect((await read(root)).commands.map(c => c.name)).not.toContain("remote-review");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("does not delay transcript reads on a slow remote skill scan", async () => {
    vi.useFakeTimers();
    try {
      let finish!: (reply: { stdout: string }) => void;
      const run = vi.fn(() => new Promise<{ stdout: string }>(resolve => { finish = resolve; }));
      const catalog = new SessionCommandCatalog();
      const read = () => catalog.read({ run } as never, { id: "remote", address: "example.invalid" } as HostRecord, "/repo", "codex");
      const first = read();
      await vi.advanceTimersByTimeAsync(251);
      const fallback = await first;
      expect(fallback.commands.map(c => c.name)).toContain("compact");
      expect(await read()).toEqual(fallback);
      finish({ stdout: JSON.stringify({ slug: "later", text: "" }) });
      await vi.advanceTimersByTimeAsync(1);
      const loaded = await read();
      expect(loaded.revision).not.toBe(fallback.revision);
      expect(loaded.commands.map(c => c.name)).toContain("later");
      expect(run).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it("discovers only invocable skill headers and refreshes each reader after 30 seconds", async () => {
    const { root } = await fixture();
    const { push, read, session } = setup("antigravity", root);
    const install = async (directory: string, name: string, meta = "") => {
      const path = join(directory, name);
      await mkdir(path, { recursive: true });
      await writeFile(join(path, "SKILL.md"), `---\nname: ${name}\ndescription: use ${name}\n${meta}\n---\nPRIVATE BODY`);
    };
    const workspace = join(session.cwd, ".agents/skills");
    await install(workspace, "project-tool", "argument-hint: <task>");
    await install(workspace, "hidden", "disable-slash-command: true");
    await install(workspace, "plan");
    await install(join(root, ".gemini/antigravity-cli/builtin/skills"), "agy-customizations");
    await install(join(root, ".agents/skills"), "user-tool");
    push([]);
    const first = await read();
    const commands = first.availableCommands!;
    expect(commands.map(c => c.name)).toEqual(expect.arrayContaining(["user-tool", "project-tool", "agy-customizations", "grill-me", "usage"]));
    expect(commands.filter(c => c.name === "plan")).toHaveLength(1);
    expect(commands.find(c => c.name === "project-tool")).toEqual({ name: "project-tool", description: "use project-tool", inputHint: "<task>" });
    expect(JSON.stringify(commands)).not.toMatch(/hidden|PRIVATE BODY/u);
    await install(workspace, "later");
    push([]);
    expect((await read(first.cursor)).availableCommands).toBeUndefined();
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
    try {
      push([]);
      const updated = await read(first.cursor);
      expect(updated.availableCommands?.map(c => c.name)).toContain("later");
      push([]);
      expect((await read(first.cursor)).availableCommands).toEqual(updated.availableCommands);
      push([]);
      expect((await read(updated.cursor)).availableCommands).toBeUndefined();
    } finally { now.mockRestore(); }
  });
});

describe("native Agent transcript view", () => {
  it("normalizes user/assistant/tool/result and separates thinking from answers while ignoring sidechains", () => {
    expect(normalizeAgentRecord("claude", { type: "assistant", message: { model: "model", content: [
      { type: "thinking", thinking: "not display text" }, { type: "text", text: "answer" },
      { type: "tool_use", id: "call", name: "Read", input: { file: "test" } },
    ] } }, "a")).toEqual([
      { id: "a:0", kind: "thinking", text: "not display text" },
      { id: "a:1", kind: "assistant", text: "answer", model: "model" },
      { id: "a:2", kind: "tool", text: '{"file":"test"}', name: "Read", callID: "call" },
    ]);
    expect(normalizeAgentRecord("claude", { type: "user", isSidechain: true, message: { content: "subagent" } }, "b")).toEqual([]);
    expect(normalizeAgentRecord("codex", { type: "response_item", payload: { type: "function_call_output", call_id: "x", output: "done" } }, "c")[0])
      .toMatchObject({ kind: "result", callID: "x", text: "done" });
    expect(normalizeAgentRecord("codex", { type: "event_msg", payload: { type: "agent_message", message: "duplicate" } }, "d")).toEqual([]);
  });
  it("normalizes Antigravity prompt text, model metadata, tool calls and explicit results", () => {
    const model = "gemini-4-neon-high";
    expect(normalizeAgentRecord("antigravity", { type: "USER_INPUT",
      content: "<USER_REQUEST>\nhello\n<USER_SETTINGS_CHANGE>internal</USER_SETTINGS_CHANGE>\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>" }, "u"))
      .toEqual([{ id: "u", kind: "user", text: "hello" }]);
    expect(normalizeAgentRecord("antigravity", { type: "USER_INPUT", content: `  ${"x".repeat(25_000)}  ` }, "long"))
      .toEqual([{ id: "long", kind: "user", text: "x".repeat(24_000) }]);
    expect(normalizeAgentRecord("antigravity", { type: "PLANNER_RESPONSE", content: " I can help. ", thinking: "private", model,
      tool_calls: [{ id: "read", name: "read_file", args: { Path: "/work/app" } }, null, { arguments: "raw args" }] }, "p")).toEqual([
      { id: "p:thinking", kind: "thinking", text: "private" },
      { id: "p:text", kind: "assistant", text: " I can help. ", model },
      { id: "p:tool:0", kind: "tool", text: '{"Path":"/work/app"}', callID: "read", name: "read_file" },
      { id: "p:tool:2", kind: "tool", text: "raw args", callID: "p:tool:2", name: "工具" },
    ]);
    expect(normalizeAgentRecord("antigravity", { type: "PLANNER_RESPONSE", content: " \n", thinking: "private", model }, "m"))
      .toEqual([{ id: "m:thinking", kind: "thinking", text: "private" }, { id: "m:meta", kind: "metadata", text: "", model }]);
    expect(normalizeAgentRecord("antigravity", { type: "GENERIC", tool_call_id: "read", content: "result" }, "r"))
      .toEqual([{ id: "r", kind: "result", callID: "read", text: "result" }]);
    expect(normalizeAgentRecord("antigravity", { type: "GENERIC", content: "orphan" }, "r")).toEqual([]);
  });
  it("keeps readable summaries and excludes encrypted, redacted, empty and non-summary data", () => {
    const reasoning = (summary: unknown[]) => normalizeAgentRecord("codex", { type: "response_item", payload: {
      type: "reasoning", encrypted_content: "opaque", content: [{ type: "text", text: "private" }], summary,
    } }, "r");
    expect(reasoning([])).toEqual([]);
    expect(reasoning([{ type: "summary_text", text: "One" }, { type: "text", text: "  " },
      { type: "encrypted", text: "opaque" }, { type: "text", text: "Two" }]))
      .toEqual([{ id: "r", kind: "thinking", text: "One\nTwo" }]);
    expect(normalizeAgentRecord("claude", { type: "assistant", message: { content: [
      { type: "redacted_thinking", data: "secret" }, { type: "thinking", thinking: "   " },
      { type: "thinking", redacted: true, thinking: "redacted" }, { type: "thinking", thinking: "[REDACTED]" },
    ] } }, "a")).toEqual([]);
    expect(normalizeAgentRecord("agy", { type: "PLANNER_RESPONSE", thought: "Plan", thinking: "duplicate" }, "t"))
      .toEqual([{ id: "t:thinking", kind: "thinking", text: "Plan" }]);
  });

  it("projects only typed event metadata and never treats tool input as an approval", () => {
    const artifact = { id: "card", revision: "2", title: "Report", kind: "text", mimeType: "text/plain", userFacing: true };
    const [tool] = normalizeAgentRecord("codex", { type: "response_item", timestamp: "2026-01-01T00:00:00Z", payload: {
      type: "function_call", name: "exec", turn_id: "t", startedAt: 1, endedAt: 2, toolKind: "execute", toolStatus: "completed",
      artifacts: [{ ...artifact, extra: "hidden" }, { id: "bad" }], arguments: { approvalReceipt: { title: "a", answer: "ok" } },
    } }, "call");
    expect(tool).toMatchObject({ turnId: "t", at: "2026-01-01T00:00:00Z", startedAt: 1, endedAt: 2, toolKind: "execute", toolStatus: "completed" });
    expect(tool.artifacts).toEqual([artifact]);
    expect(tool.approvalReceipt).toBeUndefined();
    const receipt = normalizeAgentRecord("claude", { type: "notice", text: "never show", approvalReceipt: {
      title: "Password", toolCallId: "call", answer: "never show", isSecret: true,
    } }, "receipt")[0];
    expect(receipt.approvalReceipt).toEqual({ title: "Password", toolCallId: "call", answer: "", isSecret: true });
    expect(receipt.text).toBe("");
    const second = { ...artifact, id: "second-card", toolCallId: "second" };
    const calls = normalizeAgentRecord("agy", { type: "PLANNER_RESPONSE", artifacts: [artifact, second],
      approvalReceipt: { title: "Run", toolCallId: "second", answer: "Yes" },
      tool_calls: [{ id: "first" }, { id: "second" }],
    }, "t");
    expect(calls.map((call) => call.artifacts)).toEqual([[artifact], [second]]);
    expect(calls.map((call) => call.approvalReceipt?.answer)).toEqual([undefined, "Yes"]);
  });

  it("normalizes the agy alias and only presents completed or failed tool results", () => {
    expect(normalizeAgentRecord("agy", { type: "USER_INPUT", content: "<ADDITIONAL_METADATA>internal</ADDITIONAL_METADATA> hello" }, "u"))
      .toEqual([{ id: "u", kind: "user", text: "hello" }]);
    expect(normalizeAgentRecord("agy", { type: "GENERIC", call_id: "read", status: "RUNNING", content: "pending" }, "r")).toEqual([]);
    expect(normalizeAgentRecord("agy", { type: "GENERIC", call_id: "read", status: "ERROR", content: "unavailable" }, "r"))
      .toEqual([{ id: "r", kind: "result", callID: "read", text: "unavailable", failed: true }]);
  });
  it("keeps an Antigravity tool association across page boundaries without a result id", async () => {
    const snapshot = () => ({ hosts: [{ host: { id: "h" }, sessions: [{ id: "s", provider: "tmux", remoteSessionId: "s" }] }] }) as unknown as AppSnapshot;
    const pane = { paneId: "%1", panePid: 42, agent: "antigravity", seq: 1, state: "working",
      currentCommand: "agy", sessionName: "s", active: true, windowActive: true };
    const terminal = { stateKey: tmuxStateKey, resolveTarget: paneForTarget, isTerminalId: isTmuxPaneId,
      panes: async () => [pane] } as unknown as AgentTerminal;
    const pages = [
      { available: true, agent: "antigravity", agentSessionID: agySession, identity: "same", start: 0, end: 100,
        records: [{ offset: 90, value: { type: "PLANNER_RESPONSE", content: "", tool_calls: [{ id: "read", name: "read_file", args: { path: "/tmp/a" } }] } }] },
      { available: true, agent: "antigravity", agentSessionID: agySession, identity: "same", reset: false, cursor: "next", hasMore: false,
        records: [{ offset: 100, value: { type: "GENERIC", status: "SUCCESS", content: "file contents" } }] },
    ];
    const run = vi.fn(async () => ({ stdout: JSON.stringify(pages.shift()), stderr: "", exitCode: 0 }));
    const chat = new MobileSessionChat(snapshot, terminal, { run } as never);
    const first = await chat.chatRead({ hostId: "h", sessionId: "s" });
    expect(first).toMatchObject({ pane: true, record: { available: true, events: [{ kind: "tool", callID: "read" }] } });
    const cursor = (first as Extract<typeof first, { pane: true }>).record;
    if (!cursor.available) throw new Error("missing record");
    const next = await chat.chatRead({ hostId: "h", sessionId: "s", cursor: cursor.cursor });
    expect(next).toMatchObject({ pane: true, record: { available: true, events: [{ kind: "result", callID: "read", text: "file contents" }] } });
  });
  it("reads the live Antigravity hook payload from the default and configured roots", async () => {
    const { root, read } = await fixture();
    const value = { step_index: 0, type: "USER_INPUT", created_at: "2026-12-05T11:40:52Z", content: "hello" };
    const hook = (payload: object) => writeFile(join(root, ".moshi/state/pane-1.transcript.json"), JSON.stringify({ panePid: 42, agent: "antigravity", payload }));
    const transcriptPath = await antigravityLog(join(root, ".gemini/antigravity-cli"), agySession, jsonl(value));
    await hook({ conversationId: agySession, transcriptPath, modelName: "gemini-4-neon-high", cwd: "/work/app" });
    const expected = { available: true, agent: "antigravity", agentSessionID: agySession, byProcess: false, records: [{ offset: 0, value }] };
    expect(await read()).toMatchObject(expected);

    const legacyPath = await antigravityLog(join(root, ".gemini/antigravity"), agySession, jsonl(value), "transcript.jsonl");
    await hook({ conversation_id: agySession, transcript_path: legacyPath });
    expect(await read()).toMatchObject(expected);
    await rm(legacyPath);
    await symlink(transcriptPath, legacyPath);
    expect(await read()).toMatchObject({ available: false, reason: "会话记录不在 Agent 的记录目录内" });

    const gemini = join(root, "gemini-config"), base = join(gemini, "antigravity-cli");
    const full = await antigravityLog(base, agySession, jsonl(value));
    await antigravityLog(base, agySession, jsonl({ ...value, content: "short log" }), "transcript.jsonl");
    await hook({ conversationId: agySession });
    expect(await read("", { GEMINI_CLI_HOME: gemini })).toMatchObject(expected);
    await rm(full);
    expect(await read("", { ANTIGRAVITY_HOME: base, GEMINI_CLI_HOME: "/unused" }))
      .toMatchObject({ ...expected, records: [{ value: { content: "short log" } }] });
    const escaped = join(root, "escaped.jsonl");
    await writeFile(escaped, jsonl(value));
    await symlink(escaped, full);
    await hook({ conversationId: agySession, transcriptPath: full });
    expect(await read("", { ANTIGRAVITY_HOME: base })).toMatchObject({ available: false, reason: "会话记录不在 Agent 的记录目录内" });
  });
  it("extracts native titles for Antigravity, Claude Code, and Codex transcripts", async () => {
    const { root, path: claudePath, identity, read } = await fixture();

    // 1. Claude Code: prefers latest custom-title over ai-title and ignores sidechain titles.
    await writeFile(claudePath, [
      jsonl({ type: "user", message: { content: "Fix login" } }),
      jsonl({ type: "ai-title", aiTitle: "Fix Login Timeout" }),
      jsonl({ type: "custom-title", customTitle: "Sidechain Title", isSidechain: true }),
    ].join(""));
    expect(await read(JSON.stringify({ tail: 16384, head: 8192 }))).toMatchObject({
      available: true, nativeTitle: "Fix Login Timeout",
    });
    await appendFile(claudePath, jsonl({ type: "custom-title", customTitle: "OAuth 重试修复" }));
    expect(await read(JSON.stringify({ tail: 16384, head: 8192 }))).toMatchObject({
      available: true, nativeTitle: "OAuth 重试修复",
    });

    // 2. Antigravity: reads summarized title from conversation_summaries.db (ignoring symlinks).
    const agHome = join(root, ".gemini/antigravity-cli");
    const agPath = await antigravityLog(agHome, agySession, jsonl({ type: "USER_INPUT", content: "<USER_REQUEST>hello</USER_REQUEST>" }));
    const dbPath = join(agHome, "conversation_summaries.db");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT)");
      db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?)").run(agySession, "Agy 桌面端语音调整", "[]");
    } finally {
      db.close();
    }
    await writeFile(join(root, ".moshi/state/pane-1.transcript.json"), JSON.stringify({
      panePid: 42, agent: "antigravity", payload: { conversationId: agySession, transcriptPath: agPath },
    }));
    expect(await read(JSON.stringify({ tail: 16384, head: 8192 }))).toMatchObject({
      available: true, agent: "antigravity", nativeTitle: "Agy 桌面端语音调整",
    });

    // 3. Codex: reads session_index.jsonl thread_name first, falling back to session_meta.title.
    const codexSid = "019ac865-abe2-7000-b1c0-a2622e4fa441";
    const codexHome = join(root, ".codex");
    const codexDay = join(codexHome, "sessions/2026/12/26");
    await mkdir(codexDay, { recursive: true });
    const codexPath = join(codexDay, `rollout-2026-12-26T09-00-00-${codexSid}.jsonl`);
    await writeFile(codexPath, [
      jsonl({ type: "session_meta", payload: { id: codexSid, cwd: "/srv/app", thread_name: "Meta Thread Name" } }),
      jsonl({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] } }),
    ].join(""));
    await writeFile(join(root, ".moshi/state/pane-1.transcript.json"), JSON.stringify({
      panePid: 42, agent: "codex", payload: { session_id: codexSid, transcript_path: codexPath },
    }));
    expect(await read(JSON.stringify({ tail: 16384, head: 8192 }), { CODEX_HOME: codexHome })).toMatchObject({
      available: true, agent: "codex", nativeTitle: "Meta Thread Name",
    });
    await writeFile(join(codexHome, "session_index.jsonl"), [
      jsonl({ id: codexSid, thread_name: "Old Indexed Name" }),
      jsonl({ id: codexSid, thread_name: "Sidebar Summary Title" }),
    ].join(""));
    expect(await read(JSON.stringify({ tail: 16384, head: 8192 }), { CODEX_HOME: codexHome })).toMatchObject({
      available: true, agent: "codex", nativeTitle: "Sidebar Summary Title",
    });
    await identity();
  });
  it("does not consume partial UTF-8 records and resumes without duplicates", async () => {
    const f = await fixture();
    const line = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "完整中文".repeat(30) }] } }) + "\n";
    await writeFile(f.path, line);
    const first = await f.read(); expect(first.records).toHaveLength(1);
    const bytes = Buffer.from('{"type":"user","message":{"content":"你好"}}\n');
    await appendFile(f.path, bytes.subarray(0, bytes.length - 3));
    const partial = await f.read(first.cursor); expect(partial.records).toEqual([]); expect(partial.cursor).toBe(first.cursor);
    await appendFile(f.path, bytes.subarray(bytes.length - 3));
    const next = await f.read(first.cursor); expect(next.records).toHaveLength(1); expect(next.reset).toBe(false);
    expect(next.records[0].value.message.content).toBe("你好");
    expect((await f.read(next.cursor)).records).toEqual([]);
  });
  it("imports nothing from the directory it runs in (the home directory over ssh) and writes no bytecode", async () => {
    const f = await fixture();
    await writeFile(f.path, '{"type":"user","message":{"content":"hi"}}\n');
    await writeFile(join(f.root, "json.py"), "open(__file__ + '.ran', 'w').close()\nraise SystemExit(7)\n");
    const before = (await readdir(f.root)).sort();
    const { stdout } = await execute("python3", ["-I", "-B", "-c", readAgentTranscript, "pane-1", "42", ""],
      { cwd: f.root, env: { ...process.env, HOME: f.root, CLAUDE_CONFIG_DIR: join(f.root, ".claude") }, maxBuffer: 4_000_000 });
    expect(JSON.parse(stdout).records).toHaveLength(1);
    expect((await readdir(f.root)).sort()).toEqual(before);
  });
  it("resets on replacement/truncation and rejects a reused pane or symlink outside transcript root", async () => {
    const f = await fixture();
    await writeFile(f.path, '{"type":"user","message":{"content":"old"}}\n');
    const first = await f.read();
    await writeFile(f.path, '{"type":"user","message":{"content":"new"}}\n');
    expect((await f.read(first.cursor)).reset).toBe(true);
    await f.identity(f.path, 43);
    expect((await f.read()).available).toBe(false);
    const secret = join(f.root, "private.jsonl"); await writeFile(secret, "must not be read");
    await rm(f.path); await symlink(secret, f.path); await f.identity();
    expect((await f.read()).available).toBe(false);
  });
  it("reads backwards for Bots: the newest whole lines first, then the page before, never a half-written line", async () => {
    const f = await fixture();
    const line = (n: number) => JSON.stringify({ type: "user", message: { content: `第 ${n} 条 ${"x".repeat(200)}` } }) + "\n";
    await writeFile(f.path, Array.from({ length: 10 }, (_, n) => line(n)).join("") + '{"type":"user","message":{"content":"写到一');
    const newest = await f.read(JSON.stringify({ tail: Buffer.byteLength(line(0)) * 3 + 50 }));
    expect(newest.records.map((r: { value: { message: { content: string } } }) => r.value.message.content.slice(0, 5))).toEqual(["第 7 条", "第 8 条", "第 9 条"]);
    expect(newest.start).toBe(Buffer.byteLength(line(0)) * 7);
    const older = await f.read(JSON.stringify({ tail: Buffer.byteLength(line(0)) * 3 + 50, end: newest.start, identity: newest.identity }));
    expect(older.records.map((r: { value: { message: { content: string } } }) => r.value.message.content.slice(0, 5))).toEqual(["第 4 条", "第 5 条", "第 6 条"]);
    const first = await f.read(JSON.stringify({ tail: 524288, end: Buffer.byteLength(line(0)) * 2, identity: newest.identity }));
    expect(first.start).toBe(0);
    expect(first.records).toHaveLength(2);
    // The phone's forward reading is unchanged.
    expect((await f.read()).records).toHaveLength(10);
  });
  it("includes headRecords when tail mode requests head bytes and the file exceeds the tail window", async () => {
    const f = await fixture();
    const line = (n: number) => JSON.stringify({ type: "user", message: { content: `第 ${n} 条 ${"x".repeat(200)}` } }) + "\n";
    await writeFile(f.path, Array.from({ length: 10 }, (_, n) => line(n)).join(""));
    const chunk = Buffer.byteLength(line(0)) * 2 + 20;
    const withHead = await f.read(JSON.stringify({ tail: chunk, head: chunk }));
    expect(withHead.headRecords.map((r: { value: { message: { content: string } } }) => r.value.message.content.slice(0, 5))).toEqual(["第 0 条", "第 1 条"]);
    expect(withHead.records.map((r: { value: { message: { content: string } } }) => r.value.message.content.slice(0, 5))).toEqual(["第 8 条", "第 9 条"]);
    // When the whole file fits inside tail, headRecords is omitted to avoid duplicating records.
    const whole = await f.read(JSON.stringify({ tail: 65536, head: 65536 }));
    expect(whole.headRecords).toBeUndefined();
    expect(whole.records).toHaveLength(10);

    // When line 0 exceeds the head budget (e.g. a large injected prompt), skip it and capture the next initial record.
    const oversizedFirst = JSON.stringify({ type: "user", message: { content: "A".repeat(4_000) } }) + "\n";
    const realFirst = JSON.stringify({ type: "user", message: { content: "真正初始请求" } }) + "\n";
    const tailFiller = Array.from({ length: 10 }, (_, n) => line(n)).join("");
    await writeFile(f.path, oversizedFirst + realFirst + tailFiller);
    const skippedHead = await f.read(JSON.stringify({ tail: chunk, head: 512 }));
    expect(skippedHead.headRecords[0].value.message.content).toBe("真正初始请求");

    // When a small leading metadata record is followed by an oversized injected record, skip the oversized record and still capture the real initial ask.
    const leadingMeta = JSON.stringify({ type: "session_meta", payload: { id: "sid-1" } }) + "\n";
    await writeFile(f.path, leadingMeta + oversizedFirst + realFirst + tailFiller);
    const skippedAfterMeta = await f.read(JSON.stringify({ tail: chunk, head: 512 }));
    expect(skippedAfterMeta.headRecords.slice(0, 2).map((r: { value: { type?: string; message?: { content?: string } } }) =>
      r.value.message?.content ?? r.value.type)).toEqual(["session_meta", "真正初始请求"]);
  });
  it("caps pages and makes progress past an oversized single record", async () => {
    const f = await fixture();
    await writeFile(f.path, '{"text":"' + "x".repeat(600_000) + '"}\n{"type":"notice"}\n');
    const first = await f.read();
    expect(first.records[0].value.type).toBe("moshi_oversized_record");
    expect((await f.read(first.cursor)).records[0].value.type).toBe("notice");
  });
  it("passes a record longer than a backwards page in one step, and says when a page before restarted at the end", async () => {
    const f = await fixture();
    const small = (text: string) => JSON.stringify({ type: "user", message: { content: text } }) + "\n";
    const big = JSON.stringify({ type: "user", message: { content: "x".repeat(1_500_000) } }) + "\n";
    await writeFile(f.path, small("最早") + big + small("最新"));
    const page = (end?: number, identity?: string) => f.read(JSON.stringify({ tail: 524288, ...(end === undefined ? {} : { end, identity }) }));
    const newest = await page();
    expect(newest.records.map((r: { value: { message: { content: string } } }) => r.value.message.content)).toEqual(["最新"]);
    const skipped = await page(newest.start, newest.identity);
    expect(skipped.records).toEqual([{ offset: Buffer.byteLength(small("最早")), value: { type: "moshi_oversized_record" } }]);
    expect(skipped.start).toBe(Buffer.byteLength(small("最早")));
    const first = await page(skipped.start, newest.identity);
    expect(first.records.map((r: { value: { message: { content: string } } }) => r.value.message.content)).toEqual(["最早"]);
    expect(first).toMatchObject({ start: 0, restarted: false });
    expect(await page(10, "b".repeat(64))).toMatchObject({ restarted: true, start: newest.start });
  });

  it("hands the host what it found for a hookless Agent, and searches again after a failure", async () => {
    const pane = { paneId: "%1", panePid: 42, currentCommand: "claude", sessionName: "s", active: true, windowActive: true, seq: 0 };
    const snapshot = () => ({ hosts: [{ host: { id: "h" }, sessions: [{ id: "s", provider: "tmux", remoteSessionId: "s" }] }] }) as unknown as AppSnapshot;
    const found = { pid: 77, agent: "claude", sid: "765e20c8-286c-40a0-960f-6c062dd1cd91", started: 1, path: "/r/a.jsonl" };
    const replies = [
      { available: true, agent: "claude", identity: "i", byProcess: true, found, records: [] },
      { available: true, agent: "claude", identity: "i", byProcess: true, found, records: [] },
      { available: false, reason: "分不清" },
      { available: true, agent: "claude", identity: "i", byProcess: true, found, records: [] },
    ];
    const run = vi.fn(async (_host: unknown, _argv: string[]) => ({ stdout: JSON.stringify(replies.shift()), stderr: "", exitCode: 0 }));
    const chat = new MobileSessionChat(snapshot, { panes: async () => [pane] , ...tmuxRules } as unknown as AgentTerminal, { run } as never);
    for (let i = 0; i < 4; i += 1) await chat.read({ hostId: "h", sessionId: "s" });
    const hints = run.mock.calls.map(([, argv]) => argv[8]);
    expect(hints).toEqual([undefined, JSON.stringify(found), JSON.stringify(found), undefined]);
  });

  it("shares a burst's pane lookup without waiting on the other backend or reusing stale panes", async () => {
    const host = { id: "h" } as HostRecord;
    const snapshot = () => ({ hosts: [{ host, sessions: ["one", "two"].map((id) => ({
      id, provider: "tmux", remoteSessionId: id,
    })) }] }) as AppSnapshot;
    const panes = ["one", "two"].map((sessionName, index) => ({
      paneId: `%${index + 1}`, panePid: 42 + index, currentCommand: "claude", sessionName, active: true, windowActive: true, seq: 0,
    })) as PaneHookState[];
    let resolvePanes!: (panes: PaneHookState[]) => void;
    const gate = new Promise<PaneHookState[]>((resolve) => { resolvePanes = resolve; });
    const run = vi.fn(async () => ({ stdout: JSON.stringify({
      available: true, agent: "claude", identity: "record", records: [],
    }), stderr: "", exitCode: 0 }));
    const tmux = new TmuxBackend({ run });
    const daemon = new DaemonBackend({} as never);
    vi.spyOn(tmux, "serves").mockReturnValue(true);
    const read = vi.spyOn(tmux, "panes").mockReturnValueOnce(gate).mockResolvedValue([]);
    const unrelated = vi.spyOn(daemon, "panes");
    const chat = new MobileSessionChat(snapshot, new SessionBackends([tmux, daemon]), { run });
    const first = chat.read({ hostId: "h", sessionId: "one" });
    const second = chat.read({ hostId: "h", sessionId: "two" });
    expect(read).toHaveBeenCalledTimes(1);
    resolvePanes(panes);
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
    expect(run.mock.calls).toHaveLength(2);
    expect(unrelated).not.toHaveBeenCalled();
    await expect(chat.read({ hostId: "h", sessionId: "one" })).rejects.toThrow("暂未识别");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("requires the same Agent identity and idle sequence before sending", async () => {
    const sendText = vi.fn(async () => "sent");
    const pane = { paneId: "%1", panePid: 42, agent: "claude", state: "idle", seq: 3, currentCommand: "claude", sessionName: "s", active: true, windowActive: true };
    const terminal = { panes: async () => [pane], sendText , ...tmuxRules } as unknown as AgentTerminal;
    const snapshot = () => ({ hosts: [{ host: { id: "h" }, sessions: [{ id: "s", provider: "tmux", remoteSessionId: "s", cwd: "/repo" }] }] }) as unknown as AppSnapshot;
    const service = new MobileSessionChat(snapshot, terminal, { run: async () => ({ stdout: JSON.stringify({
      available: true, agent: "claude", identity: "native-session", records: [], agentSessionID: "test-session",
    }), stderr: "", exitCode: 0 }) });
    const capture = vi.fn(async () => { expect(sendText).not.toHaveBeenCalled(); });
    service.read(mobileHostServices).registerCheckpointCapture?.(capture);
    await expect(service.send({ hostId: "h", sessionId: "s", text: "hello", identity: "other", sequence: 3 })).rejects.toThrow("已变化");
    await expect(service.send({ hostId: "h", sessionId: "s", text: "hello", identity: "native-session", sequence: 2 })).rejects.toThrow("已变化");
    expect(sendText).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    await service.send({ hostId: "h", sessionId: "s", text: "hello", identity: "native-session", sequence: 3 });
    expect(capture).toHaveBeenCalledExactlyOnceWith({ hostId: "h", sessionId: "s", directory: "/repo", label: "hello" });
    expect(sendText).toHaveBeenCalledTimes(1);
  });
});

describe("finding an Agent's record from the pane's processes (real python3 and processes)", () => {
  const children: ChildProcess[] = [];
  afterEach(() => { children.splice(0).forEach((child) => child.kill("SIGKILL")); });
  const uuid = "765e20c8-286c-40a0-960f-6c062dd1cd91";
  const line = (record: object) => `${JSON.stringify(record)}\n`;
  /** A pane shell (the returned pid) running a stand-in `name` Agent with `args`, in `cwd`; `body` is its script. */
  async function pane(root: string, name: string, args: string[], cwd = root, body = "sleep 30", env: NodeJS.ProcessEnv = {}): Promise<number> {
    const bin = join(root, "bin"); await mkdir(bin, { recursive: true });
    const script = join(bin, name); await writeFile(script, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const shell = spawn("sh", ["-c", '"$0" "$@" & wait', script, ...args], { cwd, stdio: "ignore", env: { ...process.env, ...env } });
    children.push(shell);
    for (let tries = 0; tries < 40; tries += 1) {
      const { stdout } = await execute("ps", ["-A", "-o", "ppid=,args="]);
      if (stdout.split("\n").some((row) => row.trim().startsWith(`${shell.pid} `) && row.includes(script))) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return shell.pid!;
  }
  const read = async (root: string, pid: number, hint?: string, env: NodeJS.ProcessEnv = {}) => JSON.parse((await execute("python3",
    ["-c", readAgentTranscript, "pane-9", String(pid), JSON.stringify({ tail: 524288 }), ...(hint === undefined ? [] : [hint])],
    { env: { ...process.env, HOME: root, CLAUDE_CONFIG_DIR: "", CODEX_HOME: "", ANTIGRAVITY_HOME: "", GEMINI_CLI_HOME: "", ...env }, maxBuffer: 4_000_000 })).stdout);
  const now = () => new Date().toISOString();
  /** A working directory and its Claude Code project directory, named the way Claude Code names it. */
  const claudeWork = async (root: string, name = "work") => {
    const work = join(await realpath(await mkdtemp(join(tmpdir(), "moshi-noh-w-"))), name);
    roots.push(join(work, ".."));
    await mkdir(work, { recursive: true });
    // As Claude Code names it: /g without u, so each UTF-16 unit (two for an emoji) becomes "-".
    const project = join(root, ".claude/projects", work.replace(/[^a-zA-Z0-9]/g, "-"));
    await mkdir(project, { recursive: true });
    return { work, project };
  };
  const home = async () => { const root = await realpath(await mkdtemp(join(tmpdir(), "moshi-noh-"))); roots.push(root); return root; };
  async function mockProcesses(root: string, tree: string, hint: string): Promise<NodeJS.ProcessEnv> {
    await writeFile(join(root, "ps"), `#!/bin/sh
if [ "$1" = "-A" ]; then
    cat <<'ROWS'
${tree}
ROWS
else
    printf '%s\\n' '${hint}'
fi
`, { mode: 0o700 });
    // macOS scans a new program before its first run, for longer than the transcript reader waits for ps.
    await promisify(execFile)(join(root, "ps"));
    return { PATH: `${root}:${process.env.PATH}`, MOSHI_PROC_ROOT: join(root, "proc") };
  }

  it("finds Claude Code's record by the id it was resumed with", async () => {
    const root = await home();
    await mkdir(join(root, ".claude/projects/-work-q04"), { recursive: true });
    await writeFile(join(root, `.claude/projects/-work-q04/${uuid}.jsonl`), line({ type: "user", sessionId: uuid, message: { content: "q04 进度" } }));
    const page = await read(root, await pane(root, "claude", ["--resume", uuid]));
    expect(page).toMatchObject({ available: true, agent: "claude", agentSessionID: uuid, byProcess: true });
    expect(page.records).toHaveLength(1);
  });

  it("without an id (or with one that is not an id) takes the newest record for its directory since it started", async () => {
    const root = await home();
    const work = await realpath(await mkdtemp(join(tmpdir(), "moshi-noh-work-"))); roots.push(work);
    const project = join(root, ".claude/projects", work.replace(/[^a-zA-Z0-9]/gu, "-"));
    await mkdir(project, { recursive: true });
    const old = join(project, "11111111-1111-4111-8111-111111111111.jsonl");
    await writeFile(old, line({ type: "user", message: { content: "昨天的会话" } }));
    await utimes(old, new Date(Date.now() - 86_400_000), new Date(Date.now() - 86_400_000));
    const current = "22222222-2222-4222-8222-222222222222";
    await writeFile(join(project, `${current}.jsonl`), line({ type: "user", sessionId: current, message: { content: "现在的会话" } }));
    const page = await read(root, await pane(root, "claude", ["--resume", "../../etc/passwd"], work));
    expect(page).toMatchObject({ available: true, agent: "claude", agentSessionID: current, byProcess: true });
  });

  it("finds a resumed Codex rollout, and says plainly when the pane runs no Agent", async () => {
    const root = await home();
    const day = join(root, ".codex/sessions/2026/11/01"); await mkdir(day, { recursive: true });
    await writeFile(join(day, `rollout-2026-11-01T00-00-00-${uuid}.jsonl`),
      line({ type: "session_meta", payload: { id: uuid, cwd: root } }) + line({ type: "response_item", payload: { type: "message", role: "user", content: "进度" } }));
    expect(await read(root, await pane(root, "codex", ["resume", uuid]))).toMatchObject({ available: true, agent: "codex", agentSessionID: uuid, byProcess: true });
    const nothing = await read(root, await pane(root, "vim", []));
    expect(nothing).toMatchObject({ available: false });
    expect(nothing.reason).toContain("没找到 Claude Code、Codex 或 Antigravity");
  });

  it("finds a fresh Antigravity conversation once, prefers the full log and reuses the hint", async () => {
    const root = await home();
    const base = join(root, "agy-config", "antigravity-cli");
    const env = { ...await mockProcesses(root, "100 1 00:05 zsh\n101 100 00:05 agy", "00:05 agy"), GEMINI_CLI_HOME: join(root, "agy-config") };
    const pid = 100;
    const value = { type: "USER_INPUT", created_at: now(), content: "full log" };
    const full = await antigravityLog(base, uuid, line(value));
    await antigravityLog(base, uuid, line({ ...value, content: "short log" }), "transcript.jsonl");
    const other = "77777777-7777-4777-8777-777777777777";
    await antigravityLog(base, other, line({ ...value, created_at: "2000-01-01T00:00:00Z" }), "transcript.jsonl");

    const expected = { available: true, agent: "antigravity", agentSessionID: uuid, byProcess: true,
      found: { path: full }, records: [{ offset: 0, value }] };
    const page = await read(root, pid, undefined, env);
    expect(page).toMatchObject(expected);
    const otherLog = await antigravityLog(base, other, line(value), "transcript.jsonl");
    expect(await read(root, pid, undefined, env)).toMatchObject({ available: false, reason: expect.stringContaining("多份会话记录") });
    expect(await read(root, pid, JSON.stringify(page.found), env)).toMatchObject(expected);

    const stale = new Date("2000-01-01T00:00:00Z");
    await utimes(otherLog, stale, stale);
    await rm(full);
    expect(await read(root, pid, undefined, env)).toMatchObject({ available: true, agentSessionID: uuid,
      records: [{ value: { content: "short log" } }] });
  });

  it("reads an older Antigravity conversation by agy's explicit resume flags without a hook", async () => {
    const root = await home(), base = join(root, ".gemini/antigravity-cli");
    const old = { type: "USER_INPUT", created_at: "2000-01-01T00:00:00Z", content: "previous conversation" };
    const path = await antigravityLog(base, uuid, line(old), "transcript.jsonl");
    const stale = new Date("2000-01-01T00:00:00Z");
    await utimes(path, stale, stale);
    await antigravityLog(base, "77777777-7777-4777-8777-777777777777",
      line({ ...old, created_at: now(), content: "different conversation" }), "transcript.jsonl");
    for (const args of [`--conversation=${uuid}`, `-r ${uuid}`]) {
      const env = await mockProcesses(root, `100 1 00:05 zsh\n101 100 00:05 agy ${args}`, `00:05 agy ${args}`);
      expect(await read(root, 100, undefined, env)).toMatchObject({ available: true, byProcess: true, agent: "antigravity",
        agentSessionID: uuid, records: [{ value: old }] });
    }
    await mkdir(join(root, ".moshi/state"), { recursive: true });
    await writeFile(join(root, ".moshi/state/pane-9.transcript.json"),
      JSON.stringify({ panePid: 100, agent: "agy", payload: { conversationId: uuid } }));
    const env = await mockProcesses(root, `100 1 00:05 zsh\n101 100 00:05 agy --conversation ${uuid}`, "00:05 agy");
    expect(await read(root, 100, undefined, env)).toMatchObject({ available: true, byProcess: false, agent: "antigravity",
      agentSessionID: uuid, records: [{ value: old }] });
  });

  it("takes only a record begun since Claude Code started, and says so when it cannot tell which", async () => {
    const root = await home();
    const { work, project } = await claudeWork(root);
    const pid = await pane(root, "claude", [], work);
    // A session begun an hour ago but written since (a "claude -p" that finished meanwhile) is someone else's.
    await writeFile(join(project, "11111111-1111-4111-8111-111111111111.jsonl"),
      line({ type: "user", timestamp: new Date(Date.now() - 3_600_000).toISOString(), message: { content: "别的会话" } }));
    expect((await read(root, pid)).reason).toContain("没找到这个 Claude Code 启动后写的记录");
    const mine = "22222222-2222-4222-8222-222222222222";
    await writeFile(join(project, `${mine}.jsonl`), line({ type: "summary" }) + line({ type: "user", timestamp: now(), message: { content: "这个窗格的会话" } }));
    const page = await read(root, pid);
    expect(page).toMatchObject({ available: true, agentSessionID: mine, found: { agent: "claude", sid: mine } });
    await writeFile(join(project, "33333333-3333-4333-8333-333333333333.jsonl"), line({ type: "user", timestamp: now(), message: { content: "又一个" } }));
    const unsure = await read(root, pid);
    expect(unsure).toMatchObject({ available: false });
    expect(unsure.reason).toBe("这个 Claude Code 启动后，同一目录下写了多份会话记录，没装 Moshi Hooks 时分不清是哪一份");
    // Hooks older than the record file still leave the pane's events: they need updating, not installing.
    await mkdir(join(root, ".moshi/state"), { recursive: true });
    await writeFile(join(root, ".moshi/state/pane-9.start.json"), JSON.stringify({ session_id: mine }));
    expect((await read(root, pid)).reason).toBe("这个 Claude Code 启动后，同一目录下写了多份会话记录，Moshi Hooks 需要更新，更新前分不清是哪一份");
    await rm(join(root, ".moshi"), { recursive: true });
    // What an earlier read found holds while the same process runs, without searching again.
    expect(await read(root, pid, JSON.stringify(page.found))).toMatchObject({ available: true, agentSessionID: mine });
    expect((await read(root, pid, JSON.stringify({ ...page.found, started: page.found.started - 600 }))).reason).toContain("分不清");
  });

  it("names Claude Code's project directory per UTF-16 unit, and answers in UTF-8 under a C locale", async () => {
    const root = await home();
    const { work, project } = await claudeWork(root, "向量化-😀");
    const pid = await pane(root, "claude", [], work);
    const mine = "44444444-4444-4444-8444-444444444444";
    await writeFile(join(project, `${mine}.jsonl`), line({ type: "user", timestamp: now(), message: { content: "进度如何" } }));
    // ps and lsof can briefly disagree while the stand-in Agent is starting.
    const page = await vi.waitFor(async () => {
      const value = await read(root, pid, undefined, { LC_ALL: "C", LANG: "C", PYTHONUTF8: "0", PYTHONCOERCECLOCALE: "0" });
      expect(value, JSON.stringify(value)).toMatchObject({ available: true, agentSessionID: mine });
      return value;
    }, { timeout: 4_000, interval: 50 });
    expect(page.records[0].value.message.content).toBe("进度如何");
  });

  it("reads the rollout Codex holds open, and says so when several in its directory could be it", async () => {
    const root = await home();
    const today = new Date();
    const day = join(root, ".codex/sessions", String(today.getFullYear()), String(today.getMonth() + 1).padStart(2, "0"), String(today.getDate()).padStart(2, "0"));
    await mkdir(day, { recursive: true });
    const rollout = (id: string) => join(day, `rollout-2026-11-01T00-00-00-${id}.jsonl`);
    const [held, other] = ["55555555-5555-4555-8555-555555555555", "66666666-6666-4666-8666-666666666666"];
    for (const id of [held, other]) await writeFile(rollout(id), line({ type: "session_meta", timestamp: now(), payload: { id, cwd: root, timestamp: now() } }));
    const ready = join(root, "holding");
    const holding = await pane(root, "codex", [], root, 'exec 3>>"$ROLLOUT"; : > "$READY"; sleep 30', { ROLLOUT: rollout(held), READY: ready });
    for (let tries = 0; tries < 200 && !(await stat(ready).catch(() => undefined)); tries += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await read(root, holding)).toMatchObject({ available: true, agent: "codex", agentSessionID: held });
    const unsure = await read(root, await pane(root, "codex", []));
    expect(unsure).toMatchObject({ available: false });
    expect(unsure.reason).toContain("分不清");
  });

  /** The host's view of an Agent process in container `name`: its cgroup, root, cwd and HOME, in a stand-in /proc. */
  async function inBox(proc: string, pid: number, name: string, rootfs: string, cwd: string) {
    const dir = join(proc, String(pid)); await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "cgroup"), `0::/lxc.payload.${name}/.lxc\n`);
    await writeFile(join(dir, "environ"), "PATH=/usr/bin\0HOME=/root\0");
    await symlink(rootfs, join(dir, "root"));
    await symlink(cwd, join(dir, "cwd"));
  }
  const childOf = async (shell: number): Promise<number> => {
    const { stdout } = await execute("ps", ["-A", "-o", "pid=,ppid="]);
    return Number(stdout.split("\n").map((row) => row.trim().split(/\s+/u)).find(([, ppid]) => ppid === String(shell))![0]);
  };

  it("finds the Agent in a container the pane entered, and reads its record inside that container", async () => {
    const root = await home(), proc = join(root, "proc"), rootfs = join(root, "rootfs");
    // ~/.claude in the container links to an absolute path: followed inside the container, never on the host.
    const records = join(rootfs, "data/claude/projects/-workspace-proj"); await mkdir(records, { recursive: true });
    await mkdir(join(rootfs, "root"), { recursive: true }); await symlink("/data/claude", join(rootfs, "root/.claude"));
    const mine = "77777777-7777-4777-8777-777777777777";
    await writeFile(join(records, `${mine}.jsonl`), line({ type: "user", timestamp: now(), message: { content: "容器里的会话" } }));
    const client = await pane(root, "lxc", ["exec", "box", "--", "bash"]);
    // The container's shell and its Agent are not under the pane on the host.
    const agent = await childOf(await pane(root, "claude", []));
    await inBox(proc, agent, "box", rootfs, "/workspace/proj");
    const page = await read(root, client, undefined, { MOSHI_PROC_ROOT: proc });
    expect(page).toMatchObject({ available: true, agent: "claude", agentSessionID: mine, byProcess: true, container: "box",
      found: { container: "box", tool: "lxc", sid: mine } });
    expect(page.records[0].value.message.content).toBe("容器里的会话");
    // Polling hands back what was found; it holds while the same process runs in the same container.
    expect(await read(root, client, JSON.stringify(page.found), { MOSHI_PROC_ROOT: proc })).toMatchObject({ available: true, container: "box", agentSessionID: mine });
  });

  it.each(["ANTIGRAVITY_HOME=/data/agy", "GEMINI_CLI_HOME=/data"])("reads a container Antigravity log using %s", async (setting) => {
    const root = await home(), proc = join(root, "proc"), rootfs = join(root, "rootfs");
    const value = { type: "USER_INPUT", created_at: now(), content: "container session" };
    const base = setting.startsWith("ANTIGRAVITY_HOME") ? "data/agy" : "data/antigravity-cli";
    await antigravityLog(join(rootfs, base), uuid, line(value), "transcript.jsonl");
    const client = 100, agent = 101;
    const env = await mockProcesses(root, "100 1 00:05 lxc exec box -- bash\n101 1 00:05 antigravity-cli", "00:05 antigravity-cli");
    await inBox(proc, agent, "box", rootfs, "/work/app");
    await appendFile(join(proc, String(agent), "environ"), `${setting}\0`);
    expect(await read(root, client, undefined, { ...env, ANTIGRAVITY_HOME: "/unused" })).toMatchObject({
      available: true, agent: "antigravity", agentSessionID: uuid, byProcess: true, container: "box", records: [{ value }],
    });
  });

  it("says so when the container holds several Agents it cannot tell apart, or none", async () => {
    const root = await home(), proc = join(root, "proc"), rootfs = join(root, "rootfs");
    await mkdir(rootfs, { recursive: true });
    const client = await pane(root, "lxc", ["exec", "box", "--", "bash"]);
    const none = await read(root, client, undefined, { MOSHI_PROC_ROOT: proc });
    expect(none).toMatchObject({ available: false });
    expect(none.reason).toContain("容器里没找到");
    for (const agent of [await childOf(await pane(root, "claude", [])), await childOf(await pane(root, "codex", []))]) {
      await inBox(proc, agent, "box", rootfs, "/workspace/proj");
    }
    const unsure = await read(root, client, undefined, { MOSHI_PROC_ROOT: proc });
    expect(unsure).toMatchObject({ available: false });
    expect(unsure.reason).toContain("分不清");
  });

  it("keeps using the hooks' record when there is one for this pane's process", async () => {
    const f = await fixture();
    await writeFile(f.path, line({ type: "user", message: { content: "hooked" } }));
    expect(await f.read(JSON.stringify({ tail: 524288 }))).toMatchObject({ available: true, byProcess: false });
  });

  it("ignores a stale transcript.json left behind by an earlier Agent process in the same pane", async () => {
    const root = await home();
    const { work, project } = await claudeWork(root);
    await mkdir(join(root, ".moshi/state"), { recursive: true });
    const oldSid = "11111111-1111-4111-8111-111111111111";
    const newSid = "22222222-2222-4222-8222-222222222222";
    const oldPath = join(project, `${oldSid}.jsonl`);
    const newPath = join(project, `${newSid}.jsonl`);
    await writeFile(oldPath, line({ type: "user", timestamp: "2020-01-01T00:00:00Z", message: { content: "旧会话" } }));
    await utimes(oldPath, new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
    const pid = await pane(root, "claude", [], work);
    const metaPath = join(root, ".moshi/state/pane-9.transcript.json");
    await writeFile(metaPath, JSON.stringify({ panePid: pid, agent: "claude", payload: { sessionId: oldSid, transcript_path: oldPath } }));
    // Written before the current Claude process started -> must be treated as stale.
    const oldTime = new Date(Date.now() - 600_000);
    await utimes(metaPath, oldTime, oldTime);
    await writeFile(newPath, line({ type: "user", timestamp: now(), message: { content: "当前终端的新会话" } }));
    const page = await read(root, pid);
    expect(page).toMatchObject({ available: true, agent: "claude", agentSessionID: newSid, byProcess: true });
    expect(page.records[0].value.message.content).toBe("当前终端的新会话");
  });

  it("accepts a camelCase hook ID and falls back when the same pane's hook is incomplete", async () => {
    const root = await home();
    const { work, project } = await claudeWork(root);
    const path = join(project, `${uuid}.jsonl`);
    await writeFile(path, line({ type: "user", sessionId: uuid, timestamp: now(), message: { content: "Current conversation" } }));
    await mkdir(join(root, ".moshi/state"), { recursive: true });
    const pid = await pane(root, "claude", ["--resume", uuid], work);
    const metaPath = join(root, ".moshi/state/pane-9.transcript.json");
    const expected = { available: true, agent: "claude", agentSessionID: uuid, records: [{ value: { sessionId: uuid } }] };
    await writeFile(metaPath, JSON.stringify({ panePid: pid, agent: "claude", payload: { sessionId: uuid, transcriptPath: path } }));
    expect(await read(root, pid)).toMatchObject({ ...expected, byProcess: false });
    for (const incomplete of [
      { payload: { sessionId: uuid } },
      { agent: "unknown", payload: { sessionId: uuid } },
      { agent: "claude", payload: {} },
      { agent: "claude", payload: { sessionId: "../invalid" } },
    ]) {
      await writeFile(metaPath, JSON.stringify({ panePid: pid, ...incomplete }));
      expect(await read(root, pid)).toMatchObject({ ...expected, byProcess: true });
    }
    const shell = await pane(root, "plain-shell", [], work);
    await writeFile(metaPath, JSON.stringify({ panePid: shell, payload: {} }));
    expect(await read(root, shell)).toMatchObject({ available: false, reason: "Agent 尚未提供可识别的会话记录" });
  });
}, 30_000);

describe("Agent records without Moshi Hooks", () => {
  const snapshot = () => ({ hosts: [{ host: { id: "h" }, sessions: [{ id: "s", provider: "tmux", remoteSessionId: "s" }] }] }) as unknown as AppSnapshot;
  const page = { available: true, agent: "claude", identity: "i", agentSessionID: "765e20c8-286c-40a0-960f-6c062dd1cd91", byProcess: true, start: 0,
    records: [{ offset: 0, value: { type: "user", sessionId: "765e20c8-286c-40a0-960f-6c062dd1cd91", timestamp: "2026-11-01T00:50:00Z", message: { content: "q04 进度" } } }] };
  const service = (pane: Record<string, unknown>) => {
    const run = vi.fn(async () => ({ stdout: JSON.stringify(page), stderr: "", exitCode: 0 }));
    const sendText = vi.fn(async () => "sent");
    const terminal = { panes: async () => [{ paneId: "%1", sessionName: "s", active: true, windowActive: true, seq: 0, ...pane }],
      capture: async () => "", sendText, ...tmuxRules } as unknown as AgentTerminal;
    return { chat: new MobileSessionChat(snapshot, terminal, { run } as never), run, sendText };
  };

  it("finds the pane and its state files through the session backend, not by tmux's rules", async () => {
    const run = vi.fn(async () => ({ stdout: JSON.stringify(page), stderr: "", exitCode: 0 }));
    const daemonPane = { paneId: "d:1", sessionName: "s", active: true, windowActive: true, seq: 0, panePid: 42, currentCommand: "claude" };
    const resolveTarget = vi.fn(() => daemonPane);
    const terminal = { panes: async () => [daemonPane], resolveTarget, isTerminalId: (id: string) => id.startsWith("d:"),
      stateKey: (id: string) => `moshi-${id.slice(2)}` } as unknown as AgentTerminal;
    const chat = new MobileSessionChat(snapshot, terminal, { run } as never);
    expect(await chat.tail({ hostId: "h", sessionId: "s" })).toMatchObject({ available: true });
    expect(resolveTarget).toHaveBeenCalledWith([daemonPane], "s", "tmux");
    expect(run).toHaveBeenCalledWith(expect.anything(), ["python3", "-I", "-B", "-c", readAgentTranscript, "moshi-1", "42", expect.any(String)], expect.anything());
  });

  it("reads the daemon session's own terminal when a tmux session has the same name", async () => {
    const run = vi.fn(async () => ({ stdout: JSON.stringify(page), stderr: "", exitCode: 0 }));
    const both = () => ({ hosts: [{ host: { id: "h" }, sessions: [
      { id: "t", provider: "tmux", remoteSessionId: "work", tmuxPane: "work" },
      { id: "m", provider: "moshi", remoteSessionId: "work", tmuxPane: "work" },
    ] }] }) as unknown as AppSnapshot;
    const tmuxPane = { paneId: "%3", sessionName: "work", active: true, windowActive: true, seq: 0, panePid: 3, currentCommand: "claude" };
    const daemonPane = { paneId: "d0123456789", sessionName: "work", active: true, windowActive: true, seq: 0, panePid: 9, currentCommand: "claude" };
    const backends = new SessionBackends([new TmuxBackend({ run } as never), new DaemonBackend({} as never)]);
    const pasteText = vi.fn(async () => "sent");
    const terminal = { panes: async () => [tmuxPane, daemonPane], resolveTarget: backends.resolveTarget.bind(backends),
      isTerminalId: backends.isTerminalId.bind(backends), stateKey: backends.stateKey.bind(backends), pasteText } as unknown as AgentTerminal;
    const chat = new MobileSessionChat(both, terminal, { run } as never);
    await chat.tail({ hostId: "h", sessionId: "m" });
    expect(run).toHaveBeenLastCalledWith(expect.anything(), ["python3", "-I", "-B", "-c", readAgentTranscript, "moshi-d0123456789", "9", expect.any(String)], expect.anything());
    await chat.tail({ hostId: "h", sessionId: "t" });
    expect(run).toHaveBeenLastCalledWith(expect.anything(), ["python3", "-I", "-B", "-c", readAgentTranscript, "pane-3", "3", expect.any(String)], expect.anything());
    await chat.paste({ hostId: "h", sessionId: "m", text: "hi" });
    expect(pasteText).toHaveBeenLastCalledWith({ id: "h" }, "d0123456789", "hi");
  });

  it("reads the record of an Agent the hooks never saw, and says so", async () => {
    const { chat, run } = service({ panePid: 42, currentCommand: "claude" });
    const tail = await chat.tail({ hostId: "h", sessionId: "s" });
    expect(tail).toMatchObject({ available: true, agent: "claude", byProcess: true });
    expect(tail.available && tail.events.map((event) => event.text)).toEqual(["q04 进度"]);
    expect(run).toHaveBeenCalledWith(expect.anything(), ["python3", "-I", "-B", "-c", readAgentTranscript, "pane-1", "42", expect.any(String)], expect.anything());
    expect(await chat.read({ hostId: "h", sessionId: "s" })).toMatchObject({ available: true, byProcess: true });
  });

  it("serves a hooked agy pane as Antigravity and keeps records from the selected conversation", async () => {
    const { chat, run } = service({ panePid: 42, currentCommand: "agy", agent: "agy", state: "idle" });
    const at = "2026-10-01T10:00:00Z";
    const headRecords = [{ offset: 0, value: { type: "PLANNER_RESPONSE", created_at: at, thought: "Plan" } }];
    run.mockResolvedValue({ stdout: JSON.stringify({ ...page, agent: "antigravity", byProcess: false, headRecords, records: [
      { offset: 0, value: { type: "USER_INPUT", conversation_id: page.agentSessionID, content: "current" } },
      { offset: 1, value: { type: "USER_INPUT", conversationId: "unrelated", content: "other" } },
    ] }), stderr: "", exitCode: 0 });
    const input = { hostId: "h", sessionId: "s" };
    expect(await chat.read(input)).toMatchObject({ available: true, agent: "antigravity", events: [{ kind: "user", text: "current" }],
      headEvents: [{ at, text: "Plan", kind: "thinking" }] });
    expect(await chat.chatRead(input)).toMatchObject({ pane: true, agent: "antigravity", record: { available: true, agent: "antigravity" } });
  });

  it("keeps pending text and choice questions visible without allowing unverified key input", async () => {
    const { chat, run, sendText } = service({ panePid: 42, currentCommand: "agy", agent: "agy",
      state: "working", event: "PreToolUse", detail: "ask_question" });
    const questions = [{ question: "Where?" }, { question: "Which?", options: ["A", "B"] }];
    run.mockResolvedValue({ stdout: JSON.stringify({ ...page, agent: "antigravity", records: [
      { offset: 1, value: { type: "PLANNER_RESPONSE", tool_calls: [{ name: "ask_question", args: { questions } }] } },
    ] }), stderr: "", exitCode: 0 });
    const input = { hostId: "h", sessionId: "s" };
    const prompt = await chat.mobilePrompt(input);
    expect(prompt).toMatchObject({ open: true, canAnswer: false, interaction: { kind: "question", questions: [
      { question: "Where?", selection: "text", options: [] }, { question: "Which?", selection: "single" },
    ] } });
    await expect(chat.mobileAnswer({ ...input, promptId: prompt.open && prompt.id, text: "here" })).rejects.toThrow("终端");
    expect(sendText).not.toHaveBeenCalled();
  });

  it("still needs the hooks to send, and reads nothing from a pane back at a shell", async () => {
    const { chat, sendText } = service({ panePid: 42, currentCommand: "claude" });
    await expect(chat.send({ hostId: "h", sessionId: "s", text: "hi", identity: "i", sequence: 0 })).rejects.toThrow("暂未识别");
    expect(sendText).not.toHaveBeenCalled();
    const atShell = service({ panePid: 42, currentCommand: "bash" });
    await expect(atShell.chat.tail({ hostId: "h", sessionId: "s" })).rejects.toThrow("暂未识别");
    expect(atShell.run).not.toHaveBeenCalled();
  });
});

describe("phone answers to Agent permission prompts", () => {
  const claudePrompt = "Bash command\n  rm -rf build\nDo you want to proceed?\n❯ 1. Yes\n  2. Yes, and don't ask again\n  3. No, and tell Claude what to do differently (esc)";
  function service(overrides: { state?: string; permissionSeq?: number; agent?: string; screen?: string; screens?: string[]; pressed?: string } = {}) {
    const pane = { paneId: "%1", panePid: 42, agent: overrides.agent ?? "claude", state: overrides.state ?? "waiting_permission", seq: 9,
      permissionSeq: overrides.permissionSeq ?? 7, currentCommand: "claude", sessionName: "s", active: true, windowActive: true, detail: "Bash" };
    const sendApprovalKey = vi.fn(async () => overrides.pressed ?? "sent");
    const markIdle = vi.fn(async () => true);
    const markState = vi.fn(async () => true);
    const screens = [...(overrides.screens ?? [])];
    const capture = vi.fn(async () => screens.shift() ?? overrides.screen ?? claudePrompt);
    const terminal = { panes: async () => [pane], capture, sendApprovalKey, markIdle, markState,
      readPayload: async () => ({ tool_name: "Bash", tool_input: { command: "rm -rf build" } }) , ...tmuxRules } as unknown as AgentTerminal;
    const snapshot = () => ({ hosts: [{ host: { id: "h" }, sessions: [{ id: "s", provider: "tmux", remoteSessionId: "s" }] }] }) as unknown as AppSnapshot;
    return { chat: new MobileSessionChat(snapshot, terminal, { run: async () => ({ stdout: "" }) } as never, { promptGoneConfirmMs: 1 }),
      sendApprovalKey, markIdle, markState, capture };
  }
  const target = { hostId: "h", sessionId: "s" };

  it("describes the open request and whether Moshi may answer it", async () => {
    const { chat } = service();
    expect(await chat.approval(target)).toMatchObject({ open: true, permissionSeq: 7, agent: "claude", tool: "Bash", input: '{"command":"rm -rf build"}', canAnswer: true });
    expect((await service({ screen: "Do you want to proceed?\n❯ Yes\n  No" }).chat.approval(target)).canAnswer).toBe(false);
    expect(await service({ state: "working" }).chat.approval(target)).toEqual({ open: false });
  });
  it("projects command, edit, patch, MCP and unverified terminal prompts without reading files", () => {
    const interaction = (tool: string, input: object | string, canAnswer = true) => mobileInteraction({
      id: "permission:7", open: true, kind: "permission", canAnswer, tool,
      input: typeof input === "string" ? input : JSON.stringify(input),
    });
    expect(interaction("run_command", { CommandLine: "make test", Cwd: "/repo", reason: "verify" })).toMatchObject({
      category: "command", command: { display: "make test", cwd: "/repo", reason: "verify" },
    });
    expect(interaction("replace_file_content", { TargetFile: "a", TargetContent: "1", ReplacementContent: "2" }))
      .toMatchObject({ category: "fileChange", diffs: [{ path: "a", oldText: "1", newText: "2" }] });
    expect(interaction("apply_patch", "*** Begin Patch\n*** Add File: a\n+x\n*** Delete File: b\n*** End Patch"))
      .toMatchObject({ category: "fileChange", diffs: [{ path: "a", kind: "create" }, { path: "b", kind: "delete" }] });
    expect(interaction("mcp__db__list", {})).toMatchObject({ category: "mcpTool", mcpServer: "db", mcpTool: "list" });
    expect(interaction("unknown", {}, false)).toMatchObject({ kind: "handoff", target: "terminal" });
  });

  it("keeps V1 options and verifies the exact V2 extra grant before pressing a key", async () => {
    const { chat, sendApprovalKey } = service();
    const prompt = await chat.mobilePrompt(target);
    expect(prompt).toMatchObject({ kind: "permission", canAnswer: true, options: expect.any(Array), interaction: {
      kind: "permission", source: { agent: "claude", transport: "terminal" }, category: "command",
      command: { display: "rm -rf build" }, decisions: [
        { id: "approve", effect: "allow", scope: "once" }, { effect: "allow", scope: "persistent" }, { id: "deny", effect: "deny" },
      ],
    } });
    if (!prompt.open || prompt.interaction?.kind !== "permission") throw new Error("missing permission");
    const payload = { ...target, promptId: prompt.id, structured: { kind: "permission", decisionId: prompt.interaction.decisions[1].id } };
    const changed = service({ screen: claudePrompt.replace("don't ask again", "always allow everything") });
    await expect(changed.chat.mobileAnswer(payload)).rejects.toThrow();
    expect(changed.sendApprovalKey).not.toHaveBeenCalled();
    await expect(chat.mobileAnswer({ ...payload, structured: { kind: "review", decisionId: "approve" } })).rejects.toThrow();
    await chat.mobileAnswer(payload);
    expect(sendApprovalKey).toHaveBeenCalledExactlyOnceWith({ id: "h" }, "%1", "2", "7");
  });

  it("closes a request whose prompt left the screen with no hook, but only when the screen plainly shows why", async () => {
    const question = "先做哪个？\n❯ 1. 先修登录\n  2. 先补测试\nEnter to select · ↑/↓ to navigate · Esc to cancel";
    const asking = service({ screen: question });
    expect(await asking.chat.approval(target)).toMatchObject({ open: true, canAnswer: false });
    expect(asking.markState).not.toHaveBeenCalled();
    // Cancelled with Esc, and Claude carries on: the pane is working again.
    const working = service({ screen: "● 好的，我换个办法\n✻ Thinking… (esc to interrupt)" });
    expect(await working.chat.approval(target)).toEqual({ open: false });
    expect(working.markState).toHaveBeenCalledWith({ id: "h" }, "%1", "working", "MoshiPromptGone", 9);
    // Cancelled and back at the input prompt: idle.
    const idle = service({ screen: "⎿ Interrupted · What should Claude do instead?\n─────\n❯ \n─────" });
    expect(await idle.chat.approval(target)).toEqual({ open: false });
    expect(idle.markState).toHaveBeenCalledWith({ id: "h" }, "%1", "idle", "MoshiPromptGone", 9);
    // A screen Moshi cannot read, or one where the prompt comes back after a redraw, stays open.
    const unknown = service({ screen: "some output Moshi does not recognise" });
    expect(await unknown.chat.approval(target)).toMatchObject({ open: true });
    const redrawn = service({ screens: ["✻ Thinking… (esc to interrupt)", question] });
    expect(await redrawn.chat.approval(target)).toMatchObject({ open: true });
    expect(redrawn.markState).not.toHaveBeenCalled();
  });
  it("presses the verified approve key or Esc for the same request, and records a Claude denial", async () => {
    const approve = service();
    expect(await approve.chat.decide({ ...target, permissionSeq: 7, approve: true })).toEqual({ sent: true });
    expect(approve.sendApprovalKey).toHaveBeenCalledWith({ id: "h" }, "%1", "1", "7");
    expect(approve.markIdle).not.toHaveBeenCalled();
    const deny = service();
    await deny.chat.decide({ ...target, permissionSeq: 7, approve: false });
    expect(deny.sendApprovalKey).toHaveBeenCalledWith({ id: "h" }, "%1", "Escape", "7");
    expect(deny.markIdle).toHaveBeenCalledWith({ id: "h" }, "%1", "MoshiDenied", 9);
    const codex = service({ agent: "codex", screen: "Would you like to run the following command?\n  make test\n› 1. Yes, proceed (y)\n  2. No (esc)" });
    await codex.chat.decide({ ...target, permissionSeq: 7, approve: true });
    expect(codex.sendApprovalKey).toHaveBeenCalledWith({ id: "h" }, "%1", "y", "7");
  });
  it("never presses a key for a changed, missing, unknown or scrolled prompt", async () => {
    const changed = service({ permissionSeq: 8 });
    await expect(changed.chat.decide({ ...target, permissionSeq: 7, approve: true })).rejects.toThrow("审批提示已经变化");
    const gone = service({ screen: "❯ " });
    await expect(gone.chat.decide({ ...target, permissionSeq: 7, approve: true })).rejects.toThrow("没有找到审批提示");
    const unknown = service({ screen: "Do you want to proceed?\n❯ Yes\n  No" });
    await expect(unknown.chat.decide({ ...target, permissionSeq: 7, approve: true })).rejects.toThrow("不能代为按键");
    for (const s of [changed, gone, unknown]) expect(s.sendApprovalKey).not.toHaveBeenCalled();
    await expect(service({ pressed: "copy_mode" }).chat.decide({ ...target, permissionSeq: 7, approve: true })).rejects.toThrow("复制模式");
    await expect(service({ pressed: "stale" }).chat.decide({ ...target, permissionSeq: 7, approve: true })).rejects.toThrow("审批提示已经变化");
    await expect(service().chat.decide({ ...target, permissionSeq: "7", approve: true })).rejects.toThrow("审批参数无效");
  });
  it("ignores a second tap while the same request is being answered", async () => {
    const s = service();
    let finish!: () => void;
    s.capture.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(claudePrompt); }));
    const first = s.chat.decide({ ...target, permissionSeq: 7, approve: true });
    await new Promise((r) => setTimeout(r, 0));
    await expect(s.chat.decide({ ...target, permissionSeq: 7, approve: true })).rejects.toThrow("正在处理");
    finish(); await first;
    expect(s.sendApprovalKey).toHaveBeenCalledTimes(1);
  });
  it("never presses again for a request it already answered while the hook still reports it open", async () => {
    // After Approve the hook keeps waiting_permission and the same seq until the tool finishes.
    const s = service();
    await s.chat.decide({ ...target, permissionSeq: 7, approve: true });
    expect(await s.chat.approval(target)).toEqual({ open: false });
    await expect(s.chat.decide({ ...target, permissionSeq: 7, approve: false })).rejects.toThrow("已经处理过");
    expect(s.sendApprovalKey).toHaveBeenCalledTimes(1);
    // A failed press is not an answer: the user may try again.
    const stale = service({ pressed: "stale" });
    await expect(stale.chat.decide({ ...target, permissionSeq: 7, approve: true })).rejects.toThrow("审批提示已经变化");
    expect((await stale.chat.approval(target)).open).toBe(true);
  });
});

describe("filling a review or conclusion into the session's Agent", () => {
  const host = { id: "host-1", sshPort: 22 } as HostRecord;
  const snapshot = (session: Record<string, unknown>) => () => ({ tasks: [], stages: [], language: "zh-CN",
    hosts: [{ host, runtimeState: "connected", sessions: [{ id: "s1", hostId: host.id, remoteSessionId: "work", runtimeState: "idle", ...session }] }] } as unknown as AppSnapshot);
  const pane = { paneId: "%7", sessionName: "work", windowIndex: 0, paneIndex: 0, active: true, windowActive: true, currentCommand: "claude" } as PaneHookState;

  it.each([
    ["codex", "https://chatgpt.com/codex"],
    ["agy", "https://antigravity.google.com"],
    ["unknown", "桌面端"],
  ])("blocks local transcripts, chat actions and image paths for %s cloud before resolving a pane", async (provider, hint) => {
    const terminal = { panes: vi.fn(), sendText: vi.fn(), pasteText: vi.fn(), sendApprovalKey: vi.fn() };
    const run = vi.fn();
    const chat = new MobileSessionChat(snapshot({ provider: "moshi", cloud: { provider } }), terminal as unknown as AgentTerminal, { run });
    const input = { hostId: host.id, sessionId: "s1", text: "/tmp/photo.png" };
    await expect(chat.read(input)).rejects.toThrow(hint);
    await expect(chat.tail(input)).rejects.toThrow(hint);
    await expect(chat.chatRead(input)).resolves.toMatchObject({ pane: false, reason: expect.stringContaining(hint) });
    await expect(chat.send(input)).rejects.toThrow(hint);
    await expect(chat.chatSend(input)).rejects.toThrow(hint);
    await expect(chat.paste(input)).rejects.toThrow(hint);
    await expect(chat.paste({ ...input, text: '"/Users/me/screen shot.JPG"' })).rejects.toThrow(hint);
    await expect(chat.decide({ ...input, approve: true, permissionSeq: 1 })).rejects.toThrow(hint);
    if (provider === "unknown") {
      await expect(chat.paste({ ...input, text: "hello" })).rejects.toThrow(/云端.*只读/u);
    } else {
      await expect(chat.read(input)).rejects.toThrow(/云端终端.*网页/u);
    }
    expect(run).not.toHaveBeenCalled();
    for (const operation of Object.values(terminal)) expect(operation).not.toHaveBeenCalled();
  });

  it.each(["reconnecting", "unconfirmed"] as const)("blocks direct mobile paste before pane lookup while %s", async (reason) => {
    const blocked = new CodexCloudInputBlockedError(reason);
    const guardTerminalAction = vi.fn(async () => { throw blocked; });
    const terminal = { ...tmuxRules, panes: vi.fn(), resolveTarget: vi.fn(), pasteText: vi.fn() };
    const chat = new MobileSessionChat(snapshot({ provider: "tmux", cloud: { provider: "codex" } }),
      terminal as unknown as AgentTerminal, { run: vi.fn() }, { guardTerminalAction });
    await expect(chat.paste({ hostId: host.id, sessionId: "s1", text: "draft" })).rejects.toBe(blocked);
    expect(guardTerminalAction).toHaveBeenCalledExactlyOnceWith("s1", expect.any(Function));
    expect(terminal.panes).not.toHaveBeenCalled();
    expect(terminal.resolveTarget).not.toHaveBeenCalled();
    expect(terminal.pasteText).not.toHaveBeenCalled();
  });

  it.each(["codex", "agy"])("allows checked text paste for %s cloud without reading the local transcript", async (provider) => {
    const steps: string[] = [];
    const guardTerminalAction: GuardTerminalAction = async (id, write, options) => {
      expect(id).toBe("s1");
      expect(options).toBeUndefined();
      steps.push("guard");
      const result = await write();
      steps.push("release");
      return result;
    };
    const pasteText = vi.fn(async () => { steps.push("paste"); return "sent" as const; });
    const run = vi.fn();
    const panes = async () => { steps.push("panes"); return [{ ...pane, currentCommand: provider }]; };
    const terminal = { ...tmuxRules, panes, pasteText };
    const chat = new MobileSessionChat(snapshot({ provider: "tmux", cloud: { provider } }),
      terminal as unknown as AgentTerminal, { run }, { guardTerminalAction });
    const text = "Review the screenshot at https://example.org/screen.png";
    await expect(chat.paste({ hostId: host.id, sessionId: "s1", text })).resolves.toBe("sent");
    expect(steps).toEqual(["guard", "panes", "paste", "release"]);
    expect(pasteText).toHaveBeenCalledExactlyOnceWith(host, "%7", text);
    expect(run).not.toHaveBeenCalled();
  });

  it("hands the text to the host's checked paste for the session's pane", async () => {
    const pasteText = vi.fn(async () => "sent" as const);
    const chat = new MobileSessionChat(snapshot({ provider: "tmux" }), { panes: async () => [pane], pasteText , ...tmuxRules } as unknown as AgentTerminal, { run: vi.fn() } as never);
    await expect(chat.paste({ hostId: host.id, sessionId: "s1", text: "line 1\nline 2" })).resolves.toBe("sent");
    expect(pasteText).toHaveBeenCalledWith(host, "%7", "line 1\nline 2");
  });

  it("does not paste into a plain shell session or a missing pane", async () => {
    const pasteText = vi.fn();
    const shell = new MobileSessionChat(snapshot({ provider: "shell" }), { panes: async () => [pane], pasteText , ...tmuxRules } as unknown as AgentTerminal, { run: vi.fn() } as never);
    await expect(shell.paste({ hostId: host.id, sessionId: "s1", text: "x" })).resolves.toBe("not_agent");
    const gone = new MobileSessionChat(snapshot({ provider: "tmux" }), { panes: async () => [], pasteText , ...tmuxRules } as unknown as AgentTerminal, { run: vi.fn() } as never);
    await expect(gone.paste({ hostId: host.id, sessionId: "s1", text: "x" })).resolves.toBe("not_agent");
    expect(pasteText).not.toHaveBeenCalled();
  });
});
