import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultAutopilotSettings, type AutopilotProject, type RunWorktreeInfo } from "../../shared/autopilot-contracts";
import type { HostRecord, Language, TaskRecord } from "../../shared/contracts";
import { AgentBackendRegistry, type AgentBackend } from "../agents/agent-backend";
import { HostBindingRegistry } from "../hosts/host-binding";
import type { RemoteCommandRunner } from "../remote";
import { autopilotSchemaVersion } from "./AutopilotDatabase";
import {
  AutopilotRuntime,
  isNativeCliBinary,
  mapRemoteCliTarget,
  splitBase64Chunks,
  type AutopilotRuntimeOptions,
} from "./AutopilotRuntime";
import type { SaveProjectInput } from "./AutopilotStore";
import { keychainRefForForge } from "./ForgeProvider";
import type { ManagedRunWorktree } from "./WorktreeRuntime";

const socket = vi.hoisted(() => ({ listen: vi.fn(), close: vi.fn(), error: undefined as Error | undefined }));

// This environment can deny bind(2), so replace the socket boundary and keep ControlServer's lifecycle and grants.
vi.mock("node:http", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:http")>();
  const { EventEmitter } = await import("node:events");
  return {
    ...original,
    createServer: () => Object.assign(new EventEmitter(), {
      listen(this: InstanceType<typeof EventEmitter>, port: number, ip: string, ready: () => void) {
        socket.listen(port, ip);
        queueMicrotask(() => {
          if (socket.error) this.emit("error", socket.error);
          else ready();
        });
      },
      address: () => ({ address: "127.0.0.1", family: "IPv4", port: 43210 }),
      close(callback: () => void) {
        socket.close();
        callback();
      },
      closeAllConnections() {},
    }),
  };
});

const createdAt = "2026-11-25T00:00:00.000Z";
const host: HostRecord = {
  id: "builder", displayName: "Build host", address: "builder.example.test",
  sshPort: 22, username: "dev", authKind: "ssh-agent", preferredTransport: "ssh",
  createdAt, updatedAt: createdAt,
};
const boardTask: TaskRecord = {
  id: "task-build", title: "Inspect nightly build", description: "Check the release log",
  stage: "develop", priority: "high", createdAt, updatedAt: createdAt,
  checklist: [{ id: "log", title: "Read log", done: true }, { id: "tests", title: "Review tests", done: false }],
};

let directory: string;
let runtime: AutopilotRuntime;
let options: AutopilotRuntimeOptions;
const sshRun = vi.fn<RemoteCommandRunner["run"]>();
const agentRun = vi.fn<AgentBackend["run"]>();
const backend: AgentBackend = {
  id: "codex", label: "Codex",
  capabilities: { locations: ["local", "ssh"], enforcesReadOnly: true, resume: true, approvals: true, questions: true },
  availability: async () => ({ ok: true }),
  run: agentRun,
};

beforeEach(async () => {
  vi.clearAllMocks();
  socket.error = undefined;
  directory = await mkdtemp(join(tmpdir(), "moshi-autopilot-runtime-"));
  const secrets = new Map<string, string>();
  sshRun.mockReset().mockRejectedValue(new Error("Unexpected SSH call"));
  agentRun.mockReset().mockResolvedValue({ sessionId: "agent-session", text: "Checked the release" });
  options = {
    dataDirectory: directory,
    cliPath: join(directory, "agent's moshi-cli.js"),
    skillPath: join(directory, "autopilot-skill"),
    backends: new AgentBackendRegistry([backend]),
    sshRunner: { run: sshRun },
    resolveHost: vi.fn((id) => id === host.id ? host : undefined),
    keychain: {
      referenceForAgent: (id) => `agent:${id}`,
      getSecret: vi.fn(async (reference) => secrets.get(reference) ?? null),
      setSecret: vi.fn(async (reference, value) => { secrets.set(reference, value); }),
      deleteSecret: vi.fn(async (reference) => secrets.delete(reference)),
    },
    completeTask: vi.fn().mockResolvedValue(undefined),
    notify: vi.fn(),
    onSettingsChanged: vi.fn<(settings: typeof defaultAutopilotSettings) => void>(),
  };
  runtime = new AutopilotRuntime(options);
});

afterEach(async () => {
  try {
    if (runtime?.db.db.isOpen) await runtime.stop();
  } finally {
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  }
});

function saveProject(overrides: Partial<SaveProjectInput> = {}) {
  return runtime.store.saveProject({
    name: "Release tools", path: directory, location: { kind: "local" }, ...overrides,
  });
}

function enqueue(project: AutopilotProject, readOnly = true) {
  return runtime.engine.enqueue({
    projectId: project.id, title: "Audit build", goal: "Inspect the build", kind: "audit", readOnly,
  });
}

function readyWorktree(project: AutopilotProject): RunWorktreeInfo {
  return {
    mode: project.isolation, location: project.location, repoPath: project.path,
    workPath: project.path, branch: "moshi/audit",
  };
}

function waitForState(runId: string, state: string) {
  return vi.waitFor(() => expect(runtime.store.getRun(runId)?.state).toBe(state), { interval: 10 });
}

function git(repo: string, ...args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
}

async function initWorktreeProject(setupCommands: string[] = []): Promise<AutopilotProject> {
  const repo = join(directory, "repository");
  await mkdir(repo);
  git(repo, "init", "-b", "main");
  await writeFile(join(repo, "README.md"), "fixture\n");
  git(repo, "add", "README.md");
  git(repo, "-c", "user.name=Autopilot Test", "-c", "user.email=test@example.test", "commit", "-m", "Fixture");
  return saveProject({ path: repo, baseBranch: "main", setupCommands });
}

describe("Autopilot runtime", () => {
  it("drives local work independently and pumps a remote project when its probe settles", async () => {
    const remote = saveProject({ location: { kind: "ssh", hostId: host.id }, path: "/srv/project" });
    const local = saveProject();
    await writeFile(options.cliPath, "console.log('fixture');");
    sshRun.mockImplementation(async (_target, argv) => ({
      stdout: argv.at(-1) === "--version" ? "codex-cli 1.0.0" : "/home/dev/.moshi/bin/moshi", stderr: "", exitCode: 0,
    }));
    let resolve!: () => void;
    const probe = new Promise<void>((done) => { resolve = done; });
    const remoteRun = enqueue(remote);
    const localRun = enqueue(local);
    runtime.store.updateRun(remoteRun.id, { state: "running" });
    const history = vi.spyOn(runtime.store, "listRuns");
    await runtime.start(new Map([[host.id, probe]]));
    await waitForState(localRun.id, "silent_done");
    expect(runtime.store.getRun(remoteRun.id)?.state).toBe("queued");
    expect(sshRun).not.toHaveBeenCalled();
    resolve();
    await waitForState(remoteRun.id, "silent_done");
    expect(history).not.toHaveBeenCalled();
  });

  it("removes a failed setup worktree and records the rollback in SQLite", async () => {
    const project = await initWorktreeProject(["echo setup > incomplete; exit 4"]);
    const run = enqueue(project, false);
    await runtime.start();

    await vi.waitFor(() => expect(runtime.store.getRun(run.id)).toMatchObject({
      state: "failed", failure: expect.stringContaining("Setup command failed"), worktree: { cleaned: true },
    }));
    expect(git(project.path, "branch", "--list", "moshi/*")).toBe("");
    expect(runtime.store.listEvents(run.id)).toContainEqual(expect.objectContaining({ title: "Rolled back failed worktree" }));
    expect(agentRun).not.toHaveBeenCalled();
  });

  it("recreates an interrupted setup after restart and preserves the successfully verified replacement", async () => {
    const project = await initWorktreeProject();
    let pending: ManagedRunWorktree | undefined;
    const run = runtime.engine.enqueue({ projectId: project.id, goal: "Fix the build" });
    const old = await runtime.worktrees.prepare(project, run.id, false, (checkpoint) => {
      pending = checkpoint;
    });
    await writeFile(join(old.workPath, "incomplete-setup"), "interrupted work");
    runtime.store.updateRun(run.id, { state: "preparing", worktree: pending });
    await runtime.stop();

    runtime = new AutopilotRuntime(options);
    await runtime.start();
    await waitForState(run.id, "inbox_ready");
    expect(runtime.store.getRun(run.id)?.worktree).toMatchObject({
      workPath: old.workPath, setupPending: false, preserveOnFailure: true,
    });
    expect(existsSync(old.workPath)).toBe(true);
    expect(existsSync(join(old.workPath, "incomplete-setup"))).toBe(false);
    expect(git(project.path, "branch", "--list", "moshi/*")).toContain(old.branch);
    expect(runtime.store.listEvents(run.id)).toContainEqual(expect.objectContaining({ title: "Rolled back failed worktree" }));
  });

  it("finishes an interrupted failure rollback on startup without rerunning the agent", async () => {
    const project = await initWorktreeProject();
    const run = enqueue(project, false);
    const worktree = await runtime.worktrees.prepare(project, run.id, false);
    runtime.store.updateRun(run.id, { state: "failed", failure: "interrupted verification", worktree });
    await runtime.stop();

    runtime = new AutopilotRuntime(options);
    await runtime.start();
    await vi.waitFor(() => expect(runtime.store.getRun(run.id)).toMatchObject({
      state: "failed", failure: "interrupted verification", worktree: { cleaned: true },
    }));
    expect(existsSync(worktree.workPath)).toBe(false);
    expect(agentRun).not.toHaveBeenCalled();
  });

  it("uses the current language in Kanban prompts, findings, and CLI verification", async () => {
    await runtime.stop();
    let language: Language = "en";
    runtime = new AutopilotRuntime({ ...options, getLanguage: () => language });
    const project = saveProject();
    const control = runtime.controlServer["handlers"];
    const [english] = runtime.dispatchKanbanTasks(project.id, [boardTask], { readOnly: true });
    await control.addFinding(english.id, { severity: "medium", title: "Build output", evidence: "log:4" });
    expect(english.goal).toContain("Checklist:\n- [x] Read log");
    const englishTitle = runtime.store.listEvents(english.id).at(-1)?.title;
    expect(englishTitle).toBe("Finding [medium]: Build output");
    expect(english.goal + englishTitle).not.toMatch(/\p{Script=Han}/u);
    await expect(control.verify(english.id, ["touch output"])).rejects.toThrow(/Read-only mode blocks.*allowlist/u);

    language = "zh-CN";
    const [chinese] = runtime.dispatchKanbanTasks(project.id, [boardTask], { readOnly: true });
    await control.addFinding(chinese.id, { severity: "medium", title: "Build output", evidence: "log:4" });
    expect(chinese.goal).toContain("检查项：");
    expect(runtime.store.listEvents(chinese.id).at(-1)?.title).toBe("发现问题 [medium]：Build output");
    await expect(control.verify(chinese.id, ["touch output"])).rejects.toThrow("只读模式禁止执行该验证命令");
  });

  it("initializes SQLite, restores projects, loops and interrupted runs, and resumes scheduling", async () => {
    expect(runtime.db.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: autopilotSchemaVersion });
    expect(options.onSettingsChanged).toHaveBeenCalledWith(defaultAutopilotSettings);
    const project = saveProject();
    const loop = runtime.store.saveLoop({
      projectId: project.id, name: "Nightly", prompt: "Check build status", runKind: "audit",
      triggerKind: "continuous", readOnly: true, intervalMinutes: 20,
    });
    const interrupted = enqueue(project);
    runtime.store.updateRun(interrupted.id, { state: "running" });
    runtime.store.saveSettings({ maxConcurrentRuns: 2 });
    await runtime.stop();
    expect(runtime.db.db.isOpen).toBe(false);

    runtime = new AutopilotRuntime(options);
    expect(options.onSettingsChanged).toHaveBeenLastCalledWith(expect.objectContaining({ maxConcurrentRuns: 2 }));
    expect(await runtime.snapshot()).toMatchObject({
      projects: [project], loops: [loop], runs: [{ id: interrupted.id, state: "running" }],
      backends: [{ id: backend.id, availability: { ok: true } }],
    });
    const changes = vi.fn();
    runtime.onChange(changes);
    await runtime.start();
    expect(socket.listen).toHaveBeenCalledWith(0, "127.0.0.1");
    expect(runtime.controlServer.isRunning).toBe(true);
    expect(runtime.scheduler.isRunning()).toBe(true);
    expect(changes).toHaveBeenCalledWith({ reason: "engine_started" });
    await waitForState(interrupted.id, "silent_done");
    expect(runtime.store.listEvents(interrupted.id)).toContainEqual(expect.objectContaining({
      title: "Recovered interrupted run and re-queued",
    }));
    const { triggeredRunIds } = await runtime.scheduler.tick();
    expect(triggeredRunIds).toHaveLength(1);
    const runId = triggeredRunIds[0]!;
    expect(runtime.store.getRun(runId)).toMatchObject({ loopId: loop.id, trigger: "continuous" });
    await waitForState(runId, "silent_done");
    expect(runtime.store.getLoop(loop.id)?.lastTriggeredAt).toBeTruthy();
    await expect(runtime.scheduler.tick()).resolves.toMatchObject({ triggeredRunIds: [], errors: [] });
  });

  it("isolates subscriber errors and stops delivering store and engine changes after unsubscribe", () => {
    const unsubscribeThrowing = runtime.onChange(() => { throw new Error("Listener failed"); });
    const listener = vi.fn();
    const unsubscribe = runtime.onChange(listener);
    const project = saveProject();
    const run = enqueue(project);
    expect(listener).toHaveBeenCalledWith({ reason: "project:created" });
    expect(listener).toHaveBeenCalledWith({ reason: "run_enqueued", runIds: [run.id] });
    unsubscribe();
    const remaining = vi.fn();
    runtime.onChange(remaining);
    unsubscribeThrowing();
    listener.mockClear();
    runtime.store.saveProject({ ...project, name: "Renamed" });
    expect(listener).not.toHaveBeenCalled();
    expect(remaining).toHaveBeenCalledWith({ reason: "project:updated" });
  });

  it("recovers from a listener startup error and drains grants, browser requests and the active backend on stop", async () => {
    socket.error = new Error("Unable to bind port");
    const changes = vi.fn();
    runtime.onChange(changes);
    await expect(runtime.start()).rejects.toThrow("Unable to bind port");
    expect(runtime.scheduler.isRunning()).toBe(false);
    expect(changes).not.toHaveBeenCalled();

    socket.error = undefined;
    agentRun.mockImplementation(({ signal }) => new Promise((_, reject) => {
      signal?.addEventListener("abort", () => reject(new Error("Agent stopped")), { once: true });
    }));
    const project = saveProject();
    const run = enqueue(project);
    await runtime.start();
    await vi.waitFor(() => expect(agentRun).toHaveBeenCalled(), { interval: 10 });
    const signal = agentRun.mock.calls[0]?.[0].signal;
    expect(runtime.controlServer.activeGrantCount(run.id)).toBe(1);
    runtime.browserHost.setEmitter(vi.fn());
    const browser = runtime.browserHost.dispatchCommand({ runId: run.id, action: "inspect" });
    const disposed = expect(browser).rejects.toThrow("AutopilotBrowserHost disposed");
    await runtime.stop(500);
    await disposed;

    expect(signal?.aborted).toBe(true);
    expect(runtime.scheduler.isRunning()).toBe(false);
    expect(runtime.controlServer.isRunning).toBe(false);
    expect(runtime.controlServer.activeGrantCount()).toBe(0);
    expect(runtime.browserHost.pendingCount()).toBe(0);
    expect(runtime.db.db.isOpen).toBe(false);
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it("generates a quoted launcher, reuses it, and reports Forge token presence without exposing secrets", async () => {
    const forge = runtime.store.saveForge({ kind: "github", name: "Team Forge", baseUrl: "github.com", authMode: "token" });
    await runtime.saveForgeToken(forge.id, " token-for-test ");
    expect(options.keychain.setSecret).toHaveBeenCalledWith(keychainRefForForge(forge.id), "token-for-test");
    const snapshot = await runtime.snapshot();
    expect(snapshot.forges).toMatchObject([{ id: forge.id, hasToken: true }]);
    expect(JSON.stringify(snapshot)).not.toContain("token-for-test");

    const launcher = join(directory, "bin", "moshi");
    expect(snapshot).toMatchObject({ cliPath: launcher, skillPath: options.skillPath });
    const body = await readFile(launcher, "utf8");
    expect(body).toContain("agent'\\''s moshi-cli.js");
    expect(body).toContain('"$@"');
    if (process.platform !== "win32") expect((await stat(launcher)).mode & 0o777).toBe(0o755);
    await writeFile(launcher, "#!/bin/sh\n# cached launcher\n");
    expect((await runtime.snapshot()).cliPath).toBe(launcher);
    expect(await readFile(launcher, "utf8")).toContain("# cached launcher");

    vi.mocked(options.keychain.getSecret).mockResolvedValueOnce("  ").mockRejectedValueOnce(new Error("Locked"));
    await expect(runtime.getForgeToken(forge.id)).resolves.toBeUndefined();
    await expect(runtime.getForgeToken(forge.id)).resolves.toBeUndefined();
    await runtime.saveForgeToken(forge.id, " ");
    expect(options.keychain.deleteSecret).toHaveBeenCalledWith(keychainRefForForge(forge.id));
    vi.mocked(options.keychain.deleteSecret).mockRejectedValueOnce(new Error("Locked"));
    await expect(runtime.deleteForgeToken(forge.id)).resolves.toBeUndefined();
    expect((await runtime.snapshot()).forges).toMatchObject([{ id: forge.id, hasToken: false }]);
  });

  it("records a watcher error for a missing SSH host, then clears it and deduplicates recovered probe failures", async () => {
    const project = saveProject({ location: { kind: "ssh", hostId: host.id }, path: "/srv/project" });
    const loop = runtime.store.saveLoop({
      projectId: project.id, name: "Build watchdog", prompt: "Inspect failure", runKind: "fix_ci",
      triggerKind: "watcher", watcher: { kind: "command", command: "check-build" },
    });
    vi.mocked(options.resolveHost).mockReturnValueOnce(undefined);
    await expect(runtime.scheduler.runNow(loop.id)).resolves.toMatchObject({
      ok: false, error: `SSH 主机不存在：${host.id}`, triggeredRunIds: [],
    });
    expect(runtime.store.getLoop(loop.id)?.lastError).toContain(host.id);
    expect(sshRun).not.toHaveBeenCalled();

    sshRun.mockResolvedValue({ stdout: "Build failed\n__MOSHI_VERIFY_EXIT__:4", stderr: "", exitCode: 0 });
    const probe = await runtime.scheduler.runNow(loop.id);
    expect(probe).toMatchObject({ ok: true, checked: true });
    expect(probe.triggeredRunIds).toHaveLength(1);
    expect(sshRun).toHaveBeenCalledWith(host, [
      "bash", "-lc", expect.any(String), "moshi-verify", "/srv/project", "check-build",
    ], { timeoutMs: 60_000 });
    const run = runtime.store.getRun(probe.triggeredRunIds[0]!);
    expect(run).toMatchObject({ loopId: loop.id, trigger: "watcher", goal: expect.stringContaining("Build failed") });
    expect(runtime.store.getLoop(loop.id)?.lastFingerprint).toBe(run?.fingerprint);
    expect(runtime.store.getLoop(loop.id)?.lastError).toBeUndefined();
    await expect(runtime.scheduler.runNow(loop.id)).resolves.toMatchObject({ ok: true, triggeredRunIds: [] });
    expect(runtime.store.listRuns()).toHaveLength(1);
  });

  it("fails before worktree setup when Codex is unavailable on the SSH host", async () => {
    const project = saveProject({ location: { kind: "ssh", hostId: host.id }, path: "/srv/project" });
    sshRun.mockResolvedValueOnce({ stdout: "", stderr: "env: codex: No such file or directory", exitCode: 127 });
    await runtime.start();
    const run = enqueue(project, false);
    await waitForState(run.id, "failed");
    expect(runtime.store.getRun(run.id)).toMatchObject({ failure: expect.stringContaining("env: codex: No such file or directory") });
    expect(runtime.store.getRun(run.id)?.worktree).toBeUndefined();
    expect(sshRun.mock.calls.map(([, argv]) => argv.slice(-2))).toEqual([["codex", "--version"]]);
    expect(agentRun).not.toHaveBeenCalled();
  });

  it("deploys an SSH launcher on retry, reuses it per host and passes the forwarded port to the backend", async () => {
    const project = saveProject({ location: { kind: "ssh", hostId: host.id }, path: "/srv/project" });
    const deploy = vi.fn<RemoteCommandRunner["run"]>();
    sshRun.mockImplementation((...args) => args[1].at(-1) === "--version"
      ? Promise.resolve({ stdout: "codex-cli 1.0.0", stderr: "", exitCode: 0 })
      : deploy(...args));
    await runtime.start();
    const missing = enqueue(project);
    await waitForState(missing.id, "failed");
    expect(runtime.store.getRun(missing.id)?.failure).toContain("找不到本地 moshi-cli 构建产物");
    expect(sshRun).toHaveBeenCalledExactlyOnceWith(host, [
      "bash", "-lc", expect.any(String), "moshi-agent", "/srv/project", "codex", "--version",
    ], { timeoutMs: 8_000, signal: expect.any(AbortSignal) });
    expect(deploy).not.toHaveBeenCalled();

    const script = "console.log('Moshi');\n";
    await writeFile(options.cliPath, script);
    const remoteCli = "/home/dev/.moshi/bin/moshi";
    deploy.mockResolvedValueOnce({ stdout: "setup failed", stderr: "", exitCode: 1 })
      .mockResolvedValueOnce({ stdout: ` ${remoteCli}\n`, stderr: "", exitCode: 0 });
    const broken = enqueue(project);
    await waitForState(broken.id, "failed");
    expect(runtime.store.getRun(broken.id)?.failure).toContain("部署 moshi CLI 失败");

    const run = enqueue(project);
    await waitForState(run.id, "silent_done");
    const next = enqueue(project);
    await waitForState(next.id, "silent_done");
    expect(deploy).toHaveBeenCalledTimes(2);
    expect(deploy).toHaveBeenLastCalledWith(host, ["bash", "-lc", expect.stringContaining("moshi.mjs")], {
      stdin: `#!/usr/bin/env node\n${script}`, timeoutMs: 20_000,
    });
    const input = agentRun.mock.calls[0]?.[0];
    const port = new URL(input!.extraEnv!.MOSHI_API_URL).port;
    expect(input).toMatchObject({
      cwd: "/srv/project", location: { kind: "ssh", host },
      extraEnv: { MOSHI_RUN_ID: run.id, MOSHI_CLI_COMMAND: remoteCli, MOSHI_RUN_TOKEN: expect.any(String) },
      sshExtraArgs: ["-R", `127.0.0.1:${port}:127.0.0.1:43210`, "-o", "ExitOnForwardFailure=yes"],
    });
    expect(runtime.controlServer.activeGrantCount(run.id)).toBe(0);
  });

  it("redeploys the CLI for a changed SSH target or binding and keeps it across ordinary route changes", async () => {
    await runtime.stop();
    const bindingRegistry = new HostBindingRegistry();
    runtime = new AutopilotRuntime({ ...options, bindingRegistry });
    await writeFile(options.cliPath, "console.log('fixture');");
    const project = saveProject({ location: { kind: "ssh", hostId: host.id }, path: "/srv/project" });
    const deploy = vi.fn()
      .mockResolvedValueOnce("/home/a/.moshi/bin/moshi")
      .mockResolvedValueOnce("/home/b/.moshi/bin/moshi")
      .mockResolvedValueOnce("/home/rebound/.moshi/bin/moshi");
    sshRun.mockImplementation(async (target, argv) => ({
      stdout: argv.at(-1) === "--version" ? "codex-cli 1.0.0" : await deploy(target),
      stderr: "", exitCode: 0,
    }));
    await runtime.start();
    const edited = { ...host, address: "b.example" };
    const switched = { ...edited, displayName: "new name", activeRoute: "uplink" };
    for (const target of [host, edited, switched]) {
      vi.mocked(options.resolveHost).mockReturnValue(target);
      await waitForState(enqueue(project).id, "silent_done");
    }
    expect(deploy).toHaveBeenCalledTimes(2);
    bindingRegistry.bumpRevision(host.id);
    await waitForState(enqueue(project).id, "silent_done");
    expect(deploy).toHaveBeenCalledTimes(3);
    expect(agentRun.mock.calls.map(([input]) => input.extraEnv?.MOSHI_CLI_COMMAND)).toEqual([
      "/home/a/.moshi/bin/moshi", "/home/b/.moshi/bin/moshi", "/home/b/.moshi/bin/moshi", "/home/rebound/.moshi/bin/moshi",
    ]);
  });

  it("rejects a late CLI deployment for A without evicting or overwriting B's path", async () => {
    await writeFile(options.cliPath, "console.log('fixture');");
    let finish!: (reply: { stdout: string; stderr: string; exitCode: number }) => void;
    sshRun.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce({ stdout: "/home/b/elo", stderr: "", exitCode: 0 });
    const rejected = expect(runtime["ensureRemoteCliLauncher"](host)).rejects.toThrow(/主机已变更|host changed/);
    const edited = { ...host, username: "b" };
    vi.mocked(options.resolveHost).mockReturnValue(edited);
    await expect(runtime["ensureRemoteCliLauncher"](edited)).resolves.toBe("/home/b/elo");
    finish({ stdout: "/home/a/elo", stderr: "", exitCode: 0 });
    await rejected;
    await expect(runtime["ensureRemoteCliLauncher"](edited)).resolves.toBe("/home/b/elo");
    expect(sshRun).toHaveBeenCalledTimes(2);
  });

  it("connects control status, findings, worker completion, browser preview and a mobile decision to the same run", async () => {
    agentRun.mockResolvedValue({ sessionId: "child-session", text: "Child completed" })
      .mockImplementationOnce(({ signal }) => new Promise((_, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("Parent stopped")), { once: true });
      }));
    const project = saveProject();
    const run = enqueue(project);
    await runtime.start();
    await waitForState(run.id, "running");

    // These callbacks are the runtime's ControlServer adapter. The HTTP transport is exercised by ControlServer.test.ts.
    const control = runtime.controlServer["handlers"];
    const finding = await control.addFinding(run.id, {
      severity: "medium", title: "Check release log", file: "build.log", line: 3,
      evidence: "Unexpected exit", reproduced: true,
    });
    expect(runtime.store.getRunDetail(run.id)?.findings).toEqual([finding]);
    expect(runtime.store.listEvents(run.id)).toContainEqual(expect.objectContaining({
      title: "发现问题 [medium]：Check release log", detail: "build.log:3\nUnexpected exit",
    }));

    const child = await control.spawnWorker(run.id, 0, { prompt: "Inspect the build log", readOnly: true });
    await expect(control.waitWorker(run.id, child.id, 1_000)).resolves.toMatchObject({
      state: "completed", result: "Child completed", readOnly: true,
    });
    expect(await control.status(run.id)).toMatchObject({
      project: { id: project.id, location: project.location, isolation: project.isolation },
      subWorkers: [{ id: child.id, state: "completed" }], findingsCount: 1,
    });

    const emit = vi.fn((command: { requestId: string }) => {
      runtime.browserHost.resolveCommand(command.requestId, { ok: true, result: { title: "Preview" } });
    });
    runtime.browserHost.setEmitter(emit);
    const url = "https://preview.example.test";
    await expect(control.browser(run.id, { action: "open", url })).resolves.toEqual({ title: "Preview" });
    expect(runtime.browserHost.getUrl(run.id)).toBe(url);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ runId: run.id, url, action: "open" }));

    const answer = control.ask(run.id, { title: "Release", question: "Continue?", options: ["yes"] });
    const gate = runtime.mobile.summary().openDecisions[0];
    expect(gate).toMatchObject({ runId: run.id, projectName: project.name, question: "Continue?" });
    runtime.mobile.answerDecision({ decisionId: gate?.id, answer: "yes" });
    await expect(answer).resolves.toEqual({ decisionId: gate?.id, answer: "yes" });
    expect(runtime.store.listDecisions(run.id)).toMatchObject([{ status: "answered", answeredBy: "mobile" }]);
    expect(options.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: "waiting_decision", runId: run.id }));
  });

  it("rejects missing runs and unsafe verification defaults before executing valid read-only checks", async () => {
    const project = saveProject({ verifyCommands: ["mkdir build"] });
    const run = enqueue(project);
    const control = runtime.controlServer["handlers"];
    const verification = {
      passed: true, attempt: 1, at: createdAt,
      checks: [{ command: "git status --short", exitCode: 0, output: "", durationMs: 1 }],
    };
    const execute = vi.spyOn(runtime.verifier, "runSuite").mockResolvedValue(verification);
    await expect(control.verify("missing")).rejects.toMatchObject({ statusCode: 404 });
    await expect(control.verify(run.id)).rejects.toThrow("只读模式禁止执行该验证命令");
    await expect(control.verify(run.id, ["git merge release"])).rejects.toThrow("硬底线拦截");
    expect(execute).not.toHaveBeenCalled();
    await expect(control.verify(run.id, ["git status --short"])).resolves.toEqual(verification);
    expect(execute).toHaveBeenCalledWith({ kind: "local" }, directory, ["git status --short"], expect.objectContaining({ attempt: 1 }));
    expect(runtime.store.getRun(run.id)?.lastVerification).toEqual(verification);
    expect(runtime.store.listEvents(run.id)).toContainEqual(expect.objectContaining({ kind: "verify", title: "独立验证通过（CLI 触发）" }));
  });

  it("assembles board task instructions and passes their run and approval controls through the mobile adapter", () => {
    const project = saveProject();
    const [run] = runtime.dispatchKanbanTasks(project.id, [boardTask], {
      kind: "fix_ci", backend: "codex", model: "demo", effort: "high",
      readOnly: false, verifyCommands: ["npm test"], crossReviewEnabled: true,
    });
    expect(run).toMatchObject({
      projectId: project.id, taskId: boardTask.id, kind: "fix_ci", trigger: "manual",
      backend: "codex", model: "demo", effort: "high", readOnly: false,
      verifyCommands: ["npm test"], crossReviewEnabled: true,
      goal: expect.stringContaining("检查项：\n- [x] Read log\n- [ ] Review tests"),
    });
    const runId = run!.id;
    expect(runtime.mobile.runAction({ runId, action: "pause" })).toMatchObject({ state: "paused" });
    expect(runtime.mobile.runAction({ runId, action: "resume" })).toMatchObject({ state: "queued" });

    const approval = runtime.store.createApproval({ runId, title: "Apply change", detail: "Release check", risk: "high" });
    expect(runtime.mobile.decideApproval({ approvalId: approval.id, approve: false }))
      .toMatchObject({ status: "denied", decidedBy: "mobile" });
    expect(runtime.mobile.runAction({ runId, action: "cancel" })).toMatchObject({ state: "cancelled" });
    expect(runtime.store.taskLinks()).toMatchObject([{ taskId: boardTask.id, runId, state: "cancelled" }]);
  });

  it("reads diffs using the original repo fallback or the persisted worktree binding", async () => {
    const project = saveProject();
    const run = enqueue(project);
    const diff = { runId: run.id, files: [], patches: {} };
    const readDiff = vi.spyOn(runtime.worktrees, "readDiff").mockResolvedValue(diff);
    await expect(runtime.readRunDiff("missing")).rejects.toThrow("任务不存在：missing");
    await expect(runtime.readRunDiff(run.id)).resolves.toEqual(diff);
    expect(readDiff).toHaveBeenLastCalledWith(project, {
      mode: "worktree", repoPath: directory, workPath: directory,
    }, undefined, run.id);

    const stored = { ...readyWorktree(project), workPath: join(directory, "run-worktree") };
    runtime.store.updateRun(run.id, { worktree: stored });
    await expect(runtime.readRunDiff(run.id)).resolves.toEqual(diff);
    expect(readDiff).toHaveBeenLastCalledWith(project, stored, undefined, run.id);
  });

  it("supplies a persisted Forge token when scheduling a watcher and opening a reviewed change", async () => {
    const forge = runtime.store.saveForge({
      kind: "gitlab", name: "Team Forge", baseUrl: "https://git.example.test", authMode: "token",
    });
    await runtime.saveForgeToken(forge.id, "test-forge-token");
    const project = saveProject({
      isolation: "direct_lock", baseBranch: "release",
      forge: { forgeId: forge.id, kind: forge.kind, repoPath: "team/release", baseUrl: forge.baseUrl },
    });
    const watcher = runtime.store.saveLoop({
      projectId: project.id, name: "Issue watcher", prompt: "Check release issues", runKind: "audit",
      triggerKind: "watcher", watcher: { kind: "forge_issues", labels: ["release"] },
    });
    const listIssues = vi.spyOn(runtime.forge, "listIssues").mockResolvedValue([]);
    await expect(runtime.scheduler.runNow(watcher.id)).resolves.toMatchObject({ ok: true, triggeredRunIds: [] });
    expect(listIssues).toHaveBeenCalledWith(forge, "team/release", {
      token: "test-forge-token", state: "open", labels: ["release"],
    });

    const [run] = runtime.dispatchKanbanTasks(project.id, [boardTask]);
    const runId = run!.id;
    const worktree = readyWorktree(project);
    runtime.store.updateRun(runId, { state: "inbox_ready", worktree, unread: true });
    const dirty = vi.spyOn(runtime.worktrees, "hasUncommittedChanges").mockResolvedValue(true);
    const commit = vi.spyOn(runtime.worktrees, "commit").mockResolvedValue({ commitSha: "acbd1234" });
    const push = vi.spyOn(runtime.worktrees, "pushBranch").mockResolvedValue({ branch: "moshi/audit" });
    const url = "https://git.example.test/team/release/-/merge_requests/2";
    const create = vi.spyOn(runtime.forge, "createPullRequest").mockResolvedValue({ url, number: 2, title: boardTask.title });
    await expect(runtime.engine.ship({ runId, action: "create_pr", prBody: "Release checks reviewed" }))
      .resolves.toMatchObject({ ok: true, url, commitSha: "acbd1234" });
    expect(dirty).toHaveBeenCalledWith(project, worktree);
    expect(commit).toHaveBeenCalledWith(project, worktree, `autopilot: ${boardTask.title}`);
    expect(push).toHaveBeenCalledWith(project, worktree);
    expect(create).toHaveBeenCalledWith(forge, "team/release", {
      sourceBranch: "moshi/audit", targetBranch: "release", title: boardTask.title,
      body: "Release checks reviewed", cwd: directory, token: "test-forge-token",
    });
    expect(runtime.store.getRun(runId)).toMatchObject({ state: "pr_opened", shipUrl: url, unread: false });
    expect(options.completeTask).toHaveBeenCalledWith(boardTask.id);
  });

  it("maps remote architectures, detects native binaries, and splits aligned base64 chunks", () => {
    expect(mapRemoteCliTarget("Linux", "x86_64")).toBe("linux-x64");
    expect(mapRemoteCliTarget("Linux", "aarch64")).toBe("linux-arm64");
    expect(mapRemoteCliTarget("Darwin", "arm64")).toBe("darwin-arm64");
    expect(mapRemoteCliTarget("Darwin", "x86_64")).toBe("darwin-x64");
    expect(mapRemoteCliTarget("FreeBSD", "x86_64")).toBeUndefined();

    expect(isNativeCliBinary(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]))).toBe(true);
    expect(isNativeCliBinary(Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x07, 0x00]))).toBe(true);
    expect(isNativeCliBinary(Buffer.from("#!/usr/bin/env node\nconsole.log('hi');\n"))).toBe(false);

    expect(splitBase64Chunks("ABCDEFGH1234", 7)).toEqual(["ABCD", "EFGH", "1234"]);
    expect(splitBase64Chunks("ABCDEFGH", 8)).toEqual(["ABCDEFGH"]);
  });

  it("transfers arch-matched static elo binary in base64 chunks with SHA-256 verification and skips unchanged re-uploads", async () => {
    const binDir = join(directory, "elo-bins");
    await mkdir(binDir, { recursive: true });
    // Binary payload with ELF magic, NUL bytes, and invalid UTF-8 sequences.
    const binaryPayload = Buffer.concat([
      Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]),
      Buffer.from([0xff, 0xfe, 0x00, 0x80, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0x00, 0x01, 0x02, 0x03]),
      Buffer.from("elo-static-fixture-payload"),
    ]);
    const expectedSha = createHash("sha256").update(binaryPayload).digest("hex");
    const x64Binary = join(binDir, "elo-linux-x64");
    await writeFile(x64Binary, binaryPayload);

    const fakeRemoteHome = join(directory, "remote-home");
    await mkdir(fakeRemoteHome, { recursive: true });

    await runtime.stop();
    runtime = new AutopilotRuntime({
      ...options,
      remoteCliBinDir: binDir,
      remoteCliChunkBytes: 24,
    });

    const project = saveProject({ location: { kind: "ssh", hostId: host.id }, path: "/srv/project" });
    const sshCalls: { argv: readonly string[]; stdin?: string }[] = [];
    sshRun.mockImplementation(async (_h, argv, runOpts) => {
      if (argv.at(-1) === "--version") {
        return { stdout: "codex-cli 1.0.0", stderr: "", exitCode: 0 };
      }
      sshCalls.push({ argv, stdin: runOpts?.stdin });
      // Execute the generated bash script against fakeRemoteHome, spoofing Linux x86_64 on the probe.
      const script = argv[2]!;
      const rewritten = script.includes("OS=%s")
        ? script.replace("$(uname -s 2>/dev/null)", "Linux").replace("$(uname -m 2>/dev/null)", "x86_64")
        : script;
      const exec = spawnSync("bash", ["-lc", rewritten], {
        input: runOpts?.stdin,
        encoding: "utf8",
        env: { ...process.env, HOME: fakeRemoteHome },
      });
      return { stdout: exec.stdout, stderr: exec.stderr, exitCode: exec.status ?? 1 };
    });

    await runtime.start();
    const run = enqueue(project);
    await waitForState(run.id, "silent_done");

    const installedPath = join(fakeRemoteHome, ".moshi", "bin", "elo");
    expect(existsSync(installedPath)).toBe(true);
    const installedBytes = await readFile(installedPath);
    expect(installedBytes.equals(binaryPayload)).toBe(true);
    expect(createHash("sha256").update(installedBytes).digest("hex")).toBe(expectedSha);
    // 1 probe + multiple base64 chunks (stdin only, never interpolated raw binary).
    expect(sshCalls.length).toBeGreaterThanOrEqual(3);
    expect(sshCalls[0]!.stdin).toBeUndefined();
    const joinedBase64 = sshCalls.slice(1).map((c) => c.stdin ?? "").join("");
    expect(Buffer.from(joinedBase64, "base64").equals(binaryPayload)).toBe(true);
    expect(agentRun.mock.calls[0]?.[0].extraEnv?.MOSHI_CLI_COMMAND).toBe(installedPath);

    // A fresh runtime session against the same remote host detects matching SHA-256 and skips upload.
    await runtime.stop();
    sshCalls.length = 0;
    runtime = new AutopilotRuntime({
      ...options,
      remoteCliBinDir: binDir,
      remoteCliChunkBytes: 24,
    });
    await runtime.start();
    const run2 = enqueue(project);
    await waitForState(run2.id, "silent_done");
    expect(sshCalls).toHaveLength(1);
    expect(agentRun.mock.calls[1]?.[0].extraEnv?.MOSHI_CLI_COMMAND).toBe(installedPath);
  });

  it("fails on remote SHA-256 verification mismatch and falls back to legacy JS when remote arch is unbundled", async () => {
    const binDir = join(directory, "elo-bins-partial");
    await mkdir(binDir, { recursive: true });
    const binaryPayload = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x00, 0xff]);
    await writeFile(join(binDir, "elo-linux-x64"), binaryPayload);
    await writeFile(options.cliPath, "console.log('legacy-js');\n");

    await runtime.stop();
    runtime = new AutopilotRuntime({ ...options, remoteCliBinDir: binDir });
    const project = saveProject({ location: { kind: "ssh", hostId: host.id }, path: "/srv/project" });

    // Case 1: SHA-256 mismatch on linux-x64 fails cleanly.
    sshRun.mockImplementation(async (_h, argv) => {
      if (argv.at(-1) === "--version") return { stdout: "codex-cli 1.0.0", stderr: "", exitCode: 0 };
      if (argv[2]!.includes("OS=%s")) {
        return { stdout: "OS=Linux\nARCH=x86_64\nBIN=/home/dev/.moshi/bin/elo\nSHA256=\n", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "sha256 mismatch: expected aaa got bbb\n", exitCode: 1 };
    });
    await runtime.start();
    const mismatchRun = enqueue(project);
    await waitForState(mismatchRun.id, "failed");
    expect(runtime.store.getRun(mismatchRun.id)?.failure).toContain("sha256 mismatch");

    // Case 2: Unbundled linux-arm64 falls back to legacy JS moshi-cli.js.
    sshRun.mockImplementation(async (_h, argv) => {
      if (argv.at(-1) === "--version") return { stdout: "codex-cli 1.0.0", stderr: "", exitCode: 0 };
      if (argv[2]!.includes("OS=%s")) {
        return { stdout: "OS=Linux\nARCH=aarch64\nBIN=/home/dev/.moshi/bin/elo\nSHA256=\n", stderr: "", exitCode: 0 };
      }
      expect(argv[2]).toContain("moshi.mjs");
      return { stdout: "/home/dev/.moshi/bin/moshi\n", stderr: "", exitCode: 0 };
    });
    const fallbackRun = enqueue(project);
    await waitForState(fallbackRun.id, "silent_done");
    expect(agentRun.mock.calls[0]?.[0].extraEnv?.MOSHI_CLI_COMMAND).toBe("/home/dev/.moshi/bin/moshi");
  });

  it("launches a native local cliPath directly without Electron/Node wrapper", async () => {
    const nativeCli = join(directory, "elo");
    await writeFile(nativeCli, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]));
    await runtime.stop();
    runtime = new AutopilotRuntime({ ...options, cliPath: nativeCli });
    const snapshot = await runtime.snapshot();
    expect(snapshot.cliPath).toBeTruthy();
    const body = await readFile(snapshot.cliPath!, "utf8");
    expect(body).toContain(`exec '${nativeCli}' "$@"`);
    expect(body).not.toContain("ELECTRON_RUN_AS_NODE");
  });
});
