import { z } from "zod";
import { ACTIVITY_REDACTED } from "../../shared/activity";
import { hasUnsafeText } from "../../shared/bot-text-scan";
import { normalizeSharedDirectory } from "../../shared/worktrees";
import type { ProviderAccountService } from "../provider-accounts/ProviderAccountService";
import { createMobileTextRedactor } from "./mobile-credential-text";

interface MobileCloudVm {
  id: string;
  name: string;
  provider: string;
  status: string;
  worktreePath: string | null;
}

export interface MobileRuntimeControlsSnapshot {
  autoFailoverOnUsageLimit: boolean;
  hibernationEnabled: boolean;
  hibernationIdleMinutes: number;
  cloudVmAvailable: boolean;
  cloudVms: MobileCloudVm[];
}

export interface MobileCloudVmActionResult {
  ok: boolean;
  vmId: string;
  status: string;
  message: string | null;
}

const accountFailoverInput = z.strictObject({ enabled: z.boolean() });
const hibernationPolicyInput = z.strictObject({
  enabled: z.boolean().optional(),
  idleMinutes: z.number().int().min(5).max(1440).optional(),
});
const vmIdSchema = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/u);
const cloudVmActionInput = z.strictObject({
  vmId: vmIdSchema,
  action: z.enum(["start", "stop", "wake"]),
});

type HibernationPolicyPatch = z.infer<typeof hibernationPolicyInput>;
type CloudVmActionInput = z.infer<typeof cloudVmActionInput>;
type MaybePromise<T> = T | Promise<T>;
type Redact = ReturnType<typeof createMobileTextRedactor>;

export interface MobileRuntimeControlsDependencies {
  providerAccounts: Pick<ProviderAccountService, "isAutoFailoverOnUsageLimitEnabled"> & {
    updatePreferences(patch: { autoFailoverOnUsageLimit: boolean }): MaybePromise<unknown>;
  };
  getHibernationPolicy(): MaybePromise<{ enabled: boolean; idleMinutes: number }>;
  /** Applies the supplied fields to the current persisted policy. */
  saveHibernationPolicy(patch: HibernationPolicyPatch): MaybePromise<void>;
  /** Returns the current mobile-visible catalog, or null when VM controls are unavailable. */
  getCloudVms(): MaybePromise<readonly MobileCloudVm[] | null>;
  performCloudVmAction(input: CloudVmActionInput): MaybePromise<Omit<MobileCloudVmActionResult, "vmId">>;
  getProviderSecrets?(): MaybePromise<readonly string[]>;
}

function publicText(value: string, redact: Redact): string {
  // VM labels and action messages are one-line display text. Hide paths and diagnostics.
  if (hasUnsafeText(value) || /[\\/]|%2f|%5c|^\s*(?:at\s+\S+\s*\(|\w*Error:|Traceback\b)/iu.test(value)) {
    return ACTIVITY_REDACTED;
  }
  return redact(value);
}

function publicWorktreePath(path: string | null, redact: Redact): string | null {
  if (!path || /[%\\]|^(?:~|[A-Za-z][A-Za-z\d+.-]*:)/u.test(path) || hasUnsafeText(path) || redact(path) !== path) {
    return null;
  }
  return normalizeSharedDirectory(path) === path ? path : null;
}

function isPublicVmId(id: string, redact: Redact): boolean {
  return vmIdSchema.safeParse(id).success && redact(id) === id;
}

export function createMobileRuntimeControlsHandlers(deps: MobileRuntimeControlsDependencies) {
  const getRedactor = async () => createMobileTextRedactor(await deps.getProviderSecrets?.());

  async function readCloudVms(): Promise<readonly MobileCloudVm[] | null> {
    try {
      return await deps.getCloudVms();
    } catch {
      return null;
    }
  }

  async function get(): Promise<MobileRuntimeControlsSnapshot> {
    try {
      const [autoFailoverOnUsageLimit, policy, catalog, redact] = await Promise.all([
        Promise.resolve().then(() => deps.providerAccounts.isAutoFailoverOnUsageLimitEnabled()),
        Promise.resolve().then(() => deps.getHibernationPolicy()),
        readCloudVms(),
        getRedactor(),
      ]);
      return {
        autoFailoverOnUsageLimit,
        hibernationEnabled: policy.enabled,
        hibernationIdleMinutes: policy.idleMinutes,
        cloudVmAvailable: catalog !== null,
        cloudVms: (catalog ?? []).filter(({ id }) => isPublicVmId(id, redact)).map((vm) => ({
          id: vm.id,
          name: publicText(vm.name, redact),
          provider: publicText(vm.provider, redact),
          status: publicText(vm.status, redact),
          worktreePath: publicWorktreePath(vm.worktreePath, redact),
        })),
      };
    } catch {
      throw new Error("Could not read runtime controls on the Mac.");
    }
  }

  async function setAccountFailover(input: unknown): Promise<MobileRuntimeControlsSnapshot> {
    const request = accountFailoverInput.safeParse(input);
    if (!request.success) throw new Error("Invalid account failover request.");

    try {
      await deps.providerAccounts.updatePreferences({ autoFailoverOnUsageLimit: request.data.enabled });
    } catch {
      throw new Error("Could not save account failover on the Mac.");
    }
    return get();
  }

  async function saveHibernationPolicy(input: unknown): Promise<MobileRuntimeControlsSnapshot> {
    const request = hibernationPolicyInput.safeParse(input);
    if (!request.success) throw new Error("Invalid hibernation policy request.");
    const { enabled, idleMinutes } = request.data;
    if (enabled === undefined && idleMinutes === undefined) return get();

    try {
      await deps.saveHibernationPolicy({
        ...(enabled === undefined ? {} : { enabled }),
        ...(idleMinutes === undefined ? {} : { idleMinutes }),
      });
    } catch {
      throw new Error("Could not save the hibernation policy on the Mac.");
    }
    return get();
  }

  async function cloudVmAction(input: unknown): Promise<MobileCloudVmActionResult> {
    const request = cloudVmActionInput.safeParse(input);
    if (!request.success) throw new Error("Invalid cloud VM action request.");
    const { vmId: id } = request.data;

    let redact: Redact;
    try {
      redact = await getRedactor();
    } catch {
      throw new Error("Could not prepare the cloud VM action on the Mac.");
    }
    if (!isPublicVmId(id, redact)) throw new Error("Invalid cloud VM action request.");

    const catalog = await readCloudVms();
    if (catalog === null) {
      return { ok: false, vmId: id, status: "unavailable", message: "Cloud VM controls are unavailable." };
    }
    if (!catalog.some((vm) => vm.id === id)) {
      return { ok: false, vmId: id, status: "not-found", message: "Cloud VM was not found." };
    }

    try {
      const { ok, status, message } = await deps.performCloudVmAction(request.data);
      return { ok, vmId: id, status: publicText(status, redact), message: message === null ? null : publicText(message, redact) };
    } catch {
      return { ok: false, vmId: id, status: "error", message: "Could not complete the cloud VM action." };
    }
  }

  return { get, setAccountFailover, saveHibernationPolicy, cloudVmAction };
}
