// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { BotConversationRecord, BotRecord } from "../../../../shared/bot-contracts";
import { itemBot, itemsWorld } from "./items.test-support";
import { requestBotItem, useBotItemsPanel } from "./use-bot-items-panel";

afterEach(cleanup);

const conversation = (id: string): BotConversationRecord => ({ id, kind: "direct", name: id, memberIds: ["b1"] } as BotConversationRecord);
const members = [{ id: "b1", name: "小助手" } as BotRecord];

function Chat({ client, conversationId, bots = members }: { client: ReturnType<typeof itemsWorld>["client"]; conversationId: string; bots?: BotRecord[] }): React.JSX.Element {
  const items = useBotItemsPanel({ client, conversation: conversation(conversationId), members: bots });
  return <div>{items.toggle}{items.panel}</div>;
}

describe("useBotItemsPanel", () => {
  it("badges the toggle with what needs the user and opens the panel", async () => {
    const w = itemsWorld();
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "等你选", status: "working" }, itemBot);
    w.store.set(uid, { status: "needs_you", comment: "选哪个？" }, itemBot);
    render(<Chat client={w.client} conversationId="c1" />);
    const toggle = await screen.findByRole("button", { name: "事项（1）" });
    fireEvent.click(toggle);
    expect(await screen.findByRole("complementary", { name: "小助手 的事项" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "关闭事项面板" }));
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  it("opens an item asked for from the bell once its own conversation shows, and only once", async () => {
    const w = itemsWorld();
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "从铃铛打开", status: "working" }, itemBot);
    const view = render(<Chat client={w.client} conversationId="c2" />);
    act(() => requestBotItem({ botId: "b1", uid, conversationId: "c1" }));
    // The same Bot's other chat leaves it for the item's own.
    expect(screen.queryByRole("complementary")).toBeNull();
    view.rerender(<Chat client={w.client} conversationId="c1" />);
    expect(await screen.findByRole("heading", { name: /从铃铛打开/u })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "关闭事项面板" }));
    view.rerender(<Chat client={w.client} conversationId="c1" />);
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  it("marks what was seen when the panel is left from the toolbar or by moving to another chat", async () => {
    const w = itemsWorld();
    w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "进行中的活", status: "working" }, itemBot);
    const view = render(<StrictMode><Chat client={w.client} conversationId="c1" /></StrictMode>);
    const toggle = await screen.findByRole("button", { name: "事项" });
    fireEvent.click(toggle);
    expect(await screen.findByRole("complementary", { name: "小助手 的事项" })).toBeInTheDocument();
    await waitFor(() => expect(w.invoke).toHaveBeenCalledWith("bot-items:seen", { botId: "b1" }));
    w.invoke.mockClear();
    // The toolbar toggle closes it and marks.
    fireEvent.click(toggle);
    expect(screen.queryByRole("complementary")).toBeNull();
    expect(w.invoke).toHaveBeenCalledWith("bot-items:seen", { botId: "b1" });
    // Moving to another chat with the panel open marks the chat left.
    fireEvent.click(toggle);
    await screen.findByRole("complementary", { name: "小助手 的事项" });
    await waitFor(() => expect(w.invoke).toHaveBeenCalledWith("bot-items:list", expect.anything()));
    w.invoke.mockClear();
    view.rerender(<StrictMode><Chat client={w.client} conversationId="c9" bots={[{ id: "b2", name: "审核员" } as BotRecord]} /></StrictMode>);
    await waitFor(() => expect(w.invoke).toHaveBeenCalledWith("bot-items:seen", { botId: "b1" }));
  });
});
