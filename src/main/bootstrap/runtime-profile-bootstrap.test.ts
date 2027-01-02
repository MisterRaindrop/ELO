import { app } from "electron";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { KeychainService } from "../hosts/keychain-service";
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

// Through KeychainService itself, so the stand-in cannot fall behind the calls the app really makes.
describe("createTestKeychainRunner", () => {
  const keychain = (runner = createTestKeychainRunner(), service = "first") =>
    new KeychainService(runner, service, "security", { platform: "darwin" });

  it("isolates credentials by account, service, and runner", async () => {
    const runner = createTestKeychainRunner();
    const first = keychain(runner);
    const second = keychain(runner, "second");
    await first.setSecret(first.referenceForMobile("user"), "one");
    await second.setSecret(second.referenceForMobile("user"), "two");
    await first.setSecret(first.referenceForMobile('o"th\\er'), "three 世界");

    await expect(first.getSecret(first.referenceForMobile("user"))).resolves.toBe("one");
    await expect(second.getSecret(second.referenceForMobile("user"))).resolves.toBe("two");
    await expect(first.getSecret(first.referenceForMobile('o"th\\er'))).resolves.toBe("three 世界");
    await expect(keychain().getSecret(first.referenceForMobile("user"))).resolves.toBeNull();
  });

  it("replaces and deletes an existing credential", async () => {
    const store = keychain();
    const reference = store.referenceForMobile("user");
    await store.setSecret(reference, "old");
    await store.setSecret(reference, "new");
    await expect(store.getSecret(reference)).resolves.toBe("new");
    await expect(store.deleteSecret(reference)).resolves.toBe(true);
    await expect(store.getSecret(reference)).resolves.toBeNull();
  });

  it("keeps credentials in the given file across app runs", async () => {
    const directory = mkdtempSync(join(tmpdir(), "elo-test-keychain-"));
    try {
      const file = join(directory, "keychain.json");
      const open = () => keychain(createTestKeychainRunner(file));
      const reference = open().referenceForMobile("user");
      await open().setSecret(reference, "kept");
      expect(statSync(file).mode & 0o777).toBe(0o600);
      await expect(open().getSecret(reference)).resolves.toBe("kept");
      await open().deleteSecret(reference);
      await expect(open().getSecret(reference)).resolves.toBeNull();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
