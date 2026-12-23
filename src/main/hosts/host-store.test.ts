import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import type { HostRecord } from "../../shared/contracts";
import { HostStore, HostStoreError } from "./host-store";

const host: HostRecord = {
  id: "host-1",
  displayName: "Build server",
  address: "100.64.0.10",
  sshPort: 22,
  username: "developer",
  authKind: "private-key",
  authRef: "moshi-hub:host-1:key-passphrase",
  privateKeyPath: "/Users/me/.ssh/id_ed25519",
  preferredTransport: "mosh",
  createdAt: "2026-09-08T00:00:00.000Z",
  updatedAt: "2026-09-08T00:00:00.000Z",
};

describe("HostStore", () => {
  it("atomically persists and restores non-sensitive host records", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-host-store-"));
    const filePath = join(directory, "hosts.json");
    const store = new HostStore(filePath);

    await store.save({
      ...host,
      // Runtime callers may accidentally carry extra properties. The store
      // writes an allowlist rather than serializing the input object directly.
      password: "must-not-be-saved",
    } as HostRecord);

    expect(await store.list()).toEqual([host]);
    expect(await readFile(filePath, "utf8")).not.toContain("must-not-be-saved");
  });

  it("serializes concurrent mutations without losing hosts", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-host-store-"));
    const store = new HostStore(join(directory, "hosts.json"));

    await Promise.all([
      store.save(host),
      store.save({
        ...host,
        id: "host-2",
        displayName: "Second",
        address: "100.64.0.11",
      }),
    ]);

    expect((await store.list()).map(({ id }) => id).sort()).toEqual([
      "host-1",
      "host-2",
    ]);
  });

  it("deduplicates repeated saves and existing records for one SSH target", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-host-store-"));
    const filePath = join(directory, "hosts.json");
    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        hosts: [
          host,
          { ...host, id: "duplicate-1", displayName: "Repeated click" },
          { ...host, id: "duplicate-2", displayName: "Repeated click again" },
        ],
      }),
      "utf8",
    );
    const store = new HostStore(filePath);

    await expect(store.list()).resolves.toEqual([host]);
    const saved = await store.save({
      ...host,
      id: "new-submit-id",
      displayName: "Updated server",
      updatedAt: "2026-09-08T01:00:00.000Z",
    });

    expect(saved.id).toBe(host.id);
    await expect(store.list()).resolves.toEqual([
      {
        ...host,
        displayName: "Updated server",
        updatedAt: "2026-09-08T01:00:00.000Z",
      },
    ]);
  });

  it("keeps an edited host in its existing position", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-host-store-"));
    const store = new HostStore(join(directory, "hosts.json"));
    const second = {
      ...host,
      id: "host-2",
      displayName: "Second",
      address: "100.64.0.11",
    };
    await store.save(host);
    await store.save(second);

    await store.save({ ...host, displayName: "Updated first" });

    expect((await store.list()).map(({ id }) => id)).toEqual([host.id, second.id]);
  });

  it("rejects editing a host onto another saved SSH target", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-host-store-"));
    const store = new HostStore(join(directory, "hosts.json"));
    const second = {
      ...host,
      id: "host-2",
      displayName: "Second",
      address: "100.64.0.11",
    };
    await store.save(host);
    await store.save(second);

    await expect(store.save({
      ...second,
      address: host.address,
    })).rejects.toThrow("Another host already uses this SSH target");
    expect((await store.list()).map(({ id }) => id)).toEqual([host.id, second.id]);
  });

  it("persists host order when an entire host group is moved", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-host-store-"));
    const filePath = join(directory, "hosts.json");
    const store = new HostStore(filePath);
    const second = {
      ...host,
      id: "host-2",
      displayName: "Second",
      address: "100.64.0.11",
    };
    const third = {
      ...host,
      id: "host-3",
      displayName: "Third",
      address: "100.64.0.12",
    };
    await store.save(host);
    await store.save(second);
    await store.save(third);

    await store.move(third.id, host.id);
    await store.move(host.id);

    const restored = new HostStore(filePath);
    expect((await restored.list()).map(({ id }) => id)).toEqual([
      third.id,
      second.id,
      host.id,
    ]);
  });

  it("persists a manual auto-connect preference across restarts", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-host-store-"));
    const filePath = join(directory, "hosts.json");
    const store = new HostStore(filePath);
    await store.save(host);

    await expect(store.setAutoConnect(host.id, false)).resolves.toMatchObject({
      id: host.id,
      autoConnect: false,
    });

    const restored = await new HostStore(filePath).list();
    expect(restored[0]).toMatchObject({ id: host.id, autoConnect: false });
    await new HostStore(filePath).setAutoConnect(host.id, true);
    await expect(new HostStore(filePath).list()).resolves.toEqual([
      expect.objectContaining({ id: host.id, autoConnect: true }),
    ]);
  });

  it("keeps a session keeper choice, reads old records without one, and rejects unknown keepers", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-host-store-"));
    const filePath = join(directory, "hosts.json");
    const store = new HostStore(filePath);
    await store.save(host);
    expect((await new HostStore(filePath).list())[0]).not.toHaveProperty("sessionKeeper");
    await store.save({ ...host, sessionKeeper: "tmux" });
    expect((await new HostStore(filePath).list())[0]).toMatchObject({ sessionKeeper: "tmux" });
    await expect(store.save({ ...host, sessionKeeper: "screen" as never })).rejects.toThrow("sessionKeeper");
  });

  it("rejects moving a host relative to a missing target", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-host-store-"));
    const store = new HostStore(join(directory, "hosts.json"));
    await store.save(host);

    await expect(store.move(host.id, "missing")).rejects.toThrow("Target host not found");
    await expect(store.move("missing")).rejects.toThrow("Host not found");
  });

  it("rejects corrupted files instead of silently discarding configuration", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-host-store-"));
    const filePath = join(directory, "hosts.json");
    await mkdir(directory, { recursive: true });
    await writeFile(filePath, "not json", "utf8");

    await expect(new HostStore(filePath).list()).rejects.toBeInstanceOf(
      HostStoreError,
    );
  });

  it("removes an existing host and reports missing ids", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-host-store-"));
    const store = new HostStore(join(directory, "hosts.json"));
    await store.save(host);

    await expect(store.remove("missing")).resolves.toBe(false);
    await expect(store.remove(host.id)).resolves.toBe(true);
    await expect(store.list()).resolves.toEqual([]);
  });
});
