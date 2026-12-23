import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ipcMain } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sandboxChannels, sandboxInvokeChannels } from "../../shared/sandbox-contracts";
import { detectCapabilitiesAsync, type SandboxCapabilities } from "./SandboxManager";
import { SandboxSettingsStore } from "./SandboxSettingsStore";
import { registerSandboxIpc } from "./register-sandbox-ipc";

vi.mock("electron", () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }));
vi.mock("./SandboxManager", () => ({ detectCapabilitiesAsync: vi.fn() }));

describe("registerSandboxIpc", () => {
  const mainFrame = { url: "app://elo/index.html" };
  const trusted = { senderFrame: mainFrame, sender: { mainFrame } } as Electron.IpcMainInvokeEvent;
  const otherWindow = { ...trusted };
  const subframe = { ...trusted, senderFrame: { ...mainFrame } } as Electron.IpcMainInvokeEvent;
  const trustedSender = vi.fn((event: Electron.IpcMainInvokeEvent) => event === trusted || event === subframe);
  let directory: string;
  let store: SandboxSettingsStore;
  let dispose: () => void;

  const invoke = (channel: string, input?: unknown, event = trusted) => {
    const listener = vi.mocked(ipcMain.handle).mock.calls.find(([name]) => name === channel)?.[1];
    if (!listener) throw new Error(`Missing handler for ${channel}`);
    return listener(event, input);
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    directory = await mkdtemp(join(tmpdir(), "elo-sandbox-ipc-"));
    await mkdir(join(directory, ".git"));
    store = new SandboxSettingsStore({ dataDirectory: directory });
    dispose = registerSandboxIpc(store, trustedSender);
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("registers and disposes the four shared channels", () => {
    const channels = ["sandbox:get", "sandbox:set", "sandbox:capabilities", "projectContract:inspect"];
    expect(sandboxInvokeChannels).toEqual(channels);
    expect(vi.mocked(ipcMain.handle).mock.calls.map(([channel]) => channel)).toEqual(channels);
    dispose();
    expect(vi.mocked(ipcMain.removeHandler).mock.calls.flat()).toEqual(channels);
  });

  it.each(sandboxInvokeChannels)("blocks untrusted windows and subframes on %s", (channel) => {
    expect(() => invoke(channel, { mode: "read-only" }, otherWindow)).toThrow("Untrusted sandbox request");
    expect(() => invoke(channel, { mode: "read-only" }, subframe)).toThrow("Untrusted sandbox request");
    expect(detectCapabilitiesAsync).not.toHaveBeenCalled();
  });

  it("gets settings and validates and persists a partial sandbox:set update", async () => {
    const defaults = { mode: "off", networkAccess: "loopback", autoApplyProjectContract: true };
    await expect(invoke(sandboxChannels.get)).resolves.toEqual(defaults);
    const updated = { ...defaults, networkAccess: "none" };
    await expect(invoke(sandboxChannels.set, { networkAccess: "none" })).resolves.toEqual(updated);
    await expect(new SandboxSettingsStore({ dataDirectory: directory }).get()).resolves.toEqual(updated);
    await expect(invoke(sandboxChannels.set, { networkAccess: "on" })).rejects.toThrow();
    await expect(invoke(sandboxChannels.set, { autoApplyProjectContract: false, extra: 1 })).rejects.toThrow();
    await expect(invoke(sandboxChannels.get)).resolves.toEqual(updated);
  });

  it.each<[SandboxCapabilities, string]>([
    [{ platform: "darwin", seatbelt: true, bubblewrap: false, devcontainer: true }, "seatbelt"],
    [{ platform: "linux", seatbelt: false, bubblewrap: true, devcontainer: false }, "bubblewrap"],
    [{ platform: "win32", seatbelt: false, bubblewrap: false, devcontainer: true }, "none"],
  ])("reports host capabilities and the automatic backend for %j", async (capabilities, defaultBackend) => {
    vi.mocked(detectCapabilitiesAsync).mockResolvedValue(capabilities);
    await expect(invoke(sandboxChannels.capabilities)).resolves.toEqual({ ...capabilities, defaultBackend });
    expect(detectCapabilitiesAsync).toHaveBeenCalledOnce();
  });

  it.each([
    null, [], {}, { workspaceRoot: 1 }, { workspaceRoot: "" }, { workspaceRoot: "relative" },
    { workspaceRoot: "/path\0bad" }, { workspaceRoot: "/path", extra: true },
  ])("rejects invalid inspection input %j", async (input) => {
    await expect(invoke(sandboxChannels.inspectProjectContract, input)).rejects.toThrow();
  });

  it("reports an absent contract", async () => {
    await expect(invoke(sandboxChannels.inspectProjectContract, { workspaceRoot: directory })).resolves.toEqual({
      found: false, valid: false,
    });
  });

  it("discovers and loads the closest contract from a nested workspace", async () => {
    const nested = join(directory, "src");
    await mkdir(nested);
    const path = join(directory, "elo.yaml");
    await writeFile(path, "version: 1\nname: Sample\nsandbox:\n  mode: read-only\n  network: none\n");
    await expect(invoke(sandboxChannels.inspectProjectContract, { workspaceRoot: nested })).resolves.toEqual({
      found: true, path, valid: true, contract: { version: 1, name: "Sample", sandbox: { mode: "read-only", network: "none" } },
    });
  });

  it("includes source diagnostics for an invalid contract", async () => {
    const path = join(directory, "elo.yaml");
    await writeFile(path, "version: 1\nname: Sample\nsandbox:\n  mode: invalid\n");
    await expect(invoke(sandboxChannels.inspectProjectContract, { workspaceRoot: directory })).resolves.toEqual({
      found: true, path, valid: false, errors: [expect.stringMatching(/^4: sandbox\.mode:/u)],
    });
  });
});
