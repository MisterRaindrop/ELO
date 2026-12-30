import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { parseExtraArgs } from "../../shared/agent-launch-defaults";
import {
  cloudChannels, cloudDesktopOnlyChannels, type AgyCloudStatus, type CloudProjectRecord, type CodexCloudStatus,
  type SaveCloudProjectInput,
} from "../../shared/cloud-sessions";
import { ipcChannels, type CreateSessionInput, type HostRecord, type SessionRecord } from "../../shared/contracts";
import { setAiProxySettings } from "../login-environment";
import { registerSandboxIpc } from "../sandbox/register-sandbox-ipc";
import { setAgentSandboxSettingsStore } from "../sessions/agent-launch";
import { getAgyCloudStatus } from "../sessions/agy-cloud-status";
import { CloudProjectStore } from "../sessions/CloudProjectStore";
import * as cloudLaunch from "../sessions/cloud-launch";
import { getCodexCloudStatus } from "../sessions/codex-cloud-status";
import { registerHandoffIpc } from "./register-handoff-ipc";
import { registerIpcHandlers, type IpcDependencies } from "./register-ipc";

const handlers = vi.hoisted(() => new Map<string, (event: unknown, value?: unknown) => unknown>());
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, listener: (event: unknown, input?: unknown) => unknown) => handlers.set(channel, listener),
    removeHandler: (channel: string) => handlers.delete(channel),
    on: vi.fn(), removeListener: vi.fn(),
  },
  app: {}, BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock("../sessions/codex-cloud-status", () => ({ getCodexCloudStatus: vi.fn() }));
vi.mock("../sessions/agy-cloud-status", () => ({ getAgyCloudStatus: vi.fn() }));
vi.mock("./register-handoff-ipc", () => ({ registerHandoffIpc: vi.fn() }));

const host: HostRecord = {
  id: "local", displayName: "Local", username: "me", address: "127.0.0.1", sshPort: 22,
  authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "",
};
const frame = {};
const trusted = { senderFrame: frame, sender: { mainFrame: frame } };
const invoke = (channel: string, value?: unknown) => handlers.get(channel)!(trusted, value);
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
  const pane = { paneId: session.tmuxPane!, currentCommand: "zsh", currentPath: session.cwd };
  const typeCommand = vi.fn(async (_host: HostRecord, _pane: string, _command: string): Promise<"sent" | "busy" | "copy_mode"> => "sent");
  const backend = {
    id: "moshi", panes: vi.fn(async () => [pane]), resolveTarget: vi.fn((panes: typeof pane[]) => panes[0]),
    isTerminalId: (value: string) => value === session.tmuxPane,
    capture: vi.fn(async () => "$ "), typeCommand,
  };
  const getBackend = vi.fn(() => backend);
  const getHost = vi.fn(async () => host);
  const create = vi.fn(async (_host: HostRecord, input: CreateSessionInput): Promise<SessionRecord> =>
    ({ ...session, id: input.name, cloud: input.cloud, accountId: input.accountId }));
  const createSession = vi.fn(async (_host: HostRecord, input: CreateSessionInput) =>
    ({ name: input.name, backend: backend.id, terminalId: pane.paneId }));
  const commandRegistry = new Map<string, (input: unknown) => unknown>();
  const trustedSender = (event: unknown) => event === trusted;
  const cloudPolicyStore = { get: vi.fn(async () => ({ allowCloudExecution: true })), set: vi.fn() };
  const dependencies = {
    localUser: host.username, trustedSender, commandRegistry, cloudPolicyStore,
    coordinator: {
      subscribe: () => () => undefined, getSnapshot: () => ({ hosts: [{ host, sessions: [session] }] }),
      reloadManualSessions: vi.fn(),
    },
    hostStore: { get: getHost, list: async () => [host] },
    manualSessionStore: { create },
    sessionBackends: { get: getBackend, forHost: () => backend, listAllSessions: async () => [], createSession },
    terminal: { onData: () => () => undefined, onExit: () => () => undefined },
    ...overrides,
  } as unknown as IpcDependencies;
  dispose = registerIpcHandlers(dependencies);
  return { session, pane, backend, getBackend, typeCommand, getHost, create, createSession, commandRegistry, trustedSender, cloudPolicyStore };
}

afterEach(() => {
  dispose?.();
  dispose = undefined;
  handlers.clear();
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
    const { session, typeCommand } = setup({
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
