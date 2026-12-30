import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostRecord, SessionRecord } from "../../shared/contracts";
import { ManualSessionStore } from "./ManualSessionStore";

const host: HostRecord = {
  id: "host-1",
  displayName: "Devbox",
  address: "server.test",
  sshPort: 22,
  username: "dev",
  authKind: "ssh-agent",
  preferredTransport: "mosh",
  createdAt: "2026-09-08T00:00:00.000Z",
  updatedAt: "2026-09-08T00:00:00.000Z",
};

describe("ManualSessionStore", () => {
  let dataDirectory: string;

  beforeEach(async () => {
    dataDirectory = await fs.mkdtemp(path.join(tmpdir(), "moshi-connections-"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(dataDirectory, { recursive: true, force: true });
  });

  describe("cloud metadata", () => {
    const codex = {
      provider: "codex", envId: "asenvcfg_1", threadId: "t-42",
      projectId: "cp_owner-app_1234abcd", projectName: "App 项目", repo: "Owner/App",
    } as const;
    const agy = {
      provider: "agy", requestedProject: "项目 A", confirmedProject: "app-42", conversationId: "c-42",
      projectId: "cp_owner-docs_5678abcd", projectName: "Docs", repo: "Owner/Docs",
    } as const;
    const target = { kind: "tmux", hostId: host.id, name: "work", tmuxTarget: "work" } as const;
    const connection = (id: string) => ({
      id, provider: "tmux", hostId: host.id, displayName: id, remoteSessionId: id, agentType: "codex",
    });

    it("keeps both providers' project metadata in a private sidecar across legacy rewrites and restarts", async () => {
      const store = new ManualSessionStore({ dataDirectory });
      const rename = vi.spyOn(fs, "rename");
      const tmux = await store.create(host, { ...target, agentType: "codex", cloud: codex, accountId: "work-1" });
      const daemon = await store.create(host, {
        ...target, kind: "moshi", agentType: "antigravity", cloud: agy, accountId: "system",
      });
      expect(tmux).toMatchObject({ cloud: codex, accountId: "work-1" });
      expect(daemon).toMatchObject({ cloud: agy, accountId: "system" });
      expect(store.cloudFilePath).toBe(path.join(dataDirectory, "connections-cloud.json"));
      const writeOrder = [store.cloudFilePath, store.daemonFilePath, store.filePath];
      expect(rename.mock.calls.map(([, dest]) => dest)).toEqual([...writeOrder, ...writeOrder]);
      if (process.platform !== "win32") expect((await fs.stat(store.cloudFilePath)).mode & 0o777).toBe(0o600);
      expect(JSON.parse(await fs.readFile(store.cloudFilePath, "utf8"))).toEqual({
        version: 1,
        metadata: {
          [tmux.id]: { cloud: codex, accountId: "work-1" },
          [daemon.id]: { cloud: agy, accountId: "system" },
        },
      });
      for (const file of [store.filePath, store.daemonFilePath]) {
        const saved = JSON.parse(await fs.readFile(file, "utf8")) as { sessions: SessionRecord[] };
        expect(saved.sessions).toHaveLength(1);
        const [session] = saved.sessions;
        expect(session).not.toHaveProperty("cloud");
        expect(session).not.toHaveProperty("accountId");
        const { id, provider, hostId, remoteSessionId, displayName, tmuxPane, agentType, createdAt } = session;
        saved.sessions = [{ id, provider, hostId, remoteSessionId, displayName, tmuxPane, agentType, createdAt, runtimeState: "ready" }];
        await fs.writeFile(file, JSON.stringify(saved));
      }
      const reopened = new ManualSessionStore({ dataDirectory });
      await expect(reopened.list()).resolves.toStrictEqual([tmux, daemon]);
      await expect(reopened.create(host, target)).resolves.toStrictEqual(tmux);
      await expect(reopened.create(host, { ...target, kind: "moshi" })).resolves.toStrictEqual(daemon);
      await expect(new ManualSessionStore({ dataDirectory }).list()).resolves.toStrictEqual([tmux, daemon]);
    });

    it("preserves older projectless references and project IDs without a name or repo", async () => {
      const store = new ManualSessionStore({ dataDirectory });
      const legacy = { provider: "codex", envId: "asenvcfg_1", threadId: "t-42" } as const;
      const idOnly = { provider: "agy", projectId: agy.projectId, requestedProject: "项目 A" } as const;
      await store.create(host, { ...target, agentType: "codex", cloud: legacy });
      await store.create(host, { ...target, kind: "moshi", agentType: "antigravity", cloud: idOnly });
      const reloaded = await new ManualSessionStore({ dataDirectory }).list();
      expect(reloaded.map((session) => session.cloud)).toStrictEqual([legacy, idOnly]);
    });

    it("isolates the project snapshot from mutations to the input and every returned cloud reference", async () => {
      const store = new ManualSessionStore({ dataDirectory });
      const cloud = { ...codex };
      const pending = store.create(host, { ...target, agentType: "codex", cloud });
      Object.assign(cloud, { envId: "input-edited", projectId: "cp_input", projectName: "Other", repo: "o/r" });
      const created = await pending;
      expect(created.cloud).toStrictEqual(codex);
      Object.assign(created.cloud!, { envId: "create-edited", projectId: "cp_created" });
      const [listed] = await store.list();
      expect(listed.cloud).toStrictEqual(codex);
      Object.assign(listed.cloud!, { envId: "list-edited", projectName: "List edit" });
      const reselected = await store.create(host, target);
      expect(reselected.cloud).toStrictEqual(codex);
      Object.assign(reselected.cloud!, { envId: "reselect-edited", repo: "o/edited" });
      expect((await store.list())[0].cloud).toStrictEqual(codex);
      expect((await new ManualSessionStore({ dataDirectory }).list())[0].cloud).toStrictEqual(codex);
    });

    it.each([
      { projectId: "bad/id" }, { projectName: "bad\nname" }, { repo: "owner/.." },
    ])("persists only an unknown cloud marker for invalid launch metadata %j", async (invalid) => {
      const store = new ManualSessionStore({ dataDirectory });
      const created = await store.create(host, {
        ...target, kind: "moshi", agentType: "antigravity", cloud: { ...agy, ...invalid },
      });
      expect(created.cloud).toStrictEqual({ provider: "unknown" });
      expect(JSON.parse(await fs.readFile(store.cloudFilePath, "utf8")).metadata[created.id]).toStrictEqual({
        cloud: { provider: "unknown" },
      });
      await expect(new ManualSessionStore({ dataDirectory }).list()).resolves.toStrictEqual([created]);
    });

    it.each(["tmux", "moshi"] as const)("upgrades a reused %s target and keeps it cloud-only on reattach", async (kind) => {
      const store = new ManualSessionStore({ dataDirectory });
      const input = { ...target, kind };
      const first = await store.create(host, { ...input, agentType: "claude" });
      const upgraded = await store.create(host, { ...input, agentType: "codex", cloud: codex, accountId: "work" });
      expect(upgraded).toMatchObject({ id: first.id, agentType: "codex", cloud: codex, accountId: "work" });
      await expect(store.create(host, input)).resolves.toEqual(upgraded);
      await expect(new ManualSessionStore({ dataDirectory }).list()).resolves.toEqual([upgraded]);
      const changed = await store.create(host, { ...input, agentType: "antigravity", cloud: agy });
      expect(changed).toMatchObject({ id: first.id, agentType: "antigravity", cloud: agy });
      expect(changed).not.toHaveProperty("accountId");
      await expect(new ManualSessionStore({ dataDirectory }).list()).resolves.toEqual([changed]);
    });

    it("marks mismatched launches unknown and rejects unsafe account IDs before writing", async () => {
      const store = new ManualSessionStore({ dataDirectory });
      for (const accountId of ["", " ", "a\0b", "x\n", "x\tz", "x\u007f", "x".repeat(161)]) {
        await expect(store.create(host, { ...target, accountId })).rejects.toThrow("Invalid account id");
      }
      expect(await fs.readdir(dataDirectory)).toEqual([]);
      const accountId = "x".repeat(160);
      const created = await store.create(host, { ...target, agentType: "gemini", cloud: agy, accountId });
      expect(created).toMatchObject({ cloud: { provider: "unknown" }, accountId });
      await expect(new ManualSessionStore({ dataDirectory }).list()).resolves.toEqual([created]);
    });

    it("migrates inline project metadata from both stores, with sidecar precedence by ID and field", async () => {
      const options = { dataDirectory, fileName: "custom" };
      const store = new ManualSessionStore(options);
      expect(store.cloudFilePath).toBe(path.join(dataDirectory, "custom-cloud.json"));
      await fs.writeFile(store.filePath, JSON.stringify({
        version: 1, sessions: [
          { ...connection("one"), cloud: { provider: "codex" }, accountId: "old" },
          { ...connection("two"), cloud: codex },
          { ...connection("three"), provider: "moshi", agentType: "antigravity" },
        ],
      }));
      await fs.writeFile(store.daemonFilePath, JSON.stringify({
        version: 1, sessions: [
          { ...connection("three"), provider: "moshi", agentType: "antigravity", cloud: agy, accountId: "third" },
        ],
      }));
      await fs.writeFile(store.cloudFilePath, JSON.stringify({
        version: 1, metadata: { one: { cloud: codex, accountId: "new" }, two: { accountId: "second" } },
      }));
      const sessions = await store.list();
      expect(sessions).toMatchObject([
        { id: "one", cloud: codex, accountId: "new" },
        { id: "two", cloud: codex, accountId: "second" },
        { id: "three", cloud: agy, accountId: "third" },
      ]);
      await store.move("three", "one");
      await expect(new ManualSessionStore(options).list()).resolves.toEqual([sessions[2], sessions[0], sessions[1]]);
      expect(JSON.parse(await fs.readFile(store.cloudFilePath, "utf8")).metadata.three).toEqual({
        cloud: agy, accountId: "third",
      });
    });

    it.each(["inline", "sidecar"])("isolates corrupt %s fields without losing any sessions", async (source) => {
      const store = new ManualSessionStore({ dataDirectory });
      const corrupt = [
        null, false, 0, "", "invalid", [], {}, { provider: "future" }, { ...codex, envId: "-x" }, agy,
        { ...codex, projectId: "bad/id" }, { ...codex, projectName: " padded " },
        { ...codex, repo: "bad" }, { ...codex, repo: "../repo" }, { ...codex, repo: "owner/." },
      ];
      const bad = corrupt.map((cloud, index) => ({
        ...connection("bad-" + index), cloud: source === "inline" ? cloud : codex,
      }));
      await fs.writeFile(store.filePath, JSON.stringify({
        version: 1, sessions: [
          ...bad, { ...connection("good"), cloud: codex, accountId: "bad\nid" }, connection("local"),
        ],
      }));
      if (source === "sidecar") {
        const metadata = Object.fromEntries(corrupt.map((cloud, index) => ["bad-" + index, { cloud }]));
        await fs.writeFile(store.cloudFilePath, JSON.stringify({ version: 1, metadata }));
      }
      const sessions = await store.list();
      expect(sessions.map((session) => session.cloud)).toEqual([
        ...bad.map(() => ({ provider: "unknown" })), codex, undefined,
      ]);
      expect(sessions[bad.length]).not.toHaveProperty("accountId");
      await store.move("local");
      await expect(new ManualSessionStore({ dataDirectory }).list()).resolves.toEqual(sessions);
    });

    it("prunes removed IDs and retains account-only metadata for the remaining host", async () => {
      const store = new ManualSessionStore({ dataDirectory });
      const other = { ...host, id: "other" };
      const first = await store.create(host, { ...target, agentType: "codex", cloud: codex });
      const second = await store.create(host, { ...target, kind: "moshi", agentType: "antigravity", cloud: agy });
      const third = await store.create(other, { ...target, hostId: other.id, accountId: "system" });
      const metadata = async () => JSON.parse(await fs.readFile(store.cloudFilePath, "utf8")).metadata;
      expect(await store.remove(first.id)).toBe(true);
      expect(await metadata()).toEqual({ [second.id]: { cloud: agy }, [third.id]: { accountId: "system" } });
      expect(await store.removeHost(host.id)).toBe(1);
      expect(await metadata()).toEqual({ [third.id]: { accountId: "system" } });
      await expect(new ManualSessionStore({ dataDirectory }).list()).resolves.toEqual([third]);
      await store.removeHost(other.id);
      expect(await metadata()).toEqual({});
    });

    it("never publishes a connection when the first sidecar write fails", async () => {
      const store = new ManualSessionStore({ dataDirectory });
      await store.list();
      await fs.mkdir(store.cloudFilePath);
      await expect(store.create(host, { ...target, cloud: codex })).rejects.toThrow();
      expect(await fs.readdir(dataDirectory)).toEqual(["connections-cloud.json"]);
      await expect(store.list()).resolves.toEqual([]);
    });

    it.each(["tmux", "moshi"] as const)("keeps the marker on disk if a %s deletion is interrupted", async (kind) => {
      const store = new ManualSessionStore({ dataDirectory });
      const session = await store.create(host, { ...target, kind, agentType: "codex", cloud: codex, accountId: "work" });
      const failingPath = kind === "moshi" ? store.daemonFilePath : store.filePath;
      const rename = fs.rename;
      const spy = vi.spyOn(fs, "rename").mockImplementation(async (source, dest) => {
        if (dest === failingPath) throw new Error("interrupted");
        await rename(source, dest);
      });
      await expect(store.remove(session.id)).rejects.toThrow("interrupted");
      spy.mockRestore();
      await expect(new ManualSessionStore({ dataDirectory }).list()).resolves.toEqual([session]);
      await expect(store.remove(session.id)).resolves.toBe(true);
      expect(JSON.parse(await fs.readFile(store.cloudFilePath, "utf8")).metadata).toEqual({});
    });

    it("fails closed on an unreadable index and isolates malformed entries after repair", async () => {
      const store = new ManualSessionStore({ dataDirectory });
      await fs.writeFile(store.filePath, JSON.stringify({
        version: 1, sessions: [connection("bad"), { ...connection("future"), agentType: "future-agent" }, connection("ok")],
      }));
      for (const contents of ["{broken", '{"version":1,"metadata":[]}', '{"version":2,"metadata":{}}']) {
        await fs.writeFile(store.cloudFilePath, contents);
        await expect(store.list()).rejects.toThrow();
      }
      await fs.writeFile(store.cloudFilePath, JSON.stringify({
        version: 1, metadata: { bad: false, future: { cloud: codex }, ok: { cloud: codex } },
      }));
      expect((await store.list()).map((session) => session.cloud)).toEqual([
        { provider: "unknown" }, { provider: "unknown" }, codex,
      ]);
    });
  });

  it("remembers the catalog Agent a session was started with, and nothing else under that name", async () => {
    let id = 0;
    const store = new ManualSessionStore({ dataDirectory, createId: () => `m${++id}` });
    await store.create(host, { kind: "tmux", hostId: host.id, name: "app-gemini", tmuxTarget: "app-gemini", agentType: "gemini" });
    await store.create(host, { kind: "moshi", hostId: host.id, name: "app-kimi", tmuxTarget: "app-kimi", agentType: "kimi" });
    await store.create(host, { kind: "tmux", hostId: host.id, name: "odd", tmuxTarget: "odd", agentType: "$(reboot)" });
    const reloaded = await new ManualSessionStore({ dataDirectory }).list();
    expect(reloaded.map((session) => [session.displayName, session.agentType])).toEqual([["app-gemini", "gemini"], ["app-kimi", "kimi"], ["odd", undefined]]);
  });

  it("persists an existing tmux target as a host-scoped connection", async () => {
    const store = new ManualSessionStore({
      dataDirectory,
      createId: () => "manual-1",
    });
    const created = await store.create(host, {
      kind: "tmux",
      hostId: host.id,
      name: "Database",
      tmuxTarget: "%2",
    });

    expect(created).toMatchObject({
      id: "manual:host-1:manual-1",
      provider: "tmux",
      displayName: "Database",
      remoteSessionId: "%2",
      tmuxPane: "%2",
      runtimeState: "ready",
    });
    await expect(new ManualSessionStore({ dataDirectory }).list()).resolves.toEqual([created]);
  });

  it("persists a plain remote shell without a tmux target", async () => {
    const store = new ManualSessionStore({
      dataDirectory,
      createId: () => "shell-1",
    });

    await expect(
      store.create(host, {
        kind: "shell",
        hostId: host.id,
        name: "Maintenance shell",
        cwd: "/root",
      }),
    ).resolves.toMatchObject({
      provider: "shell",
      displayName: "Maintenance shell",
      cwd: "/root",
      runtimeState: "ready",
    });
  });

  it("reuses the durable Hub id when the same tmux target is selected again", async () => {
    let nextId = 0;
    const store = new ManualSessionStore({
      dataDirectory,
      createId: () => `manual-${++nextId}`,
    });
    const input = {
      kind: "tmux" as const,
      hostId: host.id,
      name: "Database",
      tmuxTarget: "8",
    };

    const first = await store.create(host, input);
    const reselected = await store.create(host, input);

    expect(reselected.id).toBe(first.id);
    await expect(store.list()).resolves.toEqual([first]);
  });

  it("removes all Hub-local connections for a deleted host", async () => {
    const store = new ManualSessionStore({
      dataDirectory,
      createId: () => "manual-1",
    });
    await store.create(host, {
      kind: "tmux",
      hostId: host.id,
      name: "Database",
      tmuxTarget: "1",
    });

    await expect(store.removeHost(host.id)).resolves.toBe(1);
    await expect(store.list()).resolves.toEqual([]);
  });

  it("reorders connections within a host and persists the order", async () => {
    let nextId = 0;
    const store = new ManualSessionStore({
      dataDirectory,
      createId: () => `manual-${++nextId}`,
    });
    const zero = await store.create(host, {
      kind: "tmux",
      hostId: host.id,
      name: "0",
      tmuxTarget: "0",
    });
    const one = await store.create(host, {
      kind: "tmux",
      hostId: host.id,
      name: "1",
      tmuxTarget: "1",
    });

    await store.move(one.id, zero.id);

    await expect(store.list()).resolves.toEqual([one, zero]);
    await expect(new ManualSessionStore({ dataDirectory }).list()).resolves.toEqual([one, zero]);
  });

  it("rejects moving a connection across host boundaries", async () => {
    let nextId = 0;
    const store = new ManualSessionStore({
      dataDirectory,
      createId: () => `manual-${++nextId}`,
    });
    const first = await store.create(host, {
      kind: "tmux",
      hostId: host.id,
      name: "0",
      tmuxTarget: "0",
    });
    const otherHost = { ...host, id: "host-2", displayName: "Other" };
    const second = await store.create(otherHost, {
      kind: "tmux",
      hostId: otherHost.id,
      name: "1",
      tmuxTarget: "1",
    });

    await expect(store.move(first.id, second.id)).rejects.toThrow(
      "Connections cannot be moved between hosts",
    );
    await expect(store.list()).resolves.toEqual([first, second]);
  });

  it("keeps a daemon terminal (moshi) connection across a reload, apart from a tmux one of the same name", async () => {
    let nextId = 0;
    const store = new ManualSessionStore({ dataDirectory, createId: () => `manual-${++nextId}` });
    const tmux = await store.create(host, { kind: "tmux", hostId: host.id, name: "work", tmuxTarget: "work" });
    const moshi = await store.create(host, { kind: "moshi", hostId: host.id, name: "work", tmuxTarget: "work" });
    expect(moshi).toMatchObject({ provider: "moshi", remoteSessionId: "work", tmuxPane: "work" });
    expect(moshi.id).not.toBe(tmux.id);
    // Choosing it again reuses the connection.
    await expect(store.create(host, { kind: "moshi", hostId: host.id, name: "work", tmuxTarget: "work" })).resolves.toEqual(moshi);
    await expect(new ManualSessionStore({ dataDirectory }).list()).resolves.toEqual([tmux, moshi]);
  });

  it("reuses a daemon connection by terminal id and keeps a same-name replacement distinct", async () => {
    const store = new ManualSessionStore({ dataDirectory });
    const input = { hostId: host.id, kind: "moshi", name: "work" } as const;
    const legacy = await store.create(host, { ...input, tmuxTarget: "work" });
    const first = await store.create(host, { ...input, tmuxTarget: "d0123456789" });
    const replacement = await store.create(host, { ...input, tmuxTarget: "d012345678a" });
    await expect(store.create(host, { ...input, tmuxTarget: replacement.remoteSessionId })).resolves.toEqual(replacement);
    await expect(store.list()).resolves.toEqual([legacy, first, replacement]);
  });

  it("keeps daemon connections where Moshi before the daemon does not look, in the list's order", async () => {
    let nextId = 0;
    const store = new ManualSessionStore({ dataDirectory, createId: () => `manual-${++nextId}` });
    const tmux = await store.create(host, { kind: "tmux", hostId: host.id, name: "work", tmuxTarget: "work" });
    const moshi = await store.create(host, { kind: "moshi", hostId: host.id, name: "kept", tmuxTarget: "kept" });
    const shell = await store.create(host, { kind: "shell", hostId: host.id, name: "sh" });
    await store.move(moshi.id, tmux.id);
    // Moshi 0.8 (6706c62) reads connections.json strictly: every connection must still parse there.
    const legacy = JSON.parse(await fs.readFile(store.filePath, "utf8")) as unknown;
    expect(parseAsBeforeTheDaemon(legacy).map((session) => session.id)).toEqual([tmux.id, shell.id]);
    // This version reads both files back in the order the list had.
    await expect(new ManualSessionStore({ dataDirectory }).list()).resolves.toEqual([moshi, tmux, shell]);
  });

  it("moves daemon connections an earlier build kept in connections.json to their own file", async () => {
    const moshi = { id: "manual:host-1:m", provider: "moshi", hostId: host.id, remoteSessionId: "kept", tmuxPane: "kept", displayName: "kept", runtimeState: "ready" };
    const tmux = { id: "manual:host-1:t", provider: "tmux", hostId: host.id, remoteSessionId: "work", tmuxPane: "work", displayName: "work", runtimeState: "ready" };
    const store = new ManualSessionStore({ dataDirectory });
    await fs.writeFile(store.filePath, JSON.stringify({ version: 1, sessions: [moshi, tmux] }));
    await expect(store.list()).resolves.toEqual([moshi, tmux]);
    await store.move(tmux.id, moshi.id);
    expect(parseAsBeforeTheDaemon(JSON.parse(await fs.readFile(store.filePath, "utf8"))).map((session) => session.id)).toEqual([tmux.id]);
    await expect(new ManualSessionStore({ dataDirectory }).list()).resolves.toEqual([tmux, moshi]);
  });

  it("requires a target for a daemon terminal connection", async () => {
    const store = new ManualSessionStore({ dataDirectory });
    await expect(store.create(host, { kind: "moshi", hostId: host.id, name: "work" })).rejects.toThrow("Invalid moshi target");
  });

  it("persists and validates worktree origin metadata across reloads", async () => {
    const store = new ManualSessionStore({ dataDirectory });
    const created = await store.create(host, {
      kind: "moshi",
      hostId: host.id,
      name: "wt-claude",
      tmuxTarget: "d123",
      cwd: "/home/dev/.moshi/worktrees/app-1a2b3c4d",
      worktree: {
        repo: "/home/dev/app",
        path: "/home/dev/.moshi/worktrees/app-1a2b3c4d",
        branch: "moshi/1a2b3c4d",
        connectionKey: "dev@example.test:22",
        createdAt: 1_700_000_000_000,
      },
    });
    expect(created.worktree).toEqual({
      repo: "/home/dev/app",
      path: "/home/dev/.moshi/worktrees/app-1a2b3c4d",
      branch: "moshi/1a2b3c4d",
      connectionKey: "dev@example.test:22",
      createdAt: 1_700_000_000_000,
    });
    await expect(new ManualSessionStore({ dataDirectory }).list()).resolves.toEqual([created]);
  });

  it("persists session createdAt across reloads without breaking legacy records", async () => {
    const fixedMs = Date.parse("2026-12-26T02:30:00.000Z");
    const store = new ManualSessionStore({ dataDirectory, createId: () => "fresh", now: () => fixedMs });
    const created = await store.create(host, {
      kind: "moshi",
      hostId: host.id,
      name: "local-agy",
      tmuxTarget: "d9999999999",
    });
    expect(created.createdAt).toBe("2026-12-26T02:30:00.000Z");
    const [reloaded] = await new ManualSessionStore({ dataDirectory }).list();
    expect(reloaded.createdAt).toBe("2026-12-26T02:30:00.000Z");
  });
});

/** connections.json as Moshi before the daemon (6706c62) parsed it: anything else fails the whole file. */
function parseAsBeforeTheDaemon(parsed: unknown): Array<{ id: string; provider: string }> {
  const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
  if (!record(parsed) || parsed.version !== 1 || !Array.isArray(parsed.sessions)) throw new Error("Unsupported or invalid Moshi Hub connection store");
  return parsed.sessions.map((value: unknown) => {
    if (!record(value) || (value.provider !== "tmux" && value.provider !== "shell")) throw new Error("Invalid manual connection");
    for (const field of ["id", "hostId", "remoteSessionId", "displayName"]) {
      if (typeof value[field] !== "string" || !(value[field] as string).trim()) throw new Error("Invalid " + field);
    }
    return { id: value.id as string, provider: value.provider };
  });
}
