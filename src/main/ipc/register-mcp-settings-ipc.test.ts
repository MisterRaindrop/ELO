import { describe, expect, it, vi } from "vitest";
import { mcpSettingsHandlers } from "./register-mcp-settings-ipc";
import type { McpCopyTarget } from "../../shared/settings/agent-access-channels";

const clipboard = vi.hoisted(() => ({ writeText: vi.fn() }));
vi.mock("electron", () => ({ clipboard }));

describe("MCP settings handlers", () => {
  const status = { running: true, url: "http://127.0.0.1:1234/mcp", configured: true, scope: "read-only" as const, mayWrite: false };
  function setup() {
    const server = {
      hostedStatus: vi.fn(() => ({ ...status, token: "must-never-leave-main" })),
      copyHostedSetup: vi.fn((_target: McpCopyTarget, write: (text: string) => void) => { write("main-built-secret-command"); return { ok: true }; }),
      regenerateHostedToken: vi.fn(async () => undefined),
      setHostedMayWrite: vi.fn(async () => undefined),
    };
    const handlers = mcpSettingsHandlers(() => server) as Record<string, (input?: unknown) => unknown>;
    return { server, handlers };
  }

  it("returns only public metadata from every renderer-bound operation and removes the old setup channel", async () => {
    const { handlers } = setup();
    expect(handlers["bot:mcp-setup"]).toBeUndefined();
    expect(await handlers["bot:mcp-status"]()).toEqual(status);
    expect(await handlers["bot:mcp-regenerate"]()).toEqual(status);
    expect(await handlers["bot:mcp-write-allow"](true)).toEqual(status);
    expect(await handlers["bot:mcp-copy"]("claude-command")).toEqual({ ok: true });
  });

  it("reads the server lazily and reports unavailable metadata without a token", () => {
    const getServer = vi.fn(() => undefined);
    const handlers = mcpSettingsHandlers(getServer);
    expect(getServer).not.toHaveBeenCalled();
    expect(handlers["bot:mcp-status"]()).toEqual({ running: false, url: null, configured: false, scope: "read-only", mayWrite: false });
  });

  it("validates copy and scope inputs, writes through Electron clipboard, and hides backend errors", async () => {
    const { server, handlers } = setup();
    clipboard.writeText.mockImplementationOnce(function (this: unknown) { expect(this).toBe(clipboard); });
    expect(await handlers["bot:mcp-copy"]("codex-config")).toEqual({ ok: true });
    expect(server.copyHostedSetup).toHaveBeenLastCalledWith("codex-config", expect.any(Function));
    expect(clipboard.writeText).toHaveBeenCalledWith("main-built-secret-command");
    expect(() => handlers["bot:mcp-copy"]("arbitrary")).toThrow();
    expect(() => handlers["bot:mcp-write-allow"]("true")).toThrow();
    server.regenerateHostedToken.mockRejectedValueOnce(new Error("secret-in-backend-error"));
    await expect(handlers["bot:mcp-regenerate"]()).rejects.toThrow("MCP token could not be regenerated");
  });
});
