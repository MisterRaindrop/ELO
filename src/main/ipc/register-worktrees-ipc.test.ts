import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { worktreeChannels, type WorktreeRepoSettings, type WorktreeSettingsSaveResult } from "../../shared/worktrees";
import { WorktreeSettingsStore } from "../worktrees/worktree-settings-store";
import { registerWorktreesIpc } from "./register-worktrees-ipc";

let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "moshi-worktrees-ipc-")); });
afterEach(async () => rm(directory, { recursive: true, force: true }));

describe("registerWorktreesIpc settings", () => {
  it("refuses a save from a dialog loaded while the host reached another machine, and hands back the current one", async () => {
    const handlers = new Map<string, (event: never, value: unknown) => unknown>();
    const host: HostRecord = {
      id: "h1", displayName: "dev", address: "10.0.0.5", sshPort: 22, username: "dev", authKind: "ssh-agent", preferredTransport: "ssh",
      createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z",
    };
    let current = host;
    registerWorktreesIpc((channel, listener) => { handlers.set(channel, listener as never); }, {
      settings: new WorktreeSettingsStore({ dataDirectory: directory }),
      host: async () => current,
    });
    const get = (value: unknown) => handlers.get(worktreeChannels.settingsGet)!(undefined as never, value) as Promise<WorktreeRepoSettings>;
    const save = (value: unknown) => handlers.get(worktreeChannels.settingsSave)!(undefined as never, value) as Promise<WorktreeSettingsSaveResult>;
    // Saved for machine A.
    const forA = await get({ hostId: "h1", repo: "/srv/app" });
    expect(await save({ hostId: "h1", repo: "/srv/app", machine: forA.machine, setupScript: "make" })).toMatchObject({ ok: true });
    // A dialog opens for A; meanwhile the host is edited to reach machine B; the dialog saves.
    const loaded = await get({ hostId: "h1", repo: "/srv/app" });
    current = { ...host, address: "10.0.0.9" };
    const refused = await save({ hostId: "h1", repo: "/srv/app", machine: loaded.machine, setupScript: "make" });
    expect(refused).toMatchObject({ ok: false, machineChanged: true, settings: { setupScript: "make", needsConfirmation: true } });
    expect(refused.settings.machine).not.toBe(loaded.machine);
    // Still not confirmed for B; a save without the token is refused the same way.
    expect(await get({ hostId: "h1", repo: "/srv/app" })).toMatchObject({ needsConfirmation: true });
    expect(await save({ hostId: "h1", repo: "/srv/app", setupScript: "make" })).toMatchObject({ ok: false, machineChanged: true });
    // Confirmed from what the dialog shows for B now.
    expect(await save({ hostId: "h1", repo: "/srv/app", machine: refused.settings.machine, setupScript: "make" })).toMatchObject({ ok: true, settings: { setupScript: "make" } });
    expect(await get({ hostId: "h1", repo: "/srv/app" })).not.toHaveProperty("needsConfirmation");
  });

  it("propagates resolveMainCheckout failures from settingsGet instead of returning undefined", async () => {
    const handlers = new Map<string, (event: never, value: unknown) => unknown>();
    const host: HostRecord = {
      id: "h1", displayName: "dev", address: "10.0.0.5", sshPort: 22, username: "dev", authKind: "ssh-agent", preferredTransport: "ssh",
      createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z",
    };
    registerWorktreesIpc((channel, listener) => { handlers.set(channel, listener as never); }, {
      settings: new WorktreeSettingsStore({ dataDirectory: directory }),
      runner: {
        run: async () => ({ exitCode: 128, stdout: "", stderr: "ssh timeout" }),
      },
      host: async () => host,
    });
    const get = (value: unknown) => handlers.get(worktreeChannels.settingsGet)!(undefined as never, value) as Promise<WorktreeRepoSettings | undefined>;
    await expect(get({ hostId: "h1", directory: "/srv/app" })).rejects.toThrow("查询仓库失败");
  });
});
