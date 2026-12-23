import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { baseLoginEnvironment, loginEnvironment } from "./login-environment";
import { resolveProductIdentity, resolveRuntimeProfile, resolveTestProfileId, tempWorkspaceMigrationRoots, testProfileRoot } from "./runtime-profile";

describe("product identity", () => {
  const appId = "com.misterraindrop.moshihub";
  const upstream = { provider: "github", owner: "MisterRaindrop", repo: "ELO" };
  const forkFeed = { provider: "github", owner: "my-org", repo: "my-fork" };
  const officialPackage = { name: "moshi-hub", build: { appId, publish: upstream } };

  it("keeps the official profile and Keychain service with the upstream repository", () => {
    const identity = resolveProductIdentity({
      packageMetadata: officialPackage,
      env: {},
    });
    expect(identity).toMatchObject({
      official: true, appId, appName: "ELO", profileDirName: "moshi-hub",
      keychainService: "com.moshihub.credentials",
      updateRepository: { owner: "MisterRaindrop", repo: "ELO" },
    });
    const fallback = resolveProductIdentity({ packageMetadata: { eloAppId: appId, name: "moshi-hub" }, env: {} });
    expect(fallback.updateRepository).toEqual({ owner: "MisterRaindrop", repo: "ELO" });
  });

  it("isolates userData and Keychain when only build.publish changes", () => {
    const packageMetadata = { ...officialPackage, build: { ...officialPackage.build, publish: forkFeed } };
    const fork = resolveProductIdentity({ packageMetadata, env: {} });
    expect(fork).toMatchObject({ official: false, updateRepository: { owner: "my-org", repo: "my-fork" } });
    expect(fork.profileDirName).toMatch(/^elo-fork-[a-f0-9]+$/u);
    expect(fork.keychainService).toMatch(/^com\.elo\.fork\.[a-f0-9]+\.credentials$/u);
    expect(resolveRuntimeProfile(undefined, undefined, "1.0.0", undefined, fork)).toMatchObject({
      userDataDirectoryName: fork.profileDirName, keychainService: fork.keychainService,
    });
    const retargeted = resolveProductIdentity({ packageMetadata, env: { ELO_UPDATE_OWNER: upstream.owner, ELO_UPDATE_REPO: upstream.repo } });
    expect(retargeted).toMatchObject({ official: false, profileDirName: fork.profileDirName, keychainService: fork.keychainService });
  });

  it.each([
    { ...officialPackage, name: "@my-org/elo-fork" },
    { ...officialPackage, build: { appId: "org.example.elo", publish: upstream } },
    { name: "blank-fork" },
  ])("isolates custom metadata %j and ignores inherited upstream publish settings", (packageMetadata) => {
    const identity = resolveProductIdentity({ packageMetadata, env: {} });
    expect(identity.official).toBe(false);
    expect(identity.appId).not.toBe(appId);
    expect(identity.updateRepository).toBeUndefined();
    expect(identity.profileDirName).toMatch(/^elo-fork-[a-f0-9]+$/u);
    expect(identity.keychainService).toMatch(/^com\.elo\.fork\.[a-f0-9]+\.credentials$/u);
    expect(resolveProductIdentity({ packageMetadata, env: {} })).toEqual(identity);
  });

  it("keeps fork namespaces distinct even if a custom app ID resembles an official Keychain namespace", () => {
    const first = resolveProductIdentity({ packageMetadata: officialPackage, env: { ELO_APP_ID: "com.moshihub" } });
    const second = resolveProductIdentity({ packageMetadata: officialPackage, env: { ELO_APP_ID: "com.moshihub.dev" } });
    expect(first.appId).toBe("com.moshihub");
    expect(first.profileDirName).not.toBe(second.profileDirName);
    const packaged = resolveRuntimeProfile(undefined, undefined, "1.0.0", undefined, first);
    const dev = resolveRuntimeProfile("http://localhost:5173", "2", undefined, undefined, first);
    const preview = resolveRuntimeProfile(undefined, undefined, "1.0.0-preview.1", undefined, first);
    expect(packaged).toMatchObject({
      development: false,
      userDataDirectoryName: first.profileDirName,
      keychainService: first.keychainService,
      sshControlDirectoryPrefix: first.profileDirName,
    });
    expect(new Set([packaged, dev, preview].map((profile) => profile.keychainService)).size).toBe(3);
    expect(dev.userDataDirectoryName).toBe(`${first.profileDirName}-dev2`);
    expect(preview.localVoiceAgentName).toBe(`${first.profileDirName}-preview`);
    expect(tempWorkspaceMigrationRoots("/Users/tester/Documents", packaged)).toEqual([
      join("/Users/tester/Documents", packaged.appName, "工作区"),
    ]);
  });

  it("uses a fork publish configuration or runtime overrides without changing a custom app ID's profile", () => {
    const packageMetadata = { name: "my-fork", build: { appId: "org.example.fork", publish: [forkFeed] } };
    const configured = resolveProductIdentity({ packageMetadata, env: {} });
    const overridden = resolveProductIdentity({ packageMetadata, env: { ELO_UPDATE_REPO: "next" } });
    expect(configured.updateRepository).toEqual({ owner: "my-org", repo: "my-fork" });
    expect(overridden.updateRepository).toEqual({ owner: "my-org", repo: "next" });
    expect(overridden.profileDirName).toBe(configured.profileDirName);
    const overrideOnly = resolveProductIdentity({ packageMetadata: officialPackage, env: { ELO_UPDATE_OWNER: "my-org" } });
    expect(overrideOnly.official).toBe(false);
    expect(overrideOnly.updateRepository).toEqual({ owner: "my-org", repo: "ELO" });
  });

  it("disables updates for incomplete, malformed, or unsupported publish configuration", () => {
    const packageMetadata = { name: "my-fork" };
    expect(resolveProductIdentity({ packageMetadata, env: { ELO_UPDATE_OWNER: "my-org" } }).updateRepository).toBeUndefined();
    for (const publish of [
      null,
      { provider: "generic", url: "https://example.test/releases" },
      { provider: "github", owner: "my-org", repo: ".." },
    ]) {
      expect(resolveProductIdentity({
        packageMetadata: { ...packageMetadata, build: { publish } },
        env: {},
      }).updateRepository).toBeUndefined();
    }
  });

  it("honors the packaged GitHub feed before the source manifest and rejects corrupt packaged config", () => {
    const resourcesPath = mkdtempSync(join(tmpdir(), "elo-updater-config-"));
    try {
      const path = join(resourcesPath, "app-update.yml");
      writeFileSync(path, "provider: github\nowner: release-org\nrepo: release-repo\nvPrefixedTagName: false\n");
      const options = { packageMetadata: officialPackage, env: {}, resourcesPath };
      expect(resolveProductIdentity(options)).toMatchObject({
        official: false,
        profileDirName: expect.stringMatching(/^elo-fork-/u),
        updateRepository: { owner: "release-org", repo: "release-repo", vPrefixedTagName: false },
      });
      expect(resolveProductIdentity({ ...options, env: { ELO_UPDATE_REPO: "override" } }).updateRepository)
        .toEqual({ owner: "release-org", repo: "override" });
      writeFileSync(path, "provider: [");
      expect(resolveProductIdentity(options)).toMatchObject({ official: false, updateRepository: undefined });
    } finally {
      rmSync(resourcesPath, { recursive: true, force: true });
    }
  });

  it("uses the package name and explicit app ID retained in electron-builder extraMetadata", () => {
    const resourcesPath = mkdtempSync(join(tmpdir(), "elo-app-metadata-"));
    try {
      const appPath = join(resourcesPath, "app");
      mkdirSync(appPath);
      writeFileSync(join(appPath, "package.json"), JSON.stringify({ name: "my-fork", eloAppId: "org.example.packaged" }));
      expect(resolveProductIdentity({ resourcesPath, env: {} })).toMatchObject({
        official: false, appId: "org.example.packaged", updateRepository: undefined,
      });
    } finally {
      rmSync(resourcesPath, { recursive: true, force: true });
    }
  });
});

describe("runtime profile", () => {
  it("uses a separate namespace for tests even on a preview build", () => {
    expect(resolveRuntimeProfile(undefined, "2", "0.11.2-preview.1", "gui-1")).toEqual({
      development: false,
      testMode: true,
      appName: "ELO Test gui-1",
      userDataDirectoryName: "moshi-hub-test-gui-1",
      keychainService: "com.moshihub.test.gui-1.credentials",
      sshControlDirectoryPrefix: "moshi-hub-test-gui-1",
    });
  });

  it("ignores an empty test directory and generates stable, path-safe profile IDs", () => {
    expect(testProfileRoot({ MOSHI_TEST_MODE: "1", MOSHI_TEST_PROFILE_ID: "gui-1" })).toBeUndefined();
    expect(testProfileRoot({ MOSHI_TEST_PROFILE_DIR: "  " })).toBeUndefined();
    const root = testProfileRoot({ MOSHI_TEST_PROFILE_DIR: " /tmp/gui-1/ " })!;
    expect(root).toBe("/tmp/gui-1");
    const id = resolveTestProfileId(root);
    expect(id).toMatch(/^[a-f0-9]{12}$/u);
    expect(resolveTestProfileId(root)).toBe(id);
    expect(resolveTestProfileId("/tmp/gui-2")).not.toBe(id);
    expect(resolveTestProfileId(root, "../outside")).toMatch(/^[a-f0-9]{12}$/u);
  });

  it("returns the isolated child environment without inheriting credentials, proxies or an interactive shell", async () => {
    vi.stubEnv("MOSHI_TEST_PROFILE_DIR", "/tmp/gui-profile");
    vi.stubEnv("SHELL", "/nonexistent/host-shell");
    vi.stubEnv("ANTHROPIC_API_KEY", "host-secret");
    vi.stubEnv("HTTPS_PROXY", "http://example.invalid");
    vi.stubEnv("CODEX_HOME", "/host/codex");
    vi.stubEnv("SSH_AUTH_SOCK", "/host/agent.sock");
    vi.stubEnv("TMUX", "/host/tmux");
    try {
      const base = await baseLoginEnvironment();
      expect(await loginEnvironment()).toEqual(base);
      expect(base).toMatchObject({
        HOME: "/tmp/gui-profile/home",
        SHELL: "/bin/bash",
        TMPDIR: "/tmp/gui-profile/tmp",
        TMUX_TMPDIR: "/tmp/gui-profile/tmp",
      });
      for (const key of ["ANTHROPIC_API_KEY", "HTTPS_PROXY", "CODEX_HOME", "SSH_AUTH_SOCK", "TMUX"]) {
        expect(base).not.toHaveProperty(key);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("isolates packaged preview data, credentials and sessions without a dev server", () => {
    expect(resolveRuntimeProfile(undefined, undefined, "0.11.2-preview.1")).toEqual({
      development: true, appName: "ELO Preview", userDataDirectoryName: "moshi-hub-preview",
      keychainService: "com.moshihub.preview.credentials", sshControlDirectoryPrefix: "moshi-hub-preview",
      localVoiceAgentName: "moshi-local-preview",
    });
    expect(resolveRuntimeProfile(undefined, undefined, "0.11.2").development).toBe(false);
  });

  it("isolates a packaged voice test even without a development server", () => {
    expect(resolveRuntimeProfile(undefined, undefined, "0.5.2-voice-test.1")).toEqual({
      development: true, appName: "ELO Voice Test", userDataDirectoryName: "moshi-hub-voice-test",
      keychainService: "com.moshihub.voice-test.credentials", sshControlDirectoryPrefix: "moshi-hub-voice-test",
      localVoiceAgentName: "moshi-local-voice-test",
    });
    expect(resolveRuntimeProfile(undefined, undefined, "0.5.2").userDataDirectoryName).toBe("moshi-hub");
  });
  it("keeps packaged application resources in the production namespace", () => {
    expect(resolveRuntimeProfile(undefined)).toEqual({
      development: false,
      appName: "ELO",
      userDataDirectoryName: "moshi-hub",
      keychainService: "com.moshihub.credentials",
      sshControlDirectoryPrefix: "moshi-hub",
    });
  });

  it("isolates the development application from the installed application", () => {
    expect(resolveRuntimeProfile("http://localhost:5173")).toEqual({
      development: true,
      appName: "ELO Dev",
      userDataDirectoryName: "moshi-hub-dev",
      keychainService: "com.moshihub.dev.credentials",
      sshControlDirectoryPrefix: "moshi-hub-dev",
    });
  });

  it("provides a second isolated development slot for parallel V3 work", () => {
    expect(resolveRuntimeProfile("http://localhost:5174", "2")).toEqual({
      development: true,
      appName: "ELO Dev2",
      userDataDirectoryName: "moshi-hub-dev2",
      keychainService: "com.moshihub.dev2.credentials",
      sshControlDirectoryPrefix: "moshi-hub-dev2",
    });
  });

  it("keeps the focus preview separate from production and other Dev data", () => {
    expect(resolveRuntimeProfile("http://localhost:5176", "focus")).toEqual({
      development: true,
      appName: "ELO Focus Dev",
      userDataDirectoryName: "moshi-hub-focus-dev",
      keychainService: "com.moshihub.focus-dev.credentials",
      sshControlDirectoryPrefix: "moshi-hub-focus-dev",
    });
  });

  it("never applies a development slot to packaged builds", () => {
    expect(resolveRuntimeProfile(undefined, "2").appName).toBe("ELO");
    expect(resolveRuntimeProfile(undefined, "focus").appName).toBe("ELO");
    expect(resolveRuntimeProfile(undefined, "4").appName).toBe("ELO");
  });
  it("isolates V4 data, credentials and SSH control sockets", () => {
    expect(resolveRuntimeProfile("http://localhost:5175", "4")).toEqual({
      development: true, appName: "ELO V4", userDataDirectoryName: "moshi-hub-v4-dev",
      keychainService: "com.moshihub.v4.dev.credentials", sshControlDirectoryPrefix: "moshi-hub-v4-dev",
    });
  });
  it("isolates V5 data, keys, SSH connections and the window name", () => {
    const v5 = resolveRuntimeProfile("http://localhost:5173", "5");
    expect(v5.appName).toBe("ELO V5");
    expect(v5.userDataDirectoryName).toBe("moshi-hub-v5");
    expect(v5.keychainService).toBe("com.moshihub.v5.credentials");
    expect(v5.sshControlDirectoryPrefix).toBe("moshi-hub-v5");
  });

  it("isolates the local voice experiment from the existing V5 application", () => {
    const localVoice = resolveRuntimeProfile("http://localhost:5173", "6");
    expect(localVoice).toEqual({
      development: true,
      appName: "ELO Local Voice",
      userDataDirectoryName: "moshi-hub-local-voice",
      keychainService: "com.moshihub.local-voice.credentials",
      sshControlDirectoryPrefix: "moshi-hub-local-voice",
    });
  });

  it("supports custom worktree development slot names", () => {
    expect(resolveRuntimeProfile("http://localhost:5178", "moshihub-7f8b6730")).toEqual({
      development: true,
      appName: "ELO moshihub-7f8b6730",
      userDataDirectoryName: "moshi-hub-moshihub-7f8b6730",
      keychainService: "com.moshihub.moshihub-7f8b6730.credentials",
      sshControlDirectoryPrefix: "moshi-hub-moshihub-7f8b6730",
    });
  });

  it("includes both ELO and legacy Moshi Hub Documents roots for temporary workspace migration", () => {
    expect(tempWorkspaceMigrationRoots("/Users/tester/Documents", resolveRuntimeProfile(undefined))).toEqual([
      "/Users/tester/Documents/ELO/工作区",
      "/Users/tester/Documents/Moshi Hub/工作区",
    ]);
    expect(tempWorkspaceMigrationRoots("/Users/tester/Documents", resolveRuntimeProfile("http://localhost:5173"))).toEqual([
      "/Users/tester/Documents/ELO Dev/工作区",
      "/Users/tester/Documents/Moshi Hub Dev/工作区",
    ]);
  });
});
