import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, open, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppSnapshot } from "../../shared/contracts";
import type { AgentTerminal } from "../executions/AgentTerminal";
import { paneForTarget } from "../hooks/pane-state";
import { isTmuxPaneId, tmuxStateKey } from "../sessions/tmux-ids";
import { MobileSessionChat } from "./mobile-session-chat";

const execute = promisify(execFile);
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const line = (content: string) => JSON.stringify({ type: "user", message: { content } }) + "\n";
const target = { hostId: "mac", sessionId: "s" };
async function fixture(contents: string) {
  const root = await mkdtemp(join(tmpdir(), "moshi-phone-tail-"));
  roots.push(root);
  const logs = join(root, ".claude/projects/test");
  await mkdir(logs, { recursive: true });
  await mkdir(join(root, ".moshi/state"), { recursive: true });
  // Isolate hook validation from unrelated live processes on the test machine.
  await writeFile(join(root, "ps"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const path = join(logs, "test-session.jsonl");
  await writeFile(path, contents);
  const hook = (session_id: string) => writeFile(join(root, ".moshi/state/pane-1.transcript.json"), JSON.stringify({
    panePid: 999999, agent: "claude", payload: { session_id, transcript_path: path },
  }));
  await hook("test-session");
  const snapshot = () => ({ hosts: [{ host: { id: "mac" }, sessions: [
    { id: "s", provider: "tmux", remoteSessionId: "s" },
  ] }] }) as unknown as AppSnapshot;
  const terminal = {
    stateKey: tmuxStateKey, resolveTarget: paneForTarget, isTerminalId: isTmuxPaneId,
    panes: async () => [{ paneId: "%1", panePid: 999999, agent: "claude", seq: 5, state: "working",
      currentCommand: "claude", sessionName: "s", active: true, windowActive: true }],
  } as unknown as AgentTerminal;
  const run = vi.fn(async (_host: unknown, argv: string[]) => {
    const { stdout } = await execute(argv[0], argv.slice(1), {
      env: { ...process.env, HOME: root, PATH: root + ":" + process.env.PATH, CLAUDE_CONFIG_DIR: join(root, ".claude") }, maxBuffer: 4_000_000,
    });
    return { stdout, stderr: "", exitCode: 0 };
  });
  const chat = new MobileSessionChat(snapshot, terminal, { run } as never);
  const read = async (input: object) => {
    const page = await chat.read({ ...target, ...input });
    if (!page.available || !("events" in page)) throw new Error(String(page.reason));
    return page;
  };
  return { path, hook, read, run };
}

describe("mobile:session-chat bidirectional JSONL pages", () => {
  it("keeps a real compact boundary and fresh usage across empty forward reads without exposing internal turns", async () => {
    const rows = [
      { type: "assistant", message: { model: "claude-opus[1m]", content: "last", usage: { input_tokens: 86400 } } },
      { type: "user", message: { content: "/compact keep docs" } },
      { type: "user", message: { content: [{ type: "text", text: "<command-name>/compact</command-name>" }] } },
      { type: "system", subtype: "compact_boundary", compactMetadata: { preTokens: 86400, postTokens: 12100 } },
      { type: "user", isCompactSummary: true, message: { content: "private background" } },
    ];
    const { read } = await fixture(rows.map(row => JSON.stringify(row) + "\n").join(""));
    const tail = await read({ tail: true });
    expect(tail.events.map(event => event.text)).toEqual(["last", "上下文已压缩（86.4k → 12.1k tokens）"]);
    expect(tail.contextUsage).toEqual({ usedTokens: 12100, maxTokens: 1000000 });
    expect(tail.availableCommands?.map(c => c.name)).toContain("cost");
    const update = await read({ cursor: tail.cursor });
    expect(update.events).toEqual([]);
    expect(update.contextUsage).toEqual(tail.contextUsage);
    expect(update.availableCommands).toBeUndefined();
  });

  it("reads the latest page in one probe, keeps legacy order and stitches every byte boundary exactly once", async () => {
    const texts = Array.from({ length: 86 }, (_, index) => String(index) + "中文".repeat(2600));
    const log = texts.map(line).join("");
    const { read, run, path } = await fixture(log);
    const tail = await read({ tail: true, cursor: "" });
    expect(run).toHaveBeenCalledTimes(1);
    expect(tail).toMatchObject({ mode: "tail", reset: true, hasOlder: true, hasMore: false, state: "working", sequence: 5 });
    expect(tail.events.at(-1)?.text).toBe(texts.at(-1));
    expect(Buffer.byteLength(log) - Number(tail.beforeOffset)).toBeLessThanOrEqual(128 * 1024);
    expect(JSON.parse(String(tail.cursor)).offset).toBe(Buffer.byteLength(log));
    const legacy = await read({ cursor: "" });
    expect(legacy.events[0]?.text).toBe(texts[0]);
    expect(legacy.hasMore).toBe(true);
    expect(legacy).not.toHaveProperty("beforeOffset");
    let forward = legacy;
    let forwardReads = 1;
    while (forward.hasMore && forwardReads < 5) {
      forward = await read({ cursor: forward.cursor });
      forwardReads++;
    }
    expect(forwardReads).toBe(3);
    expect(forward.events.at(-1)?.text).toBe(texts.at(-1));
    await appendFile(path, line("appended"));
    let page = tail;
    const all = tail.events.slice();
    while (page.hasOlder) {
      const beforeOffset = page.beforeOffset;
      page = await read({ identity: tail.identity, cursor: tail.cursor, beforeOffset });
      expect(page).toMatchObject({ mode: "older", reset: false, cursor: tail.cursor });
      expect(page.beforeOffset).toBeLessThan(Number(beforeOffset));
      all.unshift(...page.events);
    }
    expect(page.beforeOffset).toBe(0);
    expect(all.map((event) => event.text)).toEqual(texts);
    expect(all.slice(0, legacy.events.length)).toMatchObject(legacy.events);
    const live = await read({ cursor: tail.cursor });
    expect(live.events.map((event) => event.text)).toEqual(["appended"]);
    expect((await read({ cursor: live.cursor })).events).toEqual([]);
  }, 20_000);

  it("preserves thinking and record time in tail and forward-only reads", async () => {
    const timestamp = "2026-09-10T12:34:56.123Z";
    const record = JSON.stringify({ type: "assistant", timestamp, message: { content: [{ type: "thinking", thinking: "Plan" }] } });
    const { read } = await fixture(record + "\n");
    const [event] = (await read({ tail: true })).events;
    expect(event).toMatchObject({ kind: "thinking", text: "Plan", offset: 0, at: timestamp });
    const [legacy] = (await read({})).events;
    expect(legacy).toMatchObject({ id: event.id, kind: "thinking", text: "Plan", at: timestamp });
    expect(legacy).not.toHaveProperty("offset");
  });

  it("looks behind a filtered tail without revealing private content or replaying the head", async () => {
    const hidden = JSON.stringify({ type: "assistant", message: { content: [{ type: "redacted_thinking", data: "x".repeat(160000) }] } });
    const { read, run } = await fixture(line("earlier".repeat(2000)).repeat(50) + line("visible") + hidden + "\n");
    const page = await read({ tail: true });
    expect(page.events.at(-1)?.text).toBe("visible");
    expect(page.hasOlder).toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
    const older = await read({ identity: page.identity, beforeOffset: page.beforeOffset });
    expect(older.cursor).toBe(page.cursor);
  });

  it("leaves a split UTF-8 line for the next poll even when it exceeds the initial window", async () => {
    const first = line("first".repeat(60)), last = line("last");
    const { read, path } = await fixture(first + last);
    const bytes = Buffer.from(line("长".repeat(50000)));
    await appendFile(path, bytes.subarray(0, -5));
    const tail = await read({ initialTail: true });
    expect(tail.events.at(-1)?.text).toBe("last");
    expect(JSON.parse(String(tail.cursor)).offset).toBe(Buffer.byteLength(first + last));
    await appendFile(path, bytes.subarray(-5));
    const next = await read({ cursor: tail.cursor });
    expect(next.events[0]?.text).toBe("长".repeat(24000));
    expect((await read({ tail: true })).events).toEqual(next.events);
  });

  it("advances across a complete oversized row exactly once and waits for an unterminated one", async () => {
    const { read, path } = await fixture(line("first".repeat(60)) + line("x".repeat(600000)));
    const tail = await read({ tail: true });
    expect(tail.events).toMatchObject([{ kind: "notice" }]);
    await appendFile(path, "x".repeat(600000));
    expect(await read({ cursor: tail.cursor })).toMatchObject({ cursor: tail.cursor, events: [], hasMore: false });
    await appendFile(path, "\n" + line("done"));
    const skipped = await read({ cursor: tail.cursor });
    expect(skipped.events).toMatchObject([{ kind: "notice" }]);
    expect((await read({ cursor: skipped.cursor })).events).toMatchObject([{ text: "done" }]);
  });

  it("restarts at the new tail for /clear, rotation, truncation and a same-prefix rewrite", async () => {
    const prefix = line("prefix".repeat(40)) + line("old".repeat(4000)).repeat(50);
    const { read, path, hook } = await fixture(prefix + line("before"));
    const initial = await read({ tail: true });
    const history = { beforeOffset: initial.beforeOffset, identity: initial.identity, cursor: initial.cursor };
    await writeFile(path, prefix + line("rewritten and longer"));
    for (const request of [history, { cursor: initial.cursor }]) {
      const reset = await read(request);
      expect(reset).toMatchObject({ mode: "tail", reset: true, hasMore: false, hasOlder: true });
      expect(reset.events.at(-1)?.text).toBe("rewritten and longer");
    }
    await rename(path, path + ".1");
    await writeFile(path, prefix + line("rotated"));
    const rotated = await read(history);
    expect(rotated.identity).not.toBe(initial.identity);
    expect(rotated.events.at(-1)?.text).toBe("rotated");
    await hook("cleared-session");
    const cleared = await read({ cursor: rotated.cursor });
    expect(cleared).toMatchObject({ reset: true, mode: "tail", agentSessionID: "cleared-session" });
    await writeFile(path, "");
    expect(await read({ cursor: cleared.cursor })).toMatchObject({ mode: "tail", reset: true, beforeOffset: 0, events: [] });
  });

  it("resets a cursor when an unchanged-inode middle sample is rewritten", async () => {
    const rows = Array.from({ length: 24 }, (_, index) => line(`${index}:` + "a".repeat(39_000)));
    const { read, path } = await fixture(rows.join(""));
    const first = await read({});
    expect(first.hasMore).toBe(true);
    const before = await stat(path);
    const middle = rows[10]!;
    const replacement = line("10:" + "b".repeat(39_000));
    expect(Buffer.byteLength(replacement)).toBe(Buffer.byteLength(middle));
    const file = await open(path, "r+");
    try {
      const offset = Buffer.byteLength(rows.slice(0, 10).join(""));
      await file.write(Buffer.from(replacement), 0, Buffer.byteLength(replacement), offset);
    } finally { await file.close(); }
    const after = await stat(path);
    expect(after.ino).toBe(before.ino);
    const reset = await read({ cursor: first.cursor });
    expect(reset.reset).toBe(true);
    expect(reset.events[0]?.text).toContain("0:");
    expect(reset.events.some((event) => event.text.startsWith("10:b"))).toBe(true);
  });

  it("rejects malformed history parameters before probing and restarts at non-record boundaries", async () => {
    const { read, run } = await fixture(line("one"));
    for (const input of [{ beforeOffset: 1 }, ...[-1, 0.5, "1", Number.MAX_SAFE_INTEGER + 1].map((beforeOffset) =>
      ({ identity: "id", beforeOffset }))]) {
      await expect(read(input)).rejects.toThrow("游标无效");
    }
    expect(run).not.toHaveBeenCalled();
    const tail = await read({ tail: true });
    expect(await read({ identity: tail.identity, beforeOffset: 2 })).toMatchObject({ mode: "tail", reset: true });
  });
});
