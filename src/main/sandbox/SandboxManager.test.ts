import { beforeEach, describe, expect, it, vi } from "vitest";
import { probeBubblewrap, probeBubblewrapAsync, wrapWithBubblewrap } from "./BubblewrapSandbox";
import { probeDevContainer, probeDevContainerAsync } from "./DevContainerSandbox";
import { probeSeatbelt, probeSeatbeltAsync } from "./SeatbeltSandbox";
import { detectCapabilities, detectCapabilitiesAsync, wrapCommand, type SandboxProfile } from "./index";
import { canonicalSandboxPath, escapeSbplString, normalizeSandboxPath } from "./SandboxProfile";

vi.mock("./SeatbeltSandbox", async (importOriginal) => ({
  ...await importOriginal<typeof import("./SeatbeltSandbox")>(),
  probeSeatbelt: vi.fn(),
  probeSeatbeltAsync: vi.fn(),
}));
vi.mock("./BubblewrapSandbox", () => ({
  probeBubblewrap: vi.fn(),
  probeBubblewrapAsync: vi.fn(),
  wrapWithBubblewrap: vi.fn(),
}));
vi.mock("./DevContainerSandbox", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DevContainerSandbox")>(),
  probeDevContainer: vi.fn(),
  probeDevContainerAsync: vi.fn(),
}));

const profile: SandboxProfile = { workspaceRoot: process.cwd(), mode: "read-only" };

describe("Sandbox profile and manager", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(probeSeatbelt).mockReturnValue(false);
  });

  it("normalizes paths, rejects controls, and escapes SBPL delimiters", () => {
    expect(normalizeSandboxPath("a/../b", process.cwd())).toBe(normalizeSandboxPath("b"));
    expect(() => normalizeSandboxPath("file\0name")).toThrow(/control characters/);
    expect(() => escapeSbplString('"\n(allow default)')).toThrow(/control character/);
    expect(escapeSbplString('a"b\\c')).toBe('"a\\"b\\\\c"');
    expect(() => wrapCommand("ls", [], { ...profile, additionalReadPaths: ["\0"] })).toThrow(/control characters/);
  });

  it("reports tools independently of policy selection", () => {
    vi.mocked(probeSeatbelt).mockReturnValue(true);
    vi.mocked(probeDevContainer).mockReturnValue("/trusted/docker");
    expect(detectCapabilities({ containerId: "elo-dev" })).toEqual({
      platform: process.platform, seatbelt: true, bubblewrap: false, devcontainer: true,
    });
    expect(probeDevContainer).toHaveBeenCalledWith({ containerId: "elo-dev" });
  });

  it("collects capabilities through the async probes without invoking the sync versions", async () => {
    vi.mocked(probeSeatbeltAsync).mockResolvedValue(false);
    vi.mocked(probeBubblewrapAsync).mockResolvedValue("/trusted/bwrap");
    vi.mocked(probeDevContainerAsync).mockResolvedValue("/trusted/docker");
    await expect(detectCapabilitiesAsync({ containerId: "elo-dev" })).resolves.toEqual({
      platform: process.platform, seatbelt: false, bubblewrap: true, devcontainer: true,
    });
    expect(probeDevContainerAsync).toHaveBeenCalledWith({ containerId: "elo-dev" });
    expect(probeSeatbelt).not.toHaveBeenCalled();
    expect(probeBubblewrap).not.toHaveBeenCalled();
    expect(probeDevContainer).not.toHaveBeenCalled();
  });

  it("prefers the host OS sandbox and forwards only allowlisted environment values", () => {
    vi.mocked(probeSeatbelt).mockReturnValue(true);
    const launch = wrapCommand("/bin/echo", ["one arg"], { ...profile, required: true, envAllowlist: ["PATH", "MISSING"] },
      { env: { PATH: "/usr/bin", API_KEY: "secret", MISSING: undefined } });
    expect(launch.backend).toBe("seatbelt");
    expect(launch.args.slice(-3)).toEqual(["--", "/bin/echo", "one arg"]);
    expect(launch.env).toEqual({ PATH: "/usr/bin" });
    expect(launch.cwd).toBe(canonicalSandboxPath(process.cwd()));
    expect(probeBubblewrap).not.toHaveBeenCalled();
  });

  it("forwards the bubblewrap profile and launch descriptors", () => {
    vi.mocked(probeBubblewrap).mockReturnValue("/trusted/bwrap");
    const cleanup = vi.fn();
    vi.mocked(wrapWithBubblewrap).mockReturnValue({
      command: "/trusted/bwrap", args: ["--seccomp", "3", "--", "ls"], cwd: profile.workspaceRoot,
      extraStdio: [23], cleanup,
    });
    const launch = wrapCommand("ls", [], { ...profile, required: true, networkAccess: "loopback" }, { env: {} });
    expect(probeBubblewrap).toHaveBeenCalledWith("loopback");
    expect(launch).toMatchObject({ backend: "bubblewrap", extraStdio: [23], cleanup, env: { TMPDIR: "/tmp" } });
  });

  it("fails closed for a required, disabled or unavailable sandbox and labels optional auto fallback", () => {
    expect(() => wrapCommand("ls", [], { ...profile, required: true })).toThrow(/No compatible OS sandbox/);
    expect(() => wrapCommand("ls", [], { ...profile, backend: "none", required: true })).toThrow(/disabled by policy/);
    expect(() => wrapCommand("ls", [], { ...profile, mode: "off", required: true })).toThrow(/disabled by policy/);
    expect(() => wrapCommand("ls", [], { ...profile, backend: "seatbelt" })).toThrow(/No compatible OS sandbox/);
    expect(wrapCommand("ls", [], { ...profile, envAllowlist: [] })).toMatchObject({
      backend: "none", command: "ls", env: {}, fallbackReason: expect.stringContaining("No compatible OS sandbox"),
    });
    expect(wrapCommand("ls", [], { ...profile, mode: "off" }).fallbackReason).toBeUndefined();
  });

  it("requires explicit container-managed policy and never substitutes a container for a strict sandbox", () => {
    vi.mocked(probeDevContainer).mockReturnValue("/trusted/docker");
    const container = { ...profile, mode: "workspace-write", backend: "devcontainer", networkAccess: "full" } as const;
    const options = { containerId: "elo-dev" };
    expect(() => wrapCommand("ls", [], { ...container, required: true }, options)).toThrow(/container-managed policy/);
    expect(() => wrapCommand("ls", [], { ...container, mode: "read-only" }, options)).toThrow(/container-managed policy/);
    expect(() => wrapCommand("ls", [], { ...container, networkAccess: "none" }, options)).toThrow(/container-managed policy/);
    expect(() => wrapCommand("ls", [], { ...container, denyReadPaths: ["secret"] }, options)).toThrow(/container-managed policy/);
    expect(probeDevContainer).not.toHaveBeenCalled();
    expect(wrapCommand("ls", [], container, options)).toMatchObject({
      backend: "devcontainer", command: "/trusted/docker", args: ["exec", "-i", "elo-dev", "ls"],
    });
  });
});
