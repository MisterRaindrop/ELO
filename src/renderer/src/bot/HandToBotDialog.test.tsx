// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, configure, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { botChannels } from "../../../shared/bot-contracts";
import { botViewChannels } from "../../../shared/bot-views";
import { HandToBotDialog } from "./HandToBotDialog";
import { panelWorld } from "./panel/panel.test-support";

configure({ asyncUtilTimeout: 5_000 });
afterEach(cleanup);

const draft = (name: string) => ({ name, avatar: "fox", avatarKind: "animal" as const, responsibility: `${name}的职责`, environment: "本机" });

function setup() {
  const world = panelWorld();
  const invoke = vi.fn((channel: string, payload?: unknown): Promise<unknown> => (channel === botChannels.snapshot
    ? Promise.resolve(world.repository.snapshot())
    : world.client.invoke(channel, payload)));
  // The dialog's invoke is generic; the mock answers whatever each channel returns.
  return { world, invoke, typedInvoke: invoke as unknown as <T>(channel: string, payload?: unknown) => Promise<T> };
}

describe("HandToBotDialog", () => {
  it("hands the sessions to the picked Bot with what it should do, and opens its chat", async () => {
    const { world, invoke, typedInvoke } = setup();
    const { bot, conversation } = world.repository.createBot(draft("小助手"));
    world.repository.createBot(draft("审查员"));
    const onHanded = vi.fn();
    render(<HandToBotDialog request={{ label: "后端", targets: [{ hostId: "h1", sessionId: "s1", label: "api" }, { hostId: "h1", sessionId: "s2", label: "worker" }], taskIds: ["t1"] }}
      invoke={typedInvoke} onClose={vi.fn()} onHanded={onHanded} />);
    expect(screen.getByRole("dialog", { name: "把「后端」交给 Bot" })).toBeInTheDocument();
    expect(screen.getByText("这 2 个会话会关联到所选 Bot 的对话里，Bot 会接着看它们的进展。")).toBeInTheDocument();
    const submit = screen.getByRole("button", { name: "交给它" });
    expect(submit).toBeDisabled();
    fireEvent.click(await screen.findByRole("radio", { name: "小助手" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "让 CI 变绿" } });
    fireEvent.click(submit);
    await waitFor(() => expect(onHanded).toHaveBeenCalledWith({ conversationId: conversation.id, item: { uid: expect.any(String), number: 1 }, linked: 2 }));
    expect(invoke).toHaveBeenCalledWith(botViewChannels.handToBot, {
      botId: bot.id, label: "后端", goal: "让 CI 变绿", taskIds: ["t1"],
      targets: [{ hostId: "h1", sessionId: "s1", label: "api" }, { hostId: "h1", sessionId: "s2", label: "worker" }],
    });
    expect(world.woken).toHaveLength(1);
  });

  it("marks a Bot that has these sessions already, and shows why a hand-over failed", async () => {
    const { world, invoke, typedInvoke } = setup();
    const { conversation } = world.repository.createBot(draft("小助手"));
    world.repository.setConversationOptions(conversation.id, { linkedTargets: [{ hostId: "h1", sessionId: "s1" }] });
    world.repository.createBot(draft("审查员"));
    const onClose = vi.fn();
    render(<HandToBotDialog request={{ label: "api", targets: [{ hostId: "h1", sessionId: "s1" }] }} invoke={typedInvoke} onClose={onClose} onHanded={vi.fn()} />);
    expect(await screen.findByRole("radio", { name: "小助手" })).toBeDisabled();
    expect(screen.getByText("已关联")).toBeInTheDocument();
    invoke.mockImplementationOnce(() => Promise.reject(new Error("Error invoking remote method 'bot:hand-to-bot': Error: 审查员 的对话最多关联 50 个会话")));
    fireEvent.click(screen.getByRole("radio", { name: "审查员" }));
    fireEvent.click(screen.getByRole("button", { name: "交给它" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("审查员 的对话最多关联 50 个会话");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });

  it("keeps focus through a pending handoff, ignores Esc while busy and returns to the opener", async () => {
    const { world, invoke, typedInvoke } = setup();
    world.repository.createBot(draft("审查员"));
    const onClose = vi.fn();
    const { rerender } = render(<button type="button">Open</button>);
    const opener = screen.getByRole("button", { name: "Open" });
    opener.focus();
    rerender(<>
      <button type="button">Open</button>
      <HandToBotDialog
        request={{ label: "api", targets: [{ hostId: "h1", sessionId: "s1" }] }}
        invoke={typedInvoke} onClose={onClose} onHanded={vi.fn()}
      />
    </>);
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveFocus();
    const first = await screen.findByRole("radio", { name: "审查员" });
    fireEvent.click(first);
    const submit = screen.getByRole("button", { name: "交给它" });
    first.focus();
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(submit).toHaveFocus();
    fireEvent.keyDown(submit, { key: "Tab" });
    expect(first).toHaveFocus();
    let fail!: () => void;
    invoke.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error("Offline")); }));
    fireEvent.click(submit);
    expect(dialog).toHaveFocus();
    expect(fireEvent.keyDown(dialog, { key: "Escape" })).toBe(false);
    fireEvent.mouseDown(dialog.parentElement!);
    expect(onClose).not.toHaveBeenCalled();
    fail();
    expect(await screen.findByRole("alert")).toHaveTextContent("Offline");
    expect(first).toBeChecked();
    fireEvent.keyDown(dialog, { key: "Escape", isComposing: true });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
    rerender(<button type="button">Open</button>);
    expect(opener).toHaveFocus();
  });

  it("loads the Bot snapshot only once when falling back to window.moshi.invoke", async () => {
    const { world } = setup();
    world.repository.createBot(draft("小助手"));
    const bridgeInvoke = vi.fn((channel: string): Promise<unknown> =>
      channel === botChannels.snapshot ? Promise.resolve(world.repository.snapshot()) : Promise.resolve(undefined),
    );
    const prevMoshi = (window as { moshi?: unknown }).moshi;
    Object.defineProperty(window, "moshi", {
      value: { invoke: bridgeInvoke },
      configurable: true,
      writable: true,
    });
    try {
      render(
        <HandToBotDialog
          request={{ label: "api", targets: [{ hostId: "h1", sessionId: "s1" }] }}
          onClose={vi.fn()}
          onHanded={vi.fn()}
        />,
      );
      expect(await screen.findByRole("radio", { name: "小助手" })).toBeInTheDocument();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(bridgeInvoke.mock.calls.filter(([ch]) => ch === botChannels.snapshot)).toHaveLength(1);
    } finally {
      Object.defineProperty(window, "moshi", {
        value: prevMoshi,
        configurable: true,
        writable: true,
      });
    }
  });
});
