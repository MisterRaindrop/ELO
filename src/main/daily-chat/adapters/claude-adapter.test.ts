import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from "node:child_process";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../../shared/contracts";
import type { DailyChatAdapterTurn, DailyChatRecord } from "../../../shared/daily-chat";
import type { ChatSink, ConnectionLaunch } from "../../structured-chat/connection";
import { ClaudeDailyChatAdapter } from "./claude-adapter";
import type { ResolvedDailyCliLaunch } from "./codex-adapter";

const turn: DailyChatAdapterTurn = { chatId: "chat", turnId: "turn", clientMessageId: "msg", attempt: 1, text: "hello", history: [] };

function fixture(binding: Extract<DailyChatRecord["binding"], { kind: "cli" }> =
  { kind: "cli", provider: "claude", effort: "auto", accountId: "system" }, permission?: DailyChatRecord["permission"]) {
  const record: DailyChatRecord = {
    id: turn.chatId, draftId: "draft", driver: "claude", binding, title: "Chat", pinned: false, createdAt: "",
    updatedAt: "", lastReplySeq: 0, readReplySeq: 0, scratchCwd: tmpdir(), permission, nativeSessionId: "resume-me",
  };
  let sink!: ChatSink;
  const connection = { ended: false, send: vi.fn(async () => {}), close: vi.fn(), kill: vi.fn(), interrupt: vi.fn(async () => {}) };
  const connect = vi.fn((_launch: ConnectionLaunch, callbacks: ChatSink) => { sink = callbacks; return connection; });
  const resolveCliLaunch = vi.fn(async (_provider: string, _accountId: string): Promise<ResolvedDailyCliLaunch | undefined> => ({
    executable: process.execPath, env: { CLAUDE_CONFIG_DIR: tmpdir(), CLAUDE_CODE_OAUTH_TOKEN: "inherited" },
    unset: ["CLAUDE_CODE_OAUTH_TOKEN"],
  }));
  const spawnLocal = vi.fn((_command: string, _args: readonly string[], _options: SpawnOptionsWithoutStdio) =>
    new EventEmitter() as ChildProcessWithoutNullStreams);
  const adapter = new ClaudeDailyChatAdapter(record, { host: { id: "local" } as HostRecord, connect, resolveCliLaunch, process: { spawnLocal } });
  const emit = vi.fn();
  return { adapter, connect, connection, emit, resolveCliLaunch, spawnLocal, sink: () => sink };
}

describe("Claude daily adapter", () => {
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

  it.each([undefined, "full"] as const)("resumes the bound session with permission %s and omits auto effort", async (permission) => {
    const f = fixture(undefined, permission);
    const result = f.adapter.sendTurn(turn, f.emit);
    await vi.waitFor(() => expect(f.connection.send).toHaveBeenCalledWith("hello", []));
    const launch = f.connect.mock.calls[0][0];
    expect(f.resolveCliLaunch).toHaveBeenCalledExactlyOnceWith("claude", "system");
    expect(launch).toMatchObject({ dailyPolicy: permission ?? "read-only", resume: "resume-me", env: { CLAUDE_CONFIG_DIR: tmpdir() } });
    expect(launch).not.toHaveProperty("effort");
    expect(launch).not.toHaveProperty("permission");
    expect(launch.env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    f.sink().session("native-session");
    f.sink().model("sonnet");
    f.sink().timeline.appendText("reply", "hello", { kind: "assistant" });
    f.sink().changed();
    f.sink().timeline.appendText("reply", " world", { kind: "assistant" });
    f.sink().turnEnded?.({ kind: "completed" });
    await expect(result).resolves.toEqual({ state: "completed" });
    expect(f.emit.mock.calls.map(([update]) => update)).toEqual([
      { kind: "native-session", nativeSessionId: "native-session" },
      { kind: "model", model: "sonnet" },
      { kind: "events", upsert: [{ id: "reply", kind: "assistant", text: "hello" }], remove: [] },
      { kind: "events", upsert: [{ id: "reply", kind: "assistant", text: "hello world" }], remove: [] },
    ]);
    f.sink().ended(undefined);
    await f.adapter.close();
  });

  it("refuses deleted accounts and profiles missing on disk without another lookup", async () => {
    const f = fixture({ kind: "cli", provider: "claude", accountId: "managed" });
    f.resolveCliLaunch.mockResolvedValueOnce(undefined).mockResolvedValueOnce({
      executable: process.execPath, env: { CLAUDE_CONFIG_DIR: join(tmpdir(), randomUUID()) },
    });
    const failure = { state: "failed", error: "原账号已移除或不可用，请重新登录或新建对话。" };
    await expect(f.adapter.sendTurn(turn, f.emit)).resolves.toEqual(failure);
    await expect(f.adapter.sendTurn(turn, f.emit)).resolves.toEqual(failure);
    expect(f.resolveCliLaunch.mock.calls).toEqual([["claude", "managed"], ["claude", "managed"]]);
    expect(f.connect).not.toHaveBeenCalled();
  });

  it("forwards approval, effort and explicit interruption", async () => {
    const f = fixture({ kind: "cli", provider: "claude", accountId: "system", effort: "high" }, "approve-each");
    const result = f.adapter.sendTurn(turn, f.emit);
    await vi.waitFor(() => expect(f.connection.send).toHaveBeenCalled());
    expect(f.connect.mock.calls[0][0]).toMatchObject({ dailyPolicy: "approve-each", effort: "high" });
    const prompt = { id: "approval", kind: "permission" as const, title: "Allow Bash?", options: [{ id: "deny", label: "Deny" }], allowsText: true };
    const answer = vi.fn(() => { f.sink().prompts.remove(prompt.id); });
    f.sink().prompts.add({ prompt, answer });
    f.sink().changed();
    await f.adapter.answerPrompt(prompt.id, { optionIds: ["deny"], text: "keep reading" });
    expect(answer).toHaveBeenCalledWith(["deny"], "keep reading");
    expect(f.emit).toHaveBeenCalledWith({ kind: "prompt", prompt });
    expect(f.emit).toHaveBeenLastCalledWith({ kind: "prompt", prompt: undefined });
    await f.adapter.stopTurn(turn.turnId);
    expect(f.connection.interrupt).toHaveBeenCalledOnce();
    f.sink().turnEnded?.({ kind: "interrupted" });
    await expect(result).resolves.toEqual({ state: "stopped" });
    f.sink().ended(undefined);
    await f.adapter.close();
  });

  it("waits for child close after the SDK ends and reapplies managed credential masks", async () => {
    const f = fixture({ kind: "cli", provider: "claude", accountId: "managed" });
    const result = f.adapter.sendTurn(turn, f.emit);
    await vi.waitFor(() => expect(f.connection.send).toHaveBeenCalled());
    const launch = f.connect.mock.calls[0][0];
    const child = launch.process.spawnLocal!(process.execPath, [], {
      env: { CLAUDE_CONFIG_DIR: "/ambient", CLAUDE_CODE_OAUTH_TOKEN: "restored", ANTHROPIC_API_KEY: "wrong" },
    });
    expect(f.spawnLocal.mock.calls[0][2].env).toEqual({ CLAUDE_CONFIG_DIR: tmpdir() });
    const closing = f.adapter.close();
    const closed = vi.fn();
    void closing.then(closed);
    f.sink().ended(undefined);
    await Promise.resolve();
    expect(closed).not.toHaveBeenCalled();
    child.emit("close", 0, null);
    await closing;
    await expect(result).resolves.toEqual({ state: "interrupted" });
    expect(f.adapter.isRunning()).toBe(false);
  });

  it("reports protocol failures and unexpected provider interruptions distinctly", async () => {
    const f = fixture();
    const first = f.adapter.sendTurn(turn, f.emit);
    await vi.waitFor(() => expect(f.connection.send).toHaveBeenCalledTimes(1));
    f.sink().turnEnded?.({ kind: "usage_limit", message: "Limit reached" });
    await expect(first).resolves.toEqual({ state: "failed", error: "Limit reached" });
    const second = f.adapter.sendTurn({ ...turn, turnId: "next" }, f.emit);
    await vi.waitFor(() => expect(f.connection.send).toHaveBeenCalledTimes(2));
    f.sink().ended("Agent exited");
    await expect(second).resolves.toEqual({ state: "interrupted" });
    await f.adapter.close();
  });
});
