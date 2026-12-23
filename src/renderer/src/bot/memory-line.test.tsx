// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { botChannels, type BotMessageMeta } from "../../../shared/bot-contracts";
import { BotWorkspace } from "./BotWorkspace";
import { localBotClient } from "./local-bot-client.test-support";

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value) });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("shows what a reply wrote to the Bot's notebook under it, with an undo that is offered once", async () => {
  const undone: string[] = [];
  const client = localBotClient(undefined, {
    [botChannels.memoryUndo]: (payload) => {
      const { messageId } = payload as { messageId: string };
      undone.push(messageId);
      const meta = client.repository.findMessage(messageId)!.meta as Extract<BotMessageMeta, { kind: "memory" }>;
      client.repository.updateMessageMeta(messageId, { ...meta, undone: true });
    },
  });
  client.repository.initialize(null);
  const conversationId = client.repository.snapshot().conversations[0].id;
  client.repository.appendMessage({ conversationId, sender: "bot", senderBotId: "personal-assistant", text: "好的，以后简短回答。" });
  const entry = { id: "m-1", botId: "personal-assistant", text: "用户喜欢简短的回复", source: "bot" as const, createdAt: "2026-10-31T00:00:00.000Z", updatedAt: "2026-10-31T00:00:00.000Z" };
  const line = client.repository.appendMessage({
    conversationId, sender: "system", text: "个人助手 已记住：用户喜欢简短的回复",
    meta: { kind: "memory", botId: "personal-assistant", changes: [{ op: "add", entry }] },
  }).message;
  render(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} />);

  const undo = await screen.findByRole("button", { name: "撤销" });
  expect(undo.parentElement).toHaveTextContent("个人助手 已记住：用户喜欢简短的回复");
  fireEvent.click(undo);
  await waitFor(() => expect(screen.getByText("已撤销")).toBeInTheDocument());
  expect(undone).toEqual([line.id]);
  expect(screen.queryByRole("button", { name: "撤销" })).toBeNull();
});

it("tells the user when undo left an entry alone because they changed it since", async () => {
  const client = localBotClient();
  client.repository.initialize(null);
  const conversationId = client.repository.snapshot().conversations[0].id;
  const entry = { id: "m-1", botId: "personal-assistant", text: "用户喜欢简短的回复", source: "bot" as const, createdAt: "2026-10-31T00:00:00.000Z", updatedAt: "2026-10-31T00:00:00.000Z" };
  client.repository.appendMessage({
    conversationId, sender: "system", text: "个人助手 已记住：用户喜欢简短的回复",
    meta: { kind: "memory", botId: "personal-assistant", changes: [{ op: "add", entry }], undone: true, kept: 1 },
  });
  render(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} />);
  expect(await screen.findByText("没有撤销：这条记忆你之后改过")).toBeInTheDocument();
  expect(screen.queryByText("已撤销")).toBeNull();
});
