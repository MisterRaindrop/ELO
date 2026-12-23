import { describe, expect, it, vi } from "vitest";
import { ACTIVITY_REDACTED } from "../../shared/activity";
import {
  createMobileRuntimeControlsHandlers,
  type MobileRuntimeControlsDependencies,
  type MobileRuntimeControlsSnapshot,
} from "./mobile-runtime-controls";

const vm = { id: "vm_01.dev", name: "Dev VM", provider: "Fly.io", status: "stopped", worktreePath: "worktrees/dev" };
const initialSnapshot: MobileRuntimeControlsSnapshot = {
  autoFailoverOnUsageLimit: false,
  hibernationEnabled: false,
  hibernationIdleMinutes: 30,
  cloudVmAvailable: true,
  cloudVms: [vm],
};
const privateError = new Error("API_KEY=private-value at /Users/private/.moshi/state.json\n    at fail (internal.ts:52:4)");

function fixture() {
  let autoFailover = false;
  let policy = { enabled: false, idleMinutes: 30 };
  const deps = {
    providerAccounts: {
      isAutoFailoverOnUsageLimitEnabled: vi.fn(async () => autoFailover),
      updatePreferences: vi.fn(async (patch: { autoFailoverOnUsageLimit: boolean }) => {
        autoFailover = patch.autoFailoverOnUsageLimit;
        return { providerProfileDir: "/Users/private/.moshi/account", auth: "private-value" };
      }),
    },
    getHibernationPolicy: vi.fn(async () => policy),
    saveHibernationPolicy: vi.fn(async (patch: Parameters<MobileRuntimeControlsDependencies["saveHibernationPolicy"]>[0]) => {
      policy = { ...policy, ...patch };
    }),
    getCloudVms: vi.fn<MobileRuntimeControlsDependencies["getCloudVms"]>().mockResolvedValue([vm]),
    performCloudVmAction: vi.fn<MobileRuntimeControlsDependencies["performCloudVmAction"]>()
      .mockResolvedValue({ ok: true, status: "running", message: null }),
    getProviderSecrets: vi.fn(async () => ["private-provider-value"]),
  };
  return { deps, handlers: createMobileRuntimeControlsHandlers(deps) };
}

describe("mobile runtime controls snapshot", () => {
  it("returns only the public fields from current dependencies", async () => {
    const { deps, handlers } = fixture();
    const rawVm = { ...vm, credentials: "private-value", connectionInfo: { token: "private-value" } };
    deps.getCloudVms.mockResolvedValueOnce([rawVm]);
    expect(await handlers.get()).toStrictEqual(initialSnapshot);

    deps.getCloudVms.mockResolvedValueOnce([]);
    expect(await handlers.get()).toStrictEqual({ ...initialSnapshot, cloudVms: [] });
    deps.getCloudVms.mockResolvedValueOnce(null);
    expect(await handlers.get()).toStrictEqual({ ...initialSnapshot, cloudVmAvailable: false, cloudVms: [] });
    deps.getCloudVms.mockRejectedValueOnce(privateError);
    expect(await handlers.get()).toStrictEqual({ ...initialSnapshot, cloudVmAvailable: false, cloudVms: [] });
  });

  it("hides credentials, invalid IDs, private paths, and diagnostics", async () => {
    const { deps, handlers } = fixture();
    deps.getCloudVms.mockResolvedValueOnce([
      { ...vm, name: "VM private-provider-value", provider: "https://user:pass@cloud.example", status: privateError.message, worktreePath: "/Users/private/worktree" },
      { ...vm, id: "windows", worktreePath: "C:\\Users\\private\\worktree" },
      { ...vm, id: "escaped", worktreePath: "worktrees/../private" },
      { ...vm, id: "encoded", worktreePath: "%2FUsers%2Fprivate", name: "VM %2FUsers%2Fprivate" },
      { ...vm, id: "relative", worktreePath: "worktrees/private-provider-value" },
      { ...vm, id: "vm/../private" },
      { ...vm, id: "sk-12345678901234567890" },
      { ...vm, id: "private-provider-value" },
    ]);

    expect((await handlers.get()).cloudVms).toStrictEqual([
      { ...vm, name: ACTIVITY_REDACTED, provider: ACTIVITY_REDACTED, status: ACTIVITY_REDACTED, worktreePath: null },
      { ...vm, id: "windows", worktreePath: null },
      { ...vm, id: "escaped", worktreePath: null },
      { ...vm, id: "encoded", worktreePath: null, name: ACTIVITY_REDACTED },
      { ...vm, id: "relative", worktreePath: null },
    ]);
  });

  it("uses a public error when settings or the credential lookup fails", async () => {
    const { deps, handlers } = fixture();
    deps.getHibernationPolicy.mockRejectedValueOnce(privateError);
    await expect(handlers.get()).rejects.toThrow(/^Could not read runtime controls on the Mac\.$/u);
    deps.getProviderSecrets.mockRejectedValueOnce(privateError);
    await expect(handlers.get()).rejects.toThrow(/^Could not read runtime controls on the Mac\.$/u);
  });
});

describe("mobile account failover and hibernation", () => {
  it("updates only the failover preference and reads the saved value", async () => {
    const { deps, handlers } = fixture();
    expect(await handlers.setAccountFailover({ enabled: true })).toStrictEqual({
      ...initialSnapshot, autoFailoverOnUsageLimit: true,
    });
    expect(await handlers.setAccountFailover({ enabled: false })).toStrictEqual(initialSnapshot);
    expect(deps.providerAccounts.updatePreferences.mock.calls).toEqual([
      [{ autoFailoverOnUsageLimit: true }], [{ autoFailoverOnUsageLimit: false }],
    ]);
    expect(deps.saveHibernationPolicy).not.toHaveBeenCalled();
  });

  it.each([null, [], {}, { enabled: "true" }, { enabled: 1 }, { enabled: true, extra: false }].map((input) => ({ input })))(
    "rejects invalid failover input $input before updating preferences", async ({ input }) => {
      const { deps, handlers } = fixture();
      await expect(handlers.setAccountFailover(input)).rejects.toThrow("Invalid account failover request.");
      expect(deps.providerAccounts.updatePreferences).not.toHaveBeenCalled();
    },
  );

  it("preserves omitted settings on partial policy saves and accepts both boundaries", async () => {
    const { deps, handlers } = fixture();
    expect(await handlers.saveHibernationPolicy({ enabled: true })).toStrictEqual({
      ...initialSnapshot, hibernationEnabled: true,
    });
    expect(await handlers.saveHibernationPolicy({ idleMinutes: 5 })).toStrictEqual({
      ...initialSnapshot, hibernationEnabled: true, hibernationIdleMinutes: 5,
    });
    const updated = { ...initialSnapshot, hibernationIdleMinutes: 1440 };
    expect(await handlers.saveHibernationPolicy({ idleMinutes: 1440, enabled: false })).toStrictEqual(updated);
    expect(await handlers.saveHibernationPolicy({})).toStrictEqual(updated);
    expect(deps.saveHibernationPolicy.mock.calls).toStrictEqual([
      [{ enabled: true }], [{ idleMinutes: 5 }], [{ enabled: false, idleMinutes: 1440 }],
    ]);
    expect(deps.providerAccounts.updatePreferences).not.toHaveBeenCalled();
  });

  it.each([null, [], { enabled: null }, { idleMinutes: null }, { idleMinutes: "5" }, { idleMinutes: NaN },
    { idleMinutes: Infinity }, { idleMinutes: 5.5 }, { idleMinutes: 4 }, { idleMinutes: 1441 }, { unexpected: true },
  ].map((input) => ({ input })))(
    "rejects invalid policy input $input before saving", async ({ input }) => {
      const { deps, handlers } = fixture();
      await expect(handlers.saveHibernationPolicy(input)).rejects.toThrow("Invalid hibernation policy request.");
      expect(deps.saveHibernationPolicy).not.toHaveBeenCalled();
    },
  );

  it("replaces persistence errors with safe errors and can retry a save", async () => {
    const { deps, handlers } = fixture();
    deps.providerAccounts.updatePreferences.mockRejectedValueOnce(privateError);
    deps.saveHibernationPolicy.mockRejectedValueOnce(privateError);
    await expect(handlers.setAccountFailover({ enabled: true })).rejects.toThrow(/^Could not save account failover on the Mac\.$/u);
    await expect(handlers.saveHibernationPolicy({ enabled: true })).rejects.toThrow(/^Could not save the hibernation policy on the Mac\.$/u);
    expect(await handlers.get()).toStrictEqual(initialSnapshot);
    expect((await handlers.saveHibernationPolicy({ enabled: true })).hibernationEnabled).toBe(true);
  });
});

describe("mobile cloud VM actions", () => {
  it.each(["start", "stop", "wake"] as const)("delegates %s using the current catalog and returns only public fields", async (action) => {
    const { deps, handlers } = fixture();
    const id = "v".repeat(128);
    const status = action === "stop" ? "stopped" : "running";
    deps.getCloudVms.mockResolvedValueOnce([{ ...vm, id }]);
    const backendResult = { ok: true, vmId: "provider-id", status, message: null, token: "private-value" };
    deps.performCloudVmAction.mockResolvedValueOnce(backendResult);

    expect(await handlers.cloudVmAction({ vmId: id, action })).toStrictEqual({ ok: true, vmId: id, status, message: null });
    expect(deps.performCloudVmAction).toHaveBeenCalledExactlyOnceWith({ vmId: id, action });
  });

  it.each([null, [], { vmId: vm.id }, { vmId: vm.id, action: "destroy" }, { vmId: 1, action: "start" },
    ...["", "..", "-option", "vm id", "vm\n", "../vm", "vm\\name", "vm%2fsub", "v".repeat(129)].map((vmId) => ({ vmId, action: "start" })),
    { vmId: vm.id, action: "start", credentials: true },
  ].map((input) => ({ input })))(
    "rejects invalid VM actions $input before looking up or dispatching", async ({ input }) => {
      const { deps, handlers } = fixture();
      await expect(handlers.cloudVmAction(input)).rejects.toThrow("Invalid cloud VM action request.");
      expect(deps.getCloudVms).not.toHaveBeenCalled();
      expect(deps.performCloudVmAction).not.toHaveBeenCalled();
    },
  );

  it("rejects a previously listed VM once removed and handles an unavailable catalog", async () => {
    const { deps, handlers } = fixture();
    expect((await handlers.get()).cloudVms).toEqual([vm]);
    deps.getCloudVms.mockResolvedValueOnce([]).mockResolvedValueOnce(null).mockRejectedValueOnce(privateError);
    const input = { vmId: vm.id, action: "start" };
    expect(await handlers.cloudVmAction(input)).toStrictEqual({
      ok: false, vmId: vm.id, status: "not-found", message: "Cloud VM was not found.",
    });
    const unavailable = { ok: false, vmId: vm.id, status: "unavailable", message: "Cloud VM controls are unavailable." };
    expect(await handlers.cloudVmAction(input)).toStrictEqual(unavailable);
    expect(await handlers.cloudVmAction(input)).toStrictEqual(unavailable);
    expect(deps.performCloudVmAction).not.toHaveBeenCalled();
  });

  it("does not look up or echo credential-shaped IDs", async () => {
    const { deps, handlers } = fixture();
    await expect(handlers.cloudVmAction({ vmId: "private-provider-value", action: "stop" }))
      .rejects.toThrow(/^Invalid cloud VM action request\.$/u);
    expect(deps.getCloudVms).not.toHaveBeenCalled();
    expect(deps.performCloudVmAction).not.toHaveBeenCalled();
  });

  it("keeps safe failure messages and hides private backend details", async () => {
    const { deps, handlers } = fixture();
    const input = { vmId: vm.id, action: "wake" };
    const publicFailure = { ok: false, status: "pending", message: "VM is still starting." };
    deps.performCloudVmAction.mockResolvedValueOnce(publicFailure)
      .mockResolvedValueOnce({ ok: false, status: "failed private-provider-value", message: privateError.message })
      .mockRejectedValueOnce(privateError);
    expect(await handlers.cloudVmAction(input)).toStrictEqual({ ...publicFailure, vmId: vm.id });
    expect(await handlers.cloudVmAction(input)).toStrictEqual({
      ok: false, vmId: vm.id, status: ACTIVITY_REDACTED, message: ACTIVITY_REDACTED,
    });
    expect(await handlers.cloudVmAction(input)).toStrictEqual({
      ok: false, vmId: vm.id, status: "error", message: "Could not complete the cloud VM action.",
    });
  });
});
