// The earlier rows of a structured chat, read by id from Claude Code's and Codex's own records
// with the real python3 reader (a stand-in HOME; nothing of the user's is read).
import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { HostRecord } from "../../shared/contracts";
import type { RemoteCommandRunner } from "../remote";
import { readHistoryPage, readStructuredChatRecord } from "./history";

const execute = promisify(execFile);
const HOST = { id: "mac" } as HostRecord;
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

async function home() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "moshi-chat-history-")));
  roots.push(root);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: root };
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CODEX_HOME;
  const calls: string[][] = [];
  const runner: RemoteCommandRunner = {
    run: async (_host, argv) => {
      calls.push([...argv]);
      // As over ssh: from the home directory.
      const { stdout } = await execute(argv[0], argv.slice(1), { env, cwd: root, maxBuffer: 16_000_000 });
      return { stdout, stderr: "", exitCode: 0 };
    },
  };
  return { root, runner, calls };
}

const line = (value: unknown) => `${JSON.stringify(value)}\n`;

describe("a structured chat's earlier rows", () => {
  it("reads a Claude Code session from its project directory, without bookkeeping or sidechains", async () => {
    const { root, runner, calls } = await home();
    const cwd = join(root, "work", "my app");
    await mkdir(cwd, { recursive: true });
    const sid = "0f0e0d0c-1111-4222-8333-444455556666";
    const project = join(root, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/gu, "-"));
    await mkdir(project, { recursive: true });
    await writeFile(join(project, `${sid}.jsonl`), [
      line({ type: "user", sessionId: sid, isMeta: true, message: { role: "user", content: "<local-command-caveat>" }, timestamp: "2026-11-20T01:00:00Z" }),
      line({ type: "user", sessionId: sid, message: { role: "user", content: "list files" }, timestamp: "2026-11-20T01:00:01Z" }),
      line({ type: "assistant", sessionId: sid, message: { model: "claude-x", content: [{ type: "text", text: "Sure." }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] } }),
      line({ type: "user", sessionId: sid, message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "a.txt", is_error: false }] } }),
      line({ type: "assistant", sessionId: sid, isSidechain: true, message: { content: [{ type: "text", text: "subagent" }] } }),
      line({ type: "user", sessionId: sid, message: { content: "/compact keep tests" } }),
      line({ type: "system", sessionId: sid, subtype: "compact_boundary", compactMetadata: { preTokens: 86400, postTokens: 12100 } }),
      line({ type: "user", sessionId: sid, isCompactSummary: true, message: { content: "private summary" } }),
    ].join(""));
    const page = await readHistoryPage(runner, HOST, { agent: "claude", agentSessionId: sid, cwd });
    expect(calls[0].slice(0, 4)).toEqual(["python3", "-I", "-B", "-c"]);
    expect(calls[0].slice(5, 8)).toEqual(["claude", sid, cwd]);
    expect(page.events.map((event) => [event.kind, event.text, event.callID ?? ""])).toEqual([
      ["user", "list files", ""], ["assistant", "Sure.", ""], ["tool", '{"command":"ls"}', "t1"], ["result", "a.txt", "t1"],
      ["notice", "上下文已压缩（86.4k → 12.1k tokens）", ""],
    ]);
    expect(page.events[0].at).toBe("2026-11-20T01:00:01Z");
    expect(page.earlier).toBeUndefined();
    // The same rows read again keep their ids.
    const again = await readHistoryPage(runner, HOST, { agent: "claude", agentSessionId: sid, cwd });
    expect(again.events.map((event) => event.id)).toEqual(page.events.map((event) => event.id));
  });

  it("pages back through a long record without repeating a row", async () => {
    const { root, runner } = await home();
    const cwd = join(root, "big");
    await mkdir(cwd, { recursive: true });
    const sid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const project = join(root, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/gu, "-"));
    await mkdir(project, { recursive: true });
    const records = Array.from({ length: 400 }, (_, at) => line({ type: "user", sessionId: sid, message: { content: `message ${at} ${"x".repeat(2_000)}` } }));
    await writeFile(join(project, `${sid}.jsonl`), records.join(""));
    const newest = await readHistoryPage(runner, HOST, { agent: "claude", agentSessionId: sid, cwd });
    expect(newest.earlier).toBeDefined();
    expect(newest.events.at(-1)!.text).toContain("message 399");
    const older = await readHistoryPage(runner, HOST, { agent: "claude", agentSessionId: sid, cwd }, newest.earlier);
    expect(older.earlier).toBeUndefined();
    expect(older.events[0].text).toContain("message 0 ");
    const all = [...older.events, ...newest.events];
    expect(all).toHaveLength(400);
    expect(new Set(all.map((event) => event.id)).size).toBe(400);
  });

  it("finds a Codex rollout from the day its thread id was made, its model, and leaves out Codex's own context", async () => {
    const { root, runner } = await home();
    const made = Date.now();
    const hex = made.toString(16).padStart(12, "0");
    const thread = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7abc-8def-0123456789ab`;
    const day = new Date(made);
    const folder = join(root, ".codex", "sessions", String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0"));
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, `rollout-2026-11-20T01-00-00-${thread}.jsonl`), [
      line({ type: "session_meta", payload: { id: thread, cwd: "/srv/app" } }),
      line({ type: "turn_context", payload: { model: "gpt-5.5" } }),
      line({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>\n  <cwd>/srv/app</cwd>\n</environment_context>" }] } }),
      line({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions for /srv/app\n\nBe brief." }] } }),
      line({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "ping" }] } }),
      line({ type: "response_item", payload: { type: "function_call", name: "shell", call_id: "c1", arguments: '{"command":["ls"]}' } }),
      line({ type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "a.txt" } }),
      line({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "pong" }] } }),
    ].join(""));
    const page = await readHistoryPage(runner, HOST, { agent: "codex", agentSessionId: thread, cwd: "/srv/app" });
    expect(page.model).toBe("gpt-5.5");
    expect(page.events.map((event) => [event.kind, event.text])).toEqual([
      ["user", "ping"], ["tool", '{"command":["ls"]}'], ["result", "a.txt"], ["assistant", "pong"],
    ]);
  });

  it("reads a Codex conversation Codex archived when 对话搜索 names its file there, and no file outside it", async () => {
    const { root, runner, calls } = await home();
    const thread = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const archived = join(root, ".codex", "archived_sessions");
    await mkdir(archived, { recursive: true });
    const file = join(archived, `rollout-2026-10-01T08-00-00-${thread}.jsonl`);
    await writeFile(file, [
      line({ type: "session_meta", payload: { id: thread, cwd: "/srv/stream" } }),
      line({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "kafka lag" }] } }),
    ].join(""));
    const page = await readHistoryPage(runner, HOST, { agent: "codex", agentSessionId: thread, cwd: "/srv/stream", path: file });
    expect(calls[0].slice(5, 10)).toEqual(["codex", thread, "/srv/stream", expect.any(String), file]);
    expect(page.events.map((event) => [event.kind, event.text])).toEqual([["user", "kafka lag"]]);
    // Without the path the lookup by id does not search archived conversations; a path elsewhere is not taken.
    await expect(readHistoryPage(runner, HOST, { agent: "codex", agentSessionId: thread, cwd: "/srv/stream" })).rejects.toThrow("尚未找到此 Agent 的唯一会话记录");
    const outside = join(root, `rollout-x-${thread}.jsonl`);
    await writeFile(outside, line({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "secret" }] } }));
    await expect(readHistoryPage(runner, HOST, { agent: "codex", agentSessionId: thread, cwd: "/srv/stream", path: outside })).rejects.toThrow("尚未找到此 Agent 的唯一会话记录");
  });

  it("reads the newer rollout of a reverted Codex thread when 对话搜索 names it", async () => {
    const { root, runner } = await home();
    // A v7 id, so the lookup by id would find the first rollout under its day.
    const thread = "019a0000-0000-7000-8000-000000000000";
    const day = new Date(parseInt("019a00000000", 16));
    const pad = (value: number) => String(value).padStart(2, "0");
    const folder = join(root, ".codex", "sessions", String(day.getFullYear()), pad(day.getMonth() + 1), pad(day.getDate()));
    await mkdir(folder, { recursive: true });
    const message = (text: string) => line({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
    await writeFile(join(folder, `rollout-2026-10-01T08-00-00-${thread}.jsonl`), line({ type: "session_meta", payload: { id: thread, cwd: "/srv/a" } }) + message("before the revert"));
    const newer = join(folder, `rollout-2026-10-01T09-00-00-${thread}_11111111-2222-4333-8444-555555555555.jsonl`);
    await writeFile(newer, line({ type: "session_meta", payload: { id: thread, cwd: "/srv/a" } }) + message("after the revert"));
    const named = await readHistoryPage(runner, HOST, { agent: "codex", agentSessionId: thread, cwd: "/srv/a", path: newer });
    expect(named.events.map((event) => event.text)).toEqual(["after the revert"]);
    // A file named for another thread is not taken, even in sessions.
    const other = join(folder, "rollout-2026-10-01T10-00-00-019a0000-0000-7000-8000-00000000ffff.jsonl");
    await writeFile(other, message("someone else"));
    const fallback = await readHistoryPage(runner, HOST, { agent: "codex", agentSessionId: thread, cwd: "/srv/a", path: other });
    expect(fallback.events.map((event) => event.text)).toEqual(["before the revert"]);
  });

  it("runs isolated: a json.py in the home directory is not imported, and nothing is written", async () => {
    const { root, runner, calls } = await home();
    await writeFile(join(root, "json.py"), "open(__file__ + '.ran', 'w').close()\nraise SystemExit(7)\n");
    const before = (await readdir(root)).sort();
    await expect(readHistoryPage(runner, HOST, { agent: "claude", agentSessionId: "99999999-9999-4999-8999-999999999999", cwd: "/nowhere" }))
      .rejects.toThrow("尚未找到此 Agent 的唯一会话记录");
    expect(calls[0].slice(0, 4)).toEqual(["python3", "-I", "-B", "-c"]);
    expect((await readdir(root)).sort()).toEqual(before);
  });

  it("says why when there is no record", async () => {
    const { runner } = await home();
    await expect(readHistoryPage(runner, HOST, { agent: "claude", agentSessionId: "99999999-9999-4999-8999-999999999999", cwd: "/nowhere" }))
      .rejects.toThrow("尚未找到此 Agent 的唯一会话记录");
  });

  it("is the phone's reader from where the record's path is known", () => {
    expect(readStructuredChatRecord).toContain("\nif not path:\n");
    expect(readStructuredChatRecord).toContain('agent,sid,cwd,cursor=sys.argv[1:5]');
  });
});
