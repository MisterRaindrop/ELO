import { createRequire } from "node:module";
import { isIP } from "node:net";
import { join } from "node:path";
import { z } from "zod";
import type {
  UplinkAppleKeychainStatus, UplinkRecoveryKitBundle, UplinkSavedRecoveryKitSummary,
} from "../../shared/uplink/contracts";
import { normalizeRelayBaseUrl } from "../../shared/uplink/pairing-uri";
import { decodeRecoveryKitCode } from "../../shared/uplink/recovery-kit";
import { deriveOwner, ownerDigest } from "./uplink-owner-key";

interface KeychainItem { account: string; label: string; valueUtf8: string }

export interface AppleKeychainBackend {
  probe(): { available: true } | { available: false; status: number; reason: "missing-entitlement" | "keychain-error" };
  saveItem(account: string, label: string, valueUtf8: string): void;
  listItems(): KeychainItem[];
  deleteItem(account: string): boolean;
}

const account = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/u);
const bundleSchema = z.object({
  v: z.literal(1), spaceId: account, rootEpoch: z.int().positive(),
  relayUrl: z.string().max(2048).refine((url) => normalizeRelayBaseUrl(url) === url),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/iu).optional(),
  ownerPub: z.string().length(44), ownerPubDigest: z.string().regex(/^[0-9a-f]{16}$/u),
  createdAt: z.iso.datetime(), code: z.string().min(1).max(512),
});

function validatedBundle(value: unknown, expectedAccount?: string): UplinkRecoveryKitBundle | undefined {
  const bundle = bundleSchema.safeParse(value).data;
  if (!bundle || (expectedAccount !== undefined && expectedAccount !== bundle.spaceId)) return;
  if (!bundle.fingerprint && isIP(new URL(bundle.relayUrl).hostname.replace(/^\[|\]$/gu, ""))) return;
  // The checksum decoder also gives us the seed to verify the claimed owner.
  const seed = decodeRecoveryKitCode(bundle.code);
  if (!seed) return;
  try {
    const { ownerPub } = deriveOwner(seed, bundle.spaceId, bundle.rootEpoch);
    if (ownerPub === bundle.ownerPub && ownerDigest(ownerPub) === bundle.ownerPubDigest) return bundle;
  } finally {
    seed.fill(0);
  }
}

function readItem(item: KeychainItem) {
  try {
    return validatedBundle(JSON.parse(item.valueUtf8), item.account);
  } catch {
    // A corrupt synced record must not hide other valid kits or leak JSON excerpts.
    return undefined;
  }
}

function summary(bundle: UplinkRecoveryKitBundle): UplinkSavedRecoveryKitSummary {
  const { spaceId, relayUrl, rootEpoch, ownerPubDigest, fingerprint, createdAt } = bundle;
  return { spaceId, relayUrl, rootEpoch, ownerPubDigest, fingerprint, createdAt };
}

/** Security.framework executes in Electron Main, under the app's signing identity. */
export class AppleICloudKeychain {
  private readonly backend?: AppleKeychainBackend;
  private readonly unavailable?: UplinkAppleKeychainStatus["reason"];

  constructor(options: { platform?: NodeJS.Platform; packaged?: boolean; backend?: AppleKeychainBackend } = {}) {
    if ((options.platform ?? process.platform) !== "darwin") {
      this.unavailable = "unsupported-platform";
    } else if (options.backend) {
      this.backend = options.backend;
    } else if (!options.packaged) {
      this.unavailable = "missing-entitlement";
    } else {
      try {
        const path = join(process.resourcesPath, "mac-icloud-keychain", "elo-icloud-keychain.node");
        this.backend = createRequire(import.meta.url)(path) as AppleKeychainBackend;
      } catch {
        this.unavailable = "addon-unavailable";
      }
    }
  }

  getStatus(): UplinkAppleKeychainStatus {
    if (!this.backend) return { available: false, reason: this.unavailable, savedKits: [] };
    try {
      const probe = this.backend.probe();
      if (!probe.available) return { available: false, reason: probe.reason, savedKits: [] };
      const savedKits: UplinkSavedRecoveryKitSummary[] = [];
      for (const item of this.backend.listItems()) {
        const bundle = readItem(item);
        if (bundle) savedKits.push(summary(bundle));
      }
      return { available: true, savedKits };
    } catch {
      return { available: false, reason: "keychain-error", savedKits: [] };
    }
  }

  private perform<T>(operation: (backend: AppleKeychainBackend) => T): T {
    try {
      if (this.backend?.probe().available) return operation(this.backend);
    } catch {
      // Native and validation diagnostics must not cross IPC.
    }
    throw new Error("Apple Keychain operation failed");
  }

  saveRecoveryKit(value: UplinkRecoveryKitBundle): UplinkSavedRecoveryKitSummary {
    const bundle = validatedBundle(value);
    if (!bundle) throw new Error("Invalid Uplink Recovery Kit");
    this.perform((backend) => backend.saveItem(
      bundle.spaceId, `ELO Relay Recovery Kit (${bundle.spaceId})`, JSON.stringify(bundle),
    ));
    return summary(bundle);
  }

  getRecoveryKitBundle(spaceId: string): UplinkRecoveryKitBundle {
    if (!account.safeParse(spaceId).success) throw new Error("Invalid Uplink Space ID");
    const item = this.perform((backend) => backend.listItems().find((entry) => entry.account === spaceId));
    const bundle = item && readItem(item);
    if (!bundle) throw new Error("Missing or invalid Apple Keychain Recovery Kit");
    return bundle;
  }

  deleteRecoveryKit(spaceId: string): boolean {
    if (!account.safeParse(spaceId).success) throw new Error("Invalid Uplink Space ID");
    return this.perform((backend) => backend.deleteItem(spaceId));
  }
}
