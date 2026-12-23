/**
 * RFC 0002 v1.4 §4: Recovery Kit encoding (`ELO-RK1-...`) using Crockford Base32
 * with CRC16-CCITT-FALSE integrity check.
 *
 * Pure JS (no Node-only imports) so both Main and Renderer can validate kits.
 */

const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CROCKFORD_DECODE: Record<string, number> = (() => {
  const map: Record<string, number> = {};
  for (let i = 0; i < CROCKFORD_ALPHABET.length; i += 1) {
    map[CROCKFORD_ALPHABET[i]] = i;
  }
  map.O = 0;
  map.I = 1;
  map.L = 1;
  return map;
})();

export const RECOVERY_KIT_PREFIX = "ELO-RK1-";
export const RECOVERY_SEED_BYTES = 32;

export interface UplinkRecoveryKitBundle {
  v: 1;
  code: string;
  spaceId: string;
  relayUrl: string;
  rootEpoch: number;
  ownerPub: string;
  ownerPubDigest: string;
  fingerprint?: string;
  createdAt: string;
}

/** CRC-16/CCITT-FALSE: poly 0x1021, init 0xFFFF, refin=false, refout=false, xorout=0x0000. */
export function crc16CcittFalse(bytes: Uint8Array): number {
  let crc = 0xffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i] << 8;
    for (let bit = 0; bit < 8; bit += 1) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc;
}

export function encodeCrockfordBase32(bytes: Uint8Array): string {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    buffer = (buffer << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += CROCKFORD_ALPHABET[(buffer >>> bits) & 0x1f];
    }
  }
  if (bits > 0) {
    out += CROCKFORD_ALPHABET[(buffer << (5 - bits)) & 0x1f];
  }
  return out;
}

export function decodeCrockfordBase32(input: string, expectedBytes?: number): Uint8Array | undefined {
  const cleaned = input.replace(/[\s-]+/g, "").toUpperCase();
  if (!cleaned) return undefined;
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < cleaned.length; i += 1) {
    const val = CROCKFORD_DECODE[cleaned[i]];
    if (val === undefined) return undefined;
    buffer = (buffer << 5) | val;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >>> bits) & 0xff);
    }
  }
  // Reject non-zero trailing padding bits.
  if (bits > 0 && (buffer & ((1 << bits) - 1)) !== 0) {
    return undefined;
  }
  if (expectedBytes !== undefined && out.length !== expectedBytes) {
    return undefined;
  }
  return new Uint8Array(out);
}

/** Encode a 32-byte `space_master_seed` as `ELO-RK1-XXXXX-XXXXX-...` (CRC16 verified). */
export function encodeRecoveryKitCode(seed: Uint8Array): string {
  if (seed.length !== RECOVERY_SEED_BYTES) {
    throw new Error(`Recovery seed must be exactly ${RECOVERY_SEED_BYTES} bytes`);
  }
  const crc = crc16CcittFalse(seed);
  const payload = new Uint8Array(RECOVERY_SEED_BYTES + 2);
  payload.set(seed, 0);
  payload[RECOVERY_SEED_BYTES] = (crc >>> 8) & 0xff;
  payload[RECOVERY_SEED_BYTES + 1] = crc & 0xff;
  const encoded = encodeCrockfordBase32(payload);
  const chunks: string[] = [];
  for (let i = 0; i < encoded.length; i += 5) {
    chunks.push(encoded.slice(i, i + 5));
  }
  return RECOVERY_KIT_PREFIX + chunks.join("-");
}

/** Decode and verify a Recovery Kit code back to its 32-byte `space_master_seed`. */
export function decodeRecoveryKitCode(code: string): Uint8Array | undefined {
  const normalized = code.trim().toUpperCase().replace(/[\s-]+/g, "");
  if (!normalized.startsWith("ELORK1")) return undefined;
  const body = normalized.slice("ELORK1".length);
  const decoded = decodeCrockfordBase32(body, RECOVERY_SEED_BYTES + 2);
  if (!decoded) return undefined;
  const seed = decoded.slice(0, RECOVERY_SEED_BYTES);
  const expectedCrc = (decoded[RECOVERY_SEED_BYTES] << 8) | decoded[RECOVERY_SEED_BYTES + 1];
  if (crc16CcittFalse(seed) !== expectedCrc) return undefined;
  return seed;
}

export function isValidRecoveryKitCode(code: string): boolean {
  return decodeRecoveryKitCode(code) !== undefined;
}
