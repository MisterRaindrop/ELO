import { expect, it, vi } from "vitest";
import { SessionBackends, TmuxBackend } from "../sessions";
import { createDesktopControlHandlers, type DesktopControlAdapterDeps } from "./desktop-control-adapter";

it.each(["%4", "dev:0.1", "dev"])("queries only the selected tmux pane/session for %s and preserves the guarded sequence", async target => {
  const run = vi.fn().mockResolvedValue({ stdout: [
    "__MOSHI_PANES_BEGIN_V2__",
    ["%4", "dev", 0, 1, 1, 1, "sh", "/tmp", "idle", "claude", "stop", 27, 0, 0, 7, ""].join("\t"),
    "__MOSHI_PANES_END_V2__",
  ].join("\n") });
  const tmux = new TmuxBackend({ run });
  const send = vi.spyOn(tmux, "sendText").mockResolvedValue("sent");
  const host = { id: "h" };
  const handlers = createDesktopControlHandlers({
    getSnapshot: () => ({ hosts: [{ host, sessions: [{ id: "s", provider: "tmux", remoteSessionId: target }] }] }),
    sessionBackends: new SessionBackends([tmux]),
  } as unknown as DesktopControlAdapterDeps);
  await handlers.terminal.send({ sessionId: "s", text: "hello" });
  expect(run).toHaveBeenCalledOnce();
  expect(run.mock.calls[0][1][2]).not.toContain("list-panes -a");
  expect(run.mock.calls[0][1].at(-1)).toBe(target === "%4" ? "%4" : "=dev");
  expect(send).toHaveBeenCalledWith(host, "%4", "hello", 27);
});

it("resolves a legacy Daily Chat selection within its account before creating the chat", async () => {
  const binding = { kind: "cli", provider: "antigravity", model: "neon", accountId: "system" };
  const models = [
    { id: "codex", provider: "codex" },
    { id: JSON.stringify(["antigravity", "system", "neon"]), provider: "antigravity", model: "neon", binding, variants: { xhigh: "neon-xhigh" } },
  ];
  const createAndSend = vi.fn().mockResolvedValue({});
  const handlers = createDesktopControlHandlers({
    dailyChats: { models: async () => ({ models }), createAndSend },
  } as unknown as DesktopControlAdapterDeps);
  await handlers.chat.send({ daily: true, model: JSON.stringify(["antigravity", "system", "neon-xhigh"]), message: "hello" });
  expect(createAndSend).toHaveBeenCalledWith(expect.objectContaining({ binding: { ...binding, effort: "xhigh" } }));
});
