import { createHash, createHmac, generateKeyPairSync, hkdfSync, sign, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  formatOobDevicePairingUri,
  parseOobDevicePairingUri,
} from "./pairing-uri";
import {
  crc16CcittFalse,
  decodeRecoveryKitCode,
  encodeRecoveryKitCode,
  isValidRecoveryKitCode,
} from "./recovery-kit";
import {
  buildDeviceRosterSigningInput,
  buildOobPairProofInput,
  buildOwnerAuthHkdfSalt,
  buildOwnerRecoverSigningInput,
  OWNER_AUTH_HKDF_INFO,
  type UplinkDeviceRosterPayload,
} from "./roster";

describe("Phase 1.5B shared crypto & URI contracts", () => {
  it("computes standard CRC16-CCITT-FALSE check value 0x29B1 for '123456789'", () => {
    const bytes = new TextEncoder().encode("123456789");
    expect(crc16CcittFalse(bytes)).toBe(0x29b1);
  });

  it("round-trips Recovery Kit codes with Crockford ambiguity tolerance and rejects bit flips", () => {
    const seed = Uint8Array.from({ length: 32 }, (_, i) => i);
    const code = encodeRecoveryKitCode(seed);
    expect(code.startsWith("ELO-RK1-")).toBe(true);
    expect(isValidRecoveryKitCode(code)).toBe(true);
    expect(decodeRecoveryKitCode(code)).toEqual(seed);

    // Lowercase and whitespace tolerance + Crockford I/L -> 1, O -> 0 in code body
    const body = code.slice("ELO-RK1-".length).toLowerCase().replace(/-/g, " ").replace(/0/g, "o").replace(/1/g, "l");
    const normalized = `elo-rk1-${body}`;
    expect(decodeRecoveryKitCode(normalized)).toEqual(seed);

    // Single character corruption fails CRC16
    const lastChar = code[code.length - 1];
    const tampered = code.slice(0, -1) + (lastChar === "A" ? "B" : "A");
    expect(decodeRecoveryKitCode(tampered)).toBeUndefined();
    expect(isValidRecoveryKitCode("ELO-RK1-INVALID")).toBe(false);
  });

  it("produces canonical deterministic DeviceRoster signing bytes independent of input order", () => {
    const rosterA: UplinkDeviceRosterPayload = {
      v: 1,
      space_id: "spc_demo",
      root_epoch: 1,
      version: 2,
      issued_at: "2026-12-17T08:00:00Z",
      devices: [
        {
          client_id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          grant_id: "grt_ios",
          name: "iPhone",
          device_type: "ios",
          client_pub: "B".repeat(44),
          allowed_targets: ["core"],
          mobile_scope: "full-control",
          host_scope: ["host_2", "host_1"],
        },
        {
          client_id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          grant_id: "grt_mac",
          name: "MacBook Pro",
          device_type: "macos",
          client_pub: "A".repeat(44),
          ssh_pub: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKey",
          allowed_targets: ["ssh", "core"],
          mobile_scope: "full-control",
          host_scope: [],
        },
      ],
      hosts: [
        {
          host_id: "host_2222222222222222",
          noise_pub_key: "H".repeat(44),
          ssh_user: "dev",
          ssh_loopback_port: 2222,
          ssh_host_keys: ["ssh-ed25519 KEYB", "ssh-ed25519 KEYA"],
          host_key_revision: 1,
          always_on: true,
          hostname: "gpu-2",
        },
      ],
    };

    const rosterB: UplinkDeviceRosterPayload = {
      ...rosterA,
      devices: [
        {
          ...rosterA.devices[1],
          allowed_targets: ["core", "ssh"],
        },
        {
          ...rosterA.devices[0],
          host_scope: ["host_1", "host_2"],
        },
      ],
      hosts: [
        {
          ...rosterA.hosts[0],
          ssh_host_keys: ["ssh-ed25519 KEYA", "ssh-ed25519 KEYB"],
        },
      ],
    };

    const bytesA = buildDeviceRosterSigningInput(rosterA);
    const bytesB = buildDeviceRosterSigningInput(rosterB);
    expect(Buffer.from(bytesA).toString("hex")).toBe(Buffer.from(bytesB).toString("hex"));

    const digest = createHash("sha256").update(bytesA).digest("hex");
    expect(digest).toMatch(/^[a-f0-9]{64}$/);

    // Verify Ed25519 sign/verify round-trip
    const kp = generateKeyPairSync("ed25519");
    const sig = sign(null, bytesA, kp.privateKey);
    expect(verify(null, bytesB, kp.publicKey, sig)).toBe(true);
  });

  it("derives deterministic HKDF-SHA256 salt and builds deterministic OOB pair proof & recover-owner inputs", () => {
    const salt = buildOwnerAuthHkdfSalt("spc_demo", 1);
    expect(Buffer.from(salt).toString("hex")).toBe(
      Buffer.concat([Buffer.from("spc_demo", "utf8"), Buffer.from([0]), Buffer.from("0000000000000001", "hex")]).toString("hex"),
    );

    const seed = Buffer.alloc(32, 0x42);
    const derived = Buffer.from(hkdfSync("sha256", seed, salt, Buffer.from(OWNER_AUTH_HKDF_INFO, "utf8"), 32));
    expect(derived.length).toBe(32);

    const proofBytes = buildOobPairProofInput({
      spaceId: "spc_demo",
      tokenHash: "a".repeat(64),
      clientId: "c".repeat(32),
      deviceType: "ios",
      deviceName: "iPhone 16",
      clientPub: "C".repeat(44),
    });
    const mac = createHmac("sha256", Buffer.alloc(16, 0x11)).update(proofBytes).digest("hex");
    expect(mac).toMatch(/^[a-f0-9]{64}$/);

    const recoverBytes = buildOwnerRecoverSigningInput({
      spaceId: "spc_demo",
      rootEpoch: 1,
      newClientId: "d".repeat(32),
      newClientPub: "D".repeat(44),
      nonce: "nonce-123",
    });
    expect(Buffer.from(recoverBytes).subarray(0, 27).toString("utf8")).toBe("elo-uplink-recover-owner/v1");
  });

  it("round-trips OOB device pairing URIs for macOS and iOS and rejects malformed variants", () => {
    const uri = formatOobDevicePairingUri({
      relayUrl: "https://relay.example.com",
      spaceId: "spc_demo",
      enrollToken: "f".repeat(64),
      pairingSecret: "AAAAAAAAAAAAAAAAAAAAAA",
      ownerPub: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
      rootEpoch: 1,
      deviceType: "ios",
      fingerprint: "1".repeat(64),
      name: "My Space",
    });
    expect(uri.startsWith("elo-uplink://pair/v1?")).toBe(true);
    expect(parseOobDevicePairingUri(uri)).toEqual({
      relayUrl: "https://relay.example.com",
      spaceId: "spc_demo",
      enrollToken: "f".repeat(64),
      pairingSecret: "AAAAAAAAAAAAAAAAAAAAAA",
      ownerPub: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
      rootEpoch: 1,
      deviceType: "ios",
      fingerprint: "1".repeat(64),
      name: "My Space",
    });

    expect(parseOobDevicePairingUri("elo-uplink://v1?url=https://relay.example.com&space=spc_demo")).toBeUndefined();
    expect(parseOobDevicePairingUri(uri.replace("type=ios", "type=android"))).toBeUndefined();
    expect(parseOobDevicePairingUri(uri.replace("epoch=1", "epoch=0"))).toBeUndefined();
  });
});
