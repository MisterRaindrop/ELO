import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findDevContainerConfig, probeDevContainer, probeDevContainerAsync, wrapWithDevContainer } from "./DevContainerSandbox";
import { findExecutable } from "./executables";
import { canonicalSandboxPath } from "./SandboxProfile";

vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawnSync: vi.fn(),
}));
vi.mock("./executables", () => ({ findExecutable: vi.fn() }));

describe("DevContainer", () => {
  let workspaceRoot: string;

  beforeEach(() => {
    vi.resetAllMocks();
    workspaceRoot = canonicalSandboxPath(mkdtempSync(join(tmpdir(), "elo-devcontainer-test-")));
  });
  afterEach(() => rmSync(workspaceRoot, { recursive: true, force: true }));

  it("detects both locations and parses comments, trailing commas and quoted comment markers", () => {
    expect(findDevContainerConfig(workspaceRoot)).toBeUndefined();
    const dotfile = join(workspaceRoot, ".devcontainer.json");
    writeFileSync(dotfile, '{"image": "example.org/image"}');
    expect(findDevContainerConfig(workspaceRoot)).toBe(dotfile);

    const folder = join(workspaceRoot, ".devcontainer");
    mkdirSync(folder);
    const config = join(folder, "devcontainer.json");
    writeFileSync(config, `{
      // Keep the URL intact.
      "name": "test // \\" /* string */",
      "image": "https://example.org/image",
      "remoteEnv": { /* block comment */ "URL": "https://example.org/", },
    }`);
    expect(findDevContainerConfig(workspaceRoot)).toBe(config);
    expect(wrapWithDevContainer("npm", ["test", "--", "--flag"], { mode: "workspace-write", workspaceRoot })).toEqual({
      command: "devcontainer",
      args: ["exec", "--workspace-folder", workspaceRoot, "--config", config, "--", "npm", "test", "--", "--flag"],
      cwd: workspaceRoot,
    });
  });

  it("rejects invalid JSONC instead of accepting a partial or malformed configuration", () => {
    const config = join(workspaceRoot, ".devcontainer.json");
    writeFileSync(config, '{"name": "example", /* unterminated');
    expect(() => findDevContainerConfig(workspaceRoot)).toThrow(/Invalid DevContainer JSONC/);
    writeFileSync(config, "{,}");
    expect(() => findDevContainerConfig(workspaceRoot)).toThrow(/Invalid DevContainer JSONC/);
    writeFileSync(config, "[]");
    expect(() => findDevContainerConfig(workspaceRoot)).toThrow(/must be an object/);
  });

  it("accepts a configured container ID without needing a workspace config", () => {
    const profile = { mode: "workspace-write", workspaceRoot } as const;
    expect(wrapWithDevContainer("node", ["-v"], profile, { containerId: "elo.dev_1" })).toEqual({
      command: "docker", args: ["exec", "-i", "elo.dev_1", "node", "-v"], cwd: workspaceRoot,
    });
    expect(() => wrapWithDevContainer("node", [], profile, { containerId: "--privileged" })).toThrow(/Invalid DevContainer ID/);
  });

  it("probes the CLI and checks that an explicit Docker target is running", () => {
    const find = vi.mocked(findExecutable);
    const spawn = vi.mocked(spawnSync);
    expect(probeDevContainer()).toBeUndefined();
    expect(spawn).not.toHaveBeenCalled();
    find.mockReturnValue("/trusted/devcontainer");
    spawn.mockReturnValue({ status: 0, stdout: "0.1.0" } as ReturnType<typeof spawnSync>);
    expect(probeDevContainer()).toBe("/trusted/devcontainer");
    expect(spawn).toHaveBeenLastCalledWith("/trusted/devcontainer", ["--version"], expect.anything());

    find.mockReturnValue("/trusted/docker");
    const options = { containerId: "elo-dev" };
    spawn.mockReturnValue({ status: 0, stdout: "false\n" } as ReturnType<typeof spawnSync>);
    expect(probeDevContainer(options)).toBeUndefined();
    spawn.mockReturnValue({ status: 0, stdout: "true\n" } as ReturnType<typeof spawnSync>);
    expect(probeDevContainer(options)).toBe("/trusted/docker");
    expect(spawn).toHaveBeenLastCalledWith("/trusted/docker",
      ["inspect", "--type", "container", "--format", "{{.State.Running}}", "elo-dev"], expect.anything());
  });

  it.skipIf(process.platform === "win32")("shares async probes and refreshes the result after the short cache expires", async ({ onTestFinished }) => {
    const tool = join(workspaceRoot, "docker");
    writeFileSync(tool, "#!/bin/sh\nprintf 'true\\n'\n", { mode: 0o700 });
    vi.mocked(findExecutable).mockReturnValue(tool);
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const options = { containerId: "sandbox-fixture" };
    await expect(Promise.all([probeDevContainerAsync(options), probeDevContainerAsync(options)]))
      .resolves.toEqual([tool, tool]);
    writeFileSync(tool, "#!/bin/sh\nprintf 'false\\n'\n");
    await expect(probeDevContainerAsync(options)).resolves.toBe(tool);
    vi.setSystemTime(Date.now() + 5_001);
    await expect(probeDevContainerAsync(options)).resolves.toBeUndefined();
    expect(spawnSync).not.toHaveBeenCalled();
  });
});
