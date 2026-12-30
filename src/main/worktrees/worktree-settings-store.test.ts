import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { machineToken, WorktreeSettingsStore } from "./worktree-settings-store";

let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "moshi-worktree-settings-")); });
afterEach(async () => rm(directory, { recursive: true, force: true }));

const machine = (id: string, extra: Partial<HostRecord> = {}): HostRecord => ({
  id, displayName: id, address: "10.0.0.5", sshPort: 22, username: "dev", authKind: "ssh-agent", preferredTransport: "ssh",
  createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z", ...extra,
});

describe("WorktreeSettingsStore", () => {
  it("keeps each repository's shared directories and setup script by host and main checkout", async () => {
    const store = new WorktreeSettingsStore({ dataDirectory: directory });
    const token = machineToken(machine("h1"));
    expect(token).toMatch(/^[0-9a-f]{16}$/u);
    expect(await store.get(machine("h1"), "/srv/app")).toEqual({ hostId: "h1", repo: "/srv/app", sharedDirectories: [], machine: token });
    expect(await store.save(machine("h1"), "/srv/app", { sharedDirectories: ["./node_modules/", "../escape"], setupScript: "pnpm install\r\n", hostId: "other" }))
      .toEqual({ hostId: "h1", repo: "/srv/app", sharedDirectories: ["node_modules"], setupScript: "pnpm install\n", machine: token });
    await store.save(machine("h2"), "/srv/app", { setupScript: "make" });
    const reread = new WorktreeSettingsStore({ dataDirectory: directory });
    expect(await reread.get(machine("h1"), "/srv/app")).toEqual({ hostId: "h1", repo: "/srv/app", sharedDirectories: ["node_modules"], setupScript: "pnpm install\n", machine: token });
    expect(await reread.get(machine("h2"), "/srv/app")).toMatchObject({ sharedDirectories: [], setupScript: "make" });
    // Emptied settings are forgotten; a deleted host's go.
    await reread.save(machine("h1"), "/srv/app", { sharedDirectories: [], setupScript: " " });
    await reread.removeHost("h2");
    expect(JSON.parse(await readFile(join(directory, "worktree-settings.json"), "utf8"))).toEqual({ version: 1, repos: [] });
  });

  it("asks for confirmation before using settings saved for another machine behind the same host", async () => {
    const store = new WorktreeSettingsStore({ dataDirectory: directory });
    await store.save(machine("h1"), "/srv/app", { sharedDirectories: ["node_modules"], setupScript: "make install" });
    // The same host record now points at another address, port or account: same id, same path.
    for (const changed of [{ address: "10.0.0.9" }, { sshPort: 2222 }, { username: "root" }]) {
      expect(await store.get(machine("h1", changed), "/srv/app")).toEqual({
        hostId: "h1", repo: "/srv/app", sharedDirectories: ["node_modules"], setupScript: "make install", needsConfirmation: true, machine: machineToken(machine("h1", changed)),
      });
    }
    // Only the address's case differs: the same machine.
    expect(await store.get(machine("h1", { address: "10.0.0.5 " }), "/srv/app")).not.toHaveProperty("needsConfirmation");
    // Saved again for the new machine, they apply there (and no longer to the old one).
    await store.save(machine("h1", { address: "10.0.0.9" }), "/srv/app", { sharedDirectories: ["node_modules"], setupScript: "make install" });
    expect(await new WorktreeSettingsStore({ dataDirectory: directory }).get(machine("h1", { address: "10.0.0.9" }), "/srv/app")).not.toHaveProperty("needsConfirmation");
    expect(await store.get(machine("h1"), "/srv/app")).toMatchObject({ needsConfirmation: true });
  });

  it("persists a repository that only overrides launchMode and forgets it once reset to inherit", async () => {
    const store = new WorktreeSettingsStore({ dataDirectory: directory });
    const token = machineToken(machine("h1"));
    expect(await store.save(machine("h1"), "/srv/only-mode", { sharedDirectories: [], launchMode: "worktree" }))
      .toEqual({ hostId: "h1", repo: "/srv/only-mode", sharedDirectories: [], launchMode: "worktree", machine: token });
    const reread = new WorktreeSettingsStore({ dataDirectory: directory });
    expect(await reread.get(machine("h1"), "/srv/only-mode"))
      .toEqual({ hostId: "h1", repo: "/srv/only-mode", sharedDirectories: [], launchMode: "worktree", machine: token });

    await reread.save(machine("h1"), "/srv/only-mode", { sharedDirectories: [], launchMode: "direct" });
    expect(await new WorktreeSettingsStore({ dataDirectory: directory }).get(machine("h1"), "/srv/only-mode"))
      .toEqual({ hostId: "h1", repo: "/srv/only-mode", sharedDirectories: [], launchMode: "direct", machine: token });

    // Resetting launchMode back to inherit with no shared directories or setup script forgets the entry.
    await reread.save(machine("h1"), "/srv/only-mode", { sharedDirectories: [], launchMode: "inherit" });
    expect(JSON.parse(await readFile(join(directory, "worktree-settings.json"), "utf8"))).toEqual({ version: 1, repos: [] });
  });

  it("persists disableAutoSharedDefaults on its own and forgets it once re-enabled", async () => {
    const store = new WorktreeSettingsStore({ dataDirectory: directory });
    const token = machineToken(machine("h1"));
    expect(await store.save(machine("h1"), "/srv/no-auto", { sharedDirectories: [], disableAutoSharedDefaults: true }))
      .toEqual({ hostId: "h1", repo: "/srv/no-auto", sharedDirectories: [], disableAutoSharedDefaults: true, machine: token });
    const reread = new WorktreeSettingsStore({ dataDirectory: directory });
    expect(await reread.get(machine("h1"), "/srv/no-auto"))
      .toEqual({ hostId: "h1", repo: "/srv/no-auto", sharedDirectories: [], disableAutoSharedDefaults: true, machine: token });

    await reread.save(machine("h1"), "/srv/no-auto", { sharedDirectories: [] });
    expect(JSON.parse(await readFile(join(directory, "worktree-settings.json"), "utf8"))).toEqual({ version: 1, repos: [] });
  });

  it("refuses a script past the limit, and sets a damaged file aside", async () => {
    const store = new WorktreeSettingsStore({ dataDirectory: directory });
    await expect(store.save(machine("h"), "/r", { setupScript: "x".repeat(70_000) })).rejects.toThrow("太长");
    await writeFile(join(directory, "worktree-settings.json"), "{broken");
    expect(await new WorktreeSettingsStore({ dataDirectory: directory }).get(machine("h"), "/r")).toEqual({ hostId: "h", repo: "/r", sharedDirectories: [], machine: machineToken(machine("h")) });
    expect(await readFile(join(directory, "worktree-settings.json.damaged"), "utf8")).toBe("{broken");
  });
});
