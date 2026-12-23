import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ipcMain, type IpcMainInvokeEvent } from "electron";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { customAgentChannels, type CustomAgentDto } from "../../shared/custom-agents";
import { CustomAgentRegistry, type CustomAgent } from "./CustomAgentRegistry";
import { registerCustomAgentsIpc } from "./register-custom-agents-ipc";

vi.mock("electron", () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }));

const frame = {};
const mainEvent = { sender: { mainFrame: frame }, senderFrame: frame } as IpcMainInvokeEvent;
const cli: CustomAgentDto = { id: "test-cli", displayName: "Test CLI", protocol: "cli", command: "test-cli", args: [] };
const acp: CustomAgentDto = {
  id: "test-acp", displayName: "Test ACP", protocol: "acp", command: "/opt/test-acp", args: ["serve"],
  envKeys: ["ACP_TOKEN"], workingDirectory: { kind: "absolute", path: "/workspace" },
};
const api: CustomAgentDto = { id: "test-api", displayName: "Test API", protocol: "openai-compatible",
  baseUrl: "http://localhost:8080/v1", model: "model", apiKeyEnv: "API_TOKEN" };

function handler(channel: string) {
  const registration = vi.mocked(ipcMain.handle).mock.calls.find(([name]) => name === channel);
  if (!registration) throw new Error(`Missing IPC handler ${channel}`);
  return registration[1];
}

describe("registerCustomAgentsIpc", () => {
  let directory: string;
  let registry: CustomAgentRegistry;

  beforeEach(async () => {
    vi.clearAllMocks();
    directory = await mkdtemp(join(tmpdir(), "elo-custom-agent-ipc-"));
    registry = new CustomAgentRegistry({ dataDirectory: directory });
  });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  it("shares the registry's serialized definition and returns the persisted list after each mutation", async () => {
    expectTypeOf<CustomAgentDto>().toMatchTypeOf<CustomAgent>();
    expectTypeOf<CustomAgent>().toMatchTypeOf<CustomAgentDto>();
    registerCustomAgentsIpc(registry, () => true);
    const list = handler(customAgentChannels.list);
    const upsert = handler(customAgentChannels.upsert);
    const remove = handler(customAgentChannels.remove);

    await expect(list(mainEvent)).resolves.toEqual([]);
    await expect(upsert(mainEvent, { ...cli, displayName: " Test CLI ", args: undefined })).resolves.toEqual([cli]);
    await expect(upsert(mainEvent, acp)).resolves.toEqual([cli, acp]);
    await expect(upsert(mainEvent, api)).resolves.toEqual([cli, acp, api]);
    const edited = { ...cli, displayName: "Edited CLI" };
    await expect(upsert(mainEvent, edited)).resolves.toEqual([edited, acp, api]);
    await expect(remove(mainEvent, { id: cli.id })).resolves.toEqual([acp, api]);
    await expect(remove(mainEvent, cli.id)).resolves.toEqual([acp, api]);
    await expect(new CustomAgentRegistry({ dataDirectory: directory }).list()).resolves.toEqual([acp, api]);
  });

  it("rejects untrusted, detached and child frames for all operations before accessing storage", () => {
    const methods = { list: vi.fn(), upsert: vi.fn(), remove: vi.fn() };
    const sender = vi.fn(() => false);
    registerCustomAgentsIpc(methods, sender);
    const child = { ...mainEvent, senderFrame: {} } as IpcMainInvokeEvent;
    const detached = { ...mainEvent, senderFrame: null } as IpcMainInvokeEvent;
    for (const channel of Object.values(customAgentChannels)) {
      expect(() => handler(channel)(mainEvent)).toThrow("Untrusted custom agent request");
      sender.mockReturnValue(true);
      expect(() => handler(channel)(child)).toThrow("Untrusted custom agent request");
      expect(() => handler(channel)(detached)).toThrow("Untrusted custom agent request");
      sender.mockReturnValue(false);
    }
    for (const method of Object.values(methods)) expect(method).not.toHaveBeenCalled();
  });

  it("rejects fields, values and additional arguments outside the contract", async () => {
    registerCustomAgentsIpc(registry, () => true);
    const list = handler(customAgentChannels.list);
    const upsert = handler(customAgentChannels.upsert);
    const remove = handler(customAgentChannels.remove);
    expect(() => list(mainEvent, {})).toThrow("Invalid custom agent list request");
    expect(() => upsert(mainEvent, cli, "extra")).toThrow("Invalid custom agent request");

    for (const value of [null, [], { ...cli, env: { SECRET: "value" } }, { ...cli, id: "codex" },
      { ...cli, command: "cli --flag" }, { ...api, baseUrl: "https://user:password@example.test" }]) {
      await expect(upsert(mainEvent, value)).rejects.toThrow();
    }
    for (const value of [undefined, 7, "../foo", "codex", { id: "test-cli", extra: true }]) {
      await expect(remove(mainEvent, value)).rejects.toThrow("Invalid custom agent ID");
    }
    await expect(registry.list()).resolves.toEqual([]);
  });

  it("removes each registered channel on disposal", () => {
    const dispose = registerCustomAgentsIpc(registry, () => true);
    expect(vi.mocked(ipcMain.handle).mock.calls.map(([channel]) => channel)).toEqual(Object.values(customAgentChannels));
    dispose();
    expect(vi.mocked(ipcMain.removeHandler).mock.calls.flat()).toEqual(Object.values(customAgentChannels));
  });
});
