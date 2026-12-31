import { createHash, createPrivateKey, createPublicKey, hkdfSync } from "node:crypto";
import { buildOwnerAuthHkdfSalt, OWNER_AUTH_HKDF_INFO } from "../../shared/uplink/roster";

export function ownerDigest(ownerPub: string) {
  return createHash("sha256").update(Buffer.from(ownerPub, "base64")).digest("hex").slice(0, 16);
}

export function deriveOwner(seed: Uint8Array, spaceId: string, epoch: number) {
  const raw = Buffer.from(hkdfSync("sha256", seed, buildOwnerAuthHkdfSalt(spaceId, epoch), OWNER_AUTH_HKDF_INFO, 32));
  const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), raw]);
  raw.fill(0);
  try {
    const privateKey = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    const ownerPub = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
    return { ownerPub, privateKey };
  } finally {
    der.fill(0);
  }
}
