// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { BotRepository } from "../../../main/bots/BotRepository";
import { ConnectorsService } from "../../../main/connectors/connectors-service";
import { connectorWorld } from "../../../main/connectors/connectors.test-support";
import { activityChannels } from "../../../shared/activity";
import { connectorChannels } from "../../../shared/bot-connectors";
import { SessionHub } from "../session/SessionHub";
import { timeText } from "../connectors/connector-copy";
import { resetActivityStoreForTests } from "./activity-store";

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  cleanup();
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
  vi.unstubAllGlobals();
});

function setup() {
  const w = connectorWorld();
  const bots = new BotRepository(w.core);
  const { bot, conversation } = bots.createBot({ name: "小助手", avatar: "fox", avatarKind: "animal", responsibility: "", environment: "" });
  const notify = vi.fn();
  const service = new ConnectorsService({ core: w.core, bots, items: w.items, supervisor: () => w.supervisor,
    gh: { run: vi.fn(), authStatus: vi.fn(), orgs: vi.fn() }, keychain: w.keychain, notify,
    fetch: vi.fn(() => { throw new Error("Unexpected network request"); }),
    socket: () => { throw new Error("Unexpected socket"); }, now: () => w.clock.now, log: vi.fn(),
  });
  disposers.push(async () => { await service.stop(); w.core.close(); });
  const handlers = service.handlers();
  const invoke = vi.fn(async (channel: string, payload?: unknown) => handlers[channel]?.(payload));
  Object.defineProperty(window, "moshi", { configurable: true, value: {
    invoke, onBotChanged: (listener: () => void) => bots.onChange(listener),
  } });
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value) });
  resetActivityStoreForTests();
  const ask = () => service.access.ask(bot.id, { source: "github", host: "github.com", login: "dana", name: "Dana Kim",
    place: "acme/app#41", url: null, excerpt: "Please help", wake: { conversationId: conversation.id, itemUid: null, note: "held" } })!;
  const onOpenSettings = vi.fn();
  const show = (language: "zh-CN" | "en" = "en") => render(<SessionHub hosts={[]} language={language}
    onSelectSession={vi.fn()} onDeleteSession={vi.fn()} onMoveSession={vi.fn()} onMoveHost={vi.fn()}
    onSyncHost={vi.fn()} onConnectHost={vi.fn()} onNewSession={vi.fn()} onSearch={vi.fn()} onOpenTasks={vi.fn()}
    onOpenAutomation={vi.fn()} onOpenPhone={vi.fn()} onOpenSettings={onOpenSettings} onToggleBoard={vi.fn()} />);
  return { ...w, bot, conversation, service, ask, notify, invoke, onOpenSettings, show };
}

async function openActivity(language: "zh-CN" | "en" = "en") {
  fireEvent.click(await screen.findByRole("button", { name: language === "en" ? "Open inbox（1）" : "查看收件箱（1）" }));
  return screen.getByRole("region", { name: language === "en" ? "Inbox" : "收件箱" });
}

it.each(["zh-CN", "en"] as const)("shows who, Bot, connector and time in %s, opens its settings, and sends no second notification", async (language) => {
  const w = setup();
  const request = w.ask();
  w.show(language);
  const activity = await openActivity(language);
  expect(within(activity).getByText("Dana Kim (@dana) → 小助手")).toBeInTheDocument();
  expect(activity).toHaveTextContent(`GitHub · acme/app#41 · ${timeText(request.createdAt, language)}`);
  expect(activity).toHaveTextContent("github.com");
  fireEvent.click(within(activity).getByRole("button", { name: language === "en" ? "Open" : "打开" }));
  expect(w.onOpenSettings).toHaveBeenCalledWith("connectors");
  act(() => { w.ask(); });
  await act(async () => undefined);
  expect(w.notify).toHaveBeenCalledTimes(1);
  expect(w.service.access.requests({ waitingOnly: true })).toHaveLength(1);
  expect(w.invoke.mock.calls.some(([channel]) => channel === activityChannels.notify)).toBe(false);
});

it.each([true, false])("removes a request and bell count immediately when decided elsewhere (grant=%s), even after years waiting", async (grant) => {
  const w = setup();
  const request = w.ask();
  w.clock.now += 3 * 365 * 24 * 60 * 60_000;
  w.show();
  const activity = await openActivity();
  fireEvent.click(within(activity).getByRole("button", { name: "Inbox options" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Mark all read" }));
  expect(screen.getByRole("button", { name: "Close inbox（1）" })).toBeInTheDocument();
  act(() => { w.service.decide({ requestId: request.id, grant }); });
  await waitFor(() => expect(screen.queryByText("Dana Kim (@dana) → 小助手")).not.toBeInTheDocument());
  expect(screen.getByRole("button", { name: "Close inbox" })).toBeInTheDocument();
  expect(w.notify).toHaveBeenCalledTimes(1);
});

it("reviews before approving in the bell through the settings API, and hands the held message on once", async () => {
  const w = setup();
  const request = w.ask();
  w.show();
  const activity = await openActivity();
  fireEvent.click(within(activity).getByRole("button", { name: "Approve…" }));
  const confirm = await screen.findByRole("alertdialog");
  expect(w.invoke).toHaveBeenCalledWith(connectorChannels.accessFacts, { requestId: request.id });
  expect(w.invoke.mock.calls.some(([channel]) => channel === connectorChannels.accessDecide)).toBe(false);
  expect(within(confirm).getByRole("button", { name: "Reject" })).toHaveFocus();
  expect(confirm).toHaveTextContent("They'll act as you");
  fireEvent.click(within(confirm).getByRole("button", { name: "Allow" }));
  await waitFor(() => expect(w.service.access.requests()).toEqual([expect.objectContaining({ state: "granted" })]));
  expect(w.invoke).toHaveBeenCalledWith(connectorChannels.accessDecide, { requestId: request.id, grant: true });
  await waitFor(() => expect(screen.queryByText("Dana Kim (@dana) → 小助手")).not.toBeInTheDocument());
  expect(w.service.access.policy(w.bot.id).people[0].login).toBe("dana");
  expect(w.supervisor.wakeForItem).toHaveBeenCalledTimes(1);
  expect(w.notify).toHaveBeenCalledTimes(1);
});

it("declines in the bell through the settings API without delivering held messages", async () => {
  const w = setup();
  const request = w.ask();
  w.show();
  fireEvent.click(within(await openActivity()).getByRole("button", { name: "Decline" }));
  await waitFor(() => expect(screen.queryByText("Dana Kim (@dana) → 小助手")).not.toBeInTheDocument());
  expect(w.invoke).toHaveBeenCalledWith(connectorChannels.accessDecide, { requestId: request.id, grant: false });
  expect(w.service.access.requests()[0].state).toBe("declined");
  expect(w.supervisor.wakeForItem).not.toHaveBeenCalled();
});

it("keeps a failed approval visible and waiting, and Escape cancels review without deciding", async () => {
  const w = setup();
  const request = w.ask();
  for (let index = 0; index < 100; index += 1) w.service.access.addPerson(w.bot.id, { source: "github", host: "github.com", login: `p${index}` });
  w.show();
  const activity = await openActivity();
  fireEvent.click(within(activity).getByRole("button", { name: "Approve…" }));
  let confirm = await screen.findByRole("alertdialog");
  fireEvent.keyDown(confirm, { key: "Escape" });
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  expect(w.invoke.mock.calls.some(([channel]) => channel === connectorChannels.accessDecide)).toBe(false);
  fireEvent.click(within(activity).getByRole("button", { name: "Approve…" }));
  confirm = await screen.findByRole("alertdialog");
  fireEvent.click(within(confirm).getByRole("button", { name: "Allow" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("100");
  expect(w.service.access.requests({ waitingOnly: true })[0].id).toBe(request.id);
  expect(w.supervisor.wakeForItem).not.toHaveBeenCalled();
});

it("can review an old pending request after newer handled requests fill the settings history", async () => {
  const w = setup();
  const request = w.ask();
  for (let index = 0; index < 55; index += 1) {
    w.clock.now += 1;
    const other = w.service.access.ask(w.bot.id, { source: "github", host: "github.com", login: `person${index}`,
      place: "acme/app#42", url: null, excerpt: "Help", wake: { conversationId: w.conversation.id, itemUid: null, note: "held" } })!;
    w.service.access.decide(other.id, false);
  }
  w.show();
  fireEvent.click(within(await openActivity()).getByRole("button", { name: "Approve…" }));
  expect(await screen.findByRole("alertdialog")).toHaveTextContent("Dana Kim");
  expect(w.invoke).toHaveBeenCalledWith(connectorChannels.accessFacts, { requestId: request.id });
});
