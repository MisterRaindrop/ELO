// @vitest-environment jsdom
import { writeFileSync } from "node:fs";
import { Profiler } from "react";
import { act, cleanup, configure, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BotWorkspace } from "./BotWorkspace";
import { localBotClient } from "./local-bot-client.test-support";

configure({ asyncUtilTimeout: 20_000 });
beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value) });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const N = Number(process.env.BENCH_N ?? 50);
const reply = (i: number, tag: string) => `## ${tag} 第 ${i} 轮结论\n\n- **文件** \`src/a${i}.ts\` 第 ${i} 行\n- 表格如下\n\n| 项 | 结果 |\n|---|---|\n| 测试 | 通过 |\n| 类型 | 干净 |\n\n\`\`\`ts\nconst x = ${i};\n\`\`\`\n\n段落 ${"内容很长 ".repeat(30)}`;

it.runIf(process.env.BENCH)("typing in the composer with Markdown replies", async () => {
  const client = localBotClient();
  client.repository.initialize(null);
  const conversationId = client.repository.snapshot().conversations[0].id;
  for (let i = 0; i < N; i += 1) client.repository.appendMessage({ conversationId, sender: "bot", senderBotId: "personal-assistant", text: reply(i, "A") });
  render(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} />);
  await waitFor(() => expect(document.querySelectorAll(".bot-markdown").length).toBe(N));
  const box = screen.getByLabelText("消息");
  const start = performance.now();
  let text = "";
  for (let i = 0; i < 40; i += 1) { text += "字"; fireEvent.change(box, { target: { value: text } }); }
  const ms = performance.now() - start;
  console.log(`BENCH typing 40 chars: ${ms.toFixed(0)} ms (${(ms / 40).toFixed(1)} ms/keystroke)`);
});

it.runIf(process.env.BENCH)("switching between two conversations with Markdown replies", async () => {
  const client = localBotClient();
  client.repository.initialize(null);
  const first = client.repository.snapshot().conversations[0].id;
  const second = client.repository.createBot({ name: "代码审核", avatar: "🔎", avatarKind: "emoji", responsibility: "r", environment: "本机" }).conversation.id;
  for (let i = 0; i < N; i += 1) {
    client.repository.appendMessage({ conversationId: first, sender: "bot", senderBotId: "personal-assistant", text: reply(i, "A") });
    client.repository.appendMessage({ conversationId: second, sender: "bot", text: reply(i, "B") });
  }
  let rendering = 0;
  let longest = 0;
  render(<Profiler id="bots" onRender={(_id, _phase, actual) => { rendering += actual; longest = Math.max(longest, actual); }}><BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} /></Profiler>);
  await waitFor(() => expect(document.querySelectorAll(".bot-markdown").length).toBe(N));
  const row = (id: string) => document.querySelector<HTMLElement>(`[data-conversation-id="${id}"]`)!;
  const shownFirst = document.querySelector(".bot-markdown h2")!.textContent!.includes("A") ? first : second;
  const times: number[] = [];
  const longests: number[] = [];
  for (let round = 0; round < 6; round += 1) {
    const target = round % 2 === 0 ? (shownFirst === first ? second : first) : shownFirst;
    const tag = target === second ? "B" : "A";
    rendering = 0;
    longest = 0;
    await act(async () => { fireEvent.click(row(target)); });
    await waitFor(() => expect(document.querySelector(".bot-markdown h2")?.textContent).toContain(tag));
    await waitFor(() => expect(document.querySelectorAll(".bot-markdown").length).toBe(N));
    times.push(rendering);
    longests.push(longest);
  }
  const list = (values: number[]) => values.map((t) => t.toFixed(0)).join(", ");
  console.log(`BENCH switch React render total (ms): first visits ${list(times.slice(0, 2))}; revisits ${list(times.slice(2))}`);
  console.log(`BENCH switch longest single commit (ms): first visits ${list(longests.slice(0, 2))}; revisits ${list(longests.slice(2))}`);
});

it.runIf(process.env.BENCH)("a long conversation loaded through the older pages", async () => {
  const LONG = Number(process.env.BENCH_LONG ?? 1000);
  const client = localBotClient();
  client.repository.initialize(null);
  const conversationId = client.repository.snapshot().conversations[0].id;
  for (let i = 0; i < LONG; i += 1) {
    const mine = i % 3 === 0;
    client.repository.appendMessage({ conversationId, sender: mine ? "me" : "bot", ...(mine ? {} : { senderBotId: "personal-assistant" }), text: mine ? `问题 ${i}` : reply(i, "L") });
  }
  let rendering = 0;
  render(<Profiler id="bots" onRender={(_id, _phase, actual) => { rendering += actual; }}><BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} /></Profiler>);
  await waitFor(() => expect(document.querySelectorAll(".bot-message").length).toBe(50));
  const older: number[] = [];
  const more = (): HTMLElement | null => screen.queryByRole("button", { name: "加载更早的 50 条消息" });
  while (more()) {
    const shown = document.querySelectorAll(".bot-message").length;
    rendering = 0;
    await act(async () => { fireEvent.click(more()!); });
    await waitFor(() => expect(document.querySelectorAll(".bot-message").length).toBeGreaterThan(shown));
    older.push(rendering);
  }
  // The rendered list, for timing layout and scrolling in a real browser.
  if (process.env.BENCH_DUMP) writeFileSync(process.env.BENCH_DUMP, document.querySelector(".bot-messages")!.outerHTML);
  const total = document.querySelectorAll(".bot-message").length;
  expect(total).toBeGreaterThanOrEqual(LONG);
  const box = screen.getByLabelText("消息");
  rendering = 0;
  let start = performance.now();
  let text = "";
  for (let i = 0; i < 20; i += 1) { text += "字"; fireEvent.change(box, { target: { value: text } }); }
  const typing = performance.now() - start;
  const typingRender = rendering;
  rendering = 0;
  start = performance.now();
  await act(async () => { client.repository.appendMessage({ conversationId, sender: "bot", senderBotId: "personal-assistant", text: reply(LONG, "新") }); });
  await waitFor(() => expect(document.querySelectorAll(".bot-message").length).toBe(total + 1));
  const arrival = performance.now() - start;
  console.log(`BENCH long ${LONG}: load-older page React render (ms) first ${older[0]?.toFixed(0)}, last ${older.at(-1)?.toFixed(0)}`);
  console.log(`BENCH long ${LONG}: typing 20 chars ${typing.toFixed(0)} ms wall (${(typing / 20).toFixed(1)} ms/keystroke), React ${typingRender.toFixed(0)} ms`);
  console.log(`BENCH long ${LONG}: a new reply arriving ${arrival.toFixed(0)} ms wall, React ${rendering.toFixed(0)} ms`);
});
