import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../../shared/contracts";
import type { DailyChatAdapterTurn, DailyChatAdapterUpdate, DailyChatRecord } from "../../../shared/daily-chat";
import { buildAcpArgs, decideAcpPermission } from "../../structured-chat/acp-chat";
import type { ChatSink, ConnectionLaunch } from "../../structured-chat/connection";
import { AntigravityDailyChatAdapter } from "./antigravity-adapter";
import { ACCOUNT_UNAVAILABLE } from "./native-cli-env";

const host = { id: "local" } as HostRecord;
const record: DailyChatRecord = {
  id: "chat", draftId: "draft", driver: "antigravity", title: "Chat", pinned: false,
  binding: { kind: "cli", provider: "antigravity", accountId: "system", model: "gemini-4-neon" },
  scratchCwd: tmpdir(), createdAt: "", updatedAt: "", lastReplySeq: 0, readReplySeq: 0,
};
const prior = { turnId: "old", clientMessageId: "old", attempt: 1, at: "" };
const turn: DailyChatAdapterTurn = {
  chatId: "chat", turnId: "now", clientMessageId: "now", attempt: 1, text: "Inspect",
  images: [{ name: "image.png", mimeType: "image/png", data: "AA==" }],
  attachments: [{ id: "dir", name: "src", hostPath: "/project/src", kind: "folder", category: "folder", sizeBytes: 0 }],
  history: [
    { ...prior, kind: "user", state: "accepted", text: "Prior question", attachments: [
      { id: "old", name: "notes.txt", hostPath: "/old/path", kind: "document", category: "document", sizeBytes: 25 },
    ] },
    { ...prior, kind: "assistant", state: "completed", events: [{ id: "a", kind: "assistant", text: "Prior answer" }] },
  ],
};

describe("Antigravity daily adapter", () => {
  it.each([
    [undefined, "read-only", ["acp", "--sandbox"]],
    ["approve-each", "default", ["acp"]],
    ["full", "full", ["acp", "--dangerously-skip-permissions"]],
  ] as const)("launches with the %s daily policy and preserves Neon selection", async (permission, expected, args) => {
    let sink!: ChatSink;
    const send = vi.fn(async () => {});
    const connect = vi.fn((launch: ConnectionLaunch, events: ChatSink) => {
      sink = events;
      return { ended: false, send, interrupt: vi.fn(), kill: vi.fn(), close: () => sink.ended(undefined) };
    });
    const resolveCliLaunch = vi.fn(() => ({ executable: process.execPath, env: { TMUX: "session" } }));
    const adapter = new AntigravityDailyChatAdapter({ ...record, permission }, { host, resolveCliLaunch, connect });
    const emit = vi.fn();
    const outcome = adapter.sendTurn(turn, emit);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    const [launch] = connect.mock.calls[0];
    expect(launch).toMatchObject({ model: "gemini-4-neon", permission: expected, resumeOptional: true, env: {} });
    expect(buildAcpArgs("antigravity", launch)).toEqual(args);
    expect(resolveCliLaunch).toHaveBeenCalledWith("antigravity", "system");
    expect(send).toHaveBeenCalledWith(expect.stringMatching(/Prior question.*\n.*notes.txt.*\nAssistant: Prior answer/su), turn.images);
    const answer = vi.fn(() => sink.prompts.remove("approval"));
    sink.prompts.add({ prompt: { id: "approval", title: "Run?", kind: "permission", options: [{ id: "yes", label: "Once" }] }, answer });
    sink.changed();
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ kind: "prompt", prompt: expect.objectContaining({ id: "approval" }) }));
    sink.prompts.add({ prompt: { id: "next", title: "Next?", kind: "permission", options: [] }, answer: vi.fn() });
    sink.changed();
    expect(emit).toHaveBeenLastCalledWith({ kind: "prompt", prompt: expect.objectContaining({ id: "approval" }), pendingPromptCount: 2 });
    await adapter.answerPrompt("approval", { optionIds: ["yes"] });
    expect(emit).toHaveBeenLastCalledWith({ kind: "prompt", prompt: expect.objectContaining({ id: "next" }) });
    expect(answer).toHaveBeenCalledWith(["yes"], undefined);
    sink.turnEnded?.({ kind: "completed" });
    expect(await outcome).toEqual({ state: "completed" });
    await adapter.close();
  });

  it("allows inspection but denies mutations and fetch in read-only mode", () => {
    for (const title of ["read", "read_file", "view_file", "grep", "grep_search", "glob", "find_by_name", "list_dir", "ls"]) {
      expect(decideAcpPermission({ title }, "read-only", "/scratch")).toBe("allow");
    }
    for (const kind of ["write", "edit", "delete", "move", "fetch"]) {
      expect(decideAcpPermission({ kind }, "read-only", "/scratch")).toBe("reject");
    }
  });

  it("rejects non-system accounts before resolving the process", async () => {
    const resolveCliLaunch = vi.fn();
    const adapter = new AntigravityDailyChatAdapter({
      ...record, binding: { kind: "cli", provider: "antigravity", accountId: "managed" },
    }, { host, resolveCliLaunch });
    expect(await adapter.sendTurn(turn, vi.fn())).toEqual({ state: "failed", error: ACCOUNT_UNAVAILABLE });
    expect(resolveCliLaunch).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32").each([undefined, "saved", "expired"])(
    "sends images and paths over ACP, replaying local context only for session/new (resume %s)", async (nativeSessionId) => {
      const root = await mkdtemp(join(tmpdir(), "daily-acp-"));
      const executable = join(root, "agy");
      await writeFile(executable, `#!${process.execPath}
const send = data => console.log(JSON.stringify({ jsonrpc: "2.0", ...data }));
const chunk = (sessionId, text) => send({ method: "session/update", params: { sessionId,
  update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") return send({ id, result: { protocolVersion: 1 } });
  if (method === "session/load") {
    if (params.sessionId === "expired") return send({ id, error: { code: -32602, message: "expired" } });
    chunk(params.sessionId, "REPLAYED");
    return send({ id, result: { sessionId: params.sessionId } });
  }
  if (method === "session/new") return send({ id, result: { sessionId: "fresh" } });
  if (method === "session/set_model") require("node:fs").writeFileSync("model", params.modelId);
  if (method === "session/prompt") {
    require("node:fs").appendFileSync("prompts", JSON.stringify(params.prompt) + "\\n");
    chunk(params.sessionId, "New answer");
  }
  send({ id, result: {} });
});
`, { mode: 0o700 });
      const adapter = new AntigravityDailyChatAdapter({ ...record, nativeSessionId, scratchCwd: root }, {
        host, resolveCliLaunch: () => ({ executable, env: { PATH: process.env.PATH } }),
      });
      const updates: DailyChatAdapterUpdate[] = [];
      try {
        for (const turnId of ["first", "second"]) {
          expect(await adapter.sendTurn({ ...turn, turnId }, (update) => updates.push(update))).toEqual({ state: "completed" });
        }
        expect(await readFile(join(root, "model"), "utf8")).toBe("gemini-4-neon");
        const [first, second] = (await readFile(join(root, "prompts"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
        const wire = "Inspect\n\n<elo_attachments>\n- src (folder): /project/src\n</elo_attachments>";
        expect(first).toEqual([{ type: "text", text: expect.stringContaining(wire) }, { type: "image", mimeType: "image/png", data: "AA==" }]);
        expect(first[0].text).not.toContain("/old/path");
        if (nativeSessionId === "saved") expect(first[0].text).toBe(wire);
        else expect(first[0].text).toMatch(/Prior question.*notes.txt.*Prior answer.*Inspect/su);
        expect(second[0].text).toBe(wire);
        expect(updates).toContainEqual({ kind: "native-session", nativeSessionId: nativeSessionId === "saved" ? "saved" : "fresh" });
        expect(JSON.stringify(updates)).toContain("New answer");
        expect(JSON.stringify(updates)).not.toContain("REPLAYED");
      } finally {
        await adapter.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
