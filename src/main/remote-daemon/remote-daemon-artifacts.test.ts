import { afterEach, describe, expect, it, vi } from "vitest";
import { parseRemoteDaemonManifest, remoteDaemonEngine, remoteDaemonVersion } from "./remote-daemon-artifacts";

const daemon = { file: "daemon.tar.gz", size: 1, sha256: "a".repeat(64) };
const legacy = {
  schema: 1 as const, version: "0.9.0", protocolVersion: 1, glibcFloor: "2.28", nodeVersion: "24.22.3",
  targets: { "linux-x64": { daemon, node: { ...daemon, file: "node.tar.gz", sha256: "b".repeat(64),
    dirName: "node", executableSha256: "c".repeat(64) } } },
};
const rust = {
  engine: "rust", sourceHash: "a".repeat(64),
  daemon: { ...daemon, file: "rust.tar.gz", sha256: "b".repeat(64) }, executableSha256: "c".repeat(64),
  installId: "rust-7b87efe428a90f15f41ce2e11a2c9b80a0608a774559695e6ef278f8e242e923",
};
const manifest = { schema: 2, version: "0.9.0", protocolVersion: 1, buildMode: "release", targets: { "linux-x64": { rust } } };

afterEach(() => vi.unstubAllEnvs());

describe("remote artifact manifests", () => {
  it("keeps both stamped and unstamped schema 1 Node identities", () => {
    const parsed = parseRemoteDaemonManifest(JSON.stringify(legacy));
    expect(parsed.targets["linux-x64"].node).toMatchObject({ engine: "node", runtime: legacy.targets["linux-x64"].node });
    expect(remoteDaemonVersion(parsed)).toBe("0.9.0");
    const raw = { ...legacy, sourceHash: "d".repeat(64) };
    const stamped = parseRemoteDaemonManifest(JSON.stringify(raw));
    expect(remoteDaemonVersion(raw)).toBe(remoteDaemonVersion(stamped));
    expect(remoteDaemonVersion(stamped)).toBe("0.9.0-build.c92339760f3a269350db5716bcac176e1f4d4cb49a4bcad414ec70b78a38e019");
  });

  it("accepts the shared v2 golden vector with no Node runtime on a Rust-only build", () => {
    const parsed = parseRemoteDaemonManifest(JSON.stringify(manifest));
    expect(remoteDaemonVersion(parsed, "linux-x64", "rust")).toBe(rust.installId);
    expect(() => remoteDaemonVersion(parsed, "linux-x64", "node")).toThrow(/no linux-x64 node daemon/u);
    expect(() => parseRemoteDaemonManifest(JSON.stringify({ ...manifest, version: "0.9.1" }))).toThrow(/installId/u);
    const unsafe = { ...rust, daemon: { ...rust.daemon, file: "../rust.tar.gz" } };
    expect(() => parseRemoteDaemonManifest(JSON.stringify({ ...manifest, targets: { "linux-x64": { rust: unsafe } } })))
      .toThrow(/archive/u);
  });

  it("resolves the Darwin Rust installId without a Node runtime in schema 2", () => {
    const installId = "rust-7c83c0086ff08e3f3019cb9b992a5841f03dd79468207bb6b7dcc6542300261c";
    const parsed = parseRemoteDaemonManifest(JSON.stringify({
      ...manifest, targets: { "darwin-arm64": { rust: { ...rust, installId } } },
    }));
    expect(remoteDaemonVersion(parsed, "darwin-arm64", "rust")).toBe(installId);
    expect(() => remoteDaemonVersion(parsed, "darwin-arm64", "node")).toThrow(/no darwin-arm64 node daemon/u);
    expect(() => remoteDaemonVersion(parsed)).toThrow(/A remote target is required/u);
  });

  it("defaults to Node and supports an explicit Rust opt-in and Node rollback", () => {
    vi.stubEnv("MOSHI_REMOTE_DAEMON_ENGINE", undefined);
    expect(remoteDaemonEngine()).toBe("node");
    vi.stubEnv("MOSHI_REMOTE_DAEMON_ENGINE", "rust");
    expect(remoteDaemonEngine()).toBe("rust");
    vi.stubEnv("MOSHI_REMOTE_DAEMON_ENGINE", "node");
    expect(remoteDaemonEngine()).toBe("node");
  });

  it("supports a persisted Settings override parameter while keeping env precedence and default behavior", () => {
    vi.stubEnv("MOSHI_REMOTE_DAEMON_ENGINE", undefined);
    expect(remoteDaemonEngine(undefined, "rust")).toBe("rust");
    expect(remoteDaemonEngine(undefined, "node")).toBe("node");
    expect(remoteDaemonEngine(undefined, "auto")).toBe("node");
    expect(remoteDaemonEngine(undefined, null)).toBe("node");
    expect(remoteDaemonEngine(undefined, "  RuSt \n")).toBe("rust");
    expect(remoteDaemonEngine({ settingOverride: "rust" })).toBe("rust");
    expect(remoteDaemonEngine({ settingOverride: "node" })).toBe("node");
    expect(remoteDaemonEngine({ settingOverride: "auto" })).toBe("node");

    // Explicit env var overrides persisted Settings value.
    vi.stubEnv("MOSHI_REMOTE_DAEMON_ENGINE", "node");
    expect(remoteDaemonEngine(undefined, "rust")).toBe("node");
    expect(remoteDaemonEngine({ settingOverride: "rust" })).toBe("node");
    // Explicit envValue: undefined in options ignores process.env.
    expect(remoteDaemonEngine({ envValue: undefined, settingOverride: "rust" })).toBe("rust");

    vi.stubEnv("MOSHI_REMOTE_DAEMON_ENGINE", "rust");
    expect(remoteDaemonEngine(undefined, "node")).toBe("rust");
    expect(remoteDaemonEngine({ settingOverride: "node" })).toBe("rust");

    // Invalid env value falls through to valid persisted setting.
    vi.stubEnv("MOSHI_REMOTE_DAEMON_ENGINE", "invalid");
    expect(remoteDaemonEngine(undefined, "rust")).toBe("rust");
    expect(remoteDaemonEngine(undefined, "invalid")).toBe("node");
  });
});
