// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotWorkspace } from "../BotWorkspace";
import { localBotClient } from "../local-bot-client.test-support";
import { endSessionDrag, readSessionDrag, SESSION_DRAG_TYPE, startSessionDrag } from "../../terminal/session-drag";

const key = "moshi-hub.bot-sidebar-view";
beforeEach(() => {
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v), removeItem: (k: string) => saved.delete(k) });
});
afterEach(() => { cleanup(); endSessionDrag(); vi.unstubAllGlobals(); });
function transfer() {
  const values = new Map<string, string>();
  return { effectAllowed: "none", dropEffect: "none", setData: (k: string, v: string) => { values.set(k, v); }, getData: (k: string) => values.get(k) ?? "", get types() { return [...values.keys()]; } } as unknown as DataTransfer;
}
const rows = () => [...document.querySelectorAll<HTMLElement>(".bot-conversation-shell")];
const ids = () => rows().map((row) => row.querySelector<HTMLElement>("[data-conversation-id]")!.dataset.conversationId!);
async function setup() {
  const client = localBotClient();
  client.repository.initialize(null);
  client.repository.createBot({ name: "Reviewer", responsibility: "Review", avatar: "fox", avatarKind: "animal", environment: "本机" });
  const show = () => render(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} />);
  const view = show();
  await waitFor(() => expect(rows().length).toBeGreaterThan(1));
  return { view, show };
}
function over(row: HTMLElement, dataTransfer: DataTransfer, y = 0) {
  const event = new MouseEvent("dragover", { bubbles: true, cancelable: true, clientY: y });
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
  fireEvent(row, event);
  return event;
}

describe("Bot sidebar dragging", () => {
  it("marks a drop edge and persists the dropped order through the menu's manual order store", async () => {
    const { view, show } = await setup();
    const before = ids();
    const dataTransfer = transfer();
    expect(rows()[1]).toHaveAttribute("draggable", "true");
    fireEvent.dragStart(rows()[1], { dataTransfer });
    expect(over(rows()[0], dataTransfer).defaultPrevented).toBe(true);
    expect(rows()[0]).toHaveAttribute("data-bot-drop-edge", "before");
    fireEvent.drop(rows()[0], { dataTransfer });
    const expected = [before[1], before[0], ...before.slice(2)];
    expect(ids()).toEqual(expected);
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ sortBy: "manual", order: expected });
    expect(document.querySelector("[data-bot-drop-edge]")).toBeNull();
    // The keyboard-accessible menu still uses the same order.
    fireEvent.contextMenu(rows()[0].querySelector(".bot-conversation")!);
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "下移" }));
    expect(ids()).toEqual(before);
    view.unmount();
    show();
    await waitFor(() => expect(ids()).toEqual(before));
  });

  it.each(["escape", "outside", "dragend"])("cancels on %s without saving or leaving an indicator", async (cancel) => {
    await setup();
    const before = ids();
    const saved = localStorage.getItem(key);
    const dataTransfer = transfer();
    fireEvent.dragStart(rows()[1], { dataTransfer });
    over(rows()[0], dataTransfer);
    expect(rows()[0]).toHaveAttribute("data-bot-drop-edge", "before");
    if (cancel === "escape") fireEvent.keyDown(window, { key: "Escape" });
    else if (cancel === "outside") fireEvent.drop(document.body, { dataTransfer });
    else fireEvent.dragEnd(window, { dataTransfer });
    expect(document.querySelector("[data-bot-drop-edge], [data-bot-dragging]")).toBeNull();
    fireEvent.drop(rows()[0], { dataTransfer });
    expect(ids()).toEqual(before);
    expect(localStorage.getItem(key)).toBe(saved);
  });

  it("does not accept or clear a terminal session drag", async () => {
    await setup();
    const before = ids();
    const dataTransfer = transfer();
    startSessionDrag(dataTransfer, "terminal-1");
    expect(dataTransfer.types).toContain(SESSION_DRAG_TYPE);
    expect(over(rows()[0], dataTransfer).defaultPrevented).toBe(false);
    fireEvent.drop(rows()[0], { dataTransfer });
    expect(ids()).toEqual(before);
    expect(readSessionDrag(dataTransfer)).toBe("terminal-1");
    expect(document.querySelector("[data-bot-drop-edge]")).toBeNull();
  });
});
