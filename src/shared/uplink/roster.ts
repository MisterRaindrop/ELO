/**
 * RFC 0002 v1.4 §4 & RFC 0003 v1.1 §3.2:
 * Canonical binary encoding helpers for Owner-signed `DeviceRoster` v1,
 * OOB pairing `proof_mac`, and `recover-owner` challenge signatures.
 *
 * Pure TypeScript (TextEncoder + Uint8Array) so Main, Renderer, tests, and
 * cross-language golden vector checks share one exact byte layout with Rust, Go, and Swift.
 */

export type UplinkDeviceType = "macos" | "ios";
export type UplinkAllowedTarget = "ssh" | "core";
export type UplinkMobileScope = "full-control" | "read-only" | "terminal-only";

export interface UplinkRosterDevice {
  client_id: string;
  grant_id: string;
  name: string;
  device_type: UplinkDeviceType;
  client_pub: string;
  ssh_pub?: string;
  allowed_targets: UplinkAllowedTarget[];
  mobile_scope: UplinkMobileScope;
  host_scope?: string[];
}

export interface UplinkRosterHost {
  host_id: string;
  noise_pub_key: string;
  ssh_user: string;
  ssh_loopback_port: number;
  ssh_host_keys: string[];
  host_key_revision: number;
  always_on?: boolean;
  hostname?: string;
}

export interface UplinkDeviceRosterPayload {
  v: 1;
  space_id: string;
  root_epoch: number;
  version: number;
  issued_at: string;
  devices: UplinkRosterDevice[];
  hosts: UplinkRosterHost[];
}

export interface UplinkSignedDeviceRoster {
  roster: UplinkDeviceRosterPayload;
  owner_pub: string;
  signature: string;
}

const encoder = new TextEncoder();

class ByteWriter {
  private readonly chunks: Uint8Array[] = [];
  private total = 0;

  writeRaw(bytes: Uint8Array): void {
    this.chunks.push(bytes);
    this.total += bytes.length;
  }

  writeAscii(text: string): void {
    this.writeRaw(encoder.encode(text));
  }

  writeU8(value: number): void {
    const buf = new Uint8Array(1);
    buf[0] = value & 0xff;
    this.writeRaw(buf);
  }

  writeU16BE(value: number): void {
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
      throw new RangeError(`u16 out of range: ${value}`);
    }
    const buf = new Uint8Array(2);
    new DataView(buf.buffer).setUint16(0, value, false);
    this.writeRaw(buf);
  }

  writeU32BE(value: number): void {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
      throw new RangeError(`u32 out of range: ${value}`);
    }
    const buf = new Uint8Array(4);
    new DataView(buf.buffer).setUint32(0, value, false);
    this.writeRaw(buf);
  }

  writeU64BE(value: number): void {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`u64 out of range: ${value}`);
    }
    const buf = new Uint8Array(8);
    new DataView(buf.buffer).setBigUint64(0, BigInt(value), false);
    this.writeRaw(buf);
  }

  writeLpString(value: string): void {
    const bytes = encoder.encode(value);
    this.writeU32BE(bytes.length);
    this.writeRaw(bytes);
  }

  finish(): Uint8Array {
    const out = new Uint8Array(this.total);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }
}

function asciiCompare(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Deterministic binary signing input for `UplinkDeviceRosterPayload` (`elo-uplink-roster/v1\0`).
 * Identical across TypeScript, Rust `elo-uplink`, Go `moshi-relay`, and Swift `MoshiCore`.
 */
export function buildDeviceRosterSigningInput(roster: UplinkDeviceRosterPayload): Uint8Array {
  const w = new ByteWriter();
  w.writeAscii("elo-uplink-roster/v1\0");
  w.writeU32BE(roster.v);
  w.writeLpString(roster.space_id);
  w.writeU64BE(roster.root_epoch);
  w.writeU64BE(roster.version);
  w.writeLpString(roster.issued_at);

  const devices = [...roster.devices].sort(
    (a, b) => asciiCompare(a.client_id, b.client_id) || asciiCompare(a.grant_id, b.grant_id),
  );
  w.writeU32BE(devices.length);
  for (const d of devices) {
    w.writeLpString(d.client_id);
    w.writeLpString(d.grant_id);
    w.writeLpString(d.name);
    w.writeLpString(d.device_type);
    w.writeLpString(d.client_pub);
    w.writeLpString((d.ssh_pub ?? "").trim());

    const targets = [...new Set(d.allowed_targets)].sort(asciiCompare);
    w.writeU32BE(targets.length);
    for (const t of targets) {
      w.writeLpString(t);
    }

    w.writeLpString(d.mobile_scope);

    const hostScope = [...new Set(d.host_scope ?? [])].sort(asciiCompare);
    w.writeU32BE(hostScope.length);
    for (const h of hostScope) {
      w.writeLpString(h);
    }
  }

  const hosts = [...roster.hosts].sort((a, b) => asciiCompare(a.host_id, b.host_id));
  w.writeU32BE(hosts.length);
  for (const h of hosts) {
    w.writeLpString(h.host_id);
    w.writeLpString(h.noise_pub_key);
    w.writeLpString(h.ssh_user);
    w.writeU16BE(h.ssh_loopback_port);

    const hostKeys = [...new Set(h.ssh_host_keys.map((k) => k.trim()).filter(Boolean))].sort(asciiCompare);
    w.writeU32BE(hostKeys.length);
    for (const k of hostKeys) {
      w.writeLpString(k);
    }

    w.writeU64BE(h.host_key_revision);
    w.writeU8(h.always_on === false ? 0 : 1);
    w.writeLpString((h.hostname ?? "").trim());
  }

  return w.finish();
}

export interface UplinkPairProofInput {
  spaceId: string;
  tokenHash: string;
  clientId: string;
  deviceType: UplinkDeviceType;
  deviceName: string;
  clientPub: string;
  sshPub?: string;
}

/** Deterministic binary input for OOB pairing HMAC-SHA256 (`elo-uplink-pair-proof/v1\0`). */
export function buildOobPairProofInput(input: UplinkPairProofInput): Uint8Array {
  const w = new ByteWriter();
  w.writeAscii("elo-uplink-pair-proof/v1\0");
  w.writeLpString(input.spaceId);
  w.writeLpString(input.tokenHash.toLowerCase());
  w.writeLpString(input.clientId);
  w.writeLpString(input.deviceType);
  w.writeLpString(input.deviceName);
  w.writeLpString(input.clientPub);
  w.writeLpString((input.sshPub ?? "").trim());
  return w.finish();
}

export interface UplinkOwnerRecoverInput {
  spaceId: string;
  rootEpoch: number;
  newClientId: string;
  newClientPub: string;
  nonce: string;
}

/** Deterministic binary input for `POST /api/v2/space/recover-owner` Ed25519 challenge. */
export function buildOwnerRecoverSigningInput(input: UplinkOwnerRecoverInput): Uint8Array {
  const w = new ByteWriter();
  w.writeAscii("elo-uplink-recover-owner/v1\0");
  w.writeLpString(input.spaceId);
  w.writeU64BE(input.rootEpoch);
  w.writeLpString(input.newClientId);
  w.writeLpString(input.newClientPub);
  w.writeLpString(input.nonce);
  return w.finish();
}

/** HKDF-SHA256 salt for deriving Ed25519 `OwnerAuthKey` from `space_master_seed`. */
export function buildOwnerAuthHkdfSalt(spaceId: string, rootEpoch: number): Uint8Array {
  const w = new ByteWriter();
  w.writeAscii(spaceId);
  w.writeU8(0);
  w.writeU64BE(rootEpoch);
  return w.finish();
}

export const OWNER_AUTH_HKDF_INFO = "elo-uplink-owner-auth/v1";
