// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, configure, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Count how many times Markdown is parsed; the real parser still renders.
const parses = vi.hoisted(() => ({ count: 0 }));
vi.mock("react-markdown", async (original) => {
  const actual = await original<typeof import("react-markdown")>();
  return { ...actual, default: (options: Parameters<typeof actual.default>[0]) => { parses.count += 1; return actual.default(options); } };
});

import { BotWorkspace } from "./BotWorkspace";
import { localBotClient } from "./local-bot-client.test-support";

configure({ asyncUtilTimeout: 10_000 });
beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value) });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("opens a long conversation with its latest rows, then the earlier ones, staying at the end", async () => {
  const client = localBotClient();
  client.repository.initialize(null);
  const conversationId = client.repository.snapshot().conversations[0].id;
  for (let i = 0; i < 30; i += 1) client.repository.appendMessage({ conversationId, sender: "bot", senderBotId: "personal-assistant", text: `长对话 ${i}` });
  const scrolled = vi.fn();
  Element.prototype.scrollIntoView = scrolled;
  const counts: number[] = [];
  const watch = new MutationObserver(() => {
    const count = document.querySelectorAll(".bot-markdown").length;
    if (count && counts.at(-1) !== count) counts.push(count);
  });
  watch.observe(document.body, { childList: true, subtree: true });
  render(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} />);
  // 30 replies and the conversation's welcome.
  await waitFor(() => expect(document.querySelectorAll(".bot-markdown").length).toBe(31));
  watch.disconnect();
  expect(counts[0]).toBe(12);
  expect(document.querySelector(".bot-messages")).toHaveTextContent("长对话 0");
  expect(scrolled).toHaveBeenLastCalledWith({ block: "end" });
});

it("parses each reply once: not again while typing, nor when going back to a conversation", async () => {
  const client = localBotClient();
  client.repository.initialize(null);
  const first = client.repository.snapshot().conversations[0].id;
  const second = client.repository.createBot({ name: "代码审核", avatar: "🔎", avatarKind: "emoji", responsibility: "r", environment: "本机" }).conversation.id;
  for (let i = 0; i < 10; i += 1) {
    client.repository.appendMessage({ conversationId: first, sender: "bot", senderBotId: "personal-assistant", text: `## 甲 ${i}\n\n- 第 ${i} 项` });
    client.repository.appendMessage({ conversationId: second, sender: "bot", text: `## 乙 ${i}\n\n- 第 ${i} 项` });
  }
  render(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} />);
  await waitFor(() => expect(document.querySelectorAll(".bot-markdown").length).toBe(10));
  const opened = parses.count;
  expect(opened).toBeGreaterThanOrEqual(10);

  let text = "";
  for (let i = 0; i < 20; i += 1) { text += "字"; fireEvent.change(screen.getByLabelText("消息"), { target: { value: text } }); }
  expect(parses.count).toBe(opened);

  const row = (id: string) => document.querySelector<HTMLElement>(`[data-conversation-id="${id}"]`)!;
  const open = async (id: string): Promise<void> => {
    const tag = id === first ? "甲" : "乙";
    await act(async () => { fireEvent.click(row(id)); });
    await waitFor(() => expect(document.querySelector(".bot-markdown h2")?.textContent).toContain(tag));
  };
  // Whichever conversation opened first, visit the other, then go back and forth.
  const shownFirst = document.querySelector(".bot-markdown h2")!.textContent!.includes("甲") ? first : second;
  const other = shownFirst === first ? second : first;
  await open(other);
  const both = parses.count;
  expect(both).toBeGreaterThanOrEqual(opened + 10);

  await open(shownFirst);
  await open(other);
  expect(parses.count).toBe(both);
});
