// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatFeed, ChatSnapshot } from "./chat-feed";
import { StructuredChatFeed } from "./structured-chat-feed";
import { ipcChannels } from "../../../shared/contracts";
import { chatSettings, setChatSettings } from "./chat-settings";
import { ChatView } from "./ChatView";
import { ChatDraft } from "./chat-draft";
import { MCP_APP_MIME_TYPE, MCP_APP_SANDBOX_ATTR } from "../../../shared/mcp-apps";
import { formatSnapShotForPrompt, type CapturedWindowSnapShot } from "../../../shared/window-snapshots";

afterEach(cleanup);

const base: ChatSnapshot = { agent: "claude", status: "idle", events: [], hasEarlier: false };

function fakeFeed(initial: Partial<ChatSnapshot> = {}) {
  let listener: ((snapshot: ChatSnapshot) => void) | undefined;
  let current: ChatSnapshot = { ...base, ...initial };
  const unsubscribe = vi.fn(() => { listener = undefined; });
  const feed = {
    subscribe: vi.fn((next: (snapshot: ChatSnapshot) => void) => { listener = next; next(current); return unsubscribe; }),
    loadEarlier: vi.fn(async () => undefined),
    send: vi.fn(async () => undefined),
    answer: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    dispose: vi.fn(),
  } satisfies ChatFeed;
  return {
    feed, unsubscribe,
    push: (next: Partial<ChatSnapshot>) => act(() => { current = { ...current, ...next }; listener?.(current); }),
  };
}

describe("ChatView", () => {
  it("opens the patch on its own reply and independently applies all three activity preferences", () => {
    const initial = chatSettings();
    try {
      const { feed } = fakeFeed({ events: [
        { id: "reply", kind: "assistant", text: "Finished" },
        { id: "activity", kind: "notice", text: "", turnActivity: {
          edits: [{ path: "parser.ts", patch: "@@ -1 +1 @@\n-old\n+new", added: 1, removed: 1 }],
          pullRequests: ["https://example.test/team/proj/pull/7"], checks: [{ name: "lint", state: "success" }],
        } },
      ] });
      render(<ChatView feed={feed} language="zh-CN" />);
      const review = screen.getByText(/审本轮 Diff/u);
      fireEvent.click(review);
      expect(screen.getByLabelText("Diff · parser.ts").textContent).toContain("+new");
      expect(screen.getByRole("button", { name: /PR #7/u })).toBeTruthy();
      expect(screen.getByText("lint")).toBeTruthy();
      act(() => setChatSettings({ ...initial, showTurnDiffSummary: false }));
      expect(screen.queryByText(/审本轮 Diff/u)).toBeNull();
      expect(screen.getByText("lint")).toBeTruthy();
      act(() => setChatSettings({ ...initial, showOpenedPullRequests: false }));
      expect(screen.queryByRole("button", { name: /PR #7/u })).toBeNull();
      expect(screen.getByText(/审本轮 Diff/u)).toBeTruthy();
      act(() => setChatSettings({ ...initial, showCiResultLines: false }));
      expect(screen.queryByText("lint")).toBeNull();
      expect(screen.getByRole("button", { name: /PR #7/u })).toBeTruthy();
    } finally { act(() => setChatSettings(initial)); }
  });

  it("shows the conversation: Markdown turns, a tool call as one line that opens to its input and paired result, reasoning folded", () => {
    const { feed } = fakeFeed({ events: [
      { id: "u", kind: "user", text: "看看 **构建**" },
      { id: "t", kind: "tool", name: "Bash", text: '{"command":"make test","description":"run tests"}', callID: "c1" },
      { id: "r", kind: "result", text: "2 tests failed", callID: "c1", failed: true },
      { id: "k", kind: "thinking", text: "Maybe the cache." },
      { id: "a", kind: "assistant", text: "有 2 个测试没过：\n\n- `a.test`" },
    ] });
    const { container } = render(<ChatView feed={feed} language="zh-CN" />);
    expect(container.querySelector(".chat-row--user strong")?.textContent).toBe("构建");
    expect(container.querySelector(".chat-row--assistant li code")?.textContent).toBe("a.test");
    const line = screen.getByRole("button", { name: /运行\s*make test/u });
    expect(line.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("2 tests failed")).toBeNull();
    expect(within(line).getByText("失败")).toBeTruthy();
    fireEvent.click(line);
    expect(screen.getByText("make test", { selector: "pre" })).toBeTruthy();
    expect(screen.getByText("2 tests failed", { selector: "pre" })).toBeTruthy();
    // The result is the call's, not a row of its own.
    expect(container.querySelectorAll(".chat-row--line")).toHaveLength(2);
    const thinking = screen.getByRole("button", { name: /思考过程/u });
    expect(screen.queryByText("Maybe the cache.")).toBeNull();
    fireEvent.click(thinking);
    expect(screen.getByText("Maybe the cache.")).toBeTruthy();
  });

  it("sends on ⏎ like the Bot's message box, keeps ⇧⏎ and an input method's ⏎ in the text, and clears what was sent", async () => {
    const { feed } = fakeFeed();
    render(<ChatView feed={feed} language="zh-CN" />);
    const box = screen.getByRole("textbox", { name: "给 Claude Code 发消息" });
    fireEvent.change(box, { target: { value: "第一行" } });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    fireEvent.keyDown(box, { key: "Enter", isComposing: true });
    expect(feed.send).not.toHaveBeenCalled();
    fireEvent.keyDown(box, { key: "Enter" });
    expect(feed.send).toHaveBeenCalledWith("第一行", []);
    await waitFor(() => expect((box as HTMLTextAreaElement).value).toBe(""));
  });

  it("keeps what could not be sent and says why", async () => {
    const { feed } = fakeFeed();
    feed.send.mockRejectedValueOnce(new Error("Agent 状态已变化"));
    render(<ChatView feed={feed} language="zh-CN" />);
    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "留着" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Agent 状态已变化");
    expect((box as HTMLTextAreaElement).value).toBe("留着");
  });

  it("accepts the next draft and pasted image before acknowledging the previous message", async () => {
    const { feed } = fakeFeed();
    let accept!: () => void;
    feed.send.mockImplementationOnce(() => new Promise<undefined>((resolve) => { accept = () => resolve(undefined); }));
    const view = render(<ChatView feed={feed} language="zh-CN" />);
    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "跑测试" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(box).toHaveValue("");
    fireEvent.change(box, { target: { value: "先别提交" } });
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:next");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    try {
      fireEvent.paste(box, { clipboardData: { files: [new File(["b"], "next.png", { type: "image/png" })] } });
      await screen.findByAltText("next.png");
      await act(async () => accept());
      expect(box).toHaveValue("先别提交");
      expect(screen.getByAltText("next.png")).toBeTruthy();
      fireEvent.keyDown(box, { key: "Enter" });
      await waitFor(() => expect(feed.send).toHaveBeenLastCalledWith("先别提交", [{ name: "next.png", mimeType: "image/png", data: "Yg==" }]));
    } finally { view.unmount(); create.mockRestore(); revoke.mockRestore(); }
  });

  it("sends a pasted screenshot with its original text when Enter is pressed before the file is read", async () => {
    const { feed } = fakeFeed();
    const readFile = FileReader.prototype.readAsDataURL;
    let finishRead!: () => void;
    const read = vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(function (this: FileReader, file: Blob) {
      finishRead = () => readFile.call(this, file);
    });
    const preview = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:quick-paste");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    try {
      render(<ChatView feed={feed} language="zh-CN" />);
      const box = screen.getByRole("textbox");
      fireEvent.change(box, { target: { value: "看这张图" } });
      fireEvent.paste(box, { clipboardData: { files: [new File(["a"], "actual.png", { type: "image/png" })] } });
      fireEvent.keyDown(box, { key: "Enter" });
      fireEvent.change(box, { target: { value: "下一条" } });
      finishRead();
      await waitFor(() => expect(feed.send).toHaveBeenCalledWith("看这张图", [{ name: "actual.png", mimeType: "image/png", data: "YQ==" }]));
      expect(feed.send).toHaveBeenCalledTimes(1);
      expect(box).toHaveValue("下一条");
      expect(screen.queryByAltText("actual.png")).toBeNull();
    } finally { read.mockRestore(); preview.mockRestore(); revoke.mockRestore(); }
  });

  it("keeps a just-pasted image in its own chat when the user immediately switches chats", async () => {
    const { feed } = fakeFeed();
    const original = { ...feed, draftKey: "structured:paste-before-switch" };
    const preview = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:switch");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    try {
      const first = render(<ChatView feed={original} language="zh-CN" />);
      fireEvent.paste(screen.getByRole("textbox"), { clipboardData: { files: [new File(["a"], "switch.png", { type: "image/png" })] } });
      first.unmount();
      const other = render(<ChatView feed={{ ...feed, draftKey: "structured:other-paste-chat" }} language="zh-CN" />);
      expect(screen.queryByAltText("switch.png")).toBeNull();
      other.unmount();
      render(<ChatView feed={original} language="zh-CN" />);
      expect(await screen.findByAltText("switch.png")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await waitFor(() => expect(feed.send).toHaveBeenCalledWith("", [{ name: "switch.png", mimeType: "image/png", data: "YQ==" }]));
    } finally { preview.mockRestore(); revoke.mockRestore(); }
  });

  it("recovers unsent text after recreating a feed and isolates conversations", async () => {
    const key = "structured:test-reopen";
    const saved = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      setItem: (id: string, value: string) => saved.set(id, value),
      getItem: (id: string) => saved.get(id) ?? null,
      removeItem: (id: string) => saved.delete(id),
    });
    const view = render(<ChatView feed={{ ...fakeFeed().feed, draftKey: key }} language="zh-CN" />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "明天继续" } });
    expect(new ChatDraft(key).getSnapshot().text).toBe("明天继续");
    view.unmount();
    await act(async () => {});
    const another = render(<ChatView feed={{ ...fakeFeed().feed, draftKey: "structured:other" }} language="zh-CN" />);
    expect(screen.getByRole("textbox")).toHaveValue("");
    another.unmount();
    const { feed } = fakeFeed();
    render(<ChatView feed={{ ...feed, draftKey: key }} language="zh-CN" />);
    expect(screen.getByRole("textbox")).toHaveValue("明天继续");
    expect(feed.send).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "" } });
    expect(saved.size).toBe(0);
    vi.unstubAllGlobals();
  });

  it("retries only the failed delivery without replacing a newer draft", async () => {
    const { feed } = fakeFeed();
    let fail!: (reason: Error) => void;
    feed.send.mockImplementationOnce(() => new Promise<undefined>((_, reject) => { fail = reject; }));
    render(<ChatView feed={feed} language="zh-CN" />);
    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "A" } });
    fireEvent.keyDown(box, { key: "Enter" });
    fireEvent.change(box, { target: { value: "B" } });
    await act(async () => fail(new Error("离线")));
    expect(box).toHaveValue("B");
    fireEvent.click(screen.getByRole("button", { name: "重试上一条" }));
    await waitFor(() => expect(feed.send).toHaveBeenCalledTimes(2));
    expect(feed.send).toHaveBeenLastCalledWith("A", []);
    expect(box).toHaveValue("B");
  });

  it("keeps an image-only failed delivery after its tab closes", async () => {
    const key = "structured:image-delivery";
    const first = fakeFeed().feed;
    let reject!: (reason: Error) => void;
    first.send.mockImplementationOnce(() => new Promise<undefined>((_, fail) => { reject = fail; }));
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:held");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    try {
      const view = render(<ChatView feed={{ ...first, draftKey: key }} language="zh-CN" />);
      fireEvent.paste(screen.getByRole("textbox"), { clipboardData: { files: [new File(["a"], "a.png", { type: "image/png" })] } });
      await screen.findByAltText("a.png");
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      view.unmount();
      await waitFor(() => expect(first.send).toHaveBeenCalledOnce());
      await act(async () => reject(new Error("断开连接")));
      const second = fakeFeed().feed;
      render(<ChatView feed={{ ...second, draftKey: key }} language="zh-CN" />);
      expect(screen.getByRole("alert")).toHaveTextContent("断开连接");
      expect(screen.getByText("a.png")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "重试上一条" }));
      await waitFor(() => expect(second.send).toHaveBeenCalledWith("", [{ data: "YQ==", mimeType: "image/png", name: "a.png" }]));
    } finally { create.mockRestore(); revoke.mockRestore(); }
  });

  it("renders supplied composer controls before the send controls and shows status and errors in place of the shortcut", async () => {
    const { feed, push } = fakeFeed();
    feed.send.mockRejectedValueOnce(new Error("Delivery failed"));
    const { rerender } = render(<ChatView feed={feed} language="en" />);
    expect(screen.getByText("⏎ send · ⇧⏎ new line")).toBeInTheDocument();

    rerender(<ChatView feed={feed} language="en" composerControls={<button type="button">Choose model</button>} />);
    const bar = screen.getByRole("button", { name: "Choose model" }).closest<HTMLElement>(".chat-composer__bar")!;
    expect(within(bar).getAllByRole("button").map((button) => button.getAttribute("aria-label") ?? button.textContent)).toEqual(["Attachments and tools", "Choose model", "Send"]);
    expect(within(bar).queryByText("⏎ send · ⇧⏎ new line")).not.toBeInTheDocument();

    push({ status: "working", cannotSend: "Wait for this turn" });
    expect(within(bar).getByText("Wait for this turn")).toBeInTheDocument();
    expect(within(bar).getByRole("button", { name: "Choose model" }).nextElementSibling).toBe(within(bar).getByRole("button", { name: "Stop" }));
    push({ status: "idle", cannotSend: undefined });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Hello" } });
    fireEvent.click(within(bar).getByRole("button", { name: "Send" }));
    expect(await within(bar).findByRole("alert")).toHaveTextContent("Delivery failed");
  });

  it("offers Stop while a turn runs and holds the send with the reason; an Agent it can only read turns the box off", () => {
    const { feed, push } = fakeFeed({ status: "working", cannotSend: "Agent 正在工作。等这一轮结束再发，或者先停止它。" });
    render(<ChatView feed={feed} language="zh-CN" />);
    expect(screen.getByRole("status").textContent).toContain("正在工作");
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "下一条" } });
    expect(box.disabled).toBe(false);
    expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/等这一轮结束再发/u)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    expect(feed.stop).toHaveBeenCalledOnce();
    push({ status: "idle", cannotSend: "这个 Agent 启动时还没有 ELO Hooks：聊天里只能看记录，消息请在终端里输入。" });
    expect(box.disabled).toBe(true);
    expect(box.placeholder).toContain("ELO Hooks");
    expect(screen.queryByRole("button", { name: "停止" })).toBeNull();
  });

  it("answers a question with Submit, a permission at once, and sends a prompt only the terminal can answer there", async () => {
    const onOpenTerminal = vi.fn();
    const { feed, push } = fakeFeed({ status: "waiting", prompt: {
      id: "q1", kind: "question", title: "先做哪个？", options: [{ id: "1", label: "修复" }, { id: "2", label: "测试" }],
    } });
    render(<ChatView feed={feed} language="zh-CN" onOpenTerminal={onOpenTerminal} />);
    const submit = screen.getByRole("button", { name: "提交" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: "测试" }));
    fireEvent.click(submit);
    expect(feed.answer).toHaveBeenCalledWith("q1", ["2"]);
    push({ prompt: { id: "p1", kind: "permission", title: "Agent 请求使用 Bash", detail: "rm -rf build",
      options: [{ id: "approve", label: "允许", recommended: true }, { id: "deny", label: "拒绝" }] } });
    fireEvent.click(await screen.findByRole("button", { name: "拒绝" }));
    expect(feed.answer).toHaveBeenLastCalledWith("p1", ["deny"]);
    push({ prompt: { id: "p2", kind: "permission", title: "这个提示 ELO 不能代为回答，请在终端里处理。", detail: "(y/n)", options: [] } });
    fireEvent.click(await screen.findByRole("button", { name: "切到终端" }));
    expect(onOpenTerminal).toHaveBeenCalledOnce();
  });

  it("loads earlier messages when the feed has them, and reads only while shown", async () => {
    const { feed, unsubscribe } = fakeFeed({ hasEarlier: true, events: [{ id: "a", kind: "assistant", text: "最新" }] });
    const view = render(<ChatView feed={feed} language="zh-CN" />);
    fireEvent.click(screen.getByRole("button", { name: "加载更早的消息" }));
    await waitFor(() => expect(feed.loadEarlier).toHaveBeenCalledOnce());
    view.rerender(<ChatView feed={feed} language="zh-CN" visible={false} />);
    expect(unsubscribe).toHaveBeenCalledOnce();
    view.rerender(<ChatView feed={feed} language="zh-CN" visible />);
    expect(feed.subscribe).toHaveBeenCalledTimes(2);
  });

  it("pauses the working elapsed timer while hidden and catches up from its start time when shown", () => {
    vi.useFakeTimers();
    try {
      const { feed } = fakeFeed({ status: "working", events: [{ id: "start", kind: "assistant", text: "working" }] });
      const view = render(<ChatView feed={feed} language="en" visible />);
      act(() => { vi.advanceTimersByTime(1_000); });
      expect(screen.getByText("1s")).toBeInTheDocument();

      view.rerender(<ChatView feed={feed} language="en" visible={false} />);
      act(() => { vi.advanceTimersByTime(5_000); });
      expect(screen.getByText("1s")).toBeInTheDocument();

      view.rerender(<ChatView feed={feed} language="en" visible />);
      expect(screen.getByText("6s")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("paints the latest working token once per frame and presents an intervening prompt immediately", () => {
    const callbacks = new Map<number, FrameRequestCallback>();
    let nextId = 0;
    const frame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      callbacks.set(++nextId, callback);
      return nextId;
    });
    const cancel = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => { callbacks.delete(id); });
    try {
      const events = (text: string) => [{ id: "reply", kind: "assistant" as const, text }];
      const { feed, push } = fakeFeed({ status: "working", events: events("start") });
      const view = render(<ChatView feed={feed} language="en" />);
      push({ events: events("one") });
      push({ events: events("two") });
      expect(callbacks.size).toBe(1);
      expect(screen.getByText("start")).toBeInTheDocument();
      act(() => callbacks.get(nextId)!(0));
      callbacks.clear();
      expect(screen.getByText("two")).toBeInTheDocument();
      push({ events: events("three") });
      push({ status: "waiting", prompt: { id: "q", kind: "permission", title: "Approve now?", options: [] } });
      expect(callbacks.size).toBe(0);
      expect(screen.getByText("three")).toBeInTheDocument();
      expect(screen.getByText("Approve now?")).toBeInTheDocument();
      push({ status: "working", prompt: undefined });
      push({ events: events("detached") });
      view.unmount();
      expect(callbacks.size).toBe(0);
    } finally {
      frame.mockRestore();
      cancel.mockRestore();
    }
  });

  it("shows the newest rows and keeps older loaded ones a click away", () => {
    const events = Array.from({ length: 160 }, (_, index) => ({ id: `m${index}`, kind: "assistant" as const, text: `第 ${index} 条` }));
    const { feed } = fakeFeed({ events });
    const { container } = render(<ChatView feed={feed} language="zh-CN" />);
    const scroll = container.querySelector<HTMLElement>(".chat-view__scroll")!;
    expect(scroll.querySelector('[data-row="m159"]')).toBeTruthy();
    Object.defineProperties(scroll, { clientHeight: { value: 480 }, scrollHeight: { value: 14400 } });
    fireEvent.scroll(scroll);
    expect(container.querySelector(".chat-row--assistant")?.textContent).toBe("第 10 条");
    fireEvent.click(screen.getByRole("button", { name: "加载更早的消息" }));
    expect(container.querySelector(".chat-row--assistant")?.textContent).toBe("第 0 条");
    expect(screen.queryByRole("button", { name: "加载更早的消息" })).toBeNull();
    expect(feed.loadEarlier).not.toHaveBeenCalled();
  });

  it("freezes the measured middle window while hidden, including late zero-height scroll events", () => {
    const events = Array.from({ length: 1500 }, (_, i) => ({ id: `m${i}`, kind: "notice" as const, text: `Line ${i}` }));
    const { feed, unsubscribe } = fakeFeed({ events });
    const { container, rerender } = render(<ChatView feed={feed} language="en" />);
    const scroll = container.querySelector<HTMLElement>(".chat-view__scroll")!;
    let height = 768;
    const measure = vi.fn(() => height);
    Object.defineProperties(scroll, { clientHeight: { get: measure }, scrollHeight: { value: 14400 } });
    scroll.scrollTop = 4800;
    fireEvent.scroll(scroll);
    const rows = () => [...scroll.querySelectorAll<HTMLElement>("[data-row]")];
    const measured = rows();
    expect(measured).toHaveLength(24);
    expect(measured[0].dataset.row).toBe("m1392");
    height = 0;
    measure.mockClear();
    rerender(<ChatView feed={feed} language="en" visible={false} />);
    fireEvent.scroll(scroll);
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(measure).not.toHaveBeenCalled();
    expect(rows()).toEqual(measured);
    rerender(<ChatView feed={feed} language="en" />);
    expect(rows()).toEqual(measured);
    height = 384;
    fireEvent.scroll(scroll);
    expect(rows()).toHaveLength(20);
    expect(rows()[0]).toBe(measured[0]);
  });

  it("keeps the reader on the same row when a full page is prepended to a virtual list", () => {
    const events = Array.from({ length: 300 }, (_, i) => ({ id: `m${i}`, kind: "notice" as const, text: `Line ${i}` }));
    const { feed } = fakeFeed({ events });
    const { container } = render(<ChatView feed={feed} language="zh-CN" />);
    const scroll = container.querySelector<HTMLElement>(".chat-view__scroll")!;
    Object.defineProperties(scroll, { clientHeight: { value: 480 }, scrollHeight: { value: 14400 } });
    const top = vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
      const spacer = this.parentElement?.querySelector<HTMLElement>(".chat-view__virtual-spacer");
      return spacer && (spacer.compareDocumentPosition(this) & Node.DOCUMENT_POSITION_FOLLOWING)
        ? parseFloat(spacer.style.height) + Array.from(this.parentElement!.querySelectorAll("[data-row]")).indexOf(this) * 96
        : 0;
    });
    try {
      fireEvent.scroll(scroll);
      expect(scroll.querySelector('[data-row="m150"]')).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "加载更早的消息" }));
      expect(scroll.scrollTop).toBe(150 * 96);
      expect(scroll.querySelector('[data-row="m150"]')).toBeTruthy();
      expect(scroll.querySelectorAll("[data-row]").length).toBeLessThan(40);
    } finally {
      top.mockRestore();
    }
  });

  it("re-pins to the bottom synchronously when virtual row heights settle and ignores stale programmatic scroll events", () => {
    const events = Array.from({ length: 100 }, (_, i) => ({ id: `v${i}`, kind: "assistant" as const, text: `Row ${i}` }));
    const { feed } = fakeFeed({ events });
    const cachedFeed = { ...feed, getSnapshot: () => ({ agent: "claude", status: "idle" as const, events, hasEarlier: false }) };
    let height = 10_000;
    const clientHeight = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("chat-view__scroll") ? 500 : 0;
    });
    const scrollHeight = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("chat-view__scroll") ? height : 0;
    });
    const offsetHeight = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.dataset.row ? 220 : 0;
    });
    try {
      const { container } = render(<ChatView feed={cachedFeed} language="zh-CN" />);
      const scroll = container.querySelector<HTMLElement>(".chat-view__scroll")!;
      // Synchronously landed at the bottom on initial mount without waiting for ResizeObserver.
      expect(scroll.scrollTop).toBe(10_000);
      // Simulate content growing before the browser delivers the queued scroll event from our bottom pin.
      height = 12_000;
      fireEvent.scroll(scroll);
      expect(scroll.scrollTop).toBe(12_000);
      expect(screen.queryByRole("button", { name: /回到最新/ })).toBeNull();
      // A real user scroll upward still detaches and shows the jump-to-latest button.
      scroll.scrollTop = 4_000;
      fireEvent.scroll(scroll);
      expect(screen.getByRole("button", { name: /回到最新/ })).toBeTruthy();
    } finally {
      clientHeight.mockRestore();
      scrollHeight.mockRestore();
      offsetHeight.mockRestore();
    }
  });

  it("takes pasted images into the message and sends them with it", async () => {
    const { feed } = fakeFeed();
    const created = vi.fn(() => "blob:preview");
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: created, revokeObjectURL: vi.fn() }));
    render(<ChatView feed={feed} language="zh-CN" />);
    const box = screen.getByRole("textbox");
    const image = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "shot.png", { type: "image/png" });
    fireEvent.paste(box, { clipboardData: { files: [image], getData: () => "" } });
    expect(await screen.findByRole("img", { name: "shot.png" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(feed.send).toHaveBeenCalledWith("", [{ name: "shot.png", mimeType: "image/png", data: "iVBORw==" }]));
    vi.unstubAllGlobals();
  });

  it("accepts up to 30 pasted images with a count indicator and rejects the 31st", async () => {
    const { feed } = fakeFeed();
    let counter = 0;
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: vi.fn(() => `blob:chat-img-${++counter}`), revokeObjectURL: vi.fn() }));
    try {
      render(<ChatView feed={feed} language="zh-CN" />);
      const box = screen.getByRole("textbox");
      const makeImage = (name: string) => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, { type: "image/png" });

      fireEvent.paste(box, {
        clipboardData: {
          files: Array.from({ length: 30 }, (_, index) => makeImage(`shot-${index}.png`)),
          getData: () => "",
        },
      });
      await waitFor(() => expect(screen.getAllByRole("button", { name: "移去图片" })).toHaveLength(30));
      expect(screen.getByText("30 / 30 张图片")).toBeTruthy();
      expect(screen.queryByRole("alert")).toBeNull();

      fireEvent.paste(box, { clipboardData: { files: [makeImage("overflow.png")], getData: () => "" } });
      expect((await screen.findByRole("alert")).textContent).toBe("一次最多 30 张图片");
      expect(screen.getAllByRole("button", { name: "移去图片" })).toHaveLength(30);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("handles concurrent overflow pastes cleanly under StrictMode without duplicate preview revocation", async () => {
    const { feed } = fakeFeed();
    let counter = 0;
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:strict-img-${++counter}`);
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    try {
      const view = render(<StrictMode><ChatView feed={feed} language="zh-CN" /></StrictMode>);
      const box = screen.getByRole("textbox");
      const makeImage = (name: string) => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, { type: "image/png" });

      // Two 20-image pastes exceed the 30-image limit. Only accepted images own preview URLs.
      fireEvent.paste(box, {
        clipboardData: { files: Array.from({ length: 20 }, (_, i) => makeImage(`a-${i}.png`)), getData: () => "" },
      });
      fireEvent.paste(box, {
        clipboardData: { files: Array.from({ length: 20 }, (_, i) => makeImage(`b-${i}.png`)), getData: () => "" },
      });

      await waitFor(() => expect(screen.getAllByRole("button", { name: "移去图片" })).toHaveLength(30));
      expect((await screen.findByRole("alert")).textContent).toBe("一次最多 30 张图片");
      expect(createObjectURL).toHaveBeenCalledTimes(30);
      expect(revokeObjectURL).not.toHaveBeenCalled();
      view.unmount();
      await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledTimes(30));
      expect(new Set(revokeObjectURL.mock.calls.map(([url]) => url)).size).toBe(30);
    } finally {
      createObjectURL.mockRestore();
      revokeObjectURL.mockRestore();
    }
  });

  it("says why there is nothing to show", () => {
    const { feed } = fakeFeed({ status: "unavailable", reason: "此会话暂未识别到运行中的 Agent。" });
    render(<ChatView feed={feed} language="zh-CN" />);
    expect(screen.getByText("无法显示聊天")).toBeTruthy();
    expect(screen.getByText("此会话暂未识别到运行中的 Agent。")).toBeTruthy();
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).disabled).toBe(true);
  });

  it("takes a message in a stopped chat that resumes, and not in one that cannot", async () => {
    const { feed, push } = fakeFeed({ status: "stopped", reason: "已停止，发消息会接着这段对话继续", resumable: true,
      events: [{ id: "u", kind: "user", text: "hi" }] });
    render(<ChatView feed={feed} language="zh-CN" />);
    const box = screen.getByRole("textbox", { name: /给 Claude Code 发消息/u });
    expect((box as HTMLTextAreaElement).disabled).toBe(false);
    fireEvent.change(box, { target: { value: "go on" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(feed.send).toHaveBeenCalledWith("go on", []));
    push({ resumable: false });
    expect((screen.getByRole("textbox", { name: /给 Claude Code 发消息/u }) as HTMLTextAreaElement).disabled).toBe(true);
  });

  it("answers a question with words of the user's own when it takes them", async () => {
    const { feed, push } = fakeFeed();
    render(<ChatView feed={feed} language="zh-CN" />);
    push({ status: "waiting", prompt: { id: "q", kind: "question", title: "部署到哪里？", options: [], allowsText: true } });
    const own = screen.getByRole("textbox", { name: "或者写下你的回答…" });
    const submit = screen.getByRole("button", { name: "提交" });
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(own, { target: { value: "staging" } });
    fireEvent.click(submit);
    await waitFor(() => expect(feed.answer).toHaveBeenCalledWith("q", [], "staging"));
  });

  it("lets a permission that takes words be refused with what the Agent should do instead", async () => {
    const { feed, push } = fakeFeed();
    render(<ChatView feed={feed} language="zh-CN" />);
    push({ status: "waiting", prompt: { id: "p", kind: "permission", title: "批准这个计划？", detail: "1. Edit", allowsText: true,
      options: [{ id: "allow", label: "批准，开始执行", recommended: true }, { id: "deny", label: "继续规划" }] } });
    const reply = screen.getByRole("button", { name: "回复" });
    expect((reply as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByRole("textbox", { name: /告诉 Agent 该怎么做/u }), { target: { value: "先写测试" } });
    fireEvent.click(reply);
    await waitFor(() => expect(feed.answer).toHaveBeenCalledWith("p", [], "先写测试"));
    // A permission without words (the terminal chat's) has no box.
    push({ prompt: { id: "q", kind: "permission", title: "允许？", options: [{ id: "allow", label: "允许" }] } });
    await waitFor(() => expect(screen.queryByRole("textbox", { name: /告诉 Agent 该怎么做/u })).toBeNull());
  });

  it("opens an enlarged lightbox when clicking a pasted image and closes it when hidden", async () => {
    const createSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:chat-img");
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    try {
      const { feed } = fakeFeed();
      const { rerender } = render(<ChatView feed={feed} language="zh-CN" visible />);
      const box = screen.getByRole("textbox", { name: /给 Claude Code 发消息/u });
      const file = new File(["png-bytes"], "shot.png", { type: "image/png" });
      fireEvent.paste(box, { clipboardData: { files: [file] } });
      const previewButton = await screen.findByRole("button", { name: "放大查看图片: shot.png" });
      fireEvent.click(previewButton);
      const dialog = screen.getByRole("dialog", { name: "图片预览" });
      expect(dialog.querySelector("img")?.getAttribute("src")).toBe("blob:chat-img");

      // Hiding the chat closes its lightbox so global Escape is no longer intercepted.
      rerender(<ChatView feed={feed} language="zh-CN" visible={false} />);
      expect(screen.queryByRole("dialog", { name: "图片预览" })).toBeNull();
      let escaped = false;
      const onEsc = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.defaultPrevented) escaped = true; };
      window.addEventListener("keydown", onEsc);
      fireEvent.keyDown(window, { key: "Escape" });
      window.removeEventListener("keydown", onEsc);
      expect(escaped).toBe(true);
    } finally {
      createSpy.mockRestore();
      revokeSpy.mockRestore();
    }
  });

  it("renders McpAppCard inline with sandbox='allow-scripts' for MCP tool results and fenced mcp-app blocks", () => {
    const mcpResultJson = JSON.stringify({
      _meta: {
        ui: {
          resourceUri: "ui://weather/forecast",
          title: "Weather Forecast",
          height: 320,
        },
      },
      content: [
        {
          type: "resource",
          resource: {
            uri: "ui://weather/forecast",
            mimeType: MCP_APP_MIME_TYPE,
            text: "<main><h1>72F Sunny</h1></main>",
          },
        },
      ],
    });
    const assistantMcpBlock = [
      "Here is an interactive report:",
      "```mcp-app",
      JSON.stringify({
        serverName: "metrics",
        toolName: "chart_ui",
        _meta: { ui: { resourceUri: "ui://metrics/chart", title: "Latency Chart" } },
        content: [
          {
            type: "resource",
            resource: {
              uri: "ui://metrics/chart",
              mimeType: MCP_APP_MIME_TYPE,
              text: "<div>p99: 14ms</div>",
            },
          },
        ],
      }),
      "```",
    ].join("\n");

    const { feed } = fakeFeed({
      events: [
        { id: "t-mcp", kind: "tool", name: "mcp__weather__forecast_ui", text: '{"city":"SF"}', callID: "mcp-1" },
        { id: "r-mcp", kind: "result", text: mcpResultJson, callID: "mcp-1" },
        { id: "a-mcp", kind: "assistant", text: assistantMcpBlock },
      ],
    });

    render(<ChatView feed={feed} language="en" />);

    const weatherFrame = screen.getByTitle("Weather Forecast") as HTMLIFrameElement;
    expect(weatherFrame.tagName).toBe("IFRAME");
    expect(weatherFrame.getAttribute("sandbox")).toBe(MCP_APP_SANDBOX_ATTR);
    expect(weatherFrame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(screen.getByText("weather")).toBeInTheDocument();

    const chartFrame = screen.getByTitle("Latency Chart") as HTMLIFrameElement;
    expect(chartFrame.tagName).toBe("IFRAME");
    expect(chartFrame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(screen.getByText("metrics")).toBeInTheDocument();
  });

  it("attaches images from the tools menu using the same validation as paste", async () => {
    const { feed } = fakeFeed();
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:attachment");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    try {
      const { container } = render(<ChatView feed={feed} language="en" />);
      const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
      const pick = vi.spyOn(input, "click");
      const add = screen.getByRole("button", { name: "Attachments and tools" });
      fireEvent.click(add);
      fireEvent.click(screen.getByRole("button", { name: "Attach image" }));
      expect(pick).toHaveBeenCalledOnce();
      expect(add).toHaveAttribute("aria-expanded", "false");
      const image = new File(["a"], "a.png", { type: "image/png" });
      const oversized = new File([], "huge.png", { type: "image/png" });
      Object.defineProperty(oversized, "size", { value: 21 * 1024 * 1024 });
      fireEvent.change(input, { target: { files: [image, oversized, new File(["b"], "b.txt", { type: "text/plain" })] } });
      expect(screen.getByRole("alert")).toHaveTextContent("The image is over 20 MB");
      expect(screen.getByAltText("a.png")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(feed.send).toHaveBeenCalledWith("", [{ name: "a.png", mimeType: "image/png", data: "YQ==" }]));
    } finally { create.mockRestore(); revoke.mockRestore(); }
  });

  it("captures frontmost window snapshots in ChatView composer, renders removable chips, and prepends formatted prompt on send", async () => {
    const sampleSnap: CapturedWindowSnapShot = {
      id: "snap-live-1",
      appName: "Safari",
      windowTitle: "Build Failure Log",
      capturedAt: 1734000000000,
      width: 1280,
      height: 800,
      imageDataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      accessibilityText: "Error: test failed in chat.test.ts",
    };
    const captureFrontmost = vi.fn().mockResolvedValue(sampleSnap);
    const { feed } = fakeFeed();

    render(
      <ChatView
        feed={feed}
        language="en"
        snapShotClient={{ captureFrontmost }}
      />,
    );

    const add = screen.getByRole("button", { name: "Attachments and tools" });
    expect(screen.queryByRole("button", { name: "Capture Frontmost Window" })).toBeNull();
    fireEvent.click(add);
    fireEvent.click(screen.getByRole("button", { name: "Capture Frontmost Window" }));

    await waitFor(() => expect(captureFrontmost).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId("chat-composer-snapshots")).toBeInTheDocument();
    expect(add).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("Safari")).toBeInTheDocument();
    expect(screen.getByText("Build Failure Log")).toBeInTheDocument();

    // Remove and re-capture works cleanly
    fireEvent.click(screen.getByRole("button", { name: "Remove snapshot" }));
    expect(screen.queryByTestId("chat-composer-snapshots")).toBeNull();

    fireEvent.click(add);
    fireEvent.click(screen.getByRole("button", { name: "Capture Frontmost Window" }));
    expect(await screen.findByTestId("chat-composer-snapshots")).toBeInTheDocument();

    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "Please diagnose this error" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    const expectedPrefix = formatSnapShotForPrompt(sampleSnap);
    await waitFor(() => {
      expect(feed.send).toHaveBeenCalledWith(
        `${expectedPrefix}\n\nPlease diagnose this error`,
        [],
      );
    });
    expect(screen.queryByTestId("chat-composer-snapshots")).toBeNull();
  });

  it("subscribes to live global hotkey window-snapshots:captured events, dedupes by id, and cleans up on unmount", async () => {
    const handlers = new Map<string, (payload: unknown) => void>();
    const unsubscribe = vi.fn(() => {
      handlers.delete("window-snapshots:captured");
    });
    const on = vi.fn((channel: string, cb: (payload: unknown) => void) => {
      handlers.set(channel, cb);
      return unsubscribe;
    });
    vi.stubGlobal("moshi", { on });

    const hotkeySnap: CapturedWindowSnapShot = {
      id: "snap-hotkey-42",
      appName: "Xcode",
      windowTitle: "ContentView.swift",
      capturedAt: 1734000012345,
      width: 1512,
      height: 982,
      imageDataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      accessibilityText: "Build Succeeded",
    };

    const domSnap: CapturedWindowSnapShot = {
      id: "snap-dom-99",
      appName: "Terminal",
      windowTitle: "zsh — vitest",
      capturedAt: 1734000099999,
      width: 1024,
      height: 640,
      imageDataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    };

    try {
      const { feed } = fakeFeed();
      const view = render(<ChatView feed={feed} language="en" />);

      expect(on).toHaveBeenCalledWith("window-snapshots:captured", expect.any(Function));

      // Push snapshot over window.moshi.on channel
      act(() => {
        handlers.get("window-snapshots:captured")?.(hotkeySnap);
        // Duplicate id should be ignored
        handlers.get("window-snapshots:captured")?.(hotkeySnap);
        // Invalid payload should be ignored safely
        handlers.get("window-snapshots:captured")?.({ invalid: true });
      });

      const container = await screen.findByTestId("chat-composer-snapshots");
      expect(within(container).getAllByTestId("snapshot-capture-chip")).toHaveLength(1);
      expect(within(container).getByText("Xcode")).toBeInTheDocument();
      expect(within(container).getByText("ContentView.swift")).toBeInTheDocument();

      // Fallback CustomEvent ("elo:window-snapshot-captured") also attaches a chip
      act(() => {
        window.dispatchEvent(new CustomEvent("elo:window-snapshot-captured", { detail: domSnap }));
      });

      expect(within(container).getAllByTestId("snapshot-capture-chip")).toHaveLength(2);
      expect(within(container).getByText("Terminal")).toBeInTheDocument();

      view.unmount();
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders Composer permission picker, switches permission, shows Stop during waiting, and displays context/quota ring", async () => {
    const setPermission = vi.fn().mockResolvedValue(undefined);
    const onOpenQuota = vi.fn();
    const { feed, push } = fakeFeed({
      agent: "antigravity",
      permission: "default",
      status: "waiting",
      contextUsage: { usedTokens: 50_000, maxTokens: 200_000, inputTokens: 45_000, outputTokens: 5_000 },
      prompt: {
        id: "p-wait",
        kind: "permission",
        title: "Run find",
        options: [{ id: "allow_once", label: "Allow once", recommended: true }, { id: "reject_once", label: "Reject" }],
      },
    });
    const feedWithPerm = { ...feed, setPermission };

    render(
      <ChatView
        feed={feedWithPerm}
        language="zh-CN"
        accountQuota={{
          provider: "antigravity",
          status: "ok",
          plan: "Pro",
          windows: [{ id: "5h", label: "5h", detailLabel: "5 小时窗口", usedPercent: 32 }],
          updatedAt: new Date().toISOString(),
        }}
        onOpenQuota={onOpenQuota}
      />,
    );

    // Waiting state exposes the red Stop button in place of Send when draft is empty.
    const stopButton = screen.getByRole("button", { name: "停止" });
    expect(screen.queryByRole("button", { name: "发送" })).toBeNull();
    fireEvent.click(stopButton);
    expect(feed.stop).toHaveBeenCalledOnce();

    // Permission picker allows switching directly from the composer.
    fireEvent.click(screen.getByRole("button", { name: "权限模式: 默认" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /完全访问/u }));
    await waitFor(() => expect(setPermission).toHaveBeenCalledWith("full"));

    // The tools menu shows usage and expands the full context and quota details in place.
    fireEvent.click(screen.getByRole("button", { name: "附件与工具" }));
    const ringBtn = screen.getByRole("button", { name: /上下文与额度：已用 25%/u });
    fireEvent.click(ringBtn);
    expect(screen.getByText("50.0k / 200k (25%)")).toBeInTheDocument();
    expect(screen.getByText("已用 32%")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "查看用量与额度" }));
    expect(onOpenQuota).toHaveBeenCalledOnce();

    // Switching back to idle restores Send button.
    push({ status: "idle", prompt: undefined });
    expect(screen.queryByRole("button", { name: "停止" })).toBeNull();
    expect(screen.getByRole("button", { name: "发送" })).toBeInTheDocument();
  });

  it("switches permission on a real StructuredChatFeed class instance without losing `this` binding", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === ipcChannels.structuredChatSnapshot) {
        return { version: 1, snapshot: { agent: "antigravity", permission: "default", status: "idle", events: [], hasEarlier: false } };
      }
      if (channel === ipcChannels.structuredChatSetPermission) {
        return { permission: "auto" };
      }
      return undefined;
    });
    const feed = new StructuredChatFeed("chat-perm-test", {
      bridge: {
        invoke: invoke as never,
        onStructuredChat: () => () => undefined,
      },
    });
    try {
      render(<ChatView feed={feed} language="zh-CN" />);
      const picker = await screen.findByRole("button", { name: "权限模式: 默认" });
      fireEvent.click(picker);
      fireEvent.click(screen.getByRole("menuitemradio", { name: /Auto/u }));
      await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.structuredChatSetPermission, {
        chatId: "chat-perm-test",
        permission: "auto",
      }));
    } finally {
      feed.dispose();
    }
  });
});
