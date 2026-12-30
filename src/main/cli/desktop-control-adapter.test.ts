import { expect, it, vi } from "vitest";
import { SessionBackends, TmuxBackend } from "../sessions";
import { CodexCloudInputBlockedError, type GuardTerminalAction } from "../sessions/codex-cloud-auto-reconnect";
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

it("rejects CLI input before looking up a pane while Codex Cloud reconnects", async () => {
  const guardTerminalAction = vi.fn(async () => { throw new CodexCloudInputBlockedError("reconnecting"); });
  const getSnapshot = vi.fn();
  const handlers = createDesktopControlHandlers({ guardTerminalAction, getSnapshot } as unknown as DesktopControlAdapterDeps);
  await expect(handlers.terminal.send({ sessionId: "s", text: "prompt" }))
    .rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining("reconnecting") });
  expect(guardTerminalAction).toHaveBeenCalledExactlyOnceWith("s", expect.any(Function), { submitted: expect.any(Function) });
  expect(getSnapshot).not.toHaveBeenCalled();
});

it.each([
  { submit: true, pane: true, outcome: "sent", submitted: true },
  { submit: true, pane: true, outcome: "busy", submitted: false },
  { submit: false, pane: true, outcome: "sent", submitted: false },
  { submit: true, pane: false, outcome: "sent", submitted: false },
])("counts only delivered CLI submissions (submit=$submit, pane=$pane, outcome=$outcome)", async ({ submit, pane, outcome, submitted }) => {
  const checked = vi.fn();
  const guardTerminalAction: GuardTerminalAction = async (id, write, options) => {
    const result = await write();
    checked(id, options?.submitted?.(result));
    return result;
  };
  const backend = {
    inputPane: async () => pane ? { paneId: "%4", state: "idle", seq: 27 } : undefined,
    sendText: vi.fn().mockResolvedValue(outcome),
    pasteText: vi.fn().mockResolvedValue(outcome),
  };
  const handlers = createDesktopControlHandlers({
    getSnapshot: () => ({ hosts: [{ host: { id: "h" }, sessions: [{ id: "s", provider: "tmux", remoteSessionId: "dev" }] }] }),
    sessionBackends: { forSession: () => backend },
    guardTerminalAction,
  } as unknown as DesktopControlAdapterDeps);
  await expect(handlers.terminal.send({ sessionId: "s", text: "hello", submit })).resolves.toMatchObject({ status: outcome, submitted });
  expect(submit && pane ? backend.sendText : backend.pasteText).toHaveBeenCalledOnce();
  expect(checked).toHaveBeenCalledExactlyOnceWith("s", submitted);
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
