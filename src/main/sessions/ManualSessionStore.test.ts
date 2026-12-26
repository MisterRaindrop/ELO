import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HostRecord } from "../../shared/contracts";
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
    await fs.rm(dataDirectory, { recursive: true, force: true });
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
