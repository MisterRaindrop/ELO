import { describe, expect, it, vi } from "vitest";
import type { CreateSessionInput, HostRecord, SessionRecord } from "../../shared/contracts";
import { createSplitSession, nextSplitName, tmuxNameBase, type SplitBackend, type SplitDependencies } from "./terminal-split";

const host = { id: "h1" } as HostRecord;
const tmuxSession: SessionRecord = { id: "manual:h1:x", provider: "tmux", hostId: "h1", remoteSessionId: "work", tmuxPane: "work", displayName: "work", runtimeState: "ready" };

function dependencies(overrides: Partial<SplitBackend> = {}, existing: SessionRecord[] = []) {
  const created: CreateSessionInput[] = [];
  const tmuxCreated: Array<{ name: string; cwd?: string }> = [];
  const tmux: SplitBackend = {
    id: "tmux",
    sessionName: vi.fn(async () => "work"),
    currentProjectPath: vi.fn(async () => ({ cwd: "/srv/app", projectPath: "/srv/app" })),
    listSessions: vi.fn(async () => [{ name: "work", windows: 1, attachedClients: 1 }, { name: "work-1", windows: 1, attachedClients: 0 }]),
    createSession: vi.fn(async (_host, input) => { tmuxCreated.push({ name: input.name, ...(input.cwd ? { cwd: input.cwd } : {}) }); return { name: input.name, windows: 1, attachedClients: 0 }; }),
    ...overrides,
  };
  const deps: SplitDependencies = {
    backends: { forSession: (session) => session.provider === "tmux" ? tmux : undefined, forHost: () => tmux },
    sessions: {
      list: vi.fn(async () => existing),
      create: vi.fn(async (_host, input) => { created.push(input); return { id: `manual:h1:${input.name}`, provider: input.kind, hostId: "h1", remoteSessionId: input.tmuxTarget ?? "shell:x", displayName: input.name, runtimeState: "ready" } as SessionRecord; }),
    },
  };
  return { deps, created, tmuxCreated };
}

describe("split sessions", () => {
  it("names the new tmux session <name>-<n> after the lowest free number, in the pane's own directory", async () => {
    const { deps, created, tmuxCreated } = dependencies();
    const session = await createSplitSession(deps, host, tmuxSession, "/stale/osc7");
    expect(tmuxCreated).toEqual([{ name: "work-2", cwd: "/srv/app" }]);
    expect(created).toEqual([{ hostId: "h1", kind: "tmux", name: "work-2", tmuxTarget: "work-2", cwd: "/srv/app" }]);
    expect(session.id).toBe("manual:h1:work-2");
  });

  it("skips a name still held by a kept connection whose tmux session has ended", async () => {
    const ended: SessionRecord = { ...tmuxSession, id: "manual:h1:work-2", remoteSessionId: "work-2", tmuxPane: "work-2", displayName: "work-2" };
    const { deps, tmuxCreated } = dependencies({}, [tmuxSession, ended]);
    await createSplitSession(deps, host, tmuxSession, undefined);
    expect(tmuxCreated[0].name).toBe("work-3");
  });

  it("skips a name the other backend keeps on the host", async () => {
    const { deps, tmuxCreated } = dependencies({}, [{
      ...tmuxSession, id: "manual:h1:d", provider: "moshi", displayName: "work-3", remoteSessionId: "d0123456789", tmuxPane: "d0123456789",
    }]);
    deps.backends.listAllSessions = vi.fn(async () => [{ name: "work" }, { name: "work-1" }, { name: "work-2" }]);
    await createSplitSession(deps, host, tmuxSession, undefined);
    expect(tmuxCreated[0].name).toBe("work-4");
  });

  it("falls back to the directory the shell reported when tmux cannot say", async () => {
    const { deps, tmuxCreated } = dependencies({ currentProjectPath: vi.fn(async () => { throw new Error("no pane"); }) });
    await createSplitSession(deps, host, tmuxSession, "/home/me/src");
    expect(tmuxCreated[0].cwd).toBe("/home/me/src");
  });

  it("still opens the pane when that directory is gone", async () => {
    const create = vi.fn()
      .mockRejectedValueOnce(new Error("tmux initial directory does not exist or is not accessible: /gone"))
      .mockResolvedValueOnce({ name: "work-2", windows: 1, attachedClients: 0 });
    const { deps, created } = dependencies({ createSession: create });
    await createSplitSession(deps, host, tmuxSession, undefined);
    expect(created[0]).not.toHaveProperty("cwd");
    expect(create.mock.calls.map(([, input]) => input)).toEqual([
      { hostId: "h1", name: "work-2", cwd: "/srv/app" },
      { hostId: "h1", name: "work-2" },
    ]);
  });

  it("asks the source session's backend for its name and directory, and records the new session as that backend's", async () => {
    const { deps, created } = dependencies();
    const forSession = vi.spyOn(deps.backends, "forSession");
    await createSplitSession(deps, host, { ...tmuxSession, tmuxPane: "%4" }, undefined);
    expect(forSession).toHaveBeenCalled();
    const backend = deps.backends.forHost(host);
    expect(backend.sessionName).toHaveBeenCalledWith(host, "%4");
    expect(backend.currentProjectPath).toHaveBeenCalledWith(host, "%4");
    expect(created[0]).toMatchObject({ kind: "tmux" });
  });

  it("splits a session no backend keeps (ccmux) into a new session of the host's backend", async () => {
    const ccmux: SessionRecord = { ...tmuxSession, provider: "ccmux", displayName: "agents", tmuxPane: "%2" };
    const { deps, created, tmuxCreated } = dependencies();
    await createSplitSession(deps, host, ccmux, "/from/osc7");
    const backend = deps.backends.forHost(host);
    expect(backend.sessionName).not.toHaveBeenCalled();
    expect(tmuxCreated).toEqual([{ name: "agents-1", cwd: "/from/osc7" }]);
    expect(created[0]).toMatchObject({ kind: "tmux", name: "agents-1" });
  });

  it("splits a plain shell into another plain shell in the reported directory", async () => {
    const shell: SessionRecord = { id: "manual:h1:s", provider: "shell", hostId: "h1", remoteSessionId: "shell:s", displayName: "moshi-1", cwd: "/start", runtimeState: "ready" };
    const { deps, created, tmuxCreated } = dependencies({}, [shell, { ...shell, id: "other", displayName: "moshi-1-1" }]);
    await createSplitSession(deps, host, shell, "/now/here");
    expect(tmuxCreated).toEqual([]);
    expect(created).toEqual([{ hostId: "h1", kind: "shell", name: "moshi-1-2", cwd: "/now/here" }]);
  });

  it("keeps names within tmux's rules and length", () => {
    expect(tmuxNameBase("my.project:1")).toBe("my-project-1");
    expect(tmuxNameBase("...")).toBe("moshi");
    const long = "x".repeat(64);
    expect(nextSplitName(long, new Set())).toBe(`${"x".repeat(62)}-1`);
  });
});
