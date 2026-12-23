import { beforeEach, describe, expect, it, vi } from "vitest";
import { gitActionChannels, gitActionInvokeChannels } from "../../shared/git-actions";

const electron = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  return {
    handlers,
    ipcMain: {
      handle: vi.fn((channel: string, listener: (...args: unknown[]) => unknown) => handlers.set(channel, listener)),
      removeHandler: vi.fn((channel: string) => handlers.delete(channel)),
      on: vi.fn(),
      removeListener: vi.fn(),
    },
  };
});

vi.mock("electron", () => ({
  BrowserWindow: { getAllWindows: () => [], fromWebContents: vi.fn(() => undefined) },
  dialog: {},
  Notification: { isSupported: () => false },
  nativeTheme: { themeSource: "system" },
  clipboard: { writeText: vi.fn() },
  nativeImage: { createFromDataURL: vi.fn() },
  shell: { openExternal: vi.fn() },
  ipcMain: electron.ipcMain,
}));

import { registerIpcHandlers, type IpcDependencies } from "./register-ipc";

beforeEach(() => electron.handlers.clear());

function dependencies(gitActions: unknown): IpcDependencies {
  return {
    trustedSender: (event: { senderFrame?: { url: string } }) => !event?.senderFrame,
    coordinator: { subscribe: () => () => undefined },
    terminal: { onData: () => () => undefined, onExit: () => () => undefined, closeHost: vi.fn() },
    sshRunner: { closeHost: vi.fn() },
    gitActions,
  } as unknown as IpcDependencies;
}

describe("the Git sidebar's write and AI channels", () => {
  it("are handled for the window only: never in the phone's command registry, never for an untrusted frame", async () => {
    const service = Object.fromEntries([
      "settings", "saveSettings", "branchState", "stage", "unstage", "commit", "push", "draftCommitMessage",
      "pullRequest", "draftPullRequest", "createPullRequest", "fixChecksPrompt", "resolveCommentsPrompt",
    ].map((name) => [name, vi.fn(async (value?: unknown) => ({ called: name, value }))]));
    const commandRegistry = new Map<string, (value: unknown) => unknown>();
    registerIpcHandlers({ ...dependencies(service), commandRegistry });
    for (const channel of gitActionInvokeChannels) {
      expect(electron.handlers.has(channel), channel).toBe(true);
      expect(commandRegistry.has(channel), channel).toBe(false);
    }
    const target = { hostId: "host-1", repositoryPath: "/srv/app" };
    await expect(electron.handlers.get(gitActionChannels.push)?.({}, target)).resolves.toEqual({ called: "push", value: target });
    expect(() => electron.handlers.get(gitActionChannels.commit)?.({ senderFrame: { url: "https://evil.example" } }, target))
      .toThrow("Untrusted IPC request");
    expect(service.commit).not.toHaveBeenCalled();
  });

  it("are not handled without the service", () => {
    registerIpcHandlers(dependencies(undefined));
    expect(gitActionInvokeChannels.some((channel) => electron.handlers.has(channel))).toBe(false);
  });
});
