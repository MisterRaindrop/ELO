import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from "node:child_process";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import type { HostRecord } from "../../../shared/contracts";
import type { DailyChatAdapterTurn, DailyChatRecord } from "../../../shared/daily-chat";
import type { ChatSink, ConnectionLaunch } from "../../structured-chat/connection";
import { describe, expect, it, vi } from "vitest";
import { CodexDailyChatAdapter } from "./codex-adapter";

const host = { id: "local" } as HostRecord;
const turn: DailyChatAdapterTurn = { chatId: "chat", turnId: "turn", clientMessageId: "msg", attempt: 1, text: "hello", history: [] };

function fixture(permission?: DailyChatRecord["permission"], accountId = "system") {
  const record: DailyChatRecord = {
    id: turn.chatId, draftId: "draft", driver: "codex", binding: { kind: "cli", provider: "codex", accountId, effort: "auto" },
    title: "Chat", pinned: false, createdAt: "", updatedAt: "", lastReplySeq: 0, readReplySeq: 0,
    scratchCwd: tmpdir(), permission,
  };
  let sink!: ChatSink;
  const connection = { ended: false, send: vi.fn(async () => {}), interrupt: vi.fn(async () => {}), close: vi.fn(), kill: vi.fn() };
  const connect = vi.fn((_launch: ConnectionLaunch, callbacks: ChatSink) => { sink = callbacks; return connection; });
  const resolveCliLaunch = vi.fn(async (_provider: string, _accountId: string) => ({
    executable: process.execPath, env: { CODEX_HOME: tmpdir(), OPENAI_API_KEY: "inherited", TMUX: "terminal" },
    unset: ["OPENAI_API_KEY"],
  }));
  const emit = vi.fn();
  const spawnLocal = vi.fn((_command: string, _args: readonly string[], _options: SpawnOptionsWithoutStdio) => new EventEmitter() as ChildProcessWithoutNullStreams);
  const adapter = new CodexDailyChatAdapter(record, { host, connect, resolveCliLaunch, process: { spawnLocal } });
  return { adapter, connect, connection, emit, resolveCliLaunch, spawnLocal, sink: () => sink };
}

describe("Codex daily adapter", () => {
  it.each(["", "inspect"])("delivers the exact attachment block with text %j and inline images", async (text) => {
    const f = fixture();
    const images = [{ name: "shot.png", mimeType: "image/png", data: "AA==" }];
    const result = f.adapter.sendTurn({ ...turn, text, images, attachments: [
      { id: "folder", kind: "folder", category: "folder", name: "src", hostPath: "/files/src", sizeBytes: 3, entryCount: 1, sampleEntries: ["a.ts"] },
    ] }, f.emit);
    const block = "<elo_attachments>\n- src (folder, 1 items, 3 B): /files/src\n  contents: a.ts\n</elo_attachments>";
    await vi.waitFor(() => expect(f.connection.send).toHaveBeenCalledWith(text ? text + "\n\n" + block : block, images));
    f.sink().turnEnded?.({ kind: "completed" });
    await expect(result).resolves.toEqual({ state: "completed" });
    f.sink().ended(undefined);
    await f.adapter.close();
  });

  it.each([undefined, "full"] as const)("launches the bound profile with permission %s and no automatic effort override", async (permission) => {
    const f = fixture(permission, "managed");
    const result = f.adapter.sendTurn(turn, f.emit);
    await vi.waitFor(() => expect(f.connection.send).toHaveBeenCalledWith("hello", []));
    const launch = f.connect.mock.calls[0][0];
    expect(f.resolveCliLaunch).toHaveBeenCalledExactlyOnceWith("codex", "managed");
    expect(launch).toMatchObject({ dailyPolicy: permission ?? "read-only", cwd: tmpdir(), executable: process.execPath, env: { CODEX_HOME: tmpdir() } });
    expect(launch.env).not.toHaveProperty("OPENAI_API_KEY");
    expect(launch.env).not.toHaveProperty("TMUX");
    expect(launch).not.toHaveProperty("permission");
    expect(launch).not.toHaveProperty("effort");
    const sink = f.sink();
    sink.session("native-thread");
    sink.model("codex-model");
    sink.timeline.upsert({ id: "reply", kind: "assistant", text: "final" });
    sink.turnEnded?.({ kind: "completed" });
    await expect(result).resolves.toEqual({ state: "completed" });
    expect(f.emit.mock.calls.map(([update]) => update)).toEqual([
      { kind: "native-session", nativeSessionId: "native-thread" },
      { kind: "model", model: "codex-model" },
      { kind: "events", upsert: [{ id: "reply", kind: "assistant", text: "final" }], remove: [] },
    ]);
    sink.ended(undefined);
    await f.adapter.close();
  });

  it("forwards turn diffs and explicit resets without requiring an event delta", async () => {
    const f = fixture();
    const result = f.adapter.sendTurn(turn, f.emit);
    await vi.waitFor(() => expect(f.connection.send).toHaveBeenCalled());
    const turnDiff = { turnId: "native", revision: 1, unifiedDiff: "+x", updatedAt: new Date().toISOString() };
    f.sink().turnDiff?.(turnDiff);
    f.sink().turnDiff?.(undefined);
    expect(f.emit.mock.calls.map(([update]) => update)).toStrictEqual([
      { kind: "events", upsert: [], turnDiff }, { kind: "events", upsert: [], turnDiff: undefined },
    ]);
    f.sink().turnEnded?.({ kind: "completed" });
    await result;
    f.sink().ended(undefined);
    await f.adapter.close();
  });

  it("rechecks account identity on a hot connection and never falls back to system", async () => {
    const f = fixture(undefined, "managed");
    const first = f.adapter.sendTurn(turn, f.emit);
    await vi.waitFor(() => expect(f.connection.send).toHaveBeenCalledTimes(1));
    f.sink().turnEnded?.({ kind: "completed" });
    await first;
    f.resolveCliLaunch.mockRejectedValueOnce(new Error("profile deleted"));
    f.connection.close.mockImplementation(() => f.sink().ended(undefined));
    await expect(f.adapter.sendTurn({ ...turn, turnId: "next" }, f.emit)).resolves.toEqual({
      state: "failed", error: "原账号已移除或不可用，请重新登录或新建对话。",
    });
    expect(f.resolveCliLaunch.mock.calls).toEqual([["codex", "managed"], ["codex", "managed"]]);
    expect(f.connection.send).toHaveBeenCalledTimes(1);
    expect(f.connect).toHaveBeenCalledTimes(1);
  });

  it("bridges one-shot permission answers and stops the matching turn", async () => {
    const f = fixture("approve-each");
    const result = f.adapter.sendTurn(turn, f.emit);
    await vi.waitFor(() => expect(f.connection.send).toHaveBeenCalled());
    expect(f.connect.mock.calls[0][0].dailyPolicy).toBe("approve-each");
    const prompt = { id: "approval", kind: "permission" as const, title: "Run?", options: [{ id: "accept", label: "Allow once" }] };
    const answer = vi.fn(() => { f.sink().prompts.remove(prompt.id); });
    f.sink().prompts.add({ prompt, answer });
    f.sink().changed();
    await expect(f.adapter.answerPrompt("stale", { optionIds: ["accept"] })).rejects.toThrow();
    await f.adapter.answerPrompt(prompt.id, { optionIds: ["accept"] });
    expect(answer).toHaveBeenCalledWith(["accept"], undefined);
    expect(f.emit.mock.calls.map(([update]) => update)).toEqual([{ kind: "prompt", prompt }, { kind: "prompt", prompt: undefined }]);
    await f.adapter.stopTurn("old");
    expect(f.connection.interrupt).not.toHaveBeenCalled();
    await f.adapter.stopTurn(turn.turnId);
    expect(f.connection.interrupt).toHaveBeenCalledOnce();
    f.sink().turnEnded?.({ kind: "interrupted" });
    await expect(result).resolves.toEqual({ state: "stopped" });
    f.sink().ended(undefined);
    await f.adapter.close();
  });

  it("waits for both protocol end and child close, and masks spawn-time overrides", async () => {
    const f = fixture();
    const result = f.adapter.sendTurn(turn, f.emit);
    await vi.waitFor(() => expect(f.connection.send).toHaveBeenCalled());
    const launch = f.connect.mock.calls[0][0];
    const child = launch.process.spawnLocal!(process.execPath, [], { env: { OPENAI_API_KEY: "restored", CODEX_HOME: "/wrong" } });
    expect(f.spawnLocal.mock.calls[0][2].env).toEqual({ CODEX_HOME: tmpdir() });
    const closed = vi.fn();
    const closing = f.adapter.close().then(closed);
    expect(f.adapter.isRunning()).toBe(true);
    expect(f.connection.close).toHaveBeenCalledOnce();
    f.sink().ended(undefined);
    await Promise.resolve();
    expect(closed).not.toHaveBeenCalled();
    child.emit("close", 0, null);
    await closing;
    await expect(result).resolves.toEqual({ state: "interrupted" });
    expect(f.adapter.isRunning()).toBe(false);
  });

  it("does not launch if the turn was stopped during account resolution", async () => {
    const f = fixture();
    let resolve!: (value: Awaited<ReturnType<typeof f.resolveCliLaunch>>) => void;
    f.resolveCliLaunch.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const result = f.adapter.sendTurn(turn, f.emit);
    await f.adapter.stopTurn(turn.turnId);
    await expect(result).resolves.toEqual({ state: "stopped" });
    resolve(await f.resolveCliLaunch("codex", "system"));
    await f.adapter.close();
    expect(f.connect).not.toHaveBeenCalled();
  });
});
