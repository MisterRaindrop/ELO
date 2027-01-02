// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DailyChatCreateAndSendResponse,
  DailyChatModelOption,
  DailyChatSnapshotPatch,
} from "../../../shared/daily-chat";
import { useDailyChats, type DailyChatClient } from "../daily-chat/use-daily-chats";
import {
  clampFloatingChatBounds,
  defaultFloatingChatBounds,
  FloatingChatWindow,
  type FloatingChatWindowProps,
} from "./FloatingChatWindow";

const native: DailyChatModelOption = {
  id: "codex",
  model: "gpt",
  label: "GPT",
  provider: "codex",
  driver: "codex",
  status: "ready",
  isDefault: true,
  providerLabel: "Codex",
  providerLabelEn: "Codex",
  binding: { kind: "cli", provider: "codex", model: "gpt", accountId: "system" },
  capabilities: {
    supportsEffort: true,
    supportedEfforts: ["low", "medium", "high", "xhigh"],
    supportsImages: true,
    supportsTools: true,
    resumeMode: "native",
  },
};
const api: DailyChatModelOption = {
  id: "api",
  model: "r1",
  label: "DeepSeek R1",
  provider: "deepseek",
  driver: "api",
  status: "ready",
  providerLabel: "DeepSeek",
  providerLabelEn: "DeepSeek",
  binding: { kind: "api", provider: "deepseek", model: "r1", endpointFingerprint: "key", endpointHost: "example.test" },
  capabilities: {
    supportsEffort: false,
    supportedEfforts: [],
    supportsImages: false,
    supportsTools: false,
    resumeMode: "local-jsonl",
  },
};
const created: DailyChatCreateAndSendResponse = {
  chat: {
    id: "floating",
    driver: "codex",
    binding: native.binding,
    title: "Chat",
    status: "working",
    pinned: false,
    createdAt: "",
    updatedAt: "",
    lastReplySeq: 0,
    readReplySeq: 0,
    unread: false,
    hasPendingPrompt: false,
  },
  turnId: "first",
  summaryVersion: 1,
};

function mockClient(models = [api, native]) {
  const unused = async (): Promise<never> => {
    throw new Error("Unexpected request");
  };
  const listeners = new Set<(patch: DailyChatSnapshotPatch) => void>();
  const createAndSend = vi.fn<DailyChatClient["createAndSend"]>().mockResolvedValue(created);
  const client = {
    list: vi.fn<DailyChatClient["list"]>().mockResolvedValue({ chats: [], summaryVersion: 1 }),
    models: vi.fn<DailyChatClient["models"]>().mockResolvedValue({ models }),
    createAndSend,
    send: vi.fn<DailyChatClient["send"]>().mockResolvedValue({ ...created, turnId: "next" }),
    snapshot: vi.fn<DailyChatClient["snapshot"]>().mockImplementation(async ({ chatId }) => ({
      chatId,
      snapshotVersion: 1,
      snapshot: {
        agent: "codex",
        status: "idle",
        hasEarlier: false,
        events: [{ id: "user:first", kind: "user", text: createAndSend.mock.calls.at(-1)![0].text }],
      },
    })),
    onDailyChatSnapshotPatch(listener: (patch: DailyChatSnapshotPatch) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    rename: unused,
    pin: unused,
    markRead: unused,
    delete: unused,
    promotePreview: unused,
    promoteExecute: unused,
    stop: vi.fn<DailyChatClient["stop"]>().mockResolvedValue(undefined),
    recover: unused,
    answer: unused,
  } satisfies DailyChatClient;
  return {
    ...client,
    listeners,
    push: (patch: DailyChatSnapshotPatch) =>
      act(() => {
        listeners.forEach((listener) => listener(patch));
      }),
  };
}

type Options = Partial<Omit<FloatingChatWindowProps, "dailyChats">>;

async function mount(initial: Options = {}, client = mockClient()) {
  const onClose = vi.fn();
  const onOpenSettings = vi.fn();
  function View(props: Options) {
    const dailyChats = useDailyChats(client);
    return (
      <FloatingChatWindow
        language="en"
        open
        dailyChats={dailyChats}
        onClose={onClose}
        onOpenSettings={onOpenSettings}
        {...initial}
        {...props}
      />
    );
  }
  const view = await act(async () => render(<View />));
  return {
    client,
    onClose,
    onOpenSettings,
    container: view.container,
    show: (props: Options) =>
      act(async () => {
        view.rerender(<View {...props} />);
      }),
  };
}

const dialog = () => screen.getByRole("dialog", { name: "Chat" });
const input = () => screen.getByRole("textbox");
const type = (value: string) => fireEvent.change(input(), { target: { value } });
const enter = () =>
  act(async () => {
    fireEvent.keyDown(input(), { key: "Enter" });
  });
const part = (name: string) => dialog().querySelector<HTMLElement>(`.floating-chat__${name}`)!;
function drag(target: Element, dx: number, dy: number) {
  fireEvent.pointerDown(target, { button: 0, clientX: 400, clientY: 200 });
  fireEvent.pointerMove(window, { clientX: 400 + dx, clientY: 200 + dy });
  fireEvent.pointerUp(window);
}

beforeEach(() => {
  vi.stubGlobal("innerWidth", 1200);
  vi.stubGlobal("innerHeight", 800);
  vi.stubGlobal("PointerEvent", MouseEvent);
  vi.stubGlobal("localStorage", { getItem: vi.fn().mockReturnValue(null), setItem: vi.fn() });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("floating chat bounds", () => {
  it("leaves room around the window and accounts for wide drawers on first open", () => {
    expect(defaultFloatingChatBounds(1200, 800, false)).toEqual({ left: 740, top: 88, width: 396, height: 372 });
    expect(defaultFloatingChatBounds(1200, 800, true)).toEqual({ left: 544, top: 88, width: 396, height: 372 });
    expect(defaultFloatingChatBounds(980, 540, true)).toEqual({ left: 520, top: 72, width: 396, height: 372 });
    expect(defaultFloatingChatBounds(700, 500, false)).toEqual({ left: 288, top: 64, width: 396, height: 372 });
  });

  it("clamps size before position, retaining the minimum size even in tiny viewports", () => {
    expect(clampFloatingChatBounds({ left: 900, top: 800, width: 20, height: 0 }, 900, 800)).toEqual({
      left: 564,
      top: 514,
      width: 320,
      height: 270,
    });
    expect(clampFloatingChatBounds({ left: -30, top: 200, width: 999, height: 800 }, 600, 400)).toEqual({
      left: 16,
      top: 16,
      width: 568,
      height: 368,
    });
    expect(defaultFloatingChatBounds(300, 240)).toEqual({ left: 16, top: 16, width: 320, height: 270 });
  });
});

describe("FloatingChatWindow", () => {
  it("renders compact attachments in an empty user bubble received from Daily Chat", async () => {
    const { client } = await mount();
    type("Start");
    await enter();
    client.push({
      chatId: "floating",
      snapshotVersion: 2,
      head: { agent: "codex", status: "idle" },
      upsert: [
        {
          id: "files",
          kind: "user",
          text: "",
          attachments: [
            {
              id: "doc",
              name: "summary.pdf",
              kind: "document",
              category: "pdf",
              sizeBytes: 10,
              hostPath: "/tmp/summary.pdf",
            },
          ],
        },
      ],
    });
    expect(screen.getByTestId("message-attachments")).toHaveTextContent("summary.pdf");
    expect(screen.getByTestId("message-attachments").closest(".floating-chat__bubble-user")).toBeInTheDocument();
  });

  it("portals a nonmodal Chat with an icon-only send button and keeps drafts while closed or suppressed", async () => {
    const { client, container, onClose, show } = await mount({ open: false, language: "zh-CN" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(client.models).not.toHaveBeenCalled();
    await show({ open: true, rightDrawerOpen: true, workContext: { repo: "ELO", branch: "v6" } });
    expect(dialog().parentElement).toBe(document.body);
    expect(container).toBeEmptyDOMElement();
    expect(dialog()).toHaveAttribute("aria-modal", "false");
    expect(dialog()).toHaveStyle({ left: "544px", top: "88px", width: "396px", height: "372px" });
    expect(dialog().style.bottom).toBe("");
    expect(dialog().style.right).toBe("");
    expect(part("title").textContent).toBe("Chat");
    expect(part("context-pill")).toHaveTextContent("ELO · ⎇ v6");
    expect(part("empty")).toHaveTextContent("借用当前上下文临时提问，不打断主执行流。");
    expect(part("empty-hint")).toHaveTextContent("按住顶部标题栏可任意拖动位置，右下角可自由拉伸大小。");
    expect(input()).toHaveFocus();
    expect(input()).toHaveAttribute("rows", "2");
    const send = screen.getByRole("button", { name: "发送" });
    expect(send).toBeDisabled();
    expect(send.textContent).toBe("");
    expect(send.querySelector("svg")).toHaveAttribute("width", "14");
    type("还没有发");
    fireEvent.click(screen.getByTitle("关闭 (⌘;)"));
    expect(onClose).toHaveBeenCalledOnce();
    await show({ open: false });
    expect(screen.queryByRole("dialog")).toBeNull();
    await show({ open: true, suppressed: true });
    expect(screen.queryByRole("dialog")).toBeNull();
    await show({ open: true, workContext: { branch: "next" } });
    expect(input()).toHaveValue("还没有发");
    expect(dialog().style.left).toBe("544px");
    expect(part("context-pill").textContent).toBe("⎇ next");
    expect(client.createAndSend).not.toHaveBeenCalled();
  });

  it("moves across the sidebar, resizes each edge and restores the exact custom bounds", async () => {
    const { show } = await mount();
    drag(part("title"), -650, 52);
    expect(dialog()).toHaveStyle({ left: "90px", top: "140px" });
    drag(part("resize-e"), 10, 50);
    expect(dialog()).toHaveStyle({ width: "406px", height: "372px" });
    drag(part("resize-s"), 50, 10);
    expect(dialog()).toHaveStyle({ width: "406px", height: "382px" });
    drag(part("resize-se"), 40, 20);
    const custom = { left: "90px", top: "140px", width: "446px", height: "402px" };
    expect(dialog()).toHaveStyle(custom);
    const expand = screen.getByTitle("Expand / Restore");
    drag(expand, 40, 60);
    fireEvent.doubleClick(expand);
    expect(dialog()).toHaveStyle(custom);
    fireEvent.doubleClick(part("header"));
    expect(dialog()).toHaveStyle({ left: "16px", top: "116px", width: "540px", height: "480px" });
    fireEvent.click(expand);
    expect(dialog()).toHaveStyle(custom);
    await show({ open: false });
    await show({ rightDrawerOpen: true });
    expect(dialog()).toHaveStyle(custom);
    fireEvent.click(screen.getByTitle("Expand / Restore"));
    expect(dialog()).toHaveStyle({ width: "540px", height: "480px" });
    fireEvent.doubleClick(part("title"));
    expect(dialog()).toHaveStyle(custom);
  });

  it("ends gestures on cancel or suppression and clamps on resize and reopening", async () => {
    const { show } = await mount();
    fireEvent.pointerDown(part("header"), { button: 0, clientX: 800, clientY: 100 });
    expect(dialog()).toHaveClass("floating-chat--dragging");
    fireEvent.pointerMove(window, { clientX: 0, clientY: 0 });
    fireEvent.pointerCancel(window);
    fireEvent.pointerMove(window, { clientX: 900, clientY: 500 });
    expect(dialog()).not.toHaveClass("floating-chat--dragging");
    expect(dialog()).toHaveStyle({ left: "16px", top: "16px" });
    fireEvent.pointerDown(part("resize-se"), { button: 0 });
    expect(dialog()).toHaveClass("floating-chat--resizing");
    await show({ suppressed: true });
    fireEvent.pointerMove(window, { clientX: 500, clientY: 400 });
    await show({});
    expect(dialog()).toHaveStyle({ width: "396px", height: "372px" });
    vi.stubGlobal("innerWidth", 400);
    fireEvent(window, new Event("resize"));
    expect(dialog().style.width).toBe("368px");
    await show({ open: false });
    vi.stubGlobal("innerHeight", 350);
    await show({});
    expect(dialog().style.height).toBe("318px");
  });

  it("sends context only on the first Enter, streams clean bubbles and resumes the same thread across projects", async () => {
    const { client, show } = await mount({ workContext: { hostName: "Mac", repo: "ELO", branch: "v6" } });
    expect(part("empty")).toHaveTextContent(
      "Ask a quick side question with current workspace context without interrupting the main flow.",
    );
    type("  ");
    await enter();
    type("What changed?\nSummarize it.");
    expect(fireEvent.keyDown(input(), { key: "Enter", shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(input(), { key: "Enter", isComposing: true })).toBe(true);
    expect(fireEvent.keyDown(input(), { key: "Enter", keyCode: 229 })).toBe(true);
    expect(client.createAndSend).not.toHaveBeenCalled();
    await enter();
    expect(client.createAndSend).toHaveBeenCalledExactlyOnceWith({
      draftId: expect.any(String),
      clientMessageId: expect.any(String),
      binding: { ...native.binding, effort: "auto" },
      permission: "read-only",
      text: "[Current workspace context: Mac / ELO (branch: v6)]\n\nWhat changed?\nSummarize it.",
    });
    expect(client.snapshot).toHaveBeenCalledWith({ chatId: "floating" });
    expect(input()).toHaveValue("");
    expect(part("bubble-user").textContent).toBe("What changed?\nSummarize it.");
    expect(dialog()).not.toHaveTextContent("Current workspace context");
    const log = screen.getByRole("log");
    Object.defineProperty(log, "scrollHeight", { value: 540 });
    client.push({
      chatId: "floating",
      snapshotVersion: 2,
      head: { agent: "codex", status: "working" },
      upsert: [
        { id: "reply", kind: "assistant", text: "One" },
        { id: "hidden", kind: "thinking", text: "internal" },
      ],
    });
    expect(part("bubble-assistant")).toHaveTextContent("One");
    expect(log.scrollTop).toBe(540);
    expect(log).not.toHaveTextContent("Working…");
    log.scrollTop = 100;
    fireEvent.scroll(log);
    expect(log).not.toHaveTextContent("internal");
    type("Details?");
    await enter();
    expect(client.send).not.toHaveBeenCalled();
    client.push({
      chatId: "floating",
      snapshotVersion: 3,
      head: { agent: "codex", status: "idle" },
      upsert: [{ id: "reply", kind: "assistant", text: "One file changed." }],
    });
    expect(log.scrollTop).toBe(100);
    expect(log.querySelectorAll(".floating-chat__bubble-assistant")).toHaveLength(1);
    await show({ suppressed: true });
    expect(client.listeners.size).toBe(0);
    await show({ workContext: { repo: "other", branch: "main" } });
    expect(part("bubble-assistant")).toHaveTextContent("One file changed.");
    expect(part("bubble-user")).not.toHaveTextContent("Current workspace context");
    expect(input()).toHaveValue("Details?");
    await enter();
    expect(client.send).toHaveBeenCalledExactlyOnceWith({
      chatId: "floating",
      text: "Details?",
      clientMessageId: expect.any(String),
      binding: { ...native.binding, effort: "auto" },
    });
    expect(client.createAndSend).toHaveBeenCalledOnce();
  });

  it("carries the exact unsent multiline draft to a new thread with the latest context on +", async () => {
    const { client, show } = await mount();
    type("First");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
    });
    const first = client.createAndSend.mock.calls[0][0];
    expect(first.text).toBe("First");
    await show({ workContext: { repo: "second" } });
    const draft = "QA 浮窗\n  line two\n第三行长文本过渡\nlast line  ";
    type(draft);
    fireEvent.click(screen.getByTitle("New chat"));
    expect(input()).toHaveValue(draft);
    expect(input()).toHaveFocus();
    expect(part("empty")).toBeInTheDocument();
    expect(screen.queryByText("First")).toBeNull();
    expect(client.listeners.size).toBe(0);
    await enter();
    const second = client.createAndSend.mock.calls[1][0];
    expect(second.draftId).not.toBe(first.draftId);
    expect(second.text).toBe("[Current workspace context: second]\n\n" + draft);
    expect(client.send).not.toHaveBeenCalled();
  });

  it("starts a blank chat immediately for a whitespace-only draft", async () => {
    await mount();
    type("First");
    await enter();
    type("  \n ");
    fireEvent.click(screen.getByTitle("New chat"));
    expect(input()).toHaveValue("");
    expect(part("empty")).toBeInTheDocument();
  });

  it("keeps an open model catalog on screen while the window moves", async () => {
    await mount();
    const trigger = screen.getByRole("button", { name: /Choose model/ });
    vi.spyOn(trigger, "getBoundingClientRect").mockImplementation(() => {
      const { left, top } = dialog().style;
      return new DOMRect(parseInt(left) + 25, parseInt(top) + 300, 180, 32);
    });
    fireEvent.click(trigger);
    const panel = screen.getByRole("dialog", { name: "Choose model" });
    vi.spyOn(panel, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 300, 280));
    fireEvent.click(screen.getByRole("button", { name: "Auto GPT" }));
    expect(panel.style.left).toBe("645px");
    drag(part("title"), -1000, -1000);
    expect(panel.style.left).toBe("8px");
    expect(panel.style.top).toBe("354px");
    fireEvent.click(screen.getByRole("button", { name: "Back to thinking effort" }));
    expect(screen.getByRole("slider")).toHaveFocus();
  });

  it("shows working and waiting states, retries a failed stop and preserves the next draft", async () => {
    const { client } = await mount({ language: "zh-CN" });
    type("第一轮");
    await enter();
    const patch = (snapshotVersion: number, status: "working" | "waiting" | "stopped") =>
      client.push({ chatId: "floating", snapshotVersion, head: { agent: "codex", status } });
    patch(2, "working");
    expect(screen.getByRole("log")).toHaveTextContent("正在处理");
    expect(screen.getByRole("status")).toHaveTextContent("正在工作…");
    type("下一轮");
    patch(3, "waiting");
    expect(screen.getByRole("log")).not.toHaveTextContent("正在处理");
    expect(screen.getByRole("status")).toHaveTextContent("等待你在 Chat 中回答");
    client.stop.mockRejectedValueOnce(new Error("Offline"));
    const stop = screen.getByRole("button", { name: "停止" });
    await act(async () => {
      fireEvent.click(stop);
    });
    expect(screen.getByRole("alert")).toHaveTextContent("Offline");
    expect(stop).toBeEnabled();
    await act(async () => {
      fireEvent.click(stop);
    });
    expect(client.stop).toHaveBeenCalledTimes(2);
    expect(client.stop).toHaveBeenLastCalledWith({ chatId: "floating" });
    patch(4, "stopped");
    expect(screen.getByRole("status")).toHaveTextContent("已中断这一轮");
    expect(stop).not.toBeInTheDocument();
    expect(input()).toHaveValue("下一轮");
    expect(part("send")).toBeEnabled();
  });

  it("queues a single stop before the first chat ID arrives", async () => {
    const { client } = await mount();
    let finish!: (result: DailyChatCreateAndSendResponse) => void;
    client.createAndSend.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    type("Question");
    await enter();
    expect(screen.getByRole("status")).toHaveTextContent("Sending…");
    const stop = screen.getByRole("button", { name: "Stop" });
    fireEvent.click(stop);
    expect(stop).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("Stopping…");
    await act(async () => {
      finish(created);
    });
    expect(client.stop).toHaveBeenCalledExactlyOnceWith({ chatId: "floating", turnId: "first" });
  });

  it("ignores a late first send after + and keeps the replacement draft", async () => {
    const { client } = await mount();
    let finish!: (result: DailyChatCreateAndSendResponse) => void;
    client.createAndSend.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    type("Old question");
    await enter();
    await enter();
    expect(client.createAndSend).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByTitle("New chat"));
    type("New draft");
    await act(async () => {
      finish(created);
    });
    expect(input()).toHaveValue("New draft");
    expect(client.snapshot).not.toHaveBeenCalled();
    expect(part("send")).toBeEnabled();
  });

  it("preserves a failed draft and retries the same delivery", async () => {
    const { client } = await mount();
    client.createAndSend.mockRejectedValueOnce(
      new Error("Error invoking remote method 'daily-chat:create-and-send': Error: Offline"),
    );
    type("Retry me");
    await enter();
    expect(screen.getByRole("alert").textContent).toBe("Offline");
    expect(input()).toHaveValue("Retry me");
    await enter();
    expect(client.createAndSend.mock.calls[1]).toEqual(client.createAndSend.mock.calls[0]);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(part("bubble-user")).toHaveTextContent("Retry me");
  });

  it("catches up on replies received while closed and keeps indentation on a retried follow-up", async () => {
    const { client, show } = await mount();
    type("First");
    await enter();
    await show({ open: false });
    expect(client.listeners.size).toBe(0);
    client.snapshot.mockResolvedValueOnce({
      chatId: "floating",
      snapshotVersion: 2,
      snapshot: {
        agent: "codex",
        status: "idle",
        hasEarlier: false,
        events: [
          { id: "user:first", kind: "user", text: "First" },
          { id: "answer", kind: "assistant", text: "Ready" },
        ],
      },
    });
    await show({});
    expect(part("bubble-assistant")).toHaveTextContent("Ready");
    expect(client.listeners.size).toBe(1);
    client.send.mockRejectedValueOnce(new Error("Disconnected"));
    type("    code block\n    second line");
    await enter();
    expect(screen.getByRole("alert")).toHaveTextContent("Disconnected");
    expect(input()).toHaveValue("    code block\n    second line");
    await enter();
    expect(client.send.mock.calls[1]).toEqual(client.send.mock.calls[0]);
    expect(client.send.mock.calls[1][0].text).toBe("    code block\n    second line");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(input()).toHaveValue("");
  });

  it("retains effort across closing, switches models for follow-ups, and lets the picker consume Escape first", async () => {
    const { client, onClose, show } = await mount({ language: "zh-CN" });
    const trigger = screen.getByRole("button", { name: "选择模型 · GPT · 思考深度 自动" });
    expect(part("pickers")).toContainElement(trigger);
    fireEvent.click(trigger);
    const slider = screen.getByRole("slider", { name: "思考深度" });
    for (const level of ["低", "中", "高", "极高"]) {
      fireEvent.keyDown(slider, { key: "ArrowRight" });
      expect(slider).toHaveAttribute("aria-valuetext", level);
    }
    fireEvent.keyDown(slider, { key: "Escape" });
    expect(screen.queryByRole("slider")).toBeNull();
    expect(trigger).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
    await show({ open: false });
    await show({});
    expect(screen.getByRole("button", { name: "选择模型 · GPT · 思考深度 极高" })).toBeInTheDocument();
    type("分析一下");
    await enter();
    expect(client.createAndSend.mock.calls[0][0].binding).toEqual({ ...native.binding, effort: "xhigh" });
    fireEvent.click(screen.getByRole("button", { name: /选择模型/ }));
    fireEvent.click(screen.getByRole("button", { name: "极高 GPT" }));
    const picker = screen.getByRole("dialog", { name: "选择模型" });
    fireEvent.click(within(picker).getByRole("button", { name: "DeepSeek R1" }));
    expect(screen.getByRole("button", { name: "选择模型 · DeepSeek R1" })).toBeInTheDocument();
    type("换一个模型");
    await enter();
    expect(client.send.mock.calls[0][0].binding).toEqual(api.binding);
  });

  it.each(["neon-xhigh", "missing"])("restores %s within Antigravity", async (id) => {
    const family: DailyChatModelOption = {
      ...native,
      id: JSON.stringify(["antigravity", "system", "neon"]),
      model: "neon",
      label: "Neon",
      provider: "antigravity",
      driver: "antigravity",
      variants: { xhigh: "neon-xhigh" },
      binding: { kind: "cli", provider: "antigravity", accountId: "system", model: "neon" },
    };
    vi.mocked(localStorage.getItem).mockReturnValue(
      JSON.stringify({ modelId: JSON.stringify(["antigravity", "system", id]), effort: "high" }),
    );
    const { client } = await mount({}, mockClient([native, family]));
    type("Question");
    await enter();
    expect(client.createAndSend.mock.calls[0][0].binding).toEqual({
      ...family.binding,
      effort: id === "missing" ? "auto" : "xhigh",
    });
  });

  it("uses a saved model, drops unsupported effort and omits native permissions for API chats", async () => {
    vi.mocked(localStorage.getItem).mockReturnValue(JSON.stringify({ modelId: api.id, effort: "high" }));
    const { client } = await mount();
    expect(screen.getByRole("button", { name: "Choose model · DeepSeek R1" })).toBeInTheDocument();
    type("Question");
    await enter();
    const request = client.createAndSend.mock.calls[0][0];
    expect(request.binding).toEqual(api.binding);
    expect(request).not.toHaveProperty("permission");
  });

  it("offers catalog refresh and provider settings when no model is available", async () => {
    const { client, onOpenSettings } = await mount({}, mockClient([]));
    type("Keep this draft");
    expect(part("send")).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Choose model" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh catalog" }));
    });
    expect(client.models).toHaveBeenLastCalledWith({ refresh: true });
    fireEvent.click(screen.getByRole("button", { name: "Open settings" }));
    expect(onOpenSettings).toHaveBeenCalledWith("providerAccounts");
    expect(input()).toHaveValue("Keep this draft");
  });

  it("exposes data-chat markers, guards Escape during IME, and supports calm non-fighting scroll with Jump-to-Latest", async () => {
    const { client, onClose } = await mount({ language: "zh-CN" });
    expect(dialog().querySelector('[data-chat="scroller"]')).toBe(screen.getByRole("log"));
    expect(dialog().querySelector('[data-chat="composer"]')).toBe(input());
    expect(dialog().querySelector('[data-chat="send"]')).toBe(part("send"));

    // F22: Escape while IME composing does not close the floating window.
    fireEvent.keyDown(input(), { key: "Escape", keyCode: 229 });
    fireEvent.keyDown(input(), { key: "Escape", isComposing: true });
    expect(onClose).not.toHaveBeenCalled();

    type("看看进度");
    await enter();
    client.push({
      chatId: "floating",
      snapshotVersion: 2,
      head: { agent: "codex", status: "working" },
      upsert: [{ id: "a1", kind: "assistant", text: "第一段输出" }],
    });
    expect(dialog().querySelector('[data-chat="stop"]')).toBeTruthy();
    expect(dialog().querySelectorAll('[data-chat="turn"]')).toHaveLength(1);
    expect(dialog().querySelector('[data-chat="turn"]')).toHaveAttribute("data-latest");
    expect(dialog().querySelector('[data-chat="mine"]')).toBe(part("bubble-user"));

    const log = screen.getByRole("log");
    Object.defineProperties(log, {
      clientHeight: { value: 200, configurable: true },
      scrollHeight: { value: 800, configurable: true },
    });
    log.scrollTop = 600;
    fireEvent.wheel(log, { deltaY: -10 });
    expect(log.style.overflowAnchor).toBe("auto");
    log.scrollTop = 450;
    fireEvent.scroll(log);
    const latestBtn = dialog().querySelector<HTMLButtonElement>('[data-chat="latest"]')!;
    expect(latestBtn).toBeTruthy();
    fireEvent.click(latestBtn);
    expect(log.scrollTop).toBe(800);
    expect(dialog().querySelector('[data-chat="latest"]')).toBeNull();
  });
});
