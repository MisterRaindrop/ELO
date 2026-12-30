import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { type AgentLaunchDefault, parseExtraArgs } from "../../shared/agent-launch-defaults";
import * as launchEnvironment from "../../shared/agent-launch-environment";
import {
  cloudChannels, cloudDesktopOnlyChannels, type AgyCloudStatus, type CloudProjectRecord, type CodexCloudStatus,
  type SaveCloudProjectInput,
} from "../../shared/cloud-sessions";
import { ipcChannels, type CreateSessionInput, type HostRecord, type SessionRecord } from "../../shared/contracts";
import { paneForTarget } from "../hooks/pane-state";
import { setAiProxySettings } from "../login-environment";
import { registerSandboxIpc } from "../sandbox/register-sandbox-ipc";
import { setAgentSandboxSettingsStore } from "../sessions/agent-launch";
import { getAgyCloudStatus } from "../sessions/agy-cloud-status";
import { CloudProjectStore } from "../sessions/CloudProjectStore";
import * as cloudLaunch from "../sessions/cloud-launch";
import { CodexCloudAutoReconnect } from "../sessions/codex-cloud-auto-reconnect";
import { getCodexCloudStatus } from "../sessions/codex-cloud-status";
import { ManualSessionStore } from "../sessions/ManualSessionStore";
import { isTmuxPaneId } from "../sessions/tmux-ids";
import { TmuxClientSizing } from "../terminal/tmux-client-sizing";
import { registerHandoffIpc } from "./register-handoff-ipc";
import { registerIpcHandlers, type IpcDependencies } from "./register-ipc";

const handlers = vi.hoisted(() => new Map<string, (event: unknown, value?: unknown) => unknown>());
const listeners = vi.hoisted(() => new Map<string, (event: unknown, value?: unknown) => void>());
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, listener: (event: unknown, input?: unknown) => unknown) => handlers.set(channel, listener),
    removeHandler: (channel: string) => handlers.delete(channel),
    on: (channel: string, listener: (event: unknown, input?: unknown) => void) => listeners.set(channel, listener),
    removeListener: (channel: string) => listeners.delete(channel),
  },
  app: {}, BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock("../sessions/codex-cloud-status", () => ({ getCodexCloudStatus: vi.fn() }));
vi.mock("../sessions/agy-cloud-status", () => ({ getAgyCloudStatus: vi.fn() }));
vi.mock("./register-handoff-ipc", () => ({ registerHandoffIpc: vi.fn() }));
// IPC fixtures provide complete exit screens. The recovery tests exercise delayed PTY output.
vi.mock("../sessions/codex-cloud-auto-reconnect", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sessions/codex-cloud-auto-reconnect")>();
  return {
    ...actual,
    CodexCloudAutoReconnect: class extends actual.CodexCloudAutoReconnect {
      constructor(dependencies: ConstructorParameters<typeof actual.CodexCloudAutoReconnect>[0]) {
        super(dependencies, { exitHintTimeoutMs: 0 });
      }
    },
  };
});

const host: HostRecord = {
  id: "local", displayName: "Local", username: "me", address: "127.0.0.1", sshPort: 22,
  authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "",
};
const frame = {};
const trusted = { senderFrame: frame, sender: Object.assign(new EventEmitter(), {
  mainFrame: frame, id: 42, isDestroyed: () => false, send: vi.fn(),
}) };
const invoke = (channel: string, value?: unknown) => handlers.get(channel)!(trusted, value);
const clearedInputNotice = (connectionId: string) => ({ connectionId, kind: "input-blocked", message: "" });
const codex: CodexCloudStatus = { cliInstalled: true, supportsCloudFlag: true, authKind: "chatgpt", ready: true };
const agy: AgyCloudStatus = {
  cliInstalled: true, supportsRemoteAgentFlag: true, authKind: "google-account", ready: true, remoteEligibility: "unknown",
};
let dispose: (() => void) | undefined;

const projectInput: SaveCloudProjectInput = { name: "ELO", repo: "MisterRaindrop/ELO", codexEnvId: "asenvcfg_elo" };

async function createProjectStore() {
  const dataDirectory = await mkdtemp(join(tmpdir(), "elo-cloud-project-ipc-"));
  onTestFinished(() => rm(dataDirectory, { recursive: true, force: true }));
  return new CloudProjectStore({ dataDirectory });
}

function setup(overrides: Partial<IpcDependencies> = {}) {
  const session: SessionRecord = {
    id: "s1", provider: "moshi", hostId: host.id, remoteSessionId: "terminal-name", tmuxPane: "d0123456789",
    runtimeState: "ready", agentType: "codex", cwd: "/repo", cloud: { provider: "codex", threadId: "thr-1" },
  };
  const pane = {
    paneId: session.tmuxPane!, currentCommand: "zsh", currentPath: session.cwd!, sessionName: "work",
    windowIndex: 1, paneIndex: 0, active: true, windowActive: true, seq: 0,
  };
  const typeCommand = vi.fn(async (_host: HostRecord, _pane: string, _command: string): Promise<"sent" | "busy" | "copy_mode"> => {
    if (session.cloud?.provider === "codex") pane.currentCommand = "codex";
    return "sent";
  });
  const backend = {
    id: "moshi", panes: vi.fn(async () => [pane]), resolveTarget: vi.fn((panes: typeof pane[]) => panes[0]),
    isTerminalId: (value: string) => value === session.tmuxPane,
    sendEof: vi.fn(async (_host: HostRecord, _pane: string, _command: string): Promise<"sent" | "busy" | "copy_mode"> => "sent"),
    sendCancel: vi.fn(async (_host: HostRecord, _pane: string): Promise<"sent" | "copy_mode"> => "sent"),
    killSession: vi.fn(async () => undefined),
    setClientSize: async () => true, forgetClient: vi.fn(),
    capture: vi.fn(async () => "$ "), captureNormalScreen: vi.fn(async (): Promise<string | null | undefined> => ""), typeCommand,
  };
  const getBackend = vi.fn(() => backend);
  const getHost = vi.fn(async (): Promise<HostRecord | undefined> => host);
  const create = vi.fn(async (_host: HostRecord, input: CreateSessionInput): Promise<SessionRecord> =>
    ({ ...session, id: input.name, cloud: input.cloud, accountId: input.accountId }));
  const createSession = vi.fn(async (_host: HostRecord, input: CreateSessionInput) =>
    ({ name: input.name, backend: backend.id, terminalId: pane.paneId }));
  const reloadManualSessions = vi.fn();
  const listManualSessions = vi.fn(async () => [session]);
  const commandRegistry = new Map<string, (input: unknown) => unknown>();
  const trustedSender = (event: unknown) => event === trusted;
  const cloudPolicyStore = { get: vi.fn(async () => ({ allowCloudExecution: true })), set: vi.fn() };
  const dependencies = {
    localUser: host.username, trustedSender, commandRegistry, cloudPolicyStore,
    coordinator: {
      subscribe: () => () => undefined, getSnapshot: () => ({ hosts: [{ host, sessions: [session] }], tasks: [] }),
      reloadManualSessions, reloadTasks: vi.fn(), reloadHosts: vi.fn(), syncHost: vi.fn(async () => undefined),
    },
    hostStore: { get: getHost, list: async () => [host], remove: vi.fn() },
    sshRunner: { closeHost: vi.fn() },
    workbenchStore: { removeHost: vi.fn() },
    manualSessionStore: { create, list: listManualSessions, remove: vi.fn(async () => true), removeHost: vi.fn() },
    sessionBackends: { get: getBackend, has: () => true, forHost: () => backend, forSession: () => backend,
      listAllSessions: async () => [], createSession },
    terminal: { onData: () => () => undefined, onExit: () => () => undefined },
    ...overrides,
  } as unknown as IpcDependencies;
  const ipc = registerIpcHandlers(dependencies);
  dispose = ipc;
  return { session, pane, backend, getBackend, typeCommand, getHost, create, createSession, commandRegistry, trustedSender,
    cloudPolicyStore, reloadManualSessions, listManualSessions, terminalInput: ipc.terminalInput,
    guardTerminalAction: ipc.guardTerminalAction };
}

afterEach(() => {
  dispose?.();
  dispose = undefined;
  handlers.clear();
  listeners.clear();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  setAgentSandboxSettingsStore(undefined);
  setAiProxySettings(undefined);
});

describe("shared cloud project IPC", () => {
  it("shares project changes between trusted desktop IPC and the mobile command registry", async () => {
    const { commandRegistry } = setup({ cloudProjects: await createProjectStore() });
    const mobile = (channel: string, value?: unknown) => commandRegistry.get(channel)!(value);
    for (const channel of ["cloud-projects:list", "cloud-projects:save", "cloud-projects:delete"]) {
      expect(handlers.has(channel)).toBe(true);
      expect(commandRegistry.has(channel)).toBe(true);
      expect(() => handlers.get(channel)!({ ...trusted })).toThrow("Untrusted");
    }

    const saved = await invoke(cloudChannels.projectsSave, projectInput) as CloudProjectRecord;
    expect(saved).toEqual({ ...projectInput, id: expect.any(String), createdAt: expect.any(String), updatedAt: expect.any(String) });
    await expect(mobile(cloudChannels.projectsList)).resolves.toEqual([saved]);
    const updated = await mobile(cloudChannels.projectsSave, { ...projectInput, id: saved.id, name: "Renamed" });
    expect(updated).toEqual({ ...saved, name: "Renamed", updatedAt: expect.any(String) });
    await expect(invoke(cloudChannels.projectsList)).resolves.toEqual([updated]);
    await expect(invoke(cloudChannels.projectsDelete, { id: saved.id })).resolves.toEqual({ removed: true });
    await expect(mobile(cloudChannels.projectsList)).resolves.toEqual([]);
    await expect(mobile(cloudChannels.projectsDelete, { id: saved.id })).resolves.toEqual({ removed: false });
  });

  it("rejects malformed project IDs before calling remove on either path", async () => {
    const cloudProjects = await createProjectStore();
    const remove = vi.spyOn(cloudProjects, "remove");
    const { commandRegistry } = setup({ cloudProjects });
    for (const value of [null, "cp_elo", {}, { id: 1 }, { id: " " }, { id: "bad/id" }]) {
      await expect(invoke(cloudChannels.projectsDelete, value)).rejects.toThrow("Invalid cloud project ID");
      await expect(commandRegistry.get(cloudChannels.projectsDelete)!(value)).rejects.toThrow("Invalid cloud project ID");
    }
    expect(remove).not.toHaveBeenCalled();
  });

  it("lists no projects and rejects writes when the store is unavailable", async () => {
    setup();
    await expect(invoke(cloudChannels.projectsList)).resolves.toEqual([]);
    await expect(invoke(cloudChannels.projectsSave, projectInput)).rejects.toThrow("Cloud project store unavailable");
    await expect(invoke(cloudChannels.projectsDelete, { id: "cp_elo" })).rejects.toThrow("Cloud project store unavailable");
  });
});

describe("cloud desktop IPC", () => {
  it("keeps status, policy and reconnect handlers off the mobile registry and removes them on disposal", () => {
    const { commandRegistry, trustedSender, cloudPolicyStore } = setup();
    const disposePolicy = registerSandboxIpc({ get: vi.fn(), set: vi.fn() }, trustedSender, cloudPolicyStore);
    const channels = ["codex-cloud:status", "agy-cloud:status", "cloud-policy:get", "cloud-policy:set", "session:reconnect-cloud"];
    expect(new Set(cloudDesktopOnlyChannels)).toEqual(new Set(channels));
    expect(commandRegistry.has(ipcChannels.sessionCreate)).toBe(true);
    for (const channel of channels) {
      expect(handlers.has(channel)).toBe(true);
      expect(commandRegistry.has(channel)).toBe(false);
      expect(() => handlers.get(channel)!({ ...trusted })).toThrow("Untrusted");
    }
    dispose!();
    dispose = undefined;
    disposePolicy();
    for (const channel of channels) expect(handlers.has(channel)).toBe(false);
  });

  it.each([{ cloud: { provider: "codex" } }, { cloud: null }, { accountId: "system" }, { accountId: "" }])(
    "rejects forged session:create metadata %j before any lookup or write", async (metadata) => {
      const { commandRegistry, getHost, create } = setup();
      const input = { hostId: host.id, name: "test", kind: "tmux", tmuxTarget: "test", ...metadata };
      const error = "External session:create cannot set cloud or accountId";
      await expect(invoke(ipcChannels.sessionCreate, input)).rejects.toThrow(error);
      await expect(commandRegistry.get(ipcChannels.sessionCreate)!(input)).rejects.toThrow(error);
      expect(getHost).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    },
  );

  it("probes the active Codex profile and AGY's independent settings with the current AI proxy", async () => {
    const saved = { codex: { env: { VAR: "saved" } }, antigravity: { commandOverride: "/opt/agy" } };
    const resolveLaunchAccount = vi.fn<NonNullable<IpcDependencies["resolveLaunchAccount"]>>().mockResolvedValue({
      status: "managed", accountId: "profile", label: "Work", env: { CODEX_HOME: "/work" }, unset: ["MASK"],
    });
    setup({ resolveLaunchAccount, agentLaunchDefaults: async () => ({ agents: saved }) });
    vi.mocked(getCodexCloudStatus).mockResolvedValueOnce({ ...codex, token: "private" } as CodexCloudStatus);
    vi.mocked(getAgyCloudStatus).mockResolvedValueOnce({ ...agy, stdout: "user@example.com", stderr: "private" } as AgyCloudStatus);
    setAiProxySettings({ httpProxyUrl: "http://127.0.0.1:8123" });
    await expect(invoke(cloudChannels.codexStatus, { accountId: "forged" })).resolves.toEqual(codex);
    expect(resolveLaunchAccount).toHaveBeenCalledWith("codex", host, { savedEnv: saved.codex.env });
    expect(getCodexCloudStatus).toHaveBeenCalledWith(expect.objectContaining({
      saved: saved.codex, accountEnv: { CODEX_HOME: "/work" }, accountUnset: ["MASK"], isManagedAccount: true,
      activeAccountId: "profile", activeAccountLabel: "Work", aiProxyEnv: expect.objectContaining({ HTTPS_PROXY: "http://127.0.0.1:8123" }),
    }));
    setAiProxySettings({ httpProxyUrl: "http://127.0.0.1:8124" });
    await expect(invoke(cloudChannels.agyStatus)).resolves.toEqual(agy);
    expect(getAgyCloudStatus).toHaveBeenCalledWith({
      saved: saved.antigravity, aiProxyEnv: expect.objectContaining({ HTTPS_PROXY: "http://127.0.0.1:8124" }),
    });
    expect(resolveLaunchAccount).toHaveBeenCalledOnce();
  });

  it("uses injected probes without forwarding raw errors or running another probe", async () => {
    setup({ getCodexCloudStatus: async () => codex, getAgyCloudStatus: async () => { throw new Error("user@example.com"); } });
    await expect(invoke(cloudChannels.codexStatus)).resolves.toEqual(codex);
    const status = await invoke(cloudChannels.agyStatus);
    expect(status).toMatchObject({ authKind: "unknown", ready: false });
    expect(JSON.stringify(status)).not.toContain("user@example.com");
    expect(getCodexCloudStatus).not.toHaveBeenCalled();
    expect(getAgyCloudStatus).not.toHaveBeenCalled();
  });

  it("passes launch dependencies to the session starter and remembers only local prompts for handoff", async () => {
    const cloudProjects = await createProjectStore();
    const project = await cloudProjects.save(projectInput);
    const resolveLaunchAccount = vi.fn<NonNullable<IpcDependencies["resolveLaunchAccount"]>>().mockResolvedValue({
      status: "managed", accountId: "work", env: { CODEX_HOME: "/profile" }, unset: [],
    });
    const validate = vi.spyOn(cloudLaunch, "validateCodexCloudImagePaths").mockResolvedValue([]);
    const { typeCommand, pane, create, createSession, cloudPolicyStore } = setup({
      cloudProjects, resolveLaunchAccount, aiProxyEnv: async () => ({ HTTPS_PROXY: "http://proxy" }), localImageDirectory: "/images",
    });
    typeCommand.mockImplementation(async () => {
      pane.currentCommand = "codex";
      return "sent";
    });
    setAgentSandboxSettingsStore({ get: async () => ({ mode: "read-only", networkAccess: "none", autoApplyProjectContract: false }) });
    const input = { hostId: host.id, agent: "codex", directory: "/repo", prompt: "private prompt" };
    await expect(invoke(ipcChannels.sessionStart, { ...input, name: "cloud", cloud: { provider: "codex", projectId: project.id } }))
      .resolves.toMatchObject({ startedSessionId: "cloud", launch: "sent" });
    expect(cloudPolicyStore.get).toHaveBeenCalledOnce();
    expect(validate).toHaveBeenCalledWith([], { imageDirectory: "/images" });
    expect(createSession).toHaveBeenCalledWith(host, expect.objectContaining({
      launchEnv: { CODEX_HOME: "/profile", HTTPS_PROXY: "http://proxy" },
    }));
    expect(create).toHaveBeenCalledWith(host, expect.objectContaining({
      cloud: { provider: "codex", projectId: project.id, projectName: project.name, repo: project.repo, envId: project.codexEnvId },
      accountId: "work",
    }));
    const { getTerminalLaunchContext } = vi.mocked(registerHandoffIpc).mock.calls[0][1];
    expect(getTerminalLaunchContext!("cloud")).toBeUndefined();
    setAgentSandboxSettingsStore(undefined);
    pane.currentCommand = "zsh";
    await invoke(ipcChannels.sessionStart, { ...input, name: "local" });
    expect(getTerminalLaunchContext!("local")).toMatchObject({ initialPrompt: input.prompt });
  });
});

describe("manual cloud reconnect", () => {
  const request = { sessionId: "s1" };

  it("uses an explicit Codex thread without changing the default for subsequent manual reconnects", async () => {
    const { session, pane, typeCommand, reloadManualSessions } = setup();
    const input = { ...request, remoteId: "new-thread" };
    typeCommand.mockResolvedValueOnce("busy");
    await expect(invoke(cloudChannels.reconnect, input)).resolves.toMatchObject({ launch: "busy" });
    await expect(invoke(cloudChannels.reconnect, input)).resolves.toMatchObject({ launch: "sent" });
    expect(typeCommand.mock.calls.at(-1)?.[2]).toContain("codex --cloud resume new-thread");
    expect(session.cloud).toEqual({ provider: "codex", threadId: "thr-1" });
    pane.currentCommand = "zsh";
    await expect(invoke(cloudChannels.reconnect, request)).resolves.toMatchObject({ launch: "sent" });
    expect(typeCommand.mock.calls.at(-1)?.[2]).toContain("codex --cloud resume thr-1");
    expect(reloadManualSessions).not.toHaveBeenCalled();
  });

  it("leaves an unset Codex thread unset when a manual resume command is sent", async () => {
    const { session, typeCommand, reloadManualSessions } = setup();
    session.cloud = { provider: "codex", envId: "env-42" };
    await expect(invoke(cloudChannels.reconnect, { ...request, remoteId: "thread-2" }))
      .resolves.toEqual({ ...request, launch: "sent" });
    expect(typeCommand).toHaveBeenCalledExactlyOnceWith(host, session.tmuxPane, expect.stringContaining("codex --cloud resume thread-2"));
    expect(session.cloud).toEqual({ provider: "codex", envId: "env-42" });
    expect(reloadManualSessions).not.toHaveBeenCalled();
  });

  it("resumes the saved Codex thread only in the live pane of the recorded backend", async () => {
    const { typeCommand, backend, getBackend, session } = setup({
      agentLaunchDefaults: async () => ({ agents: { codex: { commandOverride: "mise exec -- codex", extraArgs: "--search" } } }),
    });
    await expect(invoke(cloudChannels.reconnect, request)).resolves.toEqual({ ...request, launch: "sent" });
    expect(getBackend).toHaveBeenCalledWith("moshi");
    expect(backend.resolveTarget).toHaveBeenCalledWith(expect.any(Array), session.tmuxPane, "moshi");
    expect(typeCommand).toHaveBeenCalledExactlyOnceWith(host, session.tmuxPane,
      "env -u MOSHI_PANE -u MOSHI_DAEMON mise exec -- codex --cloud resume thr-1");
  });

  it("keeps the saved Codex environment on a reconnect without a thread", async () => {
    const cloudProjects = await createProjectStore();
    const ensureRepoStub = vi.spyOn(cloudProjects, "ensureRepoStub");
    const { session, typeCommand } = setup({ cloudProjects });
    session.cloud = { provider: "codex", projectId: "cp_elo", repo: "org/ELO", envId: "env-42" };
    await expect(invoke(cloudChannels.reconnect, request)).resolves.toEqual({ ...request, launch: "sent" });
    expect(ensureRepoStub).not.toHaveBeenCalled();
    expect(typeCommand).toHaveBeenCalledExactlyOnceWith(host, session.tmuxPane,
      "env -u MOSHI_PANE -u MOSHI_DAEMON codex --cloud --env env-42");
  });

  it("passes the GitHub repo stub on Codex reconnect when no threadId or envId is present", async () => {
    const ensureRepoStub = vi.fn(async () => "/tmp/stubs/1234/openProxy");
    const { session, typeCommand } = setup({
      cloudProjects: { list: async () => [], get: async () => undefined, save: vi.fn(), remove: vi.fn(), ensureRepoStub },
    });
    session.cloud = { provider: "codex", projectId: "cp_openproxy", projectName: "openProxy", repo: "example/openProxy" };
    await expect(invoke(cloudChannels.reconnect, request)).resolves.toEqual({ ...request, launch: "sent" });
    expect(ensureRepoStub).toHaveBeenCalledExactlyOnceWith("example/openProxy");
    expect(typeCommand).toHaveBeenCalledExactlyOnceWith(host, session.tmuxPane,
      "env -u MOSHI_PANE -u MOSHI_DAEMON codex --cloud -C /tmp/stubs/1234/openProxy");
  });

  it("uses AGY's remote login settings and the explicit ID ahead of the saved conversation on tmux", async () => {
    const resolveLaunchAccount = vi.fn();
    const { session, getBackend, typeCommand, pane } = setup({
      resolveLaunchAccount,
      agentLaunchDefaults: async () => ({ agents: { antigravity: { commandOverride: "/opt/agy", extraArgs: "--mode auto" } } }),
    });
    session.provider = "tmux";
    session.tmuxPane = pane.paneId = "%12";
    session.agentType = "antigravity";
    session.cloud = { provider: "agy", requestedProject: "Other", conversationId: "old" };
    await expect(invoke(cloudChannels.reconnect, { ...request, remoteId: "conv-185" })).resolves.toEqual({ ...request, launch: "sent" });
    expect(getBackend).toHaveBeenCalledWith("tmux");
    expect(resolveLaunchAccount).not.toHaveBeenCalled();
    expect(typeCommand).toHaveBeenCalledExactlyOnceWith(host, "%12", expect.any(String));
    expect(parseExtraArgs(typeCommand.mock.calls[0][2])).toEqual([
      "env", "-u", "MOSHI_PANE", "-u", "MOSHI_DAEMON", "-u", "AGY_ADC_AUTH", "AGY_CLI_DISABLE_AUTO_UPDATE=true",
      "/opt/agy", "--remote-agent", "--settings", '{"modelProvider":""}', "--conversation", "conv-185",
    ]);
  });

  it.skipIf(process.platform === "win32")("refreshes the pinned account and proxy without echoing private values", async () => {
    const savedEnv = { EXTRA: "  $literal 'value'  ", CODEX_ACCESS_TOKEN: "ignored-token" };
    const resolveLaunchAccount = vi.fn<NonNullable<IpcDependencies["resolveLaunchAccount"]>>().mockResolvedValue({
      status: "managed", accountId: "pinned", env: { CODEX_HOME: "/fresh profile" }, unset: ["STALE"],
    });
    const { session, pane, typeCommand } = setup({
      resolveLaunchAccount, aiProxyEnv: async () => ({ HTTPS_PROXY: "http://user:private@proxy.test" }),
      agentLaunchDefaults: async () => ({ agents: { codex: { env: savedEnv } } }),
    });
    session.accountId = "pinned";
    let output = "";
    typeCommand.mockImplementationOnce(async (_host, _pane, line) => {
      // Exercise the one-use environment handoff with a local stand-in, never a provider CLI.
      const command = line.replace("codex --cloud resume thr-2", "/usr/bin/env");
      if (command === line) throw new Error("Missing expected reconnect command");
      const result = await promisify(execFile)("/bin/sh", ["-c", command], {
        timeout: 2_000, env: {
          MOSHI_AGENT_ENV_CODEX_HOME: "/stale", MOSHI_AGENT_ENV_HTTPS_PROXY: "stale-proxy",
          CODEX_ACCESS_TOKEN: "host-token", STALE: "old", MOSHI_PANE: "pane", MOSHI_DAEMON: "daemon",
        },
      });
      output = result.stdout;
      pane.currentCommand = "codex";
      return "sent";
    });
    const result = await invoke(cloudChannels.reconnect, { ...request, remoteId: "thr-2" });
    expect(result).toEqual({ ...request, launch: "sent" });
    expect(resolveLaunchAccount).toHaveBeenCalledExactlyOnceWith("codex", host, { accountId: "pinned", savedEnv });
    expect(JSON.stringify([result, typeCommand.mock.calls])).not.toMatch(/fresh profile|user:private|literal|ignored-token/u);
    expect(output.split("\n")).toEqual(expect.arrayContaining([
      "CODEX_HOME=/fresh profile", "HTTPS_PROXY=http://user:private@proxy.test", "EXTRA=" + savedEnv.EXTRA,
    ]));
    expect(output).not.toMatch(/^(STALE|MOSHI_PANE|MOSHI_DAEMON|CODEX_ACCESS_TOKEN)=/mu);
  });

  it.skipIf(process.platform === "win32")("discards an unread environment when IPC is disposed", async () => {
    const { typeCommand } = setup({ aiProxyEnv: () => ({ HTTPS_PROXY: "http://proxy.test" }) });
    await expect(invoke(cloudChannels.reconnect, request)).resolves.toEqual({ ...request, launch: "sent" });
    const pipe = parseExtraArgs(typeCommand.mock.calls[0][2]).at(-1)!;
    expect(existsSync(pipe)).toBe(true);
    dispose!();
    dispose = undefined;
    await vi.waitFor(() => expect(existsSync(pipe)).toBe(false));
  });

  it.each([undefined, { provider: "unknown" } as const])("rejects unrecognized cloud metadata %j", async (cloud) => {
    const { session, typeCommand } = setup();
    session.cloud = cloud;
    await expect(invoke(cloudChannels.reconnect, request)).rejects.toThrow("known cloud session");
    expect(typeCommand).not.toHaveBeenCalled();
  });

  it.each([null, [], {}, { sessionId: " " }, { ...request, accountId: "forged" },
    ...[null, 4, "", "--env", "a\nb", "a".repeat(161)].map((remoteId) => ({ ...request, remoteId })),
  ])("rejects invalid input %j before looking up the host", async (input) => {
    const { getHost, typeCommand } = setup();
    await expect(invoke(cloudChannels.reconnect, input)).rejects.toThrow("Invalid");
    expect(getHost).not.toHaveBeenCalled();
    expect(typeCommand).not.toHaveBeenCalled();
  });

  it("rejects unknown sessions and remote hosts before resolving credentials", async () => {
    const resolveLaunchAccount = vi.fn();
    const { getHost, typeCommand } = setup({ resolveLaunchAccount });
    await expect(invoke(cloudChannels.reconnect, { sessionId: "missing" })).rejects.toThrow("Session not found");
    getHost.mockResolvedValueOnce({ ...host, sshPort: 2222 });
    await expect(invoke(cloudChannels.reconnect, request)).rejects.toThrow("local host");
    expect(resolveLaunchAccount).not.toHaveBeenCalled();
    expect(typeCommand).not.toHaveBeenCalled();
  });

  it("rechecks sandbox policy for the session's project", async () => {
    setAgentSandboxSettingsStore({ get: async () => ({ mode: "read-only", networkAccess: "none", autoApplyProjectContract: false }) });
    const { typeCommand } = setup({
      cloudPolicyStore: { get: async () => ({ allowCloudExecution: true, projectOverrides: { "/repo": false } }), set: vi.fn() },
    });
    await expect(invoke(cloudChannels.reconnect, request)).rejects.toThrow("allowCloudExecution");
    expect(typeCommand).not.toHaveBeenCalled();
  });

  it.each(["missing", "unavailable"] as const)("stops on a %s Codex account without a system fallback", async (status) => {
    const { session, typeCommand } = setup({
      resolveLaunchAccount: async () => ({ status, accountId: "work", reason: "sensitive detail" }),
    });
    session.accountId = "work";
    await expect(invoke(cloudChannels.codexStatus)).resolves.toMatchObject({ ready: false });
    expect(getCodexCloudStatus).not.toHaveBeenCalled();
    await expect(invoke(cloudChannels.reconnect, request)).rejects.toThrow("original cloud account");
    expect(typeCommand).not.toHaveBeenCalled();
  });

  it("does not write to an absent pane or one running a program", async () => {
    const { backend, pane, typeCommand } = setup();
    backend.panes.mockResolvedValueOnce([]);
    await expect(invoke(cloudChannels.reconnect, request)).resolves.toEqual({ ...request, launch: "unavailable" });
    pane.currentCommand = "codex";
    await expect(invoke(cloudChannels.reconnect, request)).resolves.toEqual({ ...request, launch: "busy" });
    expect(typeCommand).not.toHaveBeenCalled();
  });

  it("does not fall back to a namesake pane after a daemon terminal disappears", async () => {
    const { pane, typeCommand } = setup();
    pane.paneId = "d9876543210";
    await expect(invoke(cloudChannels.reconnect, request)).resolves.toEqual({ ...request, launch: "unavailable" });
    expect(typeCommand).not.toHaveBeenCalled();
  });

  it.each(["busy", "copy_mode", "failed"] as const)("never retries a guarded write that returns %s", async (launch) => {
    const { typeCommand } = setup();
    if (launch === "failed") typeCommand.mockRejectedValueOnce(new Error("sensitive backend error"));
    else typeCommand.mockResolvedValueOnce(launch);
    const result = await invoke(cloudChannels.reconnect, request);
    expect(result).toMatchObject({ ...request, launch });
    expect(JSON.stringify(result)).not.toContain("sensitive");
    expect(typeCommand).toHaveBeenCalledOnce();
  });
});

describe.skipIf(process.platform === "win32")("focused Codex Cloud terminals", () => {
  async function openCloudTerminal(exitScreen = "Session ID: recovered-42\n$ ", manualSessionStore?: ManualSessionStore) {
    const home = await mkdtemp(join(tmpdir(), "elo-cloud-ipc-"));
    onTestFinished(() => rm(home, { recursive: true, force: true }));
    const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url");
    const access_token = `eyJhbGciOiJSUzI1NiJ9.${payload}.test`;
    await writeFile(join(home, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token } }));
    const resolveLaunchAccount = vi.fn<NonNullable<IpcDependencies["resolveLaunchAccount"]>>().mockResolvedValue({
      status: "managed", accountId: "work", env: { CODEX_HOME: home }, unset: ["STALE"],
    });
    const write = vi.fn((_id: string, _keys: string) => {});
    const exit = new EventEmitter();
    const active = new Set<string>();
    let opened = 0;
    const terminal = {
      open: async () => {
        const id = "view-" + ++opened;
        active.add(id);
        return { connectionId: id, transport: "daemon" };
      },
      has: (id: string) => active.has(id), write, close: (id: string) => active.delete(id), onData: () => () => undefined,
      closeSession: vi.fn(), closeHost: vi.fn(), resize: vi.fn(),
      onExit: (listener: () => void) => {
        exit.on("exit", listener);
        return () => exit.off("exit", listener);
      },
    };
    const focus = vi.spyOn(CodexCloudAutoReconnect.prototype, "focus");
    const agentPaste = vi.fn<NonNullable<IpcDependencies["agentPaste"]>>().mockResolvedValue("sent");
    const codexDefaults: AgentLaunchDefault = { env: { CODEX_ACCESS_TOKEN: "masked-token" } };
    const context = setup({
      terminal: terminal as unknown as IpcDependencies["terminal"], resolveLaunchAccount, agentPaste,
      ...(manualSessionStore && { manualSessionStore }),
      agentLaunchDefaults: async () => ({ agents: { codex: codexDefaults } }),
      aiProxyEnv: () => ({ HTTPS_PROXY: "http://user:private@proxy.test" }),
    });
    const { session, pane, backend } = context;
    if (manualSessionStore) {
      const [stored] = await manualSessionStore.list();
      Object.assign(session, stored);
      pane.paneId = session.tmuxPane!;
    } else {
      session.accountId = "work";
      session.cloud = { provider: "codex", envId: "env1", projectId: "cp_elo" };
    }
    pane.currentCommand = "codex";
    // Daemon pane listings can still show Codex after it has yielded the foreground.
    const getForegroundCommand = vi.fn(async () => pane.currentCommand);
    Object.assign(backend, { getForegroundCommand });
    const output = { exitScreen };
    backend.capture.mockImplementation(async () =>
      "■ Your cloud sign-in changed or expired. Sign in again to access this conversation.\n› \x1b[2mAsk Codex\x1b[0m");
    backend.sendEof.mockImplementation(async () => {
      getForegroundCommand.mockResolvedValue("/bin/zsh");
      backend.capture.mockResolvedValue(output.exitScreen);
      return "sent";
    });
    context.typeCommand.mockImplementation(async () => {
      getForegroundCommand.mockResolvedValue("codex");
      return "sent";
    });
    const input = { sessionId: session.id, hostId: host.id, columns: 120, rows: 30 };
    const openView = async (sessionId = session.id) =>
      (await invoke(ipcChannels.terminalOpen, { ...input, sessionId }) as { connectionId: string }).connectionId;
    const connectionId = await openView();
    expect(connectionId).toBe("view-1");
    const send = (data: string, id = connectionId, binary = false) =>
      listeners.get(ipcChannels.terminalWrite)!(trusted, { connectionId: id, data, binary });
    const acceptShell = async (id = connectionId) => {
      send("blocked", id);
      send("\x03", id);
      await vi.waitFor(() => {
        expect(backend.sendCancel).toHaveBeenCalledExactlyOnceWith(host, pane.paneId);
        expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, clearedInputNotice(id));
      }, { interval: 5 });
      expect(write).not.toHaveBeenCalledWith(id, "\x03");
    };
    const pasteVia = (source: "desktop" | "mobile", text: string) => {
      const value = { sessionId: session.id, hostId: host.id, text };
      return source === "mobile" ? context.commandRegistry.get(ipcChannels.agentPaste)!(value) : invoke(ipcChannels.agentPaste, value);
    };
    const front = (focused: boolean, visible?: boolean, connectionIds = [connectionId], focusedConnectionId?: string | null) => {
      const calls = focus.mock.calls.length;
      listeners.get(ipcChannels.terminalFront)!(trusted, {
        connectionIds, focused, visible, ...(focusedConnectionId !== undefined && { focusedConnectionId }),
      });
      return Promise.all(focus.mock.results.slice(calls).map((result) => result.value));
    };
    const leaveFront = async (event: "tab switch" | "blur" | "hide") => {
      if (event === "tab switch") return front(true, true, [await openView("other-session")]);
      return event === "blur" ? front(false, true) : front(true, false);
    };
    const exitView = (id = connectionId) => {
      active.delete(id);
      exit.emit("exit", { connectionId: id });
    };
    return { ...context, codexDefaults, resolveLaunchAccount, write, home, front, focus, connectionId, getForegroundCommand, access_token,
      openView, leaveFront, send, exit: exitView, agentPaste, pasteVia, output, acceptShell,
      sendEof: backend.sendEof, sendCancel: backend.sendCancel, resize: terminal.resize };
  }

  it("recognizes a custom Codex executable on manual launch and subsequent automatic recovery", async () => {
    const { session, pane, codexDefaults, getForegroundCommand, typeCommand, sendEof, front, send, write, connectionId } =
      await openCloudTerminal();
    codexDefaults.commandOverride = "/opt/bin/codex-custom";
    pane.currentCommand = "zsh";
    typeCommand.mockImplementation(async () => {
      pane.currentCommand = "codex-custom";
      getForegroundCommand.mockResolvedValue("codex-custom");
      return "sent";
    });

    await expect(invoke(cloudChannels.reconnect, { sessionId: session.id, remoteId: "thread-B" }))
      .resolves.toEqual({ sessionId: session.id, launch: "sent" });
    expect(typeCommand.mock.calls[0][2]).toContain("/opt/bin/codex-custom --cloud resume thread-B");
    send("manual");
    expect(write).toHaveBeenCalledExactlyOnceWith(connectionId, "manual");

    await front(true);
    expect(sendEof).toHaveBeenCalledExactlyOnceWith(host, pane.paneId, "codex-custom");
    expect(typeCommand.mock.calls[1][2]).toContain("/opt/bin/codex-custom --cloud resume recovered-42");
    send("automatic");
    expect(write).toHaveBeenLastCalledWith(connectionId, "automatic");
  });

  it.each([["sent", "vim"], ["sent", "zsh"], ["failed", "vim"]] as const)(
    "keeps a custom Codex launch (%s) locked on %s until the configured binary starts",
    async (launch, other) => {
      const { session, pane, codexDefaults, getForegroundCommand, typeCommand, send, write, connectionId } =
        await openCloudTerminal();
      codexDefaults.commandOverride = "/opt/bin/codex-custom";
      pane.currentCommand = "zsh";
      getForegroundCommand.mockResolvedValue(other);
      if (launch === "failed") typeCommand.mockRejectedValueOnce(new Error("lost acknowledgement"));
      else typeCommand.mockResolvedValueOnce("sent");
      vi.useFakeTimers();
      try {
        const pending = invoke(cloudChannels.reconnect, { sessionId: session.id });
        await vi.waitFor(() => expect(typeCommand).toHaveBeenCalledOnce(), { interval: 5 });
        await vi.advanceTimersByTimeAsync(4_500);
        await expect(pending).resolves.toMatchObject({ launch });

        send("blocked");
        await vi.advanceTimersByTimeAsync(0);
        expect(trusted.sender.send).toHaveBeenLastCalledWith(ipcChannels.terminalError, {
          connectionId, kind: "input-blocked", message: expect.stringContaining("Ctrl+C"),
        });
        getForegroundCommand.mockResolvedValue("codex-custom");
        send("recheck");
        await vi.advanceTimersByTimeAsync(0);
        expect(write).not.toHaveBeenCalled();
        expect(trusted.sender.send).toHaveBeenLastCalledWith(ipcChannels.terminalError, clearedInputNotice(connectionId));
        send("fresh");
        expect(write).toHaveBeenCalledExactlyOnceWith(connectionId, "fresh");
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    [ipcChannels.sessionDelete, "manual"],
    [ipcChannels.terminalEndSession, "manual"],
    [ipcChannels.terminalEndSession, "discovered"],
    [ipcChannels.hostRemove, "manual"],
  ] as const)("releases the shell lock and sign-in limit on %s for a %s session", async (channel, source) => {
    const { session, listManualSessions, backend, front, exit, terminalInput, getForegroundCommand, output,
      openView, write, typeCommand } = await openCloudTerminal("$ ");
    if (source === "discovered") listManualSessions.mockResolvedValue([]);
    await front(true);
    expect(typeCommand).not.toHaveBeenCalled();
    exit();
    const typed = vi.fn();
    expect(() => terminalInput.writeForSession(session.id, "late", typed)).toThrow("Ctrl+C");

    await invoke(channel, channel === ipcChannels.hostRemove ? { hostId: host.id } : { sessionId: session.id });
    terminalInput.writeForSession(session.id, "fresh", typed);
    expect(typed).toHaveBeenCalledOnce();

    // A replacement session can reuse the ID and the same account fingerprint.
    const reopened = await openView();
    getForegroundCommand.mockResolvedValue("codex");
    backend.capture.mockResolvedValue("■ Your cloud sign-in changed or expired. Sign in again to access this conversation.\n› ");
    output.exitScreen = "Session ID: replacement\n$ ";
    await front(true, true, [reopened]);
    expect(backend.sendEof).toHaveBeenCalledTimes(2);
    expect(write).not.toHaveBeenCalled();
    expect(typeCommand).toHaveBeenCalledExactlyOnceWith(host, session.tmuxPane, expect.stringContaining("codex --cloud resume replacement"));
  });

  async function launchInFlight(result: "sent" | "busy" | "copy_mode" | "error" = "sent") {
    const context = await openCloudTerminal();
    const startup = vi.fn(async () => "codex");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    context.typeCommand.mockImplementationOnce(async () => {
      await gate;
      if (result === "error") throw new Error("delivery failed");
      if (result === "sent") context.getForegroundCommand.mockImplementation(startup);
      return result;
    });
    const pending = context.front(true);
    await vi.waitFor(() => expect(context.typeCommand).toHaveBeenCalledOnce(), { interval: 5 });
    return { ...context, startup, finish: () => { release(); return pending; } };
  }

  async function openWithManualOverride(savedThreadId: string | undefined, exitScreen: string) {
    const context = await openCloudTerminal(exitScreen);
    const { session, pane, typeCommand } = context;
    if (savedThreadId) session.cloud = { provider: "codex", threadId: savedThreadId };
    const savedCloud = { ...session.cloud };
    pane.currentCommand = "zsh";
    await expect(invoke(cloudChannels.reconnect, { sessionId: session.id, remoteId: "thread-B" }))
      .resolves.toEqual({ sessionId: session.id, launch: "sent" });
    expect(context.getForegroundCommand).toHaveBeenCalledExactlyOnceWith(pane.paneId, { fresh: true, host });
    expect(typeCommand).toHaveBeenCalledExactlyOnceWith(host, pane.paneId, expect.stringContaining("codex --cloud resume thread-B"));
    expect(session.cloud).toEqual(savedCloud);
    typeCommand.mockClear();
    pane.currentCommand = "codex";
    return { ...context, savedCloud };
  }

  it.each([
    ["thread-A", undefined],
    ["thread-A", "thread-B"],
    ["thread-A", "thread-A"],
    [undefined, "thread-B"],
    [undefined, undefined],
  ] as const)("preserves the on-disk default across restart after a manual switch (saved %s, exit %s)", async (saved, exited) => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "elo-cloud-restart-"));
    onTestFinished(() => rm(dataDirectory, { recursive: true, force: true }));
    const store = new ManualSessionStore({ dataDirectory });
    const original = await store.create(host, {
      hostId: host.id, name: "work", kind: "moshi", tmuxTarget: "d0123456789", cwd: "/repo",
      agentType: "codex", accountId: "work", cloud: { provider: "codex", envId: "env1", threadId: saved },
    });
    const metadata = await readFile(store.cloudFilePath, "utf8");
    const before = await openCloudTerminal("$ ", store);
    before.pane.currentCommand = "zsh";
    await expect(invoke(cloudChannels.reconnect, { sessionId: original.id, remoteId: "thread-B" }))
      .resolves.toMatchObject({ launch: "sent" });
    expect(before.typeCommand).toHaveBeenCalledExactlyOnceWith(host, original.tmuxPane, expect.stringContaining("codex --cloud resume thread-B"));
    expect(before.reloadManualSessions).not.toHaveBeenCalled();
    dispose!();

    const normal = "codex resume thread-A\n$ codex --cloud resume thread-B\n";
    const exitScreen = normal + (exited ? "Session ID: " + exited + "\n" : "") + "$ ";
    const after = await openCloudTerminal(exitScreen, new ManualSessionStore({ dataDirectory }));
    after.backend.captureNormalScreen.mockResolvedValue(normal);
    expect(after.session.id).toBe(original.id);
    expect(after.pane.paneId).toBe(original.tmuxPane);
    await after.front(true);
    expect(after.sendEof).toHaveBeenCalledExactlyOnceWith(host, original.tmuxPane, "codex");
    expect(after.write).not.toHaveBeenCalled();
    if (exited) {
      expect(after.typeCommand).toHaveBeenCalledExactlyOnceWith(host, original.tmuxPane, expect.stringContaining("codex --cloud resume " + exited));
      after.send("fresh");
      expect(after.write).toHaveBeenLastCalledWith(after.connectionId, "fresh");
    } else {
      expect(after.typeCommand).not.toHaveBeenCalled();
      expect(() => after.terminalInput.writeForSession(original.id, "late\r", vi.fn())).toThrow("Ctrl+C");
    }
    expect(after.session.cloud).toEqual(original.cloud);
    expect(after.reloadManualSessions).not.toHaveBeenCalled();
    expect(await readFile(store.cloudFilePath, "utf8")).toBe(metadata);
  });

  it.each(["thr-1", undefined])("recovers a freshly identified manual override without changing saved ID %s", async (saved) => {
    const { session, savedCloud, pane, front, sendEof, typeCommand, reloadManualSessions } =
      await openWithManualOverride(saved, "Session ID: thread-B\n$ ");
    await front(true);
    expect(sendEof).toHaveBeenCalledExactlyOnceWith(host, pane.paneId, "codex");
    expect(typeCommand).toHaveBeenCalledExactlyOnceWith(host, pane.paneId, expect.stringContaining("codex --cloud resume thread-B"));
    expect(reloadManualSessions).not.toHaveBeenCalled();
    expect(session.cloud).toEqual(savedCloud);
  });

  it.each(["thr-1", undefined])("never guesses a manual thread before or after desktop Ctrl+C with saved ID %s", async (saved) => {
    const { session, savedCloud, front, send, backend, getForegroundCommand, connectionId, write, typeCommand,
      terminalInput, acceptShell } = await openWithManualOverride(saved, "$ ");
    await front(true);
    expect(typeCommand).not.toHaveBeenCalled();
    expect(() => terminalInput.writeForSession(session.id, "late", vi.fn())).toThrow("Ctrl+C");
    await acceptShell();
    send("codex --cloud resume thread-C\r");
    getForegroundCommand.mockResolvedValue("codex");
    backend.capture.mockResolvedValue("codex --cloud resume thread-C\n■ Cloud stream ended. Reopen the conversation to reconnect.\n› ");
    await front(true);
    expect(backend.sendEof).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledExactlyOnceWith(connectionId, "codex --cloud resume thread-C\r");
    expect(typeCommand).not.toHaveBeenCalled();
    expect(session.cloud).toEqual(savedCloud);
    expect(() => terminalInput.writeForSession(session.id, "late", vi.fn())).toThrow("Ctrl+C");
  });

  it.each([
    ["thr-1", "thr-1"],
    [undefined, "thread-C"],
  ] as const)("requires fresh evidence again after resuming %s from exit ID %s", async (saved, exited) => {
    const { session, savedCloud, pane, front, backend, output, typeCommand, reloadManualSessions, terminalInput } =
      await openWithManualOverride(saved, "Session ID: " + exited + "\n$ ");
    await front(true);
    expect(typeCommand).toHaveBeenCalledExactlyOnceWith(host, pane.paneId, expect.stringContaining("codex --cloud resume " + exited));
    expect(session.cloud).toEqual(savedCloud);

    output.exitScreen = "$ ";
    backend.capture.mockResolvedValue("■ Cloud stream ended. Reopen the conversation to reconnect.\n› ");
    await front(true);
    expect(backend.sendEof).toHaveBeenCalledTimes(2);
    expect(typeCommand).toHaveBeenCalledOnce();
    expect(reloadManualSessions).not.toHaveBeenCalled();
    expect(() => terminalInput.writeForSession(session.id, "late\r", vi.fn())).toThrow("Ctrl+C");
  });

  it("uses the default for a manual reconnect and follows a subsequent in-pane switch on focus", async () => {
    const { session, pane, front, typeCommand, savedCloud } = await openWithManualOverride("thr-1", "Session ID: thread-B\n$ ");
    pane.currentCommand = "zsh";
    await expect(invoke(cloudChannels.reconnect, { sessionId: session.id })).resolves.toMatchObject({ launch: "sent" });
    expect(typeCommand).toHaveBeenCalledExactlyOnceWith(host, pane.paneId, expect.stringContaining("codex --cloud resume thr-1"));
    pane.currentCommand = "codex";
    await front(true);
    expect(typeCommand).toHaveBeenCalledTimes(2);
    expect(typeCommand).toHaveBeenLastCalledWith(host, pane.paneId, expect.stringContaining("codex --cloud resume thread-B"));
    expect(session.cloud).toEqual(savedCloud);
  });

  async function openWithUnconfirmedOverride(saved: string | undefined, outcome: "timeout" | "Ctrl+C") {
    const context = await openCloudTerminal("$ ");
    const { session, pane, front, acceptShell, sendEof, getForegroundCommand, typeCommand, terminalInput } = context;
    if (saved) session.cloud = { provider: "codex", threadId: saved };
    await front(true);
    expect(() => terminalInput.writeForSession(session.id, "input", vi.fn())).toThrow("Ctrl+C");
    expect(typeCommand).not.toHaveBeenCalled();

    pane.currentCommand = "zsh";
    getForegroundCommand.mockClear().mockResolvedValue("zsh");
    typeCommand.mockResolvedValueOnce("sent");
    vi.useFakeTimers();
    try {
      const pending = invoke(cloudChannels.reconnect, { sessionId: session.id, remoteId: "thread-B" });
      await vi.waitFor(() => expect(getForegroundCommand).toHaveBeenCalledWith(pane.paneId, { fresh: true, host }));
      await vi.advanceTimersByTimeAsync(4_500);
      await expect(pending).resolves.toEqual({ sessionId: session.id, launch: "sent" });
    } finally {
      vi.useRealTimers();
    }
    if (outcome === "Ctrl+C") await acceptShell();
    expect(typeCommand).toHaveBeenCalledExactlyOnceWith(host, pane.paneId, expect.stringContaining("codex --cloud resume thread-B"));
    typeCommand.mockClear();
    sendEof.mockClear();

    const disconnect = async (exitId?: string) => {
      pane.currentCommand = "codex";
      getForegroundCommand.mockResolvedValue("codex");
      context.backend.capture.mockResolvedValue("■ Cloud stream ended. Reopen the conversation to reconnect.\n› ");
      context.output.exitScreen = exitId ? "Session ID: " + exitId + "\n$ " : "$ ";
      await front(true);
    };
    return { ...context, disconnect };
  }

  it.each([
    ["timeout", "thread-A"],
    ["Ctrl+C", "thread-A"],
    ["timeout", undefined],
  ] as const)("blocks hintless fallback after manual %s with saved %s", async (outcome, saved) => {
    const { disconnect, session, sendEof, typeCommand, terminalInput } =
      await openWithUnconfirmedOverride(saved, outcome);
    await disconnect();
    expect(sendEof).toHaveBeenCalledExactlyOnceWith(host, session.tmuxPane, "codex");
    expect(typeCommand).not.toHaveBeenCalled();
    expect(() => terminalInput.writeForSession(session.id, "input", vi.fn())).toThrow("Ctrl+C");
  });

  it.each([
    ["Ctrl+C", "thread-A", "thread-B"],
    ["Ctrl+C", "thread-A", "thread-C"],
    ["timeout", "thread-A", "thread-A"],
    ["timeout", undefined, "thread-B"],
    ["timeout", undefined, "thread-C"],
  ] as const)("uses the fresh exit ID after manual %s (saved %s, exit %s)", async (outcome, saved, exited) => {
    const { disconnect, session, pane, typeCommand, reloadManualSessions } =
      await openWithUnconfirmedOverride(saved, outcome);
    const savedCloud = { ...session.cloud };
    await disconnect(exited);
    expect(typeCommand).toHaveBeenCalledExactlyOnceWith(host, pane.paneId, expect.stringContaining("codex --cloud resume " + exited));
    expect(session.cloud).toEqual(savedCloud);
    expect(reloadManualSessions).not.toHaveBeenCalled();
  });

  it("refuses a hintless exit even after a manual reconnect to the default", async () => {
    const { disconnect, session, pane, typeCommand, terminalInput } =
      await openWithUnconfirmedOverride("thread-A", "timeout");
    await expect(invoke(cloudChannels.reconnect, { sessionId: session.id })).resolves.toMatchObject({ launch: "sent" });
    expect(typeCommand).toHaveBeenCalledExactlyOnceWith(host, pane.paneId, expect.stringContaining("codex --cloud resume thread-A"));
    typeCommand.mockClear();
    await disconnect();
    expect(typeCommand).not.toHaveBeenCalled();
    expect(() => terminalInput.writeForSession(session.id, "late\r", vi.fn())).toThrow("Ctrl+C");
  });

  it.each([
    ["thr-1", "thread-B"],
    ["thr-1", "another-thread"],
    ["thr-1", undefined],
    [undefined, "thread-B"],
    [undefined, "another-thread"],
  ] as const)("refuses a manual override if the saved ID changes from %s to %s during recovery", async (saved, next) => {
    const { session, front, getForegroundCommand, typeCommand, terminalInput } =
      await openWithManualOverride(saved, "Session ID: thread-B\n$ ");
    // Focus intentionally hides launch results from the renderer.
    const recovery = vi.spyOn(terminalInput as typeof terminalInput & { recover: CodexCloudAutoReconnect["recover"] }, "recover");
    getForegroundCommand.mockResolvedValueOnce("codex").mockImplementationOnce(async () => {
      session.cloud = { provider: "codex", threadId: next };
      return "zsh";
    });
    await front(true);
    expect(recovery).toHaveResolvedWith("unavailable");
    expect(typeCommand).not.toHaveBeenCalled();
    expect(() => terminalInput.writeForSession(session.id, "draft\r", vi.fn())).toThrow("Ctrl+C");
  });

  it.each(["saved-elsewhere", "recovered-42"])("stops if the missing default becomes %s while Codex exits", async (next) => {
    const { front, session, sendEof, reloadManualSessions, typeCommand, getForegroundCommand,
      terminalInput } = await openCloudTerminal();
    expect(session.cloud).not.toHaveProperty("threadId");
    getForegroundCommand.mockResolvedValueOnce("codex").mockImplementationOnce(async () => {
      session.cloud = { provider: "codex", threadId: next };
      return "zsh";
    });
    await front(true);
    expect(sendEof).toHaveBeenCalledExactlyOnceWith(host, session.tmuxPane, "codex");
    expect(session.cloud).toMatchObject({ threadId: next });
    expect(reloadManualSessions).not.toHaveBeenCalled();
    expect(typeCommand).not.toHaveBeenCalled();
    expect(() => terminalInput.writeForSession(session.id, "draft\r", vi.fn())).toThrow("Ctrl+C");
  });

  it("resumes the fresh exit ID privately in the same pane without changing the saved metadata", async () => {
    const { front, home, access_token, resolveLaunchAccount, write, pane, backend, getForegroundCommand,
      typeCommand, reloadManualSessions, session } = await openCloudTerminal();
    let output = "";
    typeCommand.mockImplementationOnce(async (_host, _id, line) => {
      const command = line.replace("codex --cloud resume recovered-42", "/usr/bin/env");
      if (command === line) throw new Error("Missing expected reconnect command");
      output = (await promisify(execFile)("/bin/sh", ["-c", command], { timeout: 2_000, env: { CODEX_ACCESS_TOKEN: "old" } })).stdout;
      getForegroundCommand.mockResolvedValue("codex");
      return "sent";
    });
    await Promise.all([front(true, true), front(true)]);
    expect(resolveLaunchAccount).toHaveBeenCalledWith("codex", host, expect.objectContaining({ accountId: "work" }));
    expect(backend.capture).toHaveBeenCalledWith(host, pane.paneId, { escapes: true, lines: 40 });
    expect(getForegroundCommand).toHaveBeenCalledWith(pane.paneId, { fresh: true, host });
    expect(backend.sendEof).toHaveBeenCalledExactlyOnceWith(host, pane.paneId, "codex");
    expect(write).not.toHaveBeenCalled();
    expect(session.cloud).toEqual({ provider: "codex", envId: "env1", projectId: "cp_elo" });
    expect(reloadManualSessions).not.toHaveBeenCalled();
    expect(typeCommand).toHaveBeenCalledExactlyOnceWith(host, pane.paneId, expect.stringContaining("codex --cloud resume recovered-42"));
    expect(output.split("\n")).toEqual(expect.arrayContaining([`CODEX_HOME=${home}`, "HTTPS_PROXY=http://user:private@proxy.test"]));
    expect(output).not.toMatch(/^CODEX_ACCESS_TOKEN=/mu);
    const visible = JSON.stringify([write.mock.calls, typeCommand.mock.calls, trusted.sender.send.mock.calls]);
    expect(visible).not.toContain(access_token);
    expect(visible).not.toContain(home);
    expect(visible).not.toMatch(/private@|masked-token/u);
  });

  it.each([
    ["$ ", undefined],
    ["Session ID: thread-B\n$ ", "thread-B"],
    ["codex resume thread-A\n$ ", "thread-A"],
  ] as const)("checks exit output against the daemon's saved normal screen before resuming (%j)", async (output, expected) => {
    const normal = "codex resume thread-A\n$ codex --cloud\n";
    const { front, session, pane, backend, typeCommand, terminalInput } =
      await openCloudTerminal(normal + output);
    backend.captureNormalScreen.mockResolvedValue(normal);
    await front(true);
    expect(session.cloud).not.toHaveProperty("threadId");
    expect(backend.captureNormalScreen).toHaveBeenCalledExactlyOnceWith(host, pane.paneId, { lines: 40 });
    expect(backend.sendEof).toHaveBeenCalledExactlyOnceWith(host, pane.paneId, "codex");
    expect(backend.captureNormalScreen.mock.invocationCallOrder[0]).toBeLessThan(backend.sendEof.mock.invocationCallOrder[0]);
    if (expected) {
      expect(typeCommand).toHaveBeenCalledExactlyOnceWith(host, pane.paneId, expect.stringContaining("codex --cloud resume " + expected));
    } else {
      expect(typeCommand).not.toHaveBeenCalled();
      expect(() => terminalInput.writeForSession(session.id, "late\r", vi.fn())).toThrow("Ctrl+C");
    }
  });

  it("keeps a banner-only Codex session open for input without normal-screen capture", async () => {
    const { front, backend, typeCommand, write, connectionId, send } = await openCloudTerminal();
    Object.assign(backend, { captureNormalScreen: undefined });
    await front(true);
    expect(backend.sendEof).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(typeCommand).not.toHaveBeenCalled();
    send("still typing");
    expect(write).toHaveBeenCalledExactlyOnceWith(connectionId, "still typing");
  });

  it("refuses restored shell history that lacks the pre-exit inline transcript", async () => {
    const { front, backend, typeCommand, session, terminalInput } =
      await openCloudTerminal("codex resume thread-A\n$ codex --cloud\n$ ");
    Object.assign(backend, { captureNormalScreen: undefined });
    backend.capture.mockResolvedValue("• Last reply\n■ Cloud stream ended. Reopen the conversation to reconnect.\n› ");
    await front(true);
    expect(backend.sendEof).toHaveBeenCalledExactlyOnceWith(host, session.tmuxPane, "codex");
    expect(typeCommand).not.toHaveBeenCalled();
    expect(() => terminalInput.writeForSession(session.id, "late\r", vi.fn())).toThrow("Ctrl+C");
  });

  it("resumes inline Codex only from output appended to the retained transcript", async () => {
    const retained = "codex resume thread-A\n■ Cloud stream ended. Reopen the conversation to reconnect.\n";
    const { front, backend, typeCommand, pane } = await openCloudTerminal(retained + "Session ID: thread-B\n$ ");
    backend.captureNormalScreen.mockResolvedValue(undefined);
    backend.capture.mockResolvedValue(retained + "› ");
    await front(true);
    expect(typeCommand).toHaveBeenCalledExactlyOnceWith(host, pane.paneId, expect.stringContaining("codex --cloud resume thread-B"));
  });

  it("does nothing on blur, hidden views, unknown connections or non-Codex sessions", async () => {
    const { front, session, resolveLaunchAccount, backend } = await openCloudTerminal();
    await front(false, true);
    await front(true, false);
    await front(true, true, ["other"]);
    for (const cloud of [undefined, { provider: "agy" } as const, { provider: "unknown" } as const]) {
      session.cloud = cloud;
      await front(true, true);
    }
    expect(resolveLaunchAccount).not.toHaveBeenCalled();
    expect(backend.capture).not.toHaveBeenCalled();
    expect(backend.sendEof).not.toHaveBeenCalled();
  });

  it("probes only the newly focused split while sizing every visible connection", async () => {
    const { front, focus, openView, connectionId: left, backend, typeCommand } = await openCloudTerminal();
    const blur = vi.spyOn(CodexCloudAutoReconnect.prototype, "blur");
    const sizing = vi.spyOn(TmuxClientSizing.prototype, "setFront");
    const right = await openView("right");
    backend.capture.mockResolvedValueOnce("• Ready\n› ");
    await front(true, true, [left, right], left);
    expect(sizing).toHaveBeenLastCalledWith([left, right], true, true);
    expect(focus.mock.calls).toEqual([[left]]);

    const third = await openView("third");
    await front(true, true, [left, right, third], left);
    expect(sizing).toHaveBeenLastCalledWith([left, right, third], true, true);
    await front(true, true, [left, right], left);
    expect(focus.mock.calls).toEqual([[left]]);
    expect(blur).not.toHaveBeenCalled();
    await front(true, true, [left, right], right);
    expect(blur.mock.calls).toEqual([[left]]);
    expect(focus.mock.calls).toEqual([[left], [right]]);
    expect(backend.sendEof).not.toHaveBeenCalled();
    await front(true, true, [left, right], left);
    expect(blur.mock.calls).toEqual([[left], [right]]);
    expect(focus.mock.calls).toEqual([[left], [right], [left]]);
    expect(backend.sendEof).toHaveBeenCalledOnce();
    expect(typeCommand).toHaveBeenCalledOnce();
  });

  it("blurs a covered pane without dropping split sizing and recovers when the dialog closes", async () => {
    const { front, focus, openView, connectionId: left, backend, typeCommand } = await openCloudTerminal();
    const blur = vi.spyOn(CodexCloudAutoReconnect.prototype, "blur");
    const sizing = vi.spyOn(TmuxClientSizing.prototype, "setFront");
    const splits = [left, await openView("right")];
    backend.capture.mockResolvedValueOnce("• Ready\n› ");
    await front(true, true, splits, left);
    await front(true, true, splits, null);
    expect(sizing).toHaveBeenLastCalledWith(splits, true, true);
    expect(blur).toHaveBeenCalledExactlyOnceWith(left);
    expect(focus.mock.calls).toEqual([[left]]);
    expect(backend.sendEof).not.toHaveBeenCalled();
    await front(true, true, splits, left);
    expect(focus.mock.calls).toEqual([[left], [left]]);
    expect(backend.sendEof).toHaveBeenCalledOnce();
    expect(typeCommand).toHaveBeenCalledOnce();
  });

  it("requires an explicitly focused connection to be visible and subscribed by the sender", async () => {
    const { front, focus, connectionId, sendEof } = await openCloudTerminal();
    await front(true, true, [], connectionId);
    await front(false, true, [connectionId], connectionId);
    await front(true, false, [connectionId], connectionId);
    await invoke(ipcChannels.terminalUnsubscribe, { connectionId });
    await front(true, true, [connectionId], connectionId);
    expect(focus).not.toHaveBeenCalled();
    expect(sendEof).not.toHaveBeenCalled();
  });

  it.each(["tab switch", "blur", "hide", "destroyed", "render-process-gone", "unsubscribe"] as const)(
    "cancels a pending focus probe on %s before the capture can trigger EOF", async (event) => {
      const { front, leaveFront, backend, connectionId, typeCommand } = await openCloudTerminal();
      let finishCapture!: (screen: string) => void;
      backend.capture.mockReturnValueOnce(new Promise((resolve) => { finishCapture = resolve; }));
      const pending = front(true);
      await vi.waitFor(() => expect(backend.capture).toHaveBeenCalledOnce(), { interval: 5 });
      if (event === "destroyed" || event === "render-process-gone") trusted.sender.emit(event);
      else if (event === "unsubscribe") await invoke(ipcChannels.terminalUnsubscribe, { connectionId });
      else await leaveFront(event);
      finishCapture("■ Cloud stream ended. Reopen the conversation to reconnect.\n› ");
      await pending;
      expect(backend.capture).toHaveBeenCalledOnce();
      expect(backend.sendEof).not.toHaveBeenCalled();
      expect(typeCommand).not.toHaveBeenCalled();
    },
  );

  it.each(["tab switch", "blur", "hide"] as const)("finishes an active handoff after a %s", async (event) => {
    const { leaveFront, finish, connectionId, write, send, startup } = await launchInFlight();
    await leaveFront(event);
    await finish();
    expect(startup).toHaveBeenCalledOnce();
    send("fresh");
    expect(write).toHaveBeenCalledExactlyOnceWith(connectionId, "fresh");
  });

  it.each(["initial", "pre-EOF"])("checks for pending input on the resolved daemon pane at the %s check", async (stage) => {
    const { front, backend, pane, getForegroundCommand, typeCommand } = await openCloudTerminal();
    const hasPendingInput = vi.fn(() => stage === "initial");
    Object.assign(backend, { hasPendingInput });
    if (stage === "pre-EOF") {
      getForegroundCommand.mockImplementationOnce(async () => {
        hasPendingInput.mockReturnValue(true);
        return "codex";
      });
    }
    await front(true);
    expect(hasPendingInput).toHaveBeenLastCalledWith(host, pane.paneId);
    expect(backend.capture).toHaveBeenCalledTimes(stage === "initial" ? 0 : 2);
    expect(backend.sendEof).not.toHaveBeenCalled();
    expect(typeCommand).not.toHaveBeenCalled();

    hasPendingInput.mockReturnValue(false);
    backend.capture.mockResolvedValueOnce("■ Your cloud sign-in changed or expired. Sign in again to access this conversation.\n› pasted draft");
    await front(true);
    expect(backend.sendEof).not.toHaveBeenCalled();
    await front(true);
    expect(backend.sendEof).toHaveBeenCalledExactlyOnceWith(host, pane.paneId, "codex");
    expect(typeCommand).toHaveBeenCalledExactlyOnceWith(host, pane.paneId, expect.stringContaining("codex --cloud resume recovered-42"));
  });

  it.each([5_000, 16_000])("guards daemon input while EOF acknowledgement takes %i ms", async (elapsed) => {
    const { front, session, pane, backend, connectionId, send, write, sendEof, sendCancel, getForegroundCommand,
      typeCommand, terminalInput, output, acceptShell } = await openCloudTerminal();
    let acknowledge!: () => void;
    const gate = new Promise<void>((resolve) => { acknowledge = resolve; });
    sendEof.mockImplementationOnce(async () => {
      await gate;
      getForegroundCommand.mockResolvedValue("zsh");
      backend.capture.mockResolvedValue(output.exitScreen);
      return "sent";
    });
    vi.useFakeTimers();
    const pending = front(true);
    try {
      await vi.waitFor(() => expect(sendEof).toHaveBeenCalledExactlyOnceWith(host, pane.paneId, "codex"), { interval: 5 });
      await vi.advanceTimersByTimeAsync(elapsed);
      // Even the shell timeout must not start while the daemon is still delivering EOF.
      expect(getForegroundCommand).toHaveBeenCalledOnce();
      expect(backend.capture).toHaveBeenCalledTimes(2);
      send("\x03");
      expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, {
        connectionId, kind: "input-blocked", message: expect.stringContaining("reconnecting"),
      });
      expect(() => terminalInput.writeForSession(session.id, "phone\r", vi.fn())).toThrow("reconnecting");
      await expect(invoke(cloudChannels.reconnect, { sessionId: session.id })).resolves.toMatchObject({ launch: "busy" });
      expect(sendCancel).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      expect(typeCommand).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      acknowledge();
      await pending;
    }
    if (elapsed > 15_000) {
      expect(getForegroundCommand).toHaveBeenCalledOnce();
      expect(typeCommand).not.toHaveBeenCalled();
      expect(() => terminalInput.writeForSession(session.id, "late", vi.fn())).toThrow("Ctrl+C");
      await acceptShell();
    } else {
      expect(typeCommand).toHaveBeenCalledExactlyOnceWith(host, pane.paneId, expect.stringContaining("codex --cloud resume recovered-42"));
    }
    send("fresh");
    expect(write).toHaveBeenCalledExactlyOnceWith(connectionId, "fresh");
  });

  it("keeps input available and retries immediately after the daemon refuses EOF", async () => {
    const { front, sendEof, getForegroundCommand, typeCommand, send, write, connectionId } = await openCloudTerminal();
    sendEof.mockResolvedValueOnce("busy");
    await front(true);
    expect(getForegroundCommand).toHaveBeenCalledOnce();
    expect(typeCommand).not.toHaveBeenCalled();
    send("still typing");
    expect(write).toHaveBeenCalledExactlyOnceWith(connectionId, "still typing");
    await front(true);
    expect(sendEof).toHaveBeenCalledTimes(2);
    expect(typeCommand).toHaveBeenCalledOnce();
  });

  it("keeps an unacknowledged daemon EOF locked across refocus until Ctrl+C is confirmed", async () => {
    const { session, front, sendEof, getForegroundCommand, typeCommand, terminalInput, acceptShell, send, write,
      connectionId } = await openCloudTerminal();
    sendEof.mockRejectedValueOnce(new Error("lost daemon acknowledgement"));
    await front(true);
    await front(true);
    expect(getForegroundCommand).toHaveBeenCalledOnce();
    expect(sendEof).toHaveBeenCalledOnce();
    expect(typeCommand).not.toHaveBeenCalled();
    expect(() => terminalInput.writeForSession(session.id, "phone\r", vi.fn())).toThrow("Ctrl+C");
    send("blocked\r");
    expect(getForegroundCommand).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
    await acceptShell();
    send("fresh");
    expect(write).toHaveBeenCalledExactlyOnceWith(connectionId, "fresh");
  });

  it("sends EOF only to the verified tmux pane after copy mode ends", async () => {
    const { front, session, pane, backend, sendEof, write, typeCommand } = await openCloudTerminal();
    session.provider = "tmux";
    session.tmuxPane = "%1";
    const normal = "codex resume thread-A\n$ codex --cloud\n";
    backend.captureNormalScreen.mockResolvedValue(normal);
    sendEof.mockImplementation(async () => {
      backend.capture.mockResolvedValue(normal + "Session ID: recovered-42\n$ ");
      return "sent";
    });
    Object.assign(backend, { id: "tmux", getForegroundCommand: undefined });
    const ready = { ...pane, paneId: "%1", inCopyMode: false };
    const copying = { ...ready, inCopyMode: true };
    backend.panes.mockResolvedValueOnce([copying])
      .mockResolvedValueOnce([ready]).mockResolvedValueOnce([copying])
      .mockImplementation(async () => [{ ...ready, currentCommand: sendEof.mock.calls.length && !typeCommand.mock.calls.length ? "zsh" : "codex" }]);
    await front(true);
    expect(backend.capture).not.toHaveBeenCalled();
    await front(true);
    expect(backend.capture).toHaveBeenCalledTimes(2);
    expect(sendEof).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    await front(true);
    expect(sendEof).toHaveBeenCalledExactlyOnceWith(host, "%1", "codex");
    expect(backend.captureNormalScreen).toHaveBeenLastCalledWith(host, "%1", { lines: 40 });
    expect(backend.captureNormalScreen.mock.invocationCallOrder.at(-1)).toBeLessThan(sendEof.mock.invocationCallOrder[0]);
    expect(write).not.toHaveBeenCalled();
    expect(typeCommand).toHaveBeenCalledExactlyOnceWith(host, "%1", expect.stringContaining("codex --cloud resume recovered-42"));
  });

  it.each([
    ["tmux", "sendEof"], ["tmux", "sendCancel"], ["moshi", "sendEof"], ["moshi", "sendCancel"],
  ] as const)("skips automatic recovery when %s lacks %s", async (transport, missing) => {
    const { front, session, pane, backend, write, typeCommand } = await openCloudTerminal();
    if (transport === "tmux") {
      session.provider = "tmux";
      session.tmuxPane = pane.paneId = "%1";
      backend.id = "tmux";
    }
    Object.assign(backend, { [missing]: undefined });
    await front(true);
    expect(backend.capture).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(typeCommand).not.toHaveBeenCalled();
  });

  async function openTmuxSession(kind: "shell" | "eof" = "shell") {
    const context = await openCloudTerminal();
    const { session, pane, backend } = context;
    session.provider = "tmux";
    session.tmuxPane = pane.paneId = "%1";
    backend.sendEof.mockImplementation(async () => {
      if (kind === "eof") throw new Error("Lost tmux EOF acknowledgement");
      pane.currentCommand = "zsh";
      backend.capture.mockResolvedValue("$ ");
      return "sent";
    });
    Object.assign(backend, {
      id: "tmux", getForegroundCommand: undefined,
      isTerminalId: isTmuxPaneId, resolveTarget: vi.fn(paneForTarget),
    });
    return context;
  }

  it.each(["pane", "window"])("resumes the original tmux pane when the active %s changes after EOF", async (change) => {
    const { session, pane, backend, front, sendEof, typeCommand, write, send, connectionId } = await openTmuxSession();
    session.tmuxPane = "work";
    const other = { ...pane, paneId: "%2", paneIndex: 1, windowIndex: change === "window" ? 2 : 1 };
    sendEof.mockImplementationOnce(async () => {
      pane.currentCommand = "zsh";
      if (change === "window") pane.windowActive = false;
      else pane.active = false;
      backend.panes.mockResolvedValue([other, pane]);
      backend.capture.mockResolvedValue("Session ID: recovered-42\n$ ");
      return "sent";
    });
    typeCommand.mockImplementationOnce(async () => {
      pane.currentCommand = "codex";
      return "sent";
    });
    await front(true);
    expect(sendEof).toHaveBeenCalledExactlyOnceWith(host, "%1", "codex");
    expect(typeCommand).toHaveBeenCalledExactlyOnceWith(host, "%1", expect.stringContaining("codex --cloud resume recovered-42"));
    send("fresh");
    expect(write).toHaveBeenCalledExactlyOnceWith(connectionId, "fresh");
  });

  it("refuses to resume a tmux pane that left the named session after EOF", async () => {
    const { session, pane, backend, front, sendEof, typeCommand, terminalInput } = await openTmuxSession();
    session.tmuxPane = "work";
    sendEof.mockImplementationOnce(async () => {
      pane.currentCommand = "zsh";
      pane.sessionName = "other";
      backend.panes.mockResolvedValue([pane, { ...pane, paneId: "%2", sessionName: "work" }]);
      backend.capture.mockResolvedValue("Session ID: recovered-42\n$ ");
      return "sent";
    });
    await front(true);
    expect(sendEof).toHaveBeenCalledExactlyOnceWith(host, "%1", "codex");
    expect(typeCommand).not.toHaveBeenCalled();
    expect(() => terminalInput.writeForSession(session.id, "phone\r", vi.fn())).toThrow("Ctrl+C");
  });

  it("keeps the tmux session open for input when the saved screen cannot anchor exit output", async () => {
    const { backend, pane, front, sendEof, typeCommand, write, send, connectionId } = await openTmuxSession();
    backend.captureNormalScreen.mockResolvedValue(null);
    await front(true);
    expect(backend.captureNormalScreen).toHaveBeenCalledExactlyOnceWith(host, pane.paneId, { lines: 40 });
    expect(sendEof).not.toHaveBeenCalled();
    expect(typeCommand).not.toHaveBeenCalled();
    send("still typing");
    expect(write).toHaveBeenCalledExactlyOnceWith(connectionId, "still typing");
  });

  async function lockTmuxSession(kind: "shell" | "eof" = "shell") {
    const context = await openTmuxSession(kind);
    const { session, backend, front, terminalInput, sendEof } = context;
    await front(true);
    expect(sendEof).toHaveBeenCalledExactlyOnceWith(host, "%1", "codex");
    expect(() => terminalInput.writeForSession(session.id, "phone", vi.fn())).toThrow("Ctrl+C");
    backend.panes.mockClear();
    return context;
  }

  it.each(["policy", "account"])("keeps desktop Ctrl+C available when the %s check blocks cloud launch", async (failure) => {
    const { session, cloudPolicyStore, resolveLaunchAccount, send, sendCancel, write, typeCommand, connectionId } =
      await lockTmuxSession();
    if (failure === "policy") {
      setAgentSandboxSettingsStore({ get: async () => ({ mode: "read-only", networkAccess: "none", autoApplyProjectContract: false }) });
      cloudPolicyStore.get.mockResolvedValue({ allowCloudExecution: false });
    } else {
      resolveLaunchAccount.mockRejectedValue(new Error("account unavailable"));
    }
    await expect(invoke(cloudChannels.reconnect, { sessionId: session.id }))
      .rejects.toThrow(failure === "policy" ? "allowCloudExecution" : "original cloud account");
    cloudPolicyStore.get.mockClear();
    resolveLaunchAccount.mockClear();

    send("blocked\r");
    send("\x03");
    await vi.waitFor(() => expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, clearedInputNotice(connectionId)));
    expect(sendCancel).toHaveBeenCalledExactlyOnceWith(host, "%1");
    expect(cloudPolicyStore.get).not.toHaveBeenCalled();
    expect(resolveLaunchAccount).not.toHaveBeenCalled();
    expect(typeCommand).not.toHaveBeenCalled();
    send("fresh");
    expect(write).toHaveBeenCalledExactlyOnceWith(connectionId, "fresh");
  });

  it.each([
    ["tmux", "copy_mode"], ["tmux", "error"], ["daemon", "error"],
  ] as const)("targets the original %s pane on Ctrl+C and keeps it locked on %s", async (transport, result) => {
    const { session, pane, backend, front, send, connectionId, write, typeCommand, terminalInput, sendCancel } =
      transport === "tmux" ? await lockTmuxSession() : await openCloudTerminal("$ ");
    if (transport === "tmux") backend.panes.mockResolvedValue([{ ...pane, paneId: "%2", currentCommand: "vim" }, pane]);
    else {
      await front(true);
      expect(backend.sendEof).toHaveBeenCalledExactlyOnceWith(host, pane.paneId, "codex");
    }
    let acknowledge!: () => void;
    const pending = new Promise<"sent">((resolve) => { acknowledge = () => resolve("sent"); });
    sendCancel.mockReturnValue(pending);
    if (result === "error") sendCancel.mockRejectedValueOnce(new Error("cancel failed"));
    else sendCancel.mockResolvedValueOnce("copy_mode");
    send("\x03");
    await vi.waitFor(() => expect(sendCancel).toHaveBeenCalledExactlyOnceWith(host, pane.paneId));
    send("blocked\r");
    expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, {
      connectionId, kind: "input-blocked", message: expect.stringContaining("Ctrl+C"),
    });

    backend.panes.mockClear();
    send("\x03");
    send("\x03");
    await vi.waitFor(() => expect(sendCancel).toHaveBeenCalledTimes(2));
    expect(sendCancel).toHaveBeenLastCalledWith(host, pane.paneId);
    await front(true);
    await expect(invoke(cloudChannels.reconnect, { sessionId: session.id })).resolves.toEqual({ sessionId: session.id, launch: "busy" });
    expect(backend.panes).toHaveBeenCalledOnce();
    expect(typeCommand).not.toHaveBeenCalled();
    expect(() => terminalInput.writeForSession(session.id, "phone", vi.fn())).toThrow("Ctrl+C");
    expect(write).not.toHaveBeenCalled();
    expect(trusted.sender.send).not.toHaveBeenCalledWith(ipcChannels.terminalError, clearedInputNotice(connectionId));
    acknowledge();
    await vi.waitFor(() => expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, clearedInputNotice(connectionId)));
    send("fresh");
    expect(write).toHaveBeenCalledExactlyOnceWith(connectionId, "fresh");
  });

  it.each(["work", "work:1", "work:01.00"])("keeps the original shell locked when tmux target %s changes focus", async (target) => {
    const { session, pane, backend, send, front, sendCancel, sendEof, write, connectionId, terminalInput } = await openTmuxSession();
    session.tmuxPane = target;
    await front(true);
    expect(sendEof).toHaveBeenCalledExactlyOnceWith(host, "%1", "codex");
    expect(pane.currentCommand).toBe("zsh");

    const other = { ...pane, paneId: "%2", paneIndex: 1, currentCommand: "codex" };
    pane.active = false;
    backend.panes.mockResolvedValue([other, pane]);
    backend.capture.mockClear();
    await front(true);
    expect(backend.resolveTarget).toHaveLastReturnedWith(target === "work:01.00" ? pane : other);
    expect(() => terminalInput.writeForSession(session.id, "phone\r", vi.fn())).toThrow("Ctrl+C");
    expect(backend.capture).not.toHaveBeenCalled();
    expect(sendEof).toHaveBeenCalledOnce();

    send("blocked");
    send("\x03");
    await vi.waitFor(() => expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, clearedInputNotice(connectionId)));
    expect(sendCancel).toHaveBeenCalledExactlyOnceWith(host, "%1");
    send("fresh");
    expect(write).toHaveBeenCalledExactlyOnceWith(connectionId, "fresh");
  });

  it.each(["sent", "uncertain"])("keeps manual reconnect on the live locked tmux pane (%s)", async (delivery) => {
    const { session, pane, backend, front, send, sendCancel, typeCommand, terminalInput, write, connectionId } =
      await openTmuxSession();
    session.tmuxPane = "work";
    await front(true);
    expect(pane.currentCommand).toBe("zsh");
    const other = { ...pane, paneId: "%2", paneIndex: 1 };
    pane.active = false;
    backend.panes.mockClear().mockResolvedValue([other, pane]);
    const prepare = vi.spyOn(launchEnvironment, "privateLaunchEnvironment");
    const manual = () => invoke(cloudChannels.reconnect, { sessionId: session.id, remoteId: "thread-B" });
    await expect(manual()).resolves.toEqual({ sessionId: session.id, launch: "busy" });
    expect(backend.resolveTarget).toHaveLastReturnedWith(other);
    expect(backend.panes).toHaveBeenCalledOnce();
    expect(prepare).not.toHaveBeenCalled();
    expect(typeCommand).not.toHaveBeenCalled();
    expect(() => terminalInput.writeForSession(session.id, "late\r", vi.fn())).toThrow("Ctrl+C");

    // Leave the lock in place while verifying which pane receives the cancellation.
    sendCancel.mockResolvedValueOnce("copy_mode");
    send("\x03");
    await vi.waitFor(() => expect(sendCancel).toHaveBeenCalledExactlyOnceWith(host, "%1"));
    expect(() => terminalInput.writeForSession(session.id, "still locked", vi.fn())).toThrow("Ctrl+C");

    backend.panes.mockResolvedValue([other]);
    typeCommand.mockImplementationOnce(async () => {
      if (delivery === "uncertain") throw new Error("lost acknowledgement");
      other.currentCommand = "codex";
      return "sent";
    });
    await expect(manual()).resolves.toMatchObject({
      sessionId: session.id, launch: delivery === "sent" ? "sent" : "failed",
    });
    expect(typeCommand).toHaveBeenCalledExactlyOnceWith(
      host, "%2", expect.stringContaining("codex --cloud resume thread-B"),
    );
    if (delivery === "uncertain") {
      expect(() => terminalInput.writeForSession(session.id, "late\r", vi.fn())).toThrow("Ctrl+C");
      send("\x03");
      await vi.waitFor(() => expect(sendCancel).toHaveBeenLastCalledWith(host, "%2"));
    }
    send("fresh");
    expect(write).toHaveBeenCalledExactlyOnceWith(connectionId, "fresh");
  });

  it.each(["shell", "eof"] as const)("clears a moved session's %s lock on Ctrl+C without interrupting either pane", async (kind) => {
    const { session, pane, backend, send, sendCancel, write, connectionId } = await lockTmuxSession(kind);
    session.tmuxPane = "%2";
    backend.panes.mockResolvedValue([{ ...pane, currentCommand: "vim" }, { ...pane, paneId: "%2", currentCommand: "codex" }]);
    send("blocked\r");
    send("\x03");
    await vi.waitFor(() => expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, clearedInputNotice(connectionId)));
    expect(backend.panes).toHaveBeenCalledOnce();
    expect(sendCancel).not.toHaveBeenCalled();
    send("fresh");
    expect(write).toHaveBeenCalledExactlyOnceWith(connectionId, "fresh");
  });

  it.each([
    "pane removed", "session removed", "host removed", "host became remote", "switched to daemon",
    "different session name", "different window", "different pane index",
  ])("clears a stale tmux lock on Ctrl+C without sending keys (%s)", async (change) => {
    const { session, pane, backend, getHost, send, sendCancel, write, connectionId } = await lockTmuxSession();
    if (change === "pane removed") backend.panes.mockResolvedValue([{ ...pane, paneId: "%2" }]);
    if (change === "session removed") session.id = "other";
    if (change === "host removed") getHost.mockResolvedValue(undefined);
    if (change === "host became remote") getHost.mockResolvedValue({ ...host, sshPort: 2222 });
    if (change === "different session name") session.tmuxPane = "other";
    if (change === "different window") session.tmuxPane = "work:2";
    if (change === "different pane index") session.tmuxPane = "work:1.1";
    if (change === "switched to daemon") {
      session.provider = "moshi";
      session.tmuxPane = pane.paneId = "d0123456789";
      Object.assign(backend, { id: "moshi", sendCancel: undefined });
    }
    send("blocked\r");
    send("\x03");
    await vi.waitFor(() => expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, clearedInputNotice(connectionId)));
    if (change === "switched to daemon") expect(backend.panes).not.toHaveBeenCalled();
    expect(sendCancel).not.toHaveBeenCalled();
    send("fresh");
    expect(write).toHaveBeenCalledExactlyOnceWith(connectionId, "fresh");
  });

  it.each(["pane lookup", "cancel unavailable"])("keeps the tmux lock on %s failure and rechecks the target on retry", async (failure) => {
    const { backend, send, sendCancel, write, connectionId } = await lockTmuxSession();
    if (failure === "pane lookup") backend.panes.mockRejectedValueOnce(new Error("tmux unavailable"));
    else Object.assign(backend, { sendCancel: undefined });
    send("\x03");
    await vi.waitFor(() => expect(backend.panes).toHaveBeenCalledOnce());
    send("blocked\r");
    expect(sendCancel).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, {
      connectionId, kind: "input-blocked", message: expect.stringContaining("Ctrl+C"),
    });
    backend.sendCancel = sendCancel;
    send("\x03");
    await vi.waitFor(() => expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, clearedInputNotice(connectionId)));
    expect(sendCancel).toHaveBeenCalledExactlyOnceWith(host, "%1");
  });

  it("checks the sandbox project override before reading account credentials or sending keys", async () => {
    const { front, cloudPolicyStore, resolveLaunchAccount, sendEof, typeCommand } = await openCloudTerminal();
    setAgentSandboxSettingsStore({ get: async () => ({ mode: "read-only", networkAccess: "none", autoApplyProjectContract: false }) });
    const policy = { allowCloudExecution: true, projectOverrides: { "/repo": false } };
    cloudPolicyStore.get.mockResolvedValue(policy);
    await front(true);
    expect(cloudPolicyStore.get).toHaveBeenCalledOnce();
    expect(resolveLaunchAccount).not.toHaveBeenCalled();
    expect(sendEof).not.toHaveBeenCalled();
    expect(typeCommand).not.toHaveBeenCalled();
  });

  it("rechecks sandbox permission after waiting for the stale process to exit", async () => {
    const { front, cloudPolicyStore, sendEof, typeCommand } = await openCloudTerminal();
    setAgentSandboxSettingsStore({ get: async () => ({ mode: "read-only", networkAccess: "none", autoApplyProjectContract: false }) });
    cloudPolicyStore.get.mockResolvedValueOnce({ allowCloudExecution: true }).mockResolvedValue({ allowCloudExecution: false });
    await front(true);
    expect(sendEof).toHaveBeenCalledOnce();
    expect(typeCommand).not.toHaveBeenCalled();
  });

  it("leaves a remote host or a different account untouched", async () => {
    const { front, getHost, resolveLaunchAccount, sendEof, typeCommand } = await openCloudTerminal();
    getHost.mockResolvedValue({ ...host, sshPort: 2222 });
    await front(true);
    expect(resolveLaunchAccount).not.toHaveBeenCalled();
    getHost.mockResolvedValue(host);
    resolveLaunchAccount.mockResolvedValue({ status: "system", accountId: "system", env: {}, unset: [] });
    await front(true);
    expect(resolveLaunchAccount).toHaveBeenCalledOnce();
    expect(sendEof).not.toHaveBeenCalled();
    expect(typeCommand).not.toHaveBeenCalled();
  });

  it("protects input until the freshly identified conversation resumes without changing the saved default", async () => {
    const normal = "codex resume thread-A\n$ codex --cloud\n";
    const { front, session, backend, pane, connectionId, write, send, getForegroundCommand, typeCommand,
      reloadManualSessions } = await openCloudTerminal(normal + "To reconnect, run: codex --cloud resume thread-B\n$ ");
    session.cloud = { provider: "codex", threadId: "thread-A" };
    backend.captureNormalScreen.mockResolvedValue(normal);
    getForegroundCommand.mockResolvedValueOnce("codex").mockImplementationOnce(async () => {
      send("explain this\r");
      return "zsh";
    });
    await front(true);
    expect(backend.sendEof).toHaveBeenCalledExactlyOnceWith(host, pane.paneId, "codex");
    expect(write).not.toHaveBeenCalled();
    expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, {
      connectionId, kind: "input-blocked", message: expect.stringContaining("Input was not sent"),
    });
    expect(typeCommand).toHaveBeenCalledExactlyOnceWith(host, pane.paneId, expect.stringContaining("codex --cloud resume thread-B"));
    expect(session.cloud).toEqual({ provider: "codex", threadId: "thread-A" });
    expect(reloadManualSessions).not.toHaveBeenCalled();
    send("fresh");
    expect(write).toHaveBeenLastCalledWith(connectionId, "fresh");
  });

  it.each([
    ["conflicting hints", "Session ID: thread-A\nTo reconnect, run: codex --cloud resume thread-B\n$ "],
    ["wrapped ID", "Session ID: thread-B\n-suffix\n$ "],
    ["incomplete command", "To reconnect, run: codex --cloud resume\n$ "],
    ["unanchored history", "codex resume thread-B\n$ "],
    ["no hint", "$ "],
  ])("keeps the shell locked with a saved default and %s", async (reason, output) => {
    const normal = "$ codex --cloud\n";
    const { front, session, backend, typeCommand, terminalInput, reloadManualSessions } =
      await openCloudTerminal(reason === "unanchored history" ? output : normal + output);
    session.cloud = { provider: "codex", threadId: "thread-A" };
    backend.captureNormalScreen.mockResolvedValue(normal);
    await front(true);
    expect(backend.sendEof).toHaveBeenCalledExactlyOnceWith(host, session.tmuxPane, "codex");
    expect(typeCommand).not.toHaveBeenCalled();
    expect(() => terminalInput.writeForSession(session.id, "late\r", vi.fn())).toThrow("Ctrl+C");
    expect(session.cloud).toEqual({ provider: "codex", threadId: "thread-A" });
    expect(reloadManualSessions).not.toHaveBeenCalled();
  });

  it("resumes a matching saved ID and cancels an unread FIFO when the guarded write is refused", async () => {
    const { front, session, typeCommand } = await openCloudTerminal();
    session.cloud = { provider: "codex", threadId: "recovered-42" };
    typeCommand.mockResolvedValueOnce("busy");
    await front(true);
    expect(typeCommand).toHaveBeenCalledOnce();
    const line = typeCommand.mock.calls[0][2];
    expect(line).toContain("codex --cloud resume recovered-42");
    const pipe = parseExtraArgs(line).at(-1)!;
    await vi.waitFor(() => expect(existsSync(pipe)).toBe(false));
  });

  it.each(["typing", "pasting"])("drops the closed view's paste while a mirror is %s", async (activity) => {
    const { front, send, backend, connectionId, openView, typeCommand } = await openCloudTerminal();
    const mirror = await openView();
    send("\x1b[200~draft");
    send(activity === "pasting" ? "\x1b[200~mirror draft" : "unrelated", mirror);
    await invoke(ipcChannels.terminalClose, { connectionId });
    const reopened = await openView();
    if (activity === "pasting") {
      await front(true, true, [reopened]);
      expect(backend.capture).not.toHaveBeenCalled();
      await invoke(ipcChannels.terminalClose, { connectionId: mirror });
    }
    await front(true, true, [reopened]);
    expect(backend.sendEof).toHaveBeenCalledOnce();
    expect(typeCommand).toHaveBeenCalledOnce();
  });

  it("expires an idle Alt+[ prefix on focus but keeps an open bracketed paste protected", async () => {
    const { front, send, backend, typeCommand } = await openCloudTerminal();
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    send("\x1b[200~");
    now += 5_000;
    await front(true);
    expect(backend.capture).not.toHaveBeenCalled();
    send("\x1b[201~");
    send("\x1b[");
    now += 999;
    await front(true);
    expect(backend.capture).not.toHaveBeenCalled();
    now++;
    await front(true);
    expect(backend.sendEof).toHaveBeenCalledOnce();
    expect(typeCommand).toHaveBeenCalledOnce();
  });

  it("counts Enter after a stale Escape as a submission for the next stream disconnect", async () => {
    const { front, send, backend, typeCommand } = await openCloudTerminal();
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const disconnect = (reply: string) => {
      backend.capture.mockResolvedValue("• " + reply + "\n■ Cloud stream ended. Reopen the conversation to reconnect.\n› ");
      return front(true);
    };
    await disconnect("Previous answer");
    send("\x1b");
    now += 1_000;
    send("\r");
    await disconnect("New answer");
    expect(typeCommand).toHaveBeenCalledTimes(2);
  });

  it.each(["desktop", "mobile"] as const)("keeps the stream cooldown after a successful %s agent paste into a bare composer", async (source) => {
    const { backend, front, typeCommand, pasteVia } = await openCloudTerminal();
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const disconnect = (reply: string) => {
      backend.capture.mockResolvedValue(
        "› previous question\n• " + reply + "\n■ Cloud stream ended. Reopen the conversation to reconnect.\n─────\n›\n─────\n  ? for shortcuts",
      );
      return front(true);
    };
    await disconnect("Last reply");
    expect(typeCommand).toHaveBeenCalledOnce();
    await expect(pasteVia(source, "draft\nsecond line")).resolves.toBe("sent");
    await disconnect("Redrawn history");
    expect(typeCommand).toHaveBeenCalledOnce();
  });

  it("only a successful manual reconnect clears an exhausted stream streak and preserves the sign-in limit", async () => {
    const { session, pane, backend, front, getForegroundCommand, typeCommand } = await openCloudTerminal();
    session.cloud = { provider: "codex", threadId: "recovered-42" };
    const manual = () => {
      pane.currentCommand = "zsh";
      return invoke(cloudChannels.reconnect, { sessionId: session.id });
    };
    const disconnect = (error = "Cloud stream ended. Reopen the conversation to reconnect.") => {
      pane.currentCommand = "codex";
      getForegroundCommand.mockResolvedValue("codex");
      backend.capture.mockResolvedValue("• Last reply\n■ " + error + "\n› ");
      return front(true);
    };
    const changed = "Your cloud sign-in changed or expired. Sign in again to access this conversation.";
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    await disconnect(changed);
    for (let i = 0; i < 3; i++) {
      await disconnect();
      now += 60_000;
    }
    await disconnect();
    expect(backend.sendEof).toHaveBeenCalledTimes(4);
    typeCommand.mockResolvedValueOnce("busy");
    await expect(manual()).resolves.toMatchObject({ launch: "busy" });
    await disconnect();
    expect(backend.sendEof).toHaveBeenCalledTimes(4);
    await expect(manual()).resolves.toMatchObject({ launch: "sent" });
    await disconnect(changed);
    expect(backend.sendEof).toHaveBeenCalledTimes(4);
    await disconnect();
    expect(backend.sendEof).toHaveBeenCalledTimes(5);
    expect(typeCommand).toHaveBeenCalledTimes(7);
  });

  it.each([
    ["\x1b[200~draft", " continues"],
    ["\x1b[200", "~draft"],
  ])("returns busy without interrupting a paste starting with %j during manual reconnect", async (start, rest) => {
    const { pane, session, send, write, connectionId, typeCommand, resolveLaunchAccount } = await openCloudTerminal();
    pane.currentCommand = "zsh";
    const reconnect = () => invoke(cloudChannels.reconnect, { sessionId: session.id });
    send(start);
    await expect(reconnect()).resolves.toEqual({ sessionId: session.id, launch: "busy" });
    send(rest);
    await expect(reconnect()).resolves.toEqual({ sessionId: session.id, launch: "busy" });
    expect(resolveLaunchAccount).not.toHaveBeenCalled();
    expect(typeCommand).not.toHaveBeenCalled();
    send("\x1b[201~");
    expect(write.mock.calls).toEqual([[connectionId, start], [connectionId, rest], [connectionId, "\x1b[201~"]]);
    await expect(reconnect()).resolves.toEqual({ sessionId: session.id, launch: "sent" });
    expect(typeCommand).toHaveBeenCalledOnce();
  });

  it.each(["view close", "paste timeout", "standalone Escape"])("allows manual reconnect after %s", async (event) => {
    const { pane, session, send, connectionId, typeCommand } = await openCloudTerminal();
    pane.currentCommand = "zsh";
    const reconnect = () => invoke(cloudChannels.reconnect, { sessionId: session.id });
    if (event === "standalone Escape") send("\x1b");
    else {
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      send("\x1b[200~draft");
      await expect(reconnect()).resolves.toMatchObject({ launch: "busy" });
      if (event === "view close") await invoke(ipcChannels.terminalClose, { connectionId });
      else clock.mockReturnValue(now + 10_000);
    }
    await expect(reconnect()).resolves.toEqual({ sessionId: session.id, launch: "sent" });
    expect(typeCommand).toHaveBeenCalledOnce();
  });

  it("sends a manual reconnect immediately while a focus probe is still reading the screen", async () => {
    const { front, session, pane, backend, write, typeCommand } = await openCloudTerminal();
    session.cloud = { provider: "codex", threadId: "saved" };
    let finishCapture!: (screen: string) => void;
    backend.capture.mockReturnValueOnce(new Promise((resolve) => { finishCapture = resolve; }));
    const pending = front(true);
    await vi.waitFor(() => expect(backend.capture).toHaveBeenCalledOnce());
    pane.currentCommand = "zsh";
    await expect(invoke(cloudChannels.reconnect, { sessionId: session.id }))
      .resolves.toEqual({ sessionId: session.id, launch: "sent" });
    finishCapture("■ Cloud stream ended. Reopen the conversation to reconnect.\n› ");
    await pending;
    expect(backend.capture).toHaveBeenCalledOnce();
    expect(backend.sendEof).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(typeCommand).toHaveBeenCalledExactlyOnceWith(host, pane.paneId, expect.stringContaining("codex --cloud resume saved"));
  });

  it.each(["my draft", "\x1b[<0;1;2M"])("forwards keyboard or mouse input %j and cancels the probe before EOF", async (data) => {
    const { front, connectionId, write, typeCommand, backend, send } = await openCloudTerminal();
    let finishCapture!: (screen: string) => void;
    const screen = "■ Cloud stream ended. Reopen the conversation to reconnect.\n› ";
    backend.capture.mockResolvedValue(screen).mockReturnValueOnce(new Promise((resolve) => { finishCapture = resolve; }));
    const pending = front(true);
    await vi.waitFor(() => expect(backend.capture).toHaveBeenCalledOnce());
    send(data);
    finishCapture(screen);
    await pending;
    expect(backend.capture).toHaveBeenCalledOnce();
    expect(backend.sendEof).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledExactlyOnceWith(connectionId, data);
    expect(typeCommand).not.toHaveBeenCalled();
  });

  it.each(["codex", "agy"])("delivers replies during manual %s pane checks while blocking user input", async (provider) => {
    const { session, pane, backend, typeCommand, connectionId, send, write, terminalInput } = await openCloudTerminal();
    if (provider === "agy") {
      session.agentType = "antigravity";
      session.cloud = { provider: "agy", conversationId: "conv-185" };
      pane.currentCommand = "zsh";
    }
    let finishCheck!: () => void;
    backend.panes.mockReturnValueOnce(new Promise((resolve) => { finishCheck = () => resolve([pane]); }));
    let finishWrite!: () => void;
    typeCommand.mockReturnValueOnce(new Promise((resolve) => { finishWrite = () => resolve("sent"); }));
    const pending = invoke(cloudChannels.reconnect, { sessionId: session.id });
    await vi.waitFor(() => expect(backend.panes).toHaveBeenCalledOnce(), { interval: 5 });
    const mobile = vi.fn();
    const respond = () => {
      send("\x1b[12;34R");
      terminalInput.writeForSession(session.id, "\x1b[?3u", mobile);
      send("draft");
      expect(trusted.sender.send).toHaveBeenLastCalledWith(ipcChannels.terminalError, {
        connectionId, kind: "input-blocked", message: expect.stringContaining("reconnecting"),
      });
      expect(() => terminalInput.writeForSession(session.id, "phone\r", mobile)).toThrow("reconnecting");
    };
    respond();
    expect(write).toHaveBeenCalledExactlyOnceWith(connectionId, "\x1b[12;34R");
    expect(mobile).toHaveBeenCalledOnce();
    finishCheck();
    if (provider === "agy") {
      await vi.waitFor(() => expect(typeCommand).toHaveBeenCalledOnce(), { interval: 5 });
      respond();
      expect(write).toHaveBeenCalledOnce();
      expect(mobile).toHaveBeenCalledOnce();
      finishWrite();
    }
    await expect(pending).resolves.toEqual({ sessionId: session.id, launch: provider === "agy" ? "sent" : "busy" });
    if (provider === "codex") expect(typeCommand).not.toHaveBeenCalled();
    send("fresh");
    expect(write).toHaveBeenLastCalledWith(connectionId, "fresh");
  });

  it("blocks input during a normal manual reconnect and clears the desktop notice on release", async () => {
    const { session, pane, connectionId, send, write, terminalInput, guardTerminalAction, agentPaste, pasteVia, typeCommand, getForegroundCommand } =
      await openCloudTerminal();
    pane.currentCommand = "zsh";
    let finish!: (result: "sent") => void;
    typeCommand.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const pending = invoke(cloudChannels.reconnect, { sessionId: session.id });
    await vi.waitFor(() => expect(typeCommand).toHaveBeenCalledOnce(), { interval: 5 });
    const mobile = vi.fn();
    const action = vi.fn(async () => "sent");
    trusted.sender.send.mockClear();
    send("\x1b[12;34R");
    terminalInput.writeForSession(session.id, "\x1b[I", mobile);
    expect(trusted.sender.send).not.toHaveBeenCalled();
    for (const data of ["draft", "\x03", "\x1b[<0;1;2M"]) {
      trusted.sender.send.mockClear();
      send(data);
      expect(trusted.sender.send).toHaveBeenLastCalledWith(ipcChannels.terminalError, {
        connectionId, kind: "input-blocked", message: expect.stringContaining("reconnecting"),
      });
    }
    expect(() => terminalInput.writeForSession(session.id, "phone\r", mobile)).toThrow("reconnecting");
    await expect(pasteVia("desktop", "paste")).rejects.toThrow("reconnecting");
    await expect(pasteVia("mobile", "paste")).rejects.toThrow("reconnecting");
    await expect(guardTerminalAction(session.id, action)).rejects.toThrow("reconnecting");
    expect(write).not.toHaveBeenCalled();
    expect(mobile).not.toHaveBeenCalled();
    expect(agentPaste).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();

    finish("sent");
    await vi.waitFor(() => expect(getForegroundCommand).toHaveBeenCalledWith(pane.paneId, { fresh: true, host }));
    expect(() => terminalInput.writeForSession(session.id, "too early", mobile)).toThrow("reconnecting");
    pane.currentCommand = "codex";
    await expect(pending).resolves.toEqual({ sessionId: session.id, launch: "sent" });
    expect(trusted.sender.send).toHaveBeenLastCalledWith(ipcChannels.terminalError, clearedInputNotice(connectionId));
    send("new input");
    terminalInput.writeForSession(session.id, "phone", mobile);
    expect(write).toHaveBeenCalledExactlyOnceWith(connectionId, "new input");
    expect(mobile).toHaveBeenCalledOnce();
    await expect(pasteVia("desktop", "paste")).resolves.toBe("sent");
    await expect(guardTerminalAction(session.id, action)).resolves.toBe("sent");
  });

  it.each([
    ["daemon", "prepare"], ["tmux", "prepare"],
    ["daemon", "busy"], ["tmux", "busy"],
    ["daemon", "copy_mode"], ["tmux", "copy_mode"],
  ] as const)("leaves %s input open when a manual launch stops at %s", async (transport, outcome) => {
    const { session, pane, typeCommand, connectionId, send, write } =
      transport === "tmux" ? await openTmuxSession() : await openCloudTerminal();
    pane.currentCommand = "zsh";
    if (outcome === "prepare") {
      vi.spyOn(launchEnvironment, "privateLaunchEnvironment").mockImplementationOnce(() => { throw new Error("prepare failed"); });
    } else {
      typeCommand.mockResolvedValueOnce(outcome);
    }
    await expect(invoke(cloudChannels.reconnect, { sessionId: session.id })).resolves.toMatchObject({
      sessionId: session.id, launch: outcome === "prepare" ? "failed" : outcome,
    });
    expect(typeCommand).toHaveBeenCalledTimes(outcome === "prepare" ? 0 : 1);
    send("\x1b[12;34R");
    send("fresh");
    expect(write.mock.calls).toEqual([[connectionId, "\x1b[12;34R"], [connectionId, "fresh"]]);
  });

  it.each([
    ["daemon", "refocus", "timeout"], ["tmux", "refocus", "timeout"],
    ["daemon", "Ctrl+C", "timeout"], ["tmux", "Ctrl+C", "timeout"],
    ["daemon", "refocus", "write error"], ["tmux", "refocus", "write error"],
    ["daemon", "Ctrl+C", "write error"], ["tmux", "Ctrl+C", "write error"],
  ] as const)("keeps a standalone %s reconnect locked until %s after a %s", async (transport, unlock, failure) => {
    const context = transport === "tmux" ? await openTmuxSession() : await openCloudTerminal();
    const { session, pane, backend, typeCommand, getForegroundCommand, terminalInput, front, send, write, connectionId, sendCancel } = context;
    pane.currentCommand = "zsh";
    if (failure === "write error") {
      typeCommand.mockImplementationOnce(async () => {
        send("during write");
        throw new Error("transport lost after paste");
      });
      const result = await invoke(cloudChannels.reconnect, { sessionId: session.id });
      expect(result).toMatchObject({ sessionId: session.id, launch: "failed" });
      expect(JSON.stringify(result)).not.toContain("transport lost");
      const pipe = parseExtraArgs(typeCommand.mock.calls[0][2]).at(-1)!;
      await vi.waitFor(() => expect(existsSync(pipe)).toBe(false));
    } else {
      typeCommand.mockResolvedValueOnce("sent");
      vi.useFakeTimers();
      try {
        const pending = invoke(cloudChannels.reconnect, { sessionId: session.id });
        await vi.waitFor(() => {
          if (transport === "tmux") expect(backend.panes.mock.calls.length).toBeGreaterThan(1);
          else expect(getForegroundCommand).toHaveBeenCalledWith(pane.paneId, { fresh: true, host });
        });
        send("\x03");
        expect(trusted.sender.send).toHaveBeenLastCalledWith(ipcChannels.terminalError, {
          connectionId, kind: "input-blocked", message: expect.stringContaining("reconnecting"),
        });
        await vi.advanceTimersByTimeAsync(4_500);
        await expect(pending).resolves.toEqual({ sessionId: session.id, launch: "sent" });
      } finally {
        vi.useRealTimers();
      }
    }
    expect(trusted.sender.send).toHaveBeenLastCalledWith(ipcChannels.terminalError, {
      connectionId, kind: "input-blocked", message: expect.stringContaining("Ctrl+C"),
    });
    const mobile = vi.fn();
    send("\x1b[12;34R");
    terminalInput.writeForSession(session.id, "\x1b[?3u", mobile);
    send("late\r");
    expect(() => terminalInput.writeForSession(session.id, "phone\r", mobile)).toThrow("Ctrl+C");
    await expect(context.guardTerminalAction(session.id, mobile)).rejects.toThrow("Ctrl+C");
    expect(mobile).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(sendCancel).not.toHaveBeenCalled();

    if (unlock === "refocus") {
      pane.currentCommand = "codex";
      backend.capture.mockResolvedValue("• Ready\n› ");
      await front(true);
      expect(sendCancel).not.toHaveBeenCalled();
    } else {
      await context.acceptShell();
      expect(write).not.toHaveBeenCalled();
    }
    expect(trusted.sender.send).toHaveBeenLastCalledWith(ipcChannels.terminalError, clearedInputNotice(connectionId));
    send("fresh");
    expect(write).toHaveBeenLastCalledWith(connectionId, "fresh");
  });

  it.each([
    ["daemon", "automatic timeout"], ["tmux", "automatic timeout"],
    ["daemon", "manual timeout"], ["tmux", "manual timeout"],
    ["daemon", "uncertain manual write"], ["tmux", "uncertain manual write"],
  ] as const)("dismisses the %s input notice without refocusing after a %s", async (transport, scenario) => {
    const { session, pane, backend, front, focus, connectionId, getForegroundCommand, sendEof, typeCommand,
      terminalInput, guardTerminalAction, send, write, sendCancel } =
      transport === "tmux" ? await openTmuxSession() : await openCloudTerminal();
    const show = () => front(true, true, [connectionId], connectionId);
    const manual = () => invoke(cloudChannels.reconnect, { sessionId: session.id });
    const automatic = scenario === "automatic timeout";
    if (automatic) {
      sendEof.mockImplementationOnce(async () => {
        pane.currentCommand = "zsh";
        backend.capture.mockResolvedValue("Session ID: recovered-42\n$ ");
        return "sent";
      });
    } else {
      pane.currentCommand = "zsh";
      await show();
    }
    if (scenario === "uncertain manual write") {
      typeCommand.mockRejectedValueOnce(new Error("lost acknowledgement"));
      await expect(manual()).resolves.toMatchObject({ launch: "failed" });
    } else {
      typeCommand.mockResolvedValueOnce("sent");
      vi.useFakeTimers();
      try {
        const pending = automatic ? show() : manual();
        await vi.waitFor(() => expect(typeCommand).toHaveBeenCalledOnce(), { interval: 5 });
        await vi.advanceTimersByTimeAsync(4_500);
        await pending;
      } finally {
        vi.useRealTimers();
      }
    }

    const lookup = transport === "tmux" ? backend.panes : getForegroundCommand;
    lookup.mockClear();
    send("still at shell\r");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(lookup).toHaveBeenCalledOnce();
    expect(trusted.sender.send).toHaveBeenLastCalledWith(ipcChannels.terminalError, {
      connectionId, kind: "input-blocked", message: expect.stringContaining("Ctrl+C"),
    });

    pane.currentCommand = "codex";
    lookup.mockClear();
    const rejected = vi.fn();
    send("trigger\r");
    expect(() => terminalInput.writeForSession(session.id, "phone", rejected)).toThrow("Ctrl+C");
    await expect(guardTerminalAction(session.id, rejected)).rejects.toThrow("Ctrl+C");
    await vi.waitFor(() => expect(trusted.sender.send).toHaveBeenLastCalledWith(
      ipcChannels.terminalError, clearedInputNotice(connectionId),
    ), { interval: 5 });
    expect(lookup).toHaveBeenCalledOnce();
    expect(focus).toHaveBeenCalledOnce();
    expect(typeCommand).toHaveBeenCalledOnce();
    expect(sendCancel).not.toHaveBeenCalled();
    expect(rejected).not.toHaveBeenCalled();
    send("fresh");
    expect(write).toHaveBeenCalledExactlyOnceWith(connectionId, "fresh");
  });

  it("returns busy to manual reconnect while a guarded terminal action is in flight", async () => {
    const { session, pane, guardTerminalAction, typeCommand } = await openCloudTerminal();
    pane.currentCommand = "zsh";
    let finish!: () => void;
    const action = guardTerminalAction(session.id, () => new Promise<void>((resolve) => { finish = resolve; }));
    const manual = () => invoke(cloudChannels.reconnect, { sessionId: session.id });
    await expect(manual()).resolves.toEqual({ sessionId: session.id, launch: "busy" });
    expect(typeCommand).not.toHaveBeenCalled();
    finish();
    await action;
    await expect(manual()).resolves.toEqual({ sessionId: session.id, launch: "sent" });
    expect(typeCommand).toHaveBeenCalledOnce();
  });

  it("protects input and returns busy to manual reconnect while waiting for the shell after EOF", async () => {
    const { front, session, pane, connectionId, write, typeCommand, getForegroundCommand, send, agentPaste } = await openCloudTerminal();
    let shellReady!: (command: string) => void;
    const shell = new Promise<string>((resolve) => { shellReady = resolve; });
    getForegroundCommand.mockResolvedValueOnce("codex").mockReturnValueOnce(shell);
    const pending = front(true);
    send("\x1b[I");
    send("\x1b[12;34R");
    await vi.waitFor(() => expect(getForegroundCommand).toHaveBeenCalledTimes(2), { interval: 5 });
    // The manual launch would succeed at this shell if it bypassed the transition lock.
    pane.currentCommand = "zsh";
    await expect(invoke(cloudChannels.reconnect, { sessionId: session.id, remoteId: "other" }))
      .resolves.toEqual({ sessionId: session.id, launch: "busy" });
    send("explain this\r");
    expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, {
      connectionId, kind: "input-blocked", message: expect.stringContaining("reconnecting"),
    });
    await expect(invoke(ipcChannels.agentPaste, { sessionId: session.id, hostId: host.id, text: "paste" }))
      .rejects.toThrow("reconnecting");
    expect(write.mock.calls).toEqual([[connectionId, "\x1b[I"], [connectionId, "\x1b[12;34R"]]);
    expect(typeCommand).not.toHaveBeenCalled();
    shellReady("zsh");
    await pending;
    expect(typeCommand).toHaveBeenCalledOnce();
    expect(agentPaste).not.toHaveBeenCalled();
    expect(write.mock.calls).toEqual([[connectionId, "\x1b[I"], [connectionId, "\x1b[12;34R"]]);
    expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, clearedInputNotice(connectionId));
  });

  it("waits for the shell prompt before typing the automatic resume command", async () => {
    const { front, backend, pane, typeCommand, send, write, connectionId } =
      await openCloudTerminal("Session ID: recovered-42\nClosing the connection...");
    let markReady!: (value: "ready") => void;
    const prompt = new Promise<"ready">((resolve) => { markReady = resolve; });
    const shellPromptReady = vi.fn().mockResolvedValueOnce("waiting").mockReturnValue(prompt);
    Object.assign(backend, { shellPromptReady });
    const pending = front(true);
    await vi.waitFor(() => expect(shellPromptReady).toHaveBeenCalledTimes(2), { interval: 5 });
    expect(shellPromptReady).toHaveBeenCalledWith(host, pane.paneId);
    expect(typeCommand).not.toHaveBeenCalled();
    send("early\r");
    expect(write).not.toHaveBeenCalled();

    markReady("ready");
    await pending;
    expect(typeCommand).toHaveBeenCalledExactlyOnceWith(host, pane.paneId, expect.stringContaining("codex --cloud resume recovered-42"));
    send("fresh");
    expect(write).toHaveBeenCalledExactlyOnceWith(connectionId, "fresh");
  });

  it("blocks a late automatic launch after the handoff deadline and lets a manual reconnect proceed", async () => {
    const { front, session, pane, connectionId, write, typeCommand, getForegroundCommand, send } = await openCloudTerminal();
    const prepare = vi.spyOn(launchEnvironment, "privateLaunchEnvironment");
    let release!: (command: string) => void;
    const delayed = new Promise<string>((resolve) => { release = resolve; });
    // The final shell check inside reconnect is still pending when the handoff expires.
    getForegroundCommand.mockResolvedValueOnce("codex").mockResolvedValueOnce("zsh").mockReturnValueOnce(delayed);
    vi.useFakeTimers();
    try {
      const pending = front(true);
      await vi.waitFor(() => expect(getForegroundCommand).toHaveBeenCalledTimes(3), { interval: 5 });
      send("prompt\r");
      await vi.advanceTimersByTimeAsync(15_000);
      await pending;
      release("zsh");
      await vi.advanceTimersByTimeAsync(0);
      expect(prepare).not.toHaveBeenCalled();
      expect(typeCommand).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
    send("suffix\r");
    expect(write).not.toHaveBeenCalled();
    expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, {
      connectionId, kind: "input-blocked", message: expect.stringContaining("Ctrl+C"),
    });
    pane.currentCommand = "zsh";
    await expect(invoke(cloudChannels.reconnect, { sessionId: session.id })).resolves.toMatchObject({ launch: "sent" });
    expect(typeCommand).toHaveBeenCalledOnce();
  });

  it("blocks input from a second view while preparing the private environment pipe", async () => {
    const { front, openView, send, write, typeCommand } = await openCloudTerminal();
    const mirror = await openView();
    const prepare = launchEnvironment.privateLaunchEnvironment;
    vi.spyOn(launchEnvironment, "privateLaunchEnvironment").mockImplementationOnce((env) => {
      queueMicrotask(() => send("my request\r", mirror));
      return prepare(env);
    });
    await front(true);
    expect(write).not.toHaveBeenCalled();
    expect(typeCommand).toHaveBeenCalledOnce();
    expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, {
      connectionId: mirror, kind: "input-blocked", message: expect.stringContaining("reconnecting"),
    });
    expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, clearedInputNotice(mirror));
  });

  it.each([["close", "copy_mode"], ["exit", "busy"], ["deadline", "error"], ["deadline", "sent"]] as const)(
    "blocks Ctrl+C and manual reconnect after %s until typeCommand settles with %s",
    async (event, result) => {
      vi.useFakeTimers();
      try {
        const { session, pane, connectionId, openView, exit, send, write, finish, typeCommand, terminalInput,
          guardTerminalAction, acceptShell } = await launchInFlight(result);
        const mirror = await openView();
        const pipe = parseExtraArgs(typeCommand.mock.calls[0][2]).at(-1)!;
        const manual = () => invoke(cloudChannels.reconnect, { sessionId: session.id });
        pane.currentCommand = "zsh";
        if (event === "close") await invoke(ipcChannels.terminalClose, { connectionId });
        if (event === "exit") exit();
        await vi.advanceTimersByTimeAsync(event === "deadline" ? 15_000 : 0);
        vi.useRealTimers();

        send("\x03", mirror);
        expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, {
          connectionId: mirror, kind: "input-blocked", message: expect.stringContaining("reconnecting"),
        });
        expect(write).not.toHaveBeenCalled();
        expect(() => terminalInput.writeForSession(session.id, "phone\r", vi.fn())).toThrow("reconnecting");
        await expect(guardTerminalAction(session.id, vi.fn())).rejects.toThrow("reconnecting");
        await expect(manual()).resolves.toEqual({ sessionId: session.id, launch: "busy" });
        expect(typeCommand).toHaveBeenCalledOnce();

        await finish();
        send("late\r", mirror);
        expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, {
          connectionId: mirror, kind: "input-blocked", message: expect.stringContaining("Ctrl+C"),
        });
        expect(write).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(existsSync(pipe)).toBe(false));
        if (event === "close") {
          await acceptShell(mirror);
          expect(write).not.toHaveBeenCalled();
        } else {
          await expect(manual()).resolves.toEqual({ sessionId: session.id, launch: "sent" });
          expect(typeCommand).toHaveBeenCalledTimes(2);
        }
        send("fresh", mirror);
        expect(write).toHaveBeenLastCalledWith(mirror, "fresh");
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["automatic", "manual"])("passes terminal replies through launchers only after %s reconnect sends Enter", async (mode) => {
    const { session, pane, connectionId, send, write, sendEof, front, terminalInput, typeCommand, getForegroundCommand } =
      await openCloudTerminal();
    const mobile = vi.fn();
    const answerQueries = () => {
      send("\x1b[12;34R");
      send("\x1b]11;rgb:0/0/0\x07");
      terminalInput.writeForSession(session.id, "\x1b[?3u", mobile);
    };
    const launcher = vi.fn(async () => "node").mockResolvedValueOnce("mise");
    typeCommand.mockImplementationOnce(async () => {
      answerQueries();
      getForegroundCommand.mockImplementation(launcher);
      return "sent";
    });
    if (mode === "manual") pane.currentCommand = "zsh";
    const pending = mode === "automatic" ? front(true) : invoke(cloudChannels.reconnect, { sessionId: session.id });
    await vi.waitFor(() => expect(launcher.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(sendEof).toHaveBeenCalledTimes(mode === "automatic" ? 1 : 0);
    expect(write).not.toHaveBeenCalled();
    expect(mobile).not.toHaveBeenCalled();
    write.mockClear();
    trusted.sender.send.mockClear();

    answerQueries();
    expect(trusted.sender.send).not.toHaveBeenCalled();
    send("\x03");
    expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, {
      connectionId, kind: "input-blocked", message: expect.stringContaining("reconnecting"),
    });
    expect(() => terminalInput.writeForSession(session.id, "phone\r", mobile)).toThrow("reconnecting");
    expect(write.mock.calls).toEqual([[connectionId, "\x1b[12;34R"], [connectionId, "\x1b]11;rgb:0/0/0\x07"]]);
    expect(mobile).toHaveBeenCalledOnce();

    launcher.mockResolvedValue("/opt/bin/codex");
    await pending;
    send("fresh");
    expect(write).toHaveBeenLastCalledWith(connectionId, "fresh");
  });

  it("rejects desktop, mobile and paste input during typeCommand and startup, then allows new input", async () => {
    const { terminalInput, session, connectionId, agentPaste, send, write, startup, finish } = await launchInFlight();
    const phone = vi.fn();
    const paste = () => invoke(ipcChannels.agentPaste, { sessionId: session.id, hostId: host.id, text: "paste" });
    const checkBlocked = async (data: string) => {
      trusted.sender.send.mockClear();
      expect(() => terminalInput.writeForSession(session.id, "phone", phone)).toThrow("reconnecting");
      await expect(paste()).rejects.toThrow("reconnecting");
      send(data);
      expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, {
        connectionId, kind: "input-blocked", message: expect.stringContaining("reconnecting"),
      });
      expect(write).not.toHaveBeenCalled();
      expect(phone).not.toHaveBeenCalled();
      expect(agentPaste).not.toHaveBeenCalled();
    };
    await checkBlocked("desktop");
    startup.mockResolvedValue("/bin/zsh");
    const pending = finish();
    await vi.waitFor(() => expect(startup).toHaveBeenCalled());
    await checkBlocked("\r");
    await expect(invoke(cloudChannels.reconnect, { sessionId: session.id })).resolves.toMatchObject({ launch: "busy" });
    startup.mockResolvedValue("/opt/bin/codex");
    await pending;
    expect(write).not.toHaveBeenCalled();
    expect(phone).not.toHaveBeenCalled();
    expect(agentPaste).not.toHaveBeenCalled();
    expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, clearedInputNotice(connectionId));
    send("fresh");
    terminalInput.writeForSession(session.id, "new", phone);
    await expect(paste()).resolves.toBe("sent");
    expect(write).toHaveBeenLastCalledWith(connectionId, "fresh");
    expect(phone).toHaveBeenCalledOnce();
    expect(agentPaste).toHaveBeenCalledOnce();
  });

  it("rejects mobile and desktop input if a sent command leaves the shell in front until timeout", async () => {
    const { terminalInput, session, connectionId, send, write, startup, finish } = await launchInFlight();
    startup.mockResolvedValue("zsh");
    send("explain this");
    const phone = vi.fn();
    expect(() => terminalInput.writeForSession(session.id, "phone\r", phone)).toThrow("reconnecting");
    vi.useFakeTimers();
    try {
      const pending = finish();
      await vi.waitFor(() => expect(startup).toHaveBeenCalled());
      send("\r");
      expect(write).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(4_500);
      await pending;
    } finally {
      vi.useRealTimers();
    }
    send("\x1b[12;34R");
    terminalInput.writeForSession(session.id, "\x1b[?3u", phone);
    expect(() => terminalInput.writeForSession(session.id, "late\r", phone)).toThrow("Ctrl+C");
    expect(phone).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, {
      connectionId, kind: "input-blocked", message: expect.stringContaining("Ctrl+C"),
    });
  });

  it.each(["desktop", "mobile"] as const)("cancels a probe and suppresses new focus probes until a %s agent paste completes", async (source) => {
    const { front, pasteVia, agentPaste, backend, write } = await openCloudTerminal();
    backend.capture.mockImplementationOnce(() => new Promise(() => {}));
    const probe = front(true);
    await vi.waitFor(() => expect(backend.capture).toHaveBeenCalledOnce());
    let release!: () => void;
    agentPaste.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve("sent"); }));
    const paste = pasteVia(source, "paste");
    await probe;
    await front(true);
    expect(backend.capture).toHaveBeenCalledOnce();
    expect(backend.sendEof).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    release();
    await expect(paste).resolves.toBe("sent");
    backend.capture.mockResolvedValueOnce("› paste");
    await front(true);
    expect(backend.capture).toHaveBeenCalledTimes(2);
  });

  it("ignores automatic replies and blocks mouse and keyboard input across views of the reconnecting session", async () => {
    const { connectionId, openView, send, write, finish } = await launchInFlight();
    const mirror = await openView();
    const unrelated = await openView("another-session");
    trusted.sender.send.mockClear();
    send("\x1b[I", mirror);
    send("\x1b[O");
    send("\x1b[12;34R\x1b[0n\x1b[?62;22c");
    send("\x1b]11;rgb:0/0/0\x07\x1bP>|XTerm(390)\x1b\\", mirror);
    expect(trusted.sender.send).not.toHaveBeenCalled();
    send("\x1b[<0;1;2M");
    send("\x1b[<0;1;2m", mirror);
    expect(trusted.sender.send).toHaveBeenCalledTimes(2);
    send("\x1b[12;34Rdraft");
    expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, {
      connectionId, kind: "input-blocked", message: expect.stringContaining("reconnecting"),
    });
    send("\x1b[200~");
    send("draft");
    send("\x1b[201~");
    send("\x03", mirror, true);
    send("\r", mirror);
    send("other", unrelated);
    for (const id of [connectionId, mirror]) {
      expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, {
        connectionId: id, kind: "input-blocked", message: expect.stringContaining("reconnecting"),
      });
    }
    await finish();
    expect(write).toHaveBeenCalledExactlyOnceWith(unrelated, "other");
    for (const id of [connectionId, mirror]) {
      expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, clearedInputNotice(id));
    }
    send("next", mirror, true);
    expect(write).toHaveBeenLastCalledWith(mirror, "next", { binary: true });
  });

  it.each(["busy", "copy_mode", "error"] as const)("updates a blocked input notice when the launch ends with %s", async (result) => {
    const { connectionId, send, write, finish, agentPaste, pasteVia } = await launchInFlight(result);
    send("not a shell command\r");
    await expect(pasteVia("desktop", "paste")).rejects.toThrow("reconnecting");
    await expect(pasteVia("mobile", "paste")).rejects.toThrow("reconnecting");
    expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, {
      connectionId, kind: "input-blocked", message: expect.stringContaining("reconnecting"),
    });
    await finish();
    expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, {
      connectionId, kind: "input-blocked", message: expect.stringContaining("Ctrl+C"),
    });
    await expect(pasteVia("desktop", "paste")).rejects.toThrow("Ctrl+C");
    await expect(pasteVia("mobile", "paste")).rejects.toThrow("Ctrl+C");
    expect(write).not.toHaveBeenCalled();
    expect(agentPaste).not.toHaveBeenCalled();
    expect(JSON.stringify(trusted.sender.send.mock.calls)).not.toContain("not a shell command");
  });

  it("blocks late mouse and keyboard input across views and lets desktop Ctrl+C accept the shell", async () => {
    const { session, connectionId, openView, send, write, finish, agentPaste, acceptShell } = await launchInFlight("busy");
    const mirror = await openView();
    await finish();
    trusted.sender.send.mockClear();
    send("\x1b[I");
    send("\x1b[O", mirror);
    send("\x1b[?25;1$y\x1b[?3u\x1b[8;24;80t");
    send("\x1b]10;rgb:ffff/ffff/ffff\x1b\\", mirror);
    expect(trusted.sender.send).not.toHaveBeenCalled();
    send("\x1b[<0;1;2M");
    send("\x1b[M !!", mirror);
    expect(trusted.sender.send).toHaveBeenCalledTimes(2);
    send("\x1b]11;rgb:0/0/0\x07\r");
    expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, {
      connectionId, kind: "input-blocked", message: expect.stringContaining("Ctrl+C"),
    });
    send("suffix");
    send("\x03", mirror, true);
    send("\r", mirror);
    for (const id of [connectionId, mirror]) {
      expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, {
        connectionId: id, kind: "input-blocked", message: expect.stringMatching(/Reconnect.*Ctrl\+C/u),
      });
    }
    await expect(invoke(ipcChannels.agentPaste, { sessionId: session.id, hostId: host.id, text: "late" }))
      .rejects.toThrow("Ctrl+C");
    expect(agentPaste).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    await acceptShell(mirror);
    for (const id of [connectionId, mirror]) {
      expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, clearedInputNotice(id));
    }
    send("shell input");
    expect(write).toHaveBeenCalledExactlyOnceWith(connectionId, "shell input");
  });

  it("keeps a newer transport error visible when a different view accepts the shell", async () => {
    const { connectionId, openView, send, resize, finish, acceptShell } = await launchInFlight("busy");
    const mirror = await openView();
    await finish();
    send("blocked");
    resize.mockImplementationOnce(() => { throw new Error("resize failed"); });
    listeners.get(ipcChannels.terminalResize)!(trusted, { connectionId, columns: 120, rows: 30 });
    await acceptShell(mirror);
    expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, { connectionId, message: "resize failed" });
    expect(trusted.sender.send).not.toHaveBeenCalledWith(ipcChannels.terminalError, clearedInputNotice(connectionId));
  });

  it.each([
    ["daemon", "busy"], ["tmux", "busy"], ["daemon", "timeout"], ["tmux", "timeout"],
  ] as const)("protects a locked %s pane from Ctrl+C until a manual reconnect settles (%s)", async (transport, outcome) => {
    const context = transport === "tmux" ? await lockTmuxSession() : await openCloudTerminal("$ ");
    const { session, pane, backend, front, connectionId, write, send, sendCancel, typeCommand, getForegroundCommand,
      resolveLaunchAccount, terminalInput, guardTerminalAction } = context;
    if (transport === "daemon") {
      await front(true);
      expect(backend.sendEof).toHaveBeenCalledExactlyOnceWith(host, pane.paneId, "codex");
      pane.currentCommand = "zsh";
    }
    const manual = () => invoke(cloudChannels.reconnect, { sessionId: session.id });
    let deliver!: (result: "sent" | "busy") => void;
    typeCommand.mockReturnValueOnce(new Promise((resolve) => { deliver = resolve; }));
    const pending = manual();
    await vi.waitFor(() => expect(typeCommand).toHaveBeenCalledOnce(), { interval: 5 });

    const checkBlocked = async () => {
      trusted.sender.send.mockClear();
      send("\x03");
      expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, {
        connectionId, kind: "input-blocked", message: expect.stringContaining("reconnecting"),
      });
      expect(() => terminalInput.writeForSession(session.id, "phone\r", vi.fn())).toThrow("reconnecting");
      await expect(guardTerminalAction(session.id, vi.fn())).rejects.toThrow("reconnecting");
      resolveLaunchAccount.mockClear();
      await front(true);
      await expect(manual()).resolves.toEqual({ sessionId: session.id, launch: "busy" });
      expect(resolveLaunchAccount).not.toHaveBeenCalled();
      expect(typeCommand).toHaveBeenCalledOnce();
      expect(write).not.toHaveBeenCalled();
      expect(sendCancel).not.toHaveBeenCalled();
    };
    await checkBlocked();
    if (outcome === "busy") {
      deliver("busy");
      await expect(pending).resolves.toMatchObject({ launch: "busy" });
    } else {
      const startup = transport === "tmux" ? backend.panes : getForegroundCommand;
      startup.mockClear();
      vi.useFakeTimers();
      try {
        deliver("sent");
        await vi.waitFor(() => expect(startup).toHaveBeenCalled());
        await checkBlocked();
        await vi.advanceTimersByTimeAsync(4_500);
        await expect(pending).resolves.toMatchObject({ launch: "sent" });
      } finally {
        vi.useRealTimers();
      }
    }

    expect(() => terminalInput.writeForSession(session.id, "still locked", vi.fn())).toThrow("Ctrl+C");
    send("\x03");
    await vi.waitFor(() => expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, clearedInputNotice(connectionId)));
    expect(sendCancel).toHaveBeenCalledExactlyOnceWith(host, pane.paneId);
    expect(write).not.toHaveBeenCalled();
    send("fresh");
    expect(write).toHaveBeenLastCalledWith(connectionId, "fresh");
  });

  it("unlocks a failed handoff only after manual reconnect brings Codex back to the foreground", async () => {
    const { session, pane, typeCommand, connectionId, send, write, finish, getForegroundCommand,
      terminalInput, guardTerminalAction } = await launchInFlight("error");
    await finish();
    pane.currentCommand = "zsh";
    const manual = () => invoke(cloudChannels.reconnect, { sessionId: session.id });
    typeCommand.mockResolvedValueOnce("busy");
    await expect(manual()).resolves.toMatchObject({ launch: "busy" });
    send("late\r");
    expect(write).not.toHaveBeenCalled();
    getForegroundCommand.mockClear();
    typeCommand.mockResolvedValueOnce("sent");
    const pending = manual();
    await vi.waitFor(() => expect(getForegroundCommand).toHaveBeenCalledWith(pane.paneId, { fresh: true, host }));
    const mobile = vi.fn();
    const cli = vi.fn(async () => "sent");
    send("too soon\r");
    expect(() => terminalInput.writeForSession(session.id, "phone", mobile)).toThrow("reconnecting");
    await expect(guardTerminalAction(session.id, cli)).rejects.toThrow("reconnecting");
    expect(trusted.sender.send).not.toHaveBeenCalledWith(ipcChannels.terminalError, clearedInputNotice(connectionId));
    getForegroundCommand.mockResolvedValue("/opt/bin/codex");
    await expect(pending).resolves.toMatchObject({ launch: "sent" });
    expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, clearedInputNotice(connectionId));
    send("new input");
    terminalInput.writeForSession(session.id, "fresh", mobile);
    await expect(guardTerminalAction(session.id, cli)).resolves.toBe("sent");
    expect(mobile).toHaveBeenCalledOnce();
    expect(cli).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledExactlyOnceWith(connectionId, "new input");
    expect(typeCommand).toHaveBeenCalledTimes(3);
  });

  it("keeps desktop, mobile and CLI input locked if a sent manual reconnect leaves zsh in front", async () => {
    const { session, pane, typeCommand, connectionId, send, write, finish, getForegroundCommand,
      terminalInput, guardTerminalAction, acceptShell } = await launchInFlight("busy");
    await finish();
    pane.currentCommand = "zsh";
    getForegroundCommand.mockClear().mockResolvedValue("zsh");
    typeCommand.mockResolvedValueOnce("sent");
    vi.useFakeTimers();
    try {
      const pending = invoke(cloudChannels.reconnect, { sessionId: session.id });
      await vi.waitFor(() => expect(getForegroundCommand).toHaveBeenCalled());
      send("during startup");
      await vi.advanceTimersByTimeAsync(4_500);
      await expect(pending).resolves.toEqual({ sessionId: session.id, launch: "sent" });
    } finally {
      vi.useRealTimers();
    }
    const mobile = vi.fn();
    const cli = vi.fn(async () => "sent");
    send("\x1b[12;34R");
    terminalInput.writeForSession(session.id, "\x1b[?3u", mobile);
    send("suffix\r");
    expect(() => terminalInput.writeForSession(session.id, "phone\r", mobile)).toThrow("Ctrl+C");
    await expect(guardTerminalAction(session.id, cli)).rejects.toThrow("Ctrl+C");
    expect(mobile).not.toHaveBeenCalled();
    expect(cli).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, {
      connectionId, kind: "input-blocked", message: expect.stringContaining("Ctrl+C"),
    });
    expect(trusted.sender.send).not.toHaveBeenCalledWith(ipcChannels.terminalError, clearedInputNotice(connectionId));
    await acceptShell();
    send("shell input");
    expect(write).toHaveBeenCalledExactlyOnceWith(connectionId, "shell input");
    expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, clearedInputNotice(connectionId));
  });

  it("unlocks on focus when the fresh foreground becomes Codex again", async () => {
    const { front, getForegroundCommand, connectionId, send, write, finish } = await launchInFlight("busy");
    await finish();
    await front(true);
    send("late\r");
    expect(write).not.toHaveBeenCalled();
    getForegroundCommand.mockResolvedValue("/opt/bin/codex");
    await front(true);
    expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, clearedInputNotice(connectionId));
    send("new input");
    expect(write).toHaveBeenCalledExactlyOnceWith(connectionId, "new input");
  });

  it.each(["close", "exit"] as const)("keeps the owner guarded through a secondary view's %s", async (action) => {
    const { connectionId, openView, send, exit, write, finish } = await launchInFlight();
    const mirror = await openView();
    if (action === "close") await invoke(ipcChannels.terminalClose, { connectionId: mirror });
    else exit(mirror);
    send("late", mirror);
    send("blocked");
    await finish();
    expect(write).not.toHaveBeenCalled();
    send("fresh");
    expect(write).toHaveBeenLastCalledWith(connectionId, "fresh");
  });

  it.each(["close", "exit"] as const)("resumes in the original pane after owner %s while waiting for the shell", async (action) => {
    const { session, pane, connectionId, openView, send, exit, write, front, getForegroundCommand, typeCommand, terminalInput } =
      await openCloudTerminal();
    let shellReady!: (command: string) => void;
    const shell = new Promise<string>((resolve) => { shellReady = resolve; });
    getForegroundCommand.mockResolvedValueOnce("codex").mockReturnValueOnce(shell);
    const pending = front(true);
    await vi.waitFor(() => expect(getForegroundCommand).toHaveBeenCalledTimes(2), { interval: 5 });
    expect(write).not.toHaveBeenCalled();
    if (action === "close") await invoke(ipcChannels.terminalClose, { connectionId });
    else exit();
    const reopened = await openView();
    await front(true, true, [reopened]);
    const phone = vi.fn();
    expect(() => terminalInput.writeForSession(session.id, "early", phone)).toThrow("reconnecting");
    send("early", reopened);
    expect(typeCommand).not.toHaveBeenCalled();
    shellReady("zsh");
    await pending;
    expect(typeCommand).toHaveBeenCalledExactlyOnceWith(host, pane.paneId, expect.stringContaining("codex --cloud resume recovered-42"));
    expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, clearedInputNotice(reopened));
    send("fresh", reopened);
    terminalInput.writeForSession(session.id, "fresh", phone);
    expect(write).toHaveBeenCalledExactlyOnceWith(reopened, "fresh");
    expect(phone).toHaveBeenCalledOnce();
  });

  it.each(["close", "exit"] as const)("finishes startup for a mirror after owner %s during typeCommand", async (action) => {
    const { connectionId, openView, send, exit, write, finish, startup } = await launchInFlight();
    const mirror = await openView();
    if (action === "close") await invoke(ipcChannels.terminalClose, { connectionId });
    else exit();
    send("blocked", mirror);
    expect(write).not.toHaveBeenCalled();
    await finish();
    expect(startup).toHaveBeenCalledOnce();
    expect(trusted.sender.send).toHaveBeenCalledWith(ipcChannels.terminalError, clearedInputNotice(mirror));
    send("late");
    send("fresh", mirror);
    expect(write).toHaveBeenCalledExactlyOnceWith(mirror, "fresh");
  });

  it("stops startup checks when IPC is disposed during typeCommand", async () => {
    const { write, finish, startup } = await launchInFlight();
    dispose!();
    dispose = undefined;
    await finish();
    expect(startup).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it("does not resume in a replacement pane even if it is already at a shell", async () => {
    const { front, pane, backend, typeCommand } = await openCloudTerminal();
    backend.resolveTarget.mockReturnValueOnce(pane).mockReturnValue({ ...pane, paneId: "d1111111111", currentCommand: "zsh" });
    await front(true);
    expect(backend.sendEof).toHaveBeenCalledOnce();
    expect(typeCommand).not.toHaveBeenCalled();
  });

  it.each(["close", "exit", "dispose"] as const)("cancels the read-only probe on %s before EOF", async (action) => {
    const { front, exit, connectionId, write, typeCommand, backend } = await openCloudTerminal();
    backend.capture.mockReturnValueOnce(new Promise(() => {}));
    const pending = front(true);
    await vi.waitFor(() => expect(backend.capture).toHaveBeenCalledOnce(), { interval: 5 });
    if (action === "close") await invoke(ipcChannels.terminalClose, { connectionId });
    if (action === "exit") exit();
    if (action === "dispose") {
      dispose!();
      dispose = undefined;
      expect(listeners.has(ipcChannels.terminalFront)).toBe(false);
    }
    await pending;
    if (action !== "dispose") await front(true);
    expect(backend.capture).toHaveBeenCalledOnce();
    expect(backend.sendEof).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(typeCommand).not.toHaveBeenCalled();
  });
});
