import { describe, expect, it, vi } from "vitest";

import { discoverTailscalePeers } from "./tailscale-discovery";

describe("discoverTailscalePeers", () => {
  it("reads only status, keeps offline peers and identifies this machine", async () => {
    const execute = vi.fn(async () => ({ stdout: JSON.stringify({
      BackendState: "Running",
      Self: { ID: "me", HostName: "Mac", DNSName: "mac.example.ts.net.", OS: "macOS", Online: true },
      Peer: {
        "nodekey:one": {
          ID: "one", HostName: "Build", DNSName: "build.example.ts.net.", OS: "linux",
          Online: false, TailscaleIPs: ["fd7a::1", "100.64.1.2"], Tags: ["tag:build"],
        },
        "nodekey:two": { HostName: "Laptop", Online: true, TailscaleIPs: ["fd7a::2", "invalid"], Tags: null },
        stale: null, invalid: {}, duplicate: { ID: "me", HostName: "Mac" },
      },
    }) }));
    const result = await discoverTailscalePeers(execute);
    expect(execute).toHaveBeenCalledExactlyOnceWith(
      process.platform === "darwin" ? "/Applications/Tailscale.app/Contents/MacOS/Tailscale" : "tailscale",
      ["status", "--json"], expect.objectContaining({ timeout: 5_000 }),
    );
    expect(result).toEqual({
      available: true, backendState: "Running", selfDnsName: "mac.example.ts.net",
      peers: [
        { id: "me", hostName: "Mac", dnsName: "mac.example.ts.net", os: "macOS", online: true, isSelf: true, tags: [], tailscaleIps: [] },
        { id: "one", hostName: "Build", dnsName: "build.example.ts.net", os: "linux", online: false, isSelf: false,
          tags: ["tag:build"], tailscaleIps: ["fd7a::1", "100.64.1.2"], ipv4: "100.64.1.2" },
        { id: "nodekey:two", hostName: "Laptop", dnsName: "", os: "", online: true, isSelf: false, tags: [], tailscaleIps: ["fd7a::2"] },
      ],
    });
  });

  it("falls back to PATH when the app CLI is absent", async () => {
    const execute = vi.fn(async (file: string) => {
      if (file !== "tailscale") throw Object.assign(new Error(), { code: "ENOENT" });
      return { stdout: '{"BackendState":"Running","Peer":null}' };
    });
    expect(await discoverTailscalePeers(execute)).toMatchObject({ available: true, peers: [] });
    expect(execute).toHaveBeenLastCalledWith("tailscale", ["status", "--json"], expect.anything());
  });

  it.each(["NeedsLogin", "Stopped"])("does not import stale peers when %s", async (backendState) => {
    const stdout = JSON.stringify({ BackendState: backendState, Peer: { one: { HostName: "old" } } });
    expect(await discoverTailscalePeers(async () => ({ stdout }))).toMatchObject({
      available: false, backendState, peers: [], error: expect.any(String),
    });
  });

  it.each(["invalid", "null", "{}"])("handles malformed status %s", async (stdout) => {
    expect(await discoverTailscalePeers(async () => ({ stdout }))).toMatchObject({ available: false, peers: [] });
  });

  it.each([
    [{ code: "ENOENT" }, /not installed/u],
    [{ killed: true }, /timed out/u],
    [{ code: "ETIMEDOUT" }, /timed out/u],
    [{ code: 1 }, /could not read/iu],
  ] as const)("handles CLI failure %o without exposing stderr", async (failure, message) => {
    const execute = vi.fn().mockRejectedValue(Object.assign(new Error("private stderr"), failure));
    const result = await discoverTailscalePeers(execute);
    expect(result).toMatchObject({ available: false, peers: [] });
    expect(result.error).toMatch(message);
    expect(result.error).not.toContain("private stderr");
    if (!("code" in failure) || failure.code !== "ENOENT") expect(execute).toHaveBeenCalledTimes(1);
  });
});
