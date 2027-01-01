import { describe, expect, it, vi } from "vitest";
import { guardedWrite, pasteBytes, hookEvent } from "./agent-requests";
import { processTable } from "../agent/hook-owner";
import { SubagentRoster } from "../agent/subagent-state";

const processRows = vi.hoisted(() => new Map<number, { ppid: number; command: string }>());
vi.mock("../agent/hook-owner", async (importOriginal) => ({
  ...await importOriginal<typeof import("../agent/hook-owner")>(),
  processTable: vi.fn(async () => processRows),
}));

const END = "\x1b[201~";

describe("pasteBytes", () => {
  it("brackets a paste and turns line feeds into carriage returns, like tmux paste-buffer -p", () => {
    expect(pasteBytes("a\r\nb\nc", true)).toBe("\x1b[200~a\rb\rc" + END);
    expect(pasteBytes("a\nb", false)).toBe("a\rb");
  });

  it("never lets the pasted text end the bracketed paste early, however the end marker is nested", () => {
    for (const text of [
      `hi${END}touch /tmp/x\n`,
      "hi\x1b[20\x1b[201~1~touch /tmp/x\n",
      "hi\x1b[2\x1b[20\x1b[201~1~1~touch /tmp/x\n",
      `${"\x1b[20".repeat(5)}${END}${"1~".repeat(5)}x`,
    ]) {
      const out = pasteBytes(text, true);
      expect(out.startsWith("\x1b[200~")).toBe(true);
      expect(out.indexOf(END)).toBe(out.length - END.length);
    }
  });
});

it.each(["outside", "missing", "reused"])("rejects %s agent PIDs without overwriting a terminal", async (kind) => {
  processRows.clear();
  if (kind !== "missing") processRows.set(110, { ppid: kind === "outside" ? 1 : 100, command: kind === "reused" ? "claude" : "codex" });
  const session = { pid: 100, isAlive: true, getOption: () => "7", setOptions: vi.fn(), applySubagentHook: vi.fn(() => false) };
  expect(await hookEvent({} as never, session as never, { id: "d1", agent: "codex", agentPid: 110, event: "Stop", detail: "" })).toEqual({ applied: false, seq: 7 });
  expect(session.setOptions).not.toHaveBeenCalled();
});

it("rechecks liveness after an asynchronous ownership probe", async () => {
  let finish!: (value: typeof processRows) => void;
  vi.mocked(processTable).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const session = { pid: 100, isAlive: true, getOption: () => "7", setOptions: vi.fn() };
  const result = hookEvent({} as never, session as never, { id: "d1", agent: "codex", agentPid: 110, event: "Stop", detail: "" });
  session.isAlive = false;
  finish(new Map([[110, { ppid: 100, command: "codex" }]]));
  expect(await result).toEqual({ applied: false, seq: 7 });
  expect(session.setOptions).not.toHaveBeenCalled();
});

describe("guardedWrite foregroundCommand", () => {
  it.each([
    ["codex", "codex", "codex", "sent"],
    ["codex", "/opt/bin/codex", "/opt/bin/codex", "sent"],
    ["codex", "claude", "claude", "busy"],
    ["codex", "codex", "claude", "busy"],
    ["codex-custom", "/opt/bin/codex-custom", "codex-custom", "sent"],
    ["team-cli", "team-cli", "team-cli", "sent"],
    ["codex-custom", "codex-custom", "claude", "busy"],
    ["codex-custom", "codex-custom", "zsh", "busy"],
    ["zsh", "zsh", "zsh", "shell"],
  ])("requires %s at probe (%s) and write (%s) before sending EOF", async (expected, initial, current, result) => {
    const foreground = vi.fn(() => current).mockReturnValueOnce(initial);
    const session = {
      isAlive: true,
      get foregroundName() { return foreground(); },
      getOption: () => undefined,
      getOptions: () => ({}),
      serializeGuardedWrite: (run: () => unknown) => run(),
      write: vi.fn(() => true),
    };
    const context = { find: () => session, broadcastOptions: vi.fn(), homeDir: "/unused" };
    const reply = await guardedWrite(context as never, {
      id: "dterminal",
      expect: { foreground: "agent", foregroundCommand: expected },
      steps: [{ literal: "\x04" }],
    });
    expect(reply.result).toBe(result);
    if (result === "sent") expect(session.write).toHaveBeenCalledExactlyOnceWith("\x04");
    else expect(session.write).not.toHaveBeenCalled();
  });

  it.each(["", "   ", "codex\n", "co\x00dex", "co\u0085dex", 42, null])("rejects an invalid command %j", (value) => {
    expect(() => guardedWrite({} as never, {
      id: "dterminal", expect: { foregroundCommand: value as string }, steps: [{ literal: "\x04" }],
    })).toThrow("expect.foregroundCommand");
  });
});

it("refuses an approval from an earlier daemon generation even when its hook sequence is reused", async () => {
  const writes: string[] = [];
  const session = {
    isAlive: true, identity: { lineageId: "same-terminal", generation: 2 }, foregroundName: "codex",
    getOption: (key: string) => (({ "@moshi_state": "waiting_permission", "@moshi_permseq": "5" } as Record<string, string>)[key]),
    getOptions: () => ({}), serializeGuardedWrite: (run: () => unknown) => run(),
    write: (bytes: string) => { writes.push(bytes); return true; },
  };
  const context = { find: () => session, broadcastOptions: () => undefined, homeDir: "/unused" };
  const request = { id: "dterminal", expect: { state: ["waiting_permission"], permissionSeq: "5", identity: { lineageId: "same-terminal", generation: 1 } }, steps: [{ keys: ["y"] }] };
  expect(await guardedWrite(context as never, request)).toMatchObject({ result: "stale" });
  expect(writes).toEqual([]);
  request.expect.identity.generation = 2;
  expect(await guardedWrite(context as never, request)).toMatchObject({ result: "sent" });
  expect(writes).toEqual(["y"]);
});

it.each(["agent_id", "subagent", "session facts", "nested agy", "nested claude"])("routes %s hooks without replacing any parent facts", async (kind) => {
  processRows.clear();
  processRows.set(110, { ppid: 100, command: kind === "nested agy" ? "agy" : "claude" });
  processRows.set(120, { ppid: 110, command: "sh -c codex exec task" });
  processRows.set(130, { ppid: 120, command: "codex exec task" });
  const options = { "@moshi_agent": "antigravity", "@moshi_state": "working", "@moshi_seq": "7" };
  const session = { id: "d1", pid: 100, isAlive: true, hookPayloads: new Map(), getOption: (key: string) => options[key as keyof typeof options], setOptions: vi.fn(), applySubagentHook: vi.fn(() => false) };
  const context = { broadcastOptions: vi.fn(), broadcastSubagents: vi.fn(), resume: { onHookEvent: vi.fn() } };
  const request = { id: "d1", agent: "codex" as const, event: "Stop", detail: "", ...(kind === "session facts" ? { session: { subagent: true } } : {}), payload: JSON.stringify(kind === "agent_id" ? { agent_id: "child" } : kind === "subagent" ? { subagent: true } : {}), ...(kind.startsWith("nested") ? { agentPid: 130 } : {}) };
  expect(await hookEvent(context as never, session as never, request)).toEqual({ applied: false, seq: 7 });
  expect(session.setOptions).not.toHaveBeenCalled();
  expect(session.hookPayloads.size).toBe(0);
  expect(context.broadcastOptions).not.toHaveBeenCalled();
  expect(context.resume.onHookEvent).not.toHaveBeenCalled();
  expect(session.applySubagentHook).toHaveBeenCalledOnce();
  expect(context.broadcastSubagents).not.toHaveBeenCalled();
});

it.each(["envelope", "payload", "session facts", "event", "nested"])("publishes %s child state while leaving parent options, payloads and resume facts intact", async (kind) => {
  processRows.clear();
  processRows.set(110, { ppid: 100, command: "claude" });
  processRows.set(120, { ppid: 110, command: "codex exec child" });
  const roster = new SubagentRoster();
  const options = { "@moshi_agent": "claude", "@moshi_state": "waiting_permission", "@moshi_seq": "7", "@moshi_permseq": "7" };
  const session = { id: "d1", pid: 100, isAlive: true, hookPayloads: new Map([["permission", "parent permission"]]),
    getOption: (key: string) => options[key as keyof typeof options], setOptions: vi.fn(),
    applySubagentHook: vi.fn((input: Parameters<SubagentRoster["applyEvent"]>[0]) => roster.applyEvent(input).changed) };
  const context = { broadcastOptions: vi.fn(), broadcastSubagents: vi.fn(), resume: { onHookEvent: vi.fn() } };
  const request = { id: "d1", agent: "codex" as const, event: kind === "event" ? "SubagentStart" : "PermissionRequest", detail: "child command", nowSec: 1.375,
    ...(kind === "envelope" ? { subagent: { kind: "subagent" as const, id: "native-child", title: "Review" } } : {}),
    ...(kind === "payload" ? { payload: '{"subagent_id":"native-child"}' } : {}),
    ...(kind === "session facts" ? { session: { subagent: true } } : {}),
    ...(kind === "nested" ? { agentPid: 120 } : {}) };
  expect(await hookEvent(context as never, session as never, request)).toEqual({ applied: false, seq: 7 });
  expect(roster.snapshot()).toMatchObject([{ agent: "codex", state: kind === "event" ? "working" : "waiting", updatedAtMs: 1375 }]);
  expect(context.broadcastSubagents).toHaveBeenCalledOnce();
  expect(session.setOptions).not.toHaveBeenCalled();
  expect(context.broadcastOptions).not.toHaveBeenCalled();
  expect(context.resume.onHookEvent).not.toHaveBeenCalled();
  expect([...session.hookPayloads]).toEqual([["permission", "parent permission"]]);
  expect(await hookEvent(context as never, session as never, { ...request, event: kind === "event" ? "SubagentStop" : "Stop" })).toEqual({ applied: false, seq: 7 });
  expect(roster.snapshot()).toEqual([]);
  expect(context.broadcastSubagents).toHaveBeenCalledTimes(2);
});

it.each(["outside", "served", "invalid pid", "malformed origin"])("rejects %s child hooks before updating either roster or parent", async (kind) => {
  processRows.clear();
  processRows.set(110, { ppid: kind === "outside" ? 1 : 100, command: kind === "served" ? "codex app-server" : "codex" });
  const session = { pid: 100, isAlive: true, getOption: () => "7", setOptions: vi.fn(), applySubagentHook: vi.fn() };
  const context = { broadcastOptions: vi.fn(), broadcastSubagents: vi.fn() };
  const request = { id: "d1", agent: "codex", event: "PreToolUse", detail: "Read", agentPid: kind === "invalid pid" ? "110" : 110,
    subagent: { kind: "subagent", id: kind === "malformed origin" ? "" : "child" } };
  expect(await hookEvent(context as never, session as never, request as never)).toEqual({ applied: false, seq: 7 });
  expect(session.setOptions).not.toHaveBeenCalled();
  expect(session.applySubagentHook).not.toHaveBeenCalled();
  expect(context.broadcastSubagents).not.toHaveBeenCalled();
});

it.each(["outside", "served", "mismatched", "wrong agent", "not nested", "no pid"])("rejects %s envelope PID evidence", async (kind) => {
  processRows.clear();
  processRows.set(110, { ppid: kind === "outside" ? 1 : 100, command: kind === "served" ? "codex app-server" : kind === "wrong agent" ? "claude" : "codex" });
  const session = { pid: 100, isAlive: true, getOption: () => "7", setOptions: vi.fn(), applySubagentHook: vi.fn() };
  const context = { broadcastOptions: vi.fn(), broadcastSubagents: vi.fn(), resume: { onHookEvent: vi.fn() } };
  const request = { id: "d1", agent: "codex", event: "PermissionRequest", detail: "child",
    ...(kind === "mismatched" ? { agentPid: 120 } : {}),
    subagent: { kind: kind === "not nested" || kind === "no pid" ? "nested" : "subagent", id: "child", ...(kind === "no pid" ? {} : { pid: 110 }) } };
  expect(await hookEvent(context as never, session as never, request as never)).toEqual({ applied: false, seq: 7 });
  expect(session.applySubagentHook).not.toHaveBeenCalled();
  expect(session.setOptions).not.toHaveBeenCalled();
  expect(context.resume.onHookEvent).not.toHaveBeenCalled();
});

it.each(["agy", "antigravity", "sh /custom-launcher.sh"])("accepts an owning hook from %s and retains its millisecond timestamp", async (command) => {
  processRows.clear();
  processRows.set(110, { ppid: 100, command });
  const options = new Map([["@moshi_state", "working"], ["@moshi_agent", "antigravity"], ["@moshi_seq", "7"]]);
  const session = { id: "d1", pid: 100, isAlive: true, hookPayloads: new Map(), getOption: (key: string) => options.get(key), applySubagentHook: vi.fn(() => true),
    setOptions: (updates: Record<string, string>) => { for (const [key, value] of Object.entries(updates)) options.set(key, value); return true; } };
  const context = { broadcastOptions: vi.fn(), broadcastSubagents: vi.fn(), resume: { onHookEvent: vi.fn() } };
  const sessionId = "d576e891-51ed-44ea-a600-59309fcd4303";
  const request = { id: "d1", agent: "antigravity" as const, agentPid: 110, event: "Stop", detail: "", nowSec: 10.375,
    launchId: "0123456789abcdef", session: { sessionId, args: ["--dangerously-skip-permissions"], cwd: "relative" } };
  expect(await hookEvent(context as never, session as never, request))
    .toEqual({ applied: true, seq: 8 });
  expect(context.resume.onHookEvent).toHaveBeenCalledExactlyOnceWith("d1", "antigravity", "Stop", 110, { sessionId }, request.launchId);
  const child = JSON.stringify({ conversationId: "child", rootConversationId: sessionId });
  expect(await hookEvent(context as never, session as never, { ...request, event: "PreInvocation", payload: child }))
    .toEqual({ applied: false, seq: 8 });
  expect(session.applySubagentHook).toHaveBeenCalledWith(expect.objectContaining({
    origin: { kind: "subagent", id: "subagent:antigravity:child" },
  }));
  expect(context.broadcastSubagents).toHaveBeenCalledOnce();
  expect(context.resume.onHookEvent).toHaveBeenCalledOnce();
  expect(options.get("@moshi_state")).toBe("idle");
  expect(options.get("@moshi_agent")).toBe("antigravity");
  expect(options.get("@moshi_ts")).toBe("10.375");
  expect(context.broadcastOptions).toHaveBeenCalledOnce();
});

it.each(["SessionStart", "SessionEnd"])("clears orphaned native children at parent %s, never on a parent Stop", async event => {
  const session = { id: "d1", isAlive: true, hookPayloads: new Map(), getOption: () => "1",
    clearSubagents: vi.fn(), setOptions: vi.fn(), applySubagentHook: vi.fn(() => true) };
  const context = { broadcastOptions: vi.fn(), broadcastSubagents: vi.fn() };
  const request = { id: "d1", agent: "antigravity" as const, event, detail: "", nowSec: 11 };
  await hookEvent(context as never, session as never, { ...request, event: "Stop" });
  await hookEvent(context as never, session as never, { ...request, payload: JSON.stringify({ conversationId: "c", rootConversationId: "r" }) });
  expect(session.clearSubagents).not.toHaveBeenCalled();
  expect(session.applySubagentHook).toHaveBeenCalledOnce();
  await hookEvent(context as never, session as never, request);
  expect(session.clearSubagents).toHaveBeenCalledOnce();
});
