import { app } from "electron";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { bootstrapRuntimeProfile, createTestKeychainRunner } from "./runtime-profile-bootstrap";

vi.mock("electron", () => ({
  app: {
    getAppPath: vi.fn(),
    getPath: vi.fn(),
    getVersion: vi.fn(() => "1.0.0"),
    setName: vi.fn(),
    setPath: vi.fn(),
  },
  dialog: {},
}));

it("sets fork userData before startup when the installed package only changed build.publish", () => {
  const appPath = mkdtempSync(join(tmpdir(), "elo-fork-bootstrap-"));
  for (const key of ["ELO_APP_ID", "ELO_UPDATE_OWNER", "ELO_UPDATE_REPO", "ELECTRON_RENDERER_URL", "MOSHI_TEST_PROFILE_DIR"]) {
    vi.stubEnv(key, undefined);
  }
  try {
    writeFileSync(join(appPath, "package.json"), JSON.stringify({
      name: "moshi-hub",
      build: {
        appId: "com.misterraindrop.moshihub",
        publish: { provider: "github", owner: "fork-owner", repo: "moshihub" },
      },
    }));
    vi.mocked(app.getAppPath).mockReturnValue(appPath);
    vi.mocked(app.getPath).mockReturnValue(join(appPath, "appData"));
    const { runtimeProfile, productIdentity } = bootstrapRuntimeProfile();
    expect(productIdentity.official).toBe(false);
    expect(runtimeProfile.userDataDirectoryName).toMatch(/^elo-fork-/u);
    expect(runtimeProfile.keychainService).toMatch(/^com\.elo\.fork\./u);
    expect(app.setPath).toHaveBeenCalledExactlyOnceWith("userData", join(appPath, "appData", runtimeProfile.userDataDirectoryName));
  } finally {
    vi.unstubAllEnvs();
    rmSync(appPath, { recursive: true, force: true });
  }
});

describe("createTestKeychainRunner", () => {
  const add = (account: string, service: string) => ["add-generic-password", "-a", account, "-s", service];
  const find = (account: string, service: string) => ["find-generic-password", "-a", account, "-s", service];
  const remove = (account: string, service: string) => ["delete-generic-password", "-a", account, "-s", service];

  it("isolates credentials by account, service, and runner", async () => {
    const runner = createTestKeychainRunner();
    await runner.run("security", add("user", "first"), "one");
    await runner.run("security", add("user", "second"), "two");
    await runner.run("security", add("other", "first"), "three");

    await expect(runner.run("security", find("user", "first"))).resolves.toEqual({ stdout: "one", stderr: "" });
    await expect(runner.run("security", find("user", "second"))).resolves.toMatchObject({ stdout: "two" });
    await expect(runner.run("security", find("other", "first"))).resolves.toMatchObject({ stdout: "three" });
    await expect(createTestKeychainRunner().run("security", find("user", "first"))).rejects.toThrow("Test credential not found");
  });

  it("replaces and deletes an existing credential", async () => {
    const runner = createTestKeychainRunner();
    await runner.run("security", add("user", "service"), "old");
    await runner.run("security", add("user", "service"), "new");
    await expect(runner.run("security", find("user", "service"))).resolves.toMatchObject({ stdout: "new" });
    await expect(runner.run("security", remove("user", "service"))).resolves.toEqual({ stdout: "", stderr: "" });
    await expect(runner.run("security", find("user", "service"))).rejects.toMatchObject({ exitCode: 44 });
  });
});
