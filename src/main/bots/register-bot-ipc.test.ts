import { afterEach, describe, expect, it, vi } from "vitest";
import { botChangedChannel, botChannels, type SendBotMessageInput } from "../../shared/bot-contracts";
import { CoreDatabase } from "../core/database";
import { BotRepository } from "./BotRepository";
import { registerBotIpc } from "./register-bot-ipc";

const handlers = vi.hoisted(() => new Map<string, (event: unknown, input: unknown) => unknown>());
const sendToWindow = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: sendToWindow } }] },
  ipcMain: { handle: (channel: string, handler: (event: unknown, input: unknown) => unknown) => handlers.set(channel, handler), removeHandler: (channel: string) => handlers.delete(channel) },
}));

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
  sendToWindow.mockClear();
});

function fixture(options: Parameters<typeof registerBotIpc>[1] = {}) {
  const core = new CoreDatabase(":memory:");
  cleanup.push(() => core.close());
  const bots = new BotRepository(core);
  bots.initialize(null);
  const conversationId = bots.snapshot().conversations[0].id;
  cleanup.push(registerBotIpc(bots, options));
  const mainFrame = {};
  const send = (input: unknown) => handlers.get(botChannels.sendMessage)!({ senderFrame: mainFrame, sender: { mainFrame } }, input);
  const input: SendBotMessageInput = { conversationId, clientMessageId: "client", text: "inspect logs" };
  return { bots, conversationId, send, input };
}

it("broadcasts the Bots affected by a change reported for a task thread", () => {
  let emit!: (conversationIds: string[]) => void;
  const t = fixture({ subscribeChanges: (broadcast) => { emit = broadcast; return () => undefined; } });
  const bot = t.bots.getConversation(t.conversationId)!.memberIds[0];
  const other = t.bots.createBot({ name: "Reviewer", avatar: "R", avatarKind: "monogram", responsibility: "", environment: "" });
  const group = t.bots.createGroup({ name: "Release", memberIds: [bot, other.bot.id] });
  const { thread } = t.bots.createThread(group.id, { id: "release", title: "Release checks" });
  sendToWindow.mockClear();

  emit([thread.id]);
  expect(sendToWindow).toHaveBeenCalledExactlyOnceWith(botChangedChannel, {
    conversationIds: [thread.id],
    botIds: expect.arrayContaining([bot, other.bot.id]),
  });
});

describe("Bot message IPC submission", () => {
  it("forwards validated routing and attachment fields before delivered persistence", async () => {
    const queued = { id: "queued", state: "queued" };
    const submitUserMessage = vi.fn().mockResolvedValue(queued);
    const onUserMessage = vi.fn();
    const t = fixture({ submitUserMessage, onUserMessage });
    const input = { ...t.input, deliveryMode: "parallel", targetAgentId: "antigravity", replyToExecutionId: "execution", replyToMessageId: "quote",
      attachments: [{ kind: "file", id: "notes", label: "notes", context: "context" }] };
    expect(await t.send(input)).toBe(queued);
    expect(submitUserMessage).toHaveBeenCalledWith(input);
    expect(t.bots.messages(t.conversationId).filter((message) => message.sender === "me")).toEqual([]);
    expect(onUserMessage).not.toHaveBeenCalled();
  });

  it.each([{ deliveryMode: "unknown" }, { deliveryMode: 1 }, { targetAgentId: "bad agent" }, { targetAgentId: {} }, { replyToExecutionId: 123 }])("rejects malformed routing hints: %j", (hint) => {
    const submitUserMessage = vi.fn();
    const t = fixture({ submitUserMessage });
    expect(() => t.send({ ...t.input, ...hint })).toThrow();
    expect(submitUserMessage).not.toHaveBeenCalled();
  });

  it("keeps legacy persistence and exactly-once onUserMessage when no submitter is supplied", () => {
    const onUserMessage = vi.fn();
    const t = fixture({ onUserMessage });
    const first = t.send({ ...t.input, replyToExecutionId: "execution" });
    expect(t.send(t.input)).toEqual(first);
    expect(t.bots.messages(t.conversationId).filter((message) => message.sender === "me")).toHaveLength(1);
    expect(onUserMessage).toHaveBeenCalledExactlyOnceWith(first, "execution");
  });

  it("rejects secret text before invoking the submitter", () => {
    const submitUserMessage = vi.fn();
    const t = fixture({ submitUserMessage, validateUserMessage: () => { throw new Error("secret prompt"); } });
    expect(() => t.send(t.input)).toThrow("secret prompt");
    expect(submitUserMessage).not.toHaveBeenCalled();
    expect(t.bots.messages(t.conversationId).filter((message) => message.sender === "me")).toEqual([]);
  });
});
