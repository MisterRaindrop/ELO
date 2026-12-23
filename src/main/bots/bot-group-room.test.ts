import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CoreDatabase, groupRepliesSchemaVersion } from "../core/database";
import { ExecutionStore } from "../executions/ExecutionStore";
import { BotRepository } from "./BotRepository";
import { changeGroupMembers, startGroupThread, type GroupMembershipDeps } from "./bot-group-membership";
import { postPeerAnswer } from "./bot-group-peer-answer";
import { addressedByReply, replyExcerpt, replyQuoteLine, resolveReplyTo } from "./bot-group-reply";
import { stopBotGroup, type GroupStopDeps } from "./bot-group-stop";
import { botGroupHandlers } from "./register-bot-group-ipc";
import { botChannels } from "../../shared/bot-contracts";

const draft = (name: string) => ({ name, avatar: "🤖", avatarKind: "emoji" as const, responsibility: `${name}的职责`, environment: "本机" });

function room() {
  const core = new CoreDatabase(":memory:");
  const bots = new BotRepository(core);
  const store = new ExecutionStore(core);
  const a = bots.createBot(draft("甲")).bot;
  const b = bots.createBot(draft("乙")).bot;
  const c = bots.createBot(draft("丙")).bot;
  const group = bots.createGroup({ name: "小组", memberIds: [a.id, b.id] });
  return { core, bots, store, a, b, c, group };
}

function deps(bots: BotRepository, store: ExecutionStore, overrides: Partial<Pick<GroupStopDeps, "cancel" | "haltReplies">> = {}): GroupMembershipDeps {
  return {
    bots,
    store,
    cancel: vi.fn(async (executionId: string) => { store.transition(executionId, "cancelled", {}, undefined, store.get(executionId)!.state); }),
    haltReplies: vi.fn(() => 0),
    ...overrides,
  };
}

function execution(store: ExecutionStore, conversationId: string, botId: string) {
  return store.create({ botId, conversationId, hostId: "local", target: "demo", goal: "做一件事" });
}

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("group room replies", () => {
  it("keeps a quote of a message in the same room and reads it back", () => {
    const { bots, a, group } = room();
    const said = bots.appendMessage({ conversationId: group.id, sender: "bot", senderBotId: a.id, text: "  第一行\n第二行  " }).message;
    const replyTo = resolveReplyTo(bots, group.id, said.id);
    expect(replyTo).toEqual({ messageId: said.id, sender: "bot", botId: a.id, excerpt: "第一行 第二行" });
    const reply = bots.appendMessage({ conversationId: group.id, sender: "me", text: "好的", replyTo }).message;
    expect(bots.findMessage(reply.id)?.replyTo).toEqual(replyTo);
    expect(bots.messages(group.id).at(-1)?.replyTo?.excerpt).toBe("第一行 第二行");
  });

  it("refuses a quote from another conversation", () => {
    const { bots, a, b, group } = room();
    const other = bots.createGroup({ name: "别的组", memberIds: [a.id, b.id] });
    const elsewhere = bots.appendMessage({ conversationId: other.id, sender: "me", text: "别处" }).message;
    expect(() => resolveReplyTo(bots, group.id, elsewhere.id)).toThrow("同一个对话");
  });

  it("addresses the replied member only when nobody is mentioned", () => {
    const { a, b } = room();
    const members = [a, b];
    const replying = { replyTo: { messageId: "m", sender: "bot" as const, botId: b.id, excerpt: "x" } };
    expect(addressedByReply([], replying, members).map((bot) => bot.id)).toEqual([b.id]);
    expect(addressedByReply([a], replying, members).map((bot) => bot.id)).toEqual([a.id]);
    expect(addressedByReply([], { replyTo: { messageId: "m", sender: "me", excerpt: "x" } }, members)).toEqual([]);
  });

  it("bounds the excerpt and says whose words the Bot reads", () => {
    expect(replyExcerpt("字".repeat(400))).toHaveLength(280);
    expect(replyQuoteLine({ messageId: "m", sender: "bot", botId: "b", excerpt: "先跑测试" }, () => "乙")).toBe("（回复 乙 的消息：「先跑测试」）\n");
    expect(replyQuoteLine({ messageId: "m", sender: "me", excerpt: "（无文字）" }, () => undefined, "en"))
      .toBe('(Replying to the user: "(no text)")\n');
    expect(replyQuoteLine(undefined, () => undefined)).toBe("");
  });

  it("adds the reply column to an older database and keeps its messages", () => {
    const directory = mkdtempSync(join(tmpdir(), "moshi-group-replies-"));
    directories.push(directory);
    const path = join(directory, "core.sqlite");
    const first = new CoreDatabase(path);
    const bots = new BotRepository(first);
    const a = bots.createBot(draft("甲")).bot;
    const b = bots.createBot(draft("乙")).bot;
    const group = bots.createGroup({ memberIds: [a.id, b.id] });
    bots.appendMessage({ conversationId: group.id, sender: "me", text: "升级前的消息" });
    first.db.exec(`ALTER TABLE messages DROP COLUMN reply_to_json; PRAGMA user_version = ${groupRepliesSchemaVersion - 1};`);
    first.close();
    const reopened = new CoreDatabase(path);
    try {
      const again = new BotRepository(reopened);
      expect(again.messages(group.id).map((message) => message.text)).toContain("升级前的消息");
      const said = again.messages(group.id).at(-1)!;
      const reply = again.appendMessage({ conversationId: group.id, sender: "me", text: "回复", replyTo: resolveReplyTo(again, group.id, said.id) }).message;
      expect(again.findMessage(reply.id)?.replyTo?.messageId).toBe(said.id);
    } finally {
      reopened.close();
    }
  });
});

describe("group room Stop", () => {
  it("cancels every member's work, calls off handoffs that have not started, and says so once", async () => {
    const { bots, store, a, b, group } = room();
    const first = execution(store, group.id, a.id);
    const second = execution(store, group.id, b.id);
    const source = bots.appendMessage({ conversationId: group.id, sender: "bot", senderBotId: a.id, text: "@乙 看一下" }).message;
    const { handoff } = store.insertHandoff({
      conversationId: group.id, chainId: source.id, hop: 1, visited: [a.id], fromBotId: a.id, toBotId: b.id, sourceMessageId: source.id,
      evidence: { fromBotName: "甲", toBotName: "乙", request: "看一下", result: "" }, state: "pending",
    });
    const halt = vi.fn(() => 1);
    const result = await stopBotGroup(deps(bots, store, { haltReplies: halt }), group.id);
    expect(result).toEqual({ stopped: 2, skipped: 2, failed: [] });
    expect(store.get(first.id)?.state).toBe("cancelled");
    expect(store.get(second.id)?.state).toBe("cancelled");
    expect(store.handoff(handoff.id)?.state).toBe("skipped");
    expect(halt).toHaveBeenCalledWith([group.id], undefined);
    expect(bots.messages(group.id).at(-1)?.text).toMatch(/^已停止群里的工作：2 项工作，1 个还没开始的接力，1 条正在写的回复不再接力。$/u);
  });

  it("calls off a handoff running on an execution before cancelling it, so its end starts no lead summary", async () => {
    const { bots, store, a, b, group } = room();
    const work = execution(store, group.id, b.id);
    const source = bots.appendMessage({ conversationId: group.id, sender: "bot", senderBotId: a.id, text: "@乙 改一下" }).message;
    const { handoff } = store.insertHandoff({
      conversationId: group.id, chainId: source.id, hop: 1, visited: [a.id], fromBotId: a.id, toBotId: b.id, sourceMessageId: source.id,
      evidence: { fromBotName: "甲", toBotName: "乙", request: "改一下", result: "" }, state: "pending",
    });
    store.updateHandoff(handoff.id, ["pending"], { state: "dispatched", executionId: work.id });
    const states: string[] = [];
    const result = await stopBotGroup(deps(bots, store, { cancel: async (id) => {
      states.push(store.handoff(handoff.id)!.state);
      store.transition(id, "cancelled", {}, undefined, "queued");
    } }), group.id);
    expect(states).toEqual(["skipped"]);
    expect(result).toMatchObject({ stopped: 1, skipped: 0 });
  });

  it("stops one member only", async () => {
    const { bots, store, a, b, group } = room();
    const mine = execution(store, group.id, a.id);
    const theirs = execution(store, group.id, b.id);
    const result = await stopBotGroup(deps(bots, store), group.id, a.id);
    expect(result.stopped).toBe(1);
    expect(store.get(mine.id)?.state).toBe("cancelled");
    expect(store.get(theirs.id)?.state).toBe("queued");
    expect(bots.messages(group.id).at(-1)?.text).toContain("已停止甲的工作");
  });

  it("reports an execution that would not stop and keeps going", async () => {
    const { bots, store, a, b, group } = room();
    const stuck = execution(store, group.id, a.id);
    execution(store, group.id, b.id);
    const cancel = vi.fn(async (id: string) => {
      if (id === stuck.id) throw new Error("连不上主机");
      store.transition(id, "cancelled", {}, undefined, "queued");
    });
    const result = await stopBotGroup(deps(bots, store, { cancel }), group.id);
    expect(result.stopped).toBe(1);
    expect(result.failed).toEqual([{ executionId: stuck.id, message: "连不上主机" }]);
  });

  it("refuses a direct chat", async () => {
    const { bots, store, a } = room();
    const direct = bots.openDirect(a.id);
    await expect(stopBotGroup(deps(bots, store), direct.id)).rejects.toThrow("只有群聊");
  });

  it("is reached over IPC", async () => {
    const { bots, store, a, group } = room();
    execution(store, group.id, a.id);
    const handlers = botGroupHandlers(deps(bots, store));
    await expect(handlers[botChannels.groupStop]({ conversationId: group.id })).resolves.toMatchObject({ stopped: 1 });
    expect(() => handlers[botChannels.groupStop]({})).toThrow("无效的 ID");
  });
});

describe("group members and threads", () => {
  it("adds and removes members, stops a leaving member's work, and hands the lead back", async () => {
    const { bots, store, a, b, c, group } = room();
    bots.setLead(group.id, b.id, "full");
    const work = execution(store, group.id, b.id);
    const saved = await changeGroupMembers(deps(bots, store), { conversationId: group.id, memberIds: [a.id, c.id] });
    expect(saved.memberIds).toEqual([a.id, c.id]);
    expect(saved.leadBotId).toBeUndefined();
    expect(store.get(work.id)?.state).toBe("cancelled");
    expect(bots.messages(group.id).at(-1)?.text).toBe("丙 加入了群聊；乙 已移出群聊，进行中的工作已停止；主管回到你自己。");
  });

  it("chooses a lead among the members and refuses one outside them", async () => {
    const { bots, store, a, b, c, group } = room();
    const saved = await changeGroupMembers(deps(bots, store), { conversationId: group.id, memberIds: [a.id, b.id, c.id], leadBotId: c.id, leadLevel: "auto" });
    expect(saved.leadBotId).toBe(c.id);
    expect(saved.leadLevel).toBe("auto");
    await expect(changeGroupMembers(deps(bots, store), { conversationId: group.id, memberIds: [a.id, b.id], leadBotId: c.id })).rejects.toThrow("主管必须是群聊成员");
    await expect(changeGroupMembers(deps(bots, store), { conversationId: group.id, memberIds: [a.id] })).rejects.toThrow("至少需要两个");
  });

  it("starts a fresh thread with the same members, lead and workspace but no history", () => {
    const { bots, a, b, group } = room();
    bots.setLead(group.id, a.id, "auto");
    bots.setConversationOptions(group.id, { workspace: { kind: "project", hostId: "core-local", path: "/tmp/demo" } });
    bots.appendMessage({ conversationId: group.id, sender: "me", text: "旧话题" });
    const fresh = startGroupThread(bots, group.id);
    expect(fresh.id).not.toBe(group.id);
    expect(fresh.memberIds).toEqual([a.id, b.id]);
    expect(fresh.leadBotId).toBe(a.id);
    expect(fresh.workspace?.path).toBe("/tmp/demo");
    expect(bots.messages(fresh.id).map((message) => message.text).join("\n")).not.toContain("旧话题");
  });
});

describe("peer answers", () => {
  it("posts one line saying who answered whom, linked to the request", () => {
    const { bots, store, a, b, group } = room();
    const source = bots.appendMessage({ conversationId: group.id, sender: "bot", senderBotId: a.id, text: "@乙 查一下日志" }).message;
    const { handoff } = store.insertHandoff({
      conversationId: group.id, chainId: source.id, hop: 1, visited: [a.id], fromBotId: a.id, toBotId: b.id, sourceMessageId: source.id,
      evidence: { fromBotName: "甲", toBotName: "乙", request: "查一下日志", result: "" }, state: "dispatched",
    });
    const done = store.updateHandoff(handoff.id, ["dispatched"], { state: "completed", result: "日志里有两次超时" })!;
    postPeerAnswer(bots, done);
    postPeerAnswer(bots, done);
    const lines = bots.messages(group.id).filter((message) => message.meta?.kind === "peer_answer");
    expect(lines).toHaveLength(1);
    expect(lines[0].text).toBe("乙 回复了 甲：日志里有两次超时");
    expect(lines[0].meta).toEqual({ kind: "peer_answer", handoffId: handoff.id, answererBotId: b.id, askerBotId: a.id, requestMessageId: source.id });
  });
});
