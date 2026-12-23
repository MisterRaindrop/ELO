import { describe, expect, it } from "vitest";
import { formatUplinkPairingUri, parseUplinkPairingUri } from "./pairing-uri";

const FP = "a".repeat(64);
const KEY = "0123456789abcdef0123456789abcdef";

describe("pairing-uri", () => {
  it("parses canonical elo-uplink://v1 pairing URIs with all fields", () => {
    const uri = `elo-uplink://v1?url=${encodeURIComponent("https://relay.example.com:8443")}&space=spc_home01&key=${KEY}&fp=${FP.toUpperCase()}&name=Home+Lab`;
    expect(parseUplinkPairingUri(uri)).toEqual({
      relayUrl: "https://relay.example.com:8443",
      spaceId: "spc_home01",
      spaceKey: KEY,
      fingerprint: FP,
      name: "Home Lab",
    });
  });

  it("remains backward-compatible with legacy elo-uplink://? links", () => {
    const uri = `elo-uplink://?url=https%3A%2F%2Frelay.example.com&space=spc_legacy&key=${KEY}&fp=${FP}`;
    expect(parseUplinkPairingUri(uri)).toEqual({
      relayUrl: "https://relay.example.com",
      spaceId: "spc_legacy",
      spaceKey: KEY,
      fingerprint: FP,
    });
  });

  it("rejects http URLs unless allowLoopbackHttp is explicitly enabled for loopback", () => {
    const loopback = `elo-uplink://v1?url=http%3A%2F%2F127.0.0.1%3A8443&space=spc_dev&key=${KEY}`;
    expect(parseUplinkPairingUri(loopback)).toBeUndefined();
    expect(parseUplinkPairingUri(loopback, { allowLoopbackHttp: true })).toEqual({
      relayUrl: "http://127.0.0.1:8443",
      spaceId: "spc_dev",
      spaceKey: KEY,
    });

    const remoteHttp = `elo-uplink://v1?url=http%3A%2F%2Frelay.example.com&space=spc_dev&key=${KEY}`;
    expect(parseUplinkPairingUri(remoteHttp, { allowLoopbackHttp: true })).toBeUndefined();
  });

  it("rejects malformed scheme, version, space, fingerprint, or URL with credentials/path", () => {
    expect(parseUplinkPairingUri(`elo-space://v1?url=https://relay.example.com&space=spc_1`)).toBeUndefined();
    expect(parseUplinkPairingUri(`elo-uplink://v2?url=https://relay.example.com&space=spc_1`)).toBeUndefined();
    expect(parseUplinkPairingUri(`elo-uplink://v1?url=https://relay.example.com`)).toBeUndefined();
    expect(parseUplinkPairingUri(`elo-uplink://v1?url=https://relay.example.com&space=spc_1&fp=nothex`)).toBeUndefined();
    expect(parseUplinkPairingUri(`elo-uplink://v1?url=https://user:pass@relay.example.com&space=spc_1`)).toBeUndefined();
    expect(parseUplinkPairingUri(`elo-uplink://v1?url=https://relay.example.com/subpath&space=spc_1`)).toBeUndefined();
  });

  it("round-trips formatUplinkPairingUri -> parseUplinkPairingUri", () => {
    const formatted = formatUplinkPairingUri({
      relayUrl: "https://relay.example.com/",
      spaceId: "spc_roundtrip",
      spaceKey: KEY,
      fingerprint: FP,
      name: "My Space",
    });
    expect(formatted.startsWith("elo-uplink://v1?")).toBe(true);
    expect(parseUplinkPairingUri(formatted)).toEqual({
      relayUrl: "https://relay.example.com",
      spaceId: "spc_roundtrip",
      spaceKey: KEY,
      fingerprint: FP,
      name: "My Space",
    });
  });
});
