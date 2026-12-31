import { expect, it, vi } from "vitest";
import { createMobileCommandRegistry } from "./mobile-bootstrap";

it("renames only a live session on its own host and accepts the iOS clear payload", async () => {
  const session = { id: "s", hostId: "h", remoteSessionId: "work", provider: "tmux", agentType: "codex" };
  const setCustomTitle = vi.fn(async (_id: string, title?: string) => title ? { s: { title: title.trim() } } : {});
  const registry = createMobileCommandRegistry({
    coordinator: { getSnapshot: () => ({ hosts: [{ host: { id: "h" }, sessions: [session] }] }) },
    sessionTitleService: { setCustomTitle, peekConversationId: () => "native" },
  } as unknown as Parameters<typeof createMobileCommandRegistry>[0]);
  const rename = registry.get("mobile:session-title-set")!;
  for (const input of [null, { sessionId: "missing" }, { sessionId: "s", hostId: "other" }, { sessionId: "s", title: {} }]) {
    await expect(rename(input)).rejects.toThrow();
  }
  expect(setCustomTitle).not.toHaveBeenCalled();
  await expect(rename({ sessionId: "s", title: "  Test  " })).resolves.toEqual({
    ok: true, sessionId: "s", title: "Test", conversationKey: "codex:native",
  });
  await expect(rename({ sessionId: "s" })).resolves.toEqual({
    ok: true, sessionId: "s", title: null, conversationKey: "codex:native",
  });
  expect(setCustomTitle).toHaveBeenLastCalledWith("s", undefined);
});

const usage = vi.hoisted(() => ({
  loaded: vi.fn(),
  created: vi.fn(),
  snapshot: vi.fn(),
  switchAccount: vi.fn(),
}));

vi.mock("../mobile/mobile-usage", () => {
  usage.loaded();
  return {
    MobileUsage: class {
      constructor() { usage.created(); }
      snapshot = usage.snapshot;
      switchAccount = usage.switchAccount;
    },
  };
});

it("loads phone usage on its first command and shares the account switch queue across requests", async () => {
  const registry = createMobileCommandRegistry({} as Parameters<typeof createMobileCommandRegistry>[0]);
  expect(usage.loaded).not.toHaveBeenCalled();

  const target = { provider: "codex", accountId: "work" };
  usage.snapshot.mockResolvedValue("snapshot");
  usage.switchAccount.mockResolvedValue("switched");
  await expect(Promise.all([
    registry.get("mobile:usage")!({ refresh: true }),
    registry.get("mobile:account-switch")!(target),
  ])).resolves.toEqual(["snapshot", "switched"]);
  expect(usage.created).toHaveBeenCalledOnce();
  expect(usage.snapshot).toHaveBeenCalledWith({ refresh: true });
  expect(usage.switchAccount).toHaveBeenCalledWith(target);
});

it("forwards the displayed session and sequence to the guarded interrupt handler", async () => {
  const chatInterrupt = vi.fn(async () => ({ sent: true }));
  const sessionChat = { chatInterrupt } as unknown as Parameters<typeof createMobileCommandRegistry>[0]["sessionChat"];
  const registry = createMobileCommandRegistry({ sessionChat } as Parameters<typeof createMobileCommandRegistry>[0]);
  const input = { hostId: "host", sessionId: "session", sequence: 42 };
  await expect(registry.get("mobile:session-chat-interrupt")!(input)).resolves.toEqual({ sent: true });
  expect(chatInterrupt).toHaveBeenCalledExactlyOnceWith(input);
});
