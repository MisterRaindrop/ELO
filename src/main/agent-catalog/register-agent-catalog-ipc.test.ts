import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ipcMain } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentCatalogChannels, STORED_ENV_VALUE } from "../../shared/agent-launch-defaults";
import { AgentLaunchDefaultsStore } from "./AgentLaunchDefaultsStore";
import { agentCatalogHandlers, registerAgentCatalogIpc } from "./register-agent-catalog-ipc";

vi.mock("electron", () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }));

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
vi.mock("../login-environment", () => ({ loginEnvironment: async () => ({ PATH: "/fixture-bin" }) }));

beforeEach(() => vi.resetAllMocks());
afterEach(() => vi.useRealTimers());

describe("agentCatalogHandlers", () => {
  it("checks the host id, passes refresh through, and reads and saves the launch defaults", async () => {
    const detect = vi.fn(async (hostId: string) => ({ hostId, installed: [], checkedAt: "t" }));
    const defaults = { getMasked: vi.fn(async () => ({ agents: {} })), setMasked: vi.fn(async () => ({ agents: { gemini: { model: "m" } } })) };
    const handlers = agentCatalogHandlers({ detect }, defaults);
    await handlers[agentCatalogChannels.detect]({ hostId: "h1", refresh: true });
    expect(detect).toHaveBeenCalledWith("h1", true);
    await handlers[agentCatalogChannels.detect]({ hostId: "h1", refresh: "yes" });
    expect(detect).toHaveBeenLastCalledWith("h1", false);
    expect(() => handlers[agentCatalogChannels.detect]({})).toThrow("请选择主机");
    expect(() => handlers[agentCatalogChannels.detect](null)).toThrow("请选择主机");
    await handlers[agentCatalogChannels.defaultsGet]();
    expect(await handlers[agentCatalogChannels.defaultsSet]({ agents: { gemini: { model: "m" } } })).toEqual({ agents: { gemini: { model: "m" } } });
    expect(defaults.setMasked).toHaveBeenCalledWith({ agents: { gemini: { model: "m" } } });
  });
});

it("keeps environment values in main across reads and unrelated saves", async () => {
  const dataDirectory = await fs.mkdtemp(path.join(tmpdir(), "agent-launch-ipc-"));
  try {
    const credentials = new Map<string, string>();
    const get = vi.fn(async (ref: string) => credentials.get(ref));
    const defaults = new AgentLaunchDefaultsStore({ dataDirectory, secrets: {
      get,
      set: async (ref, value) => { credentials.set(ref, value); },
      delete: async (ref) => { credentials.delete(ref); },
    } });
    const handlers = agentCatalogHandlers({ detect: vi.fn() }, defaults);
    await handlers[agentCatalogChannels.defaultsSet]({ agents: { claude: { env: { API_KEY: "private-key", NOTE: "safe" }, model: "opus" } } });
    const visible = await handlers[agentCatalogChannels.defaultsGet]();
    expect(visible.agents.claude?.env).toEqual({ API_KEY: STORED_ENV_VALUE, NOTE: STORED_ENV_VALUE });
    expect(await handlers[agentCatalogChannels.defaultsSet]({ ...visible, defaultAgent: "claude" })).toEqual({ ...visible, defaultAgent: "claude" });
    expect(get).not.toHaveBeenCalled();
    expect((await defaults.getResolved()).agents.claude?.env).toEqual({ API_KEY: "private-key", NOTE: "safe" });
  } finally {
    await fs.rm(dataDirectory, { recursive: true, force: true });
  }
});


it("exposes detection, defaults, and catalog-only install IPC", () => {
  const handlers = agentCatalogHandlers({ detect: vi.fn() }, { getMasked: vi.fn(), setMasked: vi.fn() });
  expect(Object.keys(handlers).sort()).toEqual([
    agentCatalogChannels.detect, agentCatalogChannels.defaultsGet, agentCatalogChannels.defaultsSet, agentCatalogChannels.install,
  ].sort());
  expect(Object.keys(agentCatalogChannels).sort()).toEqual(["defaultsGet", "defaultsSet", "detect", "install"]);
});

describe("catalog install", () => {
  function setup() {
    vi.useFakeTimers();
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn(),
    });
    vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
    const detect = vi.fn().mockRejectedValue(new Error("refresh failed"));
    const handlers = agentCatalogHandlers({ detect }, { getMasked: vi.fn(), setMasked: vi.fn() });
    return { child, detect, install: handlers[agentCatalogChannels.install] };
  }

  it("rejects invalid and unsupported agents before spawning a shell", async () => {
    const { install } = setup();
    await expect(install(null)).rejects.toThrow("不支持的 Agent");
    await expect(install({ agentId: "aider" })).rejects.toThrow("暂不支持自动安装");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("runs the catalog command with the login environment and tolerates refresh failure after success", async () => {
    const { child, detect, install } = setup();
    const pending = install({ agentId: "gemini", hostId: "desktop" });
    await Promise.resolve();
    expect(spawn).toHaveBeenCalledWith("/bin/zsh", ["-lc", "npm install -g @google/gemini-cli"], {
      env: { PATH: "/fixture-bin" }, stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.emit("data", Buffer.from("installed"));
    child.emit("exit", 0);
    await expect(pending).resolves.toEqual({ ok: true });
    expect(detect).toHaveBeenCalledWith("desktop", true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { event: "exit", code: 2, output: "discard\ncommand failed\ncheck PATH\ntry again", message: "command failed\ncheck PATH\ntry again" },
    { event: "exit", code: 3, output: "", message: "退出码 3" },
    { event: "error", code: 0, output: "", message: "spawn denied" },
  ])("reports $event failures without refreshing detection ($message)", async ({ event, code, output, message }) => {
    const { child, detect, install } = setup();
    const pending = install({ agentId: "gemini", hostId: "desktop" });
    await Promise.resolve();
    if (output) child.stderr.emit("data", Buffer.from(output));
    child.emit(event, event === "error" ? new Error(message) : code);
    await expect(pending).resolves.toEqual({ ok: false, error: message });
    expect(detect).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("terminates a stalled installer after five minutes", async () => {
    const { child, detect, install } = setup();
    const pending = install({ agentId: "gemini" });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    expect(child.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({ ok: false, error: "安装超时（5 分钟）" });
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(detect).not.toHaveBeenCalled();
  });
});

it("continues queued saves after a write fails and drops secret placeholders without stored values", async () => {
  const dataDirectory = await fs.mkdtemp(path.join(tmpdir(), "agent-launch-ipc-"));
  try {
    const defaults = new AgentLaunchDefaultsStore({ dataDirectory, secrets: {
      get: async () => undefined,
      set: async () => { throw new Error("write failed"); },
      delete: async () => undefined,
    } });
    await defaults.set({ agents: { claude: { env: { KEPT: "private-value" } } } });
    const save = agentCatalogHandlers({ detect: vi.fn() }, defaults)[agentCatalogChannels.defaultsSet];
    const failed = save({ agents: { claude: { env: { API_KEY: "private-key" } } } });
    const retry = save({ agents: { claude: { env: { KEPT: STORED_ENV_VALUE, MISSING: STORED_ENV_VALUE } } } });
    await expect(failed).rejects.toThrow(/credential storage/u);
    await expect(retry).resolves.toEqual({ agents: { claude: { env: { KEPT: STORED_ENV_VALUE } } } });
    expect((await defaults.getResolved()).agents.claude?.env).toEqual({ KEPT: "private-value" });
  } finally {
    await fs.rm(dataDirectory, { recursive: true, force: true });
  }
});

it("allows only trusted main-frame catalog calls and unregisters every channel", async () => {
  const detect = vi.fn().mockResolvedValue({ hostId: "desktop", installed: [], checkedAt: "now" });
  const trusted = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
  const dispose = registerAgentCatalogIpc({ detect }, { getMasked: vi.fn(), setMasked: vi.fn() }, trusted);
  try {
    const handler = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === agentCatalogChannels.detect)![1];
    const mainFrame = {};
    const frameEvent = (senderFrame: object) => ({ senderFrame, sender: { mainFrame } }) as Electron.IpcMainInvokeEvent;
    expect(() => handler(frameEvent({}), { hostId: "desktop" })).toThrow("Untrusted Agent catalog request");
    expect(trusted).not.toHaveBeenCalled();
    expect(() => handler(frameEvent(mainFrame), { hostId: "desktop" })).toThrow("Untrusted Agent catalog request");
    expect(detect).not.toHaveBeenCalled();
    await expect(handler(frameEvent(mainFrame), { hostId: "desktop" })).resolves.toMatchObject({ hostId: "desktop" });
  } finally {
    dispose();
  }
  expect(vi.mocked(ipcMain.removeHandler).mock.calls.map(([channel]) => channel).sort())
    .toEqual(Object.values(agentCatalogChannels).sort());
});
