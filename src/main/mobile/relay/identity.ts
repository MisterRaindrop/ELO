import { x25519 } from "@noble/curves/ed25519.js";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeMobileFile } from "../mobile-persistence";

export interface MobileSecretStore {
  get(ref: string): Promise<string | null>;
  set(ref: string, value: string): Promise<void>;
  delete(ref: string): Promise<unknown>;
}

export function memoryMobileSecrets(): MobileSecretStore {
  const secrets = new Map<string, string>();
  return {
    async get(ref) { return secrets.get(ref) ?? null; },
    async set(ref, value) { secrets.set(ref, value); },
    async delete(ref) { secrets.delete(ref); },
  };
}

interface IdentityMetadata { schemaVersion: 1; serverId: string; publicKeyB64Url: string; keychainRef: string }
export interface RelayIdentity extends IdentityMetadata { privateKey: Buffer; macFingerprint: string }

export function relaySecretRef(identity: RelayIdentity): string { return `relay-secret:${identity.serverId}`; }
export const validServerId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);

export async function loadRelayIdentity(directory: string, secrets: MobileSecretStore, createIfMissing = true): Promise<RelayIdentity> {
  const path = join(directory, "identity.json");
  let metadata: IdentityMetadata;
  let privateKey: Buffer;
  try {
    metadata = JSON.parse(await readFile(path, "utf8"));
    if (metadata.schemaVersion !== 1 || !validServerId(metadata.serverId) ||
        metadata.keychainRef !== `relay-identity:${metadata.serverId}`) throw new Error("中继身份数据损坏");
    privateKey = Buffer.from(await secrets.get(metadata.keychainRef) ?? "", "base64url");
  } catch (error) {
    if (!createIfMissing || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const serverId = randomUUID();
    privateKey = Buffer.from(x25519.utils.randomSecretKey());
    metadata = { schemaVersion: 1, serverId, keychainRef: `relay-identity:${serverId}`,
      publicKeyB64Url: Buffer.from(x25519.getPublicKey(privateKey)).toString("base64url") };
    await secrets.set(metadata.keychainRef, privateKey.toString("base64url"));
    try { await writeMobileFile(path, JSON.stringify(metadata)); }
    catch (failure) {
      // A directory fsync can fail after rename. Keep the key if the identity is already visible.
      const persisted = await readFile(path, "utf8").catch(() => "");
      if (!persisted) await secrets.delete(metadata.keychainRef);
      throw failure;
    }
  }
  if (privateKey.length !== 32) throw new Error("钥匙串中缺少中继身份密钥");
  const publicKey = Buffer.from(x25519.getPublicKey(privateKey));
  if (metadata.publicKeyB64Url !== publicKey.toString("base64url")) throw new Error("中继身份与钥匙串密钥不匹配");
  return { ...metadata, privateKey, macFingerprint: createHash("sha256").update(publicKey).digest("hex") };
}
