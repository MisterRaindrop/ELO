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
import { applyRows } from "./chat-rows";
import { PromptStashStore } from "./prompt-stash";
import { MCP_APP_MIME_TYPE, MCP_APP_SANDBOX_ATTR } from "../../../shared/mcp-apps";
import { formatSnapShotForPrompt, type CapturedWindowSnapShot } from "../../../shared/window-snapshots";

afterEach(cleanup);

const base: ChatSnapshot = { agent: "claude", status: "idle", events: [], hasEarlier: false };

function fakeFeed(initial: Partial<ChatSnapshot> = {}) {
  let listener: ((snapshot: ChatSnapshot) => void) | undefined;
  let current: ChatSnapshot = { ...base, ...initial };
  const unsubscribe = vi.fn(() => {
    listener = undefined;
  });
  const feed = {
    subscribe: vi.fn((next: (snapshot: ChatSnapshot) => void) => {
      listener = next;
      next(current);
      return unsubscribe;
    }),
    loadEarlier: vi.fn(async () => undefined),
    send: vi.fn(async () => undefined),
    answer: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    dispose: vi.fn(),
  } satisfies ChatFeed;
  return {
    feed,
    unsubscribe,
    push: (next: Partial<ChatSnapshot>) =>
      act(() => {
        current = { ...current, ...next };
        listener?.(current);
      }),
  };
}

describe("ChatView", () => {
  it("opens Work Chat file links against the chat cwd with their line and cancels browser navigation", () => {
    const { feed } = fakeFeed({
      events: [
        { id: "u", kind: "user", text: "[README.md](/repo/README.md)" },
        {
          id: "a",
          kind: "assistant",
          text: [
            "[plan.md](docs/plan.md#L12)",
            "[spec.md](file:///repo/spec.md#L8)",
            "[notes.md](notes.md:5)",
            "[**nested**](./docs/../src/a%20b.ts:7:2)",
            "[web](https://example.com)",
            "[unsafe](javascript:alert(1))",
            "[section](#anchor)",
          ].join(" "),
        },
      ],
    });
    const open = vi.fn();
    const bubble = vi.fn();
    render(
      <div onClick={bubble}>
        <ChatView feed={feed} language="en" cwd="/work/project" onOpenFile={open} />
      </div>,
    );
    for (const name of ["README.md", "plan.md", "spec.md", "notes.md", "nested", "unsafe", "section"]) {
      expect(fireEvent.click(screen.getByText(name))).toBe(false);
    }
    expect(bubble).not.toHaveBeenCalled();
    expect(open.mock.calls).toEqual([
      ["/repo/README.md", undefined],
      ["/work/project/docs/plan.md", 12],
      ["/repo/spec.md", 8],
      ["/work/project/notes.md", 5],
      ["/work/project/src/a b.ts", 7],
    ]);
    const web = screen.getByRole("link", { name: "web" });
    expect(web).toHaveAttribute("target", "_blank");
    expect(fireEvent.click(web)).toBe(true);
    expect(open).toHaveBeenCalledTimes(5);
  });

  it("routes links in folded reasoning and the artifact review through the same chat", () => {
    const { feed } = fakeFeed({
      events: [
        { id: "u", kind: "user", text: "Check the design" },
        { id: "k", kind: "thinking", text: "[reasoning](../design.md#L4)" },
        { id: "a", kind: "assistant", text: "Please review." },
      ],
      prompt: {
        id: "p",
        title: "Review",
        kind: "question",
        options: [],
        interaction: {
          id: "review",
          kind: "review",
          revision: 1,
          title: "Review",
          source: { agent: "codex", transport: "codex" },
          artifact: {
            id: "doc",
            title: "Plan",
            revision: "1",
            kind: "markdown",
            mimeType: "text/markdown",
            summary: "[summary](./summary.md)",
            inlineContent: "[draft](file:///tmp/plan.md#L3)",
          },
          decisions: [{ id: "ok", label: "Approve", effect: "continue", comment: "none" }],
        },
      },
    });
    const open = vi.fn();
    render(<ChatView feed={feed} language="zh-CN" cwd="/repo/docs" onOpenFile={open} />);
    fireEvent.click(screen.getByRole("button", { name: "已思考" }));
    fireEvent.click(screen.getByRole("button", { name: /思考过程/u }));
    expect(fireEvent.click(screen.getByText("reasoning"))).toBe(false);
    expect(fireEvent.click(screen.getByText("summary"))).toBe(false);
    fireEvent.click(screen.getByText("预览"));
    expect(fireEvent.click(screen.getByText("draft"))).toBe(false);
    expect(open.mock.calls).toEqual([
      ["/repo/design.md", 4],
      ["/repo/docs/summary.md", undefined],
      ["/tmp/plan.md", 3],
    ]);
  });

  it("resolves cached messages in the current workspace and leaves home and drive paths absolute", () => {
    const { feed } = fakeFeed({
      events: [{ id: "a", kind: "assistant", text: "[same](same.md) [home](~/notes.md) [drive](D:/docs/Hello.md#L2)" }],
    });
    const first = vi.fn();
    const second = vi.fn();
    const { rerender } = render(<ChatView feed={feed} language="en" cwd="/first" onOpenFile={first} />);
    fireEvent.click(screen.getByText("same"));
    rerender(<ChatView feed={feed} language="en" cwd="/other" onOpenFile={second} />);
    for (const name of ["same", "home", "drive"]) fireEvent.click(screen.getByText(name));
    expect(first.mock.calls).toEqual([["/first/same.md", undefined]]);
    expect(second.mock.calls).toEqual([
      ["/other/same.md", undefined],
      ["~/notes.md", undefined],
      ["D:/docs/Hello.md", 2],
    ]);
  });

  it("shows a timestamp only on the last assistant row of each settled turn", () => {
    const at = new Date().toISOString();
    const events: ChatSnapshot["events"] = [
      { id: "u1", kind: "user", text: "Check" },
      { id: "mid", kind: "assistant", text: "Checking", at },
      { id: "tool", kind: "tool", name: "Bash", text: "ls", callID: "c" },
      { id: "result", kind: "result", text: "ok", callID: "c" },
      { id: "a1", kind: "assistant", text: "Checked", at },
      { id: "u2", kind: "user", text: "Again" },
      { id: "a2", kind: "assistant", text: "Second answer", at },
    ];
    const { feed, push } = fakeFeed({ events, status: "working" });
    const { container } = render(<ChatView feed={feed} language="en" />);
    const footers = () =>
      [...container.querySelectorAll<HTMLElement>(".chat-row--turn-end")].map((row) => row.dataset.row);
    expect(footers()).toEqual(["a1"]);
    const middle = container.querySelector('[data-row="mid"]')!;
    expect(middle.querySelector('[data-variant="inline"]')).toBeTruthy();
    expect(middle.querySelector(".chat-row-actions__time")).toBeNull();
    expect(container.querySelector('[data-row="a1"] [data-variant="turn-end"] .chat-row-actions__time')).toBeTruthy();
    push({ status: "idle" });
    expect(footers()).toEqual(["a1", "a2"]);
    expect(container.querySelectorAll(".chat-row-actions__time")).toHaveLength(2);
    const latest = container.querySelector(".chat-turn.chat-turn--latest")!;
    expect([...latest.querySelectorAll<HTMLElement>("[data-row]")].map((row) => row.dataset.row)).toEqual(["u2", "a2"]);
  });

  it("measures the viewport on reveal and leaves a virtualized long turn flat past its user row", () => {
    const { feed, push } = fakeFeed({ events: [{ id: "u", kind: "user", text: "Start" }] });
    const { container, rerender } = render(<ChatView feed={feed} language="en" visible={false} />);
    const scroll = container.querySelector<HTMLElement>(".chat-view__scroll")!;
    Object.defineProperties(scroll, { clientHeight: { value: 600 }, scrollHeight: { value: 10000 } });
    rerender(<ChatView feed={feed} language="en" />);
    expect(scroll.style.getPropertyValue("--chat-viewport-h")).toBe("600px");
    expect(scroll.querySelector('.chat-turn--latest [data-row="u"]')).toBeTruthy();
    push({
      events: [
        { id: "u", kind: "user", text: "Start" },
        ...Array.from({ length: 100 }, (_, i) => ({ id: `r${i}`, kind: "assistant" as const, text: `Reply ${i}` })),
      ],
    });
    expect(scroll.querySelector('[data-row="r99"]')).toBeTruthy();
    expect(scroll.querySelector(".chat-turn--latest")).toBeNull();
  });

  it.each([false, true])("glides once on the new user row and respects reduced effects (%s)", async (reduced) => {
    const { feed, push } = fakeFeed();
    const { container } = render(<ChatView feed={feed} language="en" />);
    const scroll = container.querySelector<HTMLElement>(".chat-view__scroll")!;
    const column = container.querySelector<HTMLElement>(".chat-view__column")!;
    const cancel = vi.fn();
    const animate = vi.fn(() => ({ cancel }));
    Object.defineProperty(column, "animate", { value: animate });
    let height = 800;
    Object.defineProperties(scroll, { clientHeight: { value: 500 }, scrollHeight: { get: () => height } });
    scroll.scrollTop = height;
    const root = document.documentElement;
    const previous = root.dataset.reduceEffects;
    root.dataset.reduceEffects = String(reduced);
    try {
      const box = screen.getByRole("textbox");
      fireEvent.change(box, { target: { value: "Next turn" } });
      await act(async () => {
        fireEvent.keyDown(box, { key: "Enter" });
      });
      expect(feed.send).toHaveBeenCalledOnce();
      expect(animate).not.toHaveBeenCalled();
      height = 1500;
      const user = { id: "new", kind: "user" as const, text: "Next turn" };
      push({ events: [user] });
      expect(scroll.scrollTop).toBe(height);
      push({ events: [user, { id: "answer", kind: "assistant", text: "Done" }] });
      expect(animate).toHaveBeenCalledTimes(reduced ? 0 : 1);
      if (!reduced) {
        expect(animate).toHaveBeenCalledWith([{ transform: "translateY(500px)" }, { transform: "translateY(0)" }], {
          duration: 400,
          easing: "cubic-bezier(0.22, 1, 0.36, 1)",
        });
        fireEvent.wheel(scroll, { deltaY: -1 });
        expect(cancel).toHaveBeenCalledOnce();
      }
    } finally {
      if (previous === undefined) delete root.dataset.reduceEffects;
      else root.dataset.reduceEffects = previous;
    }
  });

  it("uses the pre-pin position when the turn arrives before acknowledgement and cancels on a feed switch", async () => {
    const { feed, push } = fakeFeed();
    let acknowledge!: () => void;
    feed.send.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          acknowledge = () => resolve(undefined);
        }),
    );
    const { container, rerender } = render(<ChatView feed={feed} language="en" />);
    const scroll = container.querySelector<HTMLElement>(".chat-view__scroll")!;
    const column = container.querySelector<HTMLElement>(".chat-view__column")!;
    const cancel = vi.fn();
    const animate = vi.fn(() => ({ cancel }));
    Object.defineProperty(column, "animate", { value: animate });
    Object.defineProperties(scroll, { clientHeight: { value: 500 }, scrollHeight: { value: 950 } });
    scroll.scrollTop = 800;
    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "Early" } });
    await act(async () => {
      fireEvent.keyDown(box, { key: "Enter" });
    });
    push({ events: [{ id: "early", kind: "user", text: "Early" }] });
    expect(scroll.scrollTop).toBe(950);
    expect(animate).not.toHaveBeenCalled();
    await act(async () => {
      acknowledge();
    });
    expect(animate).toHaveBeenCalledWith(
      [{ transform: "translateY(150px)" }, { transform: "translateY(0)" }],
      expect.objectContaining({ duration: 400 }),
    );
    rerender(<ChatView feed={fakeFeed().feed} language="en" />);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("releases on upward input before streaming can re-pin, shows latest beyond 100px, and reattaches within 25px (A12)", () => {
    const { feed, push } = fakeFeed();
    const { container } = render(<ChatView feed={feed} language="en" />);
    const scroll = container.querySelector<HTMLElement>(".chat-view__scroll")!;
    Object.defineProperties(scroll, { clientHeight: { value: 500 }, scrollHeight: { value: 1500 } });
    scroll.scrollTop = 1000;
    expect(scroll.style.overflowAnchor).toBe("none");
    fireEvent.wheel(scroll, { deltaY: -1 });
    expect(scroll.style.overflowAnchor).toBe("auto");
    // A12: Detached within 100px keeps the jump-to-latest button hidden until gap > 100px.
    expect(container.querySelector(".chat-view__latest")).toBeNull();
    push({ events: [{ id: "a", kind: "assistant", text: "Incoming" }] });
    expect(scroll.scrollTop).toBe(1000);
    scroll.scrollTop = 890;
    fireEvent.scroll(scroll);
    expect(container.querySelector('[data-chat="latest"].chat-view__latest')).toBeTruthy();
    scroll.scrollTop = 974;
    fireEvent.scroll(scroll);
    expect(scroll.style.overflowAnchor).toBe("auto");
    expect(container.querySelector(".chat-view__latest")).toBeNull();
    scroll.scrollTop = 975;
    fireEvent.scroll(scroll);
    expect(scroll.style.overflowAnchor).toBe("none");
    expect(container.querySelector(".chat-view__latest")).toBeNull();
    fireEvent.keyDown(scroll, { key: "PageUp" });
    expect(scroll.style.overflowAnchor).toBe("auto");
  });

  it("selects the chat font preset only for matching non-terminal families", () => {
    const { feed } = fakeFeed();
    const appearance = { fontSize: 14, width: 720, contrast: 100, lineHeight: 1.5 };
    const { container, rerender } = render(<ChatView feed={feed} language="en" />);
    const view = container.querySelector(".chat-view")!;
    expect(view).not.toHaveAttribute("data-chat-font");
    for (const [fontFamily, preset] of [
      ['"Inter Variable", sans-serif', "inter"],
      ["-apple-system, sans-serif", "system"],
      ["Custom", null],
    ] as const) {
      rerender(<ChatView feed={feed} language="en" appearance={{ ...appearance, fontFamily }} />);
      expect(view.getAttribute("data-chat-font")).toBe(preset);
    }
    const terminal = { fontFamily: "Mono", fontSize: 14, background: "#fff", foreground: "#000" };
    rerender(<ChatView feed={feed} language="en" appearance={{ ...appearance, fontFamily: "inter", terminal }} />);
    expect(view).not.toHaveAttribute("data-chat-font");
  });

  it.each([
    ["zh-CN", "Agent 已停止", "已停止，发消息会接着这段对话继续", "发消息会接着这段对话继续"],
    ["en", "The Agent stopped", "Stopped. Send a message to continue.", "Send a message to continue."],
  ] as const)("removes a redundant stopped prefix in %s", (language, label, reason, detail) => {
    const { feed, push } = fakeFeed({ status: "stopped", reason, events: [{ id: "u", kind: "user", text: "Hi" }] });
    const { container } = render(<ChatView feed={feed} language={language} />);
    const line = container.querySelector(".chat-view__status--stopped")!;
    expect(line.querySelector("span")?.textContent).toBe(label);
    expect(line.querySelector("small")?.textContent).toBe(detail);
    push({ reason: "Agent 已停止。" });
    expect(line.querySelector("small")).toBeNull();
  });

  it("opens the patch on its own reply and independently applies all three activity preferences", () => {
    const initial = chatSettings();
    try {
      const { feed } = fakeFeed({
        events: [
          { id: "reply", kind: "assistant", text: "Finished" },
          {
            id: "activity",
            kind: "notice",
            text: "",
            turnActivity: {
              edits: [{ path: "parser.ts", patch: "@@ -1 +1 @@\n-old\n+new", added: 1, removed: 1 }],
              pullRequests: ["https://example.test/team/proj/pull/7"],
              checks: [{ name: "lint", state: "success" }],
            },
          },
        ],
      });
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
    } finally {
      act(() => setChatSettings(initial));
    }
  });

  it("shows the conversation: Markdown turns, a tool call as one line that opens to its input and paired result, reasoning folded", () => {
    const { feed } = fakeFeed({
      events: [
        { id: "u", kind: "user", text: "看看 **构建**" },
        {
          id: "t",
          kind: "tool",
          name: "Bash",
          text: '{"command":"make test","description":"run tests"}',
          callID: "c1",
        },
        { id: "r", kind: "result", text: "2 tests failed", callID: "c1", failed: true },
        { id: "k", kind: "thinking", text: "Maybe the cache." },
        { id: "a", kind: "assistant", text: "有 2 个测试没过：\n\n- `a.test`" },
      ],
    });
    const { container } = render(<ChatView feed={feed} language="zh-CN" />);
    expect(container.querySelector(".chat-row--user strong")?.textContent).toBe("构建");
    expect(container.querySelector(".chat-row--assistant li code")?.textContent).toBe("a.test");
    fireEvent.click(screen.getByRole("button", { name: /已运行/u }));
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
    feed.send.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          accept = () => resolve(undefined);
        }),
    );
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
      await waitFor(() =>
        expect(feed.send).toHaveBeenLastCalledWith("先别提交", [
          { name: "next.png", mimeType: "image/png", data: "Yg==" },
        ]),
      );
    } finally {
      view.unmount();
      create.mockRestore();
      revoke.mockRestore();
    }
  });

  it("sends a pasted screenshot with its original text when Enter is pressed before the file is read", async () => {
    const { feed } = fakeFeed();
    const readFile = FileReader.prototype.readAsDataURL;
    let finishRead!: () => void;
    const read = vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(function (
      this: FileReader,
      file: Blob,
    ) {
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
      await waitFor(() =>
        expect(feed.send).toHaveBeenCalledWith("看这张图", [
          { name: "actual.png", mimeType: "image/png", data: "YQ==" },
        ]),
      );
      expect(feed.send).toHaveBeenCalledTimes(1);
      expect(box).toHaveValue("下一条");
      expect(screen.queryByAltText("actual.png")).toBeNull();
    } finally {
      read.mockRestore();
      preview.mockRestore();
      revoke.mockRestore();
    }
  });

  it("keeps a just-pasted image in its own chat when the user immediately switches chats", async () => {
    const { feed } = fakeFeed();
    const original = { ...feed, draftKey: "structured:paste-before-switch" };
    const preview = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:switch");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    try {
      const first = render(<ChatView feed={original} language="zh-CN" />);
      fireEvent.paste(screen.getByRole("textbox"), {
        clipboardData: { files: [new File(["a"], "switch.png", { type: "image/png" })] },
      });
      first.unmount();
      const other = render(<ChatView feed={{ ...feed, draftKey: "structured:other-paste-chat" }} language="zh-CN" />);
      expect(screen.queryByAltText("switch.png")).toBeNull();
      other.unmount();
      render(<ChatView feed={original} language="zh-CN" />);
      expect(await screen.findByAltText("switch.png")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await waitFor(() =>
        expect(feed.send).toHaveBeenCalledWith("", [{ name: "switch.png", mimeType: "image/png", data: "YQ==" }]),
      );
    } finally {
      preview.mockRestore();
      revoke.mockRestore();
    }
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
    feed.send.mockImplementationOnce(
      () =>
        new Promise<undefined>((_, reject) => {
          fail = reject;
        }),
    );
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
    first.send.mockImplementationOnce(
      () =>
        new Promise<undefined>((_, fail) => {
          reject = fail;
        }),
    );
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:held");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    try {
      const view = render(<ChatView feed={{ ...first, draftKey: key }} language="zh-CN" />);
      fireEvent.paste(screen.getByRole("textbox"), {
        clipboardData: { files: [new File(["a"], "a.png", { type: "image/png" })] },
      });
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
      await waitFor(() =>
        expect(second.send).toHaveBeenCalledWith("", [{ data: "YQ==", mimeType: "image/png", name: "a.png" }]),
      );
    } finally {
      create.mockRestore();
      revoke.mockRestore();
    }
  });

  it("renders supplied composer controls before the send controls and shows status and errors in place of the shortcut", async () => {
    const { feed, push } = fakeFeed();
    feed.send.mockRejectedValueOnce(new Error("Delivery failed"));
    const { rerender } = render(<ChatView feed={feed} language="en" />);
    expect(screen.getByText("⏎ send · ⇧⏎ new line")).toBeInTheDocument();

    rerender(<ChatView feed={feed} language="en" composerControls={<button type="button">Choose model</button>} />);
    const bar = screen.getByRole("button", { name: "Choose model" }).closest<HTMLElement>(".chat-composer__bar")!;
    expect(
      within(bar)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label") ?? button.textContent),
    ).toEqual(["Attachments and tools", "Choose model", "Send"]);
    expect(within(bar).queryByText("⏎ send · ⇧⏎ new line")).not.toBeInTheDocument();

    push({ status: "working", cannotSend: "Wait for this turn" });
    expect(within(bar).getByText("Wait for this turn")).toBeInTheDocument();
    expect(within(bar).getByRole("button", { name: "Choose model" }).nextElementSibling).toBe(
      within(bar).getByRole("button", { name: "Stop" }),
    );
    push({ status: "idle", cannotSend: undefined });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Hello" } });
    fireEvent.click(within(bar).getByRole("button", { name: "Send" }));
    expect(await within(bar).findByRole("alert")).toHaveTextContent("Delivery failed");
  });

  it("offers Stop while a turn runs and holds the send with the reason; an Agent it can only read turns the box off", () => {
    const { feed, push } = fakeFeed({
      status: "working",
      events: [{ id: "u", kind: "user", text: "go" }],
      cannotSend: "Agent 正在工作。等这一轮结束再发，或者先停止它。",
    });
    render(<ChatView feed={feed} language="zh-CN" />);
    expect(screen.getByRole("status").textContent).toContain("正在处理");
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
    const { feed, push } = fakeFeed({
      status: "waiting",
      prompt: {
        id: "q1",
        kind: "question",
        title: "先做哪个？",
        options: [
          { id: "1", label: "修复" },
          { id: "2", label: "测试" },
        ],
      },
    });
    render(<ChatView feed={feed} language="zh-CN" onOpenTerminal={onOpenTerminal} />);
    const submit = screen.getByRole("button", { name: /提交/u }) as HTMLButtonElement;
    fireEvent.click(submit);
    expect(feed.answer).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "测试" }));
    fireEvent.click(submit);
    expect(feed.answer).toHaveBeenCalledWith("q1", ["2"]);
    push({
      prompt: {
        id: "p1",
        kind: "permission",
        title: "Agent 请求使用 Bash",
        detail: "rm -rf build",
        options: [
          { id: "approve", label: "允许", recommended: true },
          { id: "deny", label: "拒绝" },
        ],
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "拒绝" }));
    expect(feed.answer).toHaveBeenLastCalledWith("p1", ["deny"]);
    push({
      prompt: {
        id: "p2",
        kind: "permission",
        title: "这个提示 ELO 不能代为回答，请在终端里处理。",
        detail: "(y/n)",
        options: [],
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "打开终端" }));
    expect(onOpenTerminal).toHaveBeenCalledOnce();
  });

  it("loads earlier messages when the feed has them, and reads only while shown", async () => {
    const { feed, unsubscribe } = fakeFeed({
      hasEarlier: true,
      events: [{ id: "a", kind: "assistant", text: "最新" }],
    });
    const view = render(<ChatView feed={feed} language="zh-CN" />);
    fireEvent.click(screen.getByRole("button", { name: "加载更早的消息" }));
    await waitFor(() => expect(feed.loadEarlier).toHaveBeenCalledOnce());
    view.rerender(<ChatView feed={feed} language="zh-CN" visible={false} />);
    expect(unsubscribe).toHaveBeenCalledOnce();
    view.rerender(<ChatView feed={feed} language="zh-CN" visible />);
    expect(feed.subscribe).toHaveBeenCalledTimes(2);
  });

  it("replaces inline progress in place and settles before the streaming answer", () => {
    vi.useFakeTimers();
    try {
      const user = { id: "u", kind: "user" as const, text: "go" };
      const activeTurn = { id: "turn", userEventId: "u", startedAt: Date.now() - 16000 };
      const { feed, push } = fakeFeed({ status: "working", activeTurn, events: [user] });
      const { container } = render(<ChatView feed={feed} language="zh-CN" />);
      const process = container.querySelector(".chat-view__column [data-row='u'] + [data-row='process:u']")!;
      expect(process.querySelector('[role="status"]')).toHaveTextContent("正在处理");
      expect(process.querySelector("button")).toBeNull();
      expect(container.querySelector(".chat-view__dock .chat-view__status")).toBeNull();
      const events = [
        user,
        { id: "read", kind: "tool" as const, name: "Read", text: "example.ts", startedAt: activeTurn.startedAt },
      ];
      push({
        events,
        status: "waiting",
        activeTurn: { ...activeTurn, waitingSince: Date.now() },
        prompt: { id: "approval", title: "Approve?", kind: "permission", options: [] },
      });
      expect(screen.getByText("Approve?")).toBeTruthy();
      expect(container.querySelector(".chat-view__dock .chat-view__status--waiting")).toBeNull();
      act(() => vi.advanceTimersByTime(5000));
      expect(process).toHaveTextContent("16s");
      push({
        status: "working",
        prompt: undefined,
        activeTurn: { ...activeTurn, waitedMs: 5000 },
        permissionPendingRestart: true,
      });
      expect(container.querySelector(".chat-view__dock .chat-view__status--warning")).toBeTruthy();
      expect(process).toHaveTextContent("正在探索16s");
      expect(process.querySelector(".chat-process__arrow svg")).toBeTruthy();
      expect(process.querySelector("[data-run-item]")).toBeNull();
      fireEvent.click(process.querySelector("button")!);
      expect(process.querySelector("[data-run-item='read']")).toBeTruthy();
      expect(process.querySelector(".chat-process__meta")).toHaveTextContent("1 步");
      fireEvent.click(process.querySelector("button")!);
      push({
        status: "idle",
        activeTurn: undefined,
        events: [user, { ...events[1]!, endedAt: Date.now() }, { id: "reply", kind: "assistant", text: "Done" }],
      });
      act(() => vi.advanceTimersByTime(5000));
      expect(process).toHaveTextContent("已探索16s");
      expect(process.querySelector(".chat-process__detail")).toBeNull();
      expect(process.querySelector("button")).toHaveAttribute("aria-label", "已探索 · 1 步");
      expect(process.querySelector("button")).toHaveAttribute("aria-expanded", "false");
      expect(container.querySelectorAll(".chat-row--process")).toHaveLength(1);
      push({ events: [user] });
      expect(container.querySelector(".chat-row--process")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("pauses the working elapsed timer while hidden and catches up from its start time when shown", () => {
    vi.useFakeTimers();
    try {
      const { feed } = fakeFeed({
        status: "working",
        activeTurn: { id: "turn", startedAt: Date.now() },
        events: [{ id: "start", kind: "thinking", text: "working" }],
      });
      const view = render(<ChatView feed={feed} language="en" visible />);
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(screen.getByText("1s")).toBeInTheDocument();

      view.rerender(<ChatView feed={feed} language="en" visible={false} />);
      act(() => {
        vi.advanceTimersByTime(5_000);
      });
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
    const cancel = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      callbacks.delete(id);
    });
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
    const events = Array.from({ length: 160 }, (_, index) => ({
      id: `m${index}`,
      kind: "assistant" as const,
      text: `第 ${index} 条`,
    }));
    const { feed } = fakeFeed({ events });
    const { container } = render(<ChatView feed={feed} language="zh-CN" />);
    const scroll = container.querySelector<HTMLElement>(".chat-view__scroll")!;
    expect(scroll.querySelector('[data-row="m159"]')).toBeTruthy();
    Object.defineProperties(scroll, {
      clientWidth: { value: 800 },
      clientHeight: { value: 480 },
      scrollHeight: { value: 14400 },
    });
    fireEvent.scroll(scroll);
    expect(container.querySelector(".chat-row--assistant")?.textContent).toBe("第 10 条");
    fireEvent.click(screen.getByRole("button", { name: "加载更早的消息" }));
    expect(container.querySelector(".chat-row--assistant")?.textContent).toBe("第 0 条");
    expect(screen.queryByRole("button", { name: "加载更早的消息" })).toBeNull();
    expect(feed.loadEarlier).not.toHaveBeenCalled();
  });

  it("preserves the first visible row offset when an earlier disclosure grows", () => {
    const { feed } = fakeFeed({
      events: [
        { id: "t", kind: "thinking", text: "older thought" },
        { id: "a", kind: "assistant", text: "reading here" },
      ],
    });
    const { container } = render(<ChatView feed={feed} language="en" />);
    const scroll = container.querySelector<HTMLElement>(".chat-view__scroll")!;
    Object.defineProperties(scroll, {
      clientWidth: { value: 800 },
      clientHeight: { value: 480 },
      scrollHeight: { value: 2000 },
    });
    scroll.scrollTop = 500;
    fireEvent.scroll(scroll);
    const first = scroll.querySelector<HTMLElement>('[data-row="a"]')!;
    const summary = scroll.querySelector<HTMLButtonElement>(".chat-process__summary")!;
    first.getBoundingClientRect = () => {
      const y = 490 + (summary.getAttribute("aria-expanded") === "true" ? 80 : 0) - scroll.scrollTop;
      return new DOMRect(0, y, 500, 120);
    };
    fireEvent.click(summary);
    expect(scroll.scrollTop).toBe(580);
    fireEvent.click(summary);
    expect(scroll.scrollTop).toBe(500);
  });

  it("freezes the measured middle window while hidden, including late zero-height scroll events", () => {
    const events = Array.from({ length: 1500 }, (_, i) => ({
      id: `m${i}`,
      kind: "notice" as const,
      text: `Line ${i}`,
    }));
    const { feed, unsubscribe } = fakeFeed({ events });
    const { container, rerender } = render(<ChatView feed={feed} language="en" />);
    const scroll = container.querySelector<HTMLElement>(".chat-view__scroll")!;
    let height = 768;
    const measure = vi.fn(() => height);
    Object.defineProperties(scroll, {
      clientWidth: { value: 800 },
      clientHeight: { get: measure },
      scrollHeight: { value: 14400 },
    });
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
    Object.defineProperties(scroll, {
      clientWidth: { value: 800 },
      clientHeight: { value: 480 },
      scrollHeight: { value: 14400 },
    });
    const top = vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
      const spacer = this.parentElement?.querySelector<HTMLElement>(".chat-view__virtual-spacer");
      return spacer && spacer.compareDocumentPosition(this) & Node.DOCUMENT_POSITION_FOLLOWING
        ? parseFloat(spacer.style.height) +
            Array.from(this.parentElement!.querySelectorAll("[data-row]")).indexOf(this) * 96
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
    const events = Array.from({ length: 100 }, (_, i) => ({
      id: `v${i}`,
      kind: "assistant" as const,
      text: `Row ${i}`,
    }));
    const { feed } = fakeFeed({ events });
    const cachedFeed = {
      ...feed,
      getSnapshot: () => ({ agent: "claude", status: "idle" as const, events, hasEarlier: false }),
    };
    let height = 10_000;
    const clientHeight = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains("chat-view__scroll") ? 500 : 0;
    });
    const scrollHeight = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains("chat-view__scroll") ? height : 0;
    });
    const offsetHeight = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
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
    await waitFor(() =>
      expect(feed.send).toHaveBeenCalledWith("", [{ name: "shot.png", mimeType: "image/png", data: "iVBORw==" }]),
    );
    vi.unstubAllGlobals();
  });

  it("accepts up to 30 pasted images with a count indicator and rejects the 31st", async () => {
    const { feed } = fakeFeed();
    let counter = 0;
    vi.stubGlobal(
      "URL",
      Object.assign(class extends URL {}, {
        createObjectURL: vi.fn(() => `blob:chat-img-${++counter}`),
        revokeObjectURL: vi.fn(),
      }),
    );
    try {
      render(<ChatView feed={feed} language="zh-CN" />);
      const box = screen.getByRole("textbox");
      const makeImage = (name: string) =>
        new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, { type: "image/png" });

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
      const view = render(
        <StrictMode>
          <ChatView feed={feed} language="zh-CN" />
        </StrictMode>,
      );
      const box = screen.getByRole("textbox");
      const makeImage = (name: string) =>
        new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, { type: "image/png" });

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
    const { feed, push } = fakeFeed({
      status: "stopped",
      reason: "已停止，发消息会接着这段对话继续",
      resumable: true,
      events: [{ id: "u", kind: "user", text: "hi" }],
    });
    render(<ChatView feed={feed} language="zh-CN" />);
    const box = screen.getByRole("textbox", { name: /给 Claude Code 发消息/u });
    expect((box as HTMLTextAreaElement).disabled).toBe(false);
    fireEvent.change(box, { target: { value: "go on" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(feed.send).toHaveBeenCalledWith("go on", []));
    push({ resumable: false });
    expect((screen.getByRole("textbox", { name: /给 Claude Code 发消息/u }) as HTMLTextAreaElement).disabled).toBe(
      true,
    );
  });

  it("answers a question with words of the user's own when it takes them", async () => {
    const { feed, push } = fakeFeed();
    render(<ChatView feed={feed} language="zh-CN" />);
    push({
      status: "waiting",
      prompt: { id: "q", kind: "question", title: "部署到哪里？", options: [], allowsText: true },
    });
    const own = screen.getByRole("textbox", { name: "部署到哪里？" });
    const submit = screen.getByRole("button", { name: /提交/u });
    fireEvent.click(submit);
    expect(feed.answer).not.toHaveBeenCalled();
    fireEvent.change(own, { target: { value: "staging" } });
    fireEvent.click(submit);
    await waitFor(() => expect(feed.answer).toHaveBeenCalledWith("q", [], "staging"));
  });

  it("lets a permission that takes words be refused with what the Agent should do instead", async () => {
    const { feed, push } = fakeFeed();
    render(<ChatView feed={feed} language="zh-CN" />);
    push({
      status: "waiting",
      prompt: {
        id: "p",
        kind: "permission",
        title: "批准这个计划？",
        detail: "1. Edit",
        allowsText: true,
        options: [
          { id: "allow", label: "批准，开始执行", recommended: true },
          { id: "deny", label: "继续规划" },
        ],
      },
    });
    fireEvent.change(screen.getByRole("textbox", { name: /拒绝或修改说明/u }), { target: { value: "先写测试" } });
    fireEvent.click(screen.getByRole("button", { name: "继续规划" }));
    await waitFor(() => expect(feed.answer).toHaveBeenCalledWith("p", ["deny"], "先写测试"));
    // A permission without words (the terminal chat's) has no box.
    push({ prompt: { id: "q", kind: "permission", title: "允许？", options: [{ id: "allow", label: "允许" }] } });
    await waitFor(() => expect(screen.queryByRole("textbox", { name: /拒绝或修改说明/u })).toBeNull());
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
      const onEsc = (event: KeyboardEvent) => {
        if (event.key === "Escape" && !event.defaultPrevented) escaped = true;
      };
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
      fireEvent.click(screen.getByRole("menuitem", { name: "Files" }));
      await waitFor(() => expect(pick).toHaveBeenCalledOnce());
      expect(add).toHaveAttribute("aria-expanded", "false");
      const image = new File(["a"], "a.png", { type: "image/png" });
      const oversized = new File([], "huge.png", { type: "image/png" });
      Object.defineProperty(oversized, "size", { value: 21 * 1024 * 1024 });
      fireEvent.change(input, {
        target: { files: [image, oversized, new File(["b"], "b.txt", { type: "text/plain" })] },
      });
      expect(screen.getByRole("alert")).toHaveTextContent("The image is over 20 MB");
      expect(screen.getByAltText("a.png")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() =>
        expect(feed.send).toHaveBeenCalledWith("", [{ name: "a.png", mimeType: "image/png", data: "YQ==" }]),
      );
    } finally {
      create.mockRestore();
      revoke.mockRestore();
    }
  });

  it("omits Window screenshot from the + menu while rendering removable hotkey snapshot chips and sending prompt + image", async () => {
    const sampleSnap: CapturedWindowSnapShot = {
      id: "snap-live-1",
      appName: "Safari",
      windowTitle: "Build Failure Log",
      capturedAt: 1734000000000,
      width: 1280,
      height: 800,
      imageDataUrl:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      accessibilityText: "Error: test failed in chat.test.ts",
    };
    const { feed } = fakeFeed();

    render(<ChatView feed={feed} language="en" />);

    const add = screen.getByRole("button", { name: "Attachments and tools" });
    fireEvent.click(add);
    expect(screen.queryByRole("button", { name: "Window screenshot" })).toBeNull();
    fireEvent.click(add);

    act(() => {
      window.dispatchEvent(new CustomEvent("elo:window-snapshot-captured", { detail: sampleSnap }));
    });
    expect(await screen.findByTestId("chat-composer-snapshots")).toBeInTheDocument();
    expect(screen.getByText("Safari")).toBeInTheDocument();
    expect(screen.getByText("Build Failure Log")).toBeInTheDocument();

    // Remove and re-deliver works cleanly
    fireEvent.click(screen.getByRole("button", { name: "Remove snapshot" }));
    expect(screen.queryByTestId("chat-composer-snapshots")).toBeNull();

    act(() => {
      window.dispatchEvent(new CustomEvent("elo:window-snapshot-captured", { detail: sampleSnap }));
    });
    expect(await screen.findByTestId("chat-composer-snapshots")).toBeInTheDocument();

    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "Please diagnose this error" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    const expectedPrefix = formatSnapShotForPrompt(sampleSnap);
    await waitFor(() => {
      expect(feed.send).toHaveBeenCalledWith(`${expectedPrefix}\n\nPlease diagnose this error`, [
        {
          name: "Safari-snapshot.png",
          mimeType: "image/png",
          data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        },
      ]);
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
      imageDataUrl:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      accessibilityText: "Build Succeeded",
    };

    const domSnap: CapturedWindowSnapShot = {
      id: "snap-dom-99",
      appName: "Terminal",
      windowTitle: "zsh — vitest",
      capturedAt: 1734000099999,
      width: 1024,
      height: 640,
      imageDataUrl:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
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

  it("keeps only account quota in the tools menu when the model pill displays context", () => {
    const { feed } = fakeFeed({ contextUsage: { usedTokens: 50000, maxTokens: 200000 } });
    render(
      <ChatView
        feed={feed}
        language="zh-CN"
        composerControls={<span>模型</span>}
        accountQuota={{
          provider: "claude",
          status: "ok",
          plan: "Pro",
          updatedAt: new Date().toISOString(),
          windows: [{ id: "5h", label: "5h", detailLabel: "5 小时窗口", usedPercent: 32 }],
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "附件与工具" }));
    expect(screen.queryByText(/25%/u)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /32%/u }));
    expect(screen.getByText("当前账号额度")).toBeInTheDocument();
    expect(screen.queryByText("上下文窗口")).toBeNull();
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
        options: [
          { id: "allow_once", label: "Allow once", recommended: true },
          { id: "reject_once", label: "Reject" },
        ],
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
        return {
          version: 1,
          snapshot: { agent: "antigravity", permission: "default", status: "idle", events: [], hasEarlier: false },
        };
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
      await waitFor(() =>
        expect(invoke).toHaveBeenCalledWith(ipcChannels.structuredChatSetPermission, {
          chatId: "chat-perm-test",
          permission: "auto",
        }),
      );
    } finally {
      feed.dispose();
    }
  });

  it("keeps earlier failed steps visible on expand and aligns collapsed counts with step/thought totals", () => {
    const events: ChatSnapshot["events"] = [
      { id: "u1", kind: "user", text: "Audit terminal" },
      // 0..4: 3 tools + 2 thoughts (leading collapsed span)
      {
        id: "t0",
        kind: "tool",
        name: "read_file",
        text: '{"Path":"/repo/a.ts"}',
        callID: "t0",
        toolStatus: "completed",
      },
      { id: "k1", kind: "thinking", text: "thinking 1" },
      {
        id: "t2",
        kind: "tool",
        name: "read_file",
        text: '{"Path":"/repo/b.ts"}',
        callID: "t2",
        toolStatus: "completed",
      },
      { id: "k3", kind: "thinking", text: "thinking 2" },
      {
        id: "t4",
        kind: "tool",
        name: "read_file",
        text: '{"Path":"/repo/c.ts"}',
        callID: "t4",
        toolStatus: "completed",
      },
      // 5: failed earlier tool — must surface immediately on expand
      {
        id: "t5",
        kind: "tool",
        name: "read_file",
        text: '{"Path":"/repo/src/main/terminal/shell-integration.ts"}',
        callID: "t5",
        toolStatus: "failed",
      },
      { id: "r5", kind: "result", text: "file does not exist", callID: "t5", failed: true },
      // 6..7: 1 tool + 1 thought (middle collapsed span before tail 12)
      {
        id: "t6",
        kind: "tool",
        name: "read_file",
        text: '{"Path":"/repo/d.ts"}',
        callID: "t6",
        toolStatus: "completed",
      },
      { id: "k7", kind: "thinking", text: "thinking 3" },
      // 8..19: 12 tail items (10 tools + 2 thoughts)
      ...Array.from({ length: 12 }, (_, idx) =>
        idx === 3 || idx === 11
          ? { id: `kt${idx}`, kind: "thinking" as const, text: `tail thought ${idx}` }
          : {
              id: `tt${idx}`,
              kind: "tool" as const,
              name: "read_file",
              text: JSON.stringify({ Path: `/repo/tail-${idx}.ts` }),
              callID: `tt${idx}`,
              toolStatus: "completed" as const,
            },
      ),
      { id: "a1", kind: "assistant", text: "Audit done" },
    ];
    const { feed } = fakeFeed({ events });
    render(<ChatView feed={feed} language="zh-CN" cwd="/repo" />);

    // Only tool calls count as steps. A later success recovers the earlier failure.
    const summary = screen.getByRole("button", { name: /15 步.*1 步已恢复/u });
    fireEvent.click(summary);

    // Failed earlier step is immediately visible and inspectable without clicking any fold button.
    const failedLine = screen.getByRole("button", { name: /读取\s*src\/main\/terminal\/shell-integration\.ts.*失败/u });
    fireEvent.click(failedLine);
    expect(screen.getByText("file does not exist", { selector: "pre" })).toBeTruthy();

    // Collapsed buttons report accurate step + thought counts (3 + 1 + 1 + 10 = 15 steps, 2 + 1 + 2 = 5 thoughts).
    const leadingFold = screen.getByRole("button", { name: "前 3 步、2 条思考已折叠" });
    const middleFold = screen.getByRole("button", { name: "中间 1 步、1 条思考已折叠" });
    expect(screen.queryByRole("button", { name: /读取\s*d\.ts/u })).toBeNull();

    // Expanding the middle fold reveals d.ts while leaving the leading fold collapsed.
    fireEvent.click(middleFold);
    expect(screen.getByRole("button", { name: /读取\s*d\.ts/u })).toBeTruthy();
    expect(screen.getByRole("button", { name: "前 3 步、2 条思考已折叠" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /读取\s*a\.ts/u })).toBeNull();

    // Expanding the leading fold reveals the remaining earlier steps.
    fireEvent.click(leadingFold);
    expect(screen.getByRole("button", { name: /读取\s*a\.ts/u })).toBeTruthy();
  });

  it("shows overflow failure badges on leading fold and thought-only fold labels accurately", () => {
    const overflowEvents: ChatSnapshot["events"] = [
      { id: "u1", kind: "user", text: "Batch" },
      ...Array.from({ length: 10 }, (_, idx) => ({
        id: `f${idx}`,
        kind: "tool" as const,
        name: "read_file",
        text: JSON.stringify({ Path: `/repo/f${idx}.ts` }),
        callID: `f${idx}`,
        toolStatus: "failed" as const,
      })),
      ...Array.from({ length: 12 }, (_, idx) => ({
        id: `ok${idx}`,
        kind: "tool" as const,
        name: "read_file",
        text: JSON.stringify({ Path: `/repo/ok${idx}.ts` }),
        callID: `ok${idx}`,
        toolStatus: "completed" as const,
      })),
      { id: "a1", kind: "assistant", text: "Done" },
    ];
    const first = render(<ChatView feed={fakeFeed({ events: overflowEvents }).feed} language="zh-CN" cwd="/repo" />);
    fireEvent.click(screen.getByRole("button", { name: /22 步.*10 步已恢复/u }));
    expect(screen.getByRole("button", { name: /前 2 步已折叠.*含 2 步失败/u })).toBeTruthy();
    expect(screen.getByRole("button", { name: /读取\s*f9\.ts.*失败/u })).toBeTruthy();
    first.unmount();

    const thoughtEvents: ChatSnapshot["events"] = [
      { id: "u2", kind: "user", text: "Think" },
      ...Array.from({ length: 15 }, (_, idx) => ({ id: `th${idx}`, kind: "thinking" as const, text: `step ${idx}` })),
      { id: "a2", kind: "assistant", text: "Thought done" },
    ];
    render(<ChatView feed={fakeFeed({ events: thoughtEvents }).feed} language="en" />);
    fireEvent.click(screen.getByRole("button", { name: /Thought/u }));
    expect(screen.getByRole("button", { name: "3 earlier thoughts collapsed" })).toBeTruthy();
  });

  it("softens recovered intermediate tool failures in settled process summaries while keeping red failure badges for unrecovered or interrupted turns", () => {
    const recoveredEvents = [
      { id: "u1", kind: "user" as const, text: "跑一下测试" },
      { id: "t1", kind: "tool" as const, name: "Bash", text: '{"command":"vitest"}', callID: "c1" },
      { id: "r1", kind: "result" as const, text: "Cannot find package", callID: "c1", failed: true },
      { id: "t2", kind: "tool" as const, name: "Bash", text: '{"command":"npm test"}', callID: "c2" },
      { id: "r2", kind: "result" as const, text: "all passed", callID: "c2" },
      { id: "a1", kind: "assistant" as const, text: "测试全部通过。" },
    ];
    const { container, rerender } = render(
      <ChatView feed={fakeFeed({ events: recoveredEvents }).feed} language="zh-CN" />,
    );
    const summary = container.querySelector<HTMLButtonElement>(".chat-process__summary")!;
    expect(summary.querySelector(".chat-line__failed")).toBeNull();
    expect(summary.querySelector(".chat-process__recovered")).toHaveTextContent("· 1 步已恢复");
    // Expanding still highlights the individual failed step inside.
    fireEvent.click(summary);
    expect(within(screen.getByRole("button", { name: /运行\s*vitest/u })).getByText("失败")).toBeInTheDocument();

    // English phrasing for recovered intermediate failure.
    rerender(<ChatView feed={fakeFeed({ events: recoveredEvents }).feed} language="en" />);
    expect(container.querySelector(".chat-process__summary .chat-line__failed")).toBeNull();
    expect(container.querySelector(".chat-process__summary .chat-process__recovered")).toHaveTextContent(
      "· 1 recovered",
    );

    // Unrecovered failure (last tool failed) keeps the red failure badge.
    const unrecovered = fakeFeed({
      events: [
        { id: "u2", kind: "user", text: "跑测试" },
        { id: "t3", kind: "tool", name: "Bash", text: '{"command":"npm test"}', callID: "c3" },
        { id: "r3", kind: "result", text: "exit 1", callID: "c3", failed: true },
        { id: "a2", kind: "assistant", text: "测试失败了。" },
      ],
    });
    rerender(<ChatView feed={unrecovered.feed} language="zh-CN" />);
    expect(container.querySelector(".chat-process__summary .chat-line__failed")).toHaveTextContent("1 步失败");
    expect(container.querySelector(".chat-process__summary .chat-process__recovered")).toBeNull();

    // Interrupted turn keeps the red failure badge even if a later tool succeeded before interruption.
    const interrupted = fakeFeed({
      events: recoveredEvents.slice(0, -1),
      lastTurn: { status: "interrupted", endedAt: "2026-12-30T05:50:00Z" },
    });
    rerender(<ChatView feed={interrupted.feed} language="zh-CN" />);
    expect(container.querySelector(".chat-process__summary .chat-line__failed")).toHaveTextContent("1 步失败");
    expect(container.querySelector(".chat-process__summary .chat-process__recovered")).toBeNull();
  });

  it("integrates StepPlanChip toggle, hidden update_steps with ChatFindBar compatibility, and RunningItems popover-to-drawer flow", async () => {
    const listRunningItems = vi.fn(async () => ({
      chatId: "chat-agy",
      revision: 1,
      items: [
        {
          id: "bg-1",
          kind: "background_task" as const,
          title: "npm run release:oneclick",
          status: "running" as const,
          detail: "Building dmg...",
          startedAt: Date.now() - 5_000,
          inspectId: "insp-bg-1",
        },
      ],
    }));
    const inspectRunningItem = vi.fn(async () => ({
      chatId: "chat-agy",
      inspectId: "insp-bg-1",
      kind: "background_task" as const,
      title: "npm run release:oneclick",
      status: "running" as const,
      logTail: "Packaging app...\nDone 40%",
    }));
    const { feed } = fakeFeed({
      agent: "antigravity",
      status: "working",
      activeTurn: { id: "turn-1", userEventId: "u1", startedAt: Date.now() - 8_000 },
      plan: [
        { id: "s1", title: "Compile renderer", status: "completed" },
        { id: "s2", title: "Package installer", status: "in_progress" },
      ],
      runningSummary: { revision: 1, backgroundTaskCount: 1, subagentCount: 0, totalCount: 1 },
      events: [
        { id: "u1", kind: "user", text: "Build release" },
        {
          id: "p1",
          kind: "tool",
          name: "Run update_steps",
          text: '{"steps":[{"title":"SECRET_PLAN_ONLY"}]}',
          callID: "cp1",
          metaTool: "plan",
          toolStatus: "completed",
        },
        { id: "pr1", kind: "result", text: "ok", callID: "cp1" },
        {
          id: "t1",
          kind: "tool",
          name: "execute",
          text: '{"CommandLine":"npm run release:oneclick"}',
          callID: "c1",
          toolStatus: "running",
        },
        { id: "a1", kind: "assistant", text: "Release script is running now." },
      ],
    });
    const extendedFeed: ChatFeed = { ...feed, listRunningItems, inspectRunningItem };

    render(<ChatView feed={extendedFeed} language="zh-CN" />);

    // StepPlanChip toggles ChatPlanDock cleanly.
    const chip = screen.getByTestId("step-plan-chip");
    expect(chip).toHaveTextContent("1/2 步");
    expect(screen.getByTestId("step-plan")).toBeVisible();
    fireEvent.click(chip);
    expect(screen.queryByTestId("step-plan")).toBeNull();
    fireEvent.click(chip);
    expect(screen.getByTestId("step-plan")).toBeVisible();

    // Open Find bar (Cmd+F) and confirm hidden update_steps payload does not produce broken ghost matches.
    fireEvent.keyDown(window, { key: "f", metaKey: true });
    const searchBox = screen.getByRole("searchbox");
    fireEvent.change(searchBox, { target: { value: "SECRET_PLAN_ONLY" } });
    expect(screen.getByText("无匹配")).toBeVisible();
    fireEvent.keyDown(searchBox, { key: "Escape" });

    // Open RunningItemsPopover on demand -> click item -> open read-only ChatRunningItemDrawer.
    fireEvent.click(screen.getByTestId("running-items-trigger"));
    expect(await screen.findByTestId("running-items-card")).toBeVisible();
    expect(listRunningItems).toHaveBeenCalledOnce();
    fireEvent.click(await screen.findByTestId("running-item-bg-1"));
    expect(await screen.findByTestId("running-item-drawer")).toBeVisible();
    expect(await screen.findByTestId("running-item-log")).toHaveTextContent("Packaging app...");
  });

  it("moves completed step plan from the bottom dock inline beside the settled ProcessRow", () => {
    const { feed, push } = fakeFeed({
      agent: "antigravity",
      status: "working",
      activeTurn: { id: "turn-1", userEventId: "u1", startedAt: Date.now() - 4_000 },
      plan: [
        { id: "s1", title: "Inspect layout", status: "completed" },
        { id: "s2", title: "Summarize findings", status: "in_progress" },
      ],
      events: [
        { id: "u1", kind: "user", text: "Summarize README" },
        { id: "th1", kind: "thinking", text: "Planning steps", startedAt: Date.now() - 4_000 },
        {
          id: "p1",
          kind: "tool",
          name: "update_steps",
          callID: "cp1",
          metaTool: "plan",
          toolStatus: "completed",
          text: JSON.stringify({
            steps: [
              { title: "Inspect layout", status: "done" },
              { title: "Summarize findings", status: "in_progress" },
            ],
          }),
        },
        { id: "pr1", kind: "result", text: "OK", callID: "cp1" },
      ],
    });

    render(<ChatView feed={feed} language="zh-CN" />);
    // While working, the plan stays in the bottom dock and does not duplicate inline.
    expect(screen.getByTestId("step-plan-chip")).toHaveTextContent("1/2 步");
    expect(screen.queryByTestId("inline-step-plan-chip")).toBeNull();

    // Once the turn finishes, the bottom dock vacates and the completed plan attaches inline beside the settled ProcessRow.
    push({
      status: "idle",
      activeTurn: undefined,
      lastTurn: { status: "done", endedAt: new Date().toISOString() },
      plan: [
        { id: "s1", title: "Inspect layout", status: "completed" },
        { id: "s2", title: "Summarize findings", status: "completed" },
      ],
      events: [
        { id: "u1", kind: "user", text: "Summarize README" },
        {
          id: "th1",
          kind: "thinking",
          text: "Planning steps",
          startedAt: Date.now() - 4_000,
          endedAt: Date.now() - 1_000,
        },
        {
          id: "p2",
          kind: "tool",
          name: "update_steps",
          callID: "cp2",
          metaTool: "plan",
          toolStatus: "completed",
          text: JSON.stringify({
            steps: [
              { title: "Inspect layout", status: "done" },
              { title: "Summarize findings", status: "done" },
            ],
          }),
        },
        { id: "pr2", kind: "result", text: "OK", callID: "cp2" },
        { id: "a1", kind: "assistant", text: "Summary ready." },
      ],
    });

    expect(screen.queryByTestId("step-plan-chip")).toBeNull();
    expect(screen.queryByTestId("step-plan")).toBeNull();
    const inlineChip = screen.getByTestId("inline-step-plan-chip");
    expect(inlineChip).toHaveTextContent("2/2 步");
    expect(screen.queryByTestId("inline-step-plan")).toBeNull();

    fireEvent.click(inlineChip);
    expect(screen.getByTestId("inline-step-plan")).toHaveTextContent("Summarize findings");
    fireEvent.click(inlineChip);
    expect(screen.queryByTestId("inline-step-plan")).toBeNull();
  });

  it("supports drag-and-drop files/folders, ignores internal drags, and renders sent bubble attachment cards", async () => {
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === "attachment:inspect") {
        return [
          {
            localPath: "/Users/me/Font",
            kind: "folder",
            category: "folder",
            name: "Font",
            mimeType: "inode/directory",
            sizeBytes: 4096,
            entryCount: 5,
            sampleEntries: ["Inter.ttf"],
          },
        ];
      }
      if (channel === "attachment:stage") {
        const req = payload as { jobId: string; hostId: string; localPath: string };
        return {
          jobId: req.jobId,
          hostId: req.hostId,
          stagedPath: "/srv/.moshi/attachments/Font",
          remote: true,
          sizeBytes: 4096,
          entryCount: 5,
          sampleEntries: ["Inter.ttf"],
        };
      }
      return undefined;
    });
    vi.stubGlobal("moshi", {
      invoke,
      getPathForFile: (file: File) => `/Users/me/${file.name}`,
      onAttachmentProgress: () => () => undefined,
    });

    try {
      const onOpenFile = vi.fn();
      const { feed } = fakeFeed({
        events: [
          {
            id: "u-att",
            kind: "user",
            text: "看看这个目录",
            attachments: [
              {
                id: "sent-1",
                kind: "folder",
                category: "folder",
                name: "Assets",
                sizeBytes: 2048,
                entryCount: 3,
                hostPath: "/srv/.moshi/attachments/Assets",
              },
            ],
          },
        ],
      });

      const { container } = render(
        <ChatView
          feed={feed}
          language="zh-CN"
          hostId="host-remote"
          hostName="gpu-box"
          isRemoteHost
          onOpenFile={onOpenFile}
        />,
      );

      // Sent user bubble renders MessageAttachments chip and opens hostPath on click.
      const sentAttachments = screen.getByTestId("message-attachments");
      fireEvent.click(within(sentAttachments).getByRole("button", { name: /Assets/ }));
      expect(onOpenFile).toHaveBeenCalledWith("/srv/.moshi/attachments/Assets");

      const section = container.querySelector<HTMLElement>("section.chat-view")!;
      // Internal session drag must NOT trigger the OS file drop overlay.
      fireEvent.dragEnter(section, { dataTransfer: { types: ["application/x-moshi-session"], files: [] } });
      expect(screen.queryByTestId("attachment-drop-overlay")).toBeNull();

      // Native OS folder drop stages remotely and sends attachment metadata.
      const folder = new File([""], "Font");
      fireEvent.dragEnter(section, { dataTransfer: { types: ["Files"], files: [folder], dropEffect: "none" } });
      expect(screen.getByTestId("attachment-drop-overlay")).toHaveTextContent("gpu-box");
      fireEvent.drop(section, { dataTransfer: { types: ["Files"], files: [folder] } });

      expect(await screen.findByTestId("attachment-card-folder")).toHaveTextContent("Font");
      await waitFor(() => expect(screen.getByTestId("attachment-remote-ready")).toBeInTheDocument());

      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await waitFor(() =>
        expect(feed.send).toHaveBeenCalledWith(
          "",
          [],
          expect.objectContaining({
            attachments: [
              expect.objectContaining({
                kind: "folder",
                name: "Font",
                hostPath: "/srv/.moshi/attachments/Font",
                entryCount: 5,
              }),
            ],
          }),
        ),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("releases auto-follow on pointerdown over message text when scrollable, ignores interactive controls and non-overflowing scrollers, and sets eloAutoPin during pinToBottom", async () => {
    const { feed, push } = fakeFeed({
      status: "working",
      events: [
        { id: "u1", kind: "user", text: "Explain" },
        { id: "a1", kind: "assistant", text: "Streaming answer text" },
      ],
    });
    const { container } = render(<ChatView feed={feed} language="en" />);
    const scroll = container.querySelector<HTMLElement>(".chat-view__scroll")!;
    let scrollHeight = 400;
    Object.defineProperties(scroll, {
      clientHeight: { value: 500, configurable: true },
      scrollHeight: { get: () => scrollHeight, configurable: true },
    });

    // Without overflow, neither upward wheel nor pointerdown detaches follow.
    fireEvent.wheel(scroll, { deltaY: -10 });
    expect(scroll.style.overflowAnchor).toBe("none");
    const assistantText = screen.getByText("Streaming answer text");
    fireEvent.pointerDown(assistantText, { button: 0 });
    expect(scroll.style.overflowAnchor).toBe("none");

    // Once overflow exists, pinToBottom marks data-elo-auto-pin synchronously and clears it afterward.
    scrollHeight = 1400;
    scroll.scrollTop = 900;
    push({
      events: [
        { id: "u1", kind: "user", text: "Explain" },
        { id: "a1", kind: "assistant", text: "Streaming answer text" },
        { id: "a2", kind: "assistant", text: "Second streaming paragraph" },
      ],
    });
    expect(scroll.dataset.eloAutoPin).toBe("true");
    await waitFor(() => expect(scroll.dataset.eloAutoPin).toBeUndefined());

    // Clicking an interactive button inside a row does NOT release follow.
    const rowButton = container.querySelector<HTMLButtonElement>(".chat-row--user button")!;
    fireEvent.pointerDown(rowButton, { button: 0 });
    expect(scroll.style.overflowAnchor).toBe("none");

    // Pointerdown on non-interactive message text releases follow so drag-selecting never yanks text;
    // once streaming grows more than 100px past the viewport, Jump-to-Latest appears (A12).
    fireEvent.pointerDown(screen.getByText("Second streaming paragraph"), { button: 0 });
    expect(scroll.style.overflowAnchor).toBe("auto");
    scrollHeight = 2100;
    push({
      events: [
        { id: "u1", kind: "user", text: "Explain" },
        { id: "a1", kind: "assistant", text: "Streaming answer text" },
        { id: "a2", kind: "assistant", text: "Second streaming paragraph" },
        { id: "a3", kind: "assistant", text: "Third streaming paragraph" },
      ],
    });
    expect(container.querySelector('[data-chat="latest"].chat-view__latest')).toBeTruthy();
  });

  it("pins the earliest visible step while an expanded running process grows past 12 steps and keeps failure badges visible", () => {
    const user = { id: "u1", kind: "user" as const, text: "Run checks" };
    const makeTools = (count: number, failLast = false) =>
      Array.from({ length: count }, (_, i) => ({
        id: `t${i}`,
        kind: "tool" as const,
        name: "Read",
        text: `file-${i}.ts`,
        callID: `c${i}`,
        ...(failLast && i === count - 1 ? { toolStatus: "failed" as const } : {}),
      }));

    const { feed, push } = fakeFeed({
      status: "working",
      activeTurn: { id: "turn1", userEventId: "u1", startedAt: Date.now() },
      events: [user, ...makeTools(10)],
    });
    const { container } = render(<ChatView feed={feed} language="en" />);
    const summaryBtn = container.querySelector<HTMLButtonElement>(".chat-process__summary")!;
    fireEvent.click(summaryBtn);
    expect(container.querySelector('[data-run-item="t0"]')).toBeTruthy();

    // Grow to 15 steps while expanded: step t0 stays pinned instead of being evicted!
    push({ events: [user, ...makeTools(15)] });
    expect(container.querySelector('[data-run-item="t0"]')).toBeTruthy();
    expect(container.querySelector('[data-run-item="t14"]')).toBeTruthy();

    // Collapse with a failure: failure badge and detail remain visible.
    fireEvent.click(summaryBtn);
    push({ status: "idle", activeTurn: undefined, events: [user, ...makeTools(15, true)] });
    expect(container.querySelector(".chat-line__failed")).toHaveTextContent("1 failed");
    expect(container.querySelector(".chat-process__detail")).toHaveTextContent("15 steps");
  });

  it("shows the unified drop overlay and attaches dropped image files from the composer into the attachment strip", async () => {
    const { feed } = fakeFeed();
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:dropped");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    try {
      const { container } = render(<ChatView feed={feed} language="en" />);
      const composer = container.querySelector<HTMLElement>(".chat-composer")!;
      const image = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "dropped.png", { type: "image/png" });
      fireEvent.dragEnter(composer, {
        dataTransfer: { types: ["Files"], items: [{ kind: "file", type: "image/png" }] },
      });
      expect(screen.getByTestId("attachment-drop-overlay")).toBeInTheDocument();

      fireEvent.drop(composer, { dataTransfer: { types: ["Files"], files: [image] } });
      expect(screen.queryByTestId("attachment-drop-overlay")).toBeNull();
      expect(await screen.findByAltText("dropped.png")).toBeInTheDocument();

      const removeBtn = screen.getByRole("button", { name: "Remove image" });
      fireEvent.click(removeBtn);
      expect(screen.queryByAltText("dropped.png")).toBeNull();
    } finally {
      create.mockRestore();
      revoke.mockRestore();
    }
  });

  it("shows a readable status hint when clicking Stop during the post-send guard window and stops on the second click", async () => {
    const { feed, push } = fakeFeed({ status: "idle" });
    render(<ChatView feed={feed} language="en" />);
    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "Start task" } });
    await act(async () => {
      fireEvent.keyDown(box, { key: "Enter" });
    });
    push({ status: "working", events: [{ id: "u1", kind: "user", text: "Start task" }] });

    const stopBtn = screen.getByRole("button", { name: "Stop" });
    fireEvent.click(stopBtn);
    expect(feed.stop).not.toHaveBeenCalled();
    expect(screen.getByText("Starting — click again to stop")).toHaveAttribute("role", "status");

    fireEvent.click(stopBtn);
    await waitFor(() => expect(feed.stop).toHaveBeenCalledOnce());
  });

  it("uses WAAPI flash without forced reflow and respects reduced motion on citation jump", () => {
    const { feed } = fakeFeed({
      events: [{ id: "a1", kind: "assistant", text: "Important guidance for retries." }],
    });
    const { container } = render(<ChatView feed={feed} language="en" />);
    const row = container.querySelector<HTMLElement>('.chat-row--assistant[data-row="a1"]')!;
    const scrollIntoView = vi.fn();
    const cancel = vi.fn();
    const animate = vi.fn(() => ({ cancel }));
    row.scrollIntoView = scrollIntoView;
    Object.defineProperty(row, "animate", { value: animate, configurable: true });

    const textNode = row.querySelector("p")?.firstChild as Text;
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, 18);
    range.getClientRects = () =>
      ({
        length: 1,
        0: new DOMRect(60, 120, 140, 20),
        item: () => new DOMRect(60, 120, 140, 20),
        [Symbol.iterator]: function* () {
          yield new DOMRect(60, 120, 140, 20);
        },
      }) as unknown as DOMRectList;
    const selSpy = vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      toString: () => "Important guidance",
      getRangeAt: () => range,
      removeAllRanges: vi.fn(),
    } as unknown as Selection);
    try {
      fireEvent(document, new Event("selectionchange"));
      fireEvent.click(screen.getByRole("button", { name: "Cite" }));
    } finally {
      selSpy.mockRestore();
    }

    // Normal motion: smooth scroll + WAAPI flash.
    const jumpBtn = screen.getByRole("button", { name: /Jump to source message/i });
    fireEvent.click(jumpBtn);
    expect(scrollIntoView).toHaveBeenLastCalledWith({ behavior: "smooth", block: "center" });
    expect(animate).toHaveBeenCalledTimes(1);

    // Reduced motion: instant scroll + skips WAAPI flash.
    const root = document.documentElement;
    const prev = root.dataset.reduceEffects;
    root.dataset.reduceEffects = "true";
    try {
      fireEvent.click(jumpBtn);
      expect(scrollIntoView).toHaveBeenLastCalledWith({ behavior: "instant", block: "center" });
      expect(animate).toHaveBeenCalledTimes(1);
      expect(cancel).toHaveBeenCalledTimes(1);
    } finally {
      if (prev === undefined) delete root.dataset.reduceEffects;
      else root.dataset.reduceEffects = prev;
    }
  });

  it("defers CitationSelectionBar until pointerup during drag selection and re-syncs on scrollend", () => {
    const callbacks: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      callbacks.push(cb);
      return callbacks.length;
    });
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
    const { feed } = fakeFeed({
      events: [{ id: "a-drag", kind: "assistant", text: "Drag across this sentence cleanly." }],
    });
    const { container } = render(<ChatView feed={feed} language="en" />);
    const scroll = container.querySelector<HTMLElement>(".chat-view__scroll")!;
    const row = container.querySelector<HTMLElement>('.chat-row--assistant[data-row="a-drag"]')!;
    const textNode = row.querySelector("p")?.firstChild as Text;
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, 11);
    const firstLineRect = new DOMRect(90, 140, 100, 18);
    range.getClientRects = () =>
      ({
        length: 1,
        0: firstLineRect,
        item: () => firstLineRect,
        [Symbol.iterator]: function* () {
          yield firstLineRect;
        },
      }) as unknown as DOMRectList;
    const selSpy = vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      toString: () => "Drag across",
      getRangeAt: () => range,
      removeAllRanges: vi.fn(),
    } as unknown as Selection);
    try {
      // Mid-drag selectionchange does NOT show toolbar until pointerup + rAF.
      fireEvent.pointerDown(scroll, { button: 0 });
      fireEvent(document, new Event("selectionchange"));
      expect(screen.queryByRole("toolbar", { name: "Cite selected text" })).toBeNull();

      fireEvent.pointerUp(window);
      expect(callbacks.length).toBeGreaterThan(0);
      act(() => {
        callbacks.pop()!(0);
      });
      const toolbar = screen.getByRole("toolbar", { name: "Cite selected text" });
      expect(toolbar).toBeVisible();
      expect(toolbar.style.top).toBe("100px");

      // Scroll hides toolbar; scrollend re-syncs it back into view.
      fireEvent.scroll(scroll);
      expect(screen.queryByRole("toolbar", { name: "Cite selected text" })).toBeNull();
      fireEvent(scroll, new Event("scrollend"));
      expect(screen.getByRole("toolbar", { name: "Cite selected text" })).toBeVisible();
    } finally {
      selSpy.mockRestore();
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
    }
  });

  it("offers a 5s inline Undo toast on queue removal that restores live without polluting PromptStashStore and falls back cleanly to composer draft", async () => {
    const stashStore = new PromptStashStore(undefined);
    const queueRemove = vi.fn(async () => undefined);
    const queueReorder = vi.fn(async () => undefined);
    const initialQueue = [
      { id: "q1", text: "First follow-up", imageCount: 0, createdAt: "2026-01-01T00:00:00Z" },
      { id: "q2", text: "Second follow-up", imageCount: 0, createdAt: "2026-01-01T00:00:01Z" },
    ];
    const { feed, push } = fakeFeed({ status: "working", queuedMessages: initialQueue });
    const fullFeed = { ...feed, queueRemove, queueReorder };

    render(<ChatView feed={fullFeed} language="en" stashStore={stashStore} />);

    // Remove first queued item while working -> inline Undo toast appears, PromptStashStore untouched.
    fireEvent.click(screen.getAllByRole("button", { name: "Delete" })[0]!);
    await waitFor(() => expect(queueRemove).toHaveBeenCalledWith("q1"));
    push({ queuedMessages: [initialQueue[1]!] });

    expect(stashStore.list()).toHaveLength(0);
    const undoBtn = await screen.findByRole("button", { name: "Undo" });
    expect(undoBtn.closest('[role="status"]')).toHaveTextContent("Removed from queue · First follow-up");

    // Clicking Undo re-enqueues via feed.send(..., { mode: "queue" }) and restores original index on arrival.
    fireEvent.click(undoBtn);
    await waitFor(() => expect(feed.send).toHaveBeenCalledWith("First follow-up", [], { mode: "queue" }));
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    push({
      queuedMessages: [
        initialQueue[1]!,
        { id: "q3", text: "First follow-up", imageCount: 0, createdAt: "2026-01-01T00:00:02Z" },
      ],
    });
    await waitFor(() => expect(queueReorder).toHaveBeenCalledWith("q3", 0));

    // When idle/paused, Undo falls back to restoring into the composer draft without losing existing typed text.
    push({ status: "idle", queuePaused: true, queuedMessages: [initialQueue[1]!] });
    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "Typed in composer" } });
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(queueRemove).toHaveBeenCalledWith("q2"));
    push({ queuedMessages: [] });

    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    expect(feed.send).toHaveBeenCalledTimes(1);
    expect(box).toHaveValue("Typed in composer\nSecond follow-up");
    expect(stashStore.list()).toHaveLength(0);
  });

  it("auto-dismisses the queue removal Undo toast after 5 seconds", async () => {
    vi.useFakeTimers();
    try {
      const queueRemove = vi.fn(async () => undefined);
      const { feed } = fakeFeed({
        status: "working",
        queuedMessages: [
          { id: "q-exp", text: "Temporary queued item", imageCount: 0, createdAt: "2026-01-01T00:00:00Z" },
        ],
      });
      render(<ChatView feed={{ ...feed, queueRemove }} language="zh-CN" />);

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "删除" }));
      });
      expect(screen.getByRole("button", { name: "撤销" })).toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(4999);
      });
      expect(screen.getByRole("button", { name: "撤销" })).toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(screen.queryByRole("button", { name: "撤销" })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders Jump-to-Latest with an inline SVG arrow and a live indicator dot while working", () => {
    const { feed, push } = fakeFeed({
      status: "working",
      events: [
        { id: "u1", kind: "user", text: "Stream response" },
        { id: "a1", kind: "assistant", text: "Streaming..." },
      ],
    });
    const { container } = render(<ChatView feed={feed} language="en" />);
    const scroll = container.querySelector<HTMLElement>(".chat-view__scroll")!;
    Object.defineProperties(scroll, { clientHeight: { value: 500 }, scrollHeight: { value: 1500 } });
    scroll.scrollTop = 1000;
    fireEvent.wheel(scroll, { deltaY: -1 });
    scroll.scrollTop = 800;
    fireEvent.scroll(scroll);

    const latestBtn = container.querySelector<HTMLButtonElement>('[data-chat="latest"].chat-view__latest')!;
    expect(latestBtn).toBeTruthy();
    expect(latestBtn).toHaveAttribute("data-live", "true");
    expect(latestBtn.textContent).not.toContain("↓");
    expect(latestBtn.querySelector(".chat-view__latest-dot")).toBeTruthy();
    const arrow = latestBtn.querySelector("svg.chat-view__latest-arrow");
    expect(arrow).toBeTruthy();
    expect(arrow).toHaveAttribute("aria-hidden", "true");

    push({ status: "idle" });
    expect(latestBtn).not.toHaveAttribute("data-live");
    expect(latestBtn.querySelector(".chat-view__latest-dot")).toBeNull();
    expect(latestBtn.querySelector("svg.chat-view__latest-arrow")).toBeTruthy();
  });

  it("keeps historical turn-end markers and turn rail stable across tail token streaming and updates on turn settlement", () => {
    const at = new Date().toISOString();
    let events: ChatSnapshot["events"] = [
      { id: "u1", kind: "user", text: "First question" },
      { id: "a1", kind: "assistant", text: "First answer", at },
      { id: "u2", kind: "user", text: "Second question" },
      { id: "a2", kind: "assistant", text: "Part 1", at },
    ];
    const { feed, push } = fakeFeed({ status: "working", events });
    const { container } = render(<ChatView feed={feed} language="en" />);

    const turnEnds = () =>
      [...container.querySelectorAll<HTMLElement>(".chat-row--turn-end")].map((row) => row.dataset.row);
    expect(turnEnds()).toEqual(["a1"]);
    expect(container.querySelectorAll(".chat-turn-rail__track button")).toHaveLength(2);

    // Stream tokens in place via applyRows so history reference stays stable.
    events = applyRows(events, { upsert: [{ id: "a2", kind: "assistant", text: "Part 1 Part 2", at }] });
    push({ events, status: "working" });
    events = applyRows(events, { upsert: [{ id: "a2", kind: "assistant", text: "Part 1 Part 2 Part 3", at }] });
    push({ events, status: "working" });
    expect(turnEnds()).toEqual(["a1"]);
    expect(container.querySelectorAll(".chat-turn-rail__track button")).toHaveLength(2);

    // Settling the turn promotes a2 to a turn-end footer row.
    push({ events, status: "idle" });
    expect(turnEnds()).toEqual(["a1", "a2"]);
  });

  it("emits standard data-chat markers, toggles .chat-view--virtual only when virtualized, and obeys IME/Esc/force-stop", async () => {
    vi.useFakeTimers();
    try {
      const at = new Date().toISOString();
      const { feed, push } = fakeFeed({
        status: "idle",
        events: [
          { id: "u1", kind: "user", text: "First" },
          { id: "t1", kind: "tool", name: "Read", text: "a.ts", callID: "c1" },
          { id: "r1", kind: "result", text: "ok", callID: "c1" },
          { id: "a1", kind: "assistant", text: "Answer 1", at },
          { id: "u2", kind: "user", text: "Second" },
          { id: "a2", kind: "assistant", text: "Answer 2", at },
        ],
      });
      const { container } = render(<ChatView feed={feed} language="zh-CN" />);
      const root = container.querySelector(".chat-view")!;
      expect(root).not.toHaveClass("chat-view--virtual");
      expect(container.querySelector('[data-chat="scroller"]')).toBe(container.querySelector(".chat-view__scroll"));
      const turnEls = container.querySelectorAll('[data-chat="turn"]');
      expect(turnEls).toHaveLength(2);
      expect(turnEls[0]).not.toHaveAttribute("data-latest");
      expect(turnEls[1]).toHaveAttribute("data-latest");
      expect(container.querySelectorAll('[data-chat="mine"]')).toHaveLength(2);
      expect(container.querySelectorAll('[data-chat="step"]').length).toBeGreaterThanOrEqual(1);
      // A7: One actions toolbar per finished turn.
      expect(container.querySelectorAll('[data-chat="actions"]')).toHaveLength(2);

      const composer = container.querySelector<HTMLTextAreaElement>('[data-chat="composer"]')!;
      expect(composer).toBe(screen.getByRole("textbox"));
      expect(container.querySelector('[data-chat="send"]')).toBeTruthy();

      // F22: Chinese IME keyCode 229 / isComposing must NEVER trigger send.
      fireEvent.change(composer, { target: { value: "草稿" } });
      fireEvent.keyDown(composer, { key: "Enter", keyCode: 229 });
      fireEvent.keyDown(composer, { key: "Enter", isComposing: true });
      expect(feed.send).not.toHaveBeenCalled();

      // Running turn exposes data-chat="stop"; Esc during IME does NOT stop, normal Esc stops while preserving draft.
      push({ status: "working" });
      expect(container.querySelector('[data-chat="stop"]')).toBeTruthy();
      fireEvent.keyDown(composer, { key: "Escape", keyCode: 229 });
      fireEvent.keyDown(composer, { key: "Escape", isComposing: true });
      expect(feed.stop).not.toHaveBeenCalled();

      await act(async () => {
        fireEvent.keyDown(composer, { key: "Escape" });
      });
      expect(feed.stop).toHaveBeenCalledTimes(1);
      expect(composer).toHaveValue("草稿");

      // A9: After 10s of stopping while still running, force-stop becomes available.
      const stopBtn = container.querySelector<HTMLButtonElement>('[data-chat="stop"]')!;
      expect(stopBtn).toBeDisabled();
      expect(stopBtn).toHaveAttribute("aria-label", "正在停止…");
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      expect(stopBtn).toBeEnabled();
      expect(stopBtn).toHaveAttribute("data-force", "true");
      expect(stopBtn).toHaveAttribute("aria-label", "强制停止");
      await act(async () => {
        fireEvent.click(stopBtn);
      });
      expect(feed.stop).toHaveBeenCalledTimes(2);

      // Virtualized long conversation adds .chat-view--virtual.
      push({
        status: "idle",
        events: Array.from({ length: 60 }, (_, i) => ({ id: `m${i}`, kind: "assistant" as const, text: `Row ${i}` })),
      });
      expect(root).toHaveClass("chat-view--virtual");
    } finally {
      vi.useRealTimers();
    }
  });

  it("freezes auto-scroll during text selection, ignores shrink while following, and restores reading position on visibility toggle (A12/A13)", () => {
    const { feed, push } = fakeFeed({
      status: "working",
      events: [{ id: "a1", kind: "assistant", text: "Selectable output line" }],
    });
    const { container, rerender } = render(<ChatView feed={feed} language="en" visible />);
    const scroll = container.querySelector<HTMLElement>('[data-chat="scroller"]')!;
    let scrollHeight = 1200;
    let clientHeight = 500;
    Object.defineProperties(scroll, {
      clientHeight: { get: () => clientHeight, configurable: true },
      scrollHeight: { get: () => scrollHeight, configurable: true },
    });
    scroll.scrollTop = 700;
    fireEvent.scroll(scroll);

    // A12: Shrink while following does NOT detach.
    scrollHeight = 1000;
    scroll.scrollTop = 500;
    fireEvent.scroll(scroll);
    expect(scroll.style.overflowAnchor).toBe("none");

    // A12: Selection inside scroller freezes auto-scroll until cleared.
    const textNode = container.querySelector("p")?.firstChild as Text;
    const selSpy = vi.spyOn(document, "getSelection").mockReturnValue({
      isCollapsed: false,
      rangeCount: 0,
      toString: () => "",
      anchorNode: textNode,
      focusNode: textNode,
    } as unknown as Selection);
    try {
      fireEvent(document, new Event("selectionchange"));
      scrollHeight = 1800;
      push({ events: [{ id: "a1", kind: "assistant", text: "Selectable output line + more" }] });
      expect(scroll.scrollTop).toBe(500);
    } finally {
      selSpy.mockRestore();
    }
    fireEvent(document, new Event("selectionchange"));
    expect(scroll.scrollTop).toBe(1800);

    // A13: Detached reading position survives hiding and showing synchronously on first frame.
    scroll.scrollTop = 320;
    fireEvent.scroll(scroll);
    expect(scroll.style.overflowAnchor).toBe("auto");
    rerender(<ChatView feed={feed} language="en" visible={false} />);
    scroll.scrollTop = 0;
    rerender(<ChatView feed={feed} language="en" visible />);
    expect(scroll.scrollTop).toBe(320);
    expect(scroll.style.overflowAnchor).toBe("auto");
    expect(container.querySelector('[data-chat="latest"]')).toBeTruthy();
  });
});
